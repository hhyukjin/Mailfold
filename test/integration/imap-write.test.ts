/**
 * 쓰기 기능(move, setFlags, trash, createFolder)을 가짜 IMAP 서버(hoodiecrow)로 검증합니다.
 * 실제 Gmail/네이버 계정은 쓰지 않습니다.
 */
import { ImapFlow } from "imapflow";
import { afterEach, describe, expect, it } from "vitest";
import type { AccountConfig } from "../../src/config/accounts.js";
import { MailfoldError } from "../../src/core/errors.js";
import { ConnectionPool } from "../../src/infra/connection-pool.js";
import { SqliteSummaryCache } from "../../src/infra/sqlite-cache.js";
import { ImapProvider } from "../../src/providers/imap-provider.js";
import { gmailLikeStorage, naverLikeStorage, startFakeImap, testAccount, TEST_PASS, TEST_USER, type FakeImap } from "../support/fake-servers.js";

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

async function setup(kind: "gmail" | "naver", opts: { plugins?: string[]; withCache?: boolean; account?: Partial<AccountConfig> } = {}) {
  imap = await startFakeImap(kind === "gmail" ? gmailLikeStorage() : naverLikeStorage(), opts.plugins ?? PLUGINS);
  pool = new ConnectionPool();
  if (opts.withCache) cache = new SqliteSummaryCache(":memory:");
  const account = testAccount(kind === "gmail" ? "gmail1" : "naver1", kind, imap.port, 1, opts.account);
  const p = new ImapProvider(account, pool, cache ? { cache } : {});
  const inbox = await p.search("INBOX", {});
  return { p, account, inbox };
}

/** 테스트 쪽에서 서버 상태를 읽는 별도 연결 (Mailfold 코드가 아님) */
async function peek(account: AccountConfig, folder: string) {
  const c = new ImapFlow({ host: "127.0.0.1", port: account.imap.port, secure: true, auth: { user: TEST_USER, pass: TEST_PASS }, logger: false, tls: { rejectUnauthorized: false } });
  await c.connect();
  const out: Array<{ uid: number; flags: string[]; subject: string }> = [];
  const lock = await c.getMailboxLock(folder, { readOnly: true });
  try {
    for await (const m of c.fetch("1:*", { uid: true, flags: true, envelope: true })) out.push({ uid: m.uid, flags: [...(m.flags ?? [])].sort(), subject: m.envelope?.subject ?? "" });
  } catch {
    // 빈 폴더
  } finally {
    lock.release();
    await c.logout();
  }
  return out;
}

const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return (e as MailfoldError).code ?? (e as Error).name;
  }
  return "OK";
};

describe("ImapProvider 쓰기 (가짜 IMAP 서버)", () => {
  it("읽음·별표를 켜고 끈다. 지정하지 않은 표시는 그대로", async () => {
    const { p, account, inbox } = await setup("naver");
    const [u1, u2] = inbox.uids as [number, number];
    expect(await p.setFlags("INBOX", inbox.uidValidity, [u1], { seen: true, flagged: true })).toEqual({ updated: [u1] });
    expect(await p.setFlags("INBOX", inbox.uidValidity, [u2], { seen: false })).toEqual({ updated: [u2] });
    const after = await peek(account, "INBOX");
    expect(after.find((m) => m.uid === u1)!.flags).toEqual(["\\Flagged", "\\Seen"]);
    expect(after.find((m) => m.uid === u2)!.flags).toEqual([]);
    await p.setFlags("INBOX", inbox.uidValidity, [u1], { flagged: false });
    expect((await peek(account, "INBOX")).find((m) => m.uid === u1)!.flags).toEqual(["\\Seen"]);
  });

  it("다른 폴더로 옮기고, 새 UID(COPYUID)를 돌려준다", async () => {
    const { p, account, inbox } = await setup("naver");
    const r = await p.move("INBOX", inbox.uidValidity, [inbox.uids[0]!], "업무");
    expect(r.moved).toEqual([inbox.uids[0]]);
    expect(r.destination).toBe("업무");
    expect(r.uidMap).toHaveLength(1);
    expect(r.uidMap[0]!.from).toBe(inbox.uids[0]);
    expect(r.destinationUidValidity).toMatch(/^\d+$/);
    expect((await peek(account, "INBOX")).map((m) => m.uid)).not.toContain(inbox.uids[0]);
    const moved = await peek(account, "업무");
    expect(moved.map((m) => m.uid)).toContain(r.uidMap[0]!.to);
  });

  it("이미 사라진 UID는 결과에서 빠진다 (멱등)", async () => {
    const { p, inbox } = await setup("naver");
    await p.move("INBOX", inbox.uidValidity, [inbox.uids[0]!], "업무");
    const again = await p.move("INBOX", inbox.uidValidity, [inbox.uids[0]!, 9999], "업무");
    expect(again.moved).toEqual([]);
    expect(await p.setFlags("INBOX", inbox.uidValidity, [9999], { seen: true })).toEqual({ updated: [] });
  });

  it("휴지통: 서버가 알려 준 \\Trash로만 옮긴다 (Gmail 형태)", async () => {
    const { p, account, inbox } = await setup("gmail");
    const r = await p.trash("INBOX", inbox.uidValidity, [inbox.uids[1]!]);
    expect(r.destination).toBe("[Gmail]/Trash");
    expect((await peek(account, "[Gmail]/Trash")).map((m) => m.uid)).toContain(r.uidMap[0]!.to);
    // 휴지통 안의 메일을 다시 휴지통으로 = 영구 삭제와 같으므로 거부
    const t = await p.search("[Gmail]/Trash", {});
    expect(await code(p.trash("[Gmail]/Trash", t.uidValidity, t.uids))).toBe("VALIDATION");
  });

  it("휴지통을 확정할 수 없으면 거부 (네이버 형태: 이름만 '휴지통', special-use 없음)", async () => {
    const { p, account, inbox } = await setup("naver");
    expect(await code(p.trash("INBOX", inbox.uidValidity, inbox.uids))).toBe("TRASH_NOT_FOUND");
    expect(await peek(account, "INBOX")).toHaveLength(2);
  });

  it("설정한 휴지통 폴더(trashFolder)는 쓴다", async () => {
    const { p, account, inbox } = await setup("naver", { account: { trashFolder: "휴지통" } });
    const r = await p.trash("INBOX", inbox.uidValidity, [inbox.uids[0]!]);
    expect(r.destination).toBe("휴지통");
    expect(await peek(account, "휴지통")).toHaveLength(1);
  });

  it("move로 휴지통에 넣는 것은 거부 (trash를 쓰게)", async () => {
    const { p, inbox } = await setup("gmail");
    expect(await code(p.move("INBOX", inbox.uidValidity, inbox.uids, "[Gmail]/Trash"))).toBe("VALIDATION");
  });

  it("UIDVALIDITY가 다르면 아무것도 하지 않는다", async () => {
    const { p, account, inbox } = await setup("naver");
    expect(await code(p.move("INBOX", "999", inbox.uids, "업무"))).toBe("UIDVALIDITY_CHANGED");
    expect(await code(p.setFlags("INBOX", "999", inbox.uids, { seen: true }))).toBe("UIDVALIDITY_CHANGED");
    expect((await peek(account, "INBOX")).map((m) => m.flags)).toEqual([[], ["\\Seen"]]);
  });

  it("없는 폴더로는 옮기지 않는다", async () => {
    const { p, inbox } = await setup("naver");
    expect(await code(p.move("INBOX", inbox.uidValidity, inbox.uids, "없는폴더"))).toBe("NOT_FOUND");
  });

  it("MOVE를 지원하지 않는 서버에서는 옮기지 않는다", async () => {
    const { p, account, inbox } = await setup("naver", { plugins: ["ID", "UIDPLUS", "SPECIAL-USE", "LIST-STATUS"] });
    expect(await code(p.move("INBOX", inbox.uidValidity, inbox.uids, "업무"))).toBe("UNSUPPORTED");
    expect(await peek(account, "INBOX")).toHaveLength(2);
  });

  it("복사(Gmail label 추가): 원본은 그대로, 새 UID를 돌려준다", async () => {
    const { p, account, inbox } = await setup("gmail");
    const r = await p.copy("INBOX", inbox.uidValidity, [inbox.uids[0]!, 9999], "Work");
    expect(r.moved).toEqual([inbox.uids[0]]);
    expect(r.uidMap).toHaveLength(1);
    expect(await peek(account, "INBOX")).toHaveLength(2);
    expect((await peek(account, "Work")).map((m) => m.uid)).toEqual([r.uidMap[0]!.to]);
    expect(await code(p.copy("INBOX", inbox.uidValidity, inbox.uids, "[Gmail]/Trash"))).toBe("VALIDATION");
  });

  it("폴더 만들기: 새로 만들면 created=true, 이미 있으면 false", async () => {
    const { p, inbox } = await setup("naver");
    expect(await p.createFolder("Mailfold-테스트")).toEqual({ path: "Mailfold-테스트", created: true });
    expect(await p.createFolder("Mailfold-테스트")).toMatchObject({ created: false });
    expect((await p.listFolders()).map((f) => f.path)).toContain("Mailfold-테스트");
    const r = await p.move("INBOX", inbox.uidValidity, [inbox.uids[0]!], "Mailfold-테스트");
    expect(r.moved).toHaveLength(1);
  });

  it("header cache: 옮기면 행이 빠지고, 표시를 바꾸면 flag가 갱신된다", async () => {
    const { p, inbox } = await setup("naver", { withCache: true });
    await p.fetchSummaries("INBOX", inbox.uidValidity, inbox.uids);
    expect(cache!.cachedUids("naver1", "INBOX")).toEqual(inbox.uids);
    await p.setFlags("INBOX", inbox.uidValidity, [inbox.uids[0]!], { seen: true });
    expect(cache!.get("naver1", "INBOX", [inbox.uids[0]!])[0]!.flags).toContain("\\Seen");
    await p.move("INBOX", inbox.uidValidity, [inbox.uids[0]!], "업무");
    expect(cache!.cachedUids("naver1", "INBOX")).toEqual([inbox.uids[1]]);
  });
});
