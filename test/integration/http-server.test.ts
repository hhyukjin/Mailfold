import type { AddressInfo } from "node:net";
import { request, type Server } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import { createHttpServer } from "../../src/adapters/http/server.js";
import { MailService } from "../../src/core/mail-service.js";
import { account, makeMessages, MemoryProvider } from "../support/memory-provider.js";

let server: Server | undefined;
afterEach(async () => {
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  server = undefined;
});

async function start() {
  const service = new MailService([new MemoryProvider(account("naver1"), { INBOX: { role: "inbox", messages: makeMessages(3) } })]);
  server = createHttpServer(service);
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
  return (server.address() as AddressInfo).port;
}

describe("로컬 HTTP MCP server", () => {
  it("MCP client가 Streamable HTTP로 tool을 부를 수 있다", async () => {
    const port = await start();
    const client = new Client({ name: "t", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(11);
    const r = await client.callTool({ name: "search_messages", arguments: {} });
    expect(JSON.parse((r.content as Array<{ text: string }>)[0]!.text).total).toBe(3);
    await client.close();
  });

  it("health", async () => {
    const port = await start();
    const r = await fetch(`http://127.0.0.1:${port}/health`);
    expect(await r.json()).toEqual({ ok: true, accounts: 1 });
  });

  it("다른 Host·Origin은 거부 (DNS rebinding 방지)", async () => {
    const port = await start();
    // fetch는 Host 헤더를 바꿀 수 없어 node:http로 보냅니다.
    const status = await new Promise<number>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path: "/health", headers: { host: `evil.example:${port}` } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", reject);
      req.end();
    });
    expect(status).toBe(403);
    const badOrigin = await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", headers: { origin: "https://evil.example" }, body: "{}" });
    expect(badOrigin.status).toBe(403);
  });

  it("GET은 405, 잘못된 JSON은 400, 없는 경로는 404", async () => {
    const port = await start();
    expect((await fetch(`http://127.0.0.1:${port}/mcp`)).status).toBe(405);
    expect((await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", body: "{" })).status).toBe(400);
    expect((await fetch(`http://127.0.0.1:${port}/x`)).status).toBe(404);
  });
});
