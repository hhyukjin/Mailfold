/**
 * 화면에서 만든 계정의 암호화 저장소 (infra/account-store.ts, docs/design-accounts.md §2.1).
 * 실제 키체인·data/ 폴더는 쓰지 않습니다: 임시 폴더 + 가짜 키 출처(env/file/가짜 security 실행기)만.
 */
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FileConfigSource } from "../../src/config/source.js";
import type { NewAccount, SecurityRunner } from "../../src/infra/account-store.js";
import { AccountStore, EnvKeySource, FileKeySource, KeychainKeySource, decrypt, encrypt } from "../../src/infra/account-store.js";

const SECRET = "app-pass-SECRET-1234";
let dir: string;
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "mailfold-store-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const sources = (env: Record<string, string> = {}) => ({ env: new EnvKeySource(env), file: new FileKeySource(join(dir, "master.key")) });
const daum = (id = "daum1", over: Partial<NewAccount> = {}): NewAccount => ({
  id,
  preset: "daum",
  profile: "generic",
  label: "다음",
  email: `${id}@daum.net`,
  login: id,
  password: SECRET,
  imap: { host: "imap.daum.net", port: 993, security: "tls" },
  smtp: { host: "smtp.daum.net", port: 465, security: "tls" },
  ...over,
});

describe("AccountStore", () => {
  it("비밀번호는 암호문으로만 저장되고, 파일·키 파일은 권한 600, 다시 열면 풀린다", async () => {
    const store = new AccountStore(join(dir, "accounts.json"), sources());
    expect(store.keySourceKind()).toBe("file");
    await store.add(daum());
    const text = readFileSync(store.path, "utf8");
    expect(text).not.toContain(SECRET);
    expect(JSON.parse(text)).toMatchObject({ version: 1, keySource: "file", accounts: [{ id: "daum1", password: { iv: expect.any(String), ct: expect.any(String), tag: expect.any(String) } }] });
    expect(statSync(store.path).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "master.key")).mode & 0o777).toBe(0o600);
    const again = new AccountStore(store.path, sources());
    const [cfg] = await again.loadConfigs();
    expect(cfg).toMatchObject({ id: "daum1", password: SECRET, strategy: "imap", profile: "generic", provider: "daum", providerLabel: "다음", user: "daum1", origin: "store" });
    expect(cfg!.imap).toEqual({ host: "imap.daum.net", port: 993, secure: true });
  });

  it("다른 키나 다른 계정 칸(AAD)으로는 풀리지 않고, 키가 없으면 분명한 오류", async () => {
    const key = Buffer.alloc(32, 7);
    const e = encrypt(key, SECRET, "account:a1");
    expect(decrypt(key, e, "account:a1")).toBe(SECRET);
    expect(() => decrypt(key, e, "account:b1")).toThrow("풀지 못했습니다");
    expect(() => decrypt(Buffer.alloc(32, 8), e, "account:a1")).toThrow("풀지 못했습니다");

    const store = new AccountStore(join(dir, "accounts.json"), sources());
    await store.add(daum());
    rmSync(join(dir, "master.key"));
    await expect(new AccountStore(store.path, sources()).loadConfigs()).rejects.toThrow("마스터 키를 찾을 수 없습니다");
    writeFileSync(join(dir, "master.key"), Buffer.alloc(32, 1).toString("base64"));
    await expect(new AccountStore(store.path, sources()).loadConfigs()).rejects.toThrow("풀지 못했습니다");
  });

  it("손상된 파일은 조용히 비우지 않고 오류", async () => {
    writeFileSync(join(dir, "accounts.json"), "{ not json");
    expect(() => new AccountStore(join(dir, "accounts.json"), sources()).list()).toThrow("읽지 못했습니다");
  });

  it("ID 중복·지운 ID를 다른 이메일로 쓰기는 거부, 수정은 id·email을 바꾸지 않고 비밀번호는 다시 암호화, 꺼진 계정은 실행 목록에서 빠짐", async () => {
    const store = new AccountStore(join(dir, "accounts.json"), sources());
    await store.add(daum());
    await store.add(daum("daum2"));
    await expect(store.add(daum())).rejects.toThrow("이미 있는 계정 ID");
    store.remove("daum2");
    await expect(store.add(daum("daum2", { email: "other@daum.net" }))).rejects.toThrow("예전에 지운 계정의 ID");
    expect(store.removedIds()).toEqual(["daum2"]);
    // 같은 이메일(대소문자 무시)이면 같은 메일함이라 그 ID를 다시 씀: 기록이 지워짐
    expect(store.removedIdFor("DAUM2@daum.net")).toBe("daum2");
    await store.add(daum("daum2", { email: "Daum2@Daum.net" }));
    expect(store.removedIds()).toEqual([]);
    expect(store.removedIdFor("daum2@daum.net")).toBeUndefined();
    store.remove("daum2");

    const before = store.get("daum1")!.password;
    await store.update("daum1", { password: "new-pass-9", alias: "다음 개인", disabled: true });
    expect(store.get("daum1")!.password.ct).not.toBe(before.ct);
    expect(store.get("daum1")).toMatchObject({ id: "daum1", email: "daum1@daum.net", alias: "다음 개인", disabled: true });
    expect(await store.loadConfigs()).toEqual([]);
    await store.update("daum1", { disabled: false });
    expect((await store.loadConfigs())[0]!.password).toBe("new-pass-9");
    expect(readFileSync(store.path, "utf8")).not.toContain("new-pass-9");
  });

  it("키 출처: 환경 변수가 있으면 env, 저장소에 적힌 출처를 따르고 조용히 바꾸지 않음", async () => {
    const k = Buffer.alloc(32, 3).toString("base64");
    const store = new AccountStore(join(dir, "accounts.json"), sources({ MAILFOLD_MASTER_KEY: k }));
    expect(store.keySourceKind()).toBe("env");
    await store.add(daum());
    // 환경 변수 없이 열면 file로 바꾸지 않고 오류
    await expect(new AccountStore(store.path, sources()).loadConfigs()).rejects.toThrow("마스터 키를 찾을 수 없습니다");
    expect((await new AccountStore(store.path, sources({ MAILFOLD_MASTER_KEY: k })).loadConfigs())[0]!.password).toBe(SECRET);
    await expect(new EnvKeySource({ MAILFOLD_MASTER_KEY: "c2hvcnQ=" }).get()).rejects.toThrow("32바이트");
  });

  it("키체인 출처: 키 값은 명령줄 인자가 아니라 stdin(security -i)으로만 넘긴다 (가짜 실행기)", async () => {
    const vault = new Map<string, string>();
    const calls: { args: string[]; stdin?: string }[] = [];
    const run: SecurityRunner = async (args, stdin) => {
      calls.push({ args, ...(stdin ? { stdin } : {}) });
      if (args[0] === "find-generic-password") {
        const v = vault.get("Mailfold/master-key");
        return v ? { code: 0, stdout: v + "\n", stderr: "" } : { code: 44, stdout: "", stderr: "The specified item could not be found in the keychain." };
      }
      if (args[0] === "-i") {
        const m = /-w (\S+)/.exec(stdin ?? "");
        vault.set("Mailfold/master-key", m![1]!);
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "unexpected" };
    };
    const store = new AccountStore(join(dir, "accounts.json"), { ...sources(), keychain: new KeychainKeySource(run) });
    expect(store.keySourceKind()).toBe("keychain");
    await store.add(daum());
    const key = vault.get("Mailfold/master-key")!;
    expect(Buffer.from(key, "base64")).toHaveLength(32);
    for (const c of calls) expect(c.args.join(" ")).not.toContain(key);
    expect(calls.some((c) => c.args[0] === "-i" && c.stdin?.includes(key))).toBe(true);
    expect((await new AccountStore(store.path, { ...sources(), keychain: new KeychainKeySource(run) }).loadConfigs())[0]!.password).toBe(SECRET);
    // 키체인이 잠겨 있는 등 실패는 오류로 (다른 출처로 바꾸지 않음)
    const locked: SecurityRunner = async () => ({ code: 51, stdout: "", stderr: "User interaction is not allowed." });
    await expect(new AccountStore(store.path, { ...sources(), keychain: new KeychainKeySource(locked) }).loadConfigs()).rejects.toThrow("키체인에서 마스터 키를 읽지 못했습니다");
  });
});

describe("FileConfigSource + 계정 저장소", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "mailfold-src2-"));
    mkdirSync(join(root, "config"));
    copyFileSync("config/providers.json", join(root, "config", "providers.json"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it(".env 계정은 그대로(origin env), 저장소 계정이 뒤에 붙고, accounts.json 별칭은 둘 다에 적용", async () => {
    writeFileSync(join(root, ".env"), "GMAIL1_EMAIL=me@gmail.com\nGMAIL1_PASSWORD=p\nNAVER1_EMAIL=me@naver.com\nNAVER1_PASSWORD=p\n");
    writeFileSync(join(root, "config", "accounts.json"), JSON.stringify({ naver1: { alias: "개인 네이버" }, daum1: { alias: "다음" } }));
    const store = new AccountStore(join(dir, "accounts.json"), sources());
    await store.add(daum());
    const accounts = await new FileConfigSource({ rootDir: root, store }).loadAccounts();
    expect(accounts.map((a) => [a.id, a.origin, a.alias ?? null])).toEqual([
      ["gmail1", "env", null],
      ["naver1", "env", "개인 네이버"],
      ["daum1", "store", "다음"],
    ]);
    // 저장소가 없을 때와 .env 계정 결과가 같다 (하위 호환)
    rmSync(join(root, "config", "accounts.json"));
    const a = await new FileConfigSource({ rootDir: root }).loadAccounts();
    const b = (await new FileConfigSource({ rootDir: root, store }).loadAccounts()).filter((x) => x.origin === "env");
    expect(b).toEqual(a);
  });

  it("같은 ID가 .env와 저장소에 함께 있으면 시작하지 않는다", async () => {
    writeFileSync(join(root, ".env"), "NAVER1_EMAIL=me@naver.com\nNAVER1_PASSWORD=p\n");
    const store = new AccountStore(join(dir, "accounts.json"), sources());
    await store.add(daum("naver1"));
    await expect(new FileConfigSource({ rootDir: root, store }).loadAccounts()).rejects.toThrow("함께 있습니다: naver1");
  });

  it(".env에서 옮긴 계정(fromEnv)은 .env 줄이 남아도 저장소 쪽을 같은 자리에 쓰고, 꺼 두면 .env 쪽이 되살아나지 않음", async () => {
    writeFileSync(join(root, ".env"), "GMAIL1_EMAIL=me@gmail.com\nGMAIL1_PASSWORD=p\nNAVER1_EMAIL=me@naver.com\nNAVER1_PASSWORD=p\n");
    const store = new AccountStore(join(dir, "accounts.json"), sources());
    await store.add({ ...daum("gmail1"), preset: "gmail", profile: "gmail", fromEnv: true });
    const src = new FileConfigSource({ rootDir: root, store });
    expect((await src.loadAccounts()).map((a) => [a.id, a.origin])).toEqual([["gmail1", "store"], ["naver1", "env"]]);
    expect(src.shadowedEnvIds()).toEqual(["gmail1"]);
    await store.update("gmail1", { disabled: true });
    expect((await src.loadAccounts()).map((a) => a.id)).toEqual(["naver1"]);
  });
});
