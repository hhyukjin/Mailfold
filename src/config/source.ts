import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { AccountConfigError, accountsFromEnv, applyAccountSettings, parseAccountSettings, type AccountConfig } from "./accounts.js";
import { readEnvFile } from "./env-file.js";
import { parseProviders, ProvidersConfigError, type Providers } from "./providers.js";

/**
 * 설정을 어디서 읽는지 감추는 인터페이스.
 *
 * 지금(0~3단계)은 로컬 파일(FileConfigSource)에서 읽습니다.
 * 4단계(원격 서버)에서는 암호화된 DB에서 읽는 구현으로 교체할 예정이므로,
 * 나머지 코드는 파일 경로나 .env를 직접 다루지 말고 이 인터페이스만 쓰세요.
 */
export interface ConfigSource {
  loadProviders(): Promise<Providers>;
  loadAccounts(): Promise<AccountConfig[]>;
  /** 화면에서 만든 계정의 저장소 변경 표시 (바뀌었으면 다시 읽음). 없으면 변경 감지를 하지 않음 */
  version?(): number;
  /** 저장소로 옮겼는데 .env에 줄이 아직 남아 있는 계정 ID (마지막 loadAccounts 기준) */
  shadowedEnvIds?(): string[];
}

/** 화면에서 만든 계정 저장소가 ConfigSource에 주는 것 (infra/account-store.ts의 AccountStore) */
export interface StoredAccountsSource {
  loadConfigs(): Promise<AccountConfig[]>;
  version(): number;
  /** .env에서 옮겨 온 계정 ID (꺼진 것 포함). 이 ID의 .env 줄은 무시합니다 */
  fromEnvIds?(): string[];
  /** 저장소가 아는 ID 전부 (꺼진 계정, 지운 계정 포함). accounts.json에 이 ID의 설정이 있어도 오류로 보지 않습니다 */
  knownIds?(): string[];
}

export interface FileConfigSourceOptions {
  /** 기준 폴더. 기본값은 현재 작업 폴더입니다. */
  rootDir?: string;
  envPath?: string;
  providersPath?: string;
  accountsPath?: string;
  /** 화면에서 만든 계정 (암호화 저장소). .env 계정과 함께 읽습니다 */
  store?: StoredAccountsSource;
}

/**
 * 파일 기반 설정.
 * - <root>/config/providers.json : 메일 서버 정의 (필수, git에 올림)
 * - <root>/.env                  : 계정 이메일과 앱 비밀번호 (git 제외). process.env는 바꾸지 않습니다.
 * - <root>/config/accounts.json  : 계정별 개인 설정 (선택, git 제외)
 */
export class FileConfigSource implements ConfigSource {
  readonly envPath: string;
  readonly providersPath: string;
  readonly accountsPath: string;
  readonly store?: StoredAccountsSource;
  private shadowed: string[] = [];

  shadowedEnvIds(): string[] {
    return [...this.shadowed];
  }

  constructor(opts: FileConfigSourceOptions = {}) {
    if (opts.store) this.store = opts.store;
    const root = opts.rootDir ?? process.cwd();
    this.envPath = opts.envPath ?? join(root, ".env");
    this.providersPath = opts.providersPath ?? join(root, "config", "providers.json");
    this.accountsPath = opts.accountsPath ?? join(root, "config", "accounts.json");
  }

  async loadProviders(): Promise<Providers> {
    if (!existsSync(this.providersPath)) {
      throw new ProvidersConfigError(`메일 서버 정의 파일이 없습니다: ${this.providersPath}`);
    }
    return parseProviders(readFileSync(this.providersPath, "utf8"), this.providersPath);
  }

  async loadAccounts(): Promise<AccountConfig[]> {
    const providers = await this.loadProviders();
    const fromEnv = accountsFromEnv(readEnvFile(this.envPath), providers).map((a) => ({ ...a, origin: "env" as const }));
    const fromStore = this.store ? await this.store.loadConfigs() : [];
    // .env에서 옮겨 온 계정은 .env 줄이 남아 있어도 저장소 쪽을 같은 자리(순서)에 씁니다 (꺼져 있으면 빠짐)
    const moved = new Set(this.store?.fromEnvIds?.() ?? []);
    const storeById = new Map(fromStore.map((a) => [a.id, a]));
    const shadowed: string[] = [];
    const merged: AccountConfig[] = [];
    for (const a of fromEnv) {
      if (!moved.has(a.id)) {
        merged.push(a);
        continue;
      }
      shadowed.push(a.id);
      const s = storeById.get(a.id);
      if (s) merged.push(s);
      storeById.delete(a.id);
    }
    const envIds = new Set(fromEnv.map((a) => a.id));
    const clash = [...storeById.keys()].filter((id) => envIds.has(id));
    if (clash.length > 0) {
      throw new AccountConfigError(`계정 ID가 .env와 계정 저장소에 함께 있습니다: ${clash.join(", ")}. 한쪽을 지워 주세요 (어느 쪽을 쓸지 추측하지 않습니다).`);
    }
    this.shadowed = shadowed;
    const accounts = [...merged, ...storeById.values()];
    if (!existsSync(this.accountsPath)) return accounts;
    const settings = parseAccountSettings(readFileSync(this.accountsPath, "utf8"), this.accountsPath);
    // 꺼 두었거나 지운 저장소 계정의 설정 줄은 오류가 아니라 그냥 쓰지 않습니다 (끄기·삭제 때문에 시작이 막히지 않게)
    const inactive = new Set([...(this.store?.knownIds?.() ?? []), ...moved].filter((id) => !accounts.some((a) => a.id === id)));
    return applyAccountSettings(accounts, settings, this.accountsPath, inactive);
  }

  version(): number {
    return this.store?.version() ?? 0;
  }
}
