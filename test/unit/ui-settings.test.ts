/**
 * 웹 UI 계정 표시 설정(닉네임·색): 기본값, 저장·불러오기, 입력 검사, 팔레트 대비.
 */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CONTRAST_BACKGROUNDS, PALETTE, UiSettings, defaultNickname } from "../../src/adapters/http/ui-settings.js";
import type { AccountInfo } from "../../src/core/types.js";
import { account } from "../support/memory-provider.js";

const accounts: AccountInfo[] = [
  account("naver1", "imap", "개인 네이버"),
  { ...account("gmail2", "gmail"), name: "홍길동" },
  account("gmail3", "gmail"),
  ...Array.from({ length: 8 }, (_, i) => account(`x${i}`)),
];

function luminance(hex: string) {
  const c = hex
    .slice(1)
    .match(/../g)!
    .map((x) => parseInt(x, 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
}
const contrast = (a: string, b: string) => {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x! + 0.05) / (y! + 0.05);
};

describe("UiSettings", () => {
  it("기본 닉네임: 별칭 → 표시 이름(NAME) → 계정 ID, 기본 색은 계정 순서대로", async () => {
    expect(defaultNickname(accounts[0]!)).toBe("개인 네이버");
    expect(defaultNickname(accounts[1]!)).toBe("홍길동");
    expect(defaultNickname(accounts[2]!)).toBe("gmail3");
    const r = await new UiSettings(() => accounts).get();
    expect(r.accounts.slice(0, 5).map((a) => a.color)).toEqual(["teal", "violet", "ochre", "magenta", "green"]);
    expect(r.accounts[5]!.color).toBe("teal2"); // 6번째부터 같은 계열 변형
    expect(r.accounts[10]!.color).toBe("teal"); // 10개 뒤에는 다시 처음부터
  });

  it("저장하면 파일에 닉네임·색 id만 남고, 새로 읽어도 같다. null은 기본값으로", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "mailfold-ui-")), "data", "ui-settings.json");
    const s = new UiSettings(() => accounts, path);
    const r = await s.update({ accounts: { gmail2: { nickname: "  학교  ", color: "green" } } });
    expect(r.accounts[1]).toMatchObject({ id: "gmail2", nickname: "학교", color: "green", defaultNickname: "홍길동", defaultColor: "violet" });
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ accounts: { gmail2: { nickname: "학교", color: "green" } } });
    const again = await new UiSettings(() => accounts, path).get();
    expect(again.accounts[1]).toMatchObject({ nickname: "학교", color: "green" });
    await s.update({ accounts: { gmail2: { nickname: null, color: null } } });
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ accounts: {} });
    expect((await s.get()).accounts[1]).toMatchObject({ nickname: "홍길동", color: "violet" });
  });

  it("팔레트에 없는 색, 없는 계정, 너무 긴·빈 닉네임은 거부하고 저장하지 않는다", async () => {
    const s = new UiSettings(() => accounts);
    await expect(s.update({ accounts: { naver1: { color: "#ff0000" } } })).rejects.toThrow("팔레트에 없는 색");
    await expect(s.update({ accounts: { nobody: { nickname: "x" } } })).rejects.toThrow("없는 계정");
    await expect(s.update({ accounts: { naver1: { nickname: "가".repeat(21) } } })).rejects.toThrow("1~20자");
    await expect(s.update({ accounts: { naver1: { nickname: "   " } } })).rejects.toThrow("1~20자");
    await expect(s.update({ accounts: { naver1: { nickname: "a\u0007b" } } })).rejects.toThrow("쓸 수 없는 글자");
    expect((await s.get()).accounts[0]).toMatchObject({ nickname: "개인 네이버", color: "teal" });
  });

  it("팔레트의 모든 색은 패널·선택 배경·화면 배경 위 글자 대비 4.5 이상 (라이트·다크)", () => {
    for (const p of PALETTE) {
      for (const bg of CONTRAST_BACKGROUNDS.light) expect(contrast(p.light, bg), `${p.id} light on ${bg}`).toBeGreaterThanOrEqual(4.5);
      for (const bg of CONTRAST_BACKGROUNDS.dark) expect(contrast(p.dark, bg), `${p.id} dark on ${bg}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("app.css의 계정 색 토큰이 팔레트와 같다", () => {
    const css = readFileSync(new URL("../../src/adapters/http/ui/app.css", import.meta.url), "utf8").toLowerCase();
    for (const p of PALETTE) {
      expect(css).toContain(`--p-${p.id}: ${p.light.toLowerCase()};`);
      expect(css).toContain(`--p-${p.id}: ${p.dark.toLowerCase()};`);
      expect(css).toContain(`.acct-${p.id} {`);
    }
  });
});
