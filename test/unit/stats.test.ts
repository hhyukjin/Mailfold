import { describe, expect, it } from "vitest";
import { aggregate } from "../../src/core/stats.js";
import type { MessageSummary } from "../../src/core/types.js";

let n = 0;
const msg = (p: Omit<Partial<MessageSummary>, "from"> & { from: string }): MessageSummary => ({
  id: `x${++n}`,
  account: "naver1",
  folder: "INBOX",
  date: "2026-03-01T00:00:00.000Z",
  subject: "s",
  size: 100,
  unread: false,
  flagged: false,
  ...p,
  from: { address: p.from },
});

describe("통계 집계", () => {
  const items = [
    msg({ from: "a@coupang.com", size: 300, unread: true }),
    msg({ from: "A@Coupang.com", size: 200 }),
    msg({ from: "b@coupang.com", size: 100 }),
    msg({ from: "x@musinsa.com", size: 5000 }),
  ];

  it("보낸 사람별: 주소는 대소문자 무시, 수 많은 순", () => {
    const r = aggregate(items, { groupBy: "sender" });
    expect(r.groups[0]).toMatchObject({ key: "a@coupang.com", messages: 2, bytes: 500, unread: 1 });
    expect(r.total).toEqual({ messages: 4, bytes: 5600, unread: 1 });
  });

  it("도메인별, 용량 순", () => {
    const r = aggregate(items, { groupBy: "domain", metric: "bytes" });
    expect(r.groups.map((g) => g.key)).toEqual(["musinsa.com", "coupang.com"]);
    expect(r.groups[1]).toMatchObject({ messages: 3, bytes: 600 });
  });

  it("top으로 자르고 나머지 수를 알려 준다", () => {
    const r = aggregate(items, { groupBy: "sender", top: 1 });
    expect(r.groups).toHaveLength(1);
    expect(r.otherGroups).toBe(2);
  });

  it("월별은 한국 시간 기준, 최신 달부터", () => {
    const r = aggregate(
      [msg({ from: "a@x", date: "2026-02-28T16:00:00.000Z" }), msg({ from: "a@x", date: "2026-01-10T00:00:00.000Z" })],
      { groupBy: "month" },
    );
    // 2026-02-28T16:00Z = 한국 시간 3월 1일 01:00
    expect(r.groups.map((g) => g.key)).toEqual(["2026-03", "2026-01"]);
  });

  it("Gmail 같은 메일(X-GM-MSGID)이 두 폴더에 있어도 한 번만 센다", () => {
    const r = aggregate(
      [
        msg({ from: "a@x", folder: "INBOX", gmailMessageId: "100", account: "gmail1" }),
        msg({ from: "a@x", folder: "[Gmail]/전체보관함", gmailMessageId: "100", account: "gmail1" }),
        msg({ from: "a@x", folder: "INBOX", gmailMessageId: "100", account: "gmail2" }),
      ],
      { groupBy: "account" },
    );
    expect(r.total.messages).toBe(2);
  });

  it("표시 이름은 가장 많이 쓰인 것을 label로", () => {
    const a = (name: string) => ({ ...msg({ from: "n@x" }), from: { name, address: "n@x" } });
    const r = aggregate([a("쿠팡"), a("쿠팡"), a("Coupang")], { groupBy: "sender" });
    expect(r.groups[0]!.label).toBe("쿠팡");
  });

  it("같은 값이면 key 순으로 결과가 항상 같다", () => {
    const r1 = aggregate([msg({ from: "b@x" }), msg({ from: "a@x" })], { groupBy: "sender" });
    const r2 = aggregate([msg({ from: "a@x" }), msg({ from: "b@x" })], { groupBy: "sender" });
    expect(r1.groups.map((g) => g.key)).toEqual(["a@x", "b@x"]);
    expect(r2.groups.map((g) => g.key)).toEqual(["a@x", "b@x"]);
  });

  it("빈 입력", () => {
    expect(aggregate([], { groupBy: "sender" })).toEqual({ total: { messages: 0, bytes: 0, unread: 0 }, groups: [], otherGroups: 0 });
  });
});
