/**
 * 계정 추가 화면의 연결 테스트 (probe/account-check.ts, POST /api/accounts/test).
 * 가짜 IMAP/SMTP 서버만 씁니다. 실제 메일 계정·키체인·data/ 폴더는 쓰지 않습니다.
 */
import { createServer as createNetServer, type AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { AccountManager } from "../../src/accounts/manager.js";
import { createHttpServer } from "../../src/adapters/http/server.js";
import { BulkService } from "../../src/core/bulk.js";
import { MailService } from "../../src/core/mail-service.js";
import { isPrivateAddress } from "../../src/infra/net-guard.js";
import { gmailLikeStorage, naverLikeStorage, startFakeImap, startFakeSmtp, TEST_PASS, TEST_USER, type FakeImap, type FakeSmtp } from "../support/fake-servers.js";

let smtp: FakeSmtp;
let imap: FakeImap | undefined;
beforeAll(async () => (smtp = await startFakeSmtp()));
afterAll(async () => smtp.close());
afterEach(async () => {
  await imap?.close();
  imap = undefined;
});

const WRONG = "WRONG-secret-9876";
/** 일반 IMAP 서버처럼: special-use로 휴지통을 알려 줌 */
const genericStorage = () => ({
  INBOX: { messages: [] },
  "": { separator: "/", folders: { Sent: { "special-use": "\\Sent" }, Trash: { "special-use": "\\Trash" }, Work: {} } },
});
const input = (over: Record<string, unknown> = {}) => ({
  preset: "custom",
  email: "me@test.example",
  login: TEST_USER,
  password: TEST_PASS,
  imap: { host: "127.0.0.1", port: imap?.port ?? 1, security: "tls" },
  smtp: { host: "127.0.0.1", port: smtp.port, security: "tls" },
  allowPrivateHost: true,
  ...over,
});
const manager = () => new AccountManager(undefined, { trustSelfSignedForTests: true });
const statuses = (r: { steps: { id: string; status: string }[] }) => Object.fromEntries(r.steps.map((s) => [s.id, s.status]));

describe("연결 테스트", () => {
  it("성공: 주소 → IMAP 로그인 → 폴더·휴지통 → SMTP 로그인, 메일은 보내지 않음", async () => {
    imap = await startFakeImap(genericStorage(), ["ID", "UIDPLUS", "MOVE", "SPECIAL-USE"]);
    const r = await manager().test(input());
    expect(statuses(r)).toEqual({ address: "ok", imap: "ok", folders: "ok", smtp: "ok" });
    expect(r.ok).toBe(true);
    expect(r.trash).toBe("Trash");
    expect(r.capabilities).toContain("UIDPLUS");
    expect(smtp.received()).toBe(0);
  });

  it("로그인 실패: IMAP·SMTP 둘 다 실패로, 비밀번호는 결과 어디에도 없음", async () => {
    imap = await startFakeImap(naverLikeStorage(), ["ID", "UIDPLUS", "MOVE"]);
    const r = await manager().test(input({ password: WRONG }));
    expect(statuses(r)).toEqual({ address: "ok", imap: "fail", folders: "skip", smtp: "fail" });
    expect(r.ok).toBe(false);
    expect(r.steps.find((s) => s.id === "imap")!.message).toContain("로그인 실패");
    expect(JSON.stringify(r)).not.toContain(WRONG);
  });

  it("접속 불가(닫힌 포트): 서버에 접속할 수 없다고 안내", async () => {
    const closed = createNetServer();
    await new Promise<void>((r) => closed.listen(0, "127.0.0.1", () => r()));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((r) => closed.close(() => r()));
    const r = await manager().test(input({ imap: { host: "127.0.0.1", port, security: "tls" }, smtp: { host: "127.0.0.1", port, security: "tls" } }));
    expect(statuses(r)).toMatchObject({ imap: "fail", smtp: "fail" });
    expect(r.steps.find((s) => s.id === "imap")!.message).toContain("접속할 수 없습니다");
    expect(r.steps.find((s) => s.id === "smtp")!.message).toContain("접속할 수 없습니다");
  });

  it("TLS 오류: 인증서를 믿을 수 없는 서버에는 연결하지 않음 (자체 서명 인증서)", async () => {
    imap = await startFakeImap(naverLikeStorage(), ["ID", "UIDPLUS", "MOVE"]);
    const r = await new AccountManager(undefined).test(input());
    expect(statuses(r)).toMatchObject({ imap: "fail", smtp: "fail" });
    expect(r.steps.find((s) => s.id === "imap")!.message).toContain("암호화(TLS)");
    expect(r.steps.find((s) => s.id === "smtp")!.message).toContain("암호화(TLS)");
  });

  it("CAPABILITY: 일반 서버에 UIDPLUS가 없으면 경고(대량 막힘), MOVE가 없으면 옮기기 불가 경고, Gmail은 그대로", async () => {
    imap = await startFakeImap(genericStorage(), ["ID", "MOVE", "SPECIAL-USE"]);
    const a = await manager().test(input());
    expect(statuses(a)).toMatchObject({ imap: "warn", folders: "ok", smtp: "ok" });
    expect(a.ok).toBe(true);
    expect(a.steps.find((s) => s.id === "imap")!.message).toContain("UIDPLUS");
    await imap.close();

    imap = await startFakeImap(naverLikeStorage(), ["ID"]);
    const b = await manager().test(input());
    expect(b.steps.find((s) => s.id === "imap")!.message).toContain("MOVE");
    await imap.close();

    imap = await startFakeImap(gmailLikeStorage(), ["ID", "MOVE", "SPECIAL-USE", "X-GM-EXT-1"]);
    const c = await manager().test(input({ preset: "gmail" }));
    expect(statuses(c)).toEqual({ address: "ok", imap: "ok", folders: "ok", smtp: "ok" });
    expect(c.trash).toBe("[Gmail]/Trash");
  });

  it("휴지통을 못 찾으면 경고와 함께 고를 폴더 목록을 준다 (이름만 보고 추측하지 않음, 후보는 안내)", async () => {
    imap = await startFakeImap({ INBOX: { messages: [] }, "": { separator: "/", folders: { Archive: {}, Old: {} } } }, ["ID", "UIDPLUS", "MOVE"]);
    const r = await manager().test(input());
    expect(statuses(r)).toMatchObject({ folders: "warn" });
    expect(r.ok).toBe(true);
    expect(r.trash).toBeUndefined();
    expect(r.folders).toEqual(expect.arrayContaining(["INBOX", "Archive", "Old"]));
    await imap.close();

    imap = await startFakeImap(naverLikeStorage(), ["ID", "UIDPLUS", "MOVE"]);
    const n = await manager().test(input());
    expect(n.steps.find((s) => s.id === "folders")!.message).toContain("후보: 휴지통");
    // 고른 휴지통을 넣고 다시 시험하면 통과
    const n2 = await manager().test(input({ folders: { trash: "휴지통" } }));
    expect(statuses(n2)).toMatchObject({ folders: "ok" });
    expect(n2.trash).toBe("휴지통");
  });

  it("STARTTLS를 지원하지 않는 서버에는 암호화 없이 로그인하지 않음", async () => {
    imap = await startFakeImap(naverLikeStorage(), ["ID", "UIDPLUS", "MOVE"], { secure: false });
    const plainSmtp = await startFakeSmtp({ secure: false, noStartTls: true });
    try {
      const r = await manager().test(input({ imap: { host: "127.0.0.1", port: imap.port, security: "starttls" }, smtp: { host: "127.0.0.1", port: plainSmtp.port, security: "starttls" } }));
      expect(statuses(r)).toMatchObject({ imap: "fail", smtp: "fail" });
    } finally {
      await plainSmtp.close();
    }
  });
});

describe("내부망(사설 IP) 서버는 기본 차단", () => {
  it("사설·로컬 주소 판별", () => {
    for (const a of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.0.10", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:192.168.1.1"]) expect(isPrivateAddress(a), a).toBe(true);
    for (const a of ["8.8.8.8", "142.250.1.109", "125.209.238.100", "2404:6800:4004:80c::200a"]) expect(isPrivateAddress(a), a).toBe(false);
  });

  it("허용을 켜지 않으면 로컬 주소에 접속하지 않고, 화면이 허용 토글을 보이도록 privateHost를 알림", async () => {
    imap = await startFakeImap(naverLikeStorage(), ["ID", "UIDPLUS", "MOVE"]);
    const r = await manager().test(input({ allowPrivateHost: false }));
    expect(statuses(r)).toEqual({ address: "fail", imap: "skip", folders: "skip", smtp: "skip" });
    expect(r.privateHost).toBe(true);
    expect(r.steps[0]!.message).toContain("내부망 서버 허용");
  });

  it("이름이 사설 IP로 풀려도 차단, 못 풀면 주소 오류 (DNS는 가짜)", async () => {
    const lookup = async (h: string) => {
      if (h === "intranet.example") return ["10.0.0.5"];
      if (h === "public.example") return ["203.0.113.10"];
      throw Object.assign(new Error("nf"), { code: "ENOTFOUND" });
    };
    const m = new AccountManager(undefined, { lookup, check: undefined });
    const a = await m.test(input({ allowPrivateHost: false, imap: { host: "intranet.example", port: 993, security: "tls" }, smtp: { host: "intranet.example", port: 465, security: "tls" } }));
    expect(a.privateHost).toBe(true);
    const b = await m.test(input({ allowPrivateHost: false, imap: { host: "nope.example", port: 993, security: "tls" }, smtp: { host: "nope.example", port: 465, security: "tls" } }));
    expect(b.steps[0]!.message).toContain("주소를 찾을 수 없습니다");
    expect(b.privateHost).toBeUndefined();
  });
});

describe("POST /api/accounts/test", () => {
  let server: Server | undefined;
  afterEach(async () => {
    await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
    server = undefined;
  });

  it("웹 UI에서 보낸 요청만 받고, 응답에 비밀번호가 없으며, 잘못된 입력은 400", async () => {
    imap = await startFakeImap(naverLikeStorage(), ["ID", "UIDPLUS", "MOVE"]);
    const service = new MailService([]);
    server = createHttpServer(service, { bulk: new BulkService(service), accounts: manager() });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const post = (body: unknown, headers: Record<string, string> = { origin: base, "x-mailfold": "1" }) =>
      fetch(`${base}/api/accounts/test`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

    expect((await post(input(), { origin: base })).status).toBe(403);
    const ok = await post(input());
    expect(ok.status).toBe(200);
    const text = await ok.text();
    expect(JSON.parse(text)).toMatchObject({ ok: true });
    expect(text).not.toContain(TEST_PASS);

    const fail = await (await post(input({ password: WRONG }))).text();
    expect(fail).not.toContain(WRONG);

    const bad = await post(input({ imap: { host: "http://x/y", port: 993, security: "tls" }, password: WRONG }));
    expect(bad.status).toBe(400);
    expect(await bad.text()).not.toContain(WRONG);

    const presets = await (await fetch(`${base}/api/account-presets`)).json();
    expect(presets.presets.map((p: { id: string }) => p.id)).toEqual(["gmail", "naver", "daum", "kakao", "icloud", "outlook"]);
  });
});
