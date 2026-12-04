/**
 * 원격 MCP 소유자 로그인 정보 만들기 (비밀번호 + OTP).
 *
 * 실행 (본인이 터미널에서 직접): npm run auth:setup
 *   --no-otp       비밀번호만 사용
 *   --revoke-all   지금까지 발급한 token을 모두 무효화 (모든 기기에서 다시 연결 필요)
 *
 * 결과: data/owner-auth.json (권한 600, git 제외). 비밀번호는 scrypt hash로만 저장합니다.
 * OTP 설정 키는 이 화면에만 한 번 보여 줍니다. iOS 암호 앱, Google Authenticator 등에 등록하세요.
 */
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { authDbPath, ownerPath } from "../src/adapters/http/auth/paths.js";
import { hashPassword, MIN_PASSWORD_LENGTH, saveOwner } from "../src/adapters/http/auth/owner.js";
import { AuthStore } from "../src/adapters/http/auth/store.js";
import { newTotpSecret, otpauthUri, verifyTotp } from "../src/adapters/http/auth/totp.js";

function ask(question: string, hidden = false): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      // 입력한 글자를 화면에 보이지 않게 합니다.
      (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = (s: string) => {
        if (s.startsWith(question)) process.stdout.write(question);
      };
    }
    rl.question(question, (a) => {
      rl.close();
      if (hidden) process.stdout.write("\n");
      resolve(a);
    });
  });
}

async function main() {
  const args = new Set(process.argv.slice(2));
  if (args.has("--revoke-all")) {
    const store = new AuthStore(authDbPath());
    const n = store.deleteAllTokens();
    store.close();
    console.log(`token ${n}개를 무효화했습니다. 각 기기에서 커넥터를 다시 연결해 주세요.`);
    return;
  }
  if (!process.stdin.isTTY) throw new Error("비밀번호를 입력받아야 해서 터미널에서 직접 실행해 주세요.");

  const path = ownerPath();
  if (existsSync(path)) {
    const yes = await ask(`이미 ${path} 가 있습니다. 새로 만들까요? 기존 OTP 등록은 쓸 수 없게 됩니다. (y/N) `);
    if (yes.trim().toLowerCase() !== "y") return console.log("취소했습니다.");
  }

  const pw = await ask(`소유자 비밀번호 (${MIN_PASSWORD_LENGTH}자 이상, 메일 앱 비밀번호와 다르게): `, true);
  if (pw.length < MIN_PASSWORD_LENGTH) throw new Error(`${MIN_PASSWORD_LENGTH}자 이상이어야 합니다.`);
  const pw2 = await ask("한 번 더: ", true);
  if (pw !== pw2) throw new Error("두 비밀번호가 다릅니다.");

  let totpSecret: string | undefined;
  if (!args.has("--no-otp")) {
    totpSecret = newTotpSecret();
    console.log("\n인증 앱에 아래 설정 키를 등록하세요 (iOS 암호 앱: 계정 편집 > 인증 코드 설정 > 설정 키 입력).");
    console.log(`  설정 키: ${totpSecret.match(/.{1,4}/g)!.join(" ")}`);
    console.log(`  방식: 시간 기반(TOTP), 6자리, 30초`);
    console.log(`  등록 주소: ${otpauthUri(totpSecret, "owner")}`);
    console.log("이 키는 다시 보여 주지 않습니다. 화면을 지우기 전에 등록을 마쳐 주세요.\n");
    for (let i = 0; i < 3; i++) {
      const code = await ask("등록 확인: 인증 앱에 보이는 6자리 코드를 입력하세요: ");
      if (verifyTotp(totpSecret, code, Date.now()) !== undefined) break;
      if (i === 2) throw new Error("코드가 맞지 않아 저장하지 않았습니다. 다시 실행해 주세요.");
      console.log("맞지 않습니다. 다시 입력해 주세요.");
    }
  }

  saveOwner(path, { version: 1, passwordHash: hashPassword(pw), ...(totpSecret ? { totpSecret } : {}), createdAt: new Date().toISOString() });
  console.log(`저장했습니다: ${path} (권한 600)`);
  console.log("원격 모드 실행: MAILFOLD_PUBLIC_URL=https://<tunnel 주소> npm run mcp:http");
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
