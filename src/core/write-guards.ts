/**
 * 쓰기(단건 update_messages와 대량 apply·undo)가 함께 쓰는 규칙과 도우미.
 *
 * - 일반 IMAP(네이버) 폴더 표시 제한: 2026-12-04 관찰. naver1 휴지통이 웹에서는 약 8,000통인데 IMAP에는 5,000통만 보였습니다.
 *   네이버 IMAP은 폴더당 5,000통까지만 보여 주는 것으로 보고, 옮긴 메일이 IMAP에서 안 보여 되돌리지 못하는 일을 막습니다.
 *   (docs/architecture.md §6.3.3)
 * - Gmail 전체보관함 이동은 MOVE 대신 COPY(label 추가).
 * - 휴지통에서 꺼낼 때는 기록 없이 항상 받은편지함으로 (restoreTarget).
 */
import { randomBytes } from "node:crypto";
import { MailfoldError, validationError } from "./errors.js";
import type { FlagChange, MailProvider, MoveResult } from "./ports.js";
import type { FolderWithCounts, MessageSummary } from "./types.js";

/** 네이버 IMAP이 한 폴더에서 보여 주는 최대 메일 수 (관찰값) */
export const IMAP_VISIBLE_LIMIT = 5000;
/** 이 수 이상인 폴더로는 옮기지 않습니다 (여유 100통) */
export const FOLDER_GUARD = 4900;

/**
 * 일반 IMAP 계정에서 destination 폴더에 adding통을 넣어도 IMAP에서 모두 보이는지 미리 확인합니다.
 * 이미 4,900통 이상이거나, 넣은 뒤 5,000통을 넘으면 거부합니다. Gmail은 제한이 없어 확인하지 않습니다.
 */
export async function checkFolderRoom(p: MailProvider, destination: string, adding: number): Promise<void> {
  if (p.account.strategy === "gmail") return;
  const f = (await p.listFolders({ withCounts: true })).find((x) => x.path === destination);
  const count = f?.messages;
  if (count === undefined) return;
  if (count >= FOLDER_GUARD || count + adding > IMAP_VISIBLE_LIMIT) {
    const trash = f?.role === "trash";
    throw validationError(
      `[${p.account.id}] "${destination}" 폴더가 이미 ${count}통이라 옮기지 않았습니다 (네이버 IMAP은 폴더당 ${IMAP_VISIBLE_LIMIT}통까지만 보여 줘서, 넘으면 옮긴 메일을 되돌릴 수 없습니다).`,
      trash
        ? "메일 웹에서 휴지통을 비우거나, 휴지통 대신 정리용 폴더(예: Mailfold-정리)로 move한 뒤 나중에 웹에서 한꺼번에 지워 주세요."
        : "메일 웹에서 그 폴더를 정리하거나 다른 폴더(예: Mailfold-정리-2)를 만들어 옮겨 주세요.",
    );
  }
}

/**
 * 옮긴 뒤 새 UID가 destination에서 실제로 보이는지 확인합니다 (일반 IMAP만).
 * 보이지 않는 메일의 원래 UID를 돌려줍니다. 서버가 새 UID를 알려 주지 않았으면 확인할 수 없어 빈 목록입니다.
 */
export async function invisibleAfterMove(p: MailProvider, r: MoveResult): Promise<number[]> {
  if (p.account.strategy === "gmail" || !r.destinationUidValidity || r.uidMap.length === 0) return [];
  const seen = new Set((await p.fetchSummaries(r.destination, r.destinationUidValidity, r.uidMap.map((m) => m.to))).map(uidOf));
  return r.uidMap.filter((m) => !seen.has(m.to)).map((m) => m.from);
}

export function notVisibleError(account: string, destination: string, count: number) {
  return new MailfoldError(
    "NOT_VISIBLE",
    `[${account}] ${count}통을 "${destination}"로 옮겼지만 IMAP에서 보이지 않아 Mailfold로는 되돌릴 수 없습니다. 이후 작업은 멈췄습니다.`,
    { account, hint: "메일 웹에서 그 폴더를 확인해 주세요 (네이버 IMAP 폴더당 5,000통 표시 제한 추정)." },
  );
}

/**
 * Gmail 전체보관함(\All)에서 MOVE하면 Gmail 설정에 따라 결과가 달라질 수 있어,
 * 그때는 원본을 두고 label만 붙입니다(COPY). 그 밖에는 MOVE.
 */
export async function gmailSafeMove(p: MailProvider, folders: FolderWithCounts[], folder: string, uidValidity: string, uids: number[], destination: string) {
  const fromAll = p.account.strategy === "gmail" && folders.find((f) => f.path === folder)?.role === "all";
  if (fromAll) return { kind: "copy" as const, result: await p.copy(folder, uidValidity, uids, destination) };
  return { kind: "move" as const, result: await p.move(folder, uidValidity, uids, destination) };
}

/**
 * 휴지통에서 꺼낼 곳: Gmail·일반 IMAP 모두 기록 없이 항상 받은편지함(INBOX) (architecture §7.5, 2026-12-04 결정 B).
 * Gmail은 IMAP으로 휴지통에 넣으면 받은편지함 label이 항상 떨어지므로, 휴지통 → INBOX MOVE로 받은편지함에 다시 보이게 합니다.
 * 다른 사용자 label·별표·읽음 표시는 Gmail이 유지합니다(실측).
 */
export function restoreTarget(folders: FolderWithCounts[], account: string): string {
  const inbox = folders.find((f) => f.role === "inbox")?.path;
  if (!inbox) throw new MailfoldError("NOT_FOUND", `[${account}] 받은편지함을 찾지 못해 휴지통에서 꺼내지 못했습니다.`, { account });
  return inbox;
}

export function differs(m: MessageSummary, change: FlagChange): boolean {
  if (change.seen !== undefined && m.unread !== !change.seen) return true;
  if (change.flagged !== undefined && m.flagged !== change.flagged) return true;
  return false;
}

export function uidOf(m: MessageSummary): number {
  return Number(m.id.slice(m.id.lastIndexOf(":") + 1));
}

export function newId(prefix: string): string {
  return `${prefix}_${randomBytes(9).toString("base64url")}`;
}
