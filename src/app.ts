/**
 * 실행용 조립(composition root): 설정 → 연결 풀 → provider → MailService.
 * adapter(stdio, http, bench)는 이 함수로 서비스를 만들어 씁니다.
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ConfigSource } from "./config/source.js";
import { FileConfigSource } from "./config/source.js";
import { MailService, type MailServiceOptions } from "./core/mail-service.js";
import { ConnectionPool, type ConnectionPoolOptions } from "./infra/connection-pool.js";
import { ImapProvider, type ImapProviderOptions } from "./providers/imap-provider.js";

/**
 * 설정 파일(.env, config/)을 찾는 기준 폴더.
 * Claude Desktop 등은 MCP server를 다른 작업 폴더에서 띄우므로, 현재 폴더가 아니라
 * 이 파일 위치(저장소 루트)를 기본으로 씁니다. MAILFOLD_ROOT로 바꿀 수 있습니다.
 */
export function defaultRoot(): string {
  return process.env.MAILFOLD_ROOT ?? resolve(dirname(fileURLToPath(import.meta.url)), "..");
}

export interface AppOptions {
  source?: ConfigSource;
  pool?: ConnectionPoolOptions;
  provider?: ImapProviderOptions;
  service?: MailServiceOptions;
}

export interface App {
  service: MailService;
  pool: ConnectionPool;
  close(): Promise<void>;
}

export async function createApp(opts: AppOptions = {}): Promise<App> {
  const source = opts.source ?? new FileConfigSource({ rootDir: defaultRoot() });
  const accounts = await source.loadAccounts();
  const pool = new ConnectionPool(opts.pool);
  const providers = accounts.map((a) => new ImapProvider(a, pool, opts.provider));
  const service = new MailService(providers, opts.service);
  return {
    service,
    pool,
    async close() {
      await service.close();
      await pool.closeAll();
    },
  };
}
