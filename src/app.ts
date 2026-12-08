/**
 * 실행용 조립(composition root): 설정 → 연결 풀 → provider → MailService.
 * adapter(stdio, http, bench)는 이 함수로 서비스를 만들어 씁니다.
 */
import { appendFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AccountManager, type AccountEvent, type AccountManagerOptions } from "./accounts/manager.js";
import type { AccountConfig } from "./config/accounts.js";
import type { ConfigSource } from "./config/source.js";
import { FileConfigSource } from "./config/source.js";
import { BulkService, MemoryAuditLog } from "./core/bulk.js";
import { MailService, type MailServiceOptions } from "./core/mail-service.js";
import { AccountStore, defaultKeySources } from "./infra/account-store.js";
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

/** 화면에서 만든 계정의 암호화 저장소 (docs/design-accounts.md §2). MAILFOLD_ACCOUNT_STORE로 바꿀 수 있습니다. */
export function defaultAccountStore(): AccountStore {
  const dataDir = resolve(defaultRoot(), "data");
  return new AccountStore(process.env.MAILFOLD_ACCOUNT_STORE || resolve(dataDir, "accounts.json"), defaultKeySources(dataDir));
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
  /**
   * 화면에서 만든 계정 저장소. 기본: source를 주지 않으면 data/accounts.json, source를 주면 없음.
   * 파일이 없으면 아무것도 읽지 않고 키체인에도 접근하지 않습니다 (.env만 쓰는 사용자는 그대로).
   */
  accountStore?: AccountStore | false;
  accounts?: AccountManagerOptions;
}

export interface ReloadResult {
  added: string[];
  removed: string[];
  changed: string[];
}

export interface App {
  service: MailService;
  bulk: BulkService;
  pool: ConnectionPool;
  accounts: AccountManager;
  /**
   * 설정(.env, config/accounts.json, 계정 저장소)을 다시 읽어 계정을 바꿉니다. 재시작이 필요 없습니다.
   * 바뀌지 않은 계정의 연결·cache는 그대로 두고, 빠지거나 바뀐 계정의 연결만 닫습니다.
   * purge: 지운 계정 ID (header cache도 지움).
   * warm: 새로 들어오거나 바뀐 계정의 header cache를 미리 채울지 (기본 true).
   *   다른 프로세스가 바꾼 것을 따라 읽을 때는 false: cache 파일을 함께 쓰므로 바꾼 쪽만 채우면 되고,
   *   둘 다 채우면 같은 계정에 연결이 둘 생기고 같은 header를 두 번 받습니다.
   */
  reload(opts?: { purge?: string[]; warm?: boolean }): Promise<ReloadResult>;
  /** 설정 파일이 바뀌었는지 보는 값 (stdio MCP가 다른 프로세스의 변경을 알아차릴 때) */
  configVersion(): number;
  close(): Promise<void>;
}

export async function createApp(opts: AppOptions = {}): Promise<App> {
  const store = opts.accountStore === false ? undefined : (opts.accountStore ?? (opts.source ? undefined : defaultAccountStore()));
  const source = opts.source ?? new FileConfigSource({ rootDir: defaultRoot(), ...(store ? { store } : {}) });
  let configs = await source.loadAccounts();
  const pool = new ConnectionPool(opts.pool);
  const cachePath = opts.cachePath ?? defaultCachePath();
  const cache = cachePath ? new SqliteSummaryCache(cachePath) : undefined;
  const makeProvider = (a: AccountConfig) => new ImapProvider(a, pool, { ...opts.provider, ...(cache ? { cache } : {}) });
  const providers = configs.map(makeProvider);
  const auditPath = opts.auditPath ?? defaultAuditPath();
  // 단건(update_messages)과 대량(apply) 기록을 한 곳에 남겨, 어느 쪽 jobId든 undo_job으로 되돌립니다.
  const audit = auditPath ? new JsonlAuditLog(auditPath) : new MemoryAuditLog();
  const service = new MailService(providers, { ...opts.service, audit });
  const bulk = new BulkService(service, { audit });
  const eventsPath = auditPath ? resolve(dirname(auditPath), "account-events.jsonl") : undefined;
  const events = (e: AccountEvent) => {
    if (eventsPath) appendFileSync(eventsPath, `${JSON.stringify(e)}\n`, { encoding: "utf8", mode: 0o600 });
  };

  let chain: Promise<unknown> = Promise.resolve();
  const reload = (ro: { purge?: string[]; warm?: boolean } = {}): Promise<ReloadResult> => {
    const run = async (): Promise<ReloadResult> => {
      const next = await source.loadAccounts();
      const prev = new Map(configs.map((c) => [c.id, c]));
      const current = new Map(service.listAccounts().map((a) => [a.id, service.provider(a.id)!]));
      const result: ReloadResult = { added: [], removed: [], changed: [] };
      const nextProviders = next.map((c) => {
        const old = prev.get(c.id);
        if (!old) result.added.push(c.id);
        else if (JSON.stringify(old) === JSON.stringify(c)) return current.get(c.id)!;
        else result.changed.push(c.id);
        return makeProvider(c);
      });
      const nextIds = new Set(next.map((c) => c.id));
      result.removed = configs.filter((c) => !nextIds.has(c.id)).map((c) => c.id);
      const dropped = service.replaceProviders(nextProviders);
      configs = next;
      await Promise.allSettled(dropped.map((p) => pool.close(p.account.id)));
      for (const id of ro.purge ?? []) if (!nextIds.has(id)) cache?.deleteAccount(id);
      const warm = [...result.added, ...result.changed];
      if (warm.length && ro.warm !== false) void service.warmCache(warm).catch(() => undefined);
      return result;
    };
    const p = chain.then(run, run);
    chain = p.catch(() => undefined);
    return p;
  };

  const accounts = new AccountManager(store, {
    ...opts.accounts,
    runtime: {
      configs: () => configs,
      reload,
      jobsRunning: () => bulk.listJobs().some((j) => j.status === "running"),
      event: events,
      shadowedEnvIds: () => source.shadowedEnvIds?.() ?? [],
    },
  });
  return {
    service,
    bulk,
    pool,
    accounts,
    reload,
    configVersion: () => source.version?.() ?? 0,
    async close() {
      await service.close();
      await pool.closeAll();
      cache?.close();
    },
  };
}

/**
 * 계정 저장소 파일이 바뀌었는지 몇 초마다 보고, 바뀌었으면 계정을 다시 읽습니다.
 * Claude Desktop의 stdio MCP와 웹 UI(HTTP)는 서로 다른 프로세스라, 한쪽에서 계정을 바꾸면 다른 쪽이 이렇게 따라옵니다.
 * 파일의 수정 시각만 보므로 가볍고, 다시 읽다가 실패하면(키체인 잠김 등) 지금 계정을 그대로 두고 다음에 다시 시도합니다.
 */
export function watchAccountStore(app: App, everyMs = 3000): () => void {
  let seen = app.configVersion();
  let busy = false;
  let lastError = "";
  const timer = setInterval(() => {
    const v = app.configVersion();
    if (v === seen || busy) return;
    busy = true;
    // 미리 채우기는 바꾼 프로세스(웹 UI)가 합니다. 여기서는 계정만 바꾸고, header는 검색할 때 필요한 만큼 받거나 함께 쓰는 cache에서 꺼냅니다.
    app
      .reload({ warm: false })
      .then((r) => {
        seen = v;
        lastError = "";
        const parts = [r.added.length ? `추가 ${r.added.join(", ")}` : "", r.removed.length ? `제외 ${r.removed.join(", ")}` : "", r.changed.length ? `변경 ${r.changed.join(", ")}` : ""].filter(Boolean);
        if (parts.length) console.error(`[mailfold] 계정 다시 읽음: ${parts.join(" · ")}`);
      })
      .catch((e) => {
        // 3초마다 다시 시도하지만, 같은 오류는 한 번만 적습니다 (터미널이 같은 줄로 가득 차지 않게)
        const msg = e instanceof Error ? e.message : String(e);
        if (msg !== lastError) console.error(`[mailfold] 계정 저장소를 다시 읽지 못했습니다 (지금 계정 유지, 고쳐지면 자동으로 다시 읽음): ${msg}`);
        lastError = msg;
      })
      .finally(() => (busy = false));
  }, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
