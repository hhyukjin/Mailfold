import type { Filter } from "./filter.js";
import { notFoundError } from "./errors.js";
import type { FolderInfo, ProviderStrategy } from "./types.js";

/**
 * "어느 폴더를 볼지"를 계정 종류별로 정합니다. 폴더 이름이 아니라 역할(role)로 고르므로
 * Gmail 폴더 이름이 한국어([Gmail]/전체보관함)여도 동작합니다.
 *
 * | scope   | Gmail                       | 일반 IMAP(네이버)                                  |
 * |---------|-----------------------------|----------------------------------------------------|
 * | default | 전체보관함(\All)            | INBOX + 분류 폴더(역할 없는 일반 폴더)              |
 * | inbox   | INBOX                       | INBOX + 분류 폴더                                  |
 * | all     | \All + 스팸                 | 위 + 보낸메일함 + 스팸                              |
 *
 * 휴지통과 임시보관함은 scope로는 절대 포함하지 않습니다 (folders로 직접 지정하면 읽기는 가능).
 * Gmail에 \All이 없으면 일반 IMAP 규칙으로 대신합니다.
 */
export type Scope = NonNullable<Filter["scope"]>;

export function resolveScope(strategy: ProviderStrategy, folders: FolderInfo[], scope: Scope = "default"): string[] {
  const selectable = folders.filter((f) => f.selectable);
  const byRole = (role: string) => selectable.find((f) => f.role === role && f.roleSource !== "name-guess")?.path;
  // name-guess로 휴지통·스팸 등으로 추정된 폴더는 분류 폴더로 보지 않습니다 (안전하게 제외).
  const plain = selectable.filter((f) => !f.role).map((f) => f.path);
  const inbox = selectable.find((f) => f.role === "inbox")?.path;

  if (strategy === "gmail") {
    const all = byRole("all");
    if (all) {
      if (scope === "inbox") return inbox ? [inbox] : [];
      if (scope === "all") return compact([all, byRole("junk")]);
      return [all];
    }
  }

  const base = compact([inbox, ...plain]);
  if (scope === "all") return compact([...base, byRole("sent"), byRole("junk")]);
  return base;
}

/** folders로 직접 지정한 경우: 존재하고 선택 가능한지 확인합니다. */
export function resolveExplicitFolders(account: string, folders: FolderInfo[], wanted: string[]): string[] {
  const out: string[] = [];
  for (const w of wanted) {
    const hit = folders.find((f) => f.path === w) ?? folders.find((f) => f.path.toLowerCase() === w.toLowerCase());
    if (!hit || !hit.selectable) {
      const names = folders.filter((f) => f.selectable).map((f) => f.path).join(", ");
      throw notFoundError(`[${account}] "${w}" 폴더가 없습니다.`, `있는 폴더: ${names}`);
    }
    out.push(hit.path);
  }
  return [...new Set(out)];
}

function compact(xs: Array<string | undefined>): string[] {
  return [...new Set(xs.filter((x): x is string => !!x))];
}
