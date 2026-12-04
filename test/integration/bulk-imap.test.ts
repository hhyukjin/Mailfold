/**
 * plan → apply → undo 왕복을 가짜 IMAP 서버(hoodiecrow)로 검증합니다. 실제 계정은 쓰지 않습니다.
 * 되돌린 뒤 서버 상태(폴더별 제목·표시)가 처음과 같아야 합니다. docs/architecture.md §10.2
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ImapFlow } from "imapflow";
import { afterEach, describe, expect, it } from "vitest";
import type { AccountConfig } from "../../src/config/accounts.js";
import { BulkService } from "../../src/core/bulk.js";
import { MailService } from "../../src/core/mail-service.js";
import { ConnectionPool } from "../../src/infra/connection-pool.js";
import { JsonlAuditLog } from "../../src/infra/jsonl-audit.js";
import { ImapProvider } from "../../src/providers/imap-provider.js";
import { gmailLikeStorage, naverLikeStorage, startFakeImap, testAccount, TEST_PASS, TEST_USER, type FakeImap } from "../support/fake-servers.js";

let imap: FakeImap | undefined;
let pool: ConnectionPool | undefined;
let dir: string | undefined;
afterEach(async () => {
  await pool?.closeAll();
  await imap?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
  imap = pool = dir = undefined;
});

const PLUGINS = ["ID", "UIDPLUS", "MOVE", "SPECIAL-USE", "LIST-STATUS"];
const NOW = Date.parse("2026-12-05T00:00:00Z");

async function setup(kind: "gmail" | "naver") {
  imap = await startFakeImap(kind === "gmail" ? gmailLikeStorage() : naverLikeStorage(), PLUGINS);
  pool = new ConnectionPool();
  dir = mkdtempSync(join(tmpdir(), "mf-audit-"));
  const account = testAccount(kind === "gmail" ? "gmail1" : "naver1", kind, imap.port, 1);
  const service = new MailService([new ImapProvider(account, pool)]);
  const auditPath = join(dir, "audit.jsonl");
  const bulk = new BulkService(service, { audit: new JsonlAuditLog(auditPath), now: () => NOW });
  return { account, service, bulk, auditPath };
}

/** 서버 상태 (테스트 쪽 별도 연결, Mailfold 코드가 아님). \Recent는 서버가 세션마다 붙이는 표시라 뺍니다. */
async function state(account: AccountConfig, folders: string[]) {
  const c = new ImapFlow({ host: "127.0.0.1", port: account.imap.port, secure: true, auth: { user: TEST_USER, pass: TEST_PASS }, logger: false, tls: { rejectUnauthorized: false } });
  await c.connect();
  const out: Record<string, string[]> = {};
  try {
    for (const f of folders) {
      const rows: string[] = [];
      const lock = await c.getMailboxLock(f, { readOnly: true });
      try {
        for await (const m of c.fetch("1:*", { uid: true, flags: true, envelope: true })) rows.push(`${m.envelope?.subject}|${[...(m.flags ?? [])].filter((f) => f !== "\\Recent").sort().join(",")}`);
      } catch {
        // 빈 폴더
      } finally {
        lock.release();
      }
      out[f] = rows.sort();
    }
  } finally {
    await c.logout();
  }
  return out;
}

describe("plan → apply → undo (가짜 IMAP 서버)", () => {
  it("Gmail 형태: 휴지통으로 옮겼다가 되돌리면 처음과 같다", async () => {
    const { account, bulk, auditPath } = await setup("gmail");
    const folders = ["INBOX", "[Gmail]/Trash"];
    const before = await state(account, folders);
    const plan = await bulk.plan({ action: "trash", filter: { accounts: ["gmail1"], folders: ["INBOX"] } });
    expect(plan.totals.messages).toBe(2);
    const job = await bulk.apply(plan.id, plan.fingerprint);
    expect(job).toMatchObject({ status: "done", progress: { done: 2 } });
    const mid = await state(account, folders);
    expect(mid.INBOX).toEqual([]);
    expect(mid["[Gmail]/Trash"]).toHaveLength(2);

    const undo = await bulk.undo(job.id);
    expect(undo).toMatchObject({ status: "done", progress: { total: 2, done: 2 } });
    expect(await state(account, folders)).toEqual(before);

    // audit 파일: 한 줄 = 한 배치, 제목 같은 메일 내용은 남기지 않음
    const lines = readFileSync(auditPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.map((l) => [l.jobId, l.kind, l.ok])).toEqual([
      [job.id, "move", true],
      [undo.id, "move", true],
    ]);
    expect(lines[0].to.uidMap).toHaveLength(2);
    expect(readFileSync(auditPath, "utf8")).not.toContain("Weekly");
  });

  it("네이버 형태: 폴더 이동, 읽음·별표 표시를 되돌리면 처음과 같다", async () => {
    const { account, bulk } = await setup("naver");
    const folders = ["INBOX", "업무"];
    const before = await state(account, folders);

    for (const [action, extra] of [
      ["move", { destination: "업무" }],
      ["mark_read", {}],
      ["mark_unread", {}],
      ["flag", {}],
    ] as const) {
      const plan = await bulk.plan({ action, filter: { accounts: ["naver1"], folders: ["INBOX"] }, ...extra });
      const job = await bulk.apply(plan.id, plan.fingerprint);
      expect(job.status).toBe("done");
      expect(await state(account, folders)).not.toEqual(before);
      const undo = await bulk.undo(job.id);
      expect(undo.status).toBe("done");
      expect(await state(account, folders)).toEqual(before);
    }
  });
});
