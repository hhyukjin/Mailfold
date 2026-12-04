/**
 * 소유자 로그인 정보 (원격 MCP 승인 화면에서 확인).
 *
 * - 파일: 기본 <root>/data/owner-auth.json (git 제외, 권한 600)
 * - 비밀번호는 scrypt hash로만 저장합니다. 원문은 저장하지 않습니다.
 * - TOTP 비밀 키는 코드를 확인하려면 원문이 필요해서 그대로 저장합니다. 파일 권한으로 보호합니다.
 * - 만들기: npm run auth:setup (비밀번호는 사용자가 직접 입력)
 */
import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface OwnerCredentials {
  version: 1;
  /** scrypt$N$r$p$saltB64$hashB64 */
  passwordHash: string;
  /** 없으면 비밀번호만 확인합니다. */
  totpSecret?: string;
  createdAt: string;
}

const N = 1 << 15;
const R = 8;
const P = 1;
const KEYLEN = 32;
const MAXMEM = 64 * 1024 * 1024;

export const MIN_PASSWORD_LENGTH = 12;

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password.normalize("NFC"), salt, KEYLEN, { N, r: R, p: P, maxmem: MAXMEM });
  return `scrypt$${N}$${R}$${P}$${salt.toString("base64")}$${hash.toString("base64")}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [, n, r, p, saltB64, hashB64] = parts as [string, string, string, string, string, string];
  const expected = Buffer.from(hashB64, "base64");
  const actual = scryptSync(password.normalize("NFC"), Buffer.from(saltB64, "base64"), expected.length, {
    N: Number(n),
    r: Number(r),
    p: Number(p),
    maxmem: MAXMEM,
  });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function loadOwner(path: string): OwnerCredentials | undefined {
  if (!existsSync(path)) return undefined;
  const data = JSON.parse(readFileSync(path, "utf8")) as OwnerCredentials;
  if (data.version !== 1 || typeof data.passwordHash !== "string") throw new Error(`${path} 형식이 올바르지 않습니다. npm run auth:setup으로 다시 만들어 주세요.`);
  return data;
}

export function saveOwner(path: string, owner: OwnerCredentials): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(owner, null, 2) + "\n", { mode: 0o600 });
  chmodSync(path, 0o600);
}
