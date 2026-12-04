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
  // header cache를 background로 채웁니다. tool 요청은 그동안에도 받습니다 (같은 계정 요청은 순서대로 처리).
  void app.service
    .warmCache()
    .then((r) => {
      const done = r.accounts.map((a) => `${a.account} +${a.added}`).join(", ");
      const failed = r.partial.map((p) => `${p.account}: ${p.error}`).join("; ");
      console.error(`[mailfold] cache 준비됨 (${done})${failed ? ` 실패: ${failed}` : ""}`);
    })
    .catch((e) => console.error(`[mailfold] cache 준비 실패: ${e instanceof Error ? e.message : e}`));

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
