import { describe, expect, it } from "vitest";
import { fail, fit, ok } from "../../src/adapters/mcp/present.js";
import { validationError } from "../../src/core/errors.js";

describe("결과 크기 맞추기", () => {
  it("작으면 그대로", () => {
    expect(fit({ a: 1, items: [1, 2] }, 1000)).toBe('{"a":1,"items":[1,2]}');
  });
  it("크면 가장 긴 배열을 줄이고 줄인 수를 _truncated에 적는다", () => {
    const items = Array.from({ length: 500 }, (_, i) => ({ id: `id-${i}`, subject: "x".repeat(50) }));
    const text = fit({ total: 500, items }, 5000);
    expect(text.length).toBeLessThanOrEqual(5000);
    const parsed = JSON.parse(text);
    expect(parsed.total).toBe(500);
    expect(parsed.items.length).toBeGreaterThan(0);
    expect(parsed.items.length + parsed._truncated.items).toBe(500);
  });
  it("ok/fail 형식", () => {
    expect(ok({ x: 1 }).isError).toBeUndefined();
    const r = fail(validationError("잘못됨", "이렇게 하세요"));
    expect(r.isError).toBe(true);
    expect(JSON.parse((r.content[0] as { text: string }).text)).toEqual({
      error: { code: "VALIDATION", message: "잘못됨", hint: "이렇게 하세요" },
    });
  });
});
