/**
 * 화면에서 만든 계정의 암호화 저장소 (docs/design-accounts.md §2.1).
 *
 * - 파일: data/accounts.json (git 제외, 권한 600). 계정 설정은 평문, 비밀번호만 계정마다 AES-256-GCM 암호문.
 *   AAD에 계정 ID를 묶어, 암호문을 다른 계정 칸에 옮겨 붙이면 풀리지 않습니다.
 * - 마스터 키(32바이트)는 파일에 두지 않습니다. 출처는 처음 저장할 때 정하고 파일에 기록해 두며(조용히 바꾸지 않음):
 *   1. MAILFOLD_MASTER_KEY 환경 변수 (base64, Docker·미니PC)
 *   2. macOS 키체인 (서비스 "Mailfold", 계정 "master-key") — Mac 기본값. `security` 명령으로 읽고 씀
 *   3. data/master.key 파일 (권한 600) — 키체인을 못 쓸 때만 (보호가 약함, 화면에 알림)
 * - 키를 잃으면 저장된 비밀번호는 되살릴 수 없습니다 (메일은 그대로, 비밀번호만 다시 넣으면 됨).
 * - 지운 계정의 ID는 removedIds에 남겨 다른 메일 계정에는 다시 쓰지 않습니다 (메일 id·작업 기록이 다른 계정을 가리키지 않게).
 *   같은 이메일 주소로 다시 추가할 때만 그 ID를 다시 씁니다 (같은 메일함이라 옛 기록이 가리키는 곳도 같음).
 */
import { spawn } from "node:child_process";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import type { AccountConfig } from "../config/accounts.js";
import { EncryptedSchema, StoredAccountSchema, storedToConfig, type Encrypted, type StoredAccount } from "../config/stored-accounts.js";

export type KeySourceKind = "env" | "keychain" | "file";

export class AccountStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AccountStoreError";
  }
}

// ───────────── 마스터 키 출처 ─────────────

export interface MasterKeySource {
  readonly kind: KeySourceKind;
  /** 사람이 읽는 설명 (화면 안내용) */
  readonly description: string;
  /** 있으면 키, 없으면 undefined */
  get(): Promise<Buffer | undefined>;
  /** 새 키를 만들어 저장하고 돌려줍니다 */
  create(): Promise<Buffer>;
}

const KEY_LEN = 32;
function parseKey(b64: string, where: string): Buffer {
  const key = Buffer.from(b64.trim(), "base64");
  if (key.length !== KEY_LEN) throw new AccountStoreError(`${where}의 마스터 키가 올바르지 않습니다 (base64로 32바이트여야 함).`);
  return key;
}

export class EnvKeySource implements MasterKeySource {
  readonly kind = "env";
  readonly description = "환경 변수 MAILFOLD_MASTER_KEY";
  constructor(private readonly env: Record<string, string | undefined> = process.env) {}
  isSet() {
    return !!this.env.MAILFOLD_MASTER_KEY?.trim();
  }
  async get() {
    const v = this.env.MAILFOLD_MASTER_KEY;
    return v?.trim() ? parseKey(v, "MAILFOLD_MASTER_KEY") : undefined;
  }
  async create(): Promise<Buffer> {
    throw new AccountStoreError("MAILFOLD_MASTER_KEY가 비어 있습니다. `openssl rand -base64 32`로 만든 값을 넣어 주세요.");
  }
}

export class FileKeySource implements MasterKeySource {
  readonly kind = "file";
  constructor(private readonly path: string) {}
  get description() {
    return `키 파일 ${this.path} (저장소와 같은 폴더라 보호가 약함)`;
  }
  async get() {
    return existsSync(this.path) ? parseKey(readFileSync(this.path, "utf8"), this.path) : undefined;
  }
  async create() {
    const key = randomBytes(KEY_LEN);
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(this.path, key.toString("base64") + "\n", { mode: 0o600, flag: "wx" });
    chmodSync(this.path, 0o600);
    return key;
  }
}

/** `security` 명령 실행기 (테스트에서 바꿔 끼움). 키 값은 명령줄 인자가 아니라 stdin으로만 넘깁니다. */
export type SecurityRunner = (args: string[], stdin?: string) => Promise<{ code: number; stdout: string; stderr: string }>;

export const runSecurity: SecurityRunner = (args, stdin) =>
  new Promise((resolve) => {
    const p = spawn("/usr/bin/security", args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("error", (e) => resolve({ code: -1, stdout: "", stderr: e.message }));
    p.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
    p.stdin.end(stdin ?? "");
  });

/**
 * macOS 로그인 키체인. `security`로 만든 항목은 `security` 자신이 다시 읽을 때 허용 창이 뜨지 않습니다
 * (키체인이 잠겨 있으면 실패 → 오류로 알림, 다른 출처로 조용히 바꾸지 않음).
 */
export class KeychainKeySource implements MasterKeySource {
  readonly kind = "keychain";
  readonly description = "macOS 키체인 (항목 이름: Mailfold)";
  static readonly SERVICE = "Mailfold";
  static readonly ACCOUNT = "master-key";
  constructor(private readonly run: SecurityRunner = runSecurity) {}
  async get() {
    const r = await this.run(["find-generic-password", "-s", KeychainKeySource.SERVICE, "-a", KeychainKeySource.ACCOUNT, "-w"]);
    if (r.code === 44 || /could not be found/i.test(r.stderr)) return undefined;
    if (r.code !== 0) throw new AccountStoreError(`키체인에서 마스터 키를 읽지 못했습니다 (${r.stderr.trim() || `code ${r.code}`}). 키체인이 잠겨 있으면 Mac에 로그인한 터미널에서 실행해 주세요.`);
    return parseKey(r.stdout, "키체인 항목 Mailfold");
  }
  async create() {
    const key = randomBytes(KEY_LEN);
    // security -i: 명령을 stdin으로 받아 키 값이 프로세스 목록(ps)에 보이지 않게 합니다.
    const cmd = `add-generic-password -s ${KeychainKeySource.SERVICE} -a ${KeychainKeySource.ACCOUNT} -l "Mailfold master key" -j "Mailfold mail account passwords" -w ${key.toString("base64")}\n`;
    const r = await this.run(["-i"], cmd);
    if (r.code !== 0 || /error|denied/i.test(r.stderr)) throw new AccountStoreError(`키체인에 마스터 키를 저장하지 못했습니다 (${r.stderr.trim() || `code ${r.code}`}).`);
    const back = await this.get();
    if (!back?.equals(key)) throw new AccountStoreError("키체인에 저장한 마스터 키를 다시 읽지 못했습니다.");
    return key;
  }
}

export interface KeySources {
  env: EnvKeySource;
  keychain?: MasterKeySource;
  file: MasterKeySource;
}

export function defaultKeySources(dataDir: string, env: Record<string, string | undefined> = process.env): KeySources {
  return {
    env: new EnvKeySource(env),
    ...(process.platform === "darwin" && existsSync("/usr/bin/security") ? { keychain: new KeychainKeySource() } : {}),
    file: new FileKeySource(`${dataDir}/master.key`),
  };
}

// ───────────── 암호화 ─────────────

const aad = (scope: string) => Buffer.from(`mailfold:v1:${scope}`, "utf8");

export function encrypt(key: Buffer, plain: string, scope: string): Encrypted {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(aad(scope));
  const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return { iv: iv.toString("base64"), ct: ct.toString("base64"), tag: c.getAuthTag().toString("base64") };
}

export function decrypt(key: Buffer, e: Encrypted, scope: string): string {
  try {
    const d = createDecipheriv("aes-256-gcm", key, Buffer.from(e.iv, "base64"));
    d.setAAD(aad(scope));
    d.setAuthTag(Buffer.from(e.tag, "base64"));
    return Buffer.concat([d.update(Buffer.from(e.ct, "base64")), d.final()]).toString("utf8");
  } catch {
    throw new AccountStoreError("저장된 비밀번호를 풀지 못했습니다 (마스터 키가 다르거나 파일이 손상됨).");
  }
}

const CHECK = "mailfold-key-check";

// ───────────── 저장소 파일 ─────────────

const StoreFileSchema = z
  .object({
    version: z.literal(1),
    keySource: z.enum(["env", "keychain", "file"]),
    check: EncryptedSchema,
    accounts: z.array(StoredAccountSchema),
    removedIds: z.array(z.string()),
    /** 지운 ID → 그 계정의 이메일 (같은 이메일로 다시 추가할 때만 ID 재사용 허용) */
    removedEmails: z.record(z.string(), z.string()).optional(),
  })
  .strict();
type StoreFile = z.infer<typeof StoreFileSchema>;

export interface NewAccount extends Omit<StoredAccount, "password" | "createdAt" | "updatedAt"> {
  password: string;
}

export class AccountStore {
  private key?: Buffer;

  constructor(
    readonly path: string,
    private readonly sources: KeySources,
    private readonly now: () => number = Date.now,
  ) {}

  exists(): boolean {
    return existsSync(this.path);
  }

  /** 파일이 바뀌었는지 보는 값 (다른 프로세스의 변경 감지용). 없으면 0 */
  version(): number {
    try {
      const s = statSync(this.path);
      return s.mtimeMs * 1000 + (s.size % 1000);
    } catch {
      return 0;
    }
  }

  /** 마스터 키 출처: 이미 저장소가 있으면 거기 적힌 것, 없으면 새로 만들 때 쓸 것 */
  keySourceKind(): KeySourceKind {
    if (this.exists()) return this.read().keySource;
    if (this.sources.env.isSet()) return "env";
    return this.sources.keychain ? "keychain" : "file";
  }

  keySourceDescription(): string {
    return this.sourceFor(this.keySourceKind()).description;
  }

  private sourceFor(kind: KeySourceKind): MasterKeySource {
    const s = kind === "env" ? this.sources.env : kind === "keychain" ? this.sources.keychain : this.sources.file;
    if (!s) throw new AccountStoreError(`저장소의 마스터 키 출처(${kind})를 이 컴퓨터에서 쓸 수 없습니다. MAILFOLD_MASTER_KEY로 키를 넣어 주세요.`);
    return s;
  }

  private read(): StoreFile {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(this.path, "utf8"));
    } catch (e) {
      throw new AccountStoreError(`계정 저장소(${this.path})를 읽지 못했습니다: ${(e as Error).message}`);
    }
    const parsed = StoreFileSchema.safeParse(raw);
    if (!parsed.success) throw new AccountStoreError(`계정 저장소(${this.path}) 형식이 올바르지 않습니다: ${parsed.error.issues[0]?.path.join(".")} ${parsed.error.issues[0]?.message}`);
    return parsed.data;
  }

  private write(f: StoreFile): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(f, null, 2) + "\n", { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.path);
  }

  /** 마스터 키 (처음이면 출처에서 만들고, 저장소의 확인 값과 맞는지 봅니다) */
  private async masterKey(file?: StoreFile): Promise<Buffer> {
    if (this.key) return this.key;
    const kind = file?.keySource ?? this.keySourceKind();
    const source = this.sourceFor(kind);
    let key = await source.get();
    if (!key) {
      if (file) throw new AccountStoreError(`마스터 키를 찾을 수 없습니다 (${source.description}). 키가 없으면 저장된 비밀번호를 풀 수 없습니다.`);
      key = await source.create();
    }
    if (file) decrypt(key, file.check, "check");
    this.key = key;
    return key;
  }

  private load(): StoreFile | undefined {
    return this.exists() ? this.read() : undefined;
  }

  /** 저장된 계정 (비밀번호는 암호문 그대로) */
  list(): StoredAccount[] {
    return this.load()?.accounts ?? [];
  }

  knownIds(): string[] {
    const f = this.load();
    return f ? [...f.accounts.map((a) => a.id), ...f.removedIds] : [];
  }

  /** 파일 그대로 (바꾼 뒤 반영에 실패하면 되돌릴 때 씀). 없으면 undefined */
  snapshot(): string | undefined {
    return this.exists() ? readFileSync(this.path, "utf8") : undefined;
  }

  /** snapshot()으로 받은 내용으로 되돌림 (undefined면 파일을 지움) */
  restore(raw: string | undefined): void {
    if (raw === undefined) {
      if (this.exists()) unlinkSync(this.path);
      return;
    }
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp-${process.pid}`;
    writeFileSync(tmp, raw, { mode: 0o600 });
    renameSync(tmp, this.path);
  }

  fromEnvIds(): string[] {
    return this.list()
      .filter((a) => a.fromEnv)
      .map((a) => a.id);
  }

  /** 지운 ID를 이 이메일로 다시 쓸 수 있는지 (지울 때 기록한 이메일과 같을 때만) */
  canReuse(id: string, email: string): boolean {
    const e = this.load()?.removedEmails?.[id];
    return !!e && e.toLowerCase() === email.trim().toLowerCase();
  }

  /** 이 이메일로 지웠던 ID (다시 추가할 때 ID 제안용) */
  removedIdFor(email: string): string | undefined {
    const m = this.load()?.removedEmails ?? {};
    return Object.keys(m).find((id) => m[id]!.toLowerCase() === email.trim().toLowerCase());
  }

  removedIds(): string[] {
    return this.load()?.removedIds ?? [];
  }

  get(id: string): StoredAccount | undefined {
    return this.list().find((a) => a.id === id);
  }

  /** 켜진 계정을 실행용 설정으로 (비밀번호를 풂) */
  async loadConfigs(): Promise<AccountConfig[]> {
    const f = this.load();
    if (!f) return [];
    const enabled = f.accounts.filter((a) => !a.disabled);
    if (enabled.length === 0) return [];
    const key = await this.masterKey(f);
    return enabled.map((a) => storedToConfig(a, decrypt(key, a.password, `account:${a.id}`)));
  }

  /** 한 계정의 실행용 설정 (꺼진 계정도, 연결 테스트용) */
  async configOf(id: string): Promise<AccountConfig> {
    const f = this.load();
    const a = f?.accounts.find((x) => x.id === id);
    if (!f || !a) throw new AccountStoreError(`저장소에 없는 계정입니다: ${id}`);
    return storedToConfig(a, decrypt(await this.masterKey(f), a.password, `account:${a.id}`));
  }

  async add(input: NewAccount): Promise<StoredAccount> {
    const existing = this.load();
    if (existing?.accounts.some((a) => a.id === input.id)) throw new AccountStoreError(`이미 있는 계정 ID입니다: ${input.id}`);
    const reuse = !!existing?.removedIds.includes(input.id);
    if (reuse && !this.canReuse(input.id, input.email)) throw new AccountStoreError(`예전에 지운 계정의 ID라 다른 이메일에는 쓸 수 없습니다: ${input.id}`);
    const key = await this.masterKey(existing);
    const at = new Date(this.now()).toISOString();
    const { password, ...rest } = input;
    const stored = StoredAccountSchema.parse({ ...rest, password: encrypt(key, password, `account:${input.id}`), createdAt: at, updatedAt: at });
    const f: StoreFile = existing ?? { version: 1, keySource: this.keySourceKind(), check: encrypt(key, CHECK, "check"), accounts: [], removedIds: [] };
    const removedEmails = { ...(f.removedEmails ?? {}) };
    delete removedEmails[input.id];
    this.write({
      ...f,
      accounts: [...f.accounts, stored],
      removedIds: f.removedIds.filter((x) => x !== input.id),
      ...(Object.keys(removedEmails).length ? { removedEmails } : { removedEmails: undefined }),
    });
    return stored;
  }

  /** 설정 바꾸기. password가 있으면 새로 암호화합니다. id·email·createdAt은 바꿀 수 없습니다. */
  async update(id: string, patch: Partial<Omit<NewAccount, "id" | "email">>): Promise<StoredAccount> {
    const f = this.load();
    const i = f?.accounts.findIndex((a) => a.id === id) ?? -1;
    if (!f || i < 0) throw new AccountStoreError(`저장소에 없는 계정입니다: ${id}`);
    const { password, ...rest } = patch;
    const prev = f.accounts[i]!;
    const next = StoredAccountSchema.parse({
      ...prev,
      ...rest,
      id: prev.id,
      email: prev.email,
      createdAt: prev.createdAt,
      ...(password !== undefined ? { password: encrypt(await this.masterKey(f), password, `account:${id}`) } : {}),
      updatedAt: new Date(this.now()).toISOString(),
    });
    const accounts = [...f.accounts];
    accounts[i] = next;
    this.write({ ...f, accounts });
    return next;
  }

  /** 지우기: 계정(비밀번호 포함)을 빼고 ID는 다시 쓰지 않게 남깁니다 */
  remove(id: string): void {
    const f = this.load();
    const gone = f?.accounts.find((a) => a.id === id);
    if (!f || !gone) throw new AccountStoreError(`저장소에 없는 계정입니다: ${id}`);
    this.write({
      ...f,
      accounts: f.accounts.filter((a) => a.id !== id),
      removedIds: [...new Set([...f.removedIds, id])],
      removedEmails: { ...(f.removedEmails ?? {}), [id]: gone.email },
    });
  }

  /** 파일 권한이 600보다 넓으면 경고 문구 */
  permissionWarning(): string | undefined {
    if (!this.exists() || process.platform === "win32") return undefined;
    const mode = statSync(this.path).mode & 0o777;
    return mode & 0o077 ? `계정 저장소 파일 권한이 넓습니다 (${mode.toString(8)}). chmod 600 ${this.path} 로 줄여 주세요.` : undefined;
  }
}
