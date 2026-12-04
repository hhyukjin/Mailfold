/**
 * MCP adapter: tool 정의(zod schema)와 결과 형식만 담당합니다.
 * 규칙과 IMAP 처리는 모두 core(MailService)에 있고, 여기서는 IMAP을 직접 만지지 않습니다.
 *
 * 1단계 tool (모두 읽기 전용):
 *   list_accounts, list_folders, search_messages, get_message, mailbox_stats
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { FilterSchema } from "../../core/filter.js";
import type { MailService } from "../../core/mail-service.js";
import { fail, ok } from "./present.js";

export const SERVER_NAME = "mailfold";
export const SERVER_VERSION = "0.1.0";

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;

const INSTRUCTIONS = [
  "Mailfold는 사용자의 여러 메일 계정(Gmail 여러 개, 네이버)을 하나로 묶어 검색·조회·통계를 제공합니다.",
  "- 계정은 ID(gmail1, naver1 등)나 사용자가 붙인 별칭으로 가리킵니다. 모르면 list_accounts를 먼저 부르세요.",
  "- 메일을 정리하려면 먼저 mailbox_stats로 발신자·도메인별 규모를 보고, search_messages로 확인하세요.",
  "- 본문은 get_message로 필요한 메일만 읽으세요. 검색 결과에는 header만 들어 있습니다.",
  "- 지금 버전은 읽기 전용입니다. 메일을 옮기거나 지우거나 읽음 표시를 바꾸지 않습니다.",
].join("\n");

export function createMcpServer(service: MailService): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { instructions: INSTRUCTIONS });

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

  return server;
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
