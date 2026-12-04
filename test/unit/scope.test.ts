import { describe, expect, it } from "vitest";
import { resolveExplicitFolders, resolveScope } from "../../src/core/scope.js";
import type { FolderInfo } from "../../src/core/types.js";

const f = (path: string, role?: FolderInfo["role"], extra: Partial<FolderInfo> = {}): FolderInfo => ({
  path,
  name: path.split("/").pop()!,
  delimiter: "/",
  flags: [],
  selectable: true,
  ...(role ? { role, roleSource: "server" as const } : {}),
  ...extra,
});

// probe(2026-11-26)로 확인한 실제 폴더 구성
const gmail = [
  f("INBOX", "inbox"),
  f("[Gmail]", undefined, { selectable: false }),
  f("[Gmail]/별표편지함", "flagged"),
  f("[Gmail]/보낸편지함", "sent"),
  f("[Gmail]/임시보관함", "drafts"),
  f("[Gmail]/전체보관함", "all"),
  f("[Gmail]/스팸함", "junk"),
  f("[Gmail]/휴지통", "trash"),
  f("[Gmail]/중요", "important"),
];
const naver = [
  f("INBOX", "inbox"),
  f("Sent Messages", "sent"),
  f("Drafts", "drafts"),
  f("Junk", "junk"),
  f("Deleted Messages", "trash"),
  f("SNS"),
  f("내게쓴메일함"),
  f("청구·결제"),
  f("카페"),
  f("프로모션"),
];

describe("scope 해석", () => {
  it("Gmail default = 전체보관함 하나 (label 중복 없이 전체)", () => {
    expect(resolveScope("gmail", gmail)).toEqual(["[Gmail]/전체보관함"]);
  });
  it("Gmail inbox / all", () => {
    expect(resolveScope("gmail", gmail, "inbox")).toEqual(["INBOX"]);
    expect(resolveScope("gmail", gmail, "all")).toEqual(["[Gmail]/전체보관함", "[Gmail]/스팸함"]);
  });
  it("네이버 default = INBOX + 분류 폴더 (보낸·임시·스팸·휴지통 제외)", () => {
    expect(resolveScope("imap", naver)).toEqual(["INBOX", "SNS", "내게쓴메일함", "청구·결제", "카페", "프로모션"]);
  });
  it("네이버 all = 위 + 보낸메일함 + 스팸, 휴지통은 여전히 제외", () => {
    const all = resolveScope("imap", naver, "all");
    expect(all).toContain("Sent Messages");
    expect(all).toContain("Junk");
    expect(all).not.toContain("Deleted Messages");
    expect(all).not.toContain("Drafts");
  });
  it("어떤 scope에도 휴지통은 들어가지 않는다", () => {
    for (const s of ["default", "inbox", "all"] as const) {
      expect(resolveScope("gmail", gmail, s)).not.toContain("[Gmail]/휴지통");
      expect(resolveScope("imap", naver, s)).not.toContain("Deleted Messages");
    }
  });
  it("이름으로만 휴지통처럼 보이는 폴더(name-guess)는 분류 폴더로 넣지 않는다", () => {
    const folders = [f("INBOX", "inbox"), f("휴지통", "trash", { roleSource: "name-guess" }), f("업무")];
    expect(resolveScope("imap", folders)).toEqual(["INBOX", "업무"]);
  });
  it("Gmail에 \\All이 없으면 일반 IMAP 규칙으로 대신한다", () => {
    expect(resolveScope("gmail", [f("INBOX", "inbox"), f("Work")])).toEqual(["INBOX", "Work"]);
  });
  it("선택할 수 없는 폴더는 빠진다", () => {
    expect(resolveScope("imap", [f("INBOX", "inbox"), f("parent", undefined, { selectable: false })])).toEqual(["INBOX"]);
  });
});

describe("folders 직접 지정", () => {
  it("있는 폴더는 그대로, 대소문자만 다르면 실제 경로로 바꾼다", () => {
    expect(resolveExplicitFolders("naver1", naver, ["프로모션", "inbox"])).toEqual(["프로모션", "INBOX"]);
  });
  it("없는 폴더는 있는 폴더 목록과 함께 NOT_FOUND", () => {
    expect(() => resolveExplicitFolders("naver1", naver, ["광고"])).toThrow(/광고.*없습니다/);
  });
  it("선택할 수 없는 폴더는 거부", () => {
    expect(() => resolveExplicitFolders("gmail1", gmail, ["[Gmail]"])).toThrow(/없습니다/);
  });
});
