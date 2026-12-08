/**
 * 계정별 IMAP 연결 재사용.
 *
 * - 계정마다 연결 1개를 열어 두고 재사용합니다 (로그인 비용 절약, Gmail 동시 연결 제한 회피).
 * - 같은 계정의 작업은 큐로 순서대로 실행합니다. 계정끼리는 병렬입니다.
 * - 오래 쓰지 않으면(기본 5분) 연결을 닫습니다.
 * - 연결 오류는 1s → 2s → 4s 간격으로 다시 연결합니다. 인증 실패는 다시 시도하지 않습니다 (계정 잠김 방지).
 * - 작업 도중 연결이 끊기면, idempotent(다시 해도 결과가 같은) 작업만 한 번 더 시도합니다.
 */
import type { ImapFlow } from "imapflow";
import type { AccountConfig } from "../config/accounts.js";
import { classifyImapError } from "../providers/imap-errors.js";
import { createImapClient } from "../providers/imap-client.js";

export interface ConnectionPoolOptions {
  idleMs?: number;
  connectAttempts?: number;
  backoffMs?: (attempt: number) => number;
  /** 테스트에서 가짜 클라이언트를 끼우기 위한 생성 함수 */
  createClient?: (account: AccountConfig) => ImapFlow;
}

export interface RunOptions {
  /** 다시 실행해도 결과가 같은 작업인지 (읽기 작업은 true). 기본 true */
  idempotent?: boolean;
}

interface Entry {
  client?: ImapFlow;
  queue: Promise<unknown>;
  idleTimer?: NodeJS.Timeout;
  /** 풀에서 빠진 칸 (계정 삭제·변경, 풀 닫기). 하던 작업이 끝나면 연결을 닫습니다. */
  detached?: boolean;
}

export class ConnectionPool {
  private readonly entries = new Map<string, Entry>();
  private readonly idleMs: number;
  private readonly connectAttempts: number;
  private readonly backoffMs: (attempt: number) => number;
  private readonly createClient: (account: AccountConfig) => ImapFlow;
  private closed = false;
  /** 측정·테스트용: 계정별 로그인 횟수 */
  readonly connectCount = new Map<string, number>();

  constructor(opts: ConnectionPoolOptions = {}) {
    this.idleMs = opts.idleMs ?? 5 * 60_000;
    this.connectAttempts = opts.connectAttempts ?? 3;
    this.backoffMs = opts.backoffMs ?? ((n) => Math.min(30_000, 1000 * 2 ** n));
    this.createClient = opts.createClient ?? createImapClient;
  }

  /** 계정의 연결로 fn을 실행합니다. 같은 계정의 다른 작업이 끝날 때까지 기다립니다. */
  run<T>(account: AccountConfig, fn: (client: ImapFlow) => Promise<T>, opts: RunOptions = {}): Promise<T> {
    if (this.closed) return Promise.reject(new Error("연결 풀이 이미 닫혔습니다."));
    const entry = this.entry(account.id);
    const task = entry.queue.then(() => this.exec(account, entry, fn, opts.idempotent ?? true));
    // 앞 작업의 실패가 뒤 작업을 막지 않도록 큐에는 결과를 무시한 Promise를 넣습니다.
    entry.queue = task.catch(() => undefined);
    return task;
  }

  /**
   * 한 계정의 연결만 닫습니다 (계정 삭제·설정 변경 때). 새 요청은 곧바로 새 연결 칸을 쓰고,
   * 이미 줄 서 있던 작업이 끝난 뒤에 옛 연결을 닫습니다.
   */
  async close(accountId: string): Promise<void> {
    const e = this.entries.get(accountId);
    if (!e) return;
    this.entries.delete(accountId);
    e.detached = true;
    await e.queue;
    await this.dispose(e);
  }

  async closeAll(): Promise<void> {
    this.closed = true;
    for (const e of this.entries.values()) e.detached = true;
    await Promise.allSettled([...this.entries.values()].map((e) => this.dispose(e)));
    this.entries.clear();
  }

  private entry(id: string): Entry {
    let e = this.entries.get(id);
    if (!e) {
      e = { queue: Promise.resolve() };
      this.entries.set(id, e);
    }
    return e;
  }

  private async exec<T>(account: AccountConfig, entry: Entry, fn: (c: ImapFlow) => Promise<T>, idempotent: boolean): Promise<T> {
    clearTimeout(entry.idleTimer);
    try {
      const client = await this.ensureClient(account, entry);
      try {
        return await fn(client);
      } catch (e) {
        const err = classifyImapError(account, e);
        if (err.code !== "CONNECTION" || client.usable) throw err;
        // 연결이 끊겨 실패했습니다. 버리고, 다시 해도 되는 작업이면 한 번 더 합니다.
        await this.dispose(entry);
        if (!idempotent) throw err;
        const again = await this.ensureClient(account, entry);
        return await fn(again);
      }
    } catch (e) {
      throw classifyImapError(account, e);
    } finally {
      if (this.closed || entry.detached) void this.dispose(entry); // 닫는 동안 끝난 작업의 연결이 남지 않게
      else {
        entry.idleTimer = setTimeout(() => void this.dispose(entry), this.idleMs);
        entry.idleTimer.unref?.();
      }
    }
  }

  private async ensureClient(account: AccountConfig, entry: Entry): Promise<ImapFlow> {
    if (entry.client?.usable) return entry.client;
    if (entry.client) await this.dispose(entry);
    let lastErr: unknown;
    for (let attempt = 0; attempt < this.connectAttempts; attempt++) {
      if (attempt > 0) await sleep(this.backoffMs(attempt - 1));
      const client = this.createClient(account);
      try {
        await client.connect();
        this.connectCount.set(account.id, (this.connectCount.get(account.id) ?? 0) + 1);
        entry.client = client;
        return client;
      } catch (e) {
        lastErr = e;
        client.close();
        const err = classifyImapError(account, e);
        if (err.code !== "CONNECTION") throw err; // 인증 실패, 한도 초과 등은 다시 시도하지 않습니다.
      }
    }
    throw classifyImapError(account, lastErr);
  }

  private async dispose(entry: Entry): Promise<void> {
    clearTimeout(entry.idleTimer);
    const c = entry.client;
    entry.client = undefined;
    if (!c) return;
    await c.logout().catch(() => c.close());
  }
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}
