/**
 * 웹 UI(/ui)와 API(/api)를 로컬 HTTP server로 검증합니다 (MemoryProvider, 메일 서버 없음).
 */
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { createHttpServer } from "../../src/adapters/http/server.js";
import { BulkService } from "../../src/core/bulk.js";
import { MailService } from "../../src/core/mail-service.js";
import { parseMessageSource } from "../../src/providers/imap-provider.js";
import { account, makeMessages, MemoryProvider } from "../support/memory-provider.js";

let server: Server | undefined;
afterEach(async () => {
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  server = undefined;
});

async function start(opts: { ui?: boolean } = {}) {
  const naver = new MemoryProvider(account("naver1", "imap", "개인 네이버"), {
    INBOX: { role: "inbox", messages: makeMessages(6, (i) => ({ unread: true, from: i < 4 ? "ad@aliexpress.com" : "friend@x.com" })) },
    업무: { messages: [] },
    "Deleted Messages": { role: "trash", messages: makeMessages(2, (i) => ({ uid: 900 + i, subject: `지운 메일 ${i}` })) },
  });
  const gmail = new MemoryProvider(account("gmail2", "gmail"), {
    INBOX: { role: "inbox", messages: makeMessages(3, (i) => ({ uid: 10 + i, date: `2026-11-2${i}T00:00:00.000Z`, gmailMessageId: `g${i}` })) },
    "[Gmail]/전체보관함": { role: "all", messages: makeMessages(3, (i) => ({ uid: 20 + i, date: `2026-11-2${i}T00:00:00.000Z`, gmailMessageId: `g${i}` })) },
  });
  const service = new MailService([naver, gmail]);
  server = createHttpServer(service, { bulk: new BulkService(service), ...opts });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (path: string, body: unknown, headers: Record<string, string> = { origin: base, "x-mailfold": "1" }) =>
    fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  const json = async (r: Response | Promise<Response>) => (await r).json();
  return { base, naver, gmail, service, post, json };
}

describe("웹 UI (로컬 모드)", () => {
  it("/api/cache-status: 계정별 맞추기 상태 (idle → syncing → ready·failed)와 사이드바 상태 줄", async () => {
    const { base, json, naver, gmail, service } = await start();
    expect((await json(fetch(`${base}/api/cache-status`))).accounts).toEqual([
      { account: "naver1", state: "idle", foldersDone: 0, foldersTotal: 0, added: 0 },
      { account: "gmail2", state: "idle", foldersDone: 0, foldersTotal: 0, added: 0 },
    ]);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    Object.assign(gmail, { warm: async () => (await gate, { added: 2, updated: 0, removed: 0 }), cacheSyncedAt: () => Date.UTC(2026, 11, 8, 3) });
    Object.assign(naver, { warm: async () => { throw new Error("로그인 실패"); } });
    const done = service.warmCache();
    await new Promise((r) => setTimeout(r, 20));
    const mid = await json(fetch(`${base}/api/cache-status`));
    expect(mid.accounts[1]).toMatchObject({ account: "gmail2", state: "syncing", foldersDone: 0 });
    release();
    await done;
    const end = await json(fetch(`${base}/api/cache-status`));
    expect(end.accounts[0]).toMatchObject({ account: "naver1", state: "failed", error: expect.stringContaining("로그인 실패") });
    expect(end.accounts[1]).toMatchObject({ account: "gmail2", state: "ready", added: 4, lastSyncedAt: "2026-12-08T03:00:00.000Z" });
    expect(end.accounts[1].foldersDone).toBe(end.accounts[1].foldersTotal);
    const html = await (await fetch(`${base}/ui`)).text();
    const js = await (await fetch(`${base}/ui/app.js`)).text();
    expect(html).toMatch(/id="cache-status"[^>]*aria-live="polite"/);
    expect(js).toContain("/api/cache-status");
  });

  it("POST /api/cache-sync: 곧바로 돌아오고 background로 모든 계정을 맞춤, 돌고 있으면 겹쳐 시작하지 않음, 계정별 실패는 상태에", async () => {
    const { base, json, naver, gmail, post, service } = await start();
    const warmed: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    Object.assign(gmail, { warm: async (folder: string) => (warmed.push(folder), await gate, { added: 1, updated: 0, removed: 0 }) });
    Object.assign(naver, { warm: async () => { throw new Error("로그인 실패"); } });
    // CSRF: Origin·x-mailfold header 없으면 거부
    expect((await post("/api/cache-sync", {}, {})).status).toBe(403);
    expect(await json(post("/api/cache-sync", {}))).toEqual({ started: true });
    await new Promise((r) => setTimeout(r, 20));
    expect((await json(fetch(`${base}/api/cache-status`))).accounts[1]).toMatchObject({ account: "gmail2", state: "syncing" });
    // 두 번째 누름과 5분 자동 동기화(syncAll)는 진행 중인 것을 따라감
    expect(await json(post("/api/cache-sync", {}))).toEqual({ started: false });
    const auto = service.syncAll();
    expect(auto.started).toBe(false);
    release();
    await auto.done;
    expect(new Set(warmed).size).toBe(warmed.length); // 같은 폴더를 겹쳐 받지 않음 (한 번씩만)
    const end = (await json(fetch(`${base}/api/cache-status`))).accounts;
    expect(end[0]).toMatchObject({ account: "naver1", state: "failed", error: expect.stringContaining("로그인 실패") });
    expect(end[1]).toMatchObject({ account: "gmail2", state: "ready" });
    // 끝난 뒤에는 다시 시작할 수 있음
    expect(await json(post("/api/cache-sync", {}))).toEqual({ started: true });
    await service.syncAll().done;

    const html = await (await fetch(`${base}/ui`)).text();
    const js = await (await fetch(`${base}/ui/app.js`)).text();
    expect(html).toMatch(/id="cache-sync"[^>]*type="button"/);
    expect(js).toContain("/api/cache-sync");
  });

  it("syncAll: 계정 추가 직후처럼 따로 맞추는 중인 계정은 건너뜀", async () => {
    const { naver, gmail, service } = await start();
    const seen: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    Object.assign(gmail, { warm: async () => (seen.push("gmail2"), await gate, { added: 0, updated: 0, removed: 0 }) });
    Object.assign(naver, { warm: async () => (seen.push("naver1"), { added: 0, updated: 0, removed: 0 }) });
    const single = service.warmCache(["gmail2"]);
    await new Promise((r) => setTimeout(r, 20));
    const before = seen.length;
    const r = service.syncAll();
    expect(r.started).toBe(true);
    const out = await r.done;
    expect(out.accounts.map((a) => a.account)).toEqual(["naver1"]);
    expect(seen.slice(before).every((id) => id === "naver1")).toBe(true);
    release();
    await single;
  });

  it("/ui는 정적 파일을 보안 header와 함께 준다", async () => {
    const { base } = await start();
    const html = await fetch(`${base}/ui`);
    expect(html.status).toBe(200);
    expect(html.headers.get("content-type")).toContain("text/html");
    expect(html.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(await html.text()).toContain("Mailfold");
    expect((await fetch(`${base}/ui/app.js`)).headers.get("content-type")).toContain("javascript");
    expect((await fetch(`${base}/ui/app.css`)).status).toBe(200);
    expect((await fetch(`${base}/ui/../package.json`)).status).toBe(404);
  });

  it("읽기 API: 계정, 폴더, 검색, 본문, 통계", async () => {
    const { base, post, json } = await start();
    expect((await json(fetch(`${base}/api/accounts`))).accounts[0]).toMatchObject({ id: "naver1", alias: "개인 네이버" });
    const folders = await json(fetch(`${base}/api/folders?account=naver1`));
    expect(folders.accounts[0].folders.map((f: { path: string }) => f.path)).toEqual(["INBOX", "업무", "Deleted Messages"]);
    const s = await json(post("/api/search", { filter: { from: ["aliexpress"] } }));
    expect(s.total).toBe(4);
    const m = await json(fetch(`${base}/api/message?id=${encodeURIComponent(s.items[0].id)}`));
    expect(m.subject).toBe(s.items[0].subject);
    const st = await json(post("/api/stats", { groupBy: "sender" }));
    expect(st.groups[0]).toMatchObject({ key: "ad@aliexpress.com", messages: 4 });
  });

  it("POST는 같은 Origin + X-Mailfold header가 있어야 한다 (CSRF 방지)", async () => {
    const { base, post } = await start();
    expect((await post("/api/search", {}, {})).status).toBe(403);
    expect((await post("/api/search", {}, { "x-mailfold": "1" })).status).toBe(403); // Origin 없음
    expect((await post("/api/search", {}, { origin: base })).status).toBe(403); // header 없음
    expect((await post("/api/search", {}, { origin: "http://evil.example", "x-mailfold": "1" })).status).toBe(403);
    expect((await post("/api/search", {})).status).toBe(200);
  });

  it("쓰기 API는 core 안전 장치를 그대로 쓴다", async () => {
    const { base, post, json } = await start();
    const ids = (await json(post("/api/search", { filter: { from: ["aliexpress"] } }))).items.map((m: { id: string }) => m.id);
    const r = await json(post("/api/update", { ids: ids.slice(0, 2), action: "mark_read" }));
    expect(r).toMatchObject({ ok: 2, failed: [] });
    const tooMany = await post("/api/update", { ids: Array.from({ length: 51 }, (_, i) => `x${i}`), action: "mark_read" });
    expect(tooMany.status).toBe(400);
    expect((await tooMany.json()).error.code).toBe("VALIDATION");
    const empty = await post("/api/plan-ids", { ids: [], action: "mark_read" });
    expect(empty.status).toBe(400);
    expect((await post("/api/plan", { action: "mark_read", filter: { from: ["x"] } })).status).toBe(404); // 조건 기반 대량 정리 API는 웹 UI에서 뺐음 (MCP에는 그대로)
    expect((await post("/api/folders/create", { account: "naver1", path: "새폴더" })).status).toBe(200);
    expect((await json(fetch(`${base}/api/job?id=job_none`))).error.code).toBe("NOT_FOUND");
  });

  it("첫 화면: 모든 계정의 받은편지함을 최신순 한 목록으로", async () => {
    const { post, json } = await start();
    const r = await json(post("/api/search", { filter: { folders: ["INBOX"] }, limit: 50 }));
    expect(new Set(r.items.map((m: { account: string }) => m.account))).toEqual(new Set(["naver1", "gmail2"]));
    const dates = r.items.map((m: { date: string }) => m.date);
    expect(dates).toEqual([...dates].sort().reverse());
  });

  it("선택한 메일 일괄 처리: 계획 → 적용 → 작업 기록 → 되돌리기", async () => {
    const { base, naver, post, json } = await start();
    const state = () => {
      const f = (naver as unknown as { folders: Record<string, { messages: Array<{ subject: string; unread?: boolean }> }> }).folders;
      return Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v.messages.map((m) => `${m.subject}|${m.unread}`).sort()]));
    };
    const before = state();
    const ids = (await json(post("/api/search", { filter: { accounts: ["naver1"], from: ["aliexpress"] } }))).items.map((m: { id: string }) => m.id);
    const plan = await json(post("/api/plan-ids", { ids, action: "move", destination: "업무" }));
    expect(plan).toMatchObject({ action: "move", destination: "업무", totals: { messages: 4, byAccount: { naver1: 4 } } });
    expect(state()).toEqual(before); // 계획만으로는 메일이 그대로
    const job = await json(post("/api/apply", { planId: plan.planId, fingerprint: plan.fingerprint }));
    expect(job).toMatchObject({ status: "done", progress: { done: 4 } });
    const jobs = await json(fetch(`${base}/api/jobs`));
    expect(jobs.jobs.map((j: { jobId: string }) => j.jobId)).toEqual([job.jobId]);
    const undo = await json(post("/api/undo", { jobId: job.jobId }));
    expect(undo).toMatchObject({ kind: "undo", status: "done" });
    expect(state()).toEqual(before); // 원래 폴더로 (UID는 새로 받음)
    expect((await json(fetch(`${base}/api/jobs`))).jobs[1].undoneBy).toBe(undo.jobId);
  });

  it("선택 일괄 복원: 휴지통 메일만, 받은편지함으로", async () => {
    const { naver, post, json } = await start();
    const trash = (await json(post("/api/search", { filter: { accounts: ["naver1"], folders: ["Deleted Messages"] } }))).items.map((m: { id: string }) => m.id);
    expect(trash).toHaveLength(2);
    const inbox = (await json(post("/api/search", { filter: { accounts: ["naver1"], folders: ["INBOX"] }, limit: 1 }))).items.map((m: { id: string }) => m.id);
    expect((await post("/api/plan-ids", { ids: inbox, action: "restore" })).status).toBe(400);
    const plan = await json(post("/api/plan-ids", { ids: trash, action: "restore" }));
    const job = await json(post("/api/apply", { planId: plan.planId, fingerprint: plan.fingerprint }));
    expect(job).toMatchObject({ status: "done", progress: { done: 2 } });
    const f = (naver as unknown as { folders: Record<string, { messages: Array<{ subject: string }> }> }).folders;
    expect(f["Deleted Messages"]!.messages).toHaveLength(0);
    expect(f.INBOX!.messages.map((m) => m.subject)).toContain("지운 메일 0");
  });

  it("검색 결과 모두 선택: 조건 기준 계획(/api/plan-filter)은 MCP와 같은 규칙", async () => {
    const { post, json } = await start();
    const noCond = await post("/api/plan-filter", { action: "mark_read", filter: {} });
    expect(noCond.status).toBe(400);
    expect((await noCond.json()).error.message).toContain("조건 없는");
    const plan = await json(post("/api/plan-filter", { action: "mark_read", filter: { accounts: ["naver1"], from: ["aliexpress"] } }));
    expect(plan.totals.messages).toBe(4);
    expect(plan.samples.length).toBeGreaterThan(0);
    const restore = await json(post("/api/plan-filter", { action: "restore", filter: { accounts: ["naver1"], folders: ["Deleted Messages"] } }));
    expect(restore.totals.messages).toBe(2);
  });

  it("화면 구성: 대량 정리 탭 없음, 메일·작업 기록 탭, 통계는 도구 메뉴 안", async () => {
    const { base } = await start();
    const html = await (await fetch(`${base}/ui`)).text();
    expect(html).not.toContain("대량 정리");
    expect(html).toContain('data-tab="mail"');
    expect(html).toContain('data-tab="jobs"');
    expect(html).toMatch(/<details id="tools"[\s\S]*data-tab="stats"[\s\S]*<\/details>/);
    expect(html).toMatch(/<button id="side-collapse"[^>]*aria-controls="side-body"[^>]*aria-expanded="true"/); // 사이드바 전체 접기
    const js = await (await fetch(`${base}/ui/app.js`)).text();
    expect(js).toContain("mailfold.sidebarCollapsed"); // 접힘 상태를 브라우저에 기억
    expect(js).toContain("/api/plan-ids");
    expect(js).not.toContain('"/api/plan"');
  });

  it("대화 상자는 뒤 화면 스크롤을 잠그고, 색은 팝오버 목록, 본문 창은 선택 막대 아래, 접기 버튼은 아이콘만", async () => {
    const { base } = await start();
    const get = async (p: string) => (await fetch(base + p)).text();
    const [html, js, css, nav] = await Promise.all([get("/ui"), get("/ui/app.js"), get("/ui/app.css"), fetch(`${base}/ui/listnav.js`)]);
    // 1. 모든 대화 상자는 openModal로 열어 html.modal-open (뒤 화면 스크롤 잠금), 닫히면 해제
    expect(js.match(/\.showModal\(\)/g)).toHaveLength(1);
    expect(js.match(/openModal\(/g)!.length).toBeGreaterThanOrEqual(4); // 정의 + 확인·도움말·계정 표시 설정
    expect(js).toContain('classList.remove("modal-open")');
    expect(css).toContain("html.modal-open { overflow: hidden; }");
    expect(css).toMatch(/dialog \{[^}]*overscroll-behavior: contain/);
    // 2. 색: 버튼 하나 + listbox 팝오버 (화살표 이동은 listnav.js)
    expect(nav.status).toBe(200);
    expect(nav.headers.get("content-type")).toContain("text/javascript");
    expect(js).toContain('import { moveIndex } from "/ui/listnav.js"');
    expect(js).toContain('"aria-haspopup": "listbox"');
    expect(js).toContain('role: "option"');
    expect(js.slice(js.indexOf("function colorPicker"), js.indexOf("function closeColorPickers"))).not.toContain('type: "radio"'); // 색은 라디오가 아닌 팝오버 목록
    // 3. 좌우 분할: 왼쪽 목록은 페이지와 함께, 오른쪽 본문 창은 선택 막대 아래에 붙어 제 안에서 스크롤
    //    (제목·버튼·본문 한 덩어리: 원본 모양 iframe은 내용 높이로 늘려 iframe만 따로 스크롤하지 않음)
    const detailRule = css.match(/\.detail \{[^}]*\}/)![0];
    expect(detailRule).toMatch(/position: sticky; top: var\(--stick-top/);
    expect(detailRule).toContain("overflow: auto");
    expect(css).not.toMatch(/\.mail-frame \{[^}]*(flex: 1|vh)/);
    expect(css).toContain("scroll-padding-top: var(--stick-top");
    expect(js).toContain("function fitDetail()");
    expect(js).toContain("const DETAIL_GROWS_PAGE = true;"); // 목록이 짧아도 메일 칸은 화면 아래까지 (소유자 선택 B)
    expect(js).toContain("function fitFrame(frame)");
    expect(js).toMatch(/onload: \(e\) => \{\s*fitFrame\(e.currentTarget\)/);
    // 3-2. 선택 막대 둘레를 페이지 배경으로 덮어 목록이 비치지 않게 (막대 자체도 불투명 배경)
    const barRule = css.match(/\.bulkbar \{[^}]*\}/)![0];
    expect(barRule).toContain("background: var(--panel)");
    expect(barRule).toMatch(/box-shadow: 0 0 0 8px var\(--bg\), 0 -8px 0 8px var\(--bg\)/);
    // 4. 접기 버튼: 글자 없이 아이콘, 이름은 aria-label로
    expect(html).toMatch(/<button id="side-collapse"[^>]*aria-label="사이드바 접기"/);
    expect(html).not.toContain("side-collapse-text");
    expect(html).not.toMatch(/>접기</);
  });

  it("본문 원본 모양: /api/message는 htmlInfo만, /api/message-frame은 정리된 문서 + 엄격한 CSP, MCP 본문은 글자 그대로", async () => {
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
    const source = [
      "From: News <news@shop.example.com>",
      "To: me@naver.com",
      "Subject: =?UTF-8?B?7Iug7J6l?=",
      "MIME-Version: 1.0",
      'Content-Type: multipart/related; boundary="b1"',
      "",
      "--b1",
      'Content-Type: multipart/alternative; boundary="b2"',
      "",
      "--b2",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "글자판 https://shop.example.com",
      "--b2",
      "Content-Type: text/html; charset=utf-8",
      "",
      '<p onclick="x()">안녕<script>alert(1)</script></p><img src="https://t.example.com/o.gif"><img src="cid:logo@x"><a href="https://evil.example.net">https://www.naver.com</a>',
      "--b2--",
      "--b1",
      "Content-Type: image/png",
      "Content-Transfer-Encoding: base64",
      "Content-ID: <logo@x>",
      'Content-Disposition: inline; filename="logo.png"',
      "",
      png,
      "--b1--",
      "",
    ].join("\r\n");
    const p = new MemoryProvider(account("naver1", "imap"), { INBOX: { role: "inbox", messages: [{ uid: 1, date: "2026-12-01T00:00:00.000Z", from: "news@shop.example.com", subject: "소식", source }] } });
    const service = new MailService([p]);
    server = createHttpServer(service, { bulk: new BulkService(service) });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const id = (await service.search({ folders: ["INBOX"] }, { limit: 1 })).items[0]!.id;

    const m = await (await fetch(`${base}/api/message?id=${encodeURIComponent(id)}`)).json();
    expect(m.text).toBe("글자판 https://shop.example.com");
    expect(m).not.toHaveProperty("html");
    expect(m).not.toHaveProperty("inlineImages");
    expect(m.htmlInfo).toEqual({ remoteImages: 1, inlineImages: 1, links: 1, warnedLinks: 1, truncated: false });

    const frame = await fetch(`${base}/api/message-frame?id=${encodeURIComponent(id)}`);
    expect(frame.headers.get("content-type")).toContain("text/html");
    expect(frame.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(frame.headers.get("content-security-policy")).toContain("img-src data:;");
    expect(frame.headers.get("content-security-policy")).toContain("sandbox");
    expect(frame.headers.get("referrer-policy")).toBe("no-referrer");
    const doc = await frame.text();
    expect(doc).not.toMatch(/<script|onclick|alert|t\.example\.com/);
    expect(doc).toContain(`src="data:image/png;base64,${png}"`);
    expect(doc).toContain("⚠ 실제 주소: evil.example.net");
    const withImages = await fetch(`${base}/api/message-frame?id=${encodeURIComponent(id)}&images=1`);
    expect(withImages.headers.get("content-security-policy")).toContain("img-src data: https: http:");
    expect(await withImages.text()).toContain('src="https://t.example.com/o.gif" referrerpolicy="no-referrer"');

    // MCP가 쓰는 getMessage(withHtml 없이)는 예전과 같은 모양
    const plain = await service.getMessage(id, { maxChars: 4000 });
    expect(plain).not.toHaveProperty("html");
    expect(plain).not.toHaveProperty("inlineImages");
    expect(plain.text).toBe("글자판 https://shop.example.com");
    expect(plain.attachments).toEqual([{ filename: "logo.png", size: expect.any(Number), contentType: "image/png" }]);

    const js = await (await fetch(`${base}/ui/app.js`)).text();
    // 높이를 재려고 같은 출처만 허용, 스크립트는 sandbox·CSP 둘 다 막음 (둘이 함께 있으면 sandbox를 벗어날 수 있으므로 scripts는 절대 없음)
    expect(js).toContain('sandbox: "allow-same-origin allow-popups allow-popups-to-escape-sandbox"');
    expect(js).not.toMatch(/sandbox: "[^"]*allow-(scripts|forms|top-navigation|modals)/);
    expect(frame.headers.get("content-security-policy")).not.toMatch(/allow-scripts|script-src/);
  });

  it("한국어 문자 집합(EUC-KR, ks_c_5601-1987) 메일도 제목·본문이 깨지지 않는다", async () => {
    const iconv = (await import("iconv-lite")).default;
    for (const cs of ["euc-kr", "ks_c_5601-1987"]) {
      const body = iconv.encode("<p>똠방각하 뷁 안녕하세요</p>", "cp949");
      const source = Buffer.concat([Buffer.from(`From: a@b.c\r\nSubject: =?${cs}?B?${iconv.encode("한글 제목", "cp949").toString("base64")}?=\r\nMIME-Version: 1.0\r\nContent-Type: text/html; charset=${cs}\r\nContent-Transfer-Encoding: base64\r\n\r\n`), Buffer.from(body.toString("base64"))]);
      const d = await parseMessageSource(source, { maxChars: 1000, withHtml: true });
      expect(d.text, cs).toBe("똠방각하 뷁 안녕하세요");
      expect(d.html, cs).toContain("똠방각하 뷁 안녕하세요");
    }
  });

  it("쪽 넘김: cursor로 쪽마다 읽은 것 = 한 번에 읽은 것, 먼 쪽은 큰 걸음으로 건너뛰어도 같다", async () => {
    const { post, json } = await start();
    const filter = { folders: ["INBOX"] };
    const all = (await json(post("/api/search", { filter, limit: 100 }))).items.map((m: { id: string }) => m.id);
    expect(all).toHaveLength(9);
    // 2통씩 쪽 넘김
    const paged: string[] = [];
    let cursor: string | undefined;
    do {
      const r = await json(post("/api/search", { filter, limit: 2, ...(cursor ? { cursor } : {}) }));
      paged.push(...r.items.map((m: { id: string }) => m.id));
      cursor = r.nextCursor;
    } while (cursor);
    expect(paged).toEqual(all);
    // 4쪽(7–8번째)으로 바로: 6통을 한 걸음에 읽고 그 cursor로 2통
    const walk = await json(post("/api/search", { filter, limit: 6 }));
    const page4 = await json(post("/api/search", { filter, limit: 2, cursor: walk.nextCursor }));
    expect(page4.items.map((m: { id: string }) => m.id)).toEqual(all.slice(6, 8));
  });

  it("화면 구성: 쪽 넘김, 단축키 도움말, 검색 결과 모두 선택, 되돌리기 토스트", async () => {
    const { base } = await start();
    const html = await (await fetch(`${base}/ui`)).text();
    expect(html).toMatch(/<nav id="pager" class="pager"[^>]*aria-label=/);
    expect(html).toContain('id="pager-top"');
    expect(html).toMatch(/<dialog id="help"[\s\S]*id="help-keys"/);
    expect(html).toContain('id="toast-actions"');
    expect(html).toContain('aria-describedby="kbd-hint"');
    expect(html).not.toContain('id="more"'); // "더 보기" 대신 쪽 넘김
    expect(html).not.toContain('id="job-status"'); // 결과는 토스트 하나로
    const js = await (await fetch(`${base}/ui/app.js`)).text();
    expect(js).toContain("/api/plan-filter");
    expect(js).toContain("mailfold.pageSize");
    expect(js).toContain('addEventListener("keydown"');
    expect(js).toContain("aria-current");
    expect(js).toContain("되돌리기");
    expect(js).not.toContain("innerHTML");
    const css = await (await fetch(`${base}/ui/app.css`)).text();
    expect(css).toContain(".pick-hit");
    expect(js).toContain("검색 결과"); // 검색 결과 N통 모두 선택
  });

  it("외형: 글꼴은 앱이 직접 주고(CDN 없음), 화면 밝기·계정 표시 설정 메뉴가 있다", async () => {
    const { base } = await start();
    const html = await (await fetch(`${base}/ui`)).text();
    expect(html).toContain('href="/ui/fonts.css"');
    expect(html).toContain('src="/ui/theme.js"');
    expect(html).not.toMatch(/googleapis|cdn|https:\/\//);
    expect(html).toContain('data-theme-choice="dark"');
    expect(html).toContain('id="account-settings"');
    const css = await (await fetch(`${base}/ui/fonts.css`)).text();
    expect(css).toContain("font-family: 'IBM Plex Sans KR'");
    expect(css).not.toContain("./files/");
    const files = [...css.matchAll(/url\(fonts\/([^)]+)\)/g)].map((m) => m[1]!);
    expect(new Set(css.match(/font-weight: \d+/g))).toEqual(new Set(["font-weight: 400", "font-weight: 500", "font-weight: 600"]));
    const font = await fetch(`${base}/ui/fonts/${files[0]}`);
    expect(font.status).toBe(200);
    expect(font.headers.get("content-type")).toBe("font/woff2");
    expect((await fetch(`${base}/ui/fonts/..%2F..%2Fpackage.json`)).status).toBe(404);
    expect((await fetch(`${base}/ui/fonts/ibm-plex-sans-kr-0-700-normal.woff2`)).status).toBe(404); // 쓰지 않는 굵기
    expect((await fetch(`${base}/ui/theme.js`)).headers.get("content-type")).toContain("javascript");
    const app = await (await fetch(`${base}/ui/app.css`)).text();
    expect(app).toContain('font-family: "IBM Plex Sans KR"');
    expect(app).toContain("tabular-nums");
    expect(app).toContain(':root[data-theme="dark"]');
  });

  it("계정 표시 설정 API: 기본값, 저장, 잘못된 값 거부, POST 보호", async () => {
    const { post, json, base } = await start();
    const r = await json(fetch(`${base}/api/ui-settings`));
    expect(r.accounts).toEqual([
      expect.objectContaining({ id: "naver1", nickname: "개인 네이버", color: "teal" }),
      expect.objectContaining({ id: "gmail2", nickname: "gmail2", color: "violet" }),
    ]);
    expect(r.palette.length).toBeGreaterThanOrEqual(5);
    const saved = await json(post("/api/ui-settings", { accounts: { gmail2: { nickname: "학교", color: "green" } } }));
    expect(saved.accounts[1]).toMatchObject({ nickname: "학교", color: "green" });
    expect((await json(fetch(`${base}/api/ui-settings`))).accounts[1]).toMatchObject({ nickname: "학교" });
    const bad = await post("/api/ui-settings", { accounts: { gmail2: { color: "#000000" } } });
    expect(bad.status).toBe(400);
    expect((await post("/api/ui-settings", { accounts: {} }, { origin: "http://evil.example", "x-mailfold": "1" })).status).toBe(403);
  });

  it("ui: false면 /ui와 /api가 없다", async () => {
    const { base } = await start({ ui: false });
    expect((await fetch(`${base}/ui`)).status).toBe(404);
    expect((await fetch(`${base}/api/accounts`)).status).toBe(404);
  });
});

describe("웹 UI: 계정 관리 화면", () => {
  it("도구 메뉴에 계정 관리가 있고, 계정 관리자가 없는 실행 방식에서는 그 API가 404", async () => {
    const { base } = await start();
    const html = await (await fetch(`${base}/ui`)).text();
    expect(html).toContain('data-tab="accounts"');
    expect(html).toContain('id="account-edit"');
    const js = await (await fetch(`${base}/ui/app.js`)).text();
    expect(js).toContain('autocomplete: "new-password"');
    expect((await fetch(`${base}/api/accounts/manage`)).status).toBe(404);
  });
});
