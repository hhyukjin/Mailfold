/**
 * 대량 정리 plan → apply → undo (core/bulk.ts). 메모리 provider로 규칙을 빠르게 검증합니다.
 * docs/architecture.md §7, §10.2
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BulkService, MemoryAuditLog, PLAN_TTL_MS } from "../../src/core/bulk.js";
import { MailfoldError } from "../../src/core/errors.js";
import { MailService } from "../../src/core/mail-service.js";
import { JsonlAuditLog } from "../../src/infra/jsonl-audit.js";
import { account, makeMessages, MemoryProvider, type MemMessage } from "../support/memory-provider.js";

const NOW = Date.parse("2026-12-05T00:00:00Z");

function setup(opts: { naverInbox?: MemMessage[]; naverTrash?: { messages: MemMessage[]; visible?: number; visibleOldest?: boolean }; batchSize?: number; waitMs?: number; audit?: MemoryAuditLog } = {}) {
  const naver = new MemoryProvider(account("naver1", "imap"), {
    INBOX: {
      role: "inbox",
      messages:
        opts.naverInbox ??
        makeMessages(12, (i) => ({
          from: i < 8 ? "ad@aliexpress.com" : "friend@x.com",
          unread: i % 2 === 0,
          flagged: i === 1,
          ...(i === 7 ? { date: "2026-12-03T00:00:00.000Z" } : {}),
        })),
    },
    업무: { messages: [] },
    "Deleted Messages": { role: "trash", messages: [], ...opts.naverTrash },
  });
  const gmail = new MemoryProvider(account("gmail2", "gmail"), {
    INBOX: { role: "inbox", messages: makeMessages(3, (i) => ({ uid: 10 + i, from: "teacher@classroom.google.com", gmailMessageId: `g${i}`, ...(i === 2 ? { labels: ["\\Important"] } : {}) })) },
    "[Gmail]/전체보관함": {
      role: "all",
      messages: makeMessages(6, (i) => ({ uid: 20 + i, from: "teacher@classroom.google.com", gmailMessageId: `g${i}`, ...(i === 2 ? { labels: ["\\Important"] } : {}) })),
    },
    수업: { messages: [] },
    "[Gmail]/휴지통": { role: "trash", messages: [] },
  });
  const now = { t: NOW };
  const audit = opts.audit ?? new MemoryAuditLog();
  const service = new MailService([naver, gmail], { audit });
  const bulk = new BulkService(service, { audit, now: () => now.t, batchSize: opts.batchSize, waitMs: opts.waitMs });
  return { naver, gmail, service, bulk, audit, now };
}

const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return (e as MailfoldError).code;
  }
  return "OK";
};
const writes = (p: MemoryProvider) => p.calls.filter((c) => /^(move|trash|flags|copy|create):/.test(c));
const snapshot = (p: MemoryProvider) => JSON.stringify((p as unknown as { folders: unknown }).folders);
const subjects = async (p: MemoryProvider, folder: string) => {
  const r = await p.search(folder, {});
  return (await p.fetchSummaries(folder, r.uidValidity, r.uids)).map((m) => `${m.subject}|${m.unread}|${m.flagged}`).sort();
};

describe("plan_bulk_action (D)", () => {
  it("조건이 없으면 거부", async () => {
    const { bulk } = setup();
    expect(await code(bulk.plan({ action: "mark_read", filter: {} }))).toBe("VALIDATION");
    expect(await code(bulk.plan({ action: "mark_read", filter: { accounts: ["naver1"] } }))).toBe("VALIDATION");
  });

  it("별표·최근 7일·Gmail 중요는 기본 제외하고 이유별 수를 보고", async () => {
    const { bulk, naver } = setup();
    const p = await bulk.plan({ action: "mark_read", filter: { accounts: ["naver1"], fromDomain: ["aliexpress.com"] } });
    expect(p.totals.messages).toBe(6);
    expect(p.excluded).toEqual({ total: 2, reasons: { flagged: 1, recent: 1 } });
    expect(p.byFolder).toEqual([{ account: "naver1", folder: "INBOX", messages: 6 }]);
    expect(p.topSenders[0]).toMatchObject({ address: "ad@aliexpress.com", messages: 6 });
    expect(p.samples.length).toBe(6);
    expect(p.fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(p.id).toMatch(/^pln_/);
    expect(writes(naver)).toEqual([]);

    const all = await bulk.plan({ action: "mark_read", filter: { accounts: ["naver1"], fromDomain: ["aliexpress.com"] }, includeProtected: true });
    expect(all.totals.messages).toBe(8);

    const g = await bulk.plan({ action: "trash", filter: { accounts: ["gmail2"], from: ["classroom"] } });
    expect(g.excluded.reasons).toEqual({ important: 1 });
    expect(g.totals.messages).toBe(5);
  });

  it("네이버 휴지통: 8,000통(IMAP 5,000)이어도 계획하고 안내를 붙임, 한 계획 1,000통 초과는 거부 (§6.3.3)", async () => {
    const full = setup({ naverTrash: { messages: makeMessages(8000, (i) => ({ uid: 1000 + i })), visible: 5000 } });
    const f = { accounts: ["naver1"], fromDomain: ["aliexpress.com"] };
    const p = await full.bulk.plan({ action: "trash", filter: f });
    expect(p.totals.messages).toBe(6);
    expect(p.warnings.join(" ")).toContain("웹에서만 복원");
    const many = setup({ naverInbox: makeMessages(1001, () => ({ from: "ad@aliexpress.com", date: "2025-01-01T00:00:00.000Z" })) });
    const err = await many.bulk.plan({ action: "trash", filter: f }).catch((e: MailfoldError) => e);
    expect(err).toMatchObject({ code: "VALIDATION" });
    expect((err as MailfoldError).message).toContain("1,000통까지만");
    const ok = setup({ naverInbox: makeMessages(1000, () => ({ from: "ad@aliexpress.com", date: "2025-01-01T00:00:00.000Z" })) });
    expect(await code(ok.bulk.plan({ action: "trash", filter: f }))).toBe("OK");
  });

  it("네이버 휴지통 apply: 휴지통이 5,000통이어도 옮기고 새 메일은 보여서 되돌릴 수 있다", async () => {
    const { bulk, naver } = setup({ naverTrash: { messages: makeMessages(5000, (i) => ({ uid: 1000 + i })), visible: 5000 } });
    const p = await bulk.plan({ action: "trash", filter: { accounts: ["naver1"], fromDomain: ["aliexpress.com"] } });
    const job = await bulk.apply(p.id, p.fingerprint);
    expect(job).toMatchObject({ status: "done", progress: { done: 6, failed: 0 } });
    expect(job.notes.join(" ")).toContain("웹에서만 복원");
    const undo = await bulk.undo(job.id);
    expect(undo.progress).toMatchObject({ done: 6, skipped: 0 });
    expect((await subjects(naver, "INBOX")).length).toBe(12);
  });

  it("네이버 휴지통에 넣은 뒤 5,000통이 더 들어와 밀려나면 undo는 건너뛰고 웹 복원 안내", async () => {
    const { bulk, naver } = setup({ naverTrash: { messages: makeMessages(4990, (i) => ({ uid: 1000 + i })), visible: 5000 } });
    const p = await bulk.plan({ action: "trash", filter: { accounts: ["naver1"], fromDomain: ["aliexpress.com"] } });
    const job = await bulk.apply(p.id, p.fingerprint);
    const trash = (naver as unknown as { folders: Record<string, { messages: MemMessage[] }> }).folders["Deleted Messages"]!;
    trash.messages.push(...makeMessages(5000, (i) => ({ uid: 90000 + i })));
    const undo = await bulk.undo(job.id);
    expect(undo.progress).toMatchObject({ done: 0, skipped: 6 });
    expect(undo.notes.join(" ")).toContain("웹에서만 복원");
  });

  it("move도 같은 규칙: 옮길 폴더가 4,900통 이상이면 거부", async () => {
    const { bulk, naver } = setup();
    (naver as unknown as { folders: Record<string, { messages: MemMessage[] }> }).folders["업무"]!.messages = makeMessages(4900, (i) => ({ uid: 1000 + i }));
    expect(await code(bulk.plan({ action: "move", destination: "업무", filter: { accounts: ["naver1"], fromDomain: ["aliexpress.com"] } }))).toBe("VALIDATION");
  });

  it("5,000통 초과는 거부", async () => {
    const { bulk } = setup({ naverInbox: makeMessages(5001, () => ({ from: "ad@aliexpress.com", date: "2025-01-01T00:00:00.000Z" })) });
    expect(await code(bulk.plan({ action: "mark_read", filter: { accounts: ["naver1"], fromDomain: ["aliexpress.com"] } }))).toBe("VALIDATION");
  });

  it("Gmail 보관은 받은편지함 메일만 대상", async () => {
    const { bulk } = setup();
    const p = await bulk.plan({ action: "archive", filter: { accounts: ["gmail2"], from: ["classroom"] } });
    expect(p.byFolder).toEqual([{ account: "gmail2", folder: "INBOX", messages: 2 }]);
  });

  it("move: 없는 폴더, 휴지통 지정은 거부", async () => {
    const { bulk } = setup();
    const f = { accounts: ["naver1"], fromDomain: ["aliexpress.com"] };
    expect(await code(bulk.plan({ action: "move", filter: f }))).toBe("VALIDATION");
    expect(await code(bulk.plan({ action: "move", filter: f, destination: "없는폴더" }))).toBe("NOT_FOUND");
    expect(await code(bulk.plan({ action: "move", filter: f, destination: "Deleted Messages" }))).toBe("VALIDATION");
  });
});

describe("apply_plan, get_job (E)", () => {
  it("plan 뒤에 온 메일은 처리하지 않는다 (snapshot)", async () => {
    const { bulk, naver } = setup();
    const p = await bulk.plan({ action: "mark_read", filter: { accounts: ["naver1"], fromDomain: ["aliexpress.com"] } });
    const inbox = (naver as unknown as { folders: Record<string, { messages: MemMessage[] }> }).folders.INBOX!;
    inbox.messages.push({ uid: 99, date: "2026-11-01T00:00:00.000Z", from: "ad@aliexpress.com", subject: "새 광고", unread: true });
    const job = await bulk.apply(p.id, p.fingerprint);
    expect(job.status).toBe("done");
    expect(job.progress).toEqual({ total: 6, done: 6, skipped: 0, failed: 0 });
    expect(inbox.messages.find((m) => m.uid === 99)!.unread).toBe(true);
  });

  it("fingerprint가 다르면 거부하고 아무것도 쓰지 않는다", async () => {
    const { bulk, naver } = setup();
    const p = await bulk.plan({ action: "mark_read", filter: { accounts: ["naver1"], fromDomain: ["aliexpress.com"] } });
    expect(await code(bulk.apply(p.id, "0000000000000000"))).toBe("VALIDATION");
    expect(writes(naver)).toEqual([]);
    expect(bulk.getPlan(p.id).status).toBe("previewed");
  });

  it("만료된 plan, 두 번째 apply는 거부", async () => {
    const { bulk, now } = setup();
    const f = { accounts: ["naver1"], fromDomain: ["aliexpress.com"] };
    const p1 = await bulk.plan({ action: "mark_read", filter: f });
    now.t += PLAN_TTL_MS + 1;
    expect(await code(bulk.apply(p1.id, p1.fingerprint))).toBe("VALIDATION");
    const p2 = await bulk.plan({ action: "mark_read", filter: f });
    await bulk.apply(p2.id, p2.fingerprint);
    expect(await code(bulk.apply(p2.id, p2.fingerprint))).toBe("VALIDATION");
  });

  it("그 사이 사라진 메일은 건너뛰고 수를 알려 준다", async () => {
    const { bulk, service } = setup();
    const p = await bulk.plan({ action: "trash", filter: { accounts: ["gmail2"], from: ["classroom"] } });
    const [first] = (await service.search({ accounts: ["gmail2"], from: ["classroom"] }, { limit: 1 })).items;
    await service.updateMessages([first!.id], "move", { destination: "수업" }); // 전체보관함 → label만 붙음 (그대로 남음)
    const inboxId = (await service.search({ accounts: ["gmail2"], scope: "inbox" }, { limit: 1, order: "date_asc" })).items[0]!.id;
    await service.updateMessages([inboxId], "mark_read");
    // 전체보관함의 g0을 다른 곳으로 옮겨 snapshot에서 사라지게 만듭니다.
    const g0 = (await service.search({ accounts: ["gmail2"] }, { limit: 10, order: "date_asc" })).items[0]!;
    await service.updateMessages([g0.id], "trash");
    const job = await bulk.apply(p.id, p.fingerprint);
    expect(job.progress).toMatchObject({ total: 5, done: 4, skipped: 1, failed: 0 });
    expect(job.notes[0]).toContain("1통은 이미 없어서");
  });

  it("500개(여기서는 2개)씩 배치로 처리하고 배치마다 audit을 남긴다", async () => {
    const { bulk, audit } = setup({ batchSize: 2 });
    const p = await bulk.plan({ action: "mark_read", filter: { accounts: ["naver1"], fromDomain: ["aliexpress.com"] } });
    const job = await bulk.apply(p.id, p.fingerprint);
    const entries = audit.byJob(job.id);
    expect(entries).toHaveLength(3);
    expect(entries.every((e) => e.ok && e.kind === "flags" && e.planId === p.id)).toBe(true);
    // 원래 안 읽음이었던 메일만 '바뀐 것'으로 기록 (undo 대상)
    expect(entries.flatMap((e) => e.flags!.changed).length).toBe(4);
  });

  it("오래 걸리면 running과 jobId를 먼저 돌려주고, get_job으로 확인", async () => {
    const { bulk, naver } = setup({ waitMs: 5 });
    const orig = naver.setFlags.bind(naver);
    naver.setFlags = async (...a) => {
      await new Promise((r) => setTimeout(r, 50));
      return orig(...a);
    };
    const p = await bulk.plan({ action: "mark_read", filter: { accounts: ["naver1"], fromDomain: ["aliexpress.com"] } });
    const job = await bulk.apply(p.id, p.fingerprint);
    expect(job.status).toBe("running");
    // 같은 계정에 두 번째 작업은 거부
    const p2 = await bulk.plan({ action: "flag", filter: { accounts: ["naver1"], from: ["friend"] } });
    expect(await code(bulk.apply(p2.id, p2.fingerprint))).toBe("VALIDATION");
    expect((await bulk.settle(job.id)).status).toBe("done");
    expect(bulk.getJob(job.id).progress.done).toBe(6);
  });

  it("한 계정이 실패해도 다른 계정은 처리하고 partial", async () => {
    const { bulk, gmail } = setup();
    const p = await bulk.plan({ action: "mark_read", filter: { from: ["aliexpress", "classroom"] } });
    gmail.failWith = new MailfoldError("CONNECTION", "연결 끊김", { retryable: true });
    const job = await bulk.apply(p.id, p.fingerprint);
    expect(job.status).toBe("partial");
    expect(job.progress.done).toBe(6);
    expect(job.progress.failed).toBe(5);
    expect(job.errors[0]).toMatchObject({ account: "gmail2", message: expect.stringContaining("연결 끊김") });
  });
});

describe("undo_job (F)", () => {
  it("Gmail 휴지통 이동 → 되돌리면 기록 없이 받은편지함으로 (§7.5 B)", async () => {
    const { bulk, gmail, audit } = setup();
    const p = await bulk.plan({ action: "trash", filter: { accounts: ["gmail2"], from: ["classroom"] } });
    const job = await bulk.apply(p.id, p.fingerprint);
    expect((await subjects(gmail, "[Gmail]/휴지통")).length).toBe(5);
    expect(Object.keys(audit.byJob(job.id)[0]!)).not.toContain("labels"); // 이전 label·위치 기록 없음
    const undo = await bulk.undo(job.id);
    expect(undo).toMatchObject({ kind: "undo", status: "done", undoOf: job.id, progress: { total: 5, done: 5, skipped: 0, failed: 0 } });
    expect(await subjects(gmail, "[Gmail]/휴지통")).toEqual([]);
    expect(gmail.calls).toContain("move:[Gmail]/휴지통->INBOX:5");
    expect(gmail.calls.some((c) => c.startsWith("copy:"))).toBe(false);
    expect(undo.notes.join(" ")).toContain("받은편지함으로");
    expect(bulk.getJob(job.id).undoneBy).toBe(undo.id);
    expect(await code(bulk.undo(job.id))).toBe("VALIDATION");
  });
  it("네이버 다른 폴더에서 휴지통으로 → 되돌리면 원래 폴더가 아니라 받은편지함으로", async () => {
    const { service, bulk, naver } = setup();
    const [id] = (await service.search({ accounts: ["naver1"], fromDomain: ["aliexpress.com"] }, { limit: 1 })).items.map((m) => m.id);
    const moved = await service.updateMessages([id!], "move", { destination: "업무" });
    const t = await service.updateMessages([moved.moved![0]!.newId!], "trash");
    await bulk.undo(t.jobId!);
    expect(await subjects(naver, "업무")).toEqual([]);
    expect(naver.calls).toContain("move:Deleted Messages->INBOX:1");
  });
  it("읽음 처리 → 되돌리면 원래 안 읽음이던 것만 다시 안 읽음", async () => {
    const { bulk, naver } = setup();
    const before = snapshot(naver);
    const p = await bulk.plan({ action: "mark_read", filter: { accounts: ["naver1"], fromDomain: ["aliexpress.com"] } });
    const job = await bulk.apply(p.id, p.fingerprint);
    expect(snapshot(naver)).not.toEqual(before);
    await bulk.undo(job.id);
    expect(snapshot(naver)).toEqual(before);
  });

  it("네이버 폴더 이동, 네이버 보관(읽음) 왕복", async () => {
    const { bulk, naver } = setup();
    const before = snapshot(naver);
    const p = await bulk.plan({ action: "move", destination: "업무", filter: { accounts: ["naver1"], fromDomain: ["aliexpress.com"] } });
    const job = await bulk.apply(p.id, p.fingerprint);
    expect((await subjects(naver, "업무")).length).toBe(6);
    await bulk.undo(job.id);
    expect(await subjects(naver, "업무")).toEqual([]);
    expect(await subjects(naver, "INBOX")).toEqual(JSON.parse(before).INBOX.messages.map((m: MemMessage) => `${m.subject}|${m.unread ?? false}|${m.flagged ?? false}`).sort());

    const a = await bulk.plan({ action: "archive", filter: { accounts: ["naver1"], fromDomain: ["aliexpress.com"] } });
    const aj = await bulk.apply(a.id, a.fingerprint);
    expect(writes(naver).some((c) => c.startsWith("flags:"))).toBe(true);
    await bulk.undo(aj.id);
    expect((await subjects(naver, "INBOX")).filter((s) => s.includes("|true|")).length).toBe(6);
  });

  it("Gmail 보관(INBOX → 전체보관함) 왕복: 되돌리면 INBOX에 다시 보인다", async () => {
    const { bulk, gmail } = setup();
    const p = await bulk.plan({ action: "archive", filter: { accounts: ["gmail2"], from: ["classroom"] } });
    const job = await bulk.apply(p.id, p.fingerprint);
    expect((await subjects(gmail, "INBOX")).length).toBe(1); // 중요 메일만 남음
    expect((await subjects(gmail, "[Gmail]/전체보관함")).length).toBe(6); // 전체보관함은 그대로
    await bulk.undo(job.id);
    expect((await subjects(gmail, "INBOX")).length).toBe(3);
    expect(gmail.calls).toContain("copy:[Gmail]/전체보관함->INBOX:2");
  });

  it("Gmail 전체보관함 → label 폴더: 옮기지 않고 label만, 되돌리면 label 폴더가 빈다", async () => {
    const { bulk, gmail } = setup();
    const p = await bulk.plan({ action: "move", destination: "수업", filter: { accounts: ["gmail2"], from: ["classroom"] } });
    expect(p.warnings.join(" ")).toContain("label만");
    const job = await bulk.apply(p.id, p.fingerprint);
    expect((await subjects(gmail, "수업")).length).toBe(5);
    expect((await subjects(gmail, "[Gmail]/전체보관함")).length).toBe(6);
    await bulk.undo(job.id);
    expect(await subjects(gmail, "수업")).toEqual([]);
    expect((await subjects(gmail, "[Gmail]/전체보관함")).length).toBe(6);
  });

  it("그 사이 다시 옮겨진 메일은 되돌리지 못하고 수를 알려 준다", async () => {
    const { bulk, naver, service } = setup();
    const p = await bulk.plan({ action: "move", destination: "업무", filter: { accounts: ["naver1"], fromDomain: ["aliexpress.com"] } });
    const job = await bulk.apply(p.id, p.fingerprint);
    const [one] = (await service.search({ accounts: ["naver1"], folders: ["업무"] }, { limit: 1 })).items;
    await service.updateMessages([one!.id], "move", { destination: "INBOX" });
    const undo = await bulk.undo(job.id);
    expect(undo.progress).toMatchObject({ total: 6, done: 5, skipped: 1 });
    expect(undo.notes[0]).toContain("1통은 지금 위치에서 찾지 못해");
    expect(await subjects(naver, "업무")).toEqual([]);
  });

  it("server를 다시 띄워도(audit만 남아도) 되돌릴 수 있다", async () => {
    const first = setup();
    const p = await first.bulk.plan({ action: "trash", filter: { accounts: ["gmail2"], from: ["classroom"] } });
    const job = await first.bulk.apply(p.id, p.fingerprint);
    const restarted = new BulkService(first.service, { audit: first.audit, now: () => NOW });
    expect(await code(Promise.resolve().then(() => restarted.getJob(job.id)))).toBe("NOT_FOUND");
    const undo = await restarted.undo(job.id);
    expect(undo.progress.done).toBe(5);
    expect(await code(restarted.undo(job.id))).toBe("VALIDATION");
  });
});

describe("옮긴 뒤 IMAP에서 보이는지 확인 (네이버 5,000통 표시 제한)", () => {
  it("대량: 옮긴 메일이 안 보이면 그 배치에서 멈추고 NOT_VISIBLE, 남은 배치는 처리하지 않는다", async () => {
    // 휴지통에 4,000통이 있지만 IMAP에는 4,001통까지만 보인다고 가정 → 두 번째부터 안 보임
    const { bulk, naver } = setup({ batchSize: 2, naverTrash: { messages: makeMessages(4000, (i) => ({ uid: 1000 + i })), visible: 4001, visibleOldest: true } });
    const p = await bulk.plan({ action: "trash", filter: { accounts: ["naver1"], fromDomain: ["aliexpress.com"] } });
    const job = await bulk.apply(p.id, p.fingerprint);
    expect(job.status).toBe("partial");
    expect(job.progress.done).toBe(1);
    expect(job.progress.failed).toBe(1);
    expect(job.errors[0]!.message).toContain("IMAP에서 보이지 않아");
    expect(job.notes.join(" ")).toContain("멈췄습니다");
    expect(writes(naver).filter((c) => c.startsWith("trash:")).length).toBe(1);
    expect(job.unrecoverable).toHaveLength(1);
    expect(job.unrecoverable![0]).toMatchObject({ account: "naver1", folder: "INBOX", from: "ad@aliexpress.com" });
  });

  it("단건: 안 보이는 메일은 failed로 알린다", async () => {
    const { service } = setup({ naverTrash: { messages: makeMessages(10, (i) => ({ uid: 1000 + i })), visible: 10, visibleOldest: true } });
    const { items } = await service.search({ accounts: ["naver1"], fromDomain: ["aliexpress.com"] }, { limit: 2 });
    const r = await service.updateMessages(items.map((m) => m.id), "trash");
    expect(r.ok).toBe(0);
    expect(r.failed.map((f) => f.error).join(" ")).toContain("보이지 않아");
    expect(r.unrecoverable).toHaveLength(2);
    expect(r.unrecoverable![0]!.subject).toBeTruthy();
  });
});

describe("단건 기록과 휴지통 복원 (§7.5, 항상 받은편지함)", () => {
  const ids = async (service: MailService, filter: object, limit = 50) => (await service.search(filter, { limit })).items.map((m) => m.id);

  it("update_messages 휴지통 이동은 jobId를 돌려주고 undo_job으로 받은편지함에 돌아간다 (읽음 표시 그대로)", async () => {
    const { service, bulk, naver } = setup();
    const before = await subjects(naver, "INBOX");
    const r = await service.updateMessages(await ids(service, { accounts: ["naver1"], fromDomain: ["aliexpress.com"] }, 3), "trash");
    expect(r.ok).toBe(3);
    expect(r.jobId).toMatch(/^job_/);
    const undo = await bulk.undo(r.jobId!);
    expect(undo.status).toBe("done");
    expect(await subjects(naver, "INBOX")).toEqual(before);
  });

  it("Gmail 단건 휴지통: label을 기록하지 않고, undo_job은 받은편지함으로", async () => {
    const { service, bulk, gmail, audit } = setup();
    const [id] = await ids(service, { accounts: ["gmail2"], folders: ["[Gmail]/전체보관함"] }, 1);
    const r = await service.updateMessages([id!], "trash");
    const e = audit.byJob(r.jobId!)[0]!;
    expect(Object.keys(e).sort()).toEqual(["account", "action", "at", "from", "jobId", "kind", "ok", "to", "via"]);
    await bulk.undo(r.jobId!);
    expect(gmail.calls).toContain("move:[Gmail]/휴지통->INBOX:1");
  });
  it("읽음 처리 단건도 jobId로 되돌린다", async () => {
    const { service, bulk, naver } = setup();
    const before = snapshot(naver);
    const r = await service.updateMessages(await ids(service, { accounts: ["naver1"], unread: true }, 2), "mark_read");
    await bulk.undo(r.jobId!);
    expect(snapshot(naver)).toEqual(before);
  });

  it("restore: 원래 폴더와 상관없이 받은편지함으로 (업무 → 휴지통 → 받은편지함), jobId로 다시 휴지통", async () => {
    const { service, bulk, naver } = setup();
    const moved = await service.updateMessages(await ids(service, { accounts: ["naver1"], fromDomain: ["aliexpress.com"] }, 2), "move", { destination: "업무" });
    await service.updateMessages(moved.moved!.map((m) => m.newId!), "trash");
    const inTrash = await ids(service, { accounts: ["naver1"], folders: ["Deleted Messages"] });
    const r = await service.updateMessages(inTrash, "restore");
    expect(r).toMatchObject({ ok: 2, failed: [] });
    expect(r.moved!.every((m) => m.folder === "INBOX")).toBe(true);
    expect(await subjects(naver, "업무")).toEqual([]);
    await bulk.undo(r.jobId!);
    expect((await subjects(naver, "Deleted Messages")).length).toBe(2);
  });
  it("restore: 읽음·별표 표시는 그대로", async () => {
    const { service, naver } = setup({ naverTrash: { messages: makeMessages(2, (i) => ({ uid: 500 + i, subject: `지운 메일 ${i}`, unread: i === 0, flagged: i === 1 })) } });
    const r = await service.updateMessages(await ids(service, { accounts: ["naver1"], folders: ["Deleted Messages"] }), "restore");
    expect(r.ok).toBe(2);
    const inbox = await subjects(naver, "INBOX");
    expect(inbox).toContain("지운 메일 0|true|false");
    expect(inbox).toContain("지운 메일 1|false|true");
  });
  it("restore: Gmail은 휴지통 → INBOX MOVE 한 번 (label 다시 붙이기 없음)", async () => {
    const { service, gmail } = setup();
    const [id] = await ids(service, { accounts: ["gmail2"], folders: ["[Gmail]/전체보관함"] }, 1);
    await service.updateMessages([id!], "trash");
    const [t] = await ids(service, { accounts: ["gmail2"], folders: ["[Gmail]/휴지통"] }, 1);
    const r = await service.updateMessages([t!], "restore");
    expect(r.ok).toBe(1);
    expect(gmail.calls).toContain("move:[Gmail]/휴지통->INBOX:1");
    expect(gmail.calls.some((c) => c.startsWith("copy:"))).toBe(false);
  });
  it("restore는 휴지통 메일에만", async () => {
    const { service } = setup();
    const r = await service.updateMessages(await ids(service, { accounts: ["naver1"] }, 1), "restore");
    expect(r.failed[0]!.error).toContain("휴지통에 있는 메일에만");
  });
});

describe("예전 audit 줄 (labels 필드 포함)", () => {
  it("data/audit.jsonl의 예전 줄도 읽고, labels는 무시한 채 받은편지함으로 되돌린다", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mf-audit-"));
    const path = join(dir, "audit.jsonl");
    const first = setup();
    const p = await first.bulk.plan({ action: "trash", filter: { accounts: ["gmail2"], from: ["classroom"] } });
    const job = await first.bulk.apply(p.id, p.fingerprint);
    const legacy = first.audit.byJob(job.id).map((e) => ({ ...e, labels: { "20": ["\\Inbox", "수업"] } }));
    writeFileSync(path, legacy.map((e) => JSON.stringify(e)).join("\n") + "\n");
    const restarted = new BulkService(first.service, { audit: new JsonlAuditLog(path), now: () => NOW });
    const undo = await restarted.undo(job.id);
    expect(undo.status).toBe("done");
    expect(first.gmail.calls).toContain("move:[Gmail]/휴지통->INBOX:5");
    expect(first.gmail.calls.some((c) => c.startsWith("copy:"))).toBe(false);
  });
});

describe("선택한 메일 일괄 처리 (planIds, 웹 UI)", () => {
  const ids = async (service: MailService, filter: object, limit = 50) => (await service.search(filter, { limit })).items.map((m) => m.id);

  it("고른 메일만 계획하고, 보호 규칙(별표·최근)으로 빼지 않는다 → 적용 → 되돌리기", async () => {
    const { service, bulk, naver } = setup();
    const before = snapshot(naver);
    const picked = await ids(service, { accounts: ["naver1"], fromDomain: ["aliexpress.com"] });
    expect(picked).toHaveLength(8);
    const p = await bulk.planIds({ ids: [...picked, picked[0]!], action: "mark_read" });
    expect(p.totals.messages).toBe(8);
    expect(p.excluded.total).toBe(0);
    const job = await bulk.apply(p.id, p.fingerprint);
    expect(job).toMatchObject({ status: "done", progress: { done: 8 } });
    await bulk.undo(job.id);
    expect(snapshot(naver)).toEqual(before);
  });

  it("여러 계정을 한 계획으로 (계정별 수)", async () => {
    const { service, bulk } = setup();
    const a = await ids(service, { accounts: ["naver1"] }, 2);
    const b = await ids(service, { accounts: ["gmail2"], folders: ["INBOX"] }, 2);
    const p = await bulk.planIds({ ids: [...a, ...b], action: "flag" });
    expect(p.totals.byAccount).toEqual({ naver1: 2, gmail2: 2 });
  });

  it("restore: 휴지통 메일만, 받은편지함으로, 되돌리면 다시 휴지통", async () => {
    const { service, bulk, naver } = setup({ naverTrash: { messages: makeMessages(3, (i) => ({ uid: 500 + i, subject: `지운 메일 ${i}` })) } });
    expect(await code(bulk.planIds({ ids: await ids(service, { accounts: ["naver1"], folders: ["INBOX"] }, 1), action: "restore" }))).toBe("VALIDATION");
    const p = await bulk.planIds({ ids: await ids(service, { accounts: ["naver1"], folders: ["Deleted Messages"] }), action: "restore" });
    const job = await bulk.apply(p.id, p.fingerprint);
    expect(job).toMatchObject({ status: "done", progress: { done: 3 } });
    expect((await subjects(naver, "INBOX")).filter((s) => s.startsWith("지운 메일"))).toHaveLength(3);
    await bulk.undo(job.id);
    expect(await subjects(naver, "Deleted Messages")).toHaveLength(3);
  });

  it("휴지통 안 메일에는 이동·보관·휴지통을 거부", async () => {
    const { service, bulk } = setup({ naverTrash: { messages: makeMessages(1, () => ({ uid: 500 })) } });
    const t = await ids(service, { accounts: ["naver1"], folders: ["Deleted Messages"] });
    for (const action of ["trash", "archive"] as const) expect(await code(bulk.planIds({ ids: t, action }))).toBe("VALIDATION");
    expect(await code(bulk.planIds({ ids: t, action: "move", destination: "업무" }))).toBe("VALIDATION");
  });

  it("move: 없는 폴더는 NOT_FOUND, 이미 그 폴더인 메일은 alreadyThere로 뺀다", async () => {
    const { service, bulk } = setup();
    const inbox = await ids(service, { accounts: ["naver1"] }, 2);
    expect(await code(bulk.planIds({ ids: inbox, action: "move", destination: "없는폴더" }))).toBe("NOT_FOUND");
    expect(await code(bulk.planIds({ ids: inbox, action: "move" }))).toBe("VALIDATION");
    const p = await bulk.planIds({ ids: inbox, action: "move", destination: "INBOX" });
    expect(p.excluded.reasons).toEqual({ alreadyThere: 2 });
    expect(p.totals.messages).toBe(0);
  });

  it("Gmail 보관: 받은편지함 밖 메일은 notInInbox, 같은 메일(전체보관함 사본)은 한 번만", async () => {
    const { service, bulk } = setup();
    const inbox = await ids(service, { accounts: ["gmail2"], folders: ["INBOX"] });
    const all = await ids(service, { accounts: ["gmail2"], folders: ["[Gmail]/전체보관함"] });
    const p = await bulk.planIds({ ids: [...inbox, ...all], action: "archive" });
    expect(p.totals.messages).toBe(3);
    expect(p.excluded.reasons.duplicate! + p.excluded.reasons.notInInbox!).toBe(6);
  });

  it("네이버 휴지통은 한 작업에 1,000통까지", async () => {
    const { service, bulk } = setup({ naverInbox: makeMessages(1001, (i) => ({ uid: 1 + i })) });
    const all = await ids(service, { accounts: ["naver1"] }, 100);
    expect(all).toHaveLength(100);
    // 1,001개 id를 직접 만든다 (검색 한 번은 100개까지)
    const ref = all[0]!.split(":");
    const many = Array.from({ length: 1001 }, (_, i) => [...ref.slice(0, 3), String(1 + i)].join(":"));
    expect(await code(bulk.planIds({ ids: many, action: "trash" }))).toBe("VALIDATION");
    const ok = await bulk.planIds({ ids: many.slice(0, 1000), action: "trash" });
    expect(ok.totals.messages).toBe(1000);
    expect(ok.warnings.join(" ")).toContain("웹");
  });

  it("빈 목록·5,001개는 거부", async () => {
    const { bulk } = setup();
    expect(await code(bulk.planIds({ ids: [], action: "mark_read" }))).toBe("VALIDATION");
    expect(await code(bulk.planIds({ ids: Array.from({ length: 5001 }, (_, i) => `x${i}`), action: "mark_read" }))).toBe("VALIDATION");
  });
});

describe("조건으로 복원 계획 (웹 UI 검색 결과 모두 선택)", () => {
  it("휴지통 폴더 조건 → 보호 규칙 없이 받은편지함으로, 휴지통 밖이면 거부", async () => {
    const { bulk, naver } = setup({ naverTrash: { messages: makeMessages(4, (i) => ({ uid: 500 + i, subject: `지운 메일 ${i}`, flagged: i === 0, date: "2026-12-04T00:00:00.000Z" })) } });
    expect(await code(bulk.plan({ action: "restore", filter: { accounts: ["naver1"], folders: ["INBOX"] } }))).toBe("VALIDATION");
    const p = await bulk.plan({ action: "restore", filter: { accounts: ["naver1"], folders: ["Deleted Messages"] } });
    expect(p.totals.messages).toBe(4); // 별표·최근 메일도 포함
    const job = await bulk.apply(p.id, p.fingerprint);
    expect(job).toMatchObject({ status: "done", progress: { done: 4 } });
    expect((await subjects(naver, "INBOX")).filter((s) => s.startsWith("지운 메일"))).toHaveLength(4);
  });
});
