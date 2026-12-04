/**
 * Streamable HTTP MCP server (1단계: 로컬 전용, 인증 없음).
 *
 * - 127.0.0.1에만 열어 같은 PC에서만 접속할 수 있습니다.
 * - Host/Origin 검사로 DNS rebinding 공격(웹페이지가 localhost server를 부르는 것)을 막습니다.
 * - stateless 모드: 요청마다 MCP server 객체를 새로 만들고, MailService(연결 풀)는 공유합니다.
 * - 3단계에서 OAuth를 붙이고 Cloudflare Tunnel 뒤에 둡니다.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { MailService } from "../../core/mail-service.js";
import { createMcpServer } from "../mcp/server.js";

export interface HttpOptions {
  host?: string;
  port?: number;
  path?: string;
  /** 1단계에서는 로컬 주소만 허용합니다. */
  allowedHosts?: string[];
  maxBodyBytes?: number;
}

export function createHttpServer(service: MailService, opts: HttpOptions = {}): Server {
  const path = opts.path ?? "/mcp";
  const maxBody = opts.maxBodyBytes ?? 1_000_000;

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const port = (req.socket.address() as { port?: number }).port;
      const allowed = opts.allowedHosts ?? [`127.0.0.1:${port}`, `localhost:${port}`];

      if (!allowed.includes(req.headers.host ?? "")) return send(res, 403, { error: "허용되지 않은 Host입니다." });
      const origin = req.headers.origin;
      if (origin && !allowed.some((h) => origin === `http://${h}`)) return send(res, 403, { error: "허용되지 않은 Origin입니다." });

      if (url.pathname === "/health") return send(res, 200, { ok: true, accounts: service.listAccounts().length });
      if (url.pathname !== path) return send(res, 404, { error: "not found" });
      if (req.method !== "POST") return send(res, 405, { error: "stateless 모드에서는 POST만 받습니다." }, { Allow: "POST" });

      const body = await readJson(req, maxBody);
      const mcp = createMcpServer(service);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on("close", () => {
        void transport.close();
        void mcp.close();
      });
      await mcp.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (e) {
      if (!res.headersSent) send(res, e instanceof BodyError ? e.status : 500, { error: e instanceof Error ? e.message : String(e) });
    }
  });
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
