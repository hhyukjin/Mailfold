/**
 * 로컬 Streamable HTTP MCP server 실행.
 *
 * 실행: npm run mcp:http            (기본 http://127.0.0.1:8787/mcp)
 *       MAILFOLD_PORT=9000 npm run mcp:http
 */
import { createApp } from "../../app.js";
import { createHttpServer } from "./server.js";

async function main() {
  const port = Number(process.env.MAILFOLD_PORT ?? 8787);
  const app = await createApp();
  const server = createHttpServer(app.service);
  server.listen(port, "127.0.0.1", () => {
    console.log(`[mailfold] MCP server: http://127.0.0.1:${port}/mcp (이 PC에서만 접속 가능, 계정 ${app.service.listAccounts().length}개)`);
  });
  const shutdown = async () => {
    server.close();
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
