import { describe, expect, it } from "vitest";
import { connectionError, MailfoldError } from "../../src/core/errors.js";
import { MailService } from "../../src/core/mail-service.js";
import { account, makeMessages, MemoryProvider } from "../support/memory-provider.js";

function setup() {
  const naver1 = new MemoryProvider(account("naver1", "imap", "개인 네이버"), {
    INBOX: { role: "inbox", messages: makeMessages(30) },
    프로모션: { messages: makeMessages(10, (i) => ({ uid: 100 + i, from: "deal@coupang.com", fromName: "쿠팡", size: 5000 })) },
    "Deleted Messages": { role: "trash", messages: makeMessages(5, (i) => ({ uid: 500 + i, from: "trash@x.com" })) },
  });
  const gmail1 = new MemoryProvider(account("gmail1", "gmail"), {
    INBOX: { role: "inbox", messages: makeMessages(5, (i) => ({ gmailMessageId: `g${i}` })) },
    "[Gmail]/전체보관함": { role: "all", messages: makeMessages(8, (i) => ({ gmailMessageId: `g${i}` })) },
    "[Gmail]/휴지통": { role: "trash", messages: makeMessages(3) },
  });
  return { naver1, gmail1, service: new MailService([naver1, gmail1]) };
}

describe("MailService 검색", () => {
  it("기본 범위: Gmail은 전체보관함, 네이버는 INBOX+분류 폴더, 휴지통 제외", async () => {
    const { service, naver1, gmail1 } = setup();
    const r = await service.search({}, { limit: 5 });
    expect(r.total).toBe(30 + 10 + 8);
    expect(naver1.calls).not.toContain("search:Deleted Messages");
    expect(gmail1.calls).toContain("search:[Gmail]/전체보관함");
    expect(gmail1.calls).not.toContain("search:INBOX");
  });

  it("여러 계정·폴더를 날짜 최신순으로 합친다", async () => {
    const { service } = setup();
    const r = await service.search({}, { limit: 10 });
    const dates = r.items.map((m) => m.date);
    expect(dates).toEqual([...dates].sort().reverse());
    expect(r.items).toHaveLength(10);
  });

  it("cursor로 끝까지 넘기면 중복·누락 없이 전체를 본다", async () => {
    const { service } = setup();
    const seen = new Set<string>();
    let cursor: string | undefined;
    let pages = 0;
    do {
      const r = await service.search({}, { limit: 7, cursor });
      for (const m of r.items) {
        expect(seen.has(m.id)).toBe(false);
        seen.add(m.id);
      }
      cursor = r.nextCursor;
      pages++;
    } while (cursor && pages < 50);
    expect(seen.size).toBe(48);
  });

  it("오래된 순 정렬", async () => {
    const { service } = setup();
    const r = await service.search({ accounts: ["naver1"] }, { limit: 3, order: "date_asc" });
    expect(r.items.map((m) => m.date)).toEqual([...r.items.map((m) => m.date)].sort());
  });

  it("다른 조건의 cursor는 거부", async () => {
    const { service } = setup();
    const r = await service.search({}, { limit: 5 });
    await expect(service.search({ unread: true }, { limit: 5, cursor: r.nextCursor })).rejects.toThrow(/cursor/);
    await expect(service.search({}, { cursor: "zzz" })).rejects.toThrow(/cursor/);
  });

  it("별칭으로 계정을 고를 수 있고, 없는 계정은 목록과 함께 오류", async () => {
    const { service } = setup();
    const r = await service.search({ accounts: ["개인 네이버"], fromDomain: ["coupang.com"] });
    expect(r.total).toBe(10);
    await expect(service.search({ accounts: ["naver9"] })).rejects.toMatchObject({ code: "NOT_FOUND", hint: expect.stringContaining("naver1(개인 네이버)") });
  });

  it("folders는 계정 하나와 함께만 (INBOX는 예외), 없는 폴더는 오류", async () => {
    const { service } = setup();
    await expect(service.search({ folders: ["INBOX", "Deleted Messages"] })).rejects.toThrow(/계정을 하나만/);
    const inbox = await service.search({ folders: ["INBOX"] }, { limit: 100 });
    expect(new Set(inbox.items.map((m) => m.account)).size).toBeGreaterThan(1); // 모든 계정의 받은편지함
    expect(inbox.items.every((m) => m.folder === "INBOX")).toBe(true);
    await expect(service.search({ accounts: ["naver1"], folders: ["광고"] })).rejects.toThrow(/광고/);
    const r = await service.search({ accounts: ["naver1"], folders: ["Deleted Messages"] });
    expect(r.total).toBe(5); // 직접 지정하면 휴지통도 읽을 수 있음
  });

  it("gmailQuery: 계정 지정 없으면 Gmail만 검색하고 알려 준다, 네이버를 지정하면 오류", async () => {
    const { service } = setup();
    // 메모리 provider는 gmailQuery를 무시하므로 계정 선택만 확인합니다.
    const r = await service.search({ gmailQuery: "older_than:1y" });
    expect(r.items.every((m) => m.account === "gmail1")).toBe(true);
    expect(r.notes.join()).toContain("naver1");
    await expect(service.search({ accounts: ["naver1"], gmailQuery: "x" })).rejects.toMatchObject({ code: "UNSUPPORTED" });
  });

  it("한 계정이 실패해도 나머지 결과와 실패 내용을 함께 돌려준다", async () => {
    const { service, gmail1 } = setup();
    gmail1.failWith = connectionError("gmail1", "[gmail1] 서버에 접속할 수 없습니다");
    const r = await service.search({}, { limit: 5 });
    expect(r.total).toBe(40);
    expect(r.partial).toEqual([expect.objectContaining({ account: "gmail1", code: "CONNECTION" })]);
  });
});

describe("MailService 메일 읽기", () => {
  it("검색 결과 id로 본문을 읽는다", async () => {
    const { service } = setup();
    const r = await service.search({ accounts: ["naver1"] }, { limit: 1 });
    const m = await service.getMessage(r.items[0]!.id);
    expect(m.id).toBe(r.items[0]!.id);
  });
  it("잘못된 id, 없는 계정", async () => {
    const { service } = setup();
    await expect(service.getMessage("bad")).rejects.toThrow(/메일 참조/);
    await expect(service.getMessage("naver9:SU5CT1g:1:1")).rejects.toThrow(/naver9/);
  });
  it("UIDVALIDITY가 바뀐 id는 거부 (엉뚱한 메일을 읽지 않음)", async () => {
    const { service } = setup();
    await expect(service.getMessage("naver1:SU5CT1g:999:1")).rejects.toMatchObject({ code: "UIDVALIDITY_CHANGED" });
  });
});

describe("MailService 통계", () => {
  it("보낸 사람별 통계", async () => {
    const { service } = setup();
    const r = await service.stats({ accounts: ["naver1"] }, { groupBy: "sender", top: 2 });
    expect(r.matched).toBe(40);
    expect(r.groups[0]).toMatchObject({ key: "deal@coupang.com", label: "쿠팡", messages: 10, bytes: 50_000 });
    expect(r.truncated).toBe(false);
  });

  it("너무 많으면 최신 메일부터 한도까지만 세고 알려 준다", async () => {
    const naver = new MemoryProvider(account("naver1"), { INBOX: { role: "inbox", messages: makeMessages(100) } });
    const service = new MailService([naver], { maxStatsScan: 40 });
    const r = await service.stats({}, { groupBy: "account" });
    expect(r.matched).toBe(100);
    expect(r.scanned).toBe(40);
    expect(r.truncated).toBe(true);
    expect(r.notes[0]).toContain("100통");
  });

  it("입력 오류는 MailfoldError(VALIDATION)", async () => {
    const { service } = setup();
    await expect(service.stats({ before: "어제" }, { groupBy: "sender" })).rejects.toBeInstanceOf(MailfoldError);
  });
});
