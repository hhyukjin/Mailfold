/**
 * MailService: 여러 계정을 한 번에 다루는 읽기 기능 (1단계).
 *
 * - 계정끼리는 병렬, 한 계정 안에서는 provider(연결 1개)가 순서대로 처리합니다.
 * - 한 계정이 실패해도 나머지 결과는 돌려주고, 실패는 partial에 적습니다.
 * - 메일 본문은 get_message에서만 가져오고, 검색·통계는 header만 씁니다.
 */
import { asMailfoldError, MailfoldError, notFoundError, unsupportedError, validationError } from "./errors.js";
import { normalizeFilter, type Filter } from "./filter.js";
import { decodeMessageRef } from "./message-ref.js";
import type { MailProvider } from "./ports.js";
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
  }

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
