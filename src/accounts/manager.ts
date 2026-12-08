/**
 * 웹 UI의 계정 관리 (docs/design-accounts.md §4). 웹 UI API가 이 객체만 부릅니다.
 * - 입력 검증, 프리셋 적용, 연결 테스트(probe/account-check)
 * 비밀번호는 응답·오류·로그 어디에도 넣지 않습니다.
 */
import type { AccountConfig } from "../config/accounts.js";
import { PRESETS, idPrefixFor, presetById } from "../config/presets.js";
import { AccountInputSchema, type StoredAccount } from "../config/stored-accounts.js";
import { validationError } from "../core/errors.js";
import type { AccountStore } from "../infra/account-store.js";
import type { Lookup } from "../infra/net-guard.js";
import { checkAccount, type AccountCheck, type CheckOptions } from "../probe/account-check.js";
import { z } from "zod";

/** 연결 테스트 입력: 새 계정은 비밀번호 필수, 저장된 계정을 고칠 때는 비워 두면 저장된 비밀번호로 시험 */
export const AccountTestSchema = AccountInputSchema.extend({
  id: z.string().max(20).optional(),
  password: z.string().max(512).optional(),
});
export type AccountTestInput = z.infer<typeof AccountTestSchema>;

export interface AccountManagerOptions {
  /** 연결 테스트 함수 (테스트에서 바꿔 끼움) */
  check?: (cfg: AccountConfig, opts: CheckOptions) => Promise<AccountCheck>;
  lookup?: Lookup;
  /** 테스트 전용: 가짜 서버의 자체 서명 인증서를 받아 줌. 실제 실행 경로(app.ts)에서는 켜지 않습니다. */
  trustSelfSignedForTests?: boolean;
}

export class AccountManager {
  constructor(
    readonly store: AccountStore | undefined,
    private readonly opts: AccountManagerOptions = {},
  ) {}

  presets() {
    return PRESETS.map((p) => ({ ...p }));
  }

  /** 입력값 → 실행용 설정 (저장하지 않음). 프로필은 프리셋에서, 직접 입력은 generic. */
  toConfig(x: Omit<AccountTestInput, "password"> & { id: string; password: string }, existing?: StoredAccount): AccountConfig {
    const preset = presetById(x.preset);
    const profile = existing?.profile ?? preset?.profile ?? "generic";
    return {
      id: x.id,
      provider: preset ? preset.id : "custom",
      providerLabel: preset?.label ?? "직접 입력",
      strategy: profile === "gmail" ? "gmail" : "imap",
      profile,
      email: x.email,
      user: x.login,
      password: x.password,
      imap: { host: x.imap.host, port: x.imap.port, secure: x.imap.security === "tls" },
      smtp: { host: x.smtp.host, port: x.smtp.port, secure: x.smtp.security === "tls" },
      ...(x.folders?.trash ? { trashFolder: x.folders.trash } : {}),
      ...(x.limits ? { limits: x.limits } : {}),
      ...(this.opts.trustSelfSignedForTests ? { insecureTls: true } : {}),
      origin: "store",
    };
  }

  /** 연결 테스트. 저장된 계정 ID를 주고 비밀번호를 비우면 저장된 비밀번호로 시험합니다. */
  async test(body: unknown): Promise<AccountCheck> {
    const x = parse(AccountTestSchema, body);
    let password = x.password;
    let existing: StoredAccount | undefined;
    if (!password) {
      existing = x.id ? this.store?.get(x.id) : undefined;
      if (!existing || !this.store) throw validationError("비밀번호를 넣어 주세요.");
      password = (await this.store.configOf(existing.id)).password;
    }
    const id = x.id && /^[a-z][a-z0-9]{1,19}$/.test(x.id) ? x.id : idPrefixFor(x.preset);
    const cfg = this.toConfig({ ...x, id, password }, existing);
    const check = this.opts.check ?? checkAccount;
    return check(cfg, { allowPrivateHost: x.allowPrivateHost ?? false, ...(this.opts.lookup ? { lookup: this.opts.lookup } : {}) });
  }
}

/** zod 오류를 화면 문장으로. 입력값(비밀번호 포함)은 메시지에 넣지 않습니다. */
export function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const r = schema.safeParse(body ?? {});
  if (!r.success) throw validationError(`입력이 올바르지 않습니다: ${r.error.issues.map((i) => `${i.path.join(".") || "(전체)"} ${i.message}`).join(", ")}`);
  return r.data;
}
