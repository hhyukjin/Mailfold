/**
 * tool 결과를 모델에게 돌려줄 형태로 만듭니다.
 * - JSON 텍스트 한 덩어리로 돌려줍니다 (모델이 읽기 쉽고, 어떤 클라이언트에서도 보입니다).
 * - 너무 크면 목록을 줄여 maxChars 안에 맞춥니다 (claude.ai 결과 한도 약 15만 자, Claude Code 기본 2.5만 token).
 * - 오류는 isError와 함께 사용자에게 그대로 전할 수 있는 문장 + 다음에 할 일을 줍니다.
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { asMailfoldError } from "../../core/errors.js";

export const DEFAULT_MAX_CHARS = 20_000;

export function ok(data: Record<string, unknown>, maxChars = DEFAULT_MAX_CHARS): CallToolResult {
  return { content: [{ type: "text", text: fit(data, maxChars) }] };
}

export function fail(e: unknown): CallToolResult {
  const err = asMailfoldError(e);
  const body = {
    error: {
      code: err.code,
      message: err.message,
      ...(err.hint ? { hint: err.hint } : {}),
      ...(err.retryable ? { retryable: true } : {}),
    },
  };
  return { isError: true, content: [{ type: "text", text: JSON.stringify(body) }] };
}

/**
 * 크기를 맞춥니다. 가장 긴 배열(items, groups 등)을 뒤에서부터 줄이고,
 * 줄였다는 사실을 _truncated에 적습니다.
 */
export function fit(data: Record<string, unknown>, maxChars: number): string {
  let text = JSON.stringify(data);
  if (text.length <= maxChars) return text;

  const copy: Record<string, unknown> = { ...data };
  const arrays = Object.entries(copy)
    .filter(([, v]) => Array.isArray(v))
    .sort(([, a], [, b]) => JSON.stringify(b).length - JSON.stringify(a).length);
  const dropped: Record<string, number> = {};

  for (const [key, value] of arrays) {
    const arr = [...(value as unknown[])];
    let lo = 0;
    let hi = arr.length;
    // 들어가는 최대 길이를 이분 탐색으로 찾습니다.
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      copy[key] = arr.slice(0, mid);
      copy._truncated = { ...dropped, [key]: arr.length - mid };
      if (JSON.stringify(copy).length <= maxChars) lo = mid;
      else hi = mid - 1;
    }
    copy[key] = arr.slice(0, lo);
    if (lo < arr.length) dropped[key] = arr.length - lo;
    copy._truncated = { ...dropped };
    text = JSON.stringify(copy);
    if (text.length <= maxChars) return text;
  }
  // 배열을 다 줄여도 크면 (아주 긴 본문 등) 문자열을 자릅니다.
  return `${text.slice(0, maxChars - 40)}…(결과가 너무 커서 잘렸습니다)`;
}
