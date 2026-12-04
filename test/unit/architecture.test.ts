import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * 의존 규칙 (docs/architecture.md §2):
 * - core는 imapflow, nodemailer, mailparser, MCP SDK, infra, IMAP 구현을 import하지 않는다.
 * - adapters는 IMAP 라이브러리를 직접 쓰지 않는다 (안전 규칙을 우회할 길을 없앰).
 */
function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : [],
  );
}
const imports = (file: string) => [...readFileSync(file, "utf8").matchAll(/from\s+["']([^"']+)["']/g)].map((m) => m[1]!);

describe("모듈 의존 규칙", () => {
  it("core는 외부 메일 라이브러리·MCP·infra를 모른다", () => {
    const banned = /^(imapflow|nodemailer|mailparser|@modelcontextprotocol)|\/infra\/|\/providers\/imap-|\/adapters\//;
    const bad = files("src/core").flatMap((f) => imports(f).filter((i) => banned.test(i)).map((i) => `${f} → ${i}`));
    expect(bad).toEqual([]);
  });
  it("adapters는 imapflow를 직접 쓰지 않는다", () => {
    const bad = files("src/adapters").flatMap((f) => imports(f).filter((i) => /^imapflow|\/providers\/imap-/.test(i)).map((i) => `${f} → ${i}`));
    expect(bad).toEqual([]);
  });
  it("코드 어디에서도 EXPUNGE 계열 명령을 쓰지 않는다", () => {
    const bad = files("src").filter((f) => /messageDelete|\bexpunge\s*\(|EXPUNGE/.test(readFileSync(f, "utf8").replace(/\/\/.*$|\/\*[\s\S]*?\*\/|^\s*\*.*$/gm, "")));
    expect(bad).toEqual([]);
  });
});
