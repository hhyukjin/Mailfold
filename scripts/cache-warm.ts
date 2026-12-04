/**
 * header cache 채우기·측정 (읽기 전용).
 *
 * 실행: npm run cache:warm              (모든 계정)
 *       npm run cache:warm -- naver2
 * 두 번 실행하면 두 번째는 새 메일과 읽음 표시 변화만 반영하므로 훨씬 빨라야 합니다.
 * 이어서 보낸 사람별 전체 통계를 한 번 돌려 걸린 시간을 보여 줍니다.
 */
import { createApp } from "../src/app.js";

async function main() {
  const names = process.argv.slice(2);
  // 바로 다시 맞추도록 cache 유지 시간을 0으로 둡니다.
  const app = await createApp({ provider: { cacheTtlMs: 0 } });
  try {
    const accounts = names.length ? names : undefined;
    let t = Date.now();
    const r = await app.service.warmCache(accounts);
    console.log(`cache 동기화 ${Date.now() - t}ms`);
    for (const a of r.accounts) console.log(`  ${a.account}: header 새로 받음 ${a.added}, flag 갱신 ${a.updated}, 삭제 반영 ${a.removed}, ${a.tookMs}ms`);
    for (const p of r.partial) console.log(`  ${p.account}: 실패 ${p.error}`);

    t = Date.now();
    const s = await app.service.stats(accounts ? { accounts } : {}, { groupBy: "sender", top: 5 });
    console.log(`보낸 사람별 통계 ${Date.now() - t}ms (${s.scanned}통)`);
  } finally {
    await app.close();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
