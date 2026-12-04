import { describe, expect, it } from "vitest";
import { hashPassword, verifyPassword } from "../../src/adapters/http/auth/owner.js";
import { base32Decode, base32Encode, hotp, newTotpSecret, otpauthUri, totpCounter, verifyTotp } from "../../src/adapters/http/auth/totp.js";

// RFC 6238 부록 B의 SHA1 시험 값 (8자리 → 끝 6자리)
const RFC_SECRET = Buffer.from("12345678901234567890");
const RFC_B32 = base32Encode(RFC_SECRET);

describe("TOTP", () => {
  it("RFC 6238 시험 값과 같다", () => {
    expect(hotp(RFC_SECRET, totpCounter(59_000), 8)).toBe("94287082");
    expect(hotp(RFC_SECRET, totpCounter(1111111109_000), 8)).toBe("07081804");
    expect(hotp(RFC_SECRET, totpCounter(20000000000_000), 8)).toBe("65353130");
    expect(hotp(RFC_SECRET, totpCounter(59_000))).toBe("287082");
  });

  it("base32 왕복, 공백·소문자 허용", () => {
    expect(RFC_B32).toBe("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
    expect(base32Decode("gezd gnbv gy3t qojq gezd gnbv gy3t qojq").equals(RFC_SECRET)).toBe(true);
    const s = newTotpSecret();
    expect(s).toMatch(/^[A-Z2-7]{32}$/);
    expect(base32Decode(s)).toHaveLength(20);
  });

  it("앞뒤 30초까지 허용하고, 그보다 멀면 거부", () => {
    const t = 1111111109_000;
    expect(verifyTotp(RFC_B32, "081804", t)).toBe(totpCounter(t));
    expect(verifyTotp(RFC_B32, "081804", t + 30_000)).toBe(totpCounter(t));
    expect(verifyTotp(RFC_B32, "081804", t + 90_000)).toBeUndefined();
    expect(verifyTotp(RFC_B32, "081 804", t)).toBeDefined();
  });

  it("이미 쓴 counter 이하는 거부 (같은 코드 재사용 방지)", () => {
    const t = 1111111109_000;
    const used = verifyTotp(RFC_B32, "081804", t)!;
    expect(verifyTotp(RFC_B32, "081804", t, used)).toBeUndefined();
  });

  it("숫자 6자리가 아니면 거부", () => {
    expect(verifyTotp(RFC_B32, "", 0)).toBeUndefined();
    expect(verifyTotp(RFC_B32, "12345a", 0)).toBeUndefined();
    expect(verifyTotp(RFC_B32, "1234567", 0)).toBeUndefined();
  });

  it("otpauth 주소", () => {
    expect(otpauthUri("ABCD", "owner")).toBe("otpauth://totp/Mailfold:owner?secret=ABCD&issuer=Mailfold&algorithm=SHA1&digits=6&period=30");
  });
});

describe("소유자 비밀번호 hash", () => {
  it("맞는 비밀번호만 통과, hash에 원문이 없다", () => {
    const h = hashPassword("correct horse battery");
    expect(h).not.toContain("correct");
    expect(verifyPassword("correct horse battery", h)).toBe(true);
    expect(verifyPassword("correct horse batterY", h)).toBe(false);
    expect(verifyPassword("x", "garbage")).toBe(false);
  });
  it("같은 비밀번호도 매번 다른 salt", () => {
    expect(hashPassword("same password!")).not.toBe(hashPassword("same password!"));
  });
});
