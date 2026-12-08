/**
 * 웹 UI용 JSON API (/api/...). 로컬 HTTP 모드에서만 켜집니다 (원격 모드에서는 404).
 *
 * - MCP tool과 같은 core(MailService, BulkService)를 그대로 부릅니다. 안전 장치를 우회하는 길은 없습니다.
 * - Host/Origin 검사는 server.ts가 먼저 합니다. 여기서는 모든 POST에 같은 Origin과 X-Mailfold 헤더를 요구합니다
 *   (다른 사이트의 form/fetch가 메일을 바꾸지 못하게: custom header는 cross-origin에서 preflight가 필요하고, 우리는 응답하지 않습니다).
 */
import type { AccountManager } from "../../accounts/manager.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { MAX_PLAN_MESSAGES, type BulkService, type Job, type Plan } from "../../core/bulk.js";
import { asMailfoldError, validationError } from "../../core/errors.js";
import { MAX_UPDATE_IDS, type MailService } from "../../core/mail-service.js";
import type { MessageDetail } from "../../core/types.js";
import { mailFrameCsp, mailFrameDocument, sanitizeMailHtml } from "./mail-html.js";
import { UiSettings } from "./ui-settings.js";

export const CSRF_HEADER = "x-mailfold";

const ACTIONS = ["move", "trash", "archive", "mark_read", "mark_unread", "flag", "unflag"] as const;

const schemas = {
  search: z.object({ filter: z.unknown().optional(), limit: z.number().int().min(1).max(100).optional(), order: z.enum(["date_desc", "date_asc"]).optional(), cursor: z.string().optional() }),
  stats: z.object({ filter: z.unknown().optional(), groupBy: z.enum(["sender", "domain", "month", "folder", "account"]), top: z.number().int().min(1).max(50).optional() }),
  update: z.object({ ids: z.array(z.string().min(1)).min(1).max(MAX_UPDATE_IDS), action: z.enum([...ACTIONS, "restore"]), destination: z.string().min(1).max(200).optional() }),
  createFolder: z.object({ account: z.string().min(1), path: z.string().min(1).max(200) }),
  planFilter: z.object({ action: z.enum([...ACTIONS, "restore"]), filter: z.unknown(), destination: z.string().min(1).max(200).optional() }),
  planIds: z.object({ ids: z.array(z.string().min(1)).min(1).max(MAX_PLAN_MESSAGES), action: z.enum([...ACTIONS, "restore"]), destination: z.string().min(1).max(200).optional() }),
  apply: z.object({ planId: z.string().min(1), fingerprint: z.string().min(1) }),
  undo: z.object({ jobId: z.string().min(1) }),
  accountRef: z.object({ id: z.string().min(1).max(20) }),
};

type Handler = (body: unknown, url: URL) => Promise<unknown> | unknown;

export function createApi(service: MailService, bulk: BulkService, settings: UiSettings = new UiSettings(() => service.listAccounts()), accounts?: AccountManager) {
  const bodies = new BodyCache(service);
  /** 메일 HTML을 정리한 별도 문서. 웹 UI가 sandbox iframe으로 엽니다. images=1이면 원격 이미지 허용. */
  const messageFrame = async (res: ServerResponse, url: URL) => {
    const m = await bodies.load(url.searchParams.get("id") ?? "");
    const allow = url.searchParams.get("images") === "1";
    const r = sanitizeMailHtml(m.html ?? "", { inline: inlineMap(m.inlineImages), allowRemoteImages: allow });
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": mailFrameCsp(allow),
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
    });
    res.end(mailFrameDocument(r));
    return true;
  };
  const parse = <T>(schema: z.ZodType<T>, body: unknown): T => {
    const r = schema.safeParse(body ?? {});
    if (!r.success) throw validationError(`입력이 올바르지 않습니다: ${r.error.issues.map((i) => `${i.path.join(".") || "(전체)"} ${i.message}`).join(", ")}`);
    return r.data;
  };
  const get: Record<string, Handler> = {
    "/api/accounts": () => ({ accounts: service.listAccounts() }),
    "/api/folders": async (_b, url) => {
      const accounts = url.searchParams.getAll("account");
      const r = await service.listFolders(accounts.length ? accounts : undefined);
      return {
        accounts: r.accounts.map((a) => ({ account: a.account, folders: a.folders.filter((f) => f.selectable).map((f) => ({ path: f.path, ...(f.role ? { role: f.role } : {}), messages: f.messages, unseen: f.unseen })) })),
        partial: r.partial,
      };
    },
    "/api/message": async (_b, url) => {
      const { html, inlineImages, ...m } = await bodies.load(url.searchParams.get("id") ?? "");
      if (!html) return m;
      const r = sanitizeMailHtml(html, { inline: inlineMap(inlineImages) });
      return { ...m, htmlInfo: { remoteImages: r.remoteImages, inlineImages: r.inlineImages, links: r.links, warnedLinks: r.warnedLinks, truncated: r.truncated } };
    },
    "/api/cache-status": () => service.cacheStatus(),
    "/api/jobs": () => ({ jobs: bulk.listJobs().map(presentJob) }),
    "/api/job": (_b, url) => presentJob(bulk.getJob(url.searchParams.get("id") ?? "")),
    "/api/ui-settings": () => settings.get(),
    ...(accounts
      ? {
          "/api/account-presets": () => ({ presets: accounts.presets() }),
          "/api/accounts/manage": () => accounts.list(),
          "/api/accounts/suggest-id": (_b: unknown, url: URL) => ({ id: accounts.suggestId(url.searchParams.get("preset") ?? "custom", url.searchParams.get("email") ?? undefined) }),
        }
      : {}),
  };
  const post: Record<string, Handler> = {
    "/api/search": (b) => {
      const x = parse(schemas.search, b);
      return service.search(x.filter ?? {}, { limit: x.limit ?? 50, order: x.order, cursor: x.cursor });
    },
    "/api/stats": (b) => {
      const x = parse(schemas.stats, b);
      return service.stats(x.filter ?? {}, { groupBy: x.groupBy, top: x.top ?? 30 });
    },
    "/api/update": (b) => {
      const x = parse(schemas.update, b);
      return service.updateMessages(x.ids, x.action, x.destination ? { destination: x.destination } : {});
    },
    "/api/folders/create": (b) => {
      const x = parse(schemas.createFolder, b);
      return service.createFolder(x.account, x.path);
    },
    // 선택한 메일 일괄 처리: 계획만 만들고(메일은 그대로), 사용자가 확인하면 /api/apply로 실행합니다.
    "/api/plan-ids": async (b) => {
      const x = parse(schemas.planIds, b);
      return presentPlan(await bulk.planIds({ ids: x.ids, action: x.action, ...(x.destination ? { destination: x.destination } : {}) }));
    },
    // "검색 결과 N통 모두 선택": 불러온 목록이 아니라 검색 조건 전체로 계획. MCP plan_bulk_action과 같은 규칙
    // (조건 없는 계획 거부, 최대 5,000통, 별표·Gmail 중요·최근 7일 제외, 네이버 휴지통 1,000통)을 그대로 씁니다.
    "/api/plan-filter": async (b) => {
      const x = parse(schemas.planFilter, b);
      return presentPlan(await bulk.plan({ action: x.action, filter: x.filter, ...(x.destination ? { destination: x.destination } : {}) }));
    },
    "/api/apply": async (b) => {
      const x = parse(schemas.apply, b);
      return presentJob(await bulk.apply(x.planId, x.fingerprint));
    },
    // 계정 닉네임·색 (data/ui-settings.json). 색은 팔레트 id만 받습니다.
    "/api/ui-settings": (b) => settings.update(b),
    // 지금 동기화: background로 시작하고 곧바로 돌아옵니다. 진행은 /api/cache-status로 봅니다.
    "/api/cache-sync": () => {
      const { started, done } = service.syncAll();
      done.catch(() => undefined); // 실패는 계정별로 cache-status에 남음
      return { started };
    },
    "/api/undo": async (b) => {
      const x = parse(schemas.undo, b);
      return presentJob(await bulk.undo(x.jobId));
    },
    // 계정 관리 (도구 > 계정 관리). 연결 테스트는 읽기만 하고 아무것도 저장하지 않습니다.
    ...(accounts
      ? {
          "/api/accounts/test": (b: unknown) => accounts.test(b),
          "/api/accounts/add": (b: unknown) => accounts.add(b),
          "/api/accounts/update": (b: unknown) => {
            const x = parse(schemas.accountRef.passthrough(), b);
            const { id, ...rest } = x;
            return accounts.update(id, rest);
          },
          "/api/accounts/migrate": (b: unknown) => accounts.migrate(parse(schemas.accountRef, b).id),
          "/api/accounts/remove": async (b: unknown) => {
            const x = parse(schemas.accountRef.extend({ confirm: z.string() }), b);
            if (x.confirm !== x.id) throw validationError("지울 계정 ID를 똑같이 적어 주세요.");
            const r = await accounts.remove(x.id);
            await settings.forget(x.id); // 그 계정의 닉네임·색 설정도 지움
            return r;
          },
        }
      : {}),
  };

  /** 처리했으면 true. /api/로 시작하지 않으면 false. */
  return async function handle(req: IncomingMessage, res: ServerResponse, url: URL, readBody: () => Promise<unknown>, sameOrigin: boolean): Promise<boolean> {
    if (!url.pathname.startsWith("/api/")) return false;
    try {
      if (req.method === "GET" && url.pathname === "/api/message-frame") return await messageFrame(res, url);
      if (req.method === "GET" && get[url.pathname]) return reply(res, 200, await get[url.pathname]!(undefined, url));
      if (req.method === "POST" && post[url.pathname]) {
        if (!sameOrigin || req.headers[CSRF_HEADER] !== "1") return reply(res, 403, { error: { code: "FORBIDDEN", message: "웹 UI에서 보낸 요청만 받습니다." } });
        return reply(res, 200, await post[url.pathname]!(await readBody(), url));
      }
      return reply(res, 404, { error: { code: "NOT_FOUND", message: "없는 API입니다." } });
    } catch (e) {
      if (e && typeof e === "object" && "status" in e) throw e; // 본문 크기·JSON 오류는 server.ts가 처리
      const err = asMailfoldError(e);
      const status = err.code === "NOT_FOUND" ? 404 : err.code === "VALIDATION" || err.code === "UIDVALIDITY_CHANGED" || err.code === "UNSUPPORTED" || err.code === "TRASH_NOT_FOUND" ? 400 : 500;
      return reply(res, status, { error: { code: err.code, message: err.message, ...(err.hint ? { hint: err.hint } : {}) } });
    }
  };
}

/**
 * 본문 HTML 캐시: /api/message가 읽은 원문 HTML을 잠시 두었다가 /api/message-frame(iframe)이 다시 쓰게 합니다
 * (메일 서버에서 두 번 받지 않게). 최근 20통, 10분.
 */
class BodyCache {
  private readonly items = new Map<string, { at: number; detail: MessageDetail }>();
  constructor(private readonly service: MailService) {}
  async load(id: string): Promise<MessageDetail> {
    const hit = this.items.get(id);
    if (hit && Date.now() - hit.at < 10 * 60_000) return hit.detail;
    const detail = await this.service.getMessage(id, { maxChars: 20_000, withHtml: true });
    this.items.delete(id);
    this.items.set(id, { at: Date.now(), detail });
    while (this.items.size > 20) this.items.delete(this.items.keys().next().value!);
    return detail;
  }
}

function inlineMap(images: MessageDetail["inlineImages"]) {
  return new Map((images ?? []).flatMap((i) => [i.cid, i.cid.toLowerCase()].map((k) => [k, `data:${i.contentType};base64,${i.content.toString("base64")}`] as const)));
}

function reply(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
  return true;
}

export function presentPlan(p: Plan) {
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
    warnings: p.warnings,
    partial: p.partial,
  };
}

export function presentJob(j: Job) {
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
    errors: j.errors.slice(0, 20).map((e) => ({ account: e.account, folder: e.folder, message: e.message, count: e.uids.length })),
    notes: j.notes,
    ...(j.unrecoverable?.length ? { unrecoverable: j.unrecoverable } : {}),
    ...(j.undoneBy ? { undoneBy: j.undoneBy } : {}),
  };
}
