/**
 * MCP adapter: tool 정의(zod schema)와 결과 형식만 담당합니다.
 * 규칙과 IMAP 처리는 모두 core(MailService)에 있고, 여기서는 IMAP을 직접 만지지 않습니다.
 *
 * 읽기 tool: list_accounts, list_folders, search_messages, get_message, mailbox_stats
 * 쓰기 tool (2단계): update_messages (최대 50통 직접 처리), create_folder
 * 대량 정리 (2단계): plan_bulk_action(미리 보기) → apply_plan(적용) → get_job(진행) → undo_job(되돌리기)
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { FilterSchema } from "../../core/filter.js";
import { BulkService, MAX_PLAN_MESSAGES, type Job, type Plan } from "../../core/bulk.js";
import { MAX_UPDATE_IDS, type MailService } from "../../core/mail-service.js";
import { fail, ok } from "./present.js";

export const SERVER_NAME = "mailfold";
export const SERVER_VERSION = "0.1.0";

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;
/** 휴지통 이동이 들어 있어 destructive로 표시합니다 (클라이언트가 실행 전에 확인을 받도록). 영구 삭제는 하지 않습니다. */
const WRITE_DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true } as const;
const WRITE_SAFE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;

const INSTRUCTIONS = [
  "Mailfold는 사용자의 여러 메일 계정(Gmail 여러 개, 네이버)을 하나로 묶어 검색·조회·통계를 제공합니다.",
  "- 계정은 ID(gmail1, naver1 등)나 사용자가 붙인 별칭으로 가리킵니다. 모르면 list_accounts를 먼저 부르세요.",
  "- 메일을 정리하려면 먼저 mailbox_stats로 발신자·도메인별 규모를 보고, search_messages로 확인하세요.",
  "- 본문은 get_message로 필요한 메일만 읽으세요. 검색 결과에는 header만 들어 있습니다.",
  "- update_messages로 메일 몇 통(최대 50)을 id로 옮기기·휴지통·복원·보관·읽음·별표 처리할 수 있습니다. 실행 전에 대상과 작업을 사용자에게 보여 주고 확인을 받으세요. 결과의 jobId로 undo_job을 부르면 되돌립니다.",
  "- 휴지통은 서버가 알려 준 휴지통으로만 옮기고, 영구 삭제는 하지 않습니다. 결과의 newId가 옮겨진 메일의 새 id입니다.",
  "- 폴더(Gmail은 label)가 필요하면 create_folder로 만드세요.",
  `- 50통이 넘는 정리는 plan_bulk_action으로 미리 보기를 만들고(최대 ${MAX_PLAN_MESSAGES}통, 별표·Gmail 중요·최근 7일 메일은 기본 제외), 사용자에게 요약을 보여 확인받은 뒤 apply_plan(planId, fingerprint)으로 실행하세요.`,
  "- apply_plan이 status running을 돌려주면 get_job으로 진행을 확인하세요. 잘못 처리했으면 undo_job(jobId)으로 되돌릴 수 있습니다.",
].join("\n");

const READ_ONLY_INSTRUCTIONS = [
  ...INSTRUCTIONS.split("\n").slice(0, 4),
  "- 이 연결(원격)은 읽기 전용입니다. 메일을 옮기거나 지우거나 표시를 바꾸려면 Mailfold를 실행한 PC에서 하세요.",
].join("\n");

export interface McpServerOptions {
  /** false면 읽기 tool 5개만 등록합니다 (원격 모드: OAuth 권한이 mail.read뿐이므로). 기본 true */
  write?: boolean;
}

export function createMcpServer(service: MailService, bulk: BulkService = new BulkService(service), opts: McpServerOptions = {}): McpServer {
  const write = opts.write ?? true;
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { instructions: write ? INSTRUCTIONS : READ_ONLY_INSTRUCTIONS });

  server.registerTool(
    "list_accounts",
    {
      title: "메일 계정 목록",
      description: "연결된 메일 계정(ID, 별칭, 종류, 이메일)을 보여 줍니다.",
      inputSchema: {},
      annotations: READ_ONLY,
    },
    async () => {
      try {
        return ok({ accounts: service.listAccounts() });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "list_folders",
    {
      title: "폴더 목록",
      description:
        "계정별 폴더와 역할(inbox, sent, trash, all 등), 메일 수, 안 읽은 수를 보여 줍니다. role이 없는 폴더는 사용자/자동 분류 폴더입니다.",
      inputSchema: { accounts: z.array(z.string().min(1)).max(20).optional().describe("계정 ID나 별칭. 없으면 전체") },
      annotations: READ_ONLY,
    },
    async ({ accounts }) => {
      try {
        const r = await service.listFolders(accounts);
        return ok({
          accounts: r.accounts.map((a) => ({
            account: a.account,
            folders: a.folders
              .filter((f) => f.selectable)
              .map((f) => ({ path: f.path, ...(f.role ? { role: f.role } : {}), messages: f.messages, unseen: f.unseen })),
          })),
          ...(r.partial.length ? { partial: r.partial } : {}),
        });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "search_messages",
    {
      title: "메일 검색",
      description:
        "조건(filter)에 맞는 메일을 여러 계정에서 찾아 header 요약(보낸 사람, 제목, 날짜, 크기, 읽음 여부)을 최신순으로 돌려줍니다. " +
        "결과의 id로 get_message를 부를 수 있습니다. 더 보려면 nextCursor를 같은 filter와 함께 넘기세요.",
      inputSchema: {
        filter: FilterSchema.default({}),
        order: z.enum(["date_desc", "date_asc"]).default("date_desc"),
        limit: z.number().int().min(1).max(100).default(20),
        cursor: z.string().optional(),
      },
      annotations: READ_ONLY,
    },
    async ({ filter, order, limit, cursor }) => {
      try {
        const r = await service.search(filter, { order, limit, cursor });
        return ok({
          total: r.total,
          shown: r.items.length,
          items: r.items.map(compactSummary),
          ...(r.nextCursor ? { nextCursor: r.nextCursor } : {}),
          ...(r.notes.length ? { notes: r.notes } : {}),
          ...(r.partial.length ? { partial: r.partial } : {}),
        });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "get_message",
    {
      title: "메일 읽기",
      description: "메일 한 통의 본문(텍스트)과 첨부 목록을 가져옵니다. 읽음 표시는 바뀌지 않습니다.",
      inputSchema: {
        id: z.string().min(1).describe("search_messages 결과의 id"),
        maxChars: z.number().int().min(200).max(20_000).default(4000).describe("본문 최대 글자 수"),
        includeHeaders: z.boolean().default(false),
      },
      annotations: READ_ONLY,
    },
    async ({ id, maxChars, includeHeaders }) => {
      try {
        const m = await service.getMessage(id, { maxChars, includeHeaders });
        return ok({ ...m }, maxChars + 6000);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "mailbox_stats",
    {
      title: "메일 통계",
      description:
        "조건에 맞는 메일을 보낸 사람(sender), 도메인(domain), 월(month), 폴더(folder), 계정(account)별로 묶어 메일 수와 용량을 셉니다. " +
        "대량 정리 대상을 고를 때 먼저 쓰세요. 메일 본문은 읽지 않습니다.",
      inputSchema: {
        filter: FilterSchema.default({}),
        groupBy: z.enum(["sender", "domain", "month", "folder", "account"]),
        metric: z.enum(["count", "bytes"]).default("count").describe("정렬 기준"),
        top: z.number().int().min(1).max(50).default(20),
      },
      annotations: READ_ONLY,
    },
    async ({ filter, groupBy, metric, top }) => {
      try {
        const r = await service.stats(filter, { groupBy, metric, top });
        return ok({
          total: r.total,
          matched: r.matched,
          scanned: r.scanned,
          ...(r.truncated ? { truncated: true } : {}),
          groups: r.groups,
          ...(r.otherGroups ? { otherGroups: r.otherGroups } : {}),
          tookMs: r.tookMs,
          ...(r.notes.length ? { notes: r.notes } : {}),
          ...(r.partial.length ? { partial: r.partial } : {}),
        });
      } catch (e) {
        return fail(e);
      }
    },
  );

  if (!write) return server;

  server.registerTool(
    "update_messages",
    {
      title: "메일 처리 (최대 50통)",
      description:
        "search_messages 결과의 id로 메일을 직접 처리합니다. action: move(destination 폴더로 옮기기), trash(휴지통으로, 영구 삭제 아님), " +
        "archive(Gmail은 받은편지함에서 빼기, 네이버는 읽음 처리만), mark_read, mark_unread, flag(별표), unflag, " +
        "restore(휴지통 메일을 받은편지함으로. 원래 폴더와 상관없이 항상 받은편지함, 읽음·별표 표시는 그대로). " +
        "옮기면 메일 id가 바뀌므로 결과의 moved[].newId를 쓰세요. 결과의 jobId로 undo_job을 부르면 되돌립니다. " +
        "네이버는 옮길 폴더가 4,900통 이상이면 거부합니다(IMAP 폴더당 5,000통 표시 제한). 네이버 휴지통은 개수와 상관없이 옮기되, 옮긴 메일이 IMAP에서 안 보이면 failed와 unrecoverable(웹에서 복원할 목록)로 알려 줍니다. 실행 전에 사용자에게 대상과 작업을 확인받으세요.",
      inputSchema: {
        ids: z.array(z.string().min(1)).min(1).max(MAX_UPDATE_IDS).describe(`search_messages 결과의 id (1~${MAX_UPDATE_IDS}개)`),
        action: z.enum(["move", "trash", "archive", "mark_read", "mark_unread", "flag", "unflag", "restore"]),
        destination: z.string().min(1).max(200).optional().describe("move일 때 옮길 폴더 경로 (list_folders의 path)"),
      },
      annotations: WRITE_DESTRUCTIVE,
    },
    async ({ ids, action, destination }) => {
      try {
        const r = await service.updateMessages(ids, action, destination ? { destination } : {});
        return ok({
          action: r.action,
          ...(r.jobId ? { jobId: r.jobId } : {}),
          ok: r.ok,
          failed: r.failed,
          ...(r.moved ? { moved: r.moved } : {}),
          ...(r.unrecoverable?.length ? { unrecoverable: r.unrecoverable } : {}),
          ...(r.notes.length ? { notes: r.notes } : {}),
        });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "create_folder",
    {
      title: "폴더 만들기",
      description: "계정에 폴더(Gmail은 label)를 만듭니다. 이미 있으면 그대로 두고 created=false를 돌려줍니다. 하위 폴더는 '상위/하위'처럼 경로로 적으세요.",
      inputSchema: {
        account: z.string().min(1).describe("계정 ID나 별칭"),
        path: z.string().min(1).max(200).describe("만들 폴더 경로"),
      },
      annotations: WRITE_SAFE,
    },
    async ({ account, path }) => {
      try {
        return ok({ ...(await service.createFolder(account, path)) });
      } catch (e) {
        return fail(e);
      }
    },
  );

  const ACTIONS = ["move", "trash", "archive", "mark_read", "mark_unread", "flag", "unflag"] as const;

  server.registerTool(
    "plan_bulk_action",
    {
      title: "대량 정리 미리 보기",
      description:
        "조건(filter)에 맞는 메일로 대량 작업 계획을 만듭니다. 메일은 아직 바꾸지 않습니다. " +
        `대상 UID를 그 순간 그대로 저장하고(30분 유효, 최대 ${MAX_PLAN_MESSAGES}통), 별표·Gmail 중요·최근 7일 메일은 includeProtected 없이는 뺍니다. ` +
        "결과의 총 수·계정/폴더별 수·주요 발신자·샘플을 사용자에게 보여 주고 확인받은 뒤 apply_plan을 부르세요. " +
        "네이버는 옮길 폴더가 4,900통 이상이거나 넣은 뒤 5,000통을 넘으면 거부합니다(IMAP 폴더당 5,000통 표시 제한). 네이버 휴지통은 개수로 막지 않지만 한 계획에 1,000통까지이고, 넘으면 조건을 나눠 여러 번 하세요. 결과의 unrecoverable은 메일 웹에서 직접 복원할 메일입니다.",
      inputSchema: {
        action: z.enum(ACTIONS),
        filter: FilterSchema.describe("search_messages와 같은 조건. 조건이 하나도 없으면 거부합니다"),
        destination: z.string().min(1).max(200).optional().describe("move일 때 옮길 폴더 경로"),
        includeProtected: z.boolean().optional().describe("true면 별표·중요·최근 7일 메일도 포함 (사용자가 명시했을 때만)"),
      },
      annotations: { ...READ_ONLY, idempotentHint: false },
    },
    async ({ action, filter, destination, includeProtected }) => {
      try {
        return ok(presentPlan(await bulk.plan({ action, filter, ...(destination ? { destination } : {}), ...(includeProtected !== undefined ? { includeProtected } : {}) })));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "apply_plan",
    {
      title: "대량 정리 실행",
      description:
        "plan_bulk_action으로 만든 계획을 실행합니다. 계획에 저장된 메일만 처리하고, 그 사이 사라진 메일은 건너뜁니다. " +
        "계획은 한 번만 실행할 수 있습니다. 20초 안에 끝나지 않으면 status running과 jobId를 돌려주니 get_job으로 확인하세요.",
      inputSchema: {
        planId: z.string().min(1),
        fingerprint: z.string().min(1).describe("plan_bulk_action 결과의 fingerprint (다른 계획을 잘못 실행하는 것을 막음)"),
      },
      annotations: { ...WRITE_DESTRUCTIVE, idempotentHint: false },
    },
    async ({ planId, fingerprint }) => {
      try {
        return ok(presentJob(await bulk.apply(planId, fingerprint)));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "get_job",
    {
      title: "실행 상태",
      description: "apply_plan 또는 undo_job의 진행률과 결과(처리·건너뜀·실패 수, 오류)를 보여 줍니다.",
      inputSchema: { jobId: z.string().min(1) },
      annotations: READ_ONLY,
    },
    async ({ jobId }) => {
      try {
        return ok(presentJob(bulk.getJob(jobId)));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "undo_job",
    {
      title: "실행 되돌리기",
      description:
        "apply_plan이나 update_messages로 실행한 job을 되돌립니다: 옮긴 메일은 원래 폴더로, 휴지통으로 옮긴 메일은 받은편지함으로, 바꾼 읽음·별표는 이전 상태로. " +
        "그 사이 다른 곳으로 옮겨진 메일은 되돌리지 못하고 수를 알려 줍니다. job 하나는 한 번만 되돌릴 수 있습니다.",
      inputSchema: { jobId: z.string().min(1).describe("apply_plan이나 update_messages 결과의 jobId") },
      annotations: { ...WRITE_SAFE, idempotentHint: false },
    },
    async ({ jobId }) => {
      try {
        return ok(presentJob(await bulk.undo(jobId)));
      } catch (e) {
        return fail(e);
      }
    },
  );

  return server;
}

function presentPlan(p: Plan) {
  return {
    planId: p.id,
    fingerprint: p.fingerprint,
    expiresAt: p.expiresAt,
    action: p.action,
    ...(p.destination ? { destination: p.destination } : {}),
    totals: p.totals,
    byFolder: p.byFolder,
    excluded: p.excluded,
    topSenders: p.topSenders,
    samples: p.samples.map((m) => ({ id: m.id, account: m.account, folder: m.folder, date: m.date, from: m.from, subject: m.subject })),
    ...(p.warnings.length ? { warnings: p.warnings } : {}),
    ...(p.partial.length ? { partial: p.partial } : {}),
  };
}

function presentJob(j: Job) {
  return {
    jobId: j.id,
    kind: j.kind,
    status: j.status,
    action: j.action,
    ...(j.planId ? { planId: j.planId } : {}),
    ...(j.undoOf ? { undoOf: j.undoOf } : {}),
    progress: j.progress,
    startedAt: j.startedAt,
    ...(j.finishedAt ? { finishedAt: j.finishedAt } : {}),
    ...(j.errors.length ? { errors: j.errors.slice(0, 20).map((e) => ({ account: e.account, folder: e.folder, message: e.message, count: e.uids.length })) } : {}),
    ...(j.notes.length ? { notes: j.notes } : {}),
    ...(j.undoneBy ? { undoneBy: j.undoneBy } : {}),
    ...(j.unrecoverable?.length ? { unrecoverable: j.unrecoverable.slice(0, 100) } : {}),
  };
}

/** 검색 결과 한 줄: 모델이 읽기 쉽도록 필요한 것만 */
function compactSummary(m: import("../../core/types.js").MessageSummary) {
  return {
    id: m.id,
    account: m.account,
    folder: m.folder,
    date: m.date,
    from: m.from.name ? `${m.from.name} <${m.from.address}>` : m.from.address,
    subject: m.subject,
    size: m.size,
    ...(m.unread ? { unread: true } : {}),
    ...(m.flagged ? { flagged: true } : {}),
    ...(m.labels?.length ? { labels: m.labels } : {}),
  };
}
