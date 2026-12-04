/**
 * UID 목록을 IMAP 명령에 넣기 좋은 형태로 바꿉니다.
 * - chunk: 한 명령에 너무 많은 UID가 들어가지 않게 나눕니다.
 * - toSequenceSet: [1,2,3,7,9,10] → "1:3,7,9:10" (명령 길이를 줄입니다)
 */
export function chunk<T>(xs: T[], size: number): T[][] {
  if (!Number.isInteger(size) || size <= 0) throw new Error(`batch 크기가 올바르지 않습니다: ${size}`);
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += size) out.push(xs.slice(i, i + size));
  return out;
}

export function toSequenceSet(uids: number[]): string {
  const sorted = [...new Set(uids)].filter((u) => Number.isSafeInteger(u) && u > 0).sort((a, b) => a - b);
  if (sorted.length === 0) throw new Error("UID가 비어 있습니다.");
  const parts: string[] = [];
  let start = sorted[0]!;
  let prev = start;
  for (const u of sorted.slice(1)) {
    if (u === prev + 1) {
      prev = u;
      continue;
    }
    parts.push(start === prev ? `${start}` : `${start}:${prev}`);
    start = prev = u;
  }
  parts.push(start === prev ? `${start}` : `${start}:${prev}`);
  return parts.join(",");
}
