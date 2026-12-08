/**
 * MailProvider의 IMAP 구현 (Gmail과 일반 IMAP 공통).
 *
 * 읽기는 폴더를 readOnly(EXAMINE)로 열고, 본문은 BODY.PEEK로 가져오므로 읽음 표시(\Seen)가 바뀌지 않습니다.
 * 쓰기(move, setFlags, trash, createFolder)는 SELECT로 열고 UID MOVE / UID STORE / CREATE만 씁니다.
 * 영구 삭제 명령은 보내지 않습니다. MOVE를 지원하지 않는 서버에서는 이동을 거부합니다
 * (COPY 뒤 원본을 지우는 방식은 영구 삭제 명령이 필요하므로 쓰지 않음).
 */
import type { FetchMessageObject, ImapFlow, MessageAddressObject } from "imapflow";
import { simpleParser, type AddressObject } from "mailparser";
import type { AccountConfig } from "../config/accounts.js";
import { MailfoldError, notFoundError, uidValidityChangedError, unsupportedError, validationError } from "../core/errors.js";
import type { Filter } from "../core/filter.js";
import { encodeMessageRef } from "../core/message-ref.js";
import type { CachedRow, CreateFolderResult, DetailOptions, FlagChange, FlagResult, MailProvider, MoveResult, SummaryCache, SummaryOptions, WarmResult } from "../core/ports.js";
import type { AccountInfo, Address, FolderSearchResult, FolderWithCounts, MessageDetail, MessageSummary } from "../core/types.js";
import type { ConnectionPool } from "../infra/connection-pool.js";
import { classifyFolders, resolveTrash, TrashNotFoundError } from "./folders.js";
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
      ...(config.name ? { name: config.name } : {}),
      provider: config.provider,
      providerLabel: config.providerLabel,
      strategy: config.strategy,
      email: config.email,
      ...(config.profile ? { profile: config.profile } : {}),
      ...(config.limits ? { limits: config.limits } : {}),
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

      // 많이 읽을 때(통계 등)는 폴더 전체를 한 번에 맞추는 편이 쌉니다 (30초 안에 맞췄으면 건너뜀).
      if (uids.length > SMALL_FETCH) {
        await this.syncFolder(c, folder, current, batch);
        return this.fromCache(c, folder, current, uids, batch, false);
      }
      // 화면 한 쪽(최대 100통): 폴더 전체를 맞추지 않고 그 메일들만. header는 cache에서, 읽음·별표(·label)는 서버에서 새로.
      const state = this.cache.folderState(this.config.id, folder);
      if (!state || state.uidValidity !== current) this.cache.resetFolder(this.config.id, folder, current);
      return this.fromCache(c, folder, current, uids, batch, true);
    });
  }

  /**
   * cache의 header를 쓰고, 없는 메일은 받아 넣습니다. refreshFlags면 그 메일들의 읽음·별표(·Gmail label)를 서버에서 다시 받고,
   * 서버에 더 없는 메일(그 사이 지워짐·옮겨짐)은 cache에서도 지웁니다.
   */
  private async fromCache(c: ImapFlow, folder: string, current: string, uids: number[], batch: number, refreshFlags: boolean): Promise<MessageSummary[]> {
    const cache = this.cache!;
    const id = this.config.id;
    const cachedUids = cache.get(id, folder, uids).map((r) => r.uid);
    if (refreshFlags && cachedUids.length) {
      const gmail = this.config.strategy === "gmail";
      const seen = new Set<number>();
      for (const part of chunk(cachedUids, 500)) {
        const updates: Array<{ uid: number; flags: string[]; labels?: string[] }> = [];
        for await (const m of c.fetch(toSequenceSet(part), { uid: true, flags: true, ...(gmail ? { labels: true } : {}) }, { uid: true })) {
          seen.add(m.uid);
          updates.push({ uid: m.uid, flags: [...(m.flags ?? [])], ...(m.labels ? { labels: [...m.labels] } : {}) });
        }
        cache.updateFlags(id, folder, updates);
        this.counters.flagsRefreshed += updates.length;
      }
      const gone = cachedUids.filter((u) => !seen.has(u));
      if (gone.length) {
        cache.remove(id, folder, gone);
        this.counters.removed += gone.length;
      }
    }
    const rows = cache.get(id, folder, uids);
    this.counters.cacheHits += rows.length;
    const have = new Set(rows.map((r) => r.uid));
    const missing = uids.filter((u) => !have.has(u) && !(refreshFlags && cachedUids.includes(u)));
    if (missing.length > 0) {
      const fetched = await this.fetchHeaders(c, missing, batch);
      cache.upsert(id, folder, fetched);
      this.counters.headerFetched += fetched.length;
      rows.push(...fetched);
    }
    return rows.map((r) => this.toSummary(folder, current, r));
  }

  /**
   * cache를 미리 채웁니다 (server 시작 시 background로 부름). cache가 없으면 아무것도 하지 않습니다.
   * 화면 요청을 오래 막지 않게: 지워진 메일 정리와 새 메일 header만 받고(읽음·별표는 화면이 볼 때 새로 받음),
   * header는 조각마다 연결을 따로 잡아 그 사이에 화면 요청이 끼어들 수 있게 합니다.
   */
  async warm(folder: string): Promise<WarmResult> {
    const cache = this.cache;
    if (!cache) return { added: 0, updated: 0, removed: 0 };
    const id = this.config.id;
    const plan = await this.withFolder(folder, async (c, current) => {
      const state = cache.folderState(id, folder);
      if (!state || state.uidValidity !== current) cache.resetFolder(id, folder, current);
      const found = await c.search({ all: true }, { uid: true });
      const all = new Set(Array.isArray(found) ? found : []);
      const cached = cache.cachedUids(id, folder);
      const cachedSet = new Set(cached);
      const removed = cached.filter((u) => !all.has(u));
      cache.remove(id, folder, removed);
      this.counters.removed += removed.length;
      return { uidValidity: current, removed: removed.length, added: [...all].filter((u) => !cachedSet.has(u)).sort((a, b) => b - a) };
    });
    let added = 0;
    for (const part of chunk(plan.added, this.batchSize)) {
      const stop = await this.withFolder(folder, async (c, current) => {
        if (current !== plan.uidValidity) return true; // 그 사이 폴더가 바뀜: 다음 요청이 새로 맞춤
        const rows = await this.fetchHeaders(c, part, this.batchSize);
        cache.upsert(id, folder, rows);
        this.counters.headerFetched += rows.length;
        added += rows.length;
        return false;
      });
      if (stop) break;
    }
    cache.markSynced(id, folder, this.now());
    return { added, updated: 0, removed: plan.removed };
  }

  /** 계정 cache가 마지막으로 맞춰진 때 (화면의 "마지막 동기화") */
  private caps?: string[];
  /** 서버 CAPABILITY (로그인 뒤 값, 한 번 받아 둠) */
  async capabilities(): Promise<string[]> {
    this.caps ??= await this.pool.run(this.config, async (c) => [...c.capabilities.keys()]);
    return this.caps;
  }

  cacheSyncedAt(): number | undefined {
    return this.cache?.lastSynced(this.config.id);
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
      return { ...summary, ...(await parseMessageSource(m.source, opts)) };
    });
  }

  // ---- 쓰기 (docs/architecture.md §6, §7) ----

  async move(folder: string, uidValidity: string, uids: number[], destination: string): Promise<MoveResult> {
    if (destination === folder) throw validationError(`[${this.config.id}] 같은 폴더("${folder}")로는 옮길 수 없습니다.`);
    const folders = await this.listFolders();
    const dest = folders.find((f) => f.path === destination);
    if (!dest || !dest.selectable) throw notFoundError(`[${this.config.id}] "${destination}" 폴더가 없습니다.`, "create_folder로 먼저 만들거나 list_folders로 경로를 확인해 주세요.");
    if (dest.role === "trash") throw validationError("휴지통으로 옮길 때는 trash 작업을 써 주세요 (휴지통 안전 규칙 적용).");
    return this.moveUids(folder, uidValidity, uids, destination);
  }

  async trash(folder: string, uidValidity: string, uids: number[]): Promise<MoveResult> {
    const folders = await this.listFolders();
    let trashPath: string;
    try {
      trashPath = resolveTrash(this.config.id, folders, this.config.trashFolder).path;
    } catch (e) {
      if (e instanceof TrashNotFoundError) throw new MailfoldError("TRASH_NOT_FOUND", e.message, { account: this.config.id });
      throw e;
    }
    if (trashPath === folder) throw validationError(`[${this.config.id}] 이미 휴지통에 있는 메일입니다. 휴지통에서 지우는 것은 영구 삭제라 하지 않습니다.`);
    return this.moveUids(folder, uidValidity, uids, trashPath);
  }

  async setFlags(folder: string, uidValidity: string, uids: number[], change: FlagChange): Promise<FlagResult> {
    const add: string[] = [];
    const remove: string[] = [];
    for (const [key, flag] of [["seen", "\\Seen"], ["flagged", "\\Flagged"]] as const) {
      if (change[key] === true) add.push(flag);
      if (change[key] === false) remove.push(flag);
    }
    if (add.length === 0 && remove.length === 0) throw validationError("바꿀 표시(seen, flagged)를 하나 이상 지정해 주세요.");
    return this.withWritableFolder(folder, uidValidity, async (c) => {
      const existing = await this.existingUids(c, uids);
      if (existing.length === 0) return { updated: [] };
      for (const part of chunk(existing, 500)) {
        const seq = toSequenceSet(part);
        if (add.length) await c.messageFlagsAdd(seq, add, { uid: true });
        if (remove.length) await c.messageFlagsRemove(seq, remove, { uid: true });
      }
      await this.refreshCachedFlags(c, folder, existing);
      return { updated: existing };
    });
  }

  async copy(folder: string, uidValidity: string, uids: number[], destination: string): Promise<MoveResult> {
    if (destination === folder) throw validationError(`[${this.config.id}] 같은 폴더("${folder}")로는 복사할 수 없습니다.`);
    const folders = await this.listFolders();
    const dest = folders.find((f) => f.path === destination);
    if (!dest || !dest.selectable) throw notFoundError(`[${this.config.id}] "${destination}" 폴더가 없습니다.`, "create_folder로 먼저 만들거나 list_folders로 경로를 확인해 주세요.");
    if (dest.role === "trash") throw validationError("휴지통으로는 복사하지 않습니다 (trash 작업을 써 주세요).");
    return this.withWritableFolder(folder, uidValidity, async (c) => {
      const existing = await this.existingUids(c, uids);
      const result: MoveResult = { moved: [], destination, uidMap: [] };
      for (const part of chunk(existing, 500)) {
        const r = await c.messageCopy(toSequenceSet(part), destination, { uid: true });
        if (!r) throw new MailfoldError("INTERNAL", `[${this.config.id}] "${destination}"에 복사하지 못했습니다.`, { account: this.config.id });
        result.moved.push(...part);
        if (r.uidValidity !== undefined) result.destinationUidValidity = String(r.uidValidity);
        for (const [from, to] of r.uidMap ?? []) result.uidMap.push({ from, to });
      }
      return result;
    });
  }

  async createFolder(path: string): Promise<CreateFolderResult> {
    const name = path.trim();
    if (!name) throw validationError("폴더 이름이 비어 있습니다.");
    const folders = await this.listFolders();
    if (folders.some((f) => f.path === name)) return { path: name, created: false };
    const r = await this.pool.run(this.config, (c) => c.mailboxCreate(name));
    this.folderCache = undefined;
    return { path: r.path ?? name, created: r.created !== false };
  }

  /** UID MOVE (서버가 MOVE를 지원할 때만). COPYUID가 오면 새 UID를 기록합니다. */
  private moveUids(folder: string, uidValidity: string, uids: number[], destination: string): Promise<MoveResult> {
    return this.withWritableFolder(folder, uidValidity, async (c) => {
      if (!c.capabilities.has("MOVE")) {
        throw unsupportedError(`[${this.config.id}] 이 메일 서버는 MOVE를 지원하지 않아 옮기지 않았습니다.`, "안전을 위해 원본을 지우는 방식의 이동은 쓰지 않습니다.");
      }
      const existing = await this.existingUids(c, uids);
      const result: MoveResult = { moved: [], destination, uidMap: [] };
      for (const part of chunk(existing, 500)) {
        const r = await c.messageMove(toSequenceSet(part), destination, { uid: true });
        if (!r) throw new MailfoldError("INTERNAL", `[${this.config.id}] "${destination}"로 옮기지 못했습니다.`, { account: this.config.id });
        result.moved.push(...part);
        if (r.uidValidity !== undefined) result.destinationUidValidity = String(r.uidValidity);
        for (const [from, to] of r.uidMap ?? []) result.uidMap.push({ from, to });
      }
      if (this.cache && result.moved.length) {
        this.cache.remove(this.config.id, folder, result.moved);
        this.counters.removed += result.moved.length;
      }
      return result;
    });
  }

  /** 지금 폴더에 실제로 있는 UID만 (이미 사라진 것은 빼서 멱등하게) */
  private async existingUids(c: ImapFlow, uids: number[]): Promise<number[]> {
    const wanted = [...new Set(uids.filter((u) => Number.isSafeInteger(u) && u > 0))];
    if (wanted.length === 0) return [];
    const out: number[] = [];
    for (const part of chunk(wanted, 500)) {
      const found = await c.search({ uid: toSequenceSet(part) }, { uid: true });
      if (Array.isArray(found)) out.push(...found);
    }
    return [...new Set(out)].sort((a, b) => a - b);
  }

  /** 표시를 바꾼 뒤 header cache의 flag도 서버 값으로 맞춥니다. */
  private async refreshCachedFlags(c: ImapFlow, folder: string, uids: number[]) {
    if (!this.cache || uids.length === 0) return;
    const gmail = this.config.strategy === "gmail";
    const updates: Array<{ uid: number; flags: string[]; labels?: string[] }> = [];
    for (const part of chunk(uids, 500)) {
      for await (const m of c.fetch(toSequenceSet(part), { uid: true, flags: true, ...(gmail ? { labels: true } : {}) }, { uid: true })) {
        updates.push({ uid: m.uid, flags: [...(m.flags ?? [])], ...(m.labels ? { labels: [...m.labels] } : {}) });
      }
    }
    this.cache.updateFlags(this.config.id, folder, updates);
  }

  async close(): Promise<void> {
    // 연결은 pool이 관리합니다.
  }

  /** 폴더를 쓰기(SELECT)로 열고, UIDVALIDITY가 다르면 아무것도 하지 않고 거부합니다. */
  private withWritableFolder<T>(folder: string, uidValidity: string, fn: (c: ImapFlow) => Promise<T>): Promise<T> {
    return this.withFolder(
      folder,
      async (c, current) => {
        if (current !== uidValidity) throw uidValidityChangedError(this.config.id, folder);
        return fn(c);
      },
      false,
    );
  }

  /** 폴더를 열고(기본 읽기 전용 EXAMINE) fn을 실행합니다. */
  private withFolder<T>(folder: string, fn: (c: ImapFlow, uidValidity: string) => Promise<T>, readOnly = true): Promise<T> {
    return this.pool.run(this.config, async (c) => {
      let lock;
      try {
        lock = await c.getMailboxLock(folder, { readOnly });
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

/** 본문에 박힌(cid) 이미지로 보여 줄 최대 크기 (한 장). 더 크면 웹 UI에 보이지 않습니다. */
/** 이보다 적게 읽으면(화면 한 쪽) 폴더 전체를 맞추지 않고 그 메일들만 새로 받습니다. */
const SMALL_FETCH = 200;

export const MAX_INLINE_IMAGE_BYTES = 2_000_000;
const INLINE_TYPES = /^image\/(png|jpe?g|gif|webp|bmp)$/i;

/**
 * 메일 원문(RFC 822) → 본문 정보. 글자 본문(text)은 MCP와 웹 UI가 같이 씁니다.
 * opts.withHtml이면 원래 HTML과 cid 이미지도 붙입니다 (웹 UI 원본 모양 보기 전용, 정리는 웹 UI 쪽에서).
 * 문자 집합(EUC-KR, ks_c_5601-1987 등)은 mailparser가 iconv-lite로 풉니다.
 */
export async function parseMessageSource(source: Buffer | string, opts: DetailOptions): Promise<Omit<MessageDetail, keyof MessageSummary>> {
  const parsed = await simpleParser(source, { skipImageLinks: true, skipTextToHtml: true });
  const rawText = (parsed.text ?? htmlToText(typeof parsed.html === "string" ? parsed.html : "")).trim();
  const truncated = rawText.length > opts.maxChars;
  const listUnsub = parsed.headers.get("list-unsubscribe");
  const html = typeof parsed.html === "string" && parsed.html.trim() ? parsed.html : undefined;
  return {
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
    ...(opts.withHtml
      ? {
          ...(html ? { html } : {}),
          inlineImages: parsed.attachments
            .filter((a) => a.contentId && INLINE_TYPES.test(a.contentType) && a.size <= MAX_INLINE_IMAGE_BYTES)
            .map((a) => ({ cid: a.contentId!.replace(/^<|>$/g, ""), contentType: a.contentType.toLowerCase(), content: a.content })),
        }
      : {}),
  };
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
