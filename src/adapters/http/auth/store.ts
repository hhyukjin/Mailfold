/**
 * OAuth 상태 저장소 (SQLite, node:sqlite). 기본 파일: <root>/data/mailfold-auth.sqlite (git 제외)
 *
 * - 등록된 client (claude.ai 등이 DCR로 등록)
 * - access/refresh token: 원문이 아니라 SHA-256 hash만 저장합니다. 파일이 새도 token을 쓸 수 없습니다.
 * - 마지막으로 쓴 TOTP counter (같은 코드 재사용 방지)
 *
 * 승인 대기 요청과 authorization code는 수명이 10분이라 메모리에만 둡니다 (재시작하면 다시 연결).
 */
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";

export type TokenKind = "access" | "refresh";

export interface StoredToken {
  kind: TokenKind;
  clientId: string;
  scopes: string[];
  resource: string;
  /** ms */
  expiresAt: number;
}

export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

export class AuthStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS clients (client_id TEXT PRIMARY KEY, info TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS tokens (
        hash TEXT PRIMARY KEY, kind TEXT NOT NULL, client_id TEXT NOT NULL,
        scopes TEXT NOT NULL, resource TEXT NOT NULL, expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
  }

  getClient(clientId: string): OAuthClientInformationFull | undefined {
    const r = this.db.prepare("SELECT info FROM clients WHERE client_id = ?").get(clientId) as { info: string } | undefined;
    return r ? (JSON.parse(r.info) as OAuthClientInformationFull) : undefined;
  }

  countClients(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM clients").get() as { n: number }).n;
  }

  saveClient(client: OAuthClientInformationFull, now: number): void {
    this.db.prepare("INSERT OR REPLACE INTO clients (client_id, info, created_at) VALUES (?, ?, ?)").run(client.client_id, JSON.stringify(client), now);
  }

  saveToken(token: string, t: StoredToken): void {
    this.db
      .prepare("INSERT INTO tokens (hash, kind, client_id, scopes, resource, expires_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(hashToken(token), t.kind, t.clientId, t.scopes.join(" "), t.resource, t.expiresAt);
  }

  getToken(token: string, kind: TokenKind): StoredToken | undefined {
    const r = this.db.prepare("SELECT kind, client_id, scopes, resource, expires_at FROM tokens WHERE hash = ? AND kind = ?").get(hashToken(token), kind) as
      | { kind: TokenKind; client_id: string; scopes: string; resource: string; expires_at: number }
      | undefined;
    if (!r) return undefined;
    return { kind: r.kind, clientId: r.client_id, scopes: r.scopes ? r.scopes.split(" ") : [], resource: r.resource, expiresAt: r.expires_at };
  }

  deleteToken(token: string): void {
    this.db.prepare("DELETE FROM tokens WHERE hash = ?").run(hashToken(token));
  }

  /** 소유자가 모든 연결을 끊을 때 (npm run auth:setup --revoke-all) */
  deleteAllTokens(): number {
    return Number(this.db.prepare("DELETE FROM tokens").run().changes);
  }

  purgeExpired(now: number): void {
    this.db.prepare("DELETE FROM tokens WHERE expires_at < ?").run(now);
  }

  getMeta(key: string): string | undefined {
    return (this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined)?.value;
  }

  setMeta(key: string, value: string): void {
    this.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(key, value);
  }

  close(): void {
    this.db.close();
  }
}
