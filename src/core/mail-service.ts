/**
 * MailService: 여러 계정을 한 번에 다루는 읽기 기능 (1단계).
 *
 * - 계정끼리는 병렬, 한 계정 안에서는 provider(연결 1개)가 순서대로 처리합니다.
 * - 한 계정이 실패해도 나머지 결과는 돌려주고, 실패는 partial에 적습니다.
 * - 메일 본문은 get_message에서만 가져오고, 검색·통계는 header만 씁니다.
 */
import { asMailfoldError, MailfoldError, notFoundError, unsupportedError, validationError } from "./errors.js";
import { normalizeFilter, type Filter } from "./filter.js";
import { decodeMessageRef, encodeMessageRef, type MessageRef } from "./message-ref.js";
import type { AuditEntry, AuditLog, CreateFolderResult, FlagChange, MailProvider, MoveResult } from "./ports.js";
import { checkFolderRoom, checkTrashRoom, differs, gmailSafeMove, invisibleAfterMove, lostMails, newId, restoreTarget, trashNoteFor, uidOf, type LostMail } from "./write-guards.js";
import { resolveExplicitFolders, resolveScope } from "./scope.js";
import { aggregate, type GroupBy, type Metric, type StatsResult } from "./stats.js";
import type {
  AccountInfo,
  FolderSearchResult,
  FolderWithCounts,
  MessageDetail,
  MessageSummary,
  PartialFailure,
} from "./types.js";

export interface MailServiceOptions {
  /** stats가 한 번에 훑는 최대 메일 수. 넘으면 최신 메일부터 이만큼만 셉니다. */
  maxStatsScan?: number;
  /** month 묶음 시간대 */
  timeZone?: string;
  /** 쓰기 기록. 있으면 update_messages도 기록하고 jobId를 돌려줘 undo_job으로 되돌릴 수 있습니다. */
  audit?: AuditLog;
  via?: AuditEntry["via"];
}

export interface SearchOptions {
  limit?: number;
  order?: "date_desc" | "date_asc";
  cursor?: string;
}

export interface SearchPage {
  total: number;
  items: MessageSummary[];
  nextCursor?: string;
  partial: PartialFailure[];
  notes: string[];
}

export interface StatsOptions {
  groupBy: GroupBy;
  metric?: Metric;
  top?: number;
}

export interface StatsReport extends StatsResult {
  /** 조건에 맞은 전체 수 (Gmail 중복 제거 전) */
  matched: number;
  /** 실제로 header를 읽어 센 수 */
  scanned: number;
  truncated: boolean;
  tookMs: number;
  partial: PartialFailure[];
  notes: string[];
}

/** update_messages가 한 번에 받는 최대 메일 수 (§8.2) */
export const MAX_UPDATE_IDS = 50;

export type UpdateAction = "move" | "trash" | "archive" | "mark_read" | "mark_unread" | "flag" | "unflag";
/** update_messages만: 휴지통 메일을 받은편지함으로 (§7.5) */
export type SingleAction = UpdateAction | "restore";

export interface UpdateResult {
  action: SingleAction;
  /** 기록을 남겼으면 이 id로 undo_job을 부를 수 있습니다 */
  jobId?: string;
  ok: number;
  failed: Array<{ id: string; error: string }>;
  /** 옮긴 메일의 새 id. 서버가 새 UID를 알려 주지 않으면 newId 없이 folder만 */
  moved?: Array<{ id: string; folder: string; newId?: string }>;
  /** 옮겼지만 IMAP에서 안 보여 메일 웹에서 직접 복원해야 하는 메일 */
  unrecoverable?: LostMail[];
  notes: string[];
}

interface Target {
  provider: MailProvider;
  folders: string[];
}

interface WarmState {
  state: "syncing" | "ready" | "failed";
  foldersDone: number;
  foldersTotal: number;
  added: number;
  startedAt: number;
  finishedAt?: number;
  error?: string;
}

export class MailService {
  private readonly providers: Map<string, MailProvider>;
  private readonly warmStates = new Map<string, WarmState>();
  private readonly maxStatsScan: number;
  private readonly timeZone: string;

  constructor(providers: MailProvider[], opts: MailServiceOptions = {}) {
    this.providers = new Map(providers.map((p) => [p.account.id, p]));
    this.maxStatsScan = opts.maxStatsScan ?? 20_000;
    this.timeZone = opts.timeZone ?? "Asia/Seoul";
    this.auditLog = opts.audit;
    this.via = opts.via ?? "mcp";
  }

  readonly auditLog?: AuditLog;
  private readonly via: AuditEntry["via"];

  listAccounts(): AccountInfo[] {
    return [...this.providers.values()].map((p) => p.account);
  }

  /** 계정 ID나 별칭(대소문자 무시)으로 provider를 찾습니다. */
  resolveProviders(names?: string[]): MailProvider[] {
    if (!names || names.length === 0) return [...this.providers.values()];
    const all = [...this.providers.values()];
    const out = names.map((n) => {
      const q = n.trim().toLowerCase();
      const p = all.find((x) => x.account.id === q) ?? all.find((x) => x.account.alias?.toLowerCase() === q);
      if (!p) {
        const known = all.map((x) => (x.account.alias ? `${x.account.id}(${x.account.alias})` : x.account.id)).join(", ");
        throw notFoundError(`"${n}" 계정이 없습니다.`, `있는 계정: ${known}`);
      }
      return p;
    });
    return [...new Set(out)];
  }

  async listFolders(accounts?: string[]): Promise<{
    accounts: Array<{ account: string; folders: FolderWithCounts[] }>;
    partial: PartialFailure[];
  }> {
    const providers = this.resolveProviders(accounts);
    const { ok, partial } = await settle(providers, (p) => p.listFolders({ withCounts: true }));
    return { accounts: ok.map(([p, folders]) => ({ account: p.account.id, folders })), partial };
  }

  async search(rawFilter: unknown, opts: SearchOptions = {}): Promise<SearchPage> {
    const filter = normalizeFilter(rawFilter);
    const limit = clamp(opts.limit ?? 20, 1, 100);
    const order = opts.order ?? "date_desc";
    const { results, partial, notes } = await this.runSearch(filter);
    const total = results.reduce((n, r) => n + r.uids.length, 0);

    const cursor = decodeCursor(opts.cursor, filter, order);
    const consumed = cursor?.consumed ?? {};

    // 쪽 넘김 (docs/architecture.md §8.3 search_messages):
    // cursor는 폴더마다 "UID 순서로 앞에서 몇 통을 썼는지"만 기억합니다. 그래서 각 폴더는 반드시 UID 순서의 앞부분부터
    // 차례로 꺼내야 중복·누락이 없습니다. 폴더마다 다음 후보 limit통(UID 순서)을 읽고, 각 폴더의 맨 앞 메일끼리만
    // 날짜를 비교해 하나씩 꺼내는 k-way 병합을 합니다.
    // 대부분은 UID 순서 = 도착 순서라 결과가 날짜순과 같고, 날짜는 예전인데 UID가 큰 메일(휴지통에서 되돌린 메일 등)은
    // 날짜 자리가 아니라 UID 자리(= 다시 들어온 시점)에 나옵니다. 폴더 전체의 날짜를 읽지 않으므로 비용은 전과 같습니다.
    type Stream = { key: string; base: number; uids: number[]; byUid: Map<number, MessageSummary>; pos: number };
    const streams: Stream[] = [];
    await Promise.all(
      this.groupByAccount(results).map(async ([provider, rs]) => {
        for (const r of rs) {
          const key = folderKey(r);
          const used = consumed[key] ?? 0;
          const ordered = order === "date_desc" ? [...r.uids].reverse() : r.uids;
          const next = ordered.slice(used, used + limit);
          if (next.length === 0) continue;
          try {
            const got = await provider.fetchSummaries(r.folder, r.uidValidity, next);
            const byUid = new Map(got.map((m) => [decodeMessageRef(m.id).uid, m] as const));
            streams.push({ key, base: used, uids: next, byUid, pos: 0 });
          } catch (e) {
            partial.push(toPartial(provider.account.id, e));
          }
        }
      }),
    );

    const newer = (a: MessageSummary, b: MessageSummary) => {
      const c = order === "date_desc" ? b.date.localeCompare(a.date) || b.id.localeCompare(a.id) : a.date.localeCompare(b.date) || a.id.localeCompare(b.id);
      return c < 0;
    };
    /** 그 사이 지워져 요약이 없는 UID는 건너뜁니다 (cursor 위치에는 포함). */
    const head = (s: Stream) => {
      while (s.pos < s.uids.length && !s.byUid.has(s.uids[s.pos]!)) s.pos++;
      return s.pos < s.uids.length ? s.byUid.get(s.uids[s.pos]!) : undefined;
    };
    const items: MessageSummary[] = [];
    while (items.length < limit) {
      let best: Stream | undefined;
      let bestMsg: MessageSummary | undefined;
      for (const s of streams) {
        const m = head(s);
        if (m && (!bestMsg || newer(m, bestMsg))) {
          best = s;
          bestMsg = m;
        }
      }
      if (!best || !bestMsg) break;
      items.push(bestMsg);
      best.pos++;
    }

    const nextConsumed = { ...consumed };
    for (const s of streams) {
      head(s); // 꺼낸 메일 바로 뒤의 지워진 UID도 지나감
      if (s.pos > 0) nextConsumed[s.key] = s.base + s.pos;
    }
    const used = Object.values(nextConsumed).reduce((a, b) => a + b, 0);
    const nextCursor = used < total && items.length > 0 ? encodeCursor(filter, order, nextConsumed) : undefined;
    return { total, items, nextCursor, partial, notes };
  }

  async getMessage(id: string, opts: { maxChars?: number; includeHeaders?: boolean; withHtml?: boolean } = {}): Promise<MessageDetail> {
    const ref = decodeMessageRef(id);
    const provider = this.providers.get(ref.account);
    if (!provider) throw notFoundError(`메일 id의 계정(${ref.account})이 없습니다.`);
    return provider.fetchDetail(ref.mailbox, ref.uidValidity, ref.uid, {
      maxChars: clamp(opts.maxChars ?? 4000, 200, 20_000),
      includeHeaders: opts.includeHeaders,
      ...(opts.withHtml ? { withHtml: true } : {}),
    });
  }

  async stats(rawFilter: unknown, opts: StatsOptions): Promise<StatsReport> {
    const started = Date.now();
    const filter = normalizeFilter(rawFilter);
    const { results, partial, notes } = await this.runSearch(filter);
    const matched = results.reduce((n, r) => n + r.uids.length, 0);

    // 너무 많으면 폴더별로 최신 메일부터 비율대로 잘라 maxStatsScan 안에서 셉니다.
    const truncated = matched > this.maxStatsScan;
    const ratio = truncated ? this.maxStatsScan / matched : 1;

    const items: MessageSummary[] = [];
    await Promise.all(
      this.groupByAccount(results).map(async ([provider, rs]) => {
        for (const r of rs) {
          const take = truncated ? Math.floor(r.uids.length * ratio) : r.uids.length;
          if (take === 0) continue;
          try {
            items.push(...(await provider.fetchSummaries(r.folder, r.uidValidity, r.uids.slice(-take))));
          } catch (e) {
            partial.push(toPartial(provider.account.id, e));
          }
        }
      }),
    );

    if (truncated) notes.push(`조건에 맞는 메일이 ${matched}통이라 폴더별 최신 메일 약 ${this.maxStatsScan}통만 셌습니다. 조건을 좁히면 정확해집니다.`);
    const result = aggregate(items, { groupBy: opts.groupBy, metric: opts.metric, top: clamp(opts.top ?? 20, 1, 50), timeZone: this.timeZone });
    return { ...result, matched, scanned: items.length, truncated, tookMs: Date.now() - started, partial, notes };
  }

  /**
   * header cache를 미리 채웁니다 (계정끼리 병렬). server 시작 시 background로 부르면
   * 첫 통계 요청이 claude.ai 제한 시간(약 5분)에 걸리지 않습니다.
   */
  async warmCache(accounts?: string[]): Promise<{
    accounts: Array<{ account: string; added: number; updated: number; removed: number; tookMs: number }>;
    partial: PartialFailure[];
  }> {
    const providers = this.resolveProviders(accounts).filter((p) => typeof p.warm === "function");
    const { ok, partial } = await settle(providers, async (p) => {
      const t = Date.now();
      const st: WarmState = { state: "syncing", foldersDone: 0, foldersTotal: 0, added: 0, startedAt: t };
      this.warmStates.set(p.account.id, st);
      try {
        // 받은편지함을 먼저: 첫 화면이 가장 먼저 보는 폴더
        const list = await p.listFolders({ withCounts: false });
        const folders = resolveScope(p.account.strategy, list, "default");
        const inbox = list.find((f) => f.role === "inbox")?.path;
        const order = inbox ? [inbox, ...folders.filter((f) => f !== inbox)] : folders;
        st.foldersTotal = order.length;
        const sum = { added: 0, updated: 0, removed: 0 };
        for (const f of order) {
          const r = await p.warm!(f);
          sum.added += r.added;
          sum.updated += r.updated;
          sum.removed += r.removed;
          st.foldersDone++;
          st.added = sum.added;
        }
        Object.assign(st, { state: "ready", finishedAt: Date.now() });
        return { ...sum, tookMs: Date.now() - t };
      } catch (e) {
        Object.assign(st, { state: "failed", finishedAt: Date.now(), error: e instanceof Error ? e.message : String(e) });
        throw e;
      }
    });
    return { accounts: ok.map(([p, r]) => ({ account: p.account.id, ...r })), partial };
  }

  private syncing?: Promise<Awaited<ReturnType<MailService["warmCache"]>>>;

  /**
   * 모든 계정을 지금 동기화합니다 (5분마다 도는 자동 동기화와 웹 UI의 "지금 동기화" 버튼이 함께 씀).
   * - 이미 돌고 있으면 새로 시작하지 않고 그 진행을 돌려줍니다 (started: false). 같은 메일함을 두 번 겹쳐 받지 않게.
   * - 계정 추가·수정 직후처럼 따로 동기화 중인 계정은 건너뜁니다.
   * - warmCache를 그대로 써서 폴더 조각마다 연결을 놓습니다 (한 연결을 오래 붙잡지 않아 화면 요청이 끼어듦).
   */
  syncAll(): { started: boolean; done: Promise<Awaited<ReturnType<MailService["warmCache"]>>> } {
    if (this.syncing) return { started: false, done: this.syncing };
    const ids = [...this.providers.keys()].filter((id) => this.warmStates.get(id)?.state !== "syncing");
    // 모두 따로 동기화 중이면 할 일 없음 (빈 목록을 넘기면 warmCache가 "모든 계정"으로 읽으므로 따로 처리)
    if (ids.length === 0) return { started: false, done: Promise.resolve({ accounts: [], partial: [] }) };
    const done = this.warmCache(ids).finally(() => {
      if (this.syncing === done) this.syncing = undefined;
    });
    this.syncing = done;
    return { started: true, done };
  }

  /** 웹 UI 표시용: 계정별 cache 준비 상태와 마지막 동기화 시각 */
  cacheStatus(): { accounts: Array<{ account: string; state: "idle" | "syncing" | "ready" | "failed"; foldersDone: number; foldersTotal: number; added: number; lastSyncedAt?: string; error?: string }> } {
    return {
      accounts: [...this.providers.values()].map((p) => {
        const w = this.warmStates.get(p.account.id);
        const at = p.cacheSyncedAt?.();
        return {
          account: p.account.id,
          state: w?.state ?? "idle",
          foldersDone: w?.foldersDone ?? 0,
          foldersTotal: w?.foldersTotal ?? 0,
          added: w?.added ?? 0,
          ...(at ? { lastSyncedAt: new Date(at).toISOString() } : {}),
          ...(w?.error ? { error: w.error } : {}),
        };
      }),
    };
  }

  /**
   * 메일 몇 통(최대 50)을 id로 직접 처리합니다 (§8.2 update_messages).
   * - 같은 계정·폴더끼리 묶어 provider에 한 번씩 보냅니다. 한 묶음이 실패해도 나머지는 계속합니다.
   * - archive: Gmail = 받은편지함(INBOX)에서 전체보관함으로 옮기기, 일반 IMAP(네이버) = 읽음 처리만.
   * - 일반 IMAP: 옮길 폴더(휴지통 포함)가 4,900통 이상이면 거부하고, 옮긴 뒤 IMAP에서 안 보이면 실패로 알립니다 (§6.3.3).
   * - restore: 휴지통 메일을 받은편지함으로 (기록 없이 항상, §7.5). 읽음·별표 표시는 그대로.
   * - audit이 있으면 바꾼 내용을 기록하고 jobId를 돌려줍니다 (undo_job으로 되돌리기).
   */
  async updateMessages(rawIds: string[], action: SingleAction, opts: { destination?: string } = {}): Promise<UpdateResult> {
    const ids = [...new Set(rawIds.map((x) => x.trim()).filter(Boolean))];
    if (ids.length === 0) throw validationError("메일 id를 하나 이상 넘겨 주세요.");
    if (ids.length > MAX_UPDATE_IDS) throw validationError(`한 번에 ${MAX_UPDATE_IDS}통까지만 처리합니다 (${ids.length}통).`, "더 많으면 나눠서 부르거나, 대량 정리 기능(plan)을 써 주세요.");
    if (action === "move" && !opts.destination?.trim()) throw validationError("move에는 destination(옮길 폴더 경로)이 필요합니다.");

    const result: UpdateResult = { action, ok: 0, failed: [], notes: [] };
    const jobId = newId("job");
    let recorded = false;
    const record = (e: Omit<AuditEntry, "at" | "jobId" | "via" | "action" | "ok">) => {
      if (!this.auditLog) return;
      this.auditLog.append({ at: new Date().toISOString(), jobId, via: this.via, action: `update:${action}`, ok: true, ...e });
      recorded = true;
    };

    const groups = new Map<string, { ref: MessageRef; ids: Map<number, string> }>();
    for (const id of ids) {
      let ref: MessageRef;
      try {
        ref = decodeMessageRef(id);
      } catch (e) {
        result.failed.push({ id, error: asMailfoldError(e).message });
        continue;
      }
      const key = `${ref.account}\u0000${ref.mailbox}\u0000${ref.uidValidity}`;
      const g = groups.get(key) ?? { ref, ids: new Map<number, string>() };
      g.ids.set(ref.uid, id);
      groups.set(key, g);
    }

    for (const { ref, ids: byUid } of groups.values()) {
      const uids = [...byUid.keys()];
      const failAll = (e: unknown) => {
        const err = asMailfoldError(e, ref.account);
        const msg = `${err.message}${err.hint ? ` ${err.hint}` : ""}`;
        for (const id of byUid.values()) result.failed.push({ id, error: msg });
      };
      const provider = this.providers.get(ref.account);
      if (!provider) {
        failAll(notFoundError(`메일 id의 계정(${ref.account})이 없습니다.`));
        continue;
      }
      try {
        const done = await this.applyUpdate(provider, ref, uids, action, opts.destination?.trim(), result.notes, (e) => record({ account: ref.account, ...e }));
        const doneSet = new Set(done.uids);
        const invisible = new Set(done.invisible ?? []);
        if (done.lost?.length) result.unrecoverable = [...(result.unrecoverable ?? []), ...done.lost];
        for (const [uid, id] of byUid) {
          if (invisible.has(uid)) result.failed.push({ id, error: "옮겼지만 IMAP에서 보이지 않아 Mailfold로는 되돌릴 수 없습니다. 메일 웹에서 직접 복원해 주세요 (unrecoverable에 제목·보낸이·날짜)." });
          else if (doneSet.has(uid)) result.ok++;
          else result.failed.push({ id, error: "메일이 이미 없습니다 (옮겨졌거나 지워졌을 수 있습니다)." });
        }
        for (const move of done.moves ?? []) {
          const map = new Map(move.uidMap.map((m) => [m.from, m.to]));
          result.moved ??= [];
          for (const uid of move.moved) {
            if (invisible.has(uid) || !byUid.has(uid)) continue;
            const to = map.get(uid);
            const newId =
              to !== undefined && move.destinationUidValidity
                ? encodeMessageRef({ account: ref.account, mailbox: move.destination, uidValidity: move.destinationUidValidity, uid: to })
                : undefined;
            result.moved.push({ id: byUid.get(uid)!, folder: move.destination, ...(newId ? { newId } : {}) });
          }
        }
      } catch (e) {
        failAll(e);
      }
    }
    if (recorded) result.jobId = jobId;
    return result;
  }

  private async applyUpdate(
    provider: MailProvider,
    ref: MessageRef,
    uids: number[],
    action: SingleAction,
    destination: string | undefined,
    notes: string[],
    record: (e: Omit<AuditEntry, "at" | "jobId" | "via" | "action" | "ok" | "account">) => void,
  ): Promise<{ uids: number[]; moves?: MoveResult[]; invisible?: number[]; lost?: LostMail[] }> {
    const from = (moved: number[]) => ({ folder: ref.mailbox, uidValidity: ref.uidValidity, uids: moved });
    const to = (r: MoveResult) => ({ folder: r.destination, ...(r.destinationUidValidity ? { uidValidity: r.destinationUidValidity } : {}), uidMap: r.uidMap });
    const flags = async (change: FlagChange) => {
      const before = new Map((await provider.fetchSummaries(ref.mailbox, ref.uidValidity, uids)).map((m) => [uidOf(m), m]));
      const r = await provider.setFlags(ref.mailbox, ref.uidValidity, uids, change);
      const changed = r.updated.filter((u) => !before.has(u) || differs(before.get(u)!, change));
      if (r.updated.length) record({ kind: "flags", from: from(r.updated), flags: { change, changed } });
      return { uids: r.updated };
    };
    const moved = async (kind: "move" | "copy", r: MoveResult) => {
      if (r.moved.length) record({ kind, from: from(r.moved), to: to(r) });
      return { uids: r.moved, moves: [r], invisible: await invisibleAfterMove(provider, r) };
    };
    const gmail = provider.account.strategy === "gmail";
    switch (action) {
      case "mark_read":
        return flags({ seen: true });
      case "mark_unread":
        return flags({ seen: false });
      case "flag":
        return flags({ flagged: true });
      case "unflag":
        return flags({ flagged: false });
      case "move": {
        await checkFolderRoom(provider, destination!, uids.length);
        // Gmail 전체보관함에 있는 메일은 옮기지 않고 label만 붙입니다 (gmailSafeMove).
        const r = await gmailSafeMove(provider, await provider.listFolders(), ref.mailbox, ref.uidValidity, uids, destination!);
        if (r.kind === "copy") notes.push("Gmail 전체보관함의 메일이라 옮기지 않고 label만 붙였습니다 (전체보관함에는 그대로 남음).");
        return moved(r.kind, r.result);
      }
      case "trash": {
        if (gmail) return moved("move", await provider.trash(ref.mailbox, ref.uidValidity, uids));
        // 네이버: 휴지통 개수로는 막지 않고(최신 5,000통이 보임) 한 작업 1,000통까지. 안 보이면 웹 복원 목록을 돌려줍니다 (§6.3.3).
        checkTrashRoom(provider, uids.length);
        const before = await provider.fetchSummaries(ref.mailbox, ref.uidValidity, uids);
        const out = await moved("move", await provider.trash(ref.mailbox, ref.uidValidity, uids));
        const note = trashNoteFor(provider.account);
        if (note && out.uids.length > (out.invisible?.length ?? 0) && !notes.includes(note)) notes.push(note);
        return { ...out, lost: lostMails(ref.account, ref.mailbox, before, out.invisible ?? []) };
      }
      case "archive": {
        if (!gmail) {
          if (!notes.includes(ARCHIVE_NOTE)) notes.push(ARCHIVE_NOTE);
          return flags({ seen: true });
        }
        const folders = await provider.listFolders();
        const here = folders.find((f) => f.path === ref.mailbox);
        if (here?.role !== "inbox") {
          throw validationError(`Gmail 보관은 받은편지함(INBOX)에 있는 메일에만 할 수 있습니다 ("${ref.mailbox}").`, 'search_messages에서 filter.scope를 "inbox"로 찾은 id를 써 주세요.');
        }
        const all = folders.find((f) => f.role === "all");
        if (!all) throw notFoundError(`[${ref.account}] 전체보관함 폴더를 찾지 못했습니다.`);
        return moved("move", await provider.move(ref.mailbox, ref.uidValidity, uids, all.path));
      }
      case "restore": {
        // 휴지통 → 받은편지함. 기록 없이 항상 INBOX, 읽음·별표는 그대로 (§7.5)
        const folders = await provider.listFolders();
        if (folders.find((f) => f.path === ref.mailbox)?.role !== "trash") {
          throw validationError("restore는 휴지통에 있는 메일에만 쓸 수 있습니다.", "다른 폴더로 옮기려면 move를 써 주세요.");
        }
        const inbox = restoreTarget(folders, ref.account);
        await checkFolderRoom(provider, inbox, uids.length);
        return moved("move", await provider.move(ref.mailbox, ref.uidValidity, uids, inbox));
      }
    }
  }

  /** 폴더(Gmail은 label)를 만듭니다. 이미 있으면 created=false. */
  async createFolder(accountName: string, path: string): Promise<CreateFolderResult & { account: string }> {
    const [provider] = this.resolveProviders([accountName]);
    const name = path.trim();
    if (!name) throw validationError("폴더 이름이 비어 있습니다.");
    if (name.length > 200) throw validationError("폴더 이름이 너무 깁니다 (200자 이하).");
    const r = await provider!.createFolder(name);
    return { account: provider!.account.id, ...r };
  }

  /** 대량 작업(core/bulk.ts)용: 조건에 맞는 계정·폴더별 UID */
  findTargets(filter: Filter) {
    return this.runSearch(filter);
  }

  provider(accountId: string): MailProvider | undefined {
    return this.providers.get(accountId);
  }

  /**
   * 계정 목록을 바꿉니다 (재시작 없이 계정 추가·삭제·설정 변경 반영, docs/design-accounts.md §7).
   * next의 순서가 새 계정 순서입니다. 같은 provider 객체는 그대로 두고, 빠지거나 바뀐 provider를 돌려줍니다
   * (연결을 닫는 일은 부르는 쪽이 합니다).
   */
  replaceProviders(next: MailProvider[]): MailProvider[] {
    const keep = new Set(next);
    const dropped = [...this.providers.values()].filter((p) => !keep.has(p));
    for (const p of dropped) this.warmStates.delete(p.account.id);
    this.providers.clear();
    for (const p of next) this.providers.set(p.account.id, p);
    return dropped;
  }

  async close(): Promise<void> {
    await Promise.allSettled([...this.providers.values()].map((p) => p.close()));
  }

  // ───────────────────────── 내부 ─────────────────────────

  private async runSearch(filter: Filter) {
    const notes: string[] = [];
    let providers = this.resolveProviders(filter.accounts);

    if (filter.gmailQuery) {
      const nonGmail = providers.filter((p) => p.account.strategy !== "gmail");
      if (filter.accounts && nonGmail.length > 0) {
        throw unsupportedError(
          `gmailQuery는 Gmail 계정에만 쓸 수 있습니다: ${nonGmail.map((p) => p.account.id).join(", ")}`,
          "네이버 계정은 from, subjectContains, before 같은 일반 조건을 쓰세요.",
        );
      }
      if (nonGmail.length > 0) {
        providers = providers.filter((p) => p.account.strategy === "gmail");
        notes.push(`gmailQuery가 있어 Gmail 계정만 검색했습니다 (제외: ${nonGmail.map((p) => p.account.id).join(", ")}).`);
      }
    }
    // INBOX는 IMAP 규약상 모든 계정에 있는 유일한 이름이라 여러 계정에 함께 쓸 수 있습니다 (웹 UI 첫 화면: 모든 계정의 받은편지함).
    const onlyInbox = filter.folders?.every((f) => f.toUpperCase() === "INBOX") ?? false;
    if (filter.folders && !onlyInbox && (!filter.accounts || filter.accounts.length !== 1)) {
      throw validationError("folders를 쓸 때는 accounts에 계정을 하나만 지정해 주세요.", "폴더 이름은 계정마다 다릅니다 (INBOX만 예외).");
    }

    const targets: Target[] = [];
    const partial: PartialFailure[] = [];
    const resolved = await settle(providers, async (p) => {
      const folders = await p.listFolders({ withCounts: false });
      return filter.folders
        ? resolveExplicitFolders(p.account.id, folders, filter.folders)
        : resolveScope(p.account.strategy, folders, filter.scope);
    });
    // 폴더를 못 찾은 것 같은 입력 오류는 partial로 숨기지 않고 그대로 알립니다.
    const inputError = resolved.errors.find((e) => e.code === "NOT_FOUND" || e.code === "VALIDATION");
    if (inputError) throw inputError;
    partial.push(...resolved.partial);
    for (const [p, folders] of resolved.ok) targets.push({ provider: p, folders });

    const results: FolderSearchResult[] = [];
    await Promise.all(
      targets.map(async ({ provider, folders }) => {
        for (const folder of folders) {
          try {
            results.push(await provider.search(folder, filter));
          } catch (e) {
            partial.push(toPartial(provider.account.id, e, folder));
          }
        }
      }),
    );
    results.sort((a, b) => a.account.localeCompare(b.account) || a.folder.localeCompare(b.folder));
    return { results, partial, notes };
  }

  /** 검색 결과를 계정별로 묶습니다 (계정 안에서는 순서대로, 계정끼리는 병렬로 처리하기 위해). */
  private groupByAccount(results: FolderSearchResult[]): Array<readonly [MailProvider, FolderSearchResult[]]> {
    const m = new Map<string, FolderSearchResult[]>();
    for (const r of results) m.set(r.account, [...(m.get(r.account) ?? []), r]);
    return [...m.entries()].map(([id, rs]) => [this.providers.get(id)!, rs] as const);
  }
}

// ───────────────────────── 도우미 ─────────────────────────

const ARCHIVE_NOTE = "네이버 등 일반 IMAP 계정의 보관은 읽음 처리만 하고 폴더는 그대로 둡니다.";

async function settle<T>(providers: MailProvider[], fn: (p: MailProvider) => Promise<T>) {
  const settled = await Promise.allSettled(providers.map(fn));
  const ok: Array<[MailProvider, T]> = [];
  const partial: PartialFailure[] = [];
  const errors: MailfoldError[] = [];
  settled.forEach((s, i) => {
    const p = providers[i]!;
    if (s.status === "fulfilled") ok.push([p, s.value]);
    else {
      const err = asMailfoldError(s.reason, p.account.id);
      errors.push(err);
      partial.push(toPartial(p.account.id, err));
    }
  });
  return { ok, partial, errors };
}

function toPartial(account: string, e: unknown, folder?: string): PartialFailure {
  const err = asMailfoldError(e, account);
  const where = folder ? ` (${folder})` : "";
  return { account, code: err.code, error: `${err.message}${where}${err.hint ? ` ${err.hint}` : ""}` };
}

function folderKey(r: { account: string; folder: string }) {
  return `${r.account}\u0000${r.folder}`;
}

function clamp(n: number, lo: number, hi: number) {
  return Math.min(hi, Math.max(lo, Math.trunc(n)));
}

// 커서: 어떤 조건·정렬로 폴더별 몇 통을 이미 보여 줬는지. 조건이 바뀌면 무효입니다.
interface Cursor {
  v: 1;
  f: string;
  o: string;
  consumed: Record<string, number>;
}

function filterKey(filter: Filter) {
  return JSON.stringify(filter, Object.keys(filter).sort());
}

function encodeCursor(filter: Filter, order: string, consumed: Record<string, number>): string {
  const c: Cursor = { v: 1, f: filterKey(filter), o: order, consumed };
  return Buffer.from(JSON.stringify(c), "utf8").toString("base64url");
}

function decodeCursor(raw: string | undefined, filter: Filter, order: string): Cursor | undefined {
  if (!raw) return undefined;
  let c: Cursor;
  try {
    c = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Cursor;
  } catch {
    throw validationError("cursor가 올바르지 않습니다.", "이전 검색 결과의 nextCursor를 그대로 넘겨 주세요.");
  }
  if (c.v !== 1 || c.f !== filterKey(filter) || c.o !== order || typeof c.consumed !== "object") {
    throw validationError("cursor가 이 검색 조건과 맞지 않습니다.", "조건을 바꿨다면 cursor 없이 다시 검색해 주세요.");
  }
  return c;
}
