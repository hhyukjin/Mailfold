/**
 * header cache가 가짜 IMAP 서버의 변화(새 메일, 읽음 표시, 삭제, UIDVALIDITY)를 제대로 따라가는지 검증합니다.
 */
import { ImapFlow } from "imapflow";
import { afterEach, describe, expect, it } from "vitest";
import { MailService } from "../../src/core/mail-service.js";
import { ConnectionPool } from "../../src/infra/connection-pool.js";
import { SqliteSummaryCache } from "../../src/infra/sqlite-cache.js";
import { ImapProvider } from "../../src/providers/imap-provider.js";
import { naverLikeStorage, plainMessage, startFakeImap, testAccount, TEST_PASS, TEST_USER, type FakeImap } from "../support/fake-servers.js";

let imap: FakeImap | undefined;
let pool: ConnectionPool | undefined;
let cache: SqliteSummaryCache | undefined;
afterEach(async () => {
  await pool?.closeAll();
  await imap?.close();
  cache?.close();
  imap = pool = cache = undefined;
});

const PLUGINS = ["ID", "UIDPLUS", "MOVE", "SPECIAL-USE", "LIST-STATUS"];

async function setup(now: { t: number }) {
  imap = await startFakeImap(naverLikeStorage(), PLUGINS);
  pool = new ConnectionPool();
  cache = new SqliteSummaryCache(":memory:");
  const account = testAccount("naver1", "naver", imap.port, 1);
  const provider = new ImapProvider(account, pool, { cache, cacheTtlMs: 30_000, now: () => now.t });
  return { account, provider, service: new MailService([provider]) };
}

/** 테스트 쪽에서 서버 상태를 바꾸는 별도 연결 (Mailfold 코드가 아님) */
async function admin(port: number, fn: (c: ImapFlow) => Promise<void>) {
  const c = new ImapFlow({ host: "127.0.0.1", port, secure: true, auth: { user: TEST_USER, pass: TEST_PASS }, logger: false, tls: { rejectUnauthorized: false } });
  await c.connect();
  try {
    await fn(c);
  } finally {
    await c.logout();
  }
}

describe("header cache", () => {
  it("두 번째 조회부터는 header를 다시 받지 않는다", async () => {
    const now = { t: 1_000_000 };
    const { provider, service } = await setup(now);
    const r1 = await service.search({ scope: "inbox" });
    expect(r1.items).toHaveLength(2);
    expect(provider.counters.headerFetched).toBe(2);

    now.t += 60_000; // 유지 시간이 지나 flag만 다시 확인
    const r2 = await service.stats({}, { groupBy: "sender" });
    expect(r2.total.messages).toBe(2);
    expect(provider.counters.headerFetched).toBe(2);
    expect(provider.counters.flagsRefreshed).toBe(2);
  });

  it("유지 시간 안에서는 server에 flag도 다시 묻지 않는다", async () => {
    const now = { t: 1_000_000 };
    const { provider, service } = await setup(now);
    await service.search({});
    await service.search({});
    expect(provider.counters.flagsRefreshed).toBe(0);
    expect(provider.counters.cacheHits).toBe(4);
  });

  it("새 메일, 읽음 표시 변화, 삭제를 반영한다", async () => {
    const now = { t: 1_000_000 };
    const { account, service, provider } = await setup(now);
    await service.search({});

    await admin(account.imap.port, async (c) => {
      await c.append("INBOX", plainMessage({ from: "new@x.com", to: "me@test", subject: "새 메일", body: "b", messageId: "n1@x" }), [], new Date("2026-11-30T00:00:00Z"));
      const lock = await c.getMailboxLock("INBOX");
      try {
        await c.messageFlagsAdd({ from: "a@example.com" }, ["\\Seen"]);
        await c.messageFlagsAdd({ from: "b@example.com" }, ["\\Deleted"]);
        await c.messageDelete({ deleted: true } as never); // 테스트용 서버 조작 (Mailfold 코드에는 없음)
      } finally {
        lock.release();
      }
    });

    now.t += 60_000;
    const r = await service.search({});
    const subjects = r.items.map((m) => m.subject).sort();
    expect(subjects).toEqual(["새 메일", "안녕하세요 견적 문의"]);
    expect(r.items.find((m) => m.subject === "안녕하세요 견적 문의")!.unread).toBe(false);
    expect(provider.counters.headerFetched).toBe(3);
    expect(provider.counters.removed).toBe(1);
  });

  it("UIDVALIDITY가 바뀌면 그 폴더 cache를 비우고 다시 받는다", async () => {
    const now = { t: 1_000_000 };
    const { provider, service } = await setup(now);
    await service.search({});
    cache!.resetFolder("naver1", "INBOX", "123"); // 서버와 다른 값으로 만들어 둠
    cache!.markSynced("naver1", "INBOX", now.t);
    const r = await service.search({});
    expect(r.items).toHaveLength(2);
    expect(provider.counters.headerFetched).toBe(4);
  });

  it("warmCache는 기본 범위 폴더를 미리 채운다", async () => {
    const now = { t: 1_000_000 };
    const { service } = await setup(now);
    const w = await service.warmCache();
    expect(w.accounts).toEqual([expect.objectContaining({ account: "naver1", added: 2 })]);
    expect(cache!.cachedUids("naver1", "INBOX")).toHaveLength(2);
    const again = await service.warmCache();
    expect(again.accounts[0]).toMatchObject({ added: 0 });
  });

  it("cache를 써도 메일 상태(읽음 표시)는 바뀌지 않는다", async () => {
    const now = { t: 1_000_000 };
    const { account, service } = await setup(now);
    const flags = async () => {
      const out: string[] = [];
      await admin(account.imap.port, async (c) => {
        const lock = await c.getMailboxLock("INBOX", { readOnly: true });
        try {
          for await (const m of c.fetch("1:*", { uid: true, flags: true })) out.push(`${m.uid}:${[...(m.flags ?? [])].sort().join(",")}`);
        } finally {
          lock.release();
        }
      });
      return out;
    };
    const before = await flags();
    await service.warmCache();
    now.t += 60_000;
    await service.stats({}, { groupBy: "sender" });
    expect(await flags()).toEqual(before);
  });
});
