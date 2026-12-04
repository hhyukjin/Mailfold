/**
 * MailProvider의 IMAP 구현 (Gmail과 일반 IMAP 공통).
 *
 * 1단계는 읽기 전용입니다. 모든 폴더는 readOnly(EXAMINE)로 열고, 본문은 BODY.PEEK로 가져오므로
 * 읽음 표시(\Seen)가 바뀌지 않습니다.
 */
import type { FetchMessageObject, ImapFlow, MessageAddressObject } from "imapflow";
import { simpleParser, type AddressObject } from "mailparser";
import type { AccountConfig } from "../config/accounts.js";
import { notFoundError, uidValidityChangedError, unsupportedError } from "../core/errors.js";
import type { Filter } from "../core/filter.js";
import { encodeMessageRef } from "../core/message-ref.js";
import type { CachedRow, CreateFolderResult, DetailOptions, FlagChange, FlagResult, MailProvider, MoveResult, SummaryCache, SummaryOptions, WarmResult } from "../core/ports.js";
import type { AccountInfo, Address, FolderSearchResult, FolderWithCounts, MessageDetail, MessageSummary } from "../core/types.js";
import type { ConnectionPool } from "../infra/connection-pool.js";
import { classifyFolders } from "./folders.js";
import { compileSearch } from "./search-compiler.js";
import { chunk, toSequenceSet } from "./uid-batches.js";

export interface ImapProviderOptions {
  /** 폴더 목록 캐시 시간 (기본 60초) */
  folderCacheMs?: number;
  /** header를 한 번에 가져오는 UID 수 (기본 250) */
  batchSize?: number;
  now?: () => number;
  /** header cache. 없으면 매번 server에서 header를 받습니다. */
  cache?: SummaryCache;
  /** cache를 server와 다시 맞추는 간격 (기본 30초). 이 시간 안의 반복 조회는 server에 flag를 다시 묻지 않습니다. */
  cacheTtlMs?: number;
}

/** 측정·테스트용 카운터 */
export interface ProviderCounters {
  headerFetched: number;
  flagsRefreshed: number;
  removed: number;
  cacheHits: number;
}

const SUBJECT_MAX = 200;

export class ImapProvider implements MailProvider {
  readonly account: AccountInfo;
  private folderCache?: { at: number; folders: FolderWithCounts[] };
  private readonly folderCacheMs: number;
  private readonly batchSize: number;
  private readonly now: () => number;
  private readonly cache?: SummaryCache;
  private readonly cacheTtlMs: number;
  readonly counters: ProviderCounters = { headerFetched: 0, flagsRefreshed: 0, removed: 0, cacheHits: 0 };

  constructor(
    private readonly config: AccountConfig,
    private readonly pool: ConnectionPool,
    opts: ImapProviderOptions = {},
  ) {
    this.account = {
      id: config.id,
      ...(config.alias ? { alias: config.alias } : {}),
      provider: config.provider,
      providerLabel: config.providerLabel,
      strategy: config.strategy,
      email: config.email,
    };
    this.folderCacheMs = opts.folderCacheMs ?? 60_000;
    this.batchSize = opts.batchSize ?? 250;
    this.now = opts.now ?? Date.now;
    this.cache = opts.cache;
    this.cacheTtlMs = opts.cacheTtlMs ?? 30_000;
  }

  async listFolders(opts: { withCounts?: boolean } = {}): Promise<FolderWithCounts[]> {
    const withCounts = opts.withCounts ?? false;
    const cached = this.folderCache;
    if (!withCounts && cached && this.now() - cached.at < this.folderCacheMs) return cached.folders;

    const folders = await this.pool.run(this.config, async (c) => {
      const list = await c.list(withCounts ? { statusQuery: { messages: true, unseen: true } } : {});
      const classified = classifyFolders(list);
      return classified.map((f, i) => ({
        ...f,
        ...(withCounts ? { messages: list[i]?.status?.messages, unseen: list[i]?.status?.unseen } : {}),
      }));
    });
    this.folderCache = { at: this.now(), folders };
    return folders;
  }

  async search(folder: string, filter: Filter): Promise<FolderSearchResult> {
    const query = compileSearch(filter, this.config.strategy);
    return this.withFolder(folder, async (c, uidValidity) => {
      const found = await c.search(query, { uid: true });
      const uids = (Array.isArray(found) ? found : []).sort((a, b) => a - b);
      return { account: this.config.id, folder, uidValidity, uids };
    });
  }

  async fetchSummaries(folder: string, uidValidity: string, uids: number[], opts: SummaryOptions = {}): Promise<MessageSummary[]> {
    if (uids.length === 0) return [];
    return this.withFolder(folder, async (c, current) => {
      if (current !== uidValidity) throw uidValidityChangedError(this.config.id, folder);
      const batch = opts.batchSize ?? this.batchSize;
      if (!this.cache) return (await this.fetchHeaders(c, uids, batch)).map((r) => this.toSummary(folder, current, r));

      await this.syncFolder(c, folder, current, batch);
      const rows = this.cache.get(this.config.id, folder, uids);
      this.counters.cacheHits += rows.length;
      // 동기화 뒤에 도착한 메일 등 cache에 없는 것은 바로 받아 넣습니다.
      const have = new Set(rows.map((r) => r.uid));
      const missing = uids.filter((u) => !have.has(u));
      if (missing.length > 0) {
        const fetched = await this.fetchHeaders(c, missing, batch);
        this.cache.upsert(this.config.id, folder, fetched);
        this.counters.headerFetched += fetched.length;
        rows.push(...fetched);
      }
      return rows.map((r) => this.toSummary(folder, current, r));
    });
  }

  /** cache를 미리 채웁니다 (server 시작 시 background로 부름). cache가 없으면 아무것도 하지 않습니다. */
  async warm(folder: string): Promise<WarmResult> {
    const before = { ...this.counters };
    if (!this.cache) return { added: 0, updated: 0, removed: 0 };
    await this.withFolder(folder, (c, current) => this.syncFolder(c, folder, current, this.batchSize));
    return {
      added: this.counters.headerFetched - before.headerFetched,
      updated: this.counters.flagsRefreshed - before.flagsRefreshed,
      removed: this.counters.removed - before.removed,
    };
  }

  /**
   * 폴더 하나를 server와 맞춥니다.
   * 1) UIDVALIDITY가 바뀌었으면 그 폴더 cache를 비웁니다.
   * 2) UID SEARCH ALL로 현재 UID 목록을 받습니다 (네이버도 수십 ms).
   * 3) 사라진 UID는 지우고, 남은 UID는 flag(와 Gmail label)만 다시 받습니다 (header 없이 받으면 네이버도 초당 수천 통).
   * 4) 새 UID만 header를 받습니다. 배치마다 저장하므로 중간에 끊겨도 다음에 이어서 받습니다.
   */
  private async syncFolder(c: ImapFlow, folder: string, current: string, batch: number): Promise<void> {
    const cache = this.cache!;
    const id = this.config.id;
    const state = cache.folderState(id, folder);
    if (!state || state.uidValidity !== current) cache.resetFolder(id, folder, current);
    else if (state.syncedAt !== undefined && this.now() - state.syncedAt < this.cacheTtlMs) return;

    const found = await c.search({ all: true }, { uid: true });
    const all = (Array.isArray(found) ? found : []).sort((a, b) => a - b);
    const allSet = new Set(all);
    const cached = cache.cachedUids(id, folder);
    const cachedSet = new Set(cached);

    const removed = cached.filter((u) => !allSet.has(u));
    cache.remove(id, folder, removed);
    this.counters.removed += removed.length;

    const gmail = this.config.strategy === "gmail";
    const existing = cached.filter((u) => allSet.has(u));
    for (const part of chunk(existing, 500)) {
      const updates: Array<{ uid: number; flags: string[]; labels?: string[] }> = [];
      for await (const m of c.fetch(toSequenceSet(part), { uid: true, flags: true, ...(gmail ? { labels: true } : {}) }, { uid: true })) {
        updates.push({ uid: m.uid, flags: [...(m.flags ?? [])], ...(m.labels ? { labels: [...m.labels] } : {}) });
      }
      cache.updateFlags(id, folder, updates);
      this.counters.flagsRefreshed += updates.length;
    }

    const added = all.filter((u) => !cachedSet.has(u));
    // 최신 메일부터 받아, 중간에 끊겨도 자주 보는 최근 메일이 먼저 cache에 들어가게 합니다.
    for (const part of chunk([...added].reverse(), batch)) {
      const rows = await this.fetchHeaders(c, part, batch);
      cache.upsert(id, folder, rows);
      this.counters.headerFetched += rows.length;
    }
    cache.markSynced(id, folder, this.now());
  }

  private async fetchHeaders(c: ImapFlow, uids: number[], batch: number): Promise<CachedRow[]> {
    const gmail = this.config.strategy === "gmail";
    const out: CachedRow[] = [];
    for (const part of chunk(uids, batch)) {
      const query = { uid: true, flags: true, envelope: true, internalDate: true, size: true, ...(gmail ? { labels: true, emailId: true } : {}) };
      for await (const m of c.fetch(toSequenceSet(part), query, { uid: true })) out.push(toRow(m));
    }
    return out;
  }

  async fetchDetail(folder: string, uidValidity: string, uid: number, opts: DetailOptions): Promise<MessageDetail> {
    const gmail = this.config.strategy === "gmail";
    return this.withFolder(folder, async (c, current) => {
      if (current !== uidValidity) throw uidValidityChangedError(this.config.id, folder);
      const m = await c.fetchOne(
        String(uid),
        { uid: true, flags: true, envelope: true, internalDate: true, size: true, source: true, ...(gmail ? { labels: true, emailId: true } : {}) },
        { uid: true },
      );
      if (!m || !m.source) throw notFoundError(`[${this.config.id}] 메일을 찾을 수 없습니다 (이미 옮겨졌거나 지워졌을 수 있습니다).`, "다시 검색해 주세요.");
      const summary = this.toSummary(folder, current, toRow(m));
      const parsed = await simpleParser(m.source, { skipImageLinks: true, skipTextToHtml: true });
      const rawText = (parsed.text ?? htmlToText(typeof parsed.html === "string" ? parsed.html : "")).trim();
      const truncated = rawText.length > opts.maxChars;
      const listUnsub = parsed.headers.get("list-unsubscribe");
      return {
        ...summary,
        to: addresses(parsed.to),
        cc: addresses(parsed.cc),
        text: truncated ? rawText.slice(0, opts.maxChars) : rawText,
        truncated,
        attachments: parsed.attachments.map((a) => ({
          filename: a.filename ?? "(이름 없음)",
          size: a.size,
          contentType: a.contentType,
        })),
        ...(listUnsub ? { listUnsubscribe: headerText(listUnsub) } : {}),
        ...(opts.includeHeaders
          ? {
              headers: Object.fromEntries(
                [...parsed.headers.entries()]
                  .filter(([k]) => !/^(received|dkim-signature|arc-|x-google-smtp-source|authentication-results)/i.test(k))
                  .map(([k, v]) => [k, headerText(v).slice(0, 500)]),
              ),
            }
          : {}),
      };
    });
  }

  // ---- 쓰기: 2단계 B에서 구현합니다. 그 전까지는 아무것도 바꾸지 않고 거부합니다. ----
  async move(_folder: string, _uidValidity: string, _uids: number[], _destination: string): Promise<MoveResult> {
    throw notYet("폴더 이동");
  }

  async setFlags(_folder: string, _uidValidity: string, _uids: number[], _change: FlagChange): Promise<FlagResult> {
    throw notYet("읽음·별표 표시");
  }

  async trash(_folder: string, _uidValidity: string, _uids: number[]): Promise<MoveResult> {
    throw notYet("휴지통 이동");
  }

  async createFolder(_path: string): Promise<CreateFolderResult> {
    throw notYet("폴더 만들기");
  }

  async close(): Promise<void> {
    // 연결은 pool이 관리합니다.
  }

  /** 폴더를 읽기 전용(EXAMINE)으로 열고 fn을 실행합니다. */
  private withFolder<T>(folder: string, fn: (c: ImapFlow, uidValidity: string) => Promise<T>): Promise<T> {
    return this.pool.run(this.config, async (c) => {
      let lock;
      try {
        lock = await c.getMailboxLock(folder, { readOnly: true });
      } catch (e) {
        const err = e as { responseText?: string; code?: string };
        if (err.code === "NotFound" || /nonexistent|not exist|no such/i.test(err.responseText ?? "")) {
          throw notFoundError(`[${this.config.id}] "${folder}" 폴더가 없습니다.`);
        }
        throw e;
      }
      try {
        const mb = c.mailbox;
        const uidValidity = mb ? String(mb.uidValidity) : "0";
        return await fn(c, uidValidity);
      } finally {
        lock.release();
      }
    });
  }

  private toSummary(folder: string, uidValidity: string, r: CachedRow): MessageSummary {
    return {
      id: encodeMessageRef({ account: this.config.id, mailbox: folder, uidValidity, uid: r.uid }),
      account: this.config.id,
      folder,
      date: r.date,
      from: { ...(r.fromName ? { name: r.fromName } : {}), address: r.fromAddress },
      subject: r.subject,
      size: r.size,
      unread: !r.flags.includes("\\Seen"),
      flagged: r.flags.includes("\\Flagged"),
      ...(r.labels ? { labels: r.labels } : {}),
      ...(r.gmailMessageId ? { gmailMessageId: r.gmailMessageId } : {}),
    };
  }
}

const notYet = (what: string) => unsupportedError(`${what}는 아직 지원하지 않습니다 (2단계 구현 중).`);

/** IMAP 응답 → cache 행 */
function toRow(m: FetchMessageObject): CachedRow {
  const env = m.envelope;
  const from = toAddress(env?.from?.[0]);
  const date = m.internalDate ? new Date(m.internalDate) : env?.date ? new Date(env.date) : undefined;
  const subject = (env?.subject ?? "").replace(/\s+/g, " ").trim();
  return {
    uid: m.uid,
    date: date && !Number.isNaN(date.getTime()) ? date.toISOString() : "",
    ...(from.name ? { fromName: from.name } : {}),
    fromAddress: from.address,
    subject: subject.length > SUBJECT_MAX ? `${subject.slice(0, SUBJECT_MAX)}…` : subject,
    size: m.size ?? 0,
    flags: [...(m.flags ?? [])],
    ...(m.labels ? { labels: [...m.labels] } : {}),
    ...(m.emailId ? { gmailMessageId: m.emailId } : {}),
  };
}

function toAddress(a?: MessageAddressObject): Address {
  if (!a) return { address: "" };
  return { ...(a.name ? { name: a.name } : {}), address: (a.address ?? "").toLowerCase() };
}

function addresses(v: AddressObject | AddressObject[] | undefined): Address[] {
  const list = Array.isArray(v) ? v : v ? [v] : [];
  return list.flatMap((o) => o.value).map((x) => ({ ...(x.name ? { name: x.name } : {}), address: (x.address ?? "").toLowerCase() }));
}

function headerText(v: unknown): string {
  if (typeof v === "string") return v;
  if (v && typeof v === "object") {
    const o = v as { text?: string; value?: unknown };
    if (typeof o.text === "string") return o.text;
    return JSON.stringify(o);
  }
  return String(v ?? "");
}

/** 아주 단순한 HTML → 텍스트 (text/plain이 없는 메일용) */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n");
}
