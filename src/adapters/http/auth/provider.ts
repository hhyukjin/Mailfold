/**
 * Mailfold 자체 OAuth 2.1 authorization server (소유자 한 명용).
 *
 * 흐름 (claude.ai 커스텀 커넥터 기준):
 *   1. client가 /register 로 등록 (DCR). 허용된 redirect URI만 받습니다.
 *   2. /authorize (PKCE S256 필수) → 이 provider가 로그인 화면을 보여 줍니다.
 *   3. 소유자가 비밀번호 + OTP를 입력 → /oauth/login 이 확인 후 code와 함께 redirect
 *   4. /token 에서 code → access token(1시간) + refresh token(30일, 쓸 때마다 교체)
 *   5. /mcp 는 Bearer access token이 있어야 열립니다.
 *
 * MCP SDK의 mcpAuthRouter가 metadata·등록·PKCE 검증·token endpoint를 처리하고,
 * 이 파일은 저장과 로그인 확인만 합니다.
 */
import { randomBytes } from "node:crypto";
import type { Request, Response } from "express";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import { InvalidClientMetadataError, InvalidGrantError, InvalidScopeError, InvalidTargetError, InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { AuthorizationParams, OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { OAuthClientInformationFull, OAuthTokenRevocationRequest, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { loginPage } from "./login-page.js";
import { verifyPassword, type OwnerCredentials } from "./owner.js";
import type { AuthStore } from "./store.js";
import { verifyTotp } from "./totp.js";

/** 지금은 읽기만. 2단계(정리)에서 mail.write를 추가합니다. */
export const SUPPORTED_SCOPES = ["mail.read"];

/** claude.ai / claude.com 커넥터 콜백과, 같은 PC의 앱(Claude Code·Desktop)이 쓰는 localhost 콜백 */
export function defaultRedirectAllowed(uri: string): boolean {
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.protocol === "https:" && (u.host === "claude.ai" || u.host === "claude.com") && u.pathname === "/api/mcp/auth_callback") return true;
  if (u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1")) return true;
  return false;
}

export interface MailfoldOAuthOptions {
  store: AuthStore;
  owner: OwnerCredentials;
  /** 보호하는 MCP 주소 (예: https://xxx.trycloudflare.com/mcp). token의 resource(audience)가 됩니다. */
  resourceUrl: URL;
  loginPath?: string;
  now?: () => number;
  accessTtlSec?: number;
  refreshTtlSec?: number;
  redirectAllowed?: (uri: string) => boolean;
  maxClients?: number;
  /** 연속 실패 몇 번이면 잠글지, 몇 ms 동안 잠글지 */
  maxFailures?: number;
  lockMs?: number;
}

interface Pending {
  client: OAuthClientInformationFull;
  params: AuthorizationParams;
  scopes: string[];
  expiresAt: number;
}

interface IssuedCode {
  clientId: string;
  codeChallenge: string;
  redirectUri: string;
  scopes: string[];
  resource: string;
  expiresAt: number;
}

const PENDING_TTL_MS = 10 * 60_000;
const CODE_TTL_MS = 5 * 60_000;
const newSecret = () => randomBytes(32).toString("base64url");

export class MailfoldOAuthProvider implements OAuthServerProvider {
  private readonly pending = new Map<string, Pending>();
  private readonly codes = new Map<string, IssuedCode>();
  private failures = 0;
  private lockedUntil = 0;
  private readonly now: () => number;
  readonly loginPath: string;

  constructor(private readonly o: MailfoldOAuthOptions) {
    this.now = o.now ?? Date.now;
    this.loginPath = o.loginPath ?? "/oauth/login";
  }

  get clientsStore(): OAuthRegisteredClientsStore {
    const { store } = this.o;
    const allowed = this.o.redirectAllowed ?? defaultRedirectAllowed;
    const max = this.o.maxClients ?? 100;
    return {
      getClient: (id) => store.getClient(id),
      registerClient: (client) => {
        const bad = client.redirect_uris.filter((u) => !allowed(String(u)));
        if (bad.length) throw new InvalidClientMetadataError(`허용되지 않은 redirect_uri: ${bad.join(", ")}`);
        if (store.countClients() >= max) throw new InvalidClientMetadataError("등록된 client가 너무 많습니다.");
        const full = client as OAuthClientInformationFull;
        store.saveClient(full, this.now());
        return full;
      },
    };
  }

  private get resource(): string {
    return this.o.resourceUrl.href;
  }

  private checkResource(resource: URL | undefined) {
    if (resource && stripSlash(resource.href) !== stripSlash(this.resource)) throw new InvalidTargetError(`이 server의 resource가 아닙니다: ${resource.href}`);
  }

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    this.checkResource(params.resource);
    const requested = params.scopes?.filter(Boolean) ?? [];
    const unknown = requested.filter((s) => !SUPPORTED_SCOPES.includes(s));
    if (unknown.length) throw new InvalidScopeError(`지원하지 않는 scope: ${unknown.join(" ")}`);
    const scopes = requested.length ? requested : [...SUPPORTED_SCOPES];

    this.sweep();
    const id = newSecret();
    this.pending.set(id, { client, params, scopes, expiresAt: this.now() + PENDING_TTL_MS });
    this.renderLogin(res, id, client, params, scopes);
  }

  private renderLogin(res: Response, requestId: string, client: OAuthClientInformationFull, params: AuthorizationParams, scopes: string[], error?: string, status = 200) {
    setPageHeaders(res);
    res.status(status).send(
      loginPage({
        action: this.loginPath,
        requestId,
        clientName: client.client_name ?? client.client_id,
        redirectHost: new URL(params.redirectUri).host,
        scopes,
        needOtp: Boolean(this.o.owner.totpSecret),
        error,
      }),
    );
  }

  /** POST /oauth/login (form) */
  handleLogin = (req: Request, res: Response): void => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const requestId = typeof body.request_id === "string" ? body.request_id : "";
    const p = this.pending.get(requestId);
    if (!p || p.expiresAt < this.now()) {
      this.pending.delete(requestId);
      setPageHeaders(res);
      res.status(400).send(loginPage({ expired: true }));
      return;
    }

    if (body.action === "deny") {
      this.pending.delete(requestId);
      res.redirect(302, redirectWith(p.params.redirectUri, { error: "access_denied", error_description: "소유자가 거부했습니다." }, p.params.state));
      return;
    }

    const now = this.now();
    if (now < this.lockedUntil) {
      const min = Math.ceil((this.lockedUntil - now) / 60_000);
      this.renderLogin(res, requestId, p.client, p.params, p.scopes, `로그인 실패가 많아 ${min}분 동안 잠겼습니다.`, 429);
      return;
    }

    const password = typeof body.password === "string" ? body.password : "";
    const otp = typeof body.otp === "string" ? body.otp : "";
    let ok = verifyPassword(password, this.o.owner.passwordHash);
    let usedCounter: number | undefined;
    if (ok && this.o.owner.totpSecret) {
      const last = Number(this.o.store.getMeta("totp_last_counter") ?? -1);
      usedCounter = verifyTotp(this.o.owner.totpSecret, otp, now, last);
      ok = usedCounter !== undefined;
    }

    if (!ok) {
      this.failures++;
      const max = this.o.maxFailures ?? 5;
      if (this.failures >= max) {
        this.lockedUntil = now + (this.o.lockMs ?? 15 * 60_000);
        this.failures = 0;
      }
      this.renderLogin(res, requestId, p.client, p.params, p.scopes, "비밀번호 또는 OTP 코드가 맞지 않습니다.", 401);
      return;
    }

    this.failures = 0;
    if (usedCounter !== undefined) this.o.store.setMeta("totp_last_counter", String(usedCounter));
    this.pending.delete(requestId);
    const code = newSecret();
    this.codes.set(code, {
      clientId: p.client.client_id,
      codeChallenge: p.params.codeChallenge,
      redirectUri: p.params.redirectUri,
      scopes: p.scopes,
      resource: this.resource,
      expiresAt: now + CODE_TTL_MS,
    });
    res.redirect(302, redirectWith(p.params.redirectUri, { code }, p.params.state));
  };

  private liveCode(client: OAuthClientInformationFull, code: string): IssuedCode {
    const c = this.codes.get(code);
    if (!c || c.expiresAt < this.now() || c.clientId !== client.client_id) {
      this.codes.delete(code);
      throw new InvalidGrantError("authorization code가 없거나 만료되었습니다.");
    }
    return c;
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    return this.liveCode(client, code).codeChallenge;
  }

  async exchangeAuthorizationCode(client: OAuthClientInformationFull, code: string, _verifier?: string, redirectUri?: string, resource?: URL): Promise<OAuthTokens> {
    const c = this.liveCode(client, code);
    this.codes.delete(code); // 한 번만 쓸 수 있습니다.
    if (redirectUri !== undefined && redirectUri !== c.redirectUri) throw new InvalidGrantError("redirect_uri가 승인 요청과 다릅니다.");
    this.checkResource(resource);
    return this.issue(client.client_id, c.scopes);
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string, scopes?: string[], resource?: URL): Promise<OAuthTokens> {
    const t = this.o.store.getToken(refreshToken, "refresh");
    if (!t || t.clientId !== client.client_id || t.expiresAt < this.now()) throw new InvalidGrantError("refresh token이 없거나 만료되었습니다.");
    this.checkResource(resource);
    const next = scopes?.length ? scopes : t.scopes;
    if (next.some((s) => !t.scopes.includes(s))) throw new InvalidScopeError("처음 승인한 범위보다 넓힐 수 없습니다.");
    this.o.store.deleteToken(refreshToken); // 교체(rotation): 예전 refresh token은 더 못 씁니다.
    return this.issue(client.client_id, next);
  }

  private issue(clientId: string, scopes: string[]): OAuthTokens {
    const now = this.now();
    const accessTtl = this.o.accessTtlSec ?? 3600;
    const refreshTtl = this.o.refreshTtlSec ?? 30 * 24 * 3600;
    const access = newSecret();
    const refresh = newSecret();
    this.o.store.purgeExpired(now);
    this.o.store.saveToken(access, { kind: "access", clientId, scopes, resource: this.resource, expiresAt: now + accessTtl * 1000 });
    this.o.store.saveToken(refresh, { kind: "refresh", clientId, scopes, resource: this.resource, expiresAt: now + refreshTtl * 1000 });
    return { access_token: access, token_type: "Bearer", expires_in: accessTtl, refresh_token: refresh, scope: scopes.join(" ") };
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const t = this.o.store.getToken(token, "access");
    if (!t || t.expiresAt < this.now()) throw new InvalidTokenError("access token이 없거나 만료되었습니다.");
    return { token, clientId: t.clientId, scopes: t.scopes, expiresAt: Math.floor(t.expiresAt / 1000), resource: new URL(t.resource) };
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    for (const kind of ["access", "refresh"] as const) {
      const t = this.o.store.getToken(request.token, kind);
      if (t && t.clientId === client.client_id) this.o.store.deleteToken(request.token);
    }
  }

  private sweep() {
    const now = this.now();
    for (const [k, v] of this.pending) if (v.expiresAt < now) this.pending.delete(k);
    for (const [k, v] of this.codes) if (v.expiresAt < now) this.codes.delete(k);
  }
}

const stripSlash = (s: string) => s.replace(/\/$/, "");

function redirectWith(uri: string, params: Record<string, string>, state?: string): string {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  if (state) u.searchParams.set("state", state);
  return u.href;
}

function setPageHeaders(res: Response) {
  res.set({
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    // form 제출 뒤 claude.ai로 redirect해야 해서 form-action은 제한하지 않습니다.
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
    "x-frame-options": "DENY",
    // no-referrer로 두면 브라우저가 form 제출 때 Origin: null을 보내 Origin 검사에 걸립니다.
    // same-origin은 같은 주소로만 Origin/Referer를 보내고, claude.ai 등 다른 곳에는 보내지 않습니다.
    "referrer-policy": "same-origin",
  });
}
