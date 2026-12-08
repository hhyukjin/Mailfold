/**
 * 웹 UI 색 목록(팝오버) 키보드 이동: src/adapters/http/ui/listnav.js (브라우저 모듈을 그대로 불러 검사).
 */
import { describe, expect, it } from "vitest";

const url = new URL("../../src/adapters/http/ui/listnav.js", import.meta.url).href;
const { moveIndex } = (await import(url)) as { moveIndex: (key: string, i: number, n: number, cols?: number) => number | null };

describe("moveIndex (색 목록 2열 격자, 10색)", () => {
  it("화살표: 위아래는 한 줄(2칸), 좌우는 한 칸. 끝에서 멈춤", () => {
    expect(moveIndex("ArrowDown", 0, 10, 2)).toBe(2);
    expect(moveIndex("ArrowUp", 3, 10, 2)).toBe(1);
    expect(moveIndex("ArrowRight", 3, 10, 2)).toBe(4);
    expect(moveIndex("ArrowLeft", 3, 10, 2)).toBe(2);
    expect(moveIndex("ArrowUp", 1, 10, 2)).toBe(0);
    expect(moveIndex("ArrowDown", 9, 10, 2)).toBe(9);
    expect(moveIndex("ArrowDown", 8, 10, 2)).toBe(9);
    expect(moveIndex("ArrowLeft", 0, 10, 2)).toBe(0);
  });
  it("Home·End, 이동 키가 아니면 null (Enter·Esc는 목록이 처리)", () => {
    expect(moveIndex("Home", 7, 10, 2)).toBe(0);
    expect(moveIndex("End", 0, 10, 2)).toBe(9);
    expect(moveIndex("Enter", 3, 10, 2)).toBeNull();
    expect(moveIndex("Escape", 3, 10, 2)).toBeNull();
    expect(moveIndex("ArrowDown", 0, 0)).toBeNull();
  });
});
