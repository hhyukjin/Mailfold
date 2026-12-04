import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { createMcpServer } from "../../src/adapters/mcp/server.js";
import { MailService } from "../../src/core/mail-service.js";
import { account, makeMessages, MemoryProvider } from "../support/memory-provider.js";

let client: Client | undefined;
afterEach(async () => {
  await client?.close();
  client = undefined;
});

async function connect() {
  const naver = new MemoryProvider(account("naver1", "imap", "개인 네이버"), {
    INBOX: { role: "inbox", messages: makeMessages(25, (i) => ({ body: `본문 ${i}`.repeat(10) })) },
    프로모션: { messages: makeMessages(5, (i) => ({ uid: 100 + i, from: "deal@coupang.com" })) },
  });
  const service = new MailService([naver]);
  const server = createMcpServer(service);
  const [a, b] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

const json = (r: unknown) => JSON.parse(((r as { content: Array<{ text: string }> }).content[0]!).text);

describe("MCP 계약", () => {
  it("tool 11개: 읽기 tool은 읽기 전용, 쓰기 tool은 아님 (update_messages·apply_plan은 destructive)", async () => {
    const c = await connect();
    const { tools } = await c.listTools();
    const read = ["get_job", "get_message", "list_accounts", "list_folders", "mailbox_stats", "plan_bulk_action", "search_messages"];
    expect(tools.map((t) => t.name).sort()).toEqual([...read, "apply_plan", "create_folder", "undo_job", "update_messages"].sort());
    for (const t of tools) {
      expect(t.description?.length).toBeGreaterThan(10);
      if (read.includes(t.name)) {
        expect(t.annotations?.readOnlyHint).toBe(true);
        expect(t.annotations?.destructiveHint).toBe(false);
      } else {
        expect(t.annotations?.readOnlyHint).toBe(false);
      }
    }
    expect(tools.find((t) => t.name === "update_messages")!.annotations?.destructiveHint).toBe(true);
    expect(tools.find((t) => t.name === "create_folder")!.annotations?.destructiveHint).toBe(false);
    expect(tools.find((t) => t.name === "apply_plan")!.annotations?.destructiveHint).toBe(true);
    expect(tools.find((t) => t.name === "undo_job")!.annotations?.destructiveHint).toBe(false);
  });

  it("search_messages 입력 schema에 filter 필드 설명이 들어 있다", async () => {
    const c = await connect();
    const { tools } = await c.listTools();
    const search = tools.find((t) => t.name === "search_messages")!;
    const filterSchema = (search.inputSchema.properties as Record<string, { properties?: Record<string, unknown> }>).filter!;
    expect(Object.keys(filterSchema.properties ?? {})).toEqual(
      expect.arrayContaining(["accounts", "scope", "from", "fromDomain", "before", "after", "unread", "gmailQuery"]),
    );
  });

  it("list_accounts", async () => {
    const c = await connect();
    const r = json(await c.callTool({ name: "list_accounts", arguments: {} }));
    expect(r.accounts).toEqual([expect.objectContaining({ id: "naver1", alias: "개인 네이버" })]);
    expect(JSON.stringify(r)).not.toMatch(/password/i);
  });

  it("search → nextCursor → get_message 흐름", async () => {
    const c = await connect();
    const p1 = json(await c.callTool({ name: "search_messages", arguments: { limit: 10 } }));
    expect(p1.total).toBe(30);
    expect(p1.items).toHaveLength(10);
    expect(p1.nextCursor).toBeTruthy();
    const p2 = json(await c.callTool({ name: "search_messages", arguments: { limit: 10, cursor: p1.nextCursor } }));
    expect(p2.items[0].id).not.toBe(p1.items[0].id);
    const m = json(await c.callTool({ name: "get_message", arguments: { id: p1.items[0].id, maxChars: 200 } }));
    expect(m.text.length).toBeLessThanOrEqual(200);
  });

  it("mailbox_stats", async () => {
    const c = await connect();
    const r = json(await c.callTool({ name: "mailbox_stats", arguments: { groupBy: "domain" } }));
    expect(r.groups[0]).toMatchObject({ key: "example.com", messages: 25 });
    expect(r.matched).toBe(30);
  });

  it("잘못된 입력은 isError + 이유", async () => {
    const c = await connect();
    const r = await c.callTool({ name: "search_messages", arguments: { filter: { form: ["x"] } } });
    expect(r.isError).toBe(true);
    const r2 = await c.callTool({ name: "get_message", arguments: { id: "nope" } });
    expect(r2.isError).toBe(true);
    expect(json(r2).error).toMatchObject({ code: "VALIDATION", message: expect.stringContaining("메일 참조") });
  });

  it("결과는 2만 자를 넘지 않는다", async () => {
    const c = await connect();
    const r = await c.callTool({ name: "search_messages", arguments: { limit: 100 } });
    expect(((r.content as Array<{ text: string }>)[0]!).text.length).toBeLessThanOrEqual(20_000);
  });
});
