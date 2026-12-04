/**
 * 테스트용 메모리 MailProvider. 메일 서버 없이 core(MailService)를 빠르게 검증합니다.
 * 검색 의미는 IMAP SEARCH와 같게 흉내 냅니다 (부분 문자열, 날짜만 비교 등).
 */
import { encodeMessageRef } from "../../src/core/message-ref.js";
import { notFoundError, uidValidityChangedError, unsupportedError } from "../../src/core/errors.js";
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
  gmailMessageId?: string;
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
    private readonly folders: Record<string, { role?: FolderWithCounts["role"]; uidValidity?: string; selectable?: boolean; messages: MemMessage[] }>,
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
      messages: f.messages.length,
      unseen: f.messages.filter((m) => m.unread).length,
    }));
  }

  async search(folder: string, filter: Filter): Promise<FolderSearchResult> {
    this.calls.push(`search:${folder}`);
    if (this.failWith) throw this.failWith;
    const f = this.folder(folder);
    const uids = f.messages.filter((m) => matches(m, filter)).map((m) => m.uid).sort((a, b) => a - b);
    return { account: this.account.id, folder, uidValidity: f.uidValidity ?? "1", uids };
  }

  async fetchSummaries(folder: string, uidValidity: string, uids: number[]): Promise<MessageSummary[]> {
    this.calls.push(`fetch:${folder}:${uids.length}`);
    const f = this.folder(folder);
    if ((f.uidValidity ?? "1") !== uidValidity) throw uidValidityChangedError(this.account.id, folder);
    const set = new Set(uids);
    return f.messages.filter((m) => set.has(m.uid)).map((m) => this.summary(folder, f.uidValidity ?? "1", m));
  }

  async fetchDetail(folder: string, uidValidity: string, uid: number, opts: DetailOptions): Promise<MessageDetail> {
    const f = this.folder(folder);
    if ((f.uidValidity ?? "1") !== uidValidity) throw uidValidityChangedError(this.account.id, folder);
    const m = f.messages.find((x) => x.uid === uid);
    if (!m) throw notFoundError("메일을 찾을 수 없습니다.");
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

  // 쓰기: 2단계에서 메모리 구현을 채웁니다.
  async move(_folder: string, _uidValidity: string, _uids: number[], _destination: string): Promise<MoveResult> {
    throw unsupportedError("MemoryProvider: move 미구현");
  }

  async setFlags(_folder: string, _uidValidity: string, _uids: number[], _change: FlagChange): Promise<FlagResult> {
    throw unsupportedError("MemoryProvider: setFlags 미구현");
  }

  async trash(_folder: string, _uidValidity: string, _uids: number[]): Promise<MoveResult> {
    throw unsupportedError("MemoryProvider: trash 미구현");
  }

  async createFolder(_path: string): Promise<CreateFolderResult> {
    throw unsupportedError("MemoryProvider: createFolder 미구현");
  }

  async close() {}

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
