/**
 * 원격 모드 OAuth 흐름 (claude.ai 커넥터가 하는 순서 그대로):
 * metadata 조회 → DCR 등록 → authorize(PKCE) → 소유자 로그인 → token → MCP 호출 → refresh
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer as netServer, type AddressInfo } from "node:net";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import { hashPassword, type OwnerCredentials } from "../../src/adapters/http/auth/owner.js";
import { MailfoldOAuthProvider } from "../../src/adapters/http/auth/provider.js";
import { AuthStore } from "../../src/adapters/http/auth/store.js";
import { base32Decode, hotp, newTotpSecret, totpCounter } from "../../src/adapters/http/auth/totp.js";
import { createHttpServer } from "../../src/adapters/http/server.js";
import { MailService } from "../../src/core/mail-service.js";
import { account, makeMessages, MemoryProvider } from "../support/memory-provider.js";

const PASSWORD = "test-owner-password-1";
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";

let server: Server | undefined;
let store: AuthStore | undefined;
let dir: string | undefined;
afterEach(async () => {
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  store?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
  server = store = dir = undefined;
});

async function freePort(): Promise<number> {
  const s = netServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  const { port } = s.address() as AddressInfo;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

async function start(opts: { otp?: boolean; dbPath?: string } = {}) {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const clock = { t: Date.now() };
  const owner: OwnerCredentials = {
    version: 1,
    passwordHash: hashPassword(PASSWORD),
    ...(opts.otp === false ? {} : { totpSecret: newTotpSecret() }),
    createdAt: "2026-12-04T00:00:00Z",
  };
  store = new AuthStore(opts.dbPath ?? ":memory:");
  const provider = new MailfoldOAuthProvider({ store, owner, resourceUrl: new URL("/mcp", base), now: () => clock.t });
  const service = new MailService([new MemoryProvider(account("naver1"), { INBOX: { role: "inbox", messages: makeMessages(3) } })]);
  server = createHttpServer(service, { auth: { provider, publicUrl: new URL(base) } });
  await new Promise<void>((r) => server!.listen(port, "127.0.0.1", () => r()));
  /** 지금 시각의 OTP. 같은 코드는 한 번만 쓸 수 있어서, 부를 때마다 시계를 30초 넘깁니다. */
  const otp = () => {
    clock.t += 30_000;
    return owner.totpSecret ? hotp(base32Decode(owner.totpSecret), totpCounter(clock.t)) : "";
  };
  return { base, clock, otp, provider, owner };
}

const pkce = () => {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
};

async function register(base: string, redirect = CALLBACK) {
  return fetch(`${base}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Claude", redirect_uris: [redirect], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"] }),
  });
}

async function beginAuthorize(base: string, clientId: string, challenge: string) {
  const q = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: CALLBACK,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "st-1",
    resource: `${base}/mcp`,
  });
  const r = await fetch(`${base}/authorize?${q}`, { redirect: "manual" });
  const html = await r.text();
  const requestId = /name="request_id" value="([^"]+)"/.exec(html)?.[1];
  return { status: r.status, html, requestId: requestId!, headers: r.headers };
}

const login = (base: string, form: Record<string, string>) =>
  fetch(`${base}/oauth/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form) });

const token = (base: string, form: Record<string, string>) =>
  fetch(`${base}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form) });

/** 등록부터 token까지 한 번에 */
async function connect(ctx: Awaited<ReturnType<typeof start>>) {
  const { client_id } = (await (await register(ctx.base)).json()) as { client_id: string };
  const { verifier, challenge } = pkce();
  const a = await beginAuthorize(ctx.base, client_id, challenge);
  const r = await login(ctx.base, { request_id: a.requestId, password: PASSWORD, otp: ctx.otp(), action: "approve" });
  const code = new URL(r.headers.get("location")!).searchParams.get("code")!;
  const t = (await (await token(ctx.base, { grant_type: "authorization_code", code, code_verifier: verifier, client_id, redirect_uri: CALLBACK, resource: `${ctx.base}/mcp` })).json()) as {
    access_token: string;
    refresh_token: string;
    expires_in: number;
    scope: string;
  };
  return { client_id, ...t };
}

describe("원격 모드 OAuth", () => {

  it("원격 모드에서는 웹 UI(/ui)와 API(/api)가 없다 (인증 없는 UI가 인터넷에 열리지 않게)", async () => {
    const { base } = await start();
    for (const path of ["/ui", "/ui/", "/ui/app.js", "/api/accounts", "/api/folders"]) expect((await fetch(base + path)).status).toBe(404);
    const r = await fetch(`${base}/api/search`, { method: "POST", headers: { "content-type": "application/json", origin: base, "x-mailfold": "1" }, body: "{}" });
    expect(r.status).toBe(404);
  });
  it("metadata를 알려 주고, token 없는 MCP 요청은 401 + resource_metadata", async () => {
    const { base } = await start();
    const as = (await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json()) as Record<string, unknown>;
    expect(as.registration_endpoint).toBe(`${base}/register`);
    expect(as.code_challenge_methods_supported).toEqual(["S256"]);
    const pr = (await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json()) as Record<string, unknown>;
    expect(pr.resource).toBe(`${base}/mcp`);

    const r = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toContain(`resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`);
  });

  it("허용되지 않은 redirect_uri는 등록 거부", async () => {
    const { base } = await start();
    expect((await register(base, "https://evil.example/cb")).status).toBe(400);
    expect((await register(base, "http://localhost:3333/callback")).status).toBe(201);
  });

  it("전체 흐름: 로그인 → token → MCP tool 호출", async () => {
    const ctx = await start();
    const { client_id } = (await (await register(ctx.base)).json()) as { client_id: string };
    const { verifier, challenge } = pkce();

    const a = await beginAuthorize(ctx.base, client_id, challenge);
    expect(a.status).toBe(200);
    expect(a.html).toContain("Claude");
    expect(a.html).toContain("claude.ai");
    expect(a.headers.get("cache-control")).toBe("no-store");

    // 틀린 비밀번호, 틀린 OTP → 화면 다시 (redirect 없음)
    expect((await login(ctx.base, { request_id: a.requestId, password: "wrong-password!", otp: ctx.otp(), action: "approve" })).status).toBe(401);
    expect((await login(ctx.base, { request_id: a.requestId, password: PASSWORD, otp: "000000", action: "approve" })).status).toBe(401);

    const ok = await login(ctx.base, { request_id: a.requestId, password: PASSWORD, otp: ctx.otp(), action: "approve" });
    expect(ok.status).toBe(302);
    const loc = new URL(ok.headers.get("location")!);
    expect(`${loc.origin}${loc.pathname}`).toBe(CALLBACK);
    expect(loc.searchParams.get("state")).toBe("st-1");
    const code = loc.searchParams.get("code")!;

    // 틀린 code_verifier는 거부 (PKCE)
    const bad = await token(ctx.base, { grant_type: "authorization_code", code, code_verifier: pkce().verifier, client_id, redirect_uri: CALLBACK });
    expect(bad.status).toBe(400);

    const t = await token(ctx.base, { grant_type: "authorization_code", code, code_verifier: verifier, client_id, redirect_uri: CALLBACK, resource: `${ctx.base}/mcp` });
    expect(t.status).toBe(200);
    const tokens = (await t.json()) as { access_token: string; refresh_token: string; scope: string; expires_in: number };
    expect(tokens.scope).toBe("mail.read");
    expect(tokens.expires_in).toBe(3600);

    // code는 한 번만
    expect((await token(ctx.base, { grant_type: "authorization_code", code, code_verifier: verifier, client_id, redirect_uri: CALLBACK })).status).toBe(400);
    // 같은 승인 요청도 다시 못 씀
    expect((await login(ctx.base, { request_id: a.requestId, password: PASSWORD, otp: ctx.otp(), action: "approve" })).status).toBe(400);

    const client = new Client({ name: "t", version: "0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${ctx.base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${tokens.access_token}` } } }),
    );
    const { tools } = await client.listTools();
    // token 권한이 mail.read뿐이므로 원격에는 읽기 tool 5개만 보입니다.
    expect(tools.map((x) => x.name).sort()).toEqual(["get_message", "list_accounts", "list_folders", "mailbox_stats", "search_messages"]);
    expect(tools.every((x) => x.annotations?.readOnlyHint === true)).toBe(true);
    const w = await client.callTool({ name: "update_messages", arguments: { ids: ["x"], action: "mark_read" } });
    expect(w.isError).toBe(true);
    const r = await client.callTool({ name: "search_messages", arguments: {} });
    expect(JSON.parse((r.content as Array<{ text: string }>)[0]!.text).total).toBe(3);
    await client.close();
  });

  it("거부를 누르면 access_denied로 돌려보낸다", async () => {
    const ctx = await start();
    const { client_id } = (await (await register(ctx.base)).json()) as { client_id: string };
    const a = await beginAuthorize(ctx.base, client_id, pkce().challenge);
    const r = await login(ctx.base, { request_id: a.requestId, action: "deny" });
    expect(r.status).toBe(302);
    expect(new URL(r.headers.get("location")!).searchParams.get("error")).toBe("access_denied");
  });

  it("같은 OTP 코드는 두 번 못 쓴다", async () => {
    const ctx = await start();
    const { client_id } = (await (await register(ctx.base)).json()) as { client_id: string };
    const code = ctx.otp();
    const a1 = await beginAuthorize(ctx.base, client_id, pkce().challenge);
    expect((await login(ctx.base, { request_id: a1.requestId, password: PASSWORD, otp: code, action: "approve" })).status).toBe(302);
    const a2 = await beginAuthorize(ctx.base, client_id, pkce().challenge);
    expect((await login(ctx.base, { request_id: a2.requestId, password: PASSWORD, otp: code, action: "approve" })).status).toBe(401);
  });

  it("5번 틀리면 15분 잠금 (맞는 값도 거부), 시간이 지나면 풀림", async () => {
    const ctx = await start();
    const { client_id } = (await (await register(ctx.base)).json()) as { client_id: string };
    const a = await beginAuthorize(ctx.base, client_id, pkce().challenge);
    for (let i = 0; i < 5; i++) await login(ctx.base, { request_id: a.requestId, password: "nope-nope-nope", otp: "000000", action: "approve" });
    expect((await login(ctx.base, { request_id: a.requestId, password: PASSWORD, otp: ctx.otp(), action: "approve" })).status).toBe(429);
    ctx.clock.t += 15 * 60_000;
    // 승인 요청은 10분이 지나 만료되었으므로 새로 시작합니다.
    expect((await login(ctx.base, { request_id: a.requestId, password: PASSWORD, otp: ctx.otp(), action: "approve" })).status).toBe(400);
    const b = await beginAuthorize(ctx.base, client_id, pkce().challenge);
    expect((await login(ctx.base, { request_id: b.requestId, password: PASSWORD, otp: ctx.otp(), action: "approve" })).status).toBe(302);
  });

  it("refresh token은 쓰면 교체되고, 예전 것은 거부", async () => {
    const ctx = await start();
    const t = await connect(ctx);
    const r1 = await token(ctx.base, { grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: t.client_id });
    expect(r1.status).toBe(200);
    const n = (await r1.json()) as { access_token: string; refresh_token: string };
    expect(n.refresh_token).not.toBe(t.refresh_token);
    expect((await token(ctx.base, { grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: t.client_id })).status).toBe(400);
    expect((await ctx.provider.verifyAccessToken(n.access_token)).scopes).toEqual(["mail.read"]);
  });

  it("다른 resource를 요구하면 거부", async () => {
    const ctx = await start();
    const { client_id } = (await (await register(ctx.base)).json()) as { client_id: string };
    const q = new URLSearchParams({ response_type: "code", client_id, redirect_uri: CALLBACK, code_challenge: pkce().challenge, code_challenge_method: "S256", resource: "https://other.example/mcp" });
    const r = await fetch(`${ctx.base}/authorize?${q}`, { redirect: "manual" });
    expect(r.status).toBe(302);
    expect(new URL(r.headers.get("location")!).searchParams.get("error")).toBe("invalid_target");
  });

  it("비밀번호만 모드 (OTP 없음)", async () => {
    const ctx = await start({ otp: false });
    const { client_id } = (await (await register(ctx.base)).json()) as { client_id: string };
    const a = await beginAuthorize(ctx.base, client_id, pkce().challenge);
    expect(a.html).not.toContain('name="otp"');
    expect((await login(ctx.base, { request_id: a.requestId, password: PASSWORD, action: "approve" })).status).toBe(302);
  });

  it("token은 파일에 hash로 저장되어 재시작 뒤에도 유효", async () => {
    dir = mkdtempSync(join(tmpdir(), "mf-auth-"));
    const db = join(dir, "auth.sqlite");
    const ctx = await start({ dbPath: db });
    const t = await connect(ctx);
    store!.close();
    store = new AuthStore(db);
    const p2 = new MailfoldOAuthProvider({ store, owner: ctx.owner, resourceUrl: new URL("/mcp", ctx.base), now: () => ctx.clock.t });
    expect((await p2.verifyAccessToken(t.access_token)).clientId).toBe(t.client_id);
    const { DatabaseSync } = await import("node:sqlite");
    const raw = new DatabaseSync(db);
    const all = JSON.stringify(raw.prepare("SELECT * FROM tokens").all());
    raw.close();
    expect(all).not.toContain(t.access_token);
    expect(all).not.toContain(t.refresh_token);
  });

  it("다른 Host나 Origin은 거부", async () => {
    const { base } = await start();
    const r = await fetch(`${base}/mcp`, { method: "POST", headers: { origin: "https://evil.example", "content-type": "application/json" }, body: "{}" });
    expect(r.status).toBe(403);
  });

  it("브라우저 form 제출(같은 Origin)은 통과하고, 승인 화면은 Origin을 보내게 한다", async () => {
    const ctx = await start();
    const { client_id } = (await (await register(ctx.base)).json()) as { client_id: string };
    const a = await beginAuthorize(ctx.base, client_id, pkce().challenge);
    // no-referrer면 브라우저가 Origin: null을 보내 로그인이 막힙니다.
    expect(a.headers.get("referrer-policy")).toBe("same-origin");
    const r = await fetch(`${ctx.base}/oauth/login`, {
      method: "POST",
      redirect: "manual",
      headers: { origin: ctx.base, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ request_id: a.requestId, password: PASSWORD, otp: ctx.otp(), action: "approve" }),
    });
    expect(r.status).toBe(302);
  });
});
