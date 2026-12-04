import type { SearchObject } from "imapflow";
import { unsupportedError } from "../core/errors.js";
import type { Filter } from "../core/filter.js";
import type { ProviderStrategy } from "../core/types.js";

/**
 * Filter → imapflow SearchObject (IMAP SEARCH).
 * 검색은 메일 서버가 하므로 로컬 부하가 거의 없습니다.
 *
 * - after  → SINCE  (그 날짜 포함)
 * - before → BEFORE (그 날짜 미포함)
 * - fromDomain → FROM "@domain" (부분 문자열 일치)
 * - gmailQuery → X-GM-RAW (Gmail만)
 */
export function compileSearch(filter: Filter, strategy: ProviderStrategy): SearchObject {
  const q: SearchObject = {};

  const senders = [...(filter.from ?? []), ...(filter.fromDomain ?? []).map((d) => `@${d}`)];
  if (senders.length === 1) q.from = senders[0];
  // IMAP OR는 두 항만 받지만 imapflow가 or 배열(2개 이상)을 중첩 OR로 바꿔 줍니다.
  else if (senders.length > 1) q.or = senders.map((s) => ({ from: s }));

  if (filter.subjectContains) q.subject = filter.subjectContains;
  if (filter.textContains) q.body = filter.textContains;
  if (filter.after) q.since = filter.after;
  if (filter.before) q.before = filter.before;
  if (filter.unread !== undefined) q.seen = !filter.unread;
  if (filter.flagged !== undefined) q.flagged = filter.flagged;
  if (filter.largerThan !== undefined) q.larger = filter.largerThan;
  if (filter.gmailQuery) {
    if (strategy !== "gmail") throw unsupportedError("gmailQuery는 Gmail 계정에서만 쓸 수 있습니다.");
    q.gmraw = filter.gmailQuery;
  }

  if (Object.keys(q).length === 0) q.all = true;
  return q;
}
