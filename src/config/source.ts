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
}

/** 화면에서 만든 계정 저장소가 ConfigSource에 주는 것 (infra/account-store.ts의 AccountStore) */
export interface StoredAccountsSource {
  loadConfigs(): Promise<AccountConfig[]>;
  version(): number;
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
    const envIds = new Set(fromEnv.map((a) => a.id));
    const clash = fromStore.filter((a) => envIds.has(a.id)).map((a) => a.id);
    if (clash.length > 0) {
      throw new AccountConfigError(`계정 ID가 .env와 계정 저장소에 함께 있습니다: ${clash.join(", ")}. 한쪽을 지워 주세요 (어느 쪽을 쓸지 추측하지 않습니다).`);
    }
    const accounts = [...fromEnv, ...fromStore];
    if (!existsSync(this.accountsPath)) return accounts;
    const settings = parseAccountSettings(readFileSync(this.accountsPath, "utf8"), this.accountsPath);
    return applyAccountSettings(accounts, settings, this.accountsPath);
  }

  version(): number {
    return this.store?.version() ?? 0;
  }
}
