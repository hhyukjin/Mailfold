/**
 * 실행용 조립(composition root): 설정 → 연결 풀 → provider → MailService.
 * adapter(stdio, http, bench)는 이 함수로 서비스를 만들어 씁니다.
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ConfigSource } from "./config/source.js";
import { FileConfigSource } from "./config/source.js";
import { BulkService, MemoryAuditLog } from "./core/bulk.js";
import { MailService, type MailServiceOptions } from "./core/mail-service.js";
import { JsonlAuditLog } from "./infra/jsonl-audit.js";
import { ConnectionPool, type ConnectionPoolOptions } from "./infra/connection-pool.js";
import { SqliteSummaryCache } from "./infra/sqlite-cache.js";
import { ImapProvider, type ImapProviderOptions } from "./providers/imap-provider.js";

/**
 * 설정 파일(.env, config/)을 찾는 기준 폴더.
 * Claude Desktop 등은 MCP server를 다른 작업 폴더에서 띄우므로, 현재 폴더가 아니라
 * 이 파일 위치(저장소 루트)를 기본으로 씁니다. MAILFOLD_ROOT로 바꿀 수 있습니다.
 */
export function defaultRoot(): string {
  return process.env.MAILFOLD_ROOT ?? resolve(dirname(fileURLToPath(import.meta.url)), "..");
}

export function defaultCachePath(): string | false {
  const env = process.env.MAILFOLD_CACHE;
  if (env === "off" || env === "0" || env === "false") return false;
  return env || resolve(defaultRoot(), "data", "mailfold-cache.sqlite");
}

/** 쓰기 기록(audit) 파일. MAILFOLD_AUDIT로 바꿀 수 있습니다. */
export function defaultAuditPath(): string {
  return process.env.MAILFOLD_AUDIT || resolve(defaultRoot(), "data", "audit.jsonl");
}

export interface AppOptions {
  source?: ConfigSource;
  pool?: ConnectionPoolOptions;
  provider?: ImapProviderOptions;
  service?: MailServiceOptions;
  /**
   * header cache 파일 경로. false면 cache를 쓰지 않습니다.
   * 기본: MAILFOLD_CACHE 환경변수 → <root>/data/mailfold-cache.sqlite. MAILFOLD_CACHE=off면 끕니다.
   */
  cachePath?: string | false;
  /** audit 파일 경로. false면 메모리에만 둡니다 (테스트용). */
  auditPath?: string | false;
}

export interface App {
  service: MailService;
  bulk: BulkService;
  pool: ConnectionPool;
  close(): Promise<void>;
}

export async function createApp(opts: AppOptions = {}): Promise<App> {
  const source = opts.source ?? new FileConfigSource({ rootDir: defaultRoot() });
  const accounts = await source.loadAccounts();
  const pool = new ConnectionPool(opts.pool);
  const cachePath = opts.cachePath ?? defaultCachePath();
  const cache = cachePath ? new SqliteSummaryCache(cachePath) : undefined;
  const providers = accounts.map((a) => new ImapProvider(a, pool, { ...opts.provider, ...(cache ? { cache } : {}) }));
  const auditPath = opts.auditPath ?? defaultAuditPath();
  // 단건(update_messages)과 대량(apply) 기록을 한 곳에 남겨, 어느 쪽 jobId든 undo_job으로 되돌립니다.
  const audit = auditPath ? new JsonlAuditLog(auditPath) : new MemoryAuditLog();
  const service = new MailService(providers, { ...opts.service, audit });
  const bulk = new BulkService(service, { audit });
  return {
    service,
    bulk,
    pool,
    async close() {
      await service.close();
      await pool.closeAll();
      cache?.close();
    },
  };
}
