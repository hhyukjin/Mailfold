/**
 * 테스트용 메모리 MailProvider. 메일 서버 없이 core(MailService)를 빠르게 검증합니다.
 * 검색 의미는 IMAP SEARCH와 같게 흉내 냅니다 (부분 문자열, 날짜만 비교 등).
 */
import { encodeMessageRef } from "../../src/core/message-ref.js";
import { parseMessageSource } from "../../src/providers/imap-provider.js";
import { MailfoldError, notFoundError, uidValidityChangedError, validationError } from "../../src/core/errors.js";
import type { Filter } from "../../src/core/filter.js";
import type { CreateFolderResult, DetailOptions, FlagChange, FlagResult, MailProvider, MoveResult } from "../../src/core/ports.js";
import type { AccountInfo, FolderSearchResult, FolderWithCounts, MessageDetail, MessageSummary } from "../../src/core/types.js";

export interface MemMessage {
  uid: number;
  date: string; // ISO
  from: string;
  fromName?: string;
  subject: string;
  size?: number;
  unread?: boolean;
  flagged?: boolean;
  body?: string;
  /** 있으면 메일 원문(RFC 822)으로 보고 IMAP과 같은 parser로 본문을 만듭니다 (HTML·cid·문자 집합 시험용). */
  source?: string | Buffer;
  gmailMessageId?: string;
  /** Gmail만: X-GM-LABELS (예: "\\Important") */
  labels?: string[];
}

export interface MemFolder extends Omit<FolderWithCounts, "flags" | "delimiter" | "name" | "selectable"> {
  uidValidity?: string;
  messages_?: MemMessage[];
  selectable?: boolean;
}

export class MemoryProvider implements MailProvider {
  readonly calls: string[] = [];
  failWith?: Error;

  constructor(
    readonly account: AccountInfo,
    private readonly folders: Record<string, { role?: FolderWithCounts["role"]; uidValidity?: string; selectable?: boolean; messages: MemMessage[]; visible?: number; visibleOldest?: boolean }>,
  ) {}

  async listFolders(): Promise<FolderWithCounts[]> {
    this.calls.push("listFolders");
    if (this.failWith) throw this.failWith;
    return Object.entries(this.folders).map(([path, f]) => ({
      path,
      name: path.split("/").pop()!,
      delimiter: "/",
      flags: [],
      selectable: f.selectable ?? true,
      ...(f.role ? { role: f.role, roleSource: "server" as const } : {}),
      messages: this.visibleOf(f).length,
      unseen: this.visibleOf(f).filter((m) => m.unread).length,
    }));
  }

  async search(folder: string, filter: Filter): Promise<FolderSearchResult> {
    this.calls.push(`search:${folder}`);
    if (this.failWith) throw this.failWith;
    const f = this.folder(folder);
    const uids = this.visibleOf(f).filter((m) => matches(m, filter)).map((m) => m.uid).sort((a, b) => a - b);
    return { account: this.account.id, folder, uidValidity: f.uidValidity ?? "1", uids };
  }

  async fetchSummaries(folder: string, uidValidity: string, uids: number[]): Promise<MessageSummary[]> {
    this.calls.push(`fetch:${folder}:${uids.length}`);
    const f = this.folder(folder);
    if ((f.uidValidity ?? "1") !== uidValidity) throw uidValidityChangedError(this.account.id, folder);
    const set = new Set(uids);
    return this.visibleOf(f).filter((m) => set.has(m.uid)).map((m) => this.summary(folder, f.uidValidity ?? "1", m));
  }

  async fetchDetail(folder: string, uidValidity: string, uid: number, opts: DetailOptions): Promise<MessageDetail> {
    const f = this.folder(folder);
    if ((f.uidValidity ?? "1") !== uidValidity) throw uidValidityChangedError(this.account.id, folder);
    const m = f.messages.find((x) => x.uid === uid);
    if (!m) throw notFoundError("메일을 찾을 수 없습니다.");
    if (m.source !== undefined) return { ...this.summary(folder, uidValidity, m), ...(await parseMessageSource(m.source, opts)) };
    const text = m.body ?? "";
    return {
      ...this.summary(folder, uidValidity, m),
      to: [],
      cc: [],
      text: text.slice(0, opts.maxChars),
      truncated: text.length > opts.maxChars,
      attachments: [],
    };
  }

  // 쓰기: IMAP 구현과 같은 규칙(UIDVALIDITY 확인, 멱등, 휴지통 규칙)을 메모리에서 흉내 냅니다.
  async move(folder: string, uidValidity: string, uids: number[], destination: string): Promise<MoveResult> {
    this.calls.push(`move:${folder}->${destination}:${uids.length}`);
    if (this.failWith) throw this.failWith;
    if (destination === folder) throw validationError("같은 폴더로는 옮길 수 없습니다.");
    const dest = this.folders[destination];
    if (!dest) throw notFoundError(`"${destination}" 폴더가 없습니다.`);
    if (dest.role === "trash") throw validationError("휴지통으로 옮길 때는 trash 작업을 써 주세요.");
    return this.moveUids(folder, uidValidity, uids, destination);
  }

  async trash(folder: string, uidValidity: string, uids: number[]): Promise<MoveResult> {
    this.calls.push(`trash:${folder}:${uids.length}`);
    if (this.failWith) throw this.failWith;
    const trash = Object.entries(this.folders).find(([, f]) => f.role === "trash")?.[0];
    if (!trash) throw new MailfoldError("TRASH_NOT_FOUND", `[${this.account.id}] 휴지통 폴더를 확정할 수 없어 삭제하지 않았습니다.`);
    if (trash === folder) throw validationError("이미 휴지통에 있는 메일입니다.");
    return this.moveUids(folder, uidValidity, uids, trash);
  }

  async setFlags(folder: string, uidValidity: string, uids: number[], change: FlagChange): Promise<FlagResult> {
    this.calls.push(`flags:${folder}:${uids.length}`);
    if (this.failWith) throw this.failWith;
    if (change.seen === undefined && change.flagged === undefined) throw validationError("바꿀 표시를 지정해 주세요.");
    const f = this.writable(folder, uidValidity);
    const set = new Set(uids);
    const updated: number[] = [];
    for (const m of f.messages) {
      if (!set.has(m.uid)) continue;
      if (change.seen !== undefined) m.unread = !change.seen;
      if (change.flagged !== undefined) m.flagged = change.flagged;
      updated.push(m.uid);
    }
    return { updated: updated.sort((a, b) => a - b) };
  }

  async copy(folder: string, uidValidity: string, uids: number[], destination: string): Promise<MoveResult> {
    this.calls.push(`copy:${folder}->${destination}:${uids.length}`);
    if (this.failWith) throw this.failWith;
    if (destination === folder) throw validationError("같은 폴더로는 복사할 수 없습니다.");
    const dest = this.folders[destination];
    if (!dest) throw notFoundError(`"${destination}" 폴더가 없습니다.`);
    if (dest.role === "trash") throw validationError("휴지통으로는 복사하지 않습니다.");
    const src = this.writable(folder, uidValidity);
    const set = new Set(uids);
    let next = Math.max(0, ...dest.messages.map((m) => m.uid)) + 1;
    const result: MoveResult = { moved: [], destination, destinationUidValidity: dest.uidValidity ?? "1", uidMap: [] };
    for (const m of src.messages) {
      if (!set.has(m.uid)) continue;
      const to = next++;
      dest.messages.push({ ...m, uid: to });
      result.moved.push(m.uid);
      result.uidMap.push({ from: m.uid, to });
    }
    return result;
  }

  async createFolder(path: string): Promise<CreateFolderResult> {
    this.calls.push(`create:${path}`);
    if (this.folders[path]) return { path, created: false };
    this.folders[path] = { messages: [] };
    return { path, created: true };
  }

  private moveUids(folder: string, uidValidity: string, uids: number[], destination: string): MoveResult {
    const src = this.writable(folder, uidValidity);
    const dest = this.folders[destination]!;
    // IMAP에서 안 보이는(표시 제한 밖) 메일은 UID로도 다룰 수 없습니다.
    const shown = new Set(this.visibleOf(src).map((m) => m.uid));
    const set = new Set(uids.filter((u) => shown.has(u)));
    let next = Math.max(0, ...dest.messages.map((m) => m.uid)) + 1;
    const result: MoveResult = { moved: [], destination, destinationUidValidity: dest.uidValidity ?? "1", uidMap: [] };
    src.messages = src.messages.filter((m) => {
      if (!set.has(m.uid)) return true;
      // Gmail 흉내: 전체보관함으로 옮기면 이미 거기 있는 같은 메일이면 label만 떼는 것과 같습니다.
      const existing = dest.role === "all" && m.gmailMessageId ? dest.messages.find((x) => x.gmailMessageId === m.gmailMessageId) : undefined;
      if (existing) {
        result.moved.push(m.uid);
        result.uidMap.push({ from: m.uid, to: existing.uid });
        return false;
      }
      const to = next++;
      dest.messages.push({ ...m, uid: to });
      result.moved.push(m.uid);
      result.uidMap.push({ from: m.uid, to });
      return false;
    });
    result.moved.sort((a, b) => a - b);
    return result;
  }

  private writable(folder: string, uidValidity: string) {
    const f = this.folder(folder);
    if ((f.uidValidity ?? "1") !== uidValidity) throw uidValidityChangedError(this.account.id, folder);
    return f;
  }

  async close() {}

  /**
   * 네이버 흉내: visible이 있으면 IMAP에는 UID가 큰(최신) 순서로 그만큼만 보입니다 (2026-12-04 실측: 휴지통 최신 5,000통).
   * visibleOldest면 반대로 작은 UID만 보여 "옮긴 메일이 안 보이는" 경우를 흉내 냅니다.
   */
  private visibleOf(f: { messages: MemMessage[]; visible?: number; visibleOldest?: boolean }): MemMessage[] {
    if (f.visible === undefined) return f.messages;
    const sorted = [...f.messages].sort((a, b) => a.uid - b.uid);
    return f.visibleOldest ? sorted.slice(0, f.visible) : sorted.slice(-f.visible);
  }

  private folder(path: string) {
    const f = this.folders[path];
    if (!f) throw notFoundError(`"${path}" 폴더가 없습니다.`);
    return f;
  }

  private summary(folder: string, uidValidity: string, m: MemMessage): MessageSummary {
    return {
      id: encodeMessageRef({ account: this.account.id, mailbox: folder, uidValidity, uid: m.uid }),
      account: this.account.id,
      folder,
      date: m.date,
      from: { ...(m.fromName ? { name: m.fromName } : {}), address: m.from },
      subject: m.subject,
      size: m.size ?? 1000,
      unread: m.unread ?? false,
      flagged: m.flagged ?? false,
      ...(m.gmailMessageId ? { gmailMessageId: m.gmailMessageId } : {}),
      ...(m.labels ? { labels: m.labels } : {}),
    };
  }
}

function matches(m: MemMessage, f: Filter): boolean {
  const day = m.date.slice(0, 10);
  const senders = [...(f.from ?? []), ...(f.fromDomain ?? []).map((d) => `@${d}`)];
  if (senders.length && !senders.some((s) => `${m.fromName ?? ""} ${m.from}`.toLowerCase().includes(s.toLowerCase()))) return false;
  if (f.subjectContains && !m.subject.toLowerCase().includes(f.subjectContains.toLowerCase())) return false;
  if (f.textContains && !(m.body ?? "").includes(f.textContains)) return false;
  if (f.after && day < f.after) return false;
  if (f.before && day >= f.before) return false;
  if (f.unread !== undefined && (m.unread ?? false) !== f.unread) return false;
  if (f.flagged !== undefined && (m.flagged ?? false) !== f.flagged) return false;
  if (f.largerThan !== undefined && (m.size ?? 1000) <= f.largerThan) return false;
  return true;
}

export function account(id: string, strategy: "gmail" | "imap" = "imap", alias?: string): AccountInfo {
  return { id, ...(alias ? { alias } : {}), provider: strategy === "gmail" ? "gmail" : "naver", providerLabel: id, strategy, email: `${id}@test` };
}

/** n통의 메일을 하루 간격으로 만듭니다 (uid가 클수록 최신). */
export function makeMessages(n: number, gen: (i: number) => Partial<MemMessage> = () => ({})): MemMessage[] {
  const base = Date.parse("2026-01-01T00:00:00Z");
  return Array.from({ length: n }, (_, i) => ({
    uid: i + 1,
    date: new Date(base + i * 86_400_000).toISOString(),
    from: `sender${i % 3}@example.com`,
    subject: `메일 ${i + 1}`,
    ...gen(i),
  }));
}
