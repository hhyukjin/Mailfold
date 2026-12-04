/**
 * Mailfold 오류 분류.
 *
 * - code: 프로그램이 분기할 때 쓰는 고정 문자열
 * - message: 사용자에게 그대로 보여 줄 수 있는 한국어 문장 (비밀번호·메일 본문은 절대 넣지 않습니다)
 * - hint: 다음에 무엇을 하면 되는지 (선택)
 * - retryable: 같은 요청을 나중에 다시 하면 성공할 수 있는지
 */
export type ErrorCode =
  | "AUTH"
  | "CONNECTION"
  | "THROTTLED"
  | "UIDVALIDITY_CHANGED"
  | "TRASH_NOT_FOUND"
  | "NOT_VISIBLE"
  | "NOT_FOUND"
  | "VALIDATION"
  | "UNSUPPORTED"
  | "INTERNAL";

export class MailfoldError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string,
    public readonly opts: { hint?: string; retryable?: boolean; account?: string } = {},
  ) {
    super(message);
    this.name = "MailfoldError";
  }
  get hint() {
    return this.opts.hint;
  }
  get retryable() {
    return this.opts.retryable ?? false;
  }
  get account() {
    return this.opts.account;
  }
}

export const authError = (account: string, message: string) =>
  new MailfoldError("AUTH", message, { account, retryable: false });
export const connectionError = (account: string, message: string) =>
  new MailfoldError("CONNECTION", message, { account, retryable: true, hint: "잠시 후 다시 시도해 주세요." });
export const throttledError = (account: string, message: string) =>
  new MailfoldError("THROTTLED", message, {
    account,
    retryable: true,
    hint: "메일 서버가 일시적으로 요청을 제한했습니다. 보통 1시간 안팎이면 풀립니다.",
  });
export const validationError = (message: string, hint?: string) =>
  new MailfoldError("VALIDATION", message, { hint });
export const unsupportedError = (message: string, hint?: string) =>
  new MailfoldError("UNSUPPORTED", message, { hint });
export const notFoundError = (message: string, hint?: string) => new MailfoldError("NOT_FOUND", message, { hint });
export const uidValidityChangedError = (account: string, folder: string) =>
  new MailfoldError("UIDVALIDITY_CHANGED", `[${account}] "${folder}" 폴더가 바뀌어(UIDVALIDITY 변경) 이전 메일 id를 쓸 수 없습니다.`, {
    account,
    hint: "다시 검색해서 새 id를 받아 주세요.",
  });

/** 알 수 없는 예외를 MailfoldError로 감쌉니다. */
export function asMailfoldError(e: unknown, account?: string): MailfoldError {
  if (e instanceof MailfoldError) return e;
  // 잘못된 메일 id(InvalidMessageRefError)는 입력 오류입니다.
  if (e instanceof Error && e.name === "InvalidMessageRefError") return new MailfoldError("VALIDATION", e.message, { account });
  const msg = e instanceof Error ? e.message : String(e);
  return new MailfoldError("INTERNAL", msg, { account });
}
