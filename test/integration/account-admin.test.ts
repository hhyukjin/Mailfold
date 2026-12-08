/**
 * 웹 UI 계정 관리 API + 재시작 없이 반영 (accounts/manager.ts, app.reload, docs/design-accounts.md §4·§7).
 * 가짜 IMAP/SMTP 서버, 임시 폴더의 저장소·키 파일·cache·기록만 씁니다. 실제 계정·키체인·data/는 쓰지 않습니다.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AccountManager } from "../../src/accounts/manager.js";
import { createMcpServer } from "../../src/adapters/mcp/server.js";
import { createHttpServer } from "../../src/adapters/http/server.js";
import { createApp, watchAccountStore, type App } from "../../src/app.js";
import { FileConfigSource } from "../../src/config/source.js";
import { AccountStore, EnvKeySource, FileKeySource } from "../../src/infra/account-store.js";
import { createImapClient } from "../../src/providers/imap-client.js";
import { naverLikeStorage, startFakeImap, startFakeSmtp, TEST_PASS, TEST_USER, type FakeImap, type FakeSmtp } from "../support/fake-servers.js";

const NEW_PASS = "NEW-pass-5555";
let smtp: FakeSmtp;
let imap: FakeImap;
beforeAll(async () => {
  smtp = await startFakeSmtp();
  imap = await startFakeImap(naverLikeStorage(), ["ID", "UIDPLUS", "MOVE"]);
});
afterAll(async () => {
  await smtp.close();
  await imap.close();
});

let root: string;
let app: App;
let server: Server;
let base: string;
let store: AccountStore;
let logs: string[];

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "mailfold-admin-"));
  mkdirSync(join(root, "config"));
  mkdirSync(join(root, "data"));
  // .env 계정도 가짜 서버를 가리키게 합니다 (실제 메일 서버에는 접속하지 않음)
  writeFileSync(
    join(root, "config", "providers.json"),
    JSON.stringify({ naver: { label: "네이버", strategy: "imap", imap: { host: "127.0.0.1", port: imap.port, secure: true }, smtp: { host: "127.0.0.1", port: smtp.port, secure: true }, login: "localpart" } }),
  );
  // .env 계정 (파일 설정). 이 테스트에서는 접속하지 않습니다.
  writeFileSync(join(root, ".env"), "NAVER1_EMAIL=me@naver.com\nNAVER1_PASSWORD=env-secret-1\n");
  store = new AccountStore(join(root, "data", "accounts.json"), { env: new EnvKeySource({}), file: new FileKeySource(join(root, "data", "master.key")) });
  app = await createApp({
    source: new FileConfigSource({ rootDir: root, store }),
    accountStore: store,
    cachePath: join(root, "data", "cache.sqlite"),
    auditPath: join(root, "data", "audit.jsonl"),
    // 가짜 서버의 자체 서명 인증서: 테스트에서만 받아 줍니다
    pool: { createClient: (a) => createImapClient({ ...a, insecureTls: true }), connectAttempts: 1 },
    accounts: { trustSelfSignedForTests: true },
  });
  server = createHttpServer(app.service, { bulk: app.bulk, accounts: app.accounts, uiSettingsPath: join(root, "data", "ui-settings.json") });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  logs = [];
  for (const m of ["log", "error", "warn", "info"] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logs.push(a.map(String).join(" ")));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await new Promise<void>((r) => server.close(() => r()));
  await app.close();
  rmSync(root, { recursive: true, force: true });
});

const texts: string[] = [];
async function call(path: string, body?: unknown) {
  const r = await fetch(base + path, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json", origin: base, "x-mailfold": "1" }, body: JSON.stringify(body) });
  const text = await r.text();
  texts.push(text);
  return { status: r.status, body: JSON.parse(text) };
}
const newAccount = (over: Record<string, unknown> = {}) => ({
  id: "mail1",
  preset: "custom",
  email: "me@test.example",
  login: TEST_USER,
  password: TEST_PASS,
  imap: { host: "127.0.0.1", port: imap.port, security: "tls" },
  smtp: { host: "127.0.0.1", port: smtp.port, security: "tls" },
  folders: { trash: "휴지통" },
  allowPrivateHost: true,
  ...over,
});
const ids = () => app.service.listAccounts().map((a) => a.id);

describe("계정 관리 API", () => {
  it("추가: 연결 테스트를 통과하면 저장, 재시작 없이 곧바로 검색되고, 목록에는 비밀번호 대신 '설정됨'만", async () => {
    expect((await call("/api/accounts/suggest-id?preset=daum")).body).toEqual({ id: "daum1" });
    const r = await call("/api/accounts/add", newAccount({ alias: "테스트 메일" }));
    expect(r.status).toBe(200);
    expect(r.body.account).toMatchObject({ id: "mail1", origin: "store", passwordSet: true, active: true, profile: "generic" });
    expect(r.body.account.password).toBeUndefined();
    expect(ids()).toEqual(["naver1", "mail1"]);
    const page = await app.service.search({ accounts: ["mail1"] }, { limit: 10 });
    expect(page.items.length).toBe(2);

    const list = (await call("/api/accounts/manage")).body;
    expect(list.accounts.map((a: { id: string; origin: string }) => [a.id, a.origin])).toEqual([["naver1", "env"], ["mail1", "store"]]);
    expect(list.store).toMatchObject({ available: true, keySource: "file" });
    expect((await call("/api/accounts/suggest-id?preset=custom")).body).toEqual({ id: "mail2" });
  });

  it("연결 테스트 실패·ID 중복·.env ID는 저장하지 않음", async () => {
    const bad = await call("/api/accounts/add", newAccount({ password: "WRONG-pw-321" }));
    expect(bad.status).toBe(400);
    expect(bad.body.error.message).toContain("연결 테스트를 통과하지 못해");
    expect(existsSync(store.path)).toBe(false);

    const env = await call("/api/accounts/add", newAccount({ id: "naver1" }));
    expect(env.status).toBe(400);
    expect(env.body.error.message).toContain("이미 있는 계정 ID");
    expect(env.body.error.hint).toContain("mail1");
  });

  it(".env 계정은 화면에서 바꾸거나 지울 수 없음", async () => {
    expect((await call("/api/accounts/update", { id: "naver1", alias: "x" })).body.error.message).toContain(".env 파일 설정 계정");
    expect((await call("/api/accounts/remove", { id: "naver1", confirm: "naver1" })).status).toBe(400);
  });

  it("수정: 별칭만 바꾸면 연결 테스트 없이, 비밀번호를 바꾸면 다시 시험 (틀리면 그대로 둠)", async () => {
    await call("/api/accounts/add", newAccount());
    const alias = await call("/api/accounts/update", { id: "mail1", alias: "새 별칭" });
    expect(alias.status).toBe(200);
    expect(alias.body.check).toBeUndefined();
    expect(app.service.listAccounts().find((a) => a.id === "mail1")!.alias).toBe("새 별칭");

    const wrong = await call("/api/accounts/update", { id: "mail1", password: NEW_PASS });
    expect(wrong.status).toBe(400); // 가짜 서버 비밀번호는 TEST_PASS뿐
    expect((await store.configOf("mail1")).password).toBe(TEST_PASS);
    expect((await app.service.search({ accounts: ["mail1"] }, { limit: 1 })).items.length).toBe(1);
  });

  it("끄기·켜기: 끄면 실행 목록에서 빠지고 저장소에는 남음", async () => {
    await call("/api/accounts/add", newAccount());
    expect((await call("/api/accounts/update", { id: "mail1", disabled: true })).body.account.active).toBe(false);
    expect(ids()).toEqual(["naver1"]);
    expect(store.get("mail1")?.disabled).toBe(true);
    expect((await call("/api/accounts/update", { id: "mail1", disabled: false })).body.account.active).toBe(true);
    expect(ids()).toEqual(["naver1", "mail1"]);
  });

  it("삭제: ID를 똑같이 적어야 하고, 연결·cache·닉네임 설정을 지우며 ID는 다른 이메일로는 다시 못 씀. audit은 그대로", async () => {
    await call("/api/accounts/add", newAccount());
    await app.service.warmCache(["mail1"]);
    const { DatabaseSync } = await import("node:sqlite");
    const count = () => {
      const db = new DatabaseSync(join(root, "data", "cache.sqlite"), { readOnly: true });
      const n = (db.prepare("SELECT COUNT(*) AS n FROM messages WHERE account = 'mail1'").get() as { n: number }).n;
      db.close();
      return n;
    };
    expect(count()).toBeGreaterThan(0);
    await call("/api/ui-settings", { accounts: { mail1: { nickname: "지울 계정" } } });
    writeFileSync(join(root, "data", "audit.jsonl"), '{"keep":true}\n');

    expect((await call("/api/accounts/remove", { id: "mail1", confirm: "mail" })).status).toBe(400);
    const r = await call("/api/accounts/remove", { id: "mail1", confirm: "mail1" });
    expect(r.body).toEqual({ removed: "mail1" });
    expect(ids()).toEqual(["naver1"]);
    expect(store.removedIds()).toEqual(["mail1"]);
    expect(JSON.parse(readFileSync(join(root, "data", "ui-settings.json"), "utf8")).accounts.mail1).toBeUndefined();
    expect(readFileSync(join(root, "data", "audit.jsonl"), "utf8")).toBe('{"keep":true}\n');
    expect(count()).toBe(0);
    const other = await call("/api/accounts/add", newAccount({ email: "someone-else@test.example" }));
    expect(other.status).toBe(400);
    expect(other.body.error.message).toContain("다른 이메일 계정이 쓰던 ID");

    const events = readFileSync(join(root, "data", "account-events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(events.map((e) => e.action)).toEqual(["add", "remove"]);
  });

  it("지운 계정을 같은 이메일로 다시 추가하면 같은 ID를 제안하고 쓸 수 있음 (cache는 새로 채움)", async () => {
    await call("/api/accounts/add", newAccount());
    await call("/api/accounts/remove", { id: "mail1", confirm: "mail1" });
    expect((await call("/api/accounts/suggest-id?preset=custom")).body).toEqual({ id: "mail2" });
    expect((await call("/api/accounts/suggest-id?preset=custom&email=ME%40test.example")).body).toEqual({ id: "mail1" });
    const r = await call("/api/accounts/add", newAccount({ email: "ME@test.example" }));
    expect(r.status).toBe(200);
    expect(ids()).toEqual(["naver1", "mail1"]);
    expect(store.removedIds()).toEqual([]);
    const page = await app.service.search({ accounts: ["mail1"] }, { limit: 10 });
    expect(page.items.length).toBe(2);
  });

  it("진행 중인 대량 작업이 있으면 지우거나 바꾸지 않음", async () => {
    const m = new AccountManager(store, {
      runtime: { configs: () => [], reload: async () => undefined, jobsRunning: () => true, event: () => undefined },
      trustSelfSignedForTests: true,
    });
    await app.accounts.add(newAccount());
    await expect(m.remove("mail1")).rejects.toThrow("진행 중인 대량 작업");
    await expect(m.update("mail1", { alias: "x" })).rejects.toThrow("진행 중인 대량 작업");
  });

  it("비밀번호는 API 응답·오류·로그·기록·저장소 파일·MCP 출력 어디에도 없음", async () => {
    await call("/api/accounts/test", newAccount());
    await call("/api/accounts/add", newAccount({ password: "WRONG-pw-321" }));
    await call("/api/accounts/add", newAccount());
    await call("/api/accounts/update", { id: "mail1", password: NEW_PASS });
    await call("/api/accounts/update", { id: "mail1", alias: "별칭" });
    await call("/api/accounts/manage");
    await new Promise((r) => setTimeout(r, 300)); // 배경 cache 채우기 로그까지

    const mcp = createMcpServer(app.service, app.bulk);
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "0" });
    await Promise.all([mcp.connect(a), client.connect(b)]);
    const out = JSON.stringify(await client.callTool({ name: "list_accounts", arguments: {} }));
    await client.close();

    const files = ["accounts.json", "account-events.jsonl"].map((f) => readFileSync(join(root, "data", f), "utf8"));
    const everything = [...texts, ...logs, ...files, out].join("\n");
    for (const secret of [TEST_PASS, NEW_PASS, "WRONG-pw-321", "env-secret-1"]) expect(everything).not.toContain(secret);
    expect(out).toContain("mail1");
  });
});

describe("다른 프로세스의 저장소 변경 (stdio MCP)", () => {
  it("configVersion이 바뀌면 reload로 계정이 들어오고 빠짐", async () => {
    const v0 = app.configVersion();
    // 다른 프로세스(웹 UI)가 저장소에 계정을 넣은 상황: 같은 파일을 다른 AccountStore로 씀
    const other = new AccountStore(store.path, { env: new EnvKeySource({}), file: new FileKeySource(join(root, "data", "master.key")) });
    await other.add({ id: "mail1", preset: "custom", profile: "generic", label: "직접 입력", email: "me@test.example", login: TEST_USER, password: TEST_PASS, imap: { host: "127.0.0.1", port: imap.port, security: "tls" }, smtp: { host: "127.0.0.1", port: smtp.port, security: "tls" } });
    expect(app.configVersion()).not.toBe(v0);
    expect(await app.reload()).toEqual({ added: ["mail1"], removed: [], changed: [] });
    expect(ids()).toEqual(["naver1", "mail1"]);
    other.remove("mail1");
    expect(await app.reload()).toEqual({ added: [], removed: ["mail1"], changed: [] });
    expect(ids()).toEqual(["naver1"]);
  });

  it("watchAccountStore: 다른 프로세스가 저장소를 바꾸면 몇 초 안에 스스로 다시 읽음", async () => {
    const stop = watchAccountStore(app, 50);
    try {
      const other = new AccountStore(store.path, { env: new EnvKeySource({}), file: new FileKeySource(join(root, "data", "master.key")) });
      await other.add({ id: "mail1", preset: "custom", profile: "generic", label: "직접 입력", email: "me@test.example", login: TEST_USER, password: TEST_PASS, imap: { host: "127.0.0.1", port: imap.port, security: "tls" }, smtp: { host: "127.0.0.1", port: smtp.port, security: "tls" } });
      await vi.waitFor(() => expect(ids()).toEqual(["naver1", "mail1"]), { timeout: 2000 });
      expect(logs.join("\n")).toContain("계정 다시 읽음: 추가 mail1");
    } finally {
      stop();
    }
  });

  it("따라 읽을 때는 cache를 미리 채우지 않음 (바꾼 프로세스만 채움, cache 파일을 함께 쓰므로). 검색하면 필요한 만큼 받음", async () => {
    const warm = vi.spyOn(app.service, "warmCache");
    const stop = watchAccountStore(app, 50);
    try {
      const other = new AccountStore(store.path, { env: new EnvKeySource({}), file: new FileKeySource(join(root, "data", "master.key")) });
      await other.add({ id: "mail1", preset: "custom", profile: "generic", label: "직접 입력", email: "me@test.example", login: TEST_USER, password: TEST_PASS, imap: { host: "127.0.0.1", port: imap.port, security: "tls" }, smtp: { host: "127.0.0.1", port: smtp.port, security: "tls" } });
      await vi.waitFor(() => expect(ids()).toEqual(["naver1", "mail1"]), { timeout: 2000 });
      expect(warm).not.toHaveBeenCalled();
      const page = await app.service.search({ accounts: ["mail1"] }, { limit: 10 });
      expect(page.items.length).toBe(2);
    } finally {
      stop();
    }
    // 이 프로세스에서 직접 추가하면(웹 UI) 그 계정을 채움
    warm.mockClear();
    await call("/api/accounts/add", newAccount({ id: "mail2", email: "two@test.example" }));
    expect(warm).toHaveBeenCalledWith(["mail2"]);
  });

  it("저장소로 옮기기: 같은 ID로 옮겨 .env 줄이 남아도 저장소 쪽을 쓰고, 지울 키 이름만 알려 줌 (.env는 그대로)", async () => {
    const envBefore = readFileSync(join(root, ".env"), "utf8");
    const r = await call("/api/accounts/migrate", { id: "naver1" });
    expect(r.status).toBe(200);
    expect(r.body.removeFromEnv).toEqual(["NAVER1_EMAIL", "NAVER1_PASSWORD", "NAVER1_LOGIN"]);
    expect(r.body.account).toMatchObject({ id: "naver1", origin: "store", fromEnv: true, preset: "naver", profile: "naver" });
    expect(readFileSync(join(root, ".env"), "utf8")).toBe(envBefore);
    expect(ids()).toEqual(["naver1"]);
    expect((await store.configOf("naver1")).password).toBe("env-secret-1");
    const list = (await call("/api/accounts/manage")).body.accounts;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: "naver1", origin: "store", envLinesLeft: ["NAVER1_EMAIL", "NAVER1_PASSWORD", "NAVER1_LOGIN"] });
    expect((await call("/api/accounts/migrate", { id: "naver1" })).status).toBe(400);

    // .env 줄을 지우면 안내가 사라지고, 화면에서 고칠 수 있음
    writeFileSync(join(root, ".env"), "");
    await app.reload();
    expect((await call("/api/accounts/manage")).body.accounts[0].envLinesLeft).toBeUndefined();
    expect((await call("/api/accounts/update", { id: "naver1", alias: "옮긴 네이버" })).status).toBe(200);
    expect(JSON.stringify([...texts, ...logs, readFileSync(store.path, "utf8")])).not.toContain("env-secret-1");
  });

  it("회귀: accounts.json에 설정이 있는 계정을 옮긴 뒤 끄면 오류 없이 꺼지고, 그 상태로 다시 시작해도 됨", async () => {
    // 전에는 끈 계정이 목록에서 빠지면서 accounts.json의 naver1 설정이 "없는 계정 ID" 오류가 되어
    // 반영이 실패하고(화면 오류), 저장소에는 꺼짐이 남아 다음 시작도 막혔습니다.
    writeFileSync(join(root, "config", "accounts.json"), JSON.stringify({ naver1: { alias: "개인 네이버", trashFolder: "휴지통" } }));
    await app.reload();
    expect((await call("/api/accounts/migrate", { id: "naver1" })).status).toBe(200);
    const off = await call("/api/accounts/update", { id: "naver1", disabled: true });
    expect(off.status).toBe(200);
    expect(off.body.account).toMatchObject({ id: "naver1", disabled: true, active: false });
    expect(ids()).toEqual([]);
    const again = await createApp({ source: new FileConfigSource({ rootDir: root, store }), accountStore: store, cachePath: false, auditPath: false });
    expect(again.service.listAccounts()).toEqual([]);
    await again.close();
    expect((await call("/api/accounts/update", { id: "naver1", disabled: false })).body.account.active).toBe(true);
    expect(app.service.listAccounts()[0]).toMatchObject({ id: "naver1", alias: "개인 네이버" });
    // 지워도 시작이 막히지 않음 (.env 줄이 남아 있으므로 .env 계정으로 돌아감)
    expect((await call("/api/accounts/remove", { id: "naver1", confirm: "naver1" })).status).toBe(200);
    expect(app.service.listAccounts().map((a) => [a.id, a.alias])).toEqual([["naver1", "개인 네이버"]]);
  });

  it("바꾼 뒤 반영이 실패하면 저장소를 되돌리고 오류를 알림", async () => {
    await app.accounts.add(newAccount());
    const before = readFileSync(store.path, "utf8");
    const m = new AccountManager(store, {
      runtime: { configs: () => [], reload: async () => { throw new Error("다시 읽기 실패(시험)"); }, jobsRunning: () => false, event: () => undefined },
    });
    await expect(m.update("mail1", { alias: "바뀌면 안 됨" })).rejects.toThrow("반영하지 못해 되돌렸습니다: 다시 읽기 실패(시험)");
    expect(readFileSync(store.path, "utf8")).toBe(before);
    await expect(m.remove("mail1")).rejects.toThrow("되돌렸습니다");
    expect(store.get("mail1")).toBeDefined();
  });
});
