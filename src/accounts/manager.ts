/**
 * 웹 UI의 계정 관리 (docs/design-accounts.md §4). 웹 UI API가 이 객체만 부릅니다.
 * - 입력 검증, 프리셋 적용, 연결 테스트(probe/account-check)
 * - 저장소(infra/account-store)에 추가·수정·끄기·삭제 → 실행 중인 계정 목록에 곧바로 반영 (재시작 없음)
 * - .env 계정(파일 설정)은 읽기만 합니다. 여기서 바꾸지 않습니다.
 * 비밀번호는 응답·오류·로그·기록 어디에도 넣지 않습니다.
 */
import { z } from "zod";
import type { AccountConfig } from "../config/accounts.js";
import { PRESETS, idPrefixFor, presetById } from "../config/presets.js";
import { ACCOUNT_ID_RE, AccountInputSchema, publicStored, type StoredAccount } from "../config/stored-accounts.js";
import { notFoundError, validationError } from "../core/errors.js";
import type { AccountStore, NewAccount } from "../infra/account-store.js";
import type { Lookup } from "../infra/net-guard.js";
import { checkAccount, type AccountCheck, type CheckOptions } from "../probe/account-check.js";

/** 연결 테스트 입력: 새 계정은 비밀번호 필수, 저장된 계정을 고칠 때는 비워 두면 저장된 비밀번호로 시험 */
export const AccountTestSchema = AccountInputSchema.extend({
  id: z.string().max(20).optional(),
  password: z.string().max(512).optional(),
});
export type AccountTestInput = z.infer<typeof AccountTestSchema>;

/** 저장된 계정 고치기. 넣은 칸만 바꿉니다. id·이메일·서비스(프리셋)는 바꿀 수 없습니다. */
export const AccountUpdateSchema = z
  .object({
    login: z.string().trim().min(1).max(320).optional(),
    password: z.string().min(1).max(512).optional(),
    imap: AccountInputSchema.shape.imap.optional(),
    smtp: AccountInputSchema.shape.smtp.optional(),
    alias: z.string().trim().max(40).nullable().optional(),
    displayName: z.string().trim().max(80).nullable().optional(),
    folders: AccountInputSchema.shape.folders.nullable(),
    limits: AccountInputSchema.shape.limits.nullable(),
    allowPrivateHost: z.boolean().optional(),
    disabled: z.boolean().optional(),
  })
  .strict();

/** 계정 관리 기록 (data/account-events.jsonl). 무엇을 했는지와 바꾼 칸 이름만, 값은 넣지 않습니다. */
export interface AccountEvent {
  at: string;
  via: "web";
  account: string;
  action: "add" | "update" | "disable" | "enable" | "remove" | "migrate";
  fields?: string[];
}

/** 실행 중인 앱과 이어 주는 부분 (app.ts가 넣음) */
export interface AccountRuntime {
  configs(): AccountConfig[];
  reload(opts?: { purge?: string[] }): Promise<unknown>;
  jobsRunning(): boolean;
  event(e: AccountEvent): void;
  /** 저장소로 옮겼는데 .env 줄이 남은 계정 ID */
  shadowedEnvIds?(): string[];
}

export interface AccountManagerOptions {
  /** 연결 테스트 함수 (테스트에서 바꿔 끼움) */
  check?: (cfg: AccountConfig, opts: CheckOptions) => Promise<AccountCheck>;
  lookup?: Lookup;
  /** 테스트 전용: 가짜 서버의 자체 서명 인증서를 받아 줌. 실제 실행 경로(app.ts)에서는 켜지 않습니다. */
  trustSelfSignedForTests?: boolean;
  runtime?: AccountRuntime;
  now?: () => number;
}

const CONNECTION_FIELDS = ["login", "password", "imap", "smtp", "allowPrivateHost", "folders"] as const;

export class AccountManager {
  private lock: Promise<unknown> = Promise.resolve();

  constructor(
    readonly store: AccountStore | undefined,
    private readonly opts: AccountManagerOptions = {},
  ) {}

  presets() {
    return PRESETS.map((p) => ({ ...p }));
  }

  /** 화면의 계정 목록: .env 계정(읽기 전용) + 저장소 계정. 비밀번호는 "설정됨"만. */
  list() {
    const running = new Set(this.runtimeConfigs().map((c) => c.id));
    const env = this.runtimeConfigs()
      .filter((c) => c.origin !== "store")
      .map((c) => ({
        id: c.id,
        origin: "env" as const,
        preset: c.provider,
        label: c.providerLabel,
        profile: c.profile ?? (c.strategy === "gmail" ? "gmail" : c.provider === "naver" ? "naver" : "generic"),
        email: c.email,
        login: c.user,
        imap: { host: c.imap.host, port: c.imap.port, security: c.imap.secure ? "tls" : "starttls" },
        smtp: { host: c.smtp.host, port: c.smtp.port, security: c.smtp.secure ? "tls" : "starttls" },
        ...(c.alias ? { alias: c.alias } : {}),
        ...(c.name ? { displayName: c.name } : {}),
        ...(c.trashFolder ? { folders: { trash: c.trashFolder } } : {}),
        passwordSet: true,
        active: true,
      }));
    const shadowed = new Set(this.opts.runtime?.shadowedEnvIds?.() ?? []);
    const stored = (this.store?.list() ?? []).map((a) => ({
      ...publicStored(a),
      active: running.has(a.id),
      ...(shadowed.has(a.id) ? { envLinesLeft: envKeysOf(a.id) } : {}),
    }));
    // 실행 중인 계정 순서(사이드바와 같음)대로, 꺼진 계정은 뒤에
    const order = new Map(this.runtimeConfigs().map((c, i) => [c.id, i]));
    const accounts = [...env, ...stored].sort((a, b) => (order.get(a.id) ?? 1e9) - (order.get(b.id) ?? 1e9));
    return {
      accounts,
      store: this.store
        ? {
            available: true,
            keySource: this.store.keySourceKind(),
            keySourceDescription: this.store.keySourceDescription(),
            ...(this.store.permissionWarning() ? { warning: this.store.permissionWarning() } : {}),
          }
        : { available: false },
    };
  }

  /** 새 계정 ID 제안: 프리셋 이름 + 가장 작은 빈 번호 (예: daum1). 지운 ID(같은 이메일 제외)와 .env ID는 건너뜁니다. */
  suggestId(preset: string, email?: string): string {
    // 같은 이메일로 지웠던 계정이 있으면 그 ID를 다시 제안 (메일 목록·작업 기록이 이어짐)
    const again = email ? this.store?.removedIdFor(email) : undefined;
    if (again && !this.runtimeConfigs().some((c) => c.id === again)) return again;
    const used = this.usedIds();
    const prefix = idPrefixFor(preset);
    for (let n = 1; ; n++) if (!used.has(`${prefix}${n}`)) return `${prefix}${n}`;
  }

  /** 입력값 → 실행용 설정 (저장하지 않음). 프로필은 프리셋에서, 직접 입력은 generic. */
  toConfig(x: Omit<AccountTestInput, "password"> & { id: string; password: string }, existing?: StoredAccount): AccountConfig {
    const preset = presetById(x.preset);
    const profile = existing?.profile ?? preset?.profile ?? "generic";
    return {
      id: x.id,
      provider: preset ? preset.id : "custom",
      providerLabel: preset?.label ?? "직접 입력",
      strategy: profile === "gmail" ? "gmail" : "imap",
      profile,
      email: x.email,
      user: x.login,
      password: x.password,
      imap: { host: x.imap.host, port: x.imap.port, secure: x.imap.security === "tls" },
      smtp: { host: x.smtp.host, port: x.smtp.port, secure: x.smtp.security === "tls" },
      ...(x.folders?.trash ? { trashFolder: x.folders.trash } : {}),
      ...(x.limits ? { limits: x.limits } : {}),
      ...(this.opts.trustSelfSignedForTests ? { insecureTls: true } : {}),
      origin: "store",
    };
  }

  /** 연결 테스트. 저장된 계정 ID를 주고 비밀번호를 비우면 저장된 비밀번호로 시험합니다. 아무것도 저장하지 않습니다. */
  async test(body: unknown): Promise<AccountCheck> {
    const x = parse(AccountTestSchema, body);
    let password = x.password;
    let existing: StoredAccount | undefined;
    if (!password) {
      existing = x.id ? this.store?.get(x.id) : undefined;
      if (!existing || !this.store) throw validationError("비밀번호를 넣어 주세요.");
      password = (await this.store.configOf(existing.id)).password;
    }
    const id = x.id && ACCOUNT_ID_RE.test(x.id) ? x.id : idPrefixFor(x.preset);
    return this.runCheck(this.toConfig({ ...x, id, password }, existing), x.allowPrivateHost ?? false);
  }

  /** 계정 추가: 연결 테스트를 다시 해서 통과해야 저장합니다. 저장하면 곧바로 쓸 수 있습니다. */
  add(body: unknown) {
    return this.serial(async () => {
      const store = this.requireStore();
      const x = parse(AccountInputSchema, body);
      const reuse = store.removedIds().includes(x.id) && store.canReuse(x.id, x.email);
      if (this.usedIds().has(x.id) && !reuse) {
        const why = store.removedIds().includes(x.id) ? "예전에 다른 이메일 계정이 쓰던 ID라 다시 쓸 수 없습니다 (같은 이메일로 다시 추가할 때만 됩니다)" : "이미 있는 계정 ID입니다";
        throw validationError(`${why}: ${x.id}`, `제안: ${this.suggestId(x.preset)}`);
      }
      const preset = presetById(x.preset);
      const cfg = this.toConfig(x);
      const check = await this.runCheck(cfg, x.allowPrivateHost ?? false);
      if (!check.ok) throw validationError(`연결 테스트를 통과하지 못해 저장하지 않았습니다: ${failures(check)}`);
      const account: NewAccount = {
        id: x.id,
        preset: preset ? preset.id : "custom",
        profile: cfg.profile ?? "generic",
        label: preset?.label ?? "직접 입력",
        email: x.email,
        login: x.login,
        password: x.password,
        imap: x.imap,
        smtp: x.smtp,
        ...(x.alias ? { alias: x.alias } : {}),
        ...(x.displayName ? { displayName: x.displayName } : {}),
        ...(x.folders ? { folders: x.folders } : {}),
        ...(x.limits ? { limits: x.limits } : {}),
        ...(x.allowPrivateHost ? { allowPrivateHost: true } : {}),
        ...(check.capabilities ? { capabilities: { checkedAt: this.nowIso(), list: check.capabilities } } : {}),
      };
      const saved = await this.applyChange(store, () => store.add(account));
      this.event({ account: x.id, action: "add" });
      return { account: { ...publicStored(saved), active: this.isRunning(x.id) }, check };
    });
  }

  /** 계정 고치기. 연결에 관한 칸(아이디·비밀번호·서버·휴지통·내부망 허용)을 바꾸면 연결 테스트를 다시 통과해야 저장합니다. */
  update(id: string, body: unknown) {
    return this.serial(async () => {
      const store = this.requireStore();
      const prev = this.requireStored(id);
      const x = parse(AccountUpdateSchema, body);
      const fields = Object.keys(x).filter((k) => (x as Record<string, unknown>)[k] !== undefined);
      if (fields.length === 0) throw validationError("바꿀 내용이 없습니다.");
      if (x.disabled === undefined || fields.length > 1) this.refuseWhileJobs();
      const merged = {
        login: x.login ?? prev.login,
        imap: x.imap ?? prev.imap,
        smtp: x.smtp ?? prev.smtp,
        folders: x.folders === null ? undefined : (x.folders ?? prev.folders),
        limits: x.limits === null ? undefined : (x.limits ?? prev.limits),
        allowPrivateHost: x.allowPrivateHost ?? prev.allowPrivateHost ?? false,
      };
      let check: AccountCheck | undefined;
      if (CONNECTION_FIELDS.some((f) => fields.includes(f))) {
        const password = x.password ?? (await store.configOf(id)).password;
        const cfg = this.toConfig({ id, preset: prev.preset, email: prev.email, password, ...merged }, prev);
        check = await this.runCheck(cfg, merged.allowPrivateHost);
        if (!check.ok) throw validationError(`연결 테스트를 통과하지 못해 저장하지 않았습니다: ${failures(check)}`);
      }
      const patch: Partial<Omit<NewAccount, "id" | "email">> & Record<string, unknown> = {
        login: merged.login,
        imap: merged.imap,
        smtp: merged.smtp,
        folders: merged.folders,
        limits: merged.limits,
        allowPrivateHost: merged.allowPrivateHost || undefined,
        ...(x.password !== undefined ? { password: x.password } : {}),
        ...(x.alias !== undefined ? { alias: x.alias || undefined } : {}),
        ...(x.displayName !== undefined ? { displayName: x.displayName || undefined } : {}),
        ...(x.disabled !== undefined ? { disabled: x.disabled || undefined } : {}),
        ...(check?.capabilities ? { capabilities: { checkedAt: this.nowIso(), list: check.capabilities } } : {}),
      };
      // undefined 값은 "지움"이므로 저장 형식에서 빼 줍니다
      const saved = await this.applyChange(store, () => store.update(id, stripUndefined(patch, prev)));
      const action = fields.length === 1 && x.disabled !== undefined ? (x.disabled ? "disable" : "enable") : "update";
      this.event({ account: id, action, ...(action === "update" ? { fields } : {}) });
      return { account: { ...publicStored(saved), active: this.isRunning(id) }, ...(check ? { check } : {}) };
    });
  }

  /**
   * 계정 지우기: 저장소에서 계정과 비밀번호를 빼고, 연결을 닫고, 그 계정의 header cache를 지웁니다.
   * 메일 서버의 메일은 건드리지 않습니다. 작업 기록(audit)은 남깁니다. ID는 다시 쓰지 않습니다.
   */
  remove(id: string) {
    return this.serial(async () => {
      const store = this.requireStore();
      this.requireStored(id);
      this.refuseWhileJobs();
      await this.applyChange(store, async () => store.remove(id), { purge: [id] });
      this.event({ account: id, action: "remove" });
      return { removed: id };
    });
  }

  /**
   * .env 계정을 저장소로 옮기기: 같은 ID·설정·비밀번호로 암호화 저장소에 넣습니다. ID가 그대로라 메일 id·cache·기록이 이어집니다.
   * .env 파일은 고치지 않습니다. 지울 줄(키 이름)만 알려 주고, 그 줄이 남아 있는 동안에도 저장소 쪽을 씁니다.
   */
  migrate(id: string) {
    return this.serial(async () => {
      const store = this.requireStore();
      const cfg = this.runtimeConfigs().find((c) => c.id === id);
      if (!cfg) throw notFoundError(`없는 계정입니다: ${id}`);
      if (cfg.origin === "store") throw validationError(`${id}는 이미 계정 저장소에 있습니다.`);
      if (store.get(id) || store.removedIds().includes(id)) throw validationError(`계정 저장소에 같은 ID(${id})가 이미 있거나 지운 기록이 있어 옮길 수 없습니다.`);
      this.refuseWhileJobs();
      const preset = presetById(cfg.provider);
      const profile = cfg.profile ?? (cfg.strategy === "gmail" ? "gmail" : cfg.provider === "naver" ? "naver" : "generic");
      const saved = await this.applyChange(store, () => store.add({
        id,
        preset: preset ? preset.id : "custom",
        profile,
        label: cfg.providerLabel,
        email: cfg.email,
        login: cfg.user,
        password: cfg.password,
        imap: { host: cfg.imap.host, port: cfg.imap.port, security: cfg.imap.secure ? "tls" : "starttls" },
        smtp: { host: cfg.smtp.host, port: cfg.smtp.port, security: cfg.smtp.secure ? "tls" : "starttls" },
        ...(cfg.alias ? { alias: cfg.alias } : {}),
        ...(cfg.name ? { displayName: cfg.name } : {}),
        ...(cfg.trashFolder ? { folders: { trash: cfg.trashFolder } } : {}),
        ...(cfg.limits ? { limits: cfg.limits } : {}),
        fromEnv: true,
      }));
      this.event({ account: id, action: "migrate" });
      return { account: { ...publicStored(saved), active: this.isRunning(id) }, removeFromEnv: envKeysOf(id) };
    });
  }

  // ───────────── 내부 ─────────────

  /**
   * 저장소를 바꾸고 실행 중인 계정에 반영합니다. 반영(다시 읽기)이 실패하면 저장소를 바꾸기 전으로 되돌려,
   * 화면과 실제 상태가 어긋나거나 다음 시작이 막히지 않게 합니다.
   */
  private async applyChange<T>(store: AccountStore, change: () => Promise<T>, reloadOpts?: { purge?: string[] }): Promise<T> {
    const before = store.snapshot();
    const result = await change();
    try {
      await this.opts.runtime?.reload(reloadOpts);
    } catch (e) {
      store.restore(before);
      await this.opts.runtime?.reload().catch(() => undefined);
      throw validationError(`바꾼 내용을 반영하지 못해 되돌렸습니다: ${e instanceof Error ? e.message : String(e)}`);
    }
    return result;
  }

  private runCheck(cfg: AccountConfig, allowPrivateHost: boolean) {
    const check = this.opts.check ?? checkAccount;
    return check(cfg, { allowPrivateHost, ...(this.opts.lookup ? { lookup: this.opts.lookup } : {}) });
  }

  private runtimeConfigs(): AccountConfig[] {
    return this.opts.runtime?.configs() ?? [];
  }

  private isRunning(id: string) {
    return this.runtimeConfigs().some((c) => c.id === id);
  }

  private usedIds(): Set<string> {
    return new Set([...this.runtimeConfigs().map((c) => c.id), ...(this.store?.list().map((a) => a.id) ?? []), ...(this.store?.removedIds() ?? [])]);
  }

  private requireStore(): AccountStore {
    if (!this.store) throw validationError("계정 저장소를 쓸 수 없는 실행 방식입니다.");
    return this.store;
  }

  private requireStored(id: string): StoredAccount {
    const a = this.store?.get(id);
    if (a) return a;
    if (this.runtimeConfigs().some((c) => c.id === id))
      throw validationError(`${id}는 .env 파일 설정 계정이라 화면에서 바꾸거나 지울 수 없습니다.`, "\"저장소로 옮기기\"를 쓰거나 .env를 직접 고친 뒤 다시 시작하세요.");
    throw notFoundError(`없는 계정입니다: ${id}`);
  }

  private refuseWhileJobs() {
    if (this.opts.runtime?.jobsRunning()) throw validationError("진행 중인 대량 작업이 있어 지금은 계정을 바꾸지 않습니다. 작업이 끝난 뒤 다시 하세요.");
  }

  private event(e: Omit<AccountEvent, "at" | "via">) {
    try {
      this.opts.runtime?.event({ at: this.nowIso(), via: "web", ...e });
    } catch (err) {
      console.error(`[mailfold] 계정 기록을 남기지 못했습니다: ${err instanceof Error ? err.message : err}`);
    }
  }

  private nowIso() {
    return new Date((this.opts.now ?? Date.now)()).toISOString();
  }

  /** 추가·수정·삭제는 한 번에 하나씩 (저장소 파일을 동시에 쓰지 않게) */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.lock.then(fn, fn);
    this.lock = p.catch(() => undefined);
    return p;
  }
}

/** .env에서 이 계정을 이루는 키 이름 (값은 읽지 않음) */
function envKeysOf(id: string): string[] {
  const p = id.toUpperCase();
  return [`${p}_EMAIL`, `${p}_PASSWORD`, `${p}_LOGIN`];
}

function failures(c: AccountCheck): string {
  return c.steps
    .filter((s) => s.status === "fail")
    .map((s) => s.message ?? s.id)
    .join(" / ");
}

/** patch에서 undefined인 칸은 저장된 값에서도 지우도록, 나머지는 그대로 */
function stripUndefined(patch: Record<string, unknown>, prev: StoredAccount): Partial<Omit<NewAccount, "id" | "email">> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(patch)) if (v !== undefined) out[k] = v;
  // store.update는 {...prev, ...patch}로 합치므로, 지울 칸은 prev 쪽에서 빠지도록 명시적으로 undefined를 넘깁니다
  for (const k of ["alias", "displayName", "folders", "limits", "allowPrivateHost", "disabled"] as const)
    if (k in patch && patch[k] === undefined && prev[k] !== undefined) out[k] = undefined;
  return out as Partial<Omit<NewAccount, "id" | "email">>;
}

/** zod 오류를 화면 문장으로. 입력값(비밀번호 포함)은 메시지에 넣지 않습니다. */
export function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const r = schema.safeParse(body ?? {});
  if (!r.success) throw validationError(`입력이 올바르지 않습니다: ${r.error.issues.map((i) => `${i.path.join(".") || "(전체)"} ${i.message}`).join(", ")}`);
  return r.data;
}
