/**
 * 쓰기 tool 계약: update_messages, create_folder (메모리 provider, 메일 서버 없음).
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { createMcpServer } from "../../src/adapters/mcp/server.js";
import { MailService } from "../../src/core/mail-service.js";
import { MemoryAuditLog } from "../../src/core/bulk.js";
import { account, makeMessages, MemoryProvider } from "../support/memory-provider.js";

let client: Client | undefined;
afterEach(async () => {
  await client?.close();
  client = undefined;
});

function providers(opts: { naverTrash?: number } = {}) {
  const naver = new MemoryProvider(account("naver1", "imap"), {
    INBOX: { role: "inbox", messages: makeMessages(6, (i) => ({ unread: true, from: i < 3 ? "ad@aliexpress.com" : "me@x.com" })) },
    업무: { messages: [] },
    "Deleted Messages": { role: "trash", messages: makeMessages(opts.naverTrash ?? 0, (i) => ({ uid: 1000 + i })) },
  });
  const gmail = new MemoryProvider(account("gmail1", "gmail"), {
    INBOX: { role: "inbox", messages: makeMessages(3, (i) => ({ uid: 10 + i, gmailMessageId: `g${i}` })) },
    "[Gmail]/전체보관함": { role: "all", messages: makeMessages(3, (i) => ({ uid: 20 + i, gmailMessageId: `g${i}` })) },
    "[Gmail]/휴지통": { role: "trash", messages: [] },
  });
  return { naver, gmail };
}

async function connect(opts: { naverTrash?: number } = {}) {
  const p = providers(opts);
  const server = createMcpServer(new MailService([p.naver, p.gmail], { audit: new MemoryAuditLog() }));
  const [a, b] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return { c: client, ...p };
}

const json = (r: unknown) => JSON.parse(((r as { content: Array<{ text: string }> }).content[0]!).text);
const call = async (c: Client, name: string, args: Record<string, unknown>) => json(await c.callTool({ name, arguments: args }));
const ids = async (c: Client, filter: Record<string, unknown>) =>
  (await call(c, "search_messages", { filter, limit: 50 })).items.map((m: { id: string }) => m.id) as string[];

describe("쓰기 tool", () => {
  it("trash → jobId로 undo_job, restore는 휴지통 메일을 원래 폴더로", async () => {
    const { c } = await connect();
    const target = await ids(c, { accounts: ["naver1"], fromDomain: ["aliexpress.com"] });
    const t = await call(c, "update_messages", { ids: target, action: "trash" });
    expect(t.jobId).toMatch(/^job_/);
    expect((await call(c, "undo_job", { jobId: t.jobId })).status).toBe("done");
    const again = await call(c, "update_messages", { ids: await ids(c, { accounts: ["naver1"], fromDomain: ["aliexpress.com"] }), action: "trash" });
    const r = await call(c, "update_messages", { ids: again.moved.map((m: { newId: string }) => m.newId), action: "restore" });
    expect(r).toMatchObject({ action: "restore", ok: 3, failed: [] });
    expect(r.moved.every((m: { folder: string }) => m.folder === "INBOX")).toBe(true);
  });

  it("mark_read → 검색 결과에서 읽음으로 보인다", async () => {
    const { c } = await connect();
    const target = await ids(c, { accounts: ["naver1"], fromDomain: ["aliexpress.com"] });
    expect(target).toHaveLength(3);
    const r = await call(c, "update_messages", { ids: target, action: "mark_read" });
    expect(r).toMatchObject({ action: "mark_read", ok: 3, failed: [] });
    expect(await ids(c, { accounts: ["naver1"], unread: true })).toHaveLength(3);
  });

  it("move → newId로 바로 읽을 수 있고, 원래 id는 더 이상 없다", async () => {
    const { c } = await connect();
    const [id] = await ids(c, { accounts: ["naver1"], fromDomain: ["aliexpress.com"] });
    const r = await call(c, "update_messages", { ids: [id], action: "move", destination: "업무" });
    expect(r.ok).toBe(1);
    expect(r.moved[0]).toMatchObject({ id, folder: "업무", newId: expect.any(String) });
    const m = await call(c, "get_message", { id: r.moved[0].newId });
    expect(m.folder).toBe("업무");
    const again = await call(c, "update_messages", { ids: [id], action: "mark_read" });
    expect(again.ok).toBe(0);
    expect(again.failed[0].error).toContain("이미 없습니다");
  });

  it("trash → 휴지통으로 (네이버), 휴지통이 4,900통 이상이면 거부", async () => {
    const ok = await connect();
    const [id] = await ids(ok.c, { accounts: ["naver1"], fromDomain: ["aliexpress.com"] });
    const r = await call(ok.c, "update_messages", { ids: [id], action: "trash" });
    expect(r.moved[0].folder).toBe("Deleted Messages");
    await client!.close();

    const full = await connect({ naverTrash: 4900 });
    const [id2] = await ids(full.c, { accounts: ["naver1"], fromDomain: ["aliexpress.com"] });
    const blocked = await call(full.c, "update_messages", { ids: [id2], action: "trash" });
    expect(blocked.ok).toBe(0);
    expect(blocked.failed[0].error).toContain("4900");
    expect(full.naver.calls.some((x) => x.startsWith("trash:"))).toBe(false);
  });

  it("archive: 네이버는 읽음 처리만, Gmail은 INBOX → 전체보관함", async () => {
    const { c, naver } = await connect();
    const [n] = await ids(c, { accounts: ["naver1"], fromDomain: ["aliexpress.com"] });
    const rn = await call(c, "update_messages", { ids: [n], action: "archive" });
    expect(rn.ok).toBe(1);
    expect(rn.moved).toBeUndefined();
    expect(rn.notes[0]).toContain("읽음 처리만");
    expect(naver.calls.some((x) => x.startsWith("move:"))).toBe(false);

    const [g] = await ids(c, { accounts: ["gmail1"], scope: "inbox" });
    const rg = await call(c, "update_messages", { ids: [g], action: "archive" });
    expect(rg.moved[0].folder).toBe("[Gmail]/전체보관함");

    // INBOX가 아닌 곳(전체보관함)의 id로 보관하면 거부
    const [all] = await ids(c, { accounts: ["gmail1"] });
    const bad = await call(c, "update_messages", { ids: [all], action: "archive" });
    expect(bad.failed[0].error).toContain("INBOX");
  });

  it("flag / unflag", async () => {
    const { c } = await connect();
    const [id] = await ids(c, { accounts: ["naver1"] });
    expect((await call(c, "update_messages", { ids: [id], action: "flag" })).ok).toBe(1);
    expect(await ids(c, { accounts: ["naver1"], flagged: true })).toEqual([id]);
    await call(c, "update_messages", { ids: [id], action: "unflag" });
    expect(await ids(c, { accounts: ["naver1"], flagged: true })).toEqual([]);
  });

  it("입력 검증: 50개 초과, move인데 destination 없음, 잘못된 id", async () => {
    const { c } = await connect();
    const tooMany = await c.callTool({ name: "update_messages", arguments: { ids: Array.from({ length: 51 }, (_, i) => `x${i}`), action: "mark_read" } });
    expect(tooMany.isError).toBe(true);
    const noDest = await c.callTool({ name: "update_messages", arguments: { ids: (await ids(c, { accounts: ["naver1"] })).slice(0, 1), action: "move" } });
    expect(noDest.isError).toBe(true);
    expect(json(noDest).error.message).toContain("destination");
    const badId = await call(c, "update_messages", { ids: ["nope"], action: "mark_read" });
    expect(badId).toMatchObject({ ok: 0, failed: [{ id: "nope", error: expect.stringContaining("메일 참조") }] });
  });

  it("create_folder: 새로 만들고, 다시 부르면 created=false, 별칭·ID로 계정 지정", async () => {
    const { c } = await connect();
    expect(await call(c, "create_folder", { account: "naver1", path: "Mailfold-테스트" })).toEqual({ account: "naver1", path: "Mailfold-테스트", created: true });
    expect(await call(c, "create_folder", { account: "naver1", path: "Mailfold-테스트" })).toMatchObject({ created: false });
    const folders = await call(c, "list_folders", { accounts: ["naver1"] });
    expect(folders.accounts[0].folders.map((f: { path: string }) => f.path)).toContain("Mailfold-테스트");
    const missing = await c.callTool({ name: "create_folder", arguments: { account: "nobody", path: "x" } });
    expect(missing.isError).toBe(true);
  });
});

describe("대량 정리 tool (plan → apply → get_job → undo)", () => {
  it("MCP로 왕복하면 원래 상태와 같다", async () => {
    const { c } = await connect();
    const unreadBefore = await ids(c, { accounts: ["naver1"], unread: true });
    const plan = await call(c, "plan_bulk_action", { action: "mark_read", filter: { accounts: ["naver1"], fromDomain: ["aliexpress.com"] } });
    expect(plan).toMatchObject({ planId: expect.stringMatching(/^pln_/), fingerprint: expect.any(String), action: "mark_read", totals: { messages: 3 } });
    expect(plan.samples).toHaveLength(3);
    expect(await ids(c, { accounts: ["naver1"], unread: true })).toEqual(unreadBefore); // 미리 보기는 아무것도 안 바꿈

    const bad = await c.callTool({ name: "apply_plan", arguments: { planId: plan.planId, fingerprint: "nope" } });
    expect(bad.isError).toBe(true);

    const job = await call(c, "apply_plan", { planId: plan.planId, fingerprint: plan.fingerprint });
    expect(job).toMatchObject({ jobId: expect.stringMatching(/^job_/), status: "done", progress: { total: 3, done: 3 } });
    expect(await call(c, "get_job", { jobId: job.jobId })).toMatchObject({ status: "done" });
    expect((await ids(c, { accounts: ["naver1"], unread: true })).length).toBe(unreadBefore.length - 3);

    const again = await c.callTool({ name: "apply_plan", arguments: { planId: plan.planId, fingerprint: plan.fingerprint } });
    expect(again.isError).toBe(true);

    const undo = await call(c, "undo_job", { jobId: job.jobId });
    expect(undo).toMatchObject({ kind: "undo", status: "done", undoOf: job.jobId, progress: { done: 3 } });
    expect(await ids(c, { accounts: ["naver1"], unread: true })).toEqual(unreadBefore);
  });

  it("네이버 휴지통이 IMAP 표시 제한(5,000)에 가까우면 대량 계획은 거부, 없는 job은 NOT_FOUND", async () => {
    const { c } = await connect({ naverTrash: 4900 });
    const r = await c.callTool({ name: "plan_bulk_action", arguments: { action: "trash", filter: { accounts: ["naver1"], fromDomain: ["aliexpress.com"] } } });
    expect(r.isError).toBe(true);
    expect(json(r).error.message).toContain("5000통까지만");
    const j = await c.callTool({ name: "get_job", arguments: { jobId: "job_x" } });
    expect(j.isError).toBe(true);
  });
});
