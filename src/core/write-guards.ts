/**
 * 쓰기(단건 update_messages와 대량 apply·undo)가 함께 쓰는 규칙과 도우미.
 *
 * - 일반 IMAP(네이버) 폴더 표시 제한: 2026-12-04 관찰. naver1 휴지통이 웹에서는 약 8,000통인데 IMAP에는 5,000통만 보였습니다.
 *   네이버 IMAP은 폴더당 5,000통까지만 보여 주는 것으로 보고, 옮긴 메일이 IMAP에서 안 보여 되돌리지 못하는 일을 막습니다.
 *   (docs/architecture.md §6.3.3)
 * - Gmail 전체보관함 이동은 MOVE 대신 COPY(label 추가). 휴지통에서 되돌릴 때는 떨어진 label을 다시 붙입니다.
 */
import { randomBytes } from "node:crypto";
import { MailfoldError, validationError } from "./errors.js";
import type { AuditEntry, FlagChange, MailProvider, MoveResult } from "./ports.js";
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

/** Gmail 휴지통 이동 전에 남겨 둘 label (받은편지함과 사용자 label). 원래 UID → label 목록 */
export function labelsToKeep(items: MessageSummary[]): Record<string, string[]> | undefined {
  const out: Record<string, string[]> = {};
  for (const m of items) {
    const keep = (m.labels ?? []).filter((l) => l === "\\Inbox" || !l.startsWith("\\"));
    if (keep.length) out[String(uidOf(m))] = keep;
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * 휴지통에서 꺼낸 Gmail 메일에 label을 다시 붙입니다 (label 폴더로 COPY).
 * back: 꺼낸 결과(uidMap.from = 휴지통 UID, to = 새 UID). originalOf: 휴지통 UID → 처음 UID. labels: 처음 UID → label 목록.
 * 붙인 COPY 결과와 안내문을 돌려줍니다.
 */
export async function reapplyLabels(
  p: MailProvider,
  folders: FolderWithCounts[],
  back: MoveResult,
  originalOf: (trashUid: number) => number | undefined,
  labels: Record<string, string[]>,
): Promise<{ copies: MoveResult[]; notes: string[] }> {
  const copies: MoveResult[] = [];
  const notes: string[] = [];
  if (!back.destinationUidValidity) return { copies, notes };
  const byLabel = new Map<string, number[]>();
  for (const { from: trashUid, to: newUid } of back.uidMap) {
    const original = originalOf(trashUid);
    for (const label of labels[String(original)] ?? []) byLabel.set(label, [...(byLabel.get(label) ?? []), newUid]);
  }
  for (const [label, uids] of byLabel) {
    const path = label === "\\Inbox" ? folders.find((f) => f.role === "inbox")?.path : folders.find((f) => f.path === label && f.selectable)?.path;
    if (!path) {
      notes.push(`[${p.account.id}] "${label}" label을 찾지 못해 ${uids.length}통에 다시 붙이지 못했습니다.`);
      continue;
    }
    if (path === back.destination) continue;
    try {
      copies.push(await p.copy(back.destination, back.destinationUidValidity, uids, path));
    } catch (err) {
      notes.push(`[${p.account.id}] "${label}" label을 다시 붙이지 못했습니다: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { copies, notes };
}

/**
 * 휴지통에 있는 메일이 어디에서 왔는지 audit에서 찾습니다 (가장 최근 기록).
 * 찾으면 원래 폴더와 그때의 label, 처음 UID를 돌려줍니다.
 */
export function findTrashOrigin(entries: AuditEntry[], account: string, folder: string, uidValidity: string, uid: number) {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]!;
    if (!e.ok || e.kind !== "move" || e.account !== account || e.to?.folder !== folder || e.to.uidValidity !== uidValidity) continue;
    const m = e.to.uidMap.find((x) => x.to === uid);
    if (m) return { folder: e.from.folder, original: m.from, labels: e.labels?.[String(m.from)] };
  }
  return undefined;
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
