/**
 * 웹 UI(/ui)와 API(/api)를 로컬 HTTP server로 검증합니다 (MemoryProvider, 메일 서버 없음).
 */
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { createHttpServer } from "../../src/adapters/http/server.js";
import { BulkService } from "../../src/core/bulk.js";
import { MailService } from "../../src/core/mail-service.js";
import { account, makeMessages, MemoryProvider } from "../support/memory-provider.js";

let server: Server | undefined;
afterEach(async () => {
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  server = undefined;
});

async function start(opts: { ui?: boolean } = {}) {
  const naver = new MemoryProvider(account("naver1", "imap", "개인 네이버"), {
    INBOX: { role: "inbox", messages: makeMessages(6, (i) => ({ unread: true, from: i < 4 ? "ad@aliexpress.com" : "friend@x.com" })) },
    업무: { messages: [] },
  });
  const service = new MailService([naver]);
  server = createHttpServer(service, { bulk: new BulkService(service), ...opts });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (path: string, body: unknown, headers: Record<string, string> = { origin: base, "x-mailfold": "1" }) =>
    fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  const json = async (r: Response | Promise<Response>) => (await r).json();
  return { base, naver, post, json };
}

describe("웹 UI (로컬 모드)", () => {
  it("/ui는 정적 파일을 보안 header와 함께 준다", async () => {
    const { base } = await start();
    const html = await fetch(`${base}/ui`);
    expect(html.status).toBe(200);
    expect(html.headers.get("content-type")).toContain("text/html");
    expect(html.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(await html.text()).toContain("Mailfold");
    expect((await fetch(`${base}/ui/app.js`)).headers.get("content-type")).toContain("javascript");
    expect((await fetch(`${base}/ui/app.css`)).status).toBe(200);
    expect((await fetch(`${base}/ui/../package.json`)).status).toBe(404);
  });

  it("읽기 API: 계정, 폴더, 검색, 본문, 통계", async () => {
    const { base, post, json } = await start();
    expect((await json(fetch(`${base}/api/accounts`))).accounts[0]).toMatchObject({ id: "naver1", alias: "개인 네이버" });
    const folders = await json(fetch(`${base}/api/folders?account=naver1`));
    expect(folders.accounts[0].folders.map((f: { path: string }) => f.path)).toEqual(["INBOX", "업무"]);
    const s = await json(post("/api/search", { filter: { from: ["aliexpress"] } }));
    expect(s.total).toBe(4);
    const m = await json(fetch(`${base}/api/message?id=${encodeURIComponent(s.items[0].id)}`));
    expect(m.subject).toBe(s.items[0].subject);
    const st = await json(post("/api/stats", { groupBy: "sender" }));
    expect(st.groups[0]).toMatchObject({ key: "ad@aliexpress.com", messages: 4 });
  });

  it("POST는 같은 Origin + X-Mailfold header가 있어야 한다 (CSRF 방지)", async () => {
    const { base, post } = await start();
    expect((await post("/api/search", {}, {})).status).toBe(403);
    expect((await post("/api/search", {}, { "x-mailfold": "1" })).status).toBe(403); // Origin 없음
    expect((await post("/api/search", {}, { origin: base })).status).toBe(403); // header 없음
    expect((await post("/api/search", {}, { origin: "http://evil.example", "x-mailfold": "1" })).status).toBe(403);
    expect((await post("/api/search", {})).status).toBe(200);
  });

  it("쓰기 API는 core 안전 장치를 그대로 쓴다", async () => {
    const { base, post, json } = await start();
    const ids = (await json(post("/api/search", { filter: { from: ["aliexpress"] } }))).items.map((m: { id: string }) => m.id);
    const r = await json(post("/api/update", { ids: ids.slice(0, 2), action: "mark_read" }));
    expect(r).toMatchObject({ ok: 2, failed: [] });
    const tooMany = await post("/api/update", { ids: Array.from({ length: 51 }, (_, i) => `x${i}`), action: "mark_read" });
    expect(tooMany.status).toBe(400);
    expect((await tooMany.json()).error.code).toBe("VALIDATION");
    const empty = await post("/api/plan", { action: "mark_read", filter: {} });
    expect(empty.status).toBe(400);
    expect((await post("/api/folders/create", { account: "naver1", path: "새폴더" })).status).toBe(200);
    expect((await json(fetch(`${base}/api/job?id=job_none`))).error.code).toBe("NOT_FOUND");
  });

  it("대량 정리: 미리 보기 → 적용 → 작업 기록 → 되돌리기", async () => {
    const { base, naver, post, json } = await start();
    const state = () => {
      const f = (naver as unknown as { folders: Record<string, { messages: Array<{ subject: string; unread?: boolean }> }> }).folders;
      return Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v.messages.map((m) => `${m.subject}|${m.unread}`).sort()]));
    };
    const before = state();
    const plan = await json(post("/api/plan", { action: "move", destination: "업무", filter: { accounts: ["naver1"], from: ["aliexpress"] } }));
    expect(plan.totals.messages).toBe(4);
    expect(plan.samples).toHaveLength(4);
    const job = await json(post("/api/apply", { planId: plan.planId, fingerprint: plan.fingerprint }));
    expect(job).toMatchObject({ status: "done", progress: { done: 4 } });
    const jobs = await json(fetch(`${base}/api/jobs`));
    expect(jobs.jobs.map((j: { jobId: string }) => j.jobId)).toEqual([job.jobId]);
    const undo = await json(post("/api/undo", { jobId: job.jobId }));
    expect(undo).toMatchObject({ kind: "undo", status: "done" });
    expect(state()).toEqual(before); // 원래 폴더로 (UID는 새로 받음)
    expect((await json(fetch(`${base}/api/jobs`))).jobs[1].undoneBy).toBe(undo.jobId);
  });

  it("ui: false면 /ui와 /api가 없다", async () => {
    const { base } = await start({ ui: false });
    expect((await fetch(`${base}/ui`)).status).toBe(404);
    expect((await fetch(`${base}/api/accounts`)).status).toBe(404);
  });
});
