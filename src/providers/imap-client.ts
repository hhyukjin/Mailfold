import { ImapFlow } from "imapflow";
import type { AccountConfig } from "../config/accounts.js";

/** 계정 설정으로 IMAP 클라이언트를 만듭니다. 연결(connect)은 호출하는 쪽에서 합니다. */
export function createImapClient(account: AccountConfig): ImapFlow {
  const client = new ImapFlow({
    host: account.imap.host,
    port: account.imap.port,
    secure: account.imap.secure,
    // 처음부터 TLS가 아니면 STARTTLS를 반드시 거칩니다 (서버가 STARTTLS를 안 하면 접속 실패, 암호화 없는 로그인 금지)
    ...(account.imap.secure ? {} : { doSTARTTLS: true }),
    auth: { user: account.user, pass: account.password },
    logger: false,
    disableAutoIdle: true,
    connectionTimeout: 30_000,
    greetingTimeout: 15_000,
    clientInfo: { name: "Mailfold", version: "0.0.1" },
    tls: { rejectUnauthorized: !account.insecureTls },
  });
  // 처리하지 않은 'error' 이벤트로 프로세스가 죽지 않게 합니다. 실제 오류는 각 명령의 Promise로 받습니다.
  client.on("error", () => undefined);
  return client;
}

/** 서비스별 로그인 실패 안내 (Gmail·네이버는 아래에서 따로) */
const LOGIN_HINTS: Record<string, string> = {
  daum: "다음 메일 환경설정 > IMAP/POP3에서 IMAP 사용을 켰는지, 2단계 인증을 쓰면 카카오 계정의 앱 비밀번호를 넣었는지 확인하세요.",
  icloud: "Apple 계정 관리(account.apple.com)에서 만든 앱 암호를 넣었는지 확인하세요. 일반 Apple 계정 암호로는 로그인되지 않습니다.",
  kakao: "카카오메일 환경설정 > IMAP/POP3에서 IMAP 사용을 켰는지, 카카오 계정의 앱 비밀번호를 넣었는지 확인하세요.",
  outlook: "Microsoft 계정에서 만든 앱 비밀번호를 넣었는지 확인하세요. Outlook.com은 앱 비밀번호 로그인을 막았을 수 있으며, 그 경우 Mailfold로는 아직 연결할 수 없습니다(OAuth 미지원).",
};

const NET_CODES = new Set(["ENOTFOUND", "ECONNREFUSED", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "EAI_AGAIN", "ECONNRESET", "CONNECT_TIMEOUT", "GREETING_TIMEOUT"]);
const TLS_CODES = new Set(["EPROTO", "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "CERT_HAS_EXPIRED", "ERR_TLS_CERT_ALTNAME_INVALID"]);

/** 서버 오류를 사람이 알아들을 수 있는 말로 바꿉니다. 비밀번호는 절대 포함하지 않습니다. */
export function explainMailError(account: AccountConfig, e: unknown): string {
  const err = (e ?? {}) as {
    authenticationFailed?: boolean;
    responseText?: string;
    message?: string;
    code?: string;
  };
  const server = err.responseText ? ` (서버 응답: ${err.responseText})` : "";

  if (err.authenticationFailed || err.code === "EAUTH") {
    const hint =
      account.strategy === "gmail"
        ? "Google 계정에 2단계 인증을 켜고 만든 앱 비밀번호(16자리)를 넣었는지 확인하세요."
        : account.provider === "naver"
          ? "네이버 메일 환경설정에서 IMAP/SMTP 사용을 켰는지, 2단계 인증을 쓰면 애플리케이션 비밀번호를 넣었는지 확인하세요. " +
            (account.origin === "store"
              ? "로그인 아이디 칸에는 이메일 전체가 아니라 @ 앞 아이디만 넣어야 할 수도 있습니다."
              : "로그인 아이디가 이메일 전체가 아니라 아이디만이어야 할 수도 있습니다 (.env의 <계정ID>_LOGIN, 예: NAVER1_LOGIN).")
          : (LOGIN_HINTS[account.provider] ?? "아이디와 비밀번호(앱 비밀번호)를 확인하세요. 메일 서비스 설정에서 IMAP·SMTP 사용을 켜야 할 수도 있습니다.");
    return `로그인 실패: ${hint}${server}`;
  }
  const msg = err.message ?? "";
  const netInMsg = /\b(ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|ECONNRESET)\b/.exec(msg)?.[1];
  const tlsInMsg = /certificate|self[- ]signed|wrong version number|SSL routines|ERR_SSL_|tlsv1 alert/i.test(msg);
  if ((err.code && NET_CODES.has(err.code)) || (!tlsInMsg && netInMsg)) {
    return `서버에 접속할 수 없습니다 (${err.code && NET_CODES.has(err.code) ? err.code : netInMsg}). 네트워크와 서버 주소·포트를 확인하세요.`;
  }
  if ((err.code && (TLS_CODES.has(err.code) || /^ERR_SSL_|^ERR_TLS_|CERT/.test(err.code))) || tlsInMsg) {
    return `암호화(TLS) 연결에 실패했습니다${err.code ? ` (${err.code})` : ""}. 포트와 보안 방식(SSL/TLS 또는 STARTTLS)이 서버 안내와 맞는지 확인하세요. 인증서가 올바르지 않은 서버에는 연결하지 않습니다.`;
  }
  if (/STARTTLS/i.test(msg)) {
    return "서버가 STARTTLS(암호화)를 지원하지 않아 연결하지 않았습니다. 암호화 없는 로그인은 쓰지 않습니다. 보안 방식을 SSL/TLS로 바꿔 보세요.";
  }
  const parts = [err.message, err.responseText].filter((v): v is string => typeof v === "string" && v.length > 0);
  return parts.length > 0 ? [...new Set(parts)].join(" | ") : String(e);
}
