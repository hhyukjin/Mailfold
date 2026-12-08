/**
 * 계정별 동작 규칙 (core/rules.ts, docs/design-accounts.md §3.1):
 * Gmail·네이버·일반 IMAP을 나누고, 일반 IMAP 서버에 네이버 안내 문구가 나오지 않는지,
 * UIDPLUS 없는 일반 서버에서 대량 이동을 막는지 확인합니다.
 */
import { describe, expect, it } from "vitest";
import { BulkService, MemoryAuditLog } from "../../src/core/bulk.js";
import type { MailfoldError } from "../../src/core/errors.js";
import { MailService } from "../../src/core/mail-service.js";
import { PROFILE_RULES, profileOf, rulesOf } from "../../src/core/rules.js";
import { checkFolderRoom, checkTrashRoom, GENERIC_TRASH_NOTE, TRASH_RECOVERY_NOTE, trashNoteFor } from "../../src/core/write-guards.js";
import { account, makeMessages, MemoryProvider } from "../support/memory-provider.js";

const daum = () => ({ ...account("daum1", "imap"), provider: "daum", providerLabel: "다음" });

describe("계정 규칙", () => {
  it("profile: 설정이 없으면 gmail → gmail, naver → naver, 그 밖의 IMAP → generic", () => {
    expect(profileOf(account("gmail1", "gmail"))).toBe("gmail");
    expect(profileOf(account("naver1", "imap"))).toBe("naver");
    expect(profileOf(daum())).toBe("generic");
    expect(profileOf({ ...daum(), profile: "naver" })).toBe("naver");
    expect(rulesOf(account("gmail1", "gmail"))).toEqual(PROFILE_RULES.gmail);
    expect(rulesOf(daum())).toMatchObject({ folderVisibleLimit: 5000, trashPerJob: 1000, bulkNeedsUidplus: true });
    // 한도만 계정별로 바꿀 수 있고, Gmail에는 적용하지 않음
    expect(rulesOf({ ...daum(), limits: { folderVisibleLimit: null, trashPerJob: 300 } })).toMatchObject({ folderVisibleLimit: null, trashPerJob: 300, bulkNeedsUidplus: true });
    expect(rulesOf({ ...account("gmail1", "gmail"), limits: { trashPerJob: 1 } }).trashPerJob).toBeNull();
  });

  it("일반 IMAP 서버의 한도·안내 문구에는 '네이버'가 나오지 않는다", async () => {
    const p = new MemoryProvider(daum(), { INBOX: { role: "inbox", messages: [] }, 정리: { messages: makeMessages(4950) }, Trash: { role: "trash", messages: [] } });
    const trashErr = (() => {
      try {
        checkTrashRoom(p, 1001);
      } catch (e) {
        return e as MailfoldError;
      }
    })()!;
    expect(trashErr.message).toContain("다음 휴지통으로는 한 번에 1,000통까지만");
    expect(trashErr.message).not.toContain("네이버");
    const folderErr = await checkFolderRoom(p, "정리", 10).catch((e: MailfoldError) => e);
    expect((folderErr as MailfoldError).message).toContain("폴더 표시 제한을 모르므로 폴더당 5000통을 안전 한도로");
    expect((folderErr as MailfoldError).message).not.toContain("네이버");
    expect(trashNoteFor(daum())).toBe(GENERIC_TRASH_NOTE);
    expect(trashNoteFor(account("naver1", "imap"))).toBe(TRASH_RECOVERY_NOTE);
    expect(trashNoteFor(account("gmail1", "gmail"))).toBeUndefined();
    // 한도를 끄면 확인하지 않음
    const free = new MemoryProvider({ ...daum(), limits: { folderVisibleLimit: null, trashPerJob: null } }, { 정리: { messages: makeMessages(4950) } });
    expect(() => checkTrashRoom(free, 5000)).not.toThrow();
    await expect(checkFolderRoom(free, "정리", 100)).resolves.toBeUndefined();
  });

  it("UIDPLUS가 없는 일반 IMAP 서버는 대량 이동·휴지통 계획을 거부하고, 있으면 만든다", async () => {
    const make = (caps: string[]) => {
      const p = new MemoryProvider(daum(), {
        INBOX: { role: "inbox", messages: makeMessages(5, () => ({ from: "ad@shop.example" })) },
        정리: { messages: [] },
        Trash: { role: "trash", messages: [] },
      });
      Object.assign(p, { capabilities: async () => caps });
      const audit = new MemoryAuditLog();
      const service = new MailService([p], { audit });
      return new BulkService(service, { audit, now: () => Date.parse("2026-12-08T00:00:00Z") });
    };
    const filter = { accounts: ["daum1"], fromDomain: ["shop.example"] };
    const err = (await make(["IMAP4rev1", "MOVE"]).plan({ action: "trash", filter }).catch((e) => e)) as MailfoldError;
    expect(err.code).toBe("VALIDATION");
    expect(err.message).toContain("UIDPLUS 없음");
    await expect(make(["IMAP4rev1", "MOVE"]).plan({ action: "move", filter, destination: "정리" })).rejects.toThrow("UIDPLUS");
    // 읽음 표시 같은 flag 작업은 위치가 바뀌지 않으므로 허용
    await expect(make(["IMAP4rev1"]).plan({ action: "mark_read", filter })).resolves.toMatchObject({ action: "mark_read" });
    const ok = await make(["IMAP4rev1", "MOVE", "UIDPLUS"]).plan({ action: "trash", filter });
    expect(ok.warnings).toContain(GENERIC_TRASH_NOTE);
    expect(ok.warnings.join(" ")).not.toContain("네이버 휴지통");
  });
});
