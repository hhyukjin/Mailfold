/**
 * 계정 추가·수정 화면의 "연결 테스트" (docs/design-accounts.md §4.3).
 *
 * 순서: 서버 주소(사설망 차단) → IMAP 로그인·CAPABILITY → 폴더 목록·휴지통 → SMTP 로그인.
 * 읽기만 합니다: 폴더 목록(LIST)만 보고 메일함을 열지 않으며, SMTP도 로그인만 확인하고 메일을 보내지 않습니다.
 * 결과 어디에도 비밀번호가 들어가지 않게, 서버 응답에 비밀번호가 섞여 와도 가립니다.
 */
import type { AccountConfig } from "../config/accounts.js";
import { rulesOf } from "../core/rules.js";
import { checkHost, defaultLookup, type Lookup } from "../infra/net-guard.js";
import { classifyFolders, resolveTrash, TrashNotFoundError } from "../providers/folders.js";
import { createImapClient, explainMailError } from "../providers/imap-client.js";
import { probeSmtp } from "./probe.js";

export type StepId = "address" | "imap" | "folders" | "smtp";
export type StepStatus = "ok" | "warn" | "fail" | "skip";

export interface CheckStep {
  id: StepId;
  status: StepStatus;
  message?: string;
}

export interface AccountCheck {
  /** 저장해도 되는지: fail 단계가 하나도 없음 (warn은 저장 가능, 안내만) */
  ok: boolean;
  steps: CheckStep[];
  /** 사설망 주소라서 막혔는지 (화면이 "내부망 서버 허용"을 보여 줌) */
  privateHost?: boolean;
  capabilities?: string[];
  /** 서버가 알려 준 휴지통 (special-use \Trash 또는 이름으로 찾은 것) */
  trash?: string;
  /** 휴지통을 못 찾았을 때 고를 수 있게 보여 줄 폴더 이름들 (최대 200) */
  folders?: string[];
  /** 이름으로 보아 휴지통일 것 같은 폴더 (화면이 미리 골라 둠, 사용자가 확인해야 저장) */
  trashCandidate?: string;
}

export interface CheckOptions {
  allowPrivateHost?: boolean;
  lookup?: Lookup;
}

export async function checkAccount(account: AccountConfig, opts: CheckOptions = {}): Promise<AccountCheck> {
  const scrub = (s: string | undefined) => (s && account.password ? s.split(account.password).join("••••") : s);
  const steps: CheckStep[] = [];
  const out: AccountCheck = { ok: false, steps };
  const skipRest = (from: StepId[]) => from.forEach((id) => steps.push({ id, status: "skip" }));

  // 1. 서버 주소
  const allow = opts.allowPrivateHost ?? false;
  const lookup = opts.lookup ?? defaultLookup;
  const hosts = [...new Set([account.imap.host, account.smtp.host])];
  const checks = await Promise.all(hosts.map((h) => checkHost(h, allow, lookup)));
  const bad = checks.filter((c) => !c.ok);
  if (bad.length) {
    steps.push({ id: "address", status: "fail", message: bad.map((c) => c.message).join(" ") });
    if (bad.some((c) => c.private)) out.privateHost = true;
    skipRest(["imap", "folders", "smtp"]);
    return out;
  }
  steps.push({ id: "address", status: "ok" });

  // 2~3. IMAP (로그인, CAPABILITY, 폴더·휴지통)
  const client = createImapClient(account);
  let imapOk = false;
  try {
    await client.connect();
    imapOk = true;
    const caps = [...client.capabilities.keys()].sort();
    out.capabilities = caps;
    const notes: string[] = [];
    const rules = rulesOf(account);
    if (!client.capabilities.has("MOVE")) notes.push("이 서버는 MOVE를 지원하지 않아 메일 옮기기·휴지통은 할 수 없습니다 (읽기·읽음·별표만).");
    else if (rules.bulkNeedsUidplus && !client.capabilities.has("UIDPLUS")) notes.push("이 서버는 UIDPLUS가 없어 대량 옮기기·휴지통을 막습니다 (몇 통씩은 가능, 되돌리기가 정확하지 않을 수 있음).");
    steps.push({ id: "imap", status: notes.length ? "warn" : "ok", ...(notes.length ? { message: notes.join(" ") } : {}) });

    try {
      const list = await client.list();
      const classified = classifyFolders(list);
      try {
        out.trash = resolveTrash(account.id, classified, account.trashFolder).path;
        steps.push({ id: "folders", status: "ok", message: `폴더 ${classified.length}개, 휴지통: ${out.trash}` });
      } catch (e) {
        if (!(e instanceof TrashNotFoundError)) throw e;
        out.folders = classified.filter((f) => f.selectable).map((f) => f.path).slice(0, 200);
        if (e.candidate) out.trashCandidate = e.candidate;
        steps.push({
          id: "folders",
          status: "warn",
          message: `휴지통 폴더를 확인하지 못했습니다${e.candidate ? ` (후보: ${e.candidate})` : ""}. 휴지통으로 쓸 폴더를 고르기 전까지 휴지통 보내기는 거부합니다.`,
        });
      }
    } catch (e) {
      steps.push({ id: "folders", status: "fail", message: scrub(explainMailError(account, e)) });
    }
  } catch (e) {
    steps.push({ id: "imap", status: "fail", message: scrub(explainMailError(account, e)) });
    steps.push({ id: "folders", status: "skip" });
  } finally {
    await client.logout().catch(() => client.close());
  }

  // 4. SMTP (IMAP 로그인이 실패해도 따로 확인해 둡니다: 둘 다 고쳐야 하는지 한 번에 알 수 있게)
  const smtp = await probeSmtp(account);
  steps.push(smtp.ok ? { id: "smtp", status: "ok" } : { id: "smtp", status: "fail", message: scrub(smtp.error) });

  out.ok = imapOk && steps.every((s) => s.status !== "fail");
  return out;
}
