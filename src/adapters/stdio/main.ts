/**
 * 로컬 stdio MCP server (Claude Code / Claude Desktop용).
 * stdout은 MCP 통신에 쓰이므로 로그는 stderr로만 씁니다.
 *
 * 실행: npm run mcp:stdio
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMcpServer } from "../mcp/server.js";
import { createApp, watchAccountStore } from "../../app.js";

async function main() {
  const app = await createApp();
  const server = createMcpServer(app.service, app.bulk);
  await server.connect(new StdioServerTransport());
  console.error(`[mailfold] stdio MCP 준비됨 (계정 ${app.service.listAccounts().length}개)`);
  // header cache를 background로 채웁니다. tool 요청은 그동안에도 받습니다 (같은 계정 요청은 순서대로 처리).
  void app.service
    .warmCache()
    .then((r) => {
      const done = r.accounts.map((a) => `${a.account} +${a.added}`).join(", ");
      const failed = r.partial.map((p) => `${p.account}: ${p.error}`).join("; ");
      console.error(`[mailfold] cache 준비됨 (${done})${failed ? ` 실패: ${failed}` : ""}`);
    })
    .catch((e) => console.error(`[mailfold] cache 준비 실패: ${e instanceof Error ? e.message : e}`));

  // 웹 UI(다른 프로세스)가 계정 저장소를 바꾸면 몇 초 안에 따라갑니다 (재시작 없이).
  watchAccountStore(app);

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
