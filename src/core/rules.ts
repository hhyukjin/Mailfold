/**
 * 계정별 동작 규칙 (docs/design-accounts.md §3.1).
 *
 * 예전에는 "Gmail이냐 아니냐"(strategy)로만 갈라서, Gmail이 아닌 서버는 모두 네이버 규칙과 네이버 안내 문구를 받았습니다.
 * 이제 profile 세 가지로 나눕니다.
 * - gmail   : Gmail 확장(label 등), 폴더 표시 제한 없음
 * - naver   : 네이버 관찰값 (폴더당 5,000통 표시, 휴지통 한 작업 1,000통) — docs/architecture.md §6.3
 * - generic : 그 밖의 IMAP 서버. 제약을 모르므로 네이버와 같은 보수적인 한도로 시작하고,
 *             옮긴 메일의 새 위치(UIDPLUS)를 알 수 없는 서버에서는 대량 작업을 막습니다.
 * 계정 설정의 limits로 한도만 바꿀 수 있습니다 (profile의 안전 규칙: EXPUNGE 금지·휴지통 확인 등은 바꿀 수 없음).
 */
import type { AccountInfo, AccountProfile } from "./types.js";

export type { AccountProfile } from "./types.js";

export interface AccountRules {
  profile: AccountProfile;
  /** 폴더당 IMAP에 보이는 최대 메일 수. null이면 제한 없음(확인하지 않음) */
  folderVisibleLimit: number | null;
  /** 휴지통으로 한 작업에서 옮기는 최대 수. null이면 제한 없음 */
  trashPerJob: number | null;
  /** 대량 작업(plan/apply)에 서버의 UIDPLUS가 필요한지 (옮긴 메일의 새 UID를 알아야 되돌리기·확인 가능) */
  bulkNeedsUidplus: boolean;
}

export const PROFILE_RULES: Readonly<Record<AccountProfile, AccountRules>> = {
  gmail: { profile: "gmail", folderVisibleLimit: null, trashPerJob: null, bulkNeedsUidplus: false },
  naver: { profile: "naver", folderVisibleLimit: 5000, trashPerJob: 1000, bulkNeedsUidplus: false },
  generic: { profile: "generic", folderVisibleLimit: 5000, trashPerJob: 1000, bulkNeedsUidplus: true },
};

/** 계정의 profile. 설정에 없으면 strategy·provider로 정합니다 (.env 계정: gmail → gmail, naver → naver, 그 밖 → generic). */
export function profileOf(a: Pick<AccountInfo, "strategy" | "provider" | "profile">): AccountProfile {
  if (a.profile) return a.profile;
  if (a.strategy === "gmail") return "gmail";
  return a.provider === "naver" ? "naver" : "generic";
}

export function rulesOf(a: Pick<AccountInfo, "strategy" | "provider" | "profile" | "limits">): AccountRules {
  const base = PROFILE_RULES[profileOf(a)];
  if (base.profile === "gmail" || !a.limits) return base;
  return {
    ...base,
    ...(a.limits.folderVisibleLimit !== undefined ? { folderVisibleLimit: a.limits.folderVisibleLimit } : {}),
    ...(a.limits.trashPerJob !== undefined ? { trashPerJob: a.limits.trashPerJob } : {}),
  };
}
