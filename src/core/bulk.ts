/**
 * 대량 정리: 미리 보기(plan) → 적용(apply, job) → 되돌리기(undo). docs/architecture.md §4.4, §4.5, §7.
 *
 * - plan은 조건이 아니라 "그 순간의 UID 목록(snapshot)"을 저장합니다. 미리 보기 뒤에 온 메일은 대상이 아닙니다.
 * - apply는 plan의 UID만 500개씩 처리하고, 배치마다 audit 기록을 한 줄 남깁니다.
 *   20초 안에 끝나지 않으면 jobId를 돌려주고 server 안에서 계속 돕니다 (get_job으로 확인).
 * - undo는 audit 기록(옮긴 뒤 새 UID, 바꾸기 전 표시)으로 원래대로 돌립니다.
 * - plan과 job 상태는 메모리에만 있습니다 (TTL 30분). audit은 AuditLog(기본 data/audit.jsonl)에 남아
 *   server를 다시 띄워도 undo_job을 할 수 있습니다.
 */
import { createHash } from "node:crypto";
import { asMailfoldError, MailfoldError, notFoundError, validationError } from "./errors.js";
import { normalizeFilter, type Filter } from "./filter.js";
import { decodeMessageRef } from "./message-ref.js";
import type { MailService, UpdateAction } from "./mail-service.js";
import type { AuditEntry, AuditLog, FlagChange, MailProvider, MoveResult } from "./ports.js";
import type { FolderWithCounts, MessageSummary, PartialFailure } from "./types.js";
import { checkFolderRoom, checkTrashRoom, differs, gmailSafeMove, invisibleAfterMove, lostMails, newId, notVisibleError, restoreTarget, trashNoteFor, uidOf, type LostMail } from "./write-guards.js";
import { rulesOf } from "./rules.js";

export { gmailSafeMove } from "./write-guards.js";

export type BulkAction = UpdateAction;
/** 계획의 동작: BulkAction + restore (restore는 웹 UI 선택 처리에서만, planIds) */
export type PlanAction = BulkAction | "restore";

export const MAX_PLAN_MESSAGES = 5000;
/** 보호 규칙을 적용하려고 header를 읽는 최대 수. 넘으면 조건을 좁히라고 안내합니다. */
export const MAX_PLAN_SCAN = 10_000;
export const PLAN_TTL_MS = 30 * 60_000;
export const RECENT_DAYS = 7;

export interface PlanTarget {
  account: string;
  folder: string;
  uidValidity: string;
  uids: number[];
}

export interface Plan {
  id: string;
  createdAt: string;
  expiresAt: string;
  action: PlanAction;
  destination?: string;
  filter: Filter;
  includeProtected: boolean;
  targets: PlanTarget[];
  excluded: { total: number; reasons: Record<string, number> };
  totals: { messages: number; bytes: number; byAccount: Record<string, number> };
  byFolder: Array<{ account: string; folder: string; messages: number }>;
  topSenders: Array<{ address: string; name?: string; messages: number }>;
  samples: MessageSummary[];
  fingerprint: string;
  status: "previewed" | "applying" | "applied" | "expired";
  jobId?: string;
  warnings: string[];
  partial: PartialFailure[];
}

export interface Job {
  id: string;
  kind: "apply" | "undo";
  planId?: string;
  undoOf?: string;
  action: string;
  status: "running" | "done" | "partial" | "failed";
  progress: { total: number; done: number; skipped: number; failed: number };
  startedAt: string;
  finishedAt?: string;
  errors: Array<{ account: string; folder: string; message: string; uids: number[] }>;
  notes: string[];
  undoneBy?: string;
  /** 되돌릴 수 없는 결과가 나와 남은 배치를 멈췄으면 true */
  halted?: boolean;
  /** 옮겼지만 IMAP에서 안 보여 메일 웹에서 직접 복원해야 하는 메일 */
  unrecoverable?: LostMail[];
}

export interface BulkOptions {
  audit?: AuditLog;
  now?: () => number;
  via?: AuditEntry["via"];
  /** apply/undo가 결과를 기다리는 최대 시간 (기본 20초) */
  waitMs?: number;
  batchSize?: number;
}

/** 메모리 audit (테스트·기본값). 실제 실행은 infra/jsonl-audit.ts를 씁니다. */
export class MemoryAuditLog implements AuditLog {
  readonly entries: AuditEntry[] = [];
  append(e: AuditEntry) {
    this.entries.push(e);
  }
  byJob(jobId: string) {
    return this.entries.filter((e) => e.jobId === jobId);
  }
  undoOf(jobId: string) {
    return this.entries.filter((e) => e.undoOf === jobId);
  }
  all() {
    return this.entries;
  }
}

const RESTORE_NOTE = "휴지통에서 꺼낸 메일은 원래 폴더와 상관없이 받은편지함으로 옮겼습니다 (§7.5).";
const NON_RETRYABLE = new Set(["VALIDATION", "UIDVALIDITY_CHANGED", "NOT_FOUND", "TRASH_NOT_FOUND", "UNSUPPORTED", "AUTH"]);
const MOVE_ACTIONS = new Set<PlanAction>(["move", "trash", "archive"]);

export class BulkService {
  private readonly plans = new Map<string, Plan>();
  private readonly jobs = new Map<string, Job>();
  private readonly running = new Map<string, Promise<void>>();
  private readonly busy = new Set<string>();
  readonly audit: AuditLog;
  private readonly now: () => number;
  private readonly via: AuditEntry["via"];
  private readonly waitMs: number;
  private readonly batchSize: number;

  constructor(
    private readonly service: MailService,
    opts: BulkOptions = {},
  ) {
    this.audit = opts.audit ?? service.auditLog ?? new MemoryAuditLog();
    this.now = opts.now ?? Date.now;
    this.via = opts.via ?? "mcp";
    this.waitMs = opts.waitMs ?? 20_000;
    this.batchSize = opts.batchSize ?? 500;
  }

  // ───────────────────────── plan ─────────────────────────

  async plan(input: { action: PlanAction; filter: unknown; destination?: string; includeProtected?: boolean }): Promise<Plan> {
    const { action } = input;
    // 복원(휴지통 → 받은편지함)은 메일을 되살리는 쪽이라 보호 규칙으로 빼지 않습니다. 웹 UI "검색 결과 모두 선택"에서만 씁니다.
    const includeProtected = action === "restore" ? true : (input.includeProtected ?? false);
    const destination = input.destination?.trim() || undefined;
    let filter = normalizeFilter(input.filter);

    if (!hasCondition(filter)) {
      throw validationError("조건 없는 대량 작업은 만들지 않습니다 (전체 메일 사고 방지).", "from, fromDomain, before 같은 조건이나 folders를 하나 이상 넣어 주세요.");
    }
    if (action === "move" && !destination) throw validationError("move에는 destination(옮길 폴더 경로)이 필요합니다.");
    if (action !== "move" && destination) throw validationError("destination은 move에서만 씁니다.");
    if (action === "trash" && filter.scope === "all" && !filter.accounts) {
      throw validationError('휴지통 계획에서 scope "all"을 쓰려면 accounts를 지정해 주세요.');
    }
    // 보관은 받은편지함에 있는 메일만 의미가 있습니다 (Gmail = INBOX에서 빼기, 네이버 = 읽음 처리).
    if (action === "archive" && !filter.folders) filter = { ...filter, scope: "inbox" };

    const providers = this.service.resolveProviders(filter.accounts);

    const { results, partial, notes } = await this.service.findTargets(filter);
    const matched = results.reduce((n, r) => n + r.uids.length, 0);
    if (matched > MAX_PLAN_SCAN) {
      throw validationError(`조건에 맞는 메일이 ${matched}통이라 계획을 만들지 않았습니다 (최대 ${MAX_PLAN_MESSAGES}통).`, "before, from 같은 조건으로 범위를 좁혀 주세요.");
    }

    const roles = new Map<string, FolderWithCounts[]>();
    const foldersOf = async (p: MailProvider) => {
      let f = roles.get(p.account.id);
      if (!f) roles.set(p.account.id, (f = await p.listFolders({ withCounts: false })));
      return f;
    };

    const now = this.now();
    const recentCut = now - RECENT_DAYS * 86_400_000;
    const reasons: Record<string, number> = {};
    const exclude = (r: string) => (reasons[r] = (reasons[r] ?? 0) + 1);
    const kept: MessageSummary[] = [];
    const seenGmail = new Set<string>();
    const uidValidityOf = new Map<string, string>();

    for (const r of results) {
      const p = this.service.provider(r.account)!;
      const folders = await foldersOf(p);
      const role = folders.find((f) => f.path === r.folder)?.role;
      if (MOVE_ACTIONS.has(action) && role === "trash") {
        throw validationError(`[${r.account}] 휴지통 안의 메일은 대량 작업 대상으로 삼지 않습니다.`);
      }
      if (action === "restore" && role !== "trash") {
        throw validationError(`[${r.account}] 복원은 휴지통에 있는 메일에만 할 수 있습니다 (${r.folder}).`, "휴지통 폴더를 골라 다시 검색해 주세요.");
      }
      if (action === "move" && !folders.some((f) => f.path === destination && f.selectable)) {
        throw notFoundError(`[${r.account}] "${destination}" 폴더가 없습니다.`, "create_folder로 먼저 만들어 주세요.");
      }
      if (action === "move" && folders.find((f) => f.path === destination)?.role === "trash") {
        throw validationError("휴지통으로 옮길 때는 action을 trash로 해 주세요.");
      }
      uidValidityOf.set(`${r.account}\u0000${r.folder}`, r.uidValidity);
      if (r.uids.length === 0) continue;
      let items: MessageSummary[];
      try {
        items = await p.fetchSummaries(r.folder, r.uidValidity, r.uids);
      } catch (e) {
        const err = asMailfoldError(e, r.account);
        partial.push({ account: r.account, code: err.code, error: `${err.message} (${r.folder})` });
        continue;
      }
      const gmail = p.account.strategy === "gmail";
      for (const m of items) {
        if (gmail && m.gmailMessageId) {
          const key = `${m.account}\u0000${m.gmailMessageId}`;
          if (seenGmail.has(key)) {
            exclude("duplicate");
            continue;
          }
          seenGmail.add(key);
        }
        if (action === "archive" && gmail && role !== "inbox") {
          exclude("notInInbox");
          continue;
        }
        if (action === "move" && r.folder === destination) {
          exclude("alreadyThere");
          continue;
        }
        if (!includeProtected) {
          if (m.flagged && action !== "flag" && action !== "unflag") {
            exclude("flagged");
            continue;
          }
          if (m.labels?.includes("\\Important")) {
            exclude("important");
            continue;
          }
          if (Date.parse(m.date) >= recentCut) {
            exclude("recent");
            continue;
          }
        }
        kept.push(m);
      }
    }

    return this.buildPlan({ action, destination, filter, includeProtected, kept, uidValidityOf, reasons, notes, partial, providers, now });
  }

  /**
   * 웹 UI의 "선택한 메일" 일괄 처리용 계획. 조건 대신 메일 id 목록으로 만들고, 나머지(적용·기록·되돌리기·안전 장치)는 plan과 같습니다.
   * 사용자가 직접 고른 메일이므로 보호 규칙(별표·중요·최근 7일)으로 빼지 않습니다. restore(휴지통 → 받은편지함)도 여기서만 됩니다.
   */
  async planIds(input: { ids: string[]; action: PlanAction; destination?: string }): Promise<Plan> {
    const { action } = input;
    const destination = input.destination?.trim() || undefined;
    const ids = [...new Set(input.ids.map((x) => x.trim()).filter(Boolean))];
    if (ids.length === 0) throw validationError("메일을 하나 이상 골라 주세요.");
    if (ids.length > MAX_PLAN_MESSAGES) throw validationError(`한 번에 ${MAX_PLAN_MESSAGES}통까지만 처리합니다 (${ids.length}통).`);
    if (action === "move" && !destination) throw validationError("move에는 destination(옮길 폴더 경로)이 필요합니다.");
    if (action !== "move" && destination) throw validationError("destination은 move에서만 씁니다.");

    const groups = new Map<string, { account: string; folder: string; uidValidity: string; uids: number[] }>();
    for (const id of ids) {
      const ref = decodeMessageRef(id);
      const key = `${ref.account}\u0000${ref.mailbox}\u0000${ref.uidValidity}`;
      const g = groups.get(key) ?? { account: ref.account, folder: ref.mailbox, uidValidity: ref.uidValidity, uids: [] };
      g.uids.push(ref.uid);
      groups.set(key, g);
    }
    const reasons: Record<string, number> = {};
    const exclude = (r: string, n = 1) => (reasons[r] = (reasons[r] ?? 0) + n);
    const kept: MessageSummary[] = [];
    const partial: PartialFailure[] = [];
    const uidValidityOf = new Map<string, string>();
    const providers = new Map<string, MailProvider>();
    const seenGmail = new Set<string>();
    for (const g of groups.values()) {
      const p = this.service.provider(g.account);
      if (!p) throw notFoundError(`메일 id의 계정(${g.account})이 없습니다.`);
      providers.set(g.account, p);
      const folders = await p.listFolders({ withCounts: false });
      const role = folders.find((f) => f.path === g.folder)?.role;
      if (action === "restore" && role !== "trash") throw validationError("복원은 휴지통에 있는 메일에만 할 수 있습니다.");
      if (MOVE_ACTIONS.has(action) && role === "trash") throw validationError(`[${g.account}] 휴지통 안의 메일은 복원만 할 수 있습니다.`);
      if (action === "move" && !folders.some((f) => f.path === destination && f.selectable)) {
        throw notFoundError(`[${g.account}] "${destination}" 폴더가 없습니다.`, "폴더를 먼저 만들어 주세요.");
      }
      if (action === "move" && folders.find((f) => f.path === destination)?.role === "trash") throw validationError("휴지통으로 옮길 때는 휴지통 동작을 써 주세요.");
      uidValidityOf.set(`${g.account}\u0000${g.folder}`, g.uidValidity);
      let items: MessageSummary[];
      try {
        items = await p.fetchSummaries(g.folder, g.uidValidity, g.uids);
      } catch (e) {
        const err = asMailfoldError(e, g.account);
        partial.push({ account: g.account, code: err.code, error: `${err.message} (${g.folder})` });
        continue;
      }
      exclude("missing", g.uids.length - items.length);
      const gmail = p.account.strategy === "gmail";
      for (const m of items) {
        if (gmail && m.gmailMessageId) {
          const key = `${m.account}\u0000${m.gmailMessageId}`;
          if (seenGmail.has(key)) {
            exclude("duplicate");
            continue;
          }
          seenGmail.add(key);
        }
        if (action === "archive" && gmail && role !== "inbox") {
          exclude("notInInbox");
          continue;
        }
        if (action === "move" && g.folder === destination) {
          exclude("alreadyThere");
          continue;
        }
        kept.push(m);
      }
    }
    for (const k of Object.keys(reasons)) if (!reasons[k]) delete reasons[k];
    return this.buildPlan({ action, destination, filter: {}, includeProtected: true, kept, uidValidityOf, reasons, notes: [], partial, providers: [...providers.values()], now: this.now() });
  }

  private async buildPlan(a: {
    action: PlanAction;
    destination?: string;
    filter: Filter;
    includeProtected: boolean;
    kept: MessageSummary[];
    uidValidityOf: Map<string, string>;
    reasons: Record<string, number>;
    notes: string[];
    partial: PartialFailure[];
    providers: MailProvider[];
    now: number;
  }): Promise<Plan> {
    const { action, destination, filter, includeProtected, kept, uidValidityOf, reasons, notes, partial, providers, now } = a;
    if (kept.length > MAX_PLAN_MESSAGES) {
      throw validationError(`대상이 ${kept.length}통이라 계획을 만들지 않았습니다 (최대 ${MAX_PLAN_MESSAGES}통).`, "before 같은 조건으로 나눠서 계획해 주세요.");
    }

    const groups = new Map<string, PlanTarget>();
    const byAccount: Record<string, number> = {};
    const senders = new Map<string, { address: string; name?: string; messages: number }>();
    let bytes = 0;
    for (const m of kept) {
      const key = `${m.account}\u0000${m.folder}`;
      const g = groups.get(key) ?? { account: m.account, folder: m.folder, uidValidity: uidValidityOf.get(key)!, uids: [] };
      g.uids.push(uidOf(m));
      groups.set(key, g);
      byAccount[m.account] = (byAccount[m.account] ?? 0) + 1;
      bytes += m.size;
      const s = senders.get(m.from.address) ?? { address: m.from.address, ...(m.from.name ? { name: m.from.name } : {}), messages: 0 };
      s.messages++;
      senders.set(m.from.address, s);
    }
    const targets = [...groups.values()]
      .map((t) => ({ ...t, uids: [...new Set(t.uids)].sort((a, b) => a - b) }))
      .sort((a, b) => a.account.localeCompare(b.account) || a.folder.localeCompare(b.folder));

    const warnings = [...notes];
    if (partial.length) warnings.push("일부 계정·폴더를 읽지 못해 계획에서 빠졌습니다 (partial 참고).");
    if (kept.length === 0) warnings.push("조건에 맞는 대상이 없습니다.");
    if (action === "archive" && providers.some((p) => p.account.strategy !== "gmail")) {
      warnings.push("네이버 등 일반 IMAP 계정의 보관은 읽음 처리만 하고 폴더는 그대로 둡니다.");
    }
    if (action === "move" && providers.some((p) => p.account.strategy === "gmail")) {
      warnings.push("Gmail 전체보관함에 있는 메일은 옮기지 않고 label만 붙입니다 (전체보관함에는 그대로 남음).");
    }

    // 일반 IMAP(네이버): 옮긴 뒤 폴더가 5,000통을 넘으면 IMAP에서 안 보여 되돌릴 수 없으므로 미리 거부합니다.
    // 휴지통은 최신 5,000통이 보여 개수로 막지 않고, 한 작업에 1,000통까지만 (§6.3.3).
    for (const [account, n] of Object.entries(byAccount)) {
      const p = this.service.provider(account)!;
      if (action === "move") await checkFolderRoom(p, destination!, n);
      if (action === "trash") checkTrashRoom(p, n);
      // 옮긴 메일의 새 위치(COPYUID)를 알려 주지 않는 일반 IMAP 서버에서는 대량으로 옮기지 않습니다 (되돌리기·확인 불가).
      if ((action === "move" || action === "trash") && rulesOf(p.account).bulkNeedsUidplus && p.capabilities) {
        const caps = await p.capabilities();
        if (!caps.includes("UIDPLUS")) {
          throw validationError(
            `[${account}] 이 메일 서버는 옮긴 메일의 새 위치를 알려 주지 않아(UIDPLUS 없음) 대량으로 옮기지 않습니다.`,
            "메일을 한 통씩 처리하거나, 메일 웹에서 정리해 주세요.",
          );
        }
      }
    }
    if (action === "trash") {
      for (const a of Object.keys(byAccount)) {
        const note = trashNoteFor(this.service.provider(a)!.account);
        if (note && !warnings.includes(note)) warnings.push(note);
      }
    }

    const plan: Plan = {
      id: newId("pln"),
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + PLAN_TTL_MS).toISOString(),
      action,
      ...(destination ? { destination } : {}),
      filter,
      includeProtected,
      targets,
      excluded: { total: Object.values(reasons).reduce((a, b) => a + b, 0), reasons },
      totals: { messages: kept.length, bytes, byAccount },
      byFolder: targets.map((t) => ({ account: t.account, folder: t.folder, messages: t.uids.length })),
      topSenders: [...senders.values()].sort((a, b) => b.messages - a.messages || a.address.localeCompare(b.address)).slice(0, 10),
      samples: [...kept].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 10),
      fingerprint: fingerprint(action, destination, targets),
      status: "previewed",
      warnings,
      partial,
    };
    this.sweep();
    this.plans.set(plan.id, plan);
    return plan;
  }

  getPlan(planId: string): Plan {
    const plan = this.plans.get(planId);
    if (!plan) throw notFoundError(`계획 ${planId}을 찾지 못했습니다.`, "만료(30분)됐거나 server가 다시 시작됐을 수 있습니다. plan_bulk_action으로 다시 만들어 주세요.");
    if (plan.status === "previewed" && Date.parse(plan.expiresAt) <= this.now()) plan.status = "expired";
    return plan;
  }

  // ───────────────────────── apply ─────────────────────────

  async apply(planId: string, fp: string): Promise<Job> {
    const plan = this.getPlan(planId);
    if (plan.status === "expired") throw validationError("계획이 만료됐습니다 (30분).", "plan_bulk_action으로 다시 미리 보기를 만들어 주세요.");
    if (plan.status !== "previewed") throw validationError(`이미 적용한 계획입니다 (job ${plan.jobId}).`, "get_job으로 결과를 확인해 주세요.");
    if (fp !== plan.fingerprint) throw validationError("fingerprint가 계획과 다릅니다. 아무것도 바꾸지 않았습니다.", "plan_bulk_action 결과의 planId와 fingerprint를 그대로 넘겨 주세요.");
    const accounts = [...new Set(plan.targets.map((t) => t.account))];
    this.reserve(accounts);

    const job = this.newJob("apply", plan.action, plan.totals.messages, { planId: plan.id });
    plan.status = "applying";
    plan.jobId = job.id;
    const run = this.runPerAccount(job, accounts, async (account) => {
      for (const t of plan.targets.filter((x) => x.account === account)) await this.applyTarget(job, plan, t);
    }).finally(() => {
      plan.status = "applied";
      this.release(accounts);
    });
    return this.waitFor(job, run);
  }

  getJob(jobId: string): Job {
    const job = this.jobs.get(jobId);
    if (!job) {
      const hint = this.audit.byJob(jobId).length
        ? "진행 상태는 server를 다시 시작하면 사라집니다. 기록은 남아 있어 undo_job은 할 수 있습니다."
        : "jobId를 확인해 주세요.";
      throw notFoundError(`job ${jobId}을 찾지 못했습니다.`, hint);
    }
    return job;
  }

  /** 이 server가 실행한 job (최신순). 웹 UI의 작업 기록에 씁니다. */
  listJobs(): Job[] {
    return [...this.jobs.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.id.localeCompare(a.id));
  }

  /** 테스트·종료용: 돌고 있는 job이 끝날 때까지 기다립니다. */
  async settle(jobId: string): Promise<Job> {
    await this.running.get(jobId);
    return this.getJob(jobId);
  }

  private async applyTarget(job: Job, plan: Plan, t: PlanTarget) {
    const provider = this.service.provider(t.account);
    const batches = chunk(t.uids, this.batchSize);
    if (!provider) {
      this.fail(job, t.account, t.folder, t.uids, notFoundError(`계정 ${t.account}이 없습니다.`));
      return;
    }
    for (let i = 0; i < batches.length; i++) {
      if (job.halted) return;
      const batch = batches[i]!;
      try {
        const r = await this.retryOnce(() => this.applyBatch(job, plan, provider, t, batch));
        job.progress.done += r.done - r.invisible.length;
        const trashNote = plan.action === "trash" ? trashNoteFor(provider.account) : undefined;
        if (trashNote && r.done > 0 && !job.notes.includes(trashNote)) job.notes.push(trashNote);
        job.progress.skipped += batch.length - r.done;
        if (r.invisible.length) {
          this.fail(job, t.account, t.folder, r.invisible, notVisibleError(t.account, r.destination ?? "?", r.invisible.length, provider.account));
          if (r.lost?.length) job.unrecoverable = [...(job.unrecoverable ?? []), ...r.lost];
          job.halted = true;
          return;
        }
      } catch (e) {
        const err = asMailfoldError(e, t.account);
        this.audit.append({ ...this.entryBase(job, t.account), kind: flagChangeFor(plan.action, provider.account.strategy === "gmail") ? "flags" : "move", from: { folder: t.folder, uidValidity: t.uidValidity, uids: batch }, ok: false, error: err.message });
        if (err.code === "UIDVALIDITY_CHANGED") {
          // 폴더가 바뀌었으면 남은 배치도 같은 이유로 실패합니다.
          this.fail(job, t.account, t.folder, batches.slice(i).flat(), err);
          return;
        }
        this.fail(job, t.account, t.folder, batch, err);
      }
    }
  }

  private async applyBatch(job: Job, plan: Plan, p: MailProvider, t: PlanTarget, uids: number[]): Promise<{ done: number; invisible: number[]; destination?: string; lost?: LostMail[] }> {
    const gmail = p.account.strategy === "gmail";
    const change = flagChangeFor(plan.action, gmail);
    if (change) {
      // 바꾸기 전 표시를 읽어 두고, 실제로 상태가 바뀌는 UID만 undo 대상으로 기록합니다.
      const before = new Map((await p.fetchSummaries(t.folder, t.uidValidity, uids)).map((m) => [uidOf(m), m]));
      const present = uids.filter((u) => before.has(u));
      if (present.length === 0) return { done: 0, invisible: [] };
      const r = await p.setFlags(t.folder, t.uidValidity, present, change);
      const changed = r.updated.filter((u) => differs(before.get(u)!, change));
      this.audit.append({
        ...this.entryBase(job, t.account),
        kind: "flags",
        from: { folder: t.folder, uidValidity: t.uidValidity, uids: r.updated },
        flags: { change, changed },
        ok: true,
      });
      return { done: r.updated.length, invisible: [] };
    }

    const folders = await p.listFolders({ withCounts: false });
    let dest: string;
    if (plan.action === "trash") {
      checkTrashRoom(p, uids.length);
      // 네이버: 안 보이면 웹에서 복원할 수 있게 제목·보낸이·날짜를 미리 읽어 둡니다 (옮긴 뒤에는 읽을 수 없음).
      const before = gmail ? [] : await p.fetchSummaries(t.folder, t.uidValidity, uids);
      const r = await p.trash(t.folder, t.uidValidity, uids);
      this.auditMove(job, t, "move", r);
      const invisible = await invisibleAfterMove(p, r);
      return { done: r.moved.length, invisible, destination: r.destination, lost: lostMails(t.account, t.folder, before, invisible) };
    }
    if (plan.action === "restore") {
      // 휴지통 → 받은편지함 (기록 없이 항상, §7.5)
      const inbox = restoreTarget(folders, t.account);
      await checkFolderRoom(p, inbox, uids.length);
      const r = await p.move(t.folder, t.uidValidity, uids, inbox);
      this.auditMove(job, t, "move", r);
      return { done: r.moved.length, invisible: await invisibleAfterMove(p, r), destination: r.destination };
    }
    if (plan.action === "archive") {
      const all = folders.find((f) => f.role === "all");
      if (!all) throw notFoundError(`[${t.account}] 전체보관함 폴더를 찾지 못했습니다.`);
      dest = all.path;
    } else {
      dest = plan.destination!;
    }
    await checkFolderRoom(p, dest, uids.length);
    const { kind, result } = await gmailSafeMove(p, folders, t.folder, t.uidValidity, uids, dest);
    this.auditMove(job, t, kind, result);
    return { done: result.moved.length, invisible: await invisibleAfterMove(p, result), destination: result.destination };
  }

  // ───────────────────────── undo ─────────────────────────

  async undo(jobId: string): Promise<Job> {
    const original = this.jobs.get(jobId);
    if (original?.status === "running") throw validationError("아직 실행 중인 job입니다.", "get_job으로 끝난 것을 확인한 뒤 되돌려 주세요.");
    if (original?.kind === "undo") throw validationError("되돌리기 job은 다시 되돌리지 않습니다.");
    const already = original?.undoneBy ?? this.audit.undoOf(jobId)[0]?.jobId;
    if (already) throw validationError(`이미 되돌린 job입니다 (${already}).`);
    const entries = this.audit.byJob(jobId).filter((e) => e.ok && !e.undoOf);
    if (entries.length === 0) throw notFoundError(`job ${jobId}에 되돌릴 기록이 없습니다.`);

    const count = (e: AuditEntry) => (e.kind === "flags" ? (e.flags?.changed.length ?? 0) : (e.to?.uidMap.length ?? e.from.uids.length));
    const accounts = [...new Set(entries.map((e) => e.account))];
    this.reserve(accounts);
    const job = this.newJob("undo", `undo:${entries[0]!.action}`, entries.reduce((n, e) => n + count(e), 0), { undoOf: jobId, planId: entries[0]!.planId });
    if (original) original.undoneBy = job.id;

    const run = this.runPerAccount(job, accounts, async (account) => {
      for (const e of [...entries].reverse().filter((x) => x.account === account)) {
        try {
          const done = await this.retryOnce(() => this.undoEntry(job, e));
          job.progress.done += done;
          job.progress.skipped += count(e) - done;
        } catch (err) {
          const where = e.kind === "flags" ? e.from.folder : (e.to?.folder ?? e.from.folder);
          const uids = e.kind === "flags" ? (e.flags?.changed ?? []) : (e.to?.uidMap.map((m) => m.to) ?? []);
          this.fail(job, e.account, where, uids, asMailfoldError(err, e.account));
        }
      }
    }).finally(() => this.release(accounts));
    if (job.progress.total === 0) job.notes.push("되돌릴 변경이 없었습니다 (이미 같은 상태였던 메일만 있었습니다).");
    return this.waitFor(job, run);
  }

  private async undoEntry(job: Job, e: AuditEntry): Promise<number> {
    const p = this.service.provider(e.account);
    if (!p) throw notFoundError(`계정 ${e.account}이 없습니다.`);
    if (e.kind === "flags") {
      const changed = e.flags?.changed ?? [];
      if (changed.length === 0) return 0;
      const inverse: FlagChange = {};
      if (e.flags!.change.seen !== undefined) inverse.seen = !e.flags!.change.seen;
      if (e.flags!.change.flagged !== undefined) inverse.flagged = !e.flags!.change.flagged;
      const r = await p.setFlags(e.from.folder, e.from.uidValidity, changed, inverse);
      this.audit.append({ ...this.entryBase(job, e.account), kind: "flags", from: { folder: e.from.folder, uidValidity: e.from.uidValidity, uids: r.updated }, flags: { change: inverse, changed: r.updated }, ok: true });
      return r.updated.length;
    }
    const to = e.to;
    if (!to || to.uidMap.length === 0 || !to.uidValidity) {
      throw new MailfoldError("UNSUPPORTED", `[${e.account}] 옮긴 뒤의 새 위치(COPYUID)를 서버가 알려 주지 않아 자동으로 되돌릴 수 없습니다.`, {
        hint: `메일 웹에서 "${to?.folder ?? "?"}" 폴더의 메일을 "${e.from.folder}"로 직접 옮겨 주세요.`,
      });
    }
    const uids = to.uidMap.map((m) => m.to);
    const folders = await p.listFolders({ withCounts: false });
    const target = { folder: to.folder, uidValidity: to.uidValidity };
    if (e.kind === "copy") {
      // label 추가를 되돌림 = label 폴더에서 빼기. 원래 폴더(전체보관함)로 MOVE하면 Gmail은 label만 뗍니다.
      const r = await p.move(target.folder, target.uidValidity, uids, e.from.folder);
      this.auditMove(job, { account: e.account, ...target }, "move", r);
      return r.moved.length;
    }
    if (folders.find((f) => f.path === target.folder)?.role === "trash") {
      // 휴지통에서 되돌리기: 기록 없이 항상 받은편지함으로 (§7.5)
      const inbox = restoreTarget(folders, e.account);
      await checkFolderRoom(p, inbox, uids.length);
      const r = await p.move(target.folder, target.uidValidity, uids, inbox);
      this.auditMove(job, { account: e.account, ...target }, "move", r);
      const trashNote = trashNoteFor(p.account);
      if (trashNote && r.moved.length < uids.length && !job.notes.includes(trashNote)) job.notes.push(trashNote);
      if (e.from.folder !== inbox && r.moved.length && !job.notes.includes(RESTORE_NOTE)) job.notes.push(RESTORE_NOTE);
      return r.moved.length;
    }
    if (folders.find((f) => f.path === e.from.folder)?.role === "trash") {
      // restore(휴지통 → 받은편지함)를 되돌리기 = 다시 휴지통으로
      const r = await p.trash(target.folder, target.uidValidity, uids);
      this.auditMove(job, { account: e.account, ...target }, "move", r);
      return r.moved.length;
    }
    const { kind, result } = await gmailSafeMove(p, folders, target.folder, target.uidValidity, uids, e.from.folder);
    this.auditMove(job, { account: e.account, ...target }, kind, result);
    return result.moved.length;
  }

  // ───────────────────────── 내부 ─────────────────────────

  private newJob(kind: Job["kind"], action: string, total: number, extra: { planId?: string; undoOf?: string }): Job {
    const job: Job = {
      id: newId("job"),
      kind,
      ...(extra.planId ? { planId: extra.planId } : {}),
      ...(extra.undoOf ? { undoOf: extra.undoOf } : {}),
      action,
      status: "running",
      progress: { total, done: 0, skipped: 0, failed: 0 },
      startedAt: new Date(this.now()).toISOString(),
      errors: [],
      notes: [],
    };
    this.jobs.set(job.id, job);
    return job;
  }

  /** 계정끼리는 병렬, 한 계정 안에서는 순서대로. 끝나면 상태를 정합니다. */
  private runPerAccount(job: Job, accounts: string[], fn: (account: string) => Promise<void>): Promise<void> {
    const run = Promise.allSettled(accounts.map(fn)).then((rs) => {
      for (const [i, r] of rs.entries()) {
        if (r.status === "rejected") this.fail(job, accounts[i]!, "", [], asMailfoldError(r.reason, accounts[i]));
      }
      const { done, skipped, failed } = job.progress;
      job.status = failed === 0 ? "done" : done > 0 ? "partial" : "failed";
      if (skipped > 0) {
        job.notes.push(
          job.kind === "undo"
            ? `${skipped}통은 지금 위치에서 찾지 못해 되돌리지 못했습니다 (그 사이 다른 곳으로 옮겨졌을 수 있습니다).`
            : `${skipped}통은 이미 없어서(옮겨졌거나 지워짐) 건너뛰었습니다.`,
        );
      }
      const left = job.progress.total - done - skipped - failed;
      if (job.halted && left > 0) job.notes.push(`되돌릴 수 없는 결과가 나와 멈췄습니다. 남은 ${left}통은 처리하지 않았습니다.`);
      job.finishedAt = new Date(this.now()).toISOString();
      this.running.delete(job.id);
    });
    this.running.set(job.id, run);
    return run;
  }

  private async waitFor(job: Job, run: Promise<void>): Promise<Job> {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([run, new Promise<void>((r) => (timer = setTimeout(r, this.waitMs)))]);
    clearTimeout(timer);
    return job;
  }

  private reserve(accounts: string[]) {
    const clash = accounts.filter((a) => this.busy.has(a));
    if (clash.length) throw validationError(`${clash.join(", ")} 계정에서 다른 작업이 실행 중입니다.`, "get_job으로 끝난 것을 확인한 뒤 다시 해 주세요.");
    for (const a of accounts) this.busy.add(a);
  }

  private release(accounts: string[]) {
    for (const a of accounts) this.busy.delete(a);
  }

  private fail(job: Job, account: string, folder: string, uids: number[], err: MailfoldError) {
    job.progress.failed += uids.length;
    job.errors.push({ account, folder, message: `${err.message}${err.hint ? ` ${err.hint}` : ""}`, uids });
  }

  private async retryOnce<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      const err = asMailfoldError(e);
      if (NON_RETRYABLE.has(err.code)) throw err;
      return fn();
    }
  }

  private entryBase(job: Job, account: string) {
    return {
      at: new Date(this.now()).toISOString(),
      jobId: job.id,
      ...(job.planId ? { planId: job.planId } : {}),
      ...(job.undoOf ? { undoOf: job.undoOf } : {}),
      via: this.via,
      account,
      action: job.action,
    };
  }

  private auditMove(job: Job, from: { account: string; folder: string; uidValidity: string }, kind: "move" | "copy", r: MoveResult) {
    this.audit.append({
      ...this.entryBase(job, from.account),
      kind,
      from: { folder: from.folder, uidValidity: from.uidValidity, uids: r.moved },
      to: { folder: r.destination, ...(r.destinationUidValidity ? { uidValidity: r.destinationUidValidity } : {}), uidMap: r.uidMap },
      ok: true,
    });
  }

  private sweep() {
    const now = this.now();
    for (const [id, p] of this.plans) {
      if (p.status !== "applying" && Date.parse(p.expiresAt) + PLAN_TTL_MS < now) this.plans.delete(id);
    }
  }
}


function flagChangeFor(action: PlanAction, gmail: boolean): FlagChange | undefined {
  switch (action) {
    case "mark_read":
      return { seen: true };
    case "mark_unread":
      return { seen: false };
    case "flag":
      return { flagged: true };
    case "unflag":
      return { flagged: false };
    case "archive":
      return gmail ? undefined : { seen: true };
    default:
      return undefined;
  }
}


function hasCondition(f: Filter): boolean {
  const keys: Array<keyof Filter> = ["folders", "from", "fromDomain", "subjectContains", "textContains", "after", "before", "unread", "flagged", "largerThan", "gmailQuery"];
  return keys.some((k) => f[k] !== undefined);
}


function fingerprint(action: string, destination: string | undefined, targets: PlanTarget[]): string {
  return createHash("sha256").update(JSON.stringify({ action, destination, targets })).digest("hex").slice(0, 16);
}


function chunk<T>(xs: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}
