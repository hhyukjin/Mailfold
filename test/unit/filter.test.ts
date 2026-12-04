import { describe, expect, it } from "vitest";
import { hasNoCriteria, normalizeFilter } from "../../src/core/filter.js";
import { MailfoldError } from "../../src/core/errors.js";

describe("Filter 검증·정규화", () => {
  it("빈 입력은 빈 조건", () => {
    expect(normalizeFilter(undefined)).toEqual({});
    expect(normalizeFilter({})).toEqual({});
  });

  it("도메인은 소문자로, 앞의 @는 떼고, 중복은 제거한다", () => {
    const f = normalizeFilter({ fromDomain: ["@Coupang.com", "coupang.com", "musinsa.com"] });
    expect(f.fromDomain).toEqual(["coupang.com", "musinsa.com"]);
  });

  it("모르는 필드는 거부한다 (오타로 조건이 무시되는 사고 방지)", () => {
    expect(() => normalizeFilter({ form: ["a@b.c"] })).toThrow(MailfoldError);
  });

  it("날짜 형식과 범위를 검사한다", () => {
    expect(() => normalizeFilter({ after: "2026/01/01" })).toThrow(/YYYY-MM-DD/);
    expect(() => normalizeFilter({ after: "2026-02-01", before: "2026-01-01" })).toThrow(/앞선 날짜/);
    expect(() => normalizeFilter({ after: "2026-01-01", before: "2026-01-01" })).toThrow(/앞선 날짜/);
    expect(normalizeFilter({ after: "2026-01-01", before: "2026-01-02" })).toEqual({ after: "2026-01-01", before: "2026-01-02" });
  });

  it("빈 문자열 조건은 거부한다", () => {
    expect(() => normalizeFilter({ subjectContains: "  " })).toThrow(MailfoldError);
    expect(() => normalizeFilter({ from: [] })).toThrow(MailfoldError);
  });

  it("오류는 VALIDATION 코드와 틀린 필드 이름을 담는다", () => {
    try {
      normalizeFilter({ largerThan: -1 });
      expect.unreachable();
    } catch (e) {
      expect((e as MailfoldError).code).toBe("VALIDATION");
      expect((e as Error).message).toContain("largerThan");
    }
  });

  it("hasNoCriteria: 계정·범위만 있으면 조건 없음으로 본다", () => {
    expect(hasNoCriteria({})).toBe(true);
    expect(hasNoCriteria({ accounts: ["naver1"], scope: "all", folders: ["INBOX"] })).toBe(true);
    expect(hasNoCriteria({ unread: false })).toBe(false);
    expect(hasNoCriteria({ before: "2025-01-01" })).toBe(false);
  });
});
