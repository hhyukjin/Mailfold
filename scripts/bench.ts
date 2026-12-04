/**
 * 1단계 성능 측정 (읽기 전용).
 *
 * 메일을 옮기거나 지우거나 읽음 표시를 바꾸지 않습니다. 모든 폴더를 읽기 전용(EXAMINE)으로 엽니다.
 *
 * 실행: npm run bench                 (모든 계정)
 *       npm run bench -- naver1 gmail1 (일부 계정)
 *       BENCH_SAMPLE=2000 npm run bench (header 처리량 측정에 쓰는 메일 수, 기본 1000)
 *
 * 결과: bench-report.json (git 제외). 비밀번호·메일 내용은 들어 있지 않고, 수치와 폴더 이름만 들어 있습니다.
 */
import { writeFileSync } from "node:fs";
import { resolveAccount, type AccountConfig } from "../src/config/accounts.js";
import { FileConfigSource } from "../src/config/source.js";
import { MailService } from "../src/core/mail-service.js";
import { resolveScope } from "../src/core/scope.js";
import { ConnectionPool } from "../src/infra/connection-pool.js";
import { classifyFolders } from "../src/providers/folders.js";
import { createImapClient, explainMailError } from "../src/providers/imap-client.js";
import { ImapProvider } from "../src/providers/imap-provider.js";
import { chunk, toSequenceSet } from "../src/providers/uid-batches.js";

const REPORT_PATH = "bench-report.json";
const SAMPLE = Number(process.env.BENCH_SAMPLE ?? 1000);
const BATCH_SIZES = [100, 250, 500];

let peakRss = 0;
const sampler = setInterval(() => {
  peakRss = Math.max(peakRss, process.memoryUsage().rss);
}, 50);
sampler.unref();

async function timed<T>(fn: () => Promise<T>): Promise<[T, number]> {
  const t = performance.now();
  const r = await fn();
  return [r, Math.round(performance.now() - t)];
}

async function benchImap(account: AccountConfig) {
  const c = createImapClient(account);
  const out: Record<string, unknown> = {};
  try {
    [, out.connectMs] = await timed(() => c.connect());
    const [list, listMs] = await timed(() => c.list());
    out.listFoldersMs = listMs;
    const folders = classifyFolders(list);
    const scope = resolveScope(account.strategy, folders, "default");
    out.scopeFolders = scope;

    const perFolder: Array<Record<string, unknown>> = [];
    let biggest: { folder: string; uids: number[] } | undefined;
    for (const folder of scope) {
      const [lock, openMs] = await timed(() => c.getMailboxLock(folder, { readOnly: true }));
      try {
        const [found, searchMs] = await timed(() => c.search({ all: true }, { uid: true }));
        const uids = Array.isArray(found) ? found : [];
        perFolder.push({ folder, openMs, searchAllMs: searchMs, messages: uids.length });
        if (!biggest || uids.length > biggest.uids.length) biggest = { folder, uids };
      } finally {
        lock.release();
      }
    }
    out.folders = perFolder;
    out.totalMessages = perFolder.reduce((n, f) => n + (f.messages as number), 0);

    // header 처리량: 가장 큰 폴더의 최신 메일 SAMPLE통을 배치 크기별로 가져옵니다.
    if (biggest && biggest.uids.length > 0) {
      const sample = biggest.uids.slice(-SAMPLE);
      const runs: Array<Record<string, unknown>> = [];
      const gmail = account.strategy === "gmail";
      const lock = await c.getMailboxLock(biggest.folder, { readOnly: true });
      try {
        for (const size of BATCH_SIZES) {
          c.stats(true);
          let count = 0;
          const [, ms] = await timed(async () => {
            for (const part of chunk(sample, size)) {
              const q = { uid: true, flags: true, envelope: true, internalDate: true, size: true, ...(gmail ? { labels: true, emailId: true } : {}) };
              for await (const _m of c.fetch(toSequenceSet(part), q, { uid: true })) count++;
            }
          });
          const { received } = c.stats(true);
          runs.push({
            batchSize: size,
            messages: count,
            ms,
            perSecond: ms > 0 ? Math.round((count / ms) * 1000) : null,
            bytesReceived: received,
            bytesPerMessage: count > 0 ? Math.round(received / count) : null,
          });
        }
      } finally {
        lock.release();
      }
      out.headerFetch = { folder: biggest.folder, sample: sample.length, runs };
    }
    out.ok = true;
  } catch (e) {
    out.ok = false;
    out.error = explainMailError(account, e);
  } finally {
    await c.logout().catch(() => c.close());
  }
  return out;
}

/** MailService로 전체 통계(보낸 사람별) 1회: 실제 MCP tool과 같은 경로 */
async function benchStats(accounts: AccountConfig[]) {
  const pool = new ConnectionPool();
  const service = new MailService(accounts.map((a) => new ImapProvider(a, pool)));
  try {
    const [r, ms] = await timed(() => service.stats({ accounts: accounts.map((a) => a.id) }, { groupBy: "sender", top: 10 }));
    return {
      ms,
      matched: r.matched,
      scanned: r.scanned,
      truncated: r.truncated,
      groups: r.groups.length,
      partial: r.partial,
      logins: Object.fromEntries(pool.connectCount),
    };
  } finally {
    await pool.closeAll();
  }
}

async function main() {
  const all = await new FileConfigSource().loadAccounts();
  const names = process.argv.slice(2);
  const accounts = names.length > 0 ? [...new Set(names.map((n) => resolveAccount(all, n)))] : all;
  console.log(`계정 ${accounts.length}개를 측정합니다 (읽기 전용, 표본 ${SAMPLE}통).`);

  const perAccount: Record<string, unknown> = {};
  for (const a of accounts) {
    process.stdout.write(`- ${a.id} ... `);
    const r = await benchImap(a);
    perAccount[a.id] = r;
    console.log(r.ok ? `${r.totalMessages}통, 접속 ${r.connectMs}ms` : `실패: ${r.error}`);
  }

  console.log("- 전체 통계(보낸 사람별, 모든 계정 병렬) ...");
  const stats = await benchStats(accounts);
  console.log(`  ${stats.scanned}통을 ${stats.ms}ms에 집계 (계정별 로그인 ${JSON.stringify(stats.logins)})`);

  const report = {
    generatedAt: new Date().toISOString(),
    node: process.version,
    sample: SAMPLE,
    accounts: perAccount,
    fullStats: stats,
    peakRssMB: Math.round(peakRss / 1024 / 1024),
  };
  writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2));
  console.log(`\n최대 메모리(RSS) ${report.peakRssMB}MB. 결과를 ${REPORT_PATH}에 저장했습니다.`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
