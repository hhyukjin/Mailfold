/**
 * 쪽 넘김(cursor) 회귀 테스트: 날짜는 예전인데 UID가 새로 큰 메일(휴지통에서 받은편지함으로 되돌린 메일 등)이 있어도
 * 끝까지 넘기면 중복·누락이 0통이어야 합니다. 가짜 IMAP 서버(hoodiecrow) 두 개 = 계정 두 개, 폴더 여러 개.
 */
import { afterEach, describe, expect, it } from "vitest";
import { MailService } from "../../src/core/mail-service.js";
import { ConnectionPool } from "../../src/infra/connection-pool.js";
import { ImapProvider } from "../../src/providers/imap-provider.js";
import { plainMessage, startFakeImap, testAccount, utf7, type FakeImap } from "../support/fake-servers.js";

const PLUGINS = ["ID", "UIDPLUS", "MOVE", "SPECIAL-USE", "LIST-STATUS"];
let servers: FakeImap[] = [];
let pool: ConnectionPool | undefined;
afterEach(async () => {
  await pool?.closeAll();
  await Promise.all(servers.map((s) => s.close()));
  servers = [];
  pool = undefined;
});

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** day번째 날(2026-01-01 기준) 09:00 KST의 IMAP INTERNALDATE */
function internaldate(day: number) {
  const d = new Date(Date.UTC(2026, 0, 1 + day));
  return `${String(d.getUTCDate()).padStart(2, "0")}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()} 09:00:00 +0900`;
}
/** days 순서대로 APPEND한 것처럼 UID가 1, 2, 3…으로 붙습니다. */
function messages(tag: string, days: number[]) {
  return days.map((day, i) => ({
    raw: plainMessage({ from: `${tag}@x.com`, to: "me@test", subject: `${tag} ${i} (day ${day})`, body: "본문", messageId: `${tag}-${i}@x` }),
    flags: [],
    internaldate: internaldate(day),
  }));
}
// 마지막 몇 통은 날짜가 예전인데 UID가 가장 큼 (휴지통에서 되돌린 메일)
const ascending = (n: number, start: number, step: number) => Array.from({ length: n }, (_, i) => start + i * step);

async function setup() {
  const a = await startFakeImap(
    {
      INBOX: { messages: messages("a-in", [...ascending(12, 10, 10), 5, 15, 55, 3]) },
      "": { separator: "/", folders: { [utf7("프로모션")]: { messages: messages("a-promo", [...ascending(8, 12, 13), 1, 60]) } } },
    },
    PLUGINS,
  );
  const b = await startFakeImap(
    {
      INBOX: { messages: messages("b-in", [...ascending(10, 11, 11), 2, 44, 100, 0, 7]) },
      "": { separator: "/", folders: { [utf7("업무")]: { messages: messages("b-work", ascending(6, 20, 15)) } } },
    },
    PLUGINS,
  );
  servers = [a, b];
  pool = new ConnectionPool();
  const service = new MailService([
    new ImapProvider(testAccount("naver1", "naver", a.port, 1), pool),
    new ImapProvider(testAccount("naver2", "naver", b.port, 1), pool),
  ]);
  return service;
}

async function pageAll(service: MailService, filter: object, limit: number) {
  const ids: string[] = [];
  let cursor: string | undefined;
  let total = 0;
  for (let i = 0; i < 100; i++) {
    const r = await service.search(filter, { limit, ...(cursor ? { cursor } : {}) });
    total = r.total;
    ids.push(...r.items.map((m) => m.id));
    cursor = r.nextCursor;
    if (!cursor) break;
  }
  return { ids, total };
}

describe("검색 쪽 넘김: 예전 날짜 + 큰 UID 메일이 있어도 중복·누락 없음", () => {
  it("모든 계정의 받은편지함 (웹 UI 첫 화면)", async () => {
    const service = await setup();
    for (const limit of [3, 5, 7]) {
      const { ids, total } = await pageAll(service, { folders: ["INBOX"] }, limit);
      expect(total).toBe(16 + 15);
      expect(ids.length).toBe(total);
      expect(new Set(ids).size).toBe(total);
    }
  });

  it("기본 범위 (여러 계정 × 여러 폴더), 오래된 순서도", async () => {
    const service = await setup();
    const { ids, total } = await pageAll(service, {}, 4);
    expect(total).toBe(16 + 10 + 15 + 6);
    expect(new Set(ids).size).toBe(total);
    expect(ids.length).toBe(total);
    const asc: string[] = [];
    let cursor: string | undefined;
    do {
      const r = await service.search({}, { limit: 6, order: "date_asc", ...(cursor ? { cursor } : {}) });
      asc.push(...r.items.map((m) => m.id));
      cursor = r.nextCursor;
    } while (cursor);
    expect(new Set(asc).size).toBe(total);
    expect(asc.length).toBe(total);
  });

  it("한 번에 읽은 것과 쪽으로 나눠 읽은 것이 같은 메일들", async () => {
    const service = await setup();
    const one = (await service.search({ folders: ["INBOX"] }, { limit: 31 })).items.map((m) => m.id).sort();
    const paged = (await pageAll(service, { folders: ["INBOX"] }, 4)).ids.sort();
    expect(paged).toEqual(one);
  });
});
