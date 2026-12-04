/**
 * 실제 imapflow ↔ 가짜 IMAP 서버(hoodiecrow)로 provider·연결 풀·MailService를 검증합니다.
 * 실제 Gmail/네이버 계정은 쓰지 않습니다.
 */
import { ImapFlow } from "imapflow";
import { afterEach, describe, expect, it } from "vitest";
import type { AccountConfig } from "../../src/config/accounts.js";
import { MailService } from "../../src/core/mail-service.js";
import { ConnectionPool } from "../../src/infra/connection-pool.js";
import { ImapProvider } from "../../src/providers/imap-provider.js";
import {
  gmailLikeStorage,
  naverLikeStorage,
  plainMessage,
  startFakeImap,
  testAccount,
  TEST_PASS,
  TEST_USER,
  utf7,
  type FakeImap,
} from "../support/fake-servers.js";

let imap: FakeImap | undefined;
let pool: ConnectionPool | undefined;
afterEach(async () => {
  await pool?.closeAll();
  await imap?.close();
  imap = pool = undefined;
});

const PLUGINS = ["ID", "UIDPLUS", "MOVE", "SPECIAL-USE", "LIST-STATUS"];

/** 네이버 형태 + 프로모션 폴더에 쿠팡 메일 여러 통 */
function naverWithPromotions() {
  const storage = naverLikeStorage() as ReturnType<typeof naverLikeStorage> & { "": { folders: Record<string, unknown> } };
  storage[""].folders[utf7("프로모션")] = {
    messages: Array.from({ length: 12 }, (_, i) => ({
      raw: plainMessage({ from: "deal@coupang.com", to: "me@test", subject: `특가 ${i}`, body: `할인 ${i}`, messageId: `p${i}@coupang.com` }),
      flags: i % 2 ? ["\\Seen"] : [],
      internaldate: `${String(i + 1).padStart(2, "0")}-Nov-2026 09:00:00 +0900`,
    })),
  };
  return storage;
}

async function flagsOf(account: AccountConfig, folder: string) {
  const c = new ImapFlow({ host: "127.0.0.1", port: account.imap.port, secure: true, auth: { user: TEST_USER, pass: TEST_PASS }, logger: false, tls: { rejectUnauthorized: false } });
  await c.connect();
  const lock = await c.getMailboxLock(folder, { readOnly: true });
  const out: Record<number, string[]> = {};
  try {
    for await (const m of c.fetch("1:*", { uid: true, flags: true })) out[m.uid] = [...(m.flags ?? [])].sort();
  } finally {
    lock.release();
    await c.logout();
  }
  return out;
}

describe("ImapProvider (가짜 IMAP 서버)", () => {
  it("폴더 목록과 메일 수", async () => {
    imap = await startFakeImap(naverWithPromotions(), PLUGINS);
    pool = new ConnectionPool();
    const p = new ImapProvider(testAccount("naver1", "naver", imap.port, 1), pool);
    const folders = await p.listFolders({ withCounts: true });
    expect(folders.find((f) => f.path === "INBOX")).toMatchObject({ role: "inbox", messages: 2 });
    expect(folders.find((f) => f.path === "프로모션")).toMatchObject({ messages: 12 });
  });

  it("검색 → header 요약: 보낸 사람, 한글 제목, 날짜, 읽음 여부", async () => {
    imap = await startFakeImap(naverWithPromotions(), PLUGINS);
    pool = new ConnectionPool();
    const p = new ImapProvider(testAccount("naver1", "naver", imap.port, 1), pool);
    const r = await p.search("프로모션", { fromDomain: ["coupang.com"], after: "2026-11-05" });
    expect(r.uids.length).toBe(8); // 11/05 ~ 11/12
    const items = await p.fetchSummaries("프로모션", r.uidValidity, r.uids, { batchSize: 3 });
    expect(items).toHaveLength(8);
    expect(items[0]).toMatchObject({ account: "naver1", folder: "프로모션", from: { address: "deal@coupang.com" } });
    expect(items.map((m) => m.subject)).toContain("특가 11");
    expect(items.some((m) => m.unread) && items.some((m) => !m.unread)).toBe(true);
    expect(items[0]!.date).toMatch(/^2026-11-/);
  });

  it("본문 읽기는 읽음 표시(\\Seen)를 바꾸지 않는다", async () => {
    imap = await startFakeImap(naverWithPromotions(), PLUGINS);
    pool = new ConnectionPool();
    const account = testAccount("naver1", "naver", imap.port, 1);
    const service = new MailService([new ImapProvider(account, pool)]);
    const before = await flagsOf(account, "INBOX");
    const page = await service.search({ accounts: ["naver1"], folders: ["INBOX"], unread: true });
    expect(page.total).toBe(1);
    const m = await service.getMessage(page.items[0]!.id, { maxChars: 500 });
    expect(m.text).toContain("견적 부탁드립니다");
    expect(m.subject).toBe("안녕하세요 견적 문의");
    expect(m.unread).toBe(true);
    expect(await flagsOf(account, "INBOX")).toEqual(before);
  });

  it("검색·통계도 메일 상태를 바꾸지 않는다", async () => {
    imap = await startFakeImap(naverWithPromotions(), PLUGINS);
    pool = new ConnectionPool();
    const account = testAccount("naver1", "naver", imap.port, 1);
    const service = new MailService([new ImapProvider(account, pool)]);
    const before = await flagsOf(account, "프로모션");
    await service.search({}, { limit: 50 });
    await service.stats({}, { groupBy: "sender" });
    expect(await flagsOf(account, "프로모션")).toEqual(before);
  });

  it("UIDVALIDITY가 다르면 거부", async () => {
    imap = await startFakeImap(naverWithPromotions(), PLUGINS);
    pool = new ConnectionPool();
    const p = new ImapProvider(testAccount("naver1", "naver", imap.port, 1), pool);
    await expect(p.fetchSummaries("INBOX", "999999", [1])).rejects.toMatchObject({ code: "UIDVALIDITY_CHANGED" });
  });

  it("없는 폴더는 NOT_FOUND", async () => {
    imap = await startFakeImap(naverWithPromotions(), PLUGINS);
    pool = new ConnectionPool();
    const p = new ImapProvider(testAccount("naver1", "naver", imap.port, 1), pool);
    await expect(p.search("없는폴더", {})).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("Gmail 형태: 기본 범위는 All Mail", async () => {
    imap = await startFakeImap(gmailLikeStorage(), [...PLUGINS, "X-GM-EXT-1"]);
    pool = new ConnectionPool();
    const service = new MailService([new ImapProvider(testAccount("gmail1", "gmail", imap.port, 1), pool)]);
    const r = await service.search({});
    // 가짜 서버의 All Mail은 비어 있고 INBOX에 2통이 있습니다. 기본 범위가 INBOX가 아님을 확인합니다.
    expect(r.total).toBe(0);
    const inbox = await service.search({ scope: "inbox" });
    expect(inbox.total).toBe(2);
  });

  it("네이버 형태: 통계가 INBOX + 분류 폴더를 합친다", async () => {
    imap = await startFakeImap(naverWithPromotions(), PLUGINS);
    pool = new ConnectionPool();
    const service = new MailService([new ImapProvider(testAccount("naver1", "naver", imap.port, 1), pool)]);
    const r = await service.stats({}, { groupBy: "domain" });
    expect(r.groups[0]).toMatchObject({ key: "coupang.com", messages: 12 });
    expect(r.total.messages).toBe(14);
  });
});

describe("ConnectionPool", () => {
  it("여러 작업이 연결 하나를 재사용한다", async () => {
    imap = await startFakeImap(naverWithPromotions(), PLUGINS);
    pool = new ConnectionPool();
    const service = new MailService([new ImapProvider(testAccount("naver1", "naver", imap.port, 1), pool)]);
    await Promise.all([service.search({}), service.stats({}, { groupBy: "sender" }), service.listFolders()]);
    await service.search({ unread: true });
    expect(pool.connectCount.get("naver1")).toBe(1);
  });

  it("인증 실패는 다시 시도하지 않고 AUTH 오류", async () => {
    imap = await startFakeImap(naverWithPromotions(), PLUGINS);
    pool = new ConnectionPool({ backoffMs: () => 1 });
    const bad = testAccount("naver1", "naver", imap.port, 1, { password: "wrong" });
    const p = new ImapProvider(bad, pool);
    await expect(p.listFolders()).rejects.toMatchObject({ code: "AUTH" });
    expect(pool.connectCount.get("naver1")).toBeUndefined();
  });

  it("접속할 수 없으면 정해진 횟수만 다시 시도하고 CONNECTION 오류", async () => {
    pool = new ConnectionPool({ connectAttempts: 2, backoffMs: () => 1 });
    const p = new ImapProvider(testAccount("naver1", "naver", 1, 1), pool);
    await expect(p.listFolders()).rejects.toMatchObject({ code: "CONNECTION" });
  });

  it("작업 도중 연결이 끊기면 다시 연결해 한 번 더 한다 (읽기 작업)", async () => {
    imap = await startFakeImap(naverWithPromotions(), PLUGINS);
    pool = new ConnectionPool({ backoffMs: () => 1 });
    const account = testAccount("naver1", "naver", imap.port, 1);
    const p = new ImapProvider(account, pool, { folderCacheMs: 0 });
    await p.listFolders();
    // 열려 있는 연결을 강제로 끊습니다.
    await pool.run(account, async (c) => {
      c.close();
    });
    const folders = await p.listFolders();
    expect(folders.length).toBeGreaterThan(0);
    expect(pool.connectCount.get("naver1")).toBe(2);
  });

  it("한 계정이 실패해도 다른 계정 결과는 나온다", async () => {
    imap = await startFakeImap(naverWithPromotions(), PLUGINS);
    pool = new ConnectionPool({ backoffMs: () => 1 });
    const good = new ImapProvider(testAccount("naver1", "naver", imap.port, 1), pool);
    const bad = new ImapProvider(testAccount("naver2", "naver", imap.port, 1, { password: "wrong" }), pool);
    const r = await new MailService([good, bad]).stats({}, { groupBy: "account" });
    expect(r.groups.map((g) => g.key)).toEqual(["naver1"]);
    expect(r.partial).toEqual([expect.objectContaining({ account: "naver2", code: "AUTH" })]);
  });
});
