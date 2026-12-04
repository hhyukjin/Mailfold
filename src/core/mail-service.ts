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
import { checkFolderRoom, differs, findTrashOrigin, FOLDER_GUARD, gmailSafeMove, invisibleAfterMove, labelsToKeep, newId, reapplyLabels, uidOf } from "./write-guards.js";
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
/** 일반 IMAP(네이버) 폴더(휴지통 포함)가 이 수 이상이면 옮기지 않습니다 (IMAP 표시 제한 5,000, §6.3.3) */
export const TRASH_GUARD = FOLDER_GUARD;

export type UpdateAction = "move" | "trash" | "archive" | "mark_read" | "mark_unread" | "flag" | "unflag";
/** update_messages만: 휴지통 메일을 원래 자리로 (기록 없으면 받은편지함) */
export type SingleAction = UpdateAction | "restore";

export interface UpdateResult {
  action: SingleAction;
  /** 기록을 남겼으면 이 id로 undo_job을 부를 수 있습니다 */
  jobId?: string;
  ok: number;
  failed: Array<{ id: string; error: string }>;
  /** 옮긴 메일의 새 id. 서버가 새 UID를 알려 주지 않으면 newId 없이 folder만 */
  moved?: Array<{ id: string; folder: string; newId?: string }>;
  notes: string[];
}

interface Target {
  provider: MailProvider;
  folders: string[];
}

export class MailService {
  private readonly providers: Map<string, MailProvider>;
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

    // 폴더마다 다음 후보를 limit개씩 가져와 날짜순으로 합칩니다.
    // 한 폴더 안에서는 UID 순서 ≈ 도착 순서라는 IMAP 특성을 이용합니다.
    const candidates: MessageSummary[] = [];
    await Promise.all(
      this.groupByAccount(results).map(async ([provider, rs]) => {
        for (const r of rs) {
          const key = folderKey(r);
          const used = consumed[key] ?? 0;
          const ordered = order === "date_desc" ? [...r.uids].reverse() : r.uids;
          const next = ordered.slice(used, used + limit);
          if (next.length === 0) continue;
          try {
            candidates.push(...(await provider.fetchSummaries(r.folder, r.uidValidity, next)));
          } catch (e) {
            partial.push(toPartial(provider.account.id, e));
          }
        }
      }),
    );

    const cmp = (a: MessageSummary, b: MessageSummary) =>
      order === "date_desc" ? b.date.localeCompare(a.date) || b.id.localeCompare(a.id) : a.date.localeCompare(b.date) || a.id.localeCompare(b.id);
    candidates.sort(cmp);
    const items = candidates.slice(0, limit);

    const nextConsumed = { ...consumed };
    for (const m of items) {
      const key = folderKey(m);
      nextConsumed[key] = (nextConsumed[key] ?? 0) + 1;
    }
    const used = Object.values(nextConsumed).reduce((a, b) => a + b, 0);
    const nextCursor = used < total && items.length > 0 ? encodeCursor(filter, order, nextConsumed) : undefined;
    return { total, items, nextCursor, partial, notes };
  }

  async getMessage(id: string, opts: { maxChars?: number; includeHeaders?: boolean } = {}): Promise<MessageDetail> {
    const ref = decodeMessageRef(id);
    const provider = this.providers.get(ref.account);
    if (!provider) throw notFoundError(`메일 id의 계정(${ref.account})이 없습니다.`);
    return provider.fetchDetail(ref.mailbox, ref.uidValidity, ref.uid, {
      maxChars: clamp(opts.maxChars ?? 4000, 200, 20_000),
      includeHeaders: opts.includeHeaders,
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
      const folders = resolveScope(p.account.strategy, await p.listFolders({ withCounts: false }), "default");
      const sum = { added: 0, updated: 0, removed: 0 };
      for (const f of folders) {
        const r = await p.warm!(f);
        sum.added += r.added;
        sum.updated += r.updated;
        sum.removed += r.removed;
      }
      return { ...sum, tookMs: Date.now() - t };
    });
    return { accounts: ok.map(([p, r]) => ({ account: p.account.id, ...r })), partial };
  }

  /**
   * 메일 몇 통(최대 50)을 id로 직접 처리합니다 (§8.2 update_messages).
   * - 같은 계정·폴더끼리 묶어 provider에 한 번씩 보냅니다. 한 묶음이 실패해도 나머지는 계속합니다.
   * - archive: Gmail = 받은편지함(INBOX)에서 전체보관함으로 옮기기, 일반 IMAP(네이버) = 읽음 처리만.
   * - 일반 IMAP: 옮길 폴더(휴지통 포함)가 4,900통 이상이면 거부하고, 옮긴 뒤 IMAP에서 안 보이면 실패로 알립니다 (§6.3.3).
   * - restore: 휴지통 메일을 기록의 원래 폴더로, 기록이 없으면 받은편지함으로 (§7.5). 읽음 표시는 그대로.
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
        for (const [uid, id] of byUid) {
          if (invisible.has(uid)) result.failed.push({ id, error: "옮겼지만 IMAP에서 보이지 않아 Mailfold로는 되돌릴 수 없습니다. 메일 웹에서 확인해 주세요 (네이버 폴더당 5,000통 표시 제한 추정)." });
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
  ): Promise<{ uids: number[]; moves?: MoveResult[]; invisible?: number[] }> {
    const from = (moved: number[]) => ({ folder: ref.mailbox, uidValidity: ref.uidValidity, uids: moved });
    const to = (r: MoveResult) => ({ folder: r.destination, ...(r.destinationUidValidity ? { uidValidity: r.destinationUidValidity } : {}), uidMap: r.uidMap });
    const flags = async (change: FlagChange) => {
      const before = new Map((await provider.fetchSummaries(ref.mailbox, ref.uidValidity, uids)).map((m) => [uidOf(m), m]));
      const r = await provider.setFlags(ref.mailbox, ref.uidValidity, uids, change);
      const changed = r.updated.filter((u) => !before.has(u) || differs(before.get(u)!, change));
      if (r.updated.length) record({ kind: "flags", from: from(r.updated), flags: { change, changed } });
      return { uids: r.updated };
    };
    const moved = async (kind: "move" | "copy", r: MoveResult, labels?: Record<string, string[]>) => {
      if (r.moved.length) record({ kind, from: from(r.moved), to: to(r), ...(labels ? { labels } : {}) });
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
        if (!gmail) {
          const trash = (await provider.listFolders()).find((f) => f.role === "trash");
          if (trash) await checkFolderRoom(provider, trash.path, uids.length);
        }
        // Gmail은 휴지통으로 옮기면 label(받은편지함 포함)이 모두 떨어지므로 먼저 기록해 둡니다.
        const labels = gmail ? labelsToKeep(await provider.fetchSummaries(ref.mailbox, ref.uidValidity, uids)) : undefined;
        return moved("move", await provider.trash(ref.mailbox, ref.uidValidity, uids), labels);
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
      case "restore":
        return this.restoreFromTrash(provider, ref, uids, notes, (r) => {
          if (r.moved.length) record({ kind: "move", from: from(r.moved), to: to(r) });
        });
    }
  }

  /**
   * 휴지통 메일을 원래 자리로 (§7.5). 기록(audit)에 휴지통으로 옮긴 기록이 있으면 그때의 폴더와 Gmail label로,
   * 없으면(예: 메일 웹에서 지운 메일) 받은편지함으로 옮깁니다. 읽음·별표 표시는 바꾸지 않습니다.
   */
  private async restoreFromTrash(provider: MailProvider, ref: MessageRef, uids: number[], notes: string[], record: (r: MoveResult) => void) {
    const folders = await provider.listFolders();
    if (folders.find((f) => f.path === ref.mailbox)?.role !== "trash") {
      throw validationError("restore는 휴지통에 있는 메일에만 쓸 수 있습니다.", "다른 폴더로 옮기려면 move를 써 주세요.");
    }
    const inbox = folders.find((f) => f.role === "inbox")?.path;
    const entries = this.auditLog?.all() ?? [];
    const plan = new Map<string, Array<{ uid: number; original?: number; labels?: string[] }>>();
    let unknown = 0;
    for (const uid of uids) {
      const origin = findTrashOrigin(entries, ref.account, ref.mailbox, ref.uidValidity, uid);
      const dest = origin && folders.some((f) => f.path === origin.folder && f.selectable) ? origin.folder : inbox;
      if (!dest) throw notFoundError(`[${ref.account}] 받은편지함을 찾지 못했습니다.`);
      if (!origin) unknown++;
      plan.set(dest, [...(plan.get(dest) ?? []), { uid, ...(origin ? { original: origin.original, labels: origin.labels } : {}) }]);
    }
    if (unknown) notes.push(`${unknown}통은 휴지통으로 옮긴 기록이 없어 받은편지함으로 옮겼습니다 (읽음 표시는 그대로).`);
    const out = { uids: [] as number[], moves: [] as MoveResult[], invisible: [] as number[] };
    for (const [dest, items] of plan) {
      await checkFolderRoom(provider, dest, items.length);
      const r = await provider.move(ref.mailbox, ref.uidValidity, items.map((x) => x.uid), dest);
      record(r);
      out.uids.push(...r.moved);
      out.moves.push(r);
      out.invisible.push(...(await invisibleAfterMove(provider, r)));
      const labels: Record<string, string[]> = {};
      const originalOf = new Map<number, number>();
      for (const x of items) {
        if (x.labels && x.original !== undefined) labels[String(x.original)] = x.labels;
        if (x.original !== undefined) originalOf.set(x.uid, x.original);
      }
      if (Object.keys(labels).length) {
        const re = await reapplyLabels(provider, folders, r, (u) => originalOf.get(u), labels);
        notes.push(...re.notes);
      }
    }
    return out;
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
    if (filter.folders && (!filter.accounts || filter.accounts.length !== 1)) {
      throw validationError("folders를 쓸 때는 accounts에 계정을 하나만 지정해 주세요.", "폴더 이름은 계정마다 다릅니다.");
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
