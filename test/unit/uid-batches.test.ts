import { describe, expect, it } from "vitest";
import { chunk, toSequenceSet } from "../../src/providers/uid-batches.js";

describe("UID 묶기", () => {
  it("연속 구간을 a:b로 줄인다", () => {
    expect(toSequenceSet([1, 2, 3, 7, 9, 10])).toBe("1:3,7,9:10");
    expect(toSequenceSet([5])).toBe("5");
  });
  it("순서가 섞이고 중복이 있어도 같은 결과", () => {
    expect(toSequenceSet([10, 9, 3, 1, 2, 7, 3])).toBe("1:3,7,9:10");
  });
  it("비어 있거나 잘못된 UID만 있으면 오류 (전체 '*'로 새는 사고 방지)", () => {
    expect(() => toSequenceSet([])).toThrow();
    expect(() => toSequenceSet([0, -1])).toThrow();
  });
  it("chunk", () => {
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunk([], 3)).toEqual([]);
    expect(() => chunk([1], 0)).toThrow();
  });
});
