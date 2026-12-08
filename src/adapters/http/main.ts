/**
 * Streamable HTTP MCP server 실행.
 *
 * 로컬 모드: npm run mcp:http                     (http://127.0.0.1:8787/mcp, 인증 없음, 이 PC에서만)
 * 원격 모드: MAILFOLD_PUBLIC_URL=https://xxx.trycloudflare.com npm run mcp:http
 *           (OAuth 로그인 필수. 먼저 npm run auth:setup으로 소유자 비밀번호·OTP를 만들어 둡니다.)
 *           server는 그대로 127.0.0.1에만 열고, cloudflared가 그 주소로 전달합니다.
 */
import { resolve } from "node:path";
import { createApp, defaultRoot, watchAccountStore } from "../../app.js";
import { loadOwner } from "./auth/owner.js";
import { authDbPath, ownerPath } from "./auth/paths.js";
import { MailfoldOAuthProvider } from "./auth/provider.js";
import { AuthStore } from "./auth/store.js";
import { createHttpServer, type RemoteAuthOptions } from "./server.js";

function parsePublicUrl(raw: string): URL {
  const u = new URL(raw);
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
  if (u.protocol !== "https:" && !local) throw new Error("MAILFOLD_PUBLIC_URL은 https:// 주소여야 합니다.");
  if (u.pathname !== "/" || u.search || u.hash) throw new Error("MAILFOLD_PUBLIC_URL은 경로 없이 https://host 형태로 적어 주세요.");
  return u;
}

async function main() {
  const port = Number(process.env.MAILFOLD_PORT ?? 8787);
  const publicRaw = process.env.MAILFOLD_PUBLIC_URL;

  let auth: (RemoteAuthOptions & { store: AuthStore }) | undefined;
  if (publicRaw) {
    const publicUrl = parsePublicUrl(publicRaw);
    const owner = loadOwner(ownerPath());
    if (!owner) throw new Error(`소유자 로그인 정보가 없습니다 (${ownerPath()}). 먼저 터미널에서 npm run auth:setup 을 실행해 주세요.`);
    const store = new AuthStore(authDbPath());
    const provider = new MailfoldOAuthProvider({ store, owner, resourceUrl: new URL("/mcp", publicUrl) });
    auth = { provider, publicUrl, store };
  }

  const app = await createApp();
  const uiSettingsPath = process.env.MAILFOLD_UI_SETTINGS ?? resolve(defaultRoot(), "data", "ui-settings.json");
  const server = createHttpServer(app.service, { bulk: app.bulk, uiSettingsPath, accounts: app.accounts, ...(auth ? { auth } : {}) });
  server.listen(port, "127.0.0.1", () => {
    const n = app.service.listAccounts().length;
    if (auth) {
      console.log(`[mailfold] 원격 모드: ${new URL("/mcp", auth.publicUrl).href} (OAuth 필수, 계정 ${n}개)`);
      console.log(`[mailfold] 내부 주소 http://127.0.0.1:${port} 로 tunnel을 연결하세요.`);
    } else {
      console.log(`[mailfold] MCP server: http://127.0.0.1:${port}/mcp (이 PC에서만 접속 가능, 계정 ${n}개)`);
    }
  });
  // header cache를 background로 채웁니다. 요청은 그동안에도 받습니다 (warm은 조각마다 연결을 놓아 화면 요청이 끼어듦).
  // 그 뒤 5분마다 다시 맞춥니다 (새 메일 header만 받고 지워진 메일 정리, 읽음·별표는 화면이 볼 때 새로 받음).
  // 웹 UI의 "지금 동기화"와 같은 syncAll을 써서, 이미 돌고 있으면 겹쳐 시작하지 않습니다.
  const warm = (first: boolean) => {
    const { started, done } = app.service.syncAll();
    if (!started) return;
    void done
      .then((r) => {
        const done = r.accounts.map((a) => `${a.account} +${a.added}`).join(", ");
        const failed = r.partial.map((p) => `${p.account}: ${p.error}`).join("; ");
        if (first || failed || r.accounts.some((a) => a.added > 0)) console.error(`[mailfold] cache 준비됨 (${done})${failed ? ` 실패: ${failed}` : ""}`);
      })
      .catch((e) => console.error(`[mailfold] cache 준비 실패: ${e instanceof Error ? e.message : e}`));
  };
  warm(true);
  setInterval(() => warm(false), 5 * 60_000).unref();

  // 웹 UI(다른 프로세스)가 계정 저장소를 바꾸면 몇 초 안에 따라갑니다 (재시작 없이).
  watchAccountStore(app);

  const shutdown = async () => {
    server.close();
    await app.close();
    auth?.store.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
