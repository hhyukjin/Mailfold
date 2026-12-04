/**
 * header 가져오기 방식 비교 + cache 용량 추정 (읽기 전용).
 *
 * 폴더는 readOnly(EXAMINE)로만 열고, 본문은 받지 않습니다. 메일 상태를 바꾸지 않습니다.
 *
 * 실행: npx tsx scripts/bench-headers.ts                (모든 계정)
 *       npx tsx scripts/bench-headers.ts naver1 naver2
 *       BENCH_SAMPLE=500 npx tsx scripts/bench-headers.ts
 * 결과: bench-headers-report.json (git 제외 대상)
 *
 * 비교하는 방식 (같은 표본, 배치 250):
 *   A envelope  : 지금 방식 (ENVELOPE + FLAGS + INTERNALDATE + RFC822.SIZE)
 *   B fields    : BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE)] + FLAGS + INTERNALDATE + RFC822.SIZE
 *   C meta      : FLAGS + INTERNALDATE + RFC822.SIZE 만 (하한선 참고용)
 */
import { writeFileSync } from "node:fs";
import type { FetchQueryObject } from "imapflow";
import { resolveAccount, type AccountConfig } from "../src/config/accounts.js";
import { FileConfigSource } from "../src/config/source.js";
import { resolveScope } from "../src/core/scope.js";
import { classifyFolders } from "../src/providers/folders.js";
import { createImapClient, explainMailError } from "../src/providers/imap-client.js";
import { chunk, toSequenceSet } from "../src/providers/uid-batches.js";

const SAMPLE = Number(process.env.BENCH_SAMPLE ?? 500);
const BATCH = 250;

// B를 먼저 돌려, 서버 쪽 캐시가 데워지는 효과가 B에 유리하게 작용하지 않게 합니다.
const VARIANTS: Record<string, (gmail: boolean) => FetchQueryObject> = {
  B_fields: (g) => ({ uid: true, flags: true, internalDate: true, size: true, headers: ["from", "subject", "date"], ...(g ? { labels: true, emailId: true } : {}) }),
  A_envelope: (g) => ({ uid: true, flags: true, envelope: true, internalDate: true, size: true, ...(g ? { labels: true, emailId: true } : {}) }),
  C_meta: (g) => ({ uid: true, flags: true, internalDate: true, size: true, ...(g ? { emailId: true } : {}) }),
};

/** cache에 저장할 한 행 (header 요약과 같은 정보). 크기 추정용 */
function cacheRow(folder: string, uidValidity: string, m: any) {
  const from = m.envelope?.from?.[0];
  return {
    folder,
    uidValidity,
    uid: m.uid,
    date: m.internalDate ? new Date(m.internalDate).toISOString() : "",
    fromName: from?.name ?? "",
    fromAddress: (from?.address ?? "").toLowerCase(),
    subject: String(m.envelope?.subject ?? "").slice(0, 200),
    size: m.size ?? 0,
    flags: [...(m.flags ?? [])],
    ...(m.labels ? { labels: [...m.labels] } : {}),
    ...(m.emailId ? { gmailMessageId: m.emailId } : {}),
  };
}

async function benchAccount(account: AccountConfig) {
  const c = createImapClient(account);
  const gmail = account.strategy === "gmail";
  const out: Record<string, unknown> = {};
  try {
    await c.connect();
    const folders = classifyFolders(await c.list());
    const scope = resolveScope(account.strategy, folders, "default");

    // 폴더별 메일 수 (cache 대상 전체)
    const counts: Record<string, number> = {};
    let biggest = { folder: "", uids: [] as number[] };
    for (const folder of scope) {
      const lock = await c.getMailboxLock(folder, { readOnly: true });
      try {
        const found = await c.search({ all: true }, { uid: true });
        const uids = Array.isArray(found) ? found : [];
        counts[folder] = uids.length;
        if (uids.length > biggest.uids.length) biggest = { folder, uids };
      } finally {
        lock.release();
      }
    }
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    out.folders = counts;
    out.totalMessages = total;
    if (biggest.uids.length === 0) return { ...out, ok: true };

    const sample = biggest.uids.slice(-SAMPLE);
    const runs: Record<string, unknown> = {};
    let rowBytes = 0;
    let rows = 0;
    const lock = await c.getMailboxLock(biggest.folder, { readOnly: true });
    try {
      const uidValidity = String(c.mailbox ? c.mailbox.uidValidity : 0);
      for (const [name, q] of Object.entries(VARIANTS)) {
        c.stats(true);
        let n = 0;
        const t = performance.now();
        for (const part of chunk(sample, BATCH)) {
          for await (const m of c.fetch(toSequenceSet(part), q(gmail), { uid: true })) {
            n++;
            if (name === "A_envelope") {
              rowBytes += Buffer.byteLength(JSON.stringify(cacheRow(biggest.folder, uidValidity, m)));
              rows++;
            }
          }
        }
        const ms = Math.round(performance.now() - t);
        const { received } = c.stats(true);
        runs[name] = { messages: n, ms, perSecond: ms > 0 ? Math.round((n / ms) * 1000) : null, bytesPerMessage: n ? Math.round(received / n) : null };
      }
    } finally {
      lock.release();
    }
    const avgRow = rows ? Math.round(rowBytes / rows) : 0;
    out.sample = { folder: biggest.folder, messages: sample.length, batch: BATCH };
    out.runs = runs;
    // SQLite는 색인·페이지 여유 공간 때문에 JSON 크기의 약 1.5~2배로 봅니다 (추정).
    out.cacheEstimate = {
      avgRowBytesJson: avgRow,
      totalJsonMB: +((avgRow * total) / 1024 / 1024).toFixed(2),
      sqliteMBRange: [+((avgRow * total * 1.5) / 1024 / 1024).toFixed(2), +((avgRow * total * 2) / 1024 / 1024).toFixed(2)],
    };
    out.ok = true;
  } catch (e) {
    out.ok = false;
    out.error = explainMailError(account, e);
  } finally {
    await c.logout().catch(() => c.close());
  }
  return out;
}

async function main() {
  const all = await new FileConfigSource().loadAccounts();
  const names = process.argv.slice(2);
  const accounts = names.length ? [...new Set(names.map((n) => resolveAccount(all, n)))] : all;
  console.log(`계정 ${accounts.length}개, 표본 ${SAMPLE}통, 배치 ${BATCH} (읽기 전용)`);
  const report: Record<string, unknown> = {};
  for (const a of accounts) {
    process.stdout.write(`- ${a.id} ... `);
    const r = (await benchAccount(a)) as any;
    report[a.id] = r;
    if (!r.ok) console.log(`실패: ${r.error}`);
    else
      console.log(
        Object.entries(r.runs ?? {})
          .map(([k, v]: [string, any]) => `${k} ${v.perSecond}/s ${v.bytesPerMessage}B`)
          .join(" | ") + ` | cache 추정 ${r.cacheEstimate?.totalJsonMB}MB(JSON)`,
      );
  }
  const totalJson = Object.values(report).reduce((n: number, r: any) => n + (r.cacheEstimate?.totalJsonMB ?? 0), 0);
  writeFileSync("bench-headers-report.json", JSON.stringify({ generatedAt: new Date().toISOString(), sample: SAMPLE, accounts: report, totalCacheJsonMB: +totalJson.toFixed(2) }, null, 2));
  console.log(`\n전체 cache 추정 ${totalJson.toFixed(2)}MB (JSON 기준). bench-headers-report.json에 저장했습니다.`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
