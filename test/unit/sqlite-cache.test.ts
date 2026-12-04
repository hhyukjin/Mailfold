import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CachedRow } from "../../src/core/ports.js";
import { SqliteSummaryCache } from "../../src/infra/sqlite-cache.js";

const row = (uid: number, p: Partial<CachedRow> = {}): CachedRow => ({
  uid,
  date: "2026-11-01T00:00:00.000Z",
  fromAddress: `a${uid}@x.com`,
  subject: `제목 ${uid}`,
  size: 100 + uid,
  flags: [],
  ...p,
});

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

describe("SQLite header cache", () => {
  it("저장·조회·flag 갱신·삭제", () => {
    const c = new SqliteSummaryCache(":memory:");
    c.resetFolder("naver1", "INBOX", "7");
    c.upsert("naver1", "INBOX", [row(1, { fromName: "쿠팡", labels: ["\\Inbox"], gmailMessageId: "99" }), row(2), row(3)]);
    expect(c.cachedUids("naver1", "INBOX")).toEqual([1, 2, 3]);
    expect(c.get("naver1", "INBOX", [1])[0]).toEqual(row(1, { fromName: "쿠팡", labels: ["\\Inbox"], gmailMessageId: "99" }));

    c.updateFlags("naver1", "INBOX", [{ uid: 2, flags: ["\\Seen"] }]);
    expect(c.get("naver1", "INBOX", [2])[0]!.flags).toEqual(["\\Seen"]);

    c.remove("naver1", "INBOX", [3]);
    expect(c.cachedUids("naver1", "INBOX")).toEqual([1, 2]);
    c.close();
  });

  it("계정·폴더끼리 섞이지 않는다", () => {
    const c = new SqliteSummaryCache(":memory:");
    c.resetFolder("naver1", "INBOX", "1");
    c.resetFolder("naver2", "INBOX", "1");
    c.upsert("naver1", "INBOX", [row(1)]);
    expect(c.cachedUids("naver2", "INBOX")).toEqual([]);
    expect(c.get("naver2", "INBOX", [1])).toEqual([]);
  });

  it("UIDVALIDITY가 바뀌면 그 폴더만 비우고 동기화 시각도 지운다", () => {
    const c = new SqliteSummaryCache(":memory:");
    c.resetFolder("naver1", "INBOX", "1");
    c.resetFolder("naver1", "SNS", "1");
    c.upsert("naver1", "INBOX", [row(1)]);
    c.upsert("naver1", "SNS", [row(1)]);
    c.markSynced("naver1", "INBOX", 1000);
    expect(c.folderState("naver1", "INBOX")).toEqual({ uidValidity: "1", syncedAt: 1000 });
    c.resetFolder("naver1", "INBOX", "2");
    expect(c.folderState("naver1", "INBOX")).toEqual({ uidValidity: "2" });
    expect(c.cachedUids("naver1", "INBOX")).toEqual([]);
    expect(c.cachedUids("naver1", "SNS")).toEqual([1]);
  });

  it("많은 UID도 나눠서 조회한다 (SQLite 변수 제한)", () => {
    const c = new SqliteSummaryCache(":memory:");
    c.resetFolder("n", "INBOX", "1");
    const rows = Array.from({ length: 1500 }, (_, i) => row(i + 1));
    c.upsert("n", "INBOX", rows);
    expect(c.get("n", "INBOX", rows.map((r) => r.uid))).toHaveLength(1500);
  });

  it("파일로 저장되고 다시 열면 그대로 있다 (폴더도 만들어 준다)", () => {
    dir = mkdtempSync(join(tmpdir(), "mf-cache-"));
    const path = join(dir, "sub", "cache.sqlite");
    const c1 = new SqliteSummaryCache(path);
    c1.resetFolder("n", "INBOX", "1");
    c1.upsert("n", "INBOX", [row(5)]);
    c1.close();
    const c2 = new SqliteSummaryCache(path);
    expect(c2.cachedUids("n", "INBOX")).toEqual([5]);
    c2.close();
  });
});
