/**
 * 로컬 stdio MCP server (Claude Code / Claude Desktop용).
 * stdout은 MCP 통신에 쓰이므로 로그는 stderr로만 씁니다.
 *
 * 실행: npm run mcp:stdio
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMcpServer } from "../mcp/server.js";
import { createApp } from "../../app.js";

async function main() {
  const app = await createApp();
  const server = createMcpServer(app.service);
  await server.connect(new StdioServerTransport());
  console.error(`[mailfold] stdio MCP 준비됨 (계정 ${app.service.listAccounts().length}개)`);
  const shutdown = async () => {
    await server.close().catch(() => undefined);
    await app.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
