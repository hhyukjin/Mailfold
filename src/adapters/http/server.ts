/**
 * Streamable HTTP MCP server.
 *
 * 두 가지 모드가 있습니다.
 * - 로컬 모드 (기본): 127.0.0.1에서만, 인증 없음. 같은 PC의 앱이 씁니다.
 * - 원격 모드 (opts.auth): Cloudflare Tunnel 등으로 HTTPS 공개할 때. 모든 /mcp 요청에 OAuth access token이 필요합니다.
 *   tunnel은 127.0.0.1로 들어오므로, 원격 모드에서는 "로컬이라서 인증 생략"을 하지 않습니다.
 *
 * 공통: Host/Origin 검사(DNS rebinding 방지), stateless (요청마다 MCP server 객체를 새로 만들고 MailService는 공유).
 * 웹 UI(/ui)와 그 API(/api/...)는 로컬 모드에서만 켭니다. 원격 모드에는 아예 없습니다 (인증 없는 UI가 인터넷에 열리지 않게).
 */
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import express, { type NextFunction, type Request, type Response } from "express";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { BulkService } from "../../core/bulk.js";
import type { AccountManager } from "../../accounts/manager.js";
import type { MailService } from "../../core/mail-service.js";
import { createMcpServer } from "../mcp/server.js";
import { createApi } from "./api.js";
import { UiSettings } from "./ui-settings.js";
import { SUPPORTED_SCOPES, type MailfoldOAuthProvider } from "./auth/provider.js";

export interface RemoteAuthOptions {
  provider: MailfoldOAuthProvider;
  /** 밖에서 보이는 주소 (예: https://xxx.trycloudflare.com). issuer와 resource 주소가 됩니다. */
  publicUrl: URL;
}

export interface HttpOptions {
  host?: string;
  port?: number;
  path?: string;
  /** 로컬 모드에서 허용할 Host. 기본은 127.0.0.1:<port>, localhost:<port> */
  allowedHosts?: string[];
  maxBodyBytes?: number;
  /** 있으면 원격 모드 (OAuth 필수) */
  auth?: RemoteAuthOptions;
  /** 대량 작업 상태(plan, job)는 요청 사이에 유지돼야 하므로 server 하나에 하나를 씁니다. */
  bulk?: BulkService;
  /** 로컬 모드에서 웹 UI(/ui, /api)를 켤지 (기본 true). 원격 모드에서는 항상 꺼집니다. */
  ui?: boolean;
  /** 웹 UI 계정 닉네임·색 저장 파일 (보통 data/ui-settings.json). 없으면 메모리에만 둡니다. */
  uiSettingsPath?: string;
  /** 계정 관리 API (도구 > 계정 관리). 없으면 그 API는 404 */
  accounts?: AccountManager;
}

const UI_DIR = fileURLToPath(new URL("./ui/", import.meta.url));
const UI_FILES: Record<string, { file: string; type: string }> = {
  "/ui": { file: "index.html", type: "text/html; charset=utf-8" },
  "/ui/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/ui/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  "/ui/app.css": { file: "app.css", type: "text/css; charset=utf-8" },
  "/ui/theme.js": { file: "theme.js", type: "text/javascript; charset=utf-8" },
  "/ui/listnav.js": { file: "listnav.js", type: "text/javascript; charset=utf-8" },
};

/**
 * 글꼴: IBM Plex Sans KR 400/500/600 (@fontsource 패키지, SIL OFL 1.1). CDN 없이 이 server가 직접 줍니다.
 * /ui/fonts.css = 패키지의 400·500·600 CSS를 합쳐 경로만 /ui/fonts/로 바꾼 것 (woff2만, 글자 범위별로 필요한 파일만 받음).
 */
const FONT_PKG = "@fontsource/ibm-plex-sans-kr";
const FONT_WEIGHTS = [400, 500, 600];
const FONT_FILE = /^ibm-plex-sans-kr-[a-z0-9-]+-(400|500|600)-normal\.woff2$/;
let fontDir: string | undefined;
let fontCss: string | undefined;
async function fontsCss(): Promise<string> {
  if (fontCss) return fontCss;
  const req = createRequire(import.meta.url);
  const parts: string[] = [];
  for (const w of FONT_WEIGHTS) {
    const file = req.resolve(`${FONT_PKG}/${w}.css`);
    fontDir = `${dirname(file)}/files/`;
    const css = await readFile(file, "utf8");
    parts.push(css.replace(/url\(\.\/files\/([^)]+\.woff2)\) format\('woff2'\)(, url\([^)]+\) format\('woff'\))?/g, "url(fonts/$1) format('woff2')"));
  }
  fontCss = parts.join("\n");
  return fontCss;
}
const UI_HEADERS = {
  "content-security-policy": "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "same-origin",
  "cache-control": "no-store",
};

export function createHttpServer(service: MailService, options: HttpOptions = {}): Server {
  const opts = { ...options, bulk: options.bulk ?? new BulkService(service) };
  if (opts.auth) return createServer(remoteApp(service, opts, opts.auth));
  const path = opts.path ?? "/mcp";
  const maxBody = opts.maxBodyBytes ?? 1_000_000;
  const api = opts.ui === false ? undefined : createApi(service, opts.bulk, new UiSettings(() => service.listAccounts(), opts.uiSettingsPath), opts.accounts);

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const port = (req.socket.address() as { port?: number }).port;
      const allowed = opts.allowedHosts ?? [`127.0.0.1:${port}`, `localhost:${port}`];

      if (!allowed.includes(req.headers.host ?? "")) return send(res, 403, { error: "허용되지 않은 Host입니다." });
      const origin = req.headers.origin;
      if (origin && !allowed.some((h) => origin === `http://${h}`)) return send(res, 403, { error: "허용되지 않은 Origin입니다." });

      if (url.pathname === "/health") return send(res, 200, { ok: true, accounts: service.listAccounts().length });
      if (api) {
        const ui = UI_FILES[url.pathname];
        if (ui && req.method === "GET") {
          res.writeHead(200, { "content-type": ui.type, ...UI_HEADERS });
          return void res.end(await readFile(UI_DIR + ui.file));
        }
        if (req.method === "GET" && url.pathname === "/ui/fonts.css") {
          res.writeHead(200, { "content-type": "text/css; charset=utf-8", ...UI_HEADERS, "cache-control": "max-age=86400" });
          return void res.end(await fontsCss());
        }
        if (req.method === "GET" && url.pathname.startsWith("/ui/fonts/")) {
          const name = url.pathname.slice("/ui/fonts/".length);
          if (!FONT_FILE.test(name)) return send(res, 404, { error: "not found" });
          await fontsCss();
          const body = await readFile(fontDir + name).catch(() => undefined);
          if (!body) return send(res, 404, { error: "not found" });
          res.writeHead(200, { "content-type": "font/woff2", "x-content-type-options": "nosniff", "cache-control": "max-age=31536000, immutable" });
          return void res.end(body);
        }
        const sameOrigin = !!origin && allowed.some((h) => origin === `http://${h}`);
        if (await api(req, res, url, () => readJson(req, maxBody), sameOrigin)) return;
      }
      if (url.pathname !== path) return send(res, 404, { error: "not found" });
      await handleMcp(service, opts.bulk, req, res, maxBody);
    } catch (e) {
      if (!res.headersSent) send(res, e instanceof BodyError ? e.status : 500, { error: e instanceof Error ? e.message : String(e) });
    }
  });
}

/** POST 한 번 = MCP 요청 한 번 (stateless) */
async function handleMcp(service: MailService, bulk: BulkService, req: IncomingMessage, res: ServerResponse, maxBody: number, write = true) {
  if (req.method !== "POST") return send(res, 405, { error: "stateless 모드에서는 POST만 받습니다." }, { Allow: "POST" });
  const body = await readJson(req, maxBody);
  const mcp = createMcpServer(service, bulk, { write });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => {
    void transport.close();
    void mcp.close();
  });
  await mcp.connect(transport);
  await transport.handleRequest(req, res, body);
}

function remoteApp(service: MailService, opts: HttpOptions & { bulk: BulkService }, auth: RemoteAuthOptions) {
  const path = opts.path ?? "/mcp";
  const maxBody = opts.maxBodyBytes ?? 1_000_000;
  const { provider, publicUrl } = auth;
  const resourceUrl = new URL(path, publicUrl);
  const app = express();
  app.disable("x-powered-by");
  // cloudflared는 같은 PC(127.0.0.1)에서 들어옵니다. 실패 횟수 제한이 실제 접속 주소를 보도록 합니다.
  app.set("trust proxy", "loopback");

  app.use((req: Request, res: Response, next: NextFunction) => {
    const port = (req.socket.address() as { port?: number }).port;
    const hosts = [publicUrl.host, `127.0.0.1:${port}`, `localhost:${port}`];
    if (!hosts.includes(req.headers.host ?? "")) return void res.status(403).json({ error: "허용되지 않은 Host입니다." });
    const origin = req.headers.origin;
    // 로그인 form과 MCP 요청만 Origin을 확인합니다 (OAuth endpoint는 SDK가 CORS를 처리).
    if (origin && (req.path === path || req.path === provider.loginPath) && origin !== publicUrl.origin)
      return void res.status(403).json({ error: "허용되지 않은 Origin입니다." });
    next();
  });

  app.get("/health", (_req, res) => void res.json({ ok: true }));
  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: new URL(publicUrl.origin),
      resourceServerUrl: resourceUrl,
      scopesSupported: SUPPORTED_SCOPES,
      resourceName: "Mailfold",
    }),
  );
  app.post(provider.loginPath, express.urlencoded({ extended: false, limit: "10kb" }), provider.handleLogin);

  const bearer = requireBearerAuth({
    verifier: provider,
    requiredScopes: ["mail.read"],
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resourceUrl),
    expectedResource: resourceUrl,
  });
  app.all(path, bearer, async (req: Request, res: Response) => {
    try {
      await handleMcp(service, opts.bulk, req, res, maxBody, false); // 원격: token 권한이 mail.read뿐이라 쓰기 tool 없음
    } catch (e) {
      if (!res.headersSent) send(res, e instanceof BodyError ? e.status : 500, { error: e instanceof Error ? e.message : String(e) });
    }
  });
  app.use((_req, res) => void res.status(404).json({ error: "not found" }));
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (!res.headersSent) res.status(500).json({ error: "server error" });
    console.error(`[mailfold] ${err instanceof Error ? err.message : String(err)}`);
  });
  return app;
}

class BodyError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

async function readJson(req: IncomingMessage, max: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > max) throw new BodyError(413, "요청이 너무 큽니다.");
    chunks.push(c as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new BodyError(400, "JSON 형식이 아닙니다.");
  }
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", ...headers });
  res.end(JSON.stringify(body));
}
