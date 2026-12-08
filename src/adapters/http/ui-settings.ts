/**
 * 웹 UI 표시 설정: 계정마다 닉네임과 색. 로컬 웹 UI에서만 씁니다.
 *
 * - 저장 위치는 data/ui-settings.json (git 제외). 비밀 정보는 넣지 않습니다 (닉네임·색 id만).
 * - 색은 아래 팔레트에서만 고릅니다(자유 입력 없음). 팔레트의 모든 색은 패널과 선택 배경 위 글자 대비 4.5 이상입니다
 *   (test/unit/ui-settings.test.ts가 계산해 확인). 같은 값이 app.css의 --p-* 토큰에도 있습니다.
 * - 기본값: 닉네임 = 계정 별칭 → 설정의 표시 이름(NAME) → 계정 ID, 색 = 계정 순서대로 팔레트에서 자동 배정.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { validationError } from "../../core/errors.js";
import type { AccountInfo } from "../../core/types.js";

export interface PaletteColor {
  id: string;
  label: string;
  light: string;
  dark: string;
}

/** 앞의 5개는 기본 배정 순서, 뒤의 5개는 같은 계열의 변형 (계정이 6개 이상일 때). */
export const PALETTE: readonly PaletteColor[] = [
  { id: "teal", label: "청록", light: "#0E7272", dark: "#3CC0C0" },
  { id: "violet", label: "보라", light: "#6B4FC4", dark: "#A590F0" },
  { id: "ochre", label: "황토", light: "#9A5C00", dark: "#E0A040" },
  { id: "magenta", label: "자홍", light: "#B3355F", dark: "#EE7AA5" },
  { id: "green", label: "초록", light: "#2B742E", dark: "#6CC070" },
  { id: "teal2", label: "짙은 청록", light: "#0B5F6E", dark: "#6FD6D0" },
  { id: "violet2", label: "자주", light: "#8A3FB0", dark: "#C9A6F5" },
  { id: "ochre2", label: "갈색", light: "#8C5A10", dark: "#F0C070" },
  { id: "magenta2", label: "짙은 자홍", light: "#A0306A", dark: "#F5A0C0" },
  { id: "green2", label: "올리브", light: "#4D6B12", dark: "#A8D26A" },
];
/** 대비를 확인할 배경: 패널, 선택한 줄 배경(tint), 화면 배경 */
export const CONTRAST_BACKGROUNDS = { light: ["#FFFFFF", "#E5ECFB", "#F2F3F5"], dark: ["#1D2025", "#26324A", "#14161A"] } as const;

export const MAX_NICKNAME = 20;

export interface AccountDisplay {
  id: string;
  nickname: string;
  color: string;
  defaultNickname: string;
  defaultColor: string;
}

type Stored = { accounts: Record<string, { nickname?: string; color?: string }> };

const nickname = z
  .string()
  .transform((s) => s.trim())
  .refine((s) => s.length >= 1 && s.length <= MAX_NICKNAME, `닉네임은 1~${MAX_NICKNAME}자로 적어 주세요.`)
  .refine((s) => !/[\u0000-\u001f\u007f]/.test(s), "닉네임에 쓸 수 없는 글자가 있습니다.");
const updateSchema = z.object({
  accounts: z.record(
    z.string(),
    z.object({
      nickname: nickname.nullable().optional(),
      color: z
        .string()
        .refine((c) => PALETTE.some((p) => p.id === c), "팔레트에 없는 색입니다.")
        .nullable()
        .optional(),
    }),
  ),
});

export function defaultNickname(a: AccountInfo): string {
  return (a.alias || a.name || a.id).slice(0, MAX_NICKNAME);
}
export const defaultColor = (index: number) => PALETTE[index % PALETTE.length]!.id;

export class UiSettings {
  private stored: Stored = { accounts: {} };
  private loaded = false;

  /** path가 없으면 메모리에만 둡니다 (테스트, 가짜 데이터). */
  constructor(
    private readonly accounts: () => AccountInfo[],
    private readonly path?: string,
  ) {}

  private async load() {
    if (this.loaded || !this.path) return void (this.loaded = true);
    try {
      const raw = JSON.parse(await readFile(this.path, "utf8")) as Stored;
      this.stored = { accounts: typeof raw?.accounts === "object" && raw.accounts ? raw.accounts : {} };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.error(`[mailfold] ui-settings.json을 읽지 못해 기본값을 씁니다: ${e instanceof Error ? e.message : e}`);
    }
    this.loaded = true;
  }

  async get(): Promise<{ palette: readonly PaletteColor[]; accounts: AccountDisplay[] }> {
    await this.load();
    return {
      palette: PALETTE,
      accounts: this.accounts().map((a, i) => {
        const s = this.stored.accounts[a.id] ?? {};
        const dn = defaultNickname(a);
        const dc = defaultColor(i);
        return {
          id: a.id,
          nickname: s.nickname || dn,
          color: s.color && PALETTE.some((p) => p.id === s.color) ? s.color : dc,
          defaultNickname: dn,
          defaultColor: dc,
        };
      }),
    };
  }

  /** 지운 계정의 닉네임·색을 뺍니다 (없으면 아무것도 안 함) */
  async forget(id: string): Promise<void> {
    await this.load();
    if (!this.stored.accounts[id]) return;
    const next: Stored = { accounts: structuredClone(this.stored.accounts) };
    delete next.accounts[id];
    await this.save(next);
  }

  private async save(next: Stored) {
    if (this.path) {
      await mkdir(dirname(this.path), { recursive: true });
      const tmp = `${this.path}.${process.pid}.tmp`;
      await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
      await rename(tmp, this.path);
    }
    this.stored = next;
  }

  /** 바꿀 계정만 보냅니다. null이면 기본값으로 되돌립니다. */
  async update(body: unknown) {
    await this.load();
    const r = updateSchema.safeParse(body ?? {});
    if (!r.success) throw validationError(`설정이 올바르지 않습니다: ${r.error.issues.map((i) => i.message).join(", ")}`);
    const ids = new Set(this.accounts().map((a) => a.id));
    const next: Stored = { accounts: structuredClone(this.stored.accounts) };
    for (const [id, v] of Object.entries(r.data.accounts)) {
      if (!ids.has(id)) throw validationError(`없는 계정입니다: ${id}`);
      const cur = { ...(next.accounts[id] ?? {}) };
      if (v.nickname === null) delete cur.nickname;
      else if (v.nickname !== undefined) cur.nickname = v.nickname;
      if (v.color === null) delete cur.color;
      else if (v.color !== undefined) cur.color = v.color;
      if (Object.keys(cur).length) next.accounts[id] = cur;
      else delete next.accounts[id];
    }
    await this.save(next);
    return this.get();
  }
}
