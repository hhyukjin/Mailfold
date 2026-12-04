import type { AccountConfig } from "../config/accounts.js";
import { authError, connectionError, MailfoldError, throttledError } from "../core/errors.js";
import { explainMailError } from "./imap-client.js";

/** 연결이 끊겨 명령이 끝나지 못한 경우 (다시 연결하면 될 수 있음) */
const CONNECTION_CODES = new Set([
  "NoConnection",
  "EConnectionClosed",
  "StateLogout",
  "ClosedAfterConnectText",
  "ClosedAfterConnectTLS",
  "CONNECT_TIMEOUT",
  "GREETING_TIMEOUT",
  "UPGRADE_TIMEOUT",
  "ETIMEOUT",
  "ECONNRESET",
  "ECONNREFUSED",
  "ENOTFOUND",
  "ETIMEDOUT",
  "EPIPE",
  "EAI_AGAIN",
]);

/** Gmail이 한도에 걸렸을 때 응답에 넣는 표시 등 */
const THROTTLE_RE = /\[(THROTTLED|OVERQUOTA|LIMIT)\]|too many simultaneous connections|bandwidth limits/i;

/** imapflow/소켓 오류를 Mailfold 오류로 분류합니다. 비밀번호는 절대 포함하지 않습니다. */
export function classifyImapError(account: AccountConfig, e: unknown): MailfoldError {
  if (e instanceof MailfoldError) return e;
  const err = (e ?? {}) as { authenticationFailed?: boolean; code?: string; responseText?: string; message?: string };
  const explained = `[${account.id}] ${explainMailError(account, e)}`;
  if (err.authenticationFailed || err.code === "EAUTH") return authError(account.id, explained);
  if (err.code === "ETHROTTLE" || THROTTLE_RE.test(`${err.responseText ?? ""} ${err.message ?? ""}`)) {
    return throttledError(account.id, explained);
  }
  if (err.code && CONNECTION_CODES.has(err.code)) return connectionError(account.id, explained);
  return new MailfoldError("INTERNAL", explained, { account: account.id });
}
