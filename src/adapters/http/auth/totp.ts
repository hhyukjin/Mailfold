/**
 * TOTP (RFC 6238, HMAC-SHA1, 30초, 6자리). Google Authenticator 등 인증 앱과 같은 방식입니다.
 * 외부 라이브러리 없이 node:crypto만 씁니다.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export const TOTP_PERIOD_SECONDS = 30;

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(text: string): Buffer {
  const clean = text.replace(/[\s=-]/g, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = ALPHABET.indexOf(ch);
    if (idx < 0) throw new Error("base32 형식이 아닙니다.");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** 새 TOTP 비밀 키 (20바이트 = base32 32자) */
export function newTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

export function totpCounter(nowMs: number): number {
  return Math.floor(nowMs / 1000 / TOTP_PERIOD_SECONDS);
}

export function hotp(secret: Buffer, counter: number, digits = 6): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = createHmac("sha1", secret).update(msg).digest();
  const offset = h[h.length - 1]! & 0xf;
  const bin = ((h[offset]! & 0x7f) << 24) | (h[offset + 1]! << 16) | (h[offset + 2]! << 8) | h[offset + 3]!;
  return String(bin % 10 ** digits).padStart(digits, "0");
}

/**
 * 코드를 확인하고, 맞으면 사용한 counter를 돌려줍니다 (재사용 방지용).
 * 시계 차이를 고려해 앞뒤 1칸(±30초)까지 허용합니다. afterCounter 이하의 counter는 거부합니다.
 */
export function verifyTotp(secretBase32: string, code: string, nowMs: number, afterCounter = -1, window = 1): number | undefined {
  const normalized = code.replace(/\s/g, "");
  if (!/^\d{6}$/.test(normalized)) return undefined;
  const secret = base32Decode(secretBase32);
  const now = totpCounter(nowMs);
  for (let c = now - window; c <= now + window; c++) {
    if (c <= afterCounter) continue;
    if (timingSafeEqual(Buffer.from(hotp(secret, c)), Buffer.from(normalized))) return c;
  }
  return undefined;
}

/** 인증 앱에 등록하는 otpauth:// 주소 */
export function otpauthUri(secretBase32: string, label: string, issuer = "Mailfold"): string {
  const params = new URLSearchParams({ secret: secretBase32, issuer, algorithm: "SHA1", digits: "6", period: String(TOTP_PERIOD_SECONDS) });
  return `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(label)}?${params}`;
}
