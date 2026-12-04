import { describe, expect, it } from "vitest";
import { compileSearch } from "../../src/providers/search-compiler.js";

describe("Filter → IMAP SEARCH", () => {
  it("조건이 없으면 ALL", () => {
    expect(compileSearch({}, "imap")).toEqual({ all: true });
  });
  it("보낸 사람 하나는 FROM, 여럿(도메인 포함)은 OR", () => {
    expect(compileSearch({ from: ["a@x.com"] }, "imap")).toEqual({ from: "a@x.com" });
    expect(compileSearch({ from: ["a@x.com"], fromDomain: ["y.com"] }, "imap")).toEqual({
      or: [{ from: "a@x.com" }, { from: "@y.com" }],
    });
  });
  it("날짜·읽음·별표·크기", () => {
    expect(
      compileSearch({ after: "2025-01-01", before: "2026-01-01", unread: true, flagged: false, largerThan: 1_000_000 }, "imap"),
    ).toEqual({ since: "2025-01-01", before: "2026-01-01", seen: false, flagged: false, larger: 1_000_000 });
  });
  it("제목·본문", () => {
    expect(compileSearch({ subjectContains: "주문", textContains: "배송" }, "imap")).toEqual({ subject: "주문", body: "배송" });
  });
  it("gmailQuery는 Gmail에서만 X-GM-RAW", () => {
    expect(compileSearch({ gmailQuery: "category:promotions" }, "gmail")).toEqual({ gmraw: "category:promotions" });
    expect(() => compileSearch({ gmailQuery: "x" }, "imap")).toThrow(/Gmail/);
  });
});
