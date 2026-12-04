import type { MessageSummary } from "./types.js";

/** 통계 묶음 기준 */
export type GroupBy = "sender" | "domain" | "month" | "folder" | "account";
export type Metric = "count" | "bytes";

export interface StatsGroup {
  key: string;
  /** 사람이 읽기 좋은 이름 (예: 보낸 사람 이름) */
  label?: string;
  messages: number;
  bytes: number;
  unread: number;
  /** 가장 최근 메일 날짜 (ISO) */
  latest: string;
}

export interface StatsResult {
  total: { messages: number; bytes: number; unread: number };
  groups: StatsGroup[];
  /** top으로 잘려 표시되지 않은 묶음 수 */
  otherGroups: number;
}

export interface AggregateOptions {
  groupBy: GroupBy;
  metric?: Metric;
  top?: number;
  /** month 묶음에 쓰는 시간대. 기본 Asia/Seoul */
  timeZone?: string;
}

/**
 * header 요약을 묶어 셉니다. 순수 함수라 메일 서버 없이 테스트합니다.
 * - Gmail은 같은 메일이 여러 폴더(label)에 보이므로 gmailMessageId가 같으면 한 번만 셉니다.
 */
export function aggregate(items: MessageSummary[], opts: AggregateOptions): StatsResult {
  const metric = opts.metric ?? "count";
  const top = opts.top ?? 20;
  const monthFmt = new Intl.DateTimeFormat("en-CA", { timeZone: opts.timeZone ?? "Asia/Seoul", year: "numeric", month: "2-digit" });

  const seen = new Set<string>();
  const groups = new Map<string, StatsGroup & { labelCounts: Map<string, number> }>();
  const total = { messages: 0, bytes: 0, unread: 0 };

  for (const m of items) {
    if (m.gmailMessageId) {
      const k = `${m.account}:${m.gmailMessageId}`;
      if (seen.has(k)) continue;
      seen.add(k);
    }
    total.messages++;
    total.bytes += m.size;
    if (m.unread) total.unread++;

    const { key, label } = keyOf(m, opts.groupBy, monthFmt);
    let g = groups.get(key);
    if (!g) {
      g = { key, messages: 0, bytes: 0, unread: 0, latest: m.date, labelCounts: new Map() };
      groups.set(key, g);
    }
    g.messages++;
    g.bytes += m.size;
    if (m.unread) g.unread++;
    if (m.date > g.latest) g.latest = m.date;
    if (label) g.labelCounts.set(label, (g.labelCounts.get(label) ?? 0) + 1);
  }

  const list: StatsGroup[] = [...groups.values()].map(({ labelCounts, ...g }) => {
    // 같은 주소라도 표시 이름이 여러 개일 수 있어 가장 많이 쓰인 이름을 고릅니다.
    const best = [...labelCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0];
    return best && best !== g.key ? { ...g, label: best } : g;
  });

  if (opts.groupBy === "month") list.sort((a, b) => b.key.localeCompare(a.key));
  else list.sort(byMetric(metric));

  return { total, groups: list.slice(0, top), otherGroups: Math.max(0, list.length - top) };
}

/** metric 내림차순, 같으면 다른 값, 그래도 같으면 key 순서 (결과가 매번 같게) */
function byMetric(metric: Metric) {
  return (a: StatsGroup, b: StatsGroup) => {
    const [pa, pb, sa, sb] =
      metric === "bytes" ? [a.bytes, b.bytes, a.messages, b.messages] : [a.messages, b.messages, a.bytes, b.bytes];
    return pb - pa || sb - sa || a.key.localeCompare(b.key);
  };
}

function keyOf(m: MessageSummary, groupBy: GroupBy, monthFmt: Intl.DateTimeFormat): { key: string; label?: string } {
  switch (groupBy) {
    case "sender": {
      const addr = m.from.address.toLowerCase() || "(보낸 사람 없음)";
      return { key: addr, label: m.from.name?.trim() || undefined };
    }
    case "domain": {
      const addr = m.from.address.toLowerCase();
      const at = addr.lastIndexOf("@");
      return { key: at >= 0 ? addr.slice(at + 1) : "(도메인 없음)" };
    }
    case "month": {
      const d = new Date(m.date);
      return { key: Number.isNaN(d.getTime()) ? "(날짜 없음)" : monthFmt.format(d).slice(0, 7) };
    }
    case "folder":
      return { key: `${m.account}:${m.folder}` };
    case "account":
      return { key: m.account };
  }
}
