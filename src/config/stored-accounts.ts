/**
 * 화면에서 만든 계정의 저장 형식 (docs/design-accounts.md §3). 저장·암호화는 infra/account-store.ts.
 * 비밀번호는 여기 타입에 평문으로 들어오지 않습니다 (암호문만). 평문은 AccountConfig로 바꿀 때 잠깐만 씁니다.
 */
import { z } from "zod";
import type { AccountConfig } from "./accounts.js";
import { presetById } from "./presets.js";

/** 계정 ID: 소문자로 시작, 소문자·숫자 2~20자. 만든 뒤 바꿀 수 없고, 지운 ID는 다시 쓰지 않습니다. */
export const ACCOUNT_ID_RE = /^[a-z][a-z0-9]{1,19}$/;

const Server = z
  .object({
    host: z
      .string()
      .trim()
      .min(1)
      .max(253)
      .regex(/^[A-Za-z0-9.-]+$|^\[?[0-9a-fA-F:.]+\]?$/, "호스트는 도메인 이름이나 IP 주소만 넣습니다 (http://, 경로, 공백 없이)"),
    port: z.number().int().min(1).max(65535),
    security: z.enum(["tls", "starttls"]),
  })
  .strict();

export const EncryptedSchema = z.object({ iv: z.string(), ct: z.string(), tag: z.string() }).strict();
export type Encrypted = z.infer<typeof EncryptedSchema>;

const Limits = z
  .object({
    folderVisibleLimit: z.number().int().min(100).max(1_000_000).nullable().optional(),
    trashPerJob: z.number().int().min(1).max(5000).nullable().optional(),
  })
  .strict();

/** 저장 형식 (비밀번호는 암호문) */
export const StoredAccountSchema = z
  .object({
    id: z.string().regex(ACCOUNT_ID_RE),
    preset: z.string().min(1).max(20),
    profile: z.enum(["gmail", "naver", "generic"]),
    label: z.string().min(1).max(40),
    email: z.string().email(),
    login: z.string().min(1).max(320),
    password: EncryptedSchema,
    imap: Server,
    smtp: Server,
    alias: z.string().max(40).optional(),
    displayName: z.string().max(80).optional(),
    folders: z.object({ trash: z.string().max(200).optional(), archive: z.string().max(200).optional() }).strict().optional(),
    limits: Limits.optional(),
    /** 사설망·로컬 주소 서버 허용 (기본 꺼짐, 계정마다 켬) */
    allowPrivateHost: z.boolean().optional(),
    capabilities: z.object({ checkedAt: z.string(), list: z.array(z.string()) }).strict().optional(),
    disabled: z.boolean().optional(),
    /** .env 계정을 옮겨 온 것: .env에 같은 ID 줄이 남아 있어도 이쪽을 씁니다 (docs/design-accounts.md §9.4) */
    fromEnv: z.boolean().optional(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .strict();
export type StoredAccount = z.infer<typeof StoredAccountSchema>;

/** 화면에서 받는 입력 (비밀번호 평문 포함, 저장 전 검증용) */
export const AccountInputSchema = z
  .object({
    id: z.string().regex(ACCOUNT_ID_RE, "계정 ID는 영문 소문자로 시작하고 소문자·숫자 2~20자입니다"),
    preset: z.string().min(1).max(20),
    email: z.string().trim().email("이메일 형식이 아닙니다"),
    login: z.string().trim().min(1).max(320),
    password: z.string().min(1).max(512),
    imap: Server,
    smtp: Server,
    alias: z.string().trim().max(40).optional(),
    displayName: z.string().trim().max(80).optional(),
    folders: z.object({ trash: z.string().max(200).optional(), archive: z.string().max(200).optional() }).strict().optional(),
    limits: Limits.optional(),
    allowPrivateHost: z.boolean().optional(),
  })
  .strict();
export type AccountInput = z.infer<typeof AccountInputSchema>;

/** 저장된 계정 + 복호화한 비밀번호 → 실행용 AccountConfig */
export function storedToConfig(a: StoredAccount, password: string): AccountConfig {
  const preset = presetById(a.preset);
  return {
    id: a.id,
    provider: preset ? a.preset : "custom",
    providerLabel: a.label,
    strategy: a.profile === "gmail" ? "gmail" : "imap",
    profile: a.profile,
    email: a.email,
    user: a.login,
    password,
    imap: { host: a.imap.host, port: a.imap.port, secure: a.imap.security === "tls" },
    smtp: { host: a.smtp.host, port: a.smtp.port, secure: a.smtp.security === "tls" },
    ...(a.alias ? { alias: a.alias } : {}),
    ...(a.displayName ? { name: a.displayName } : {}),
    ...(a.folders?.trash ? { trashFolder: a.folders.trash } : {}),
    ...(a.limits ? { limits: a.limits } : {}),
    origin: "store",
  };
}

/** 화면·API에 보여 줄 모양 (비밀번호 없음, 설정됨 여부만) */
export function publicStored(a: StoredAccount) {
  const { password: _password, ...rest } = a;
  return { ...rest, origin: "store" as const, passwordSet: true };
}
