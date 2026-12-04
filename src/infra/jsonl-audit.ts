/**
 * audit 기록을 JSONL 파일(한 줄 = 한 배치)로 남깁니다. docs/architecture.md §4.5.
 * 메일 본문·제목은 쓰지 않고 폴더 경로와 UID만 씁니다. server를 다시 띄워도 undo_job이 이 기록을 씁니다.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { AuditEntry, AuditLog } from "../core/ports.js";

export class JsonlAuditLog implements AuditLog {
  private readonly entries: AuditEntry[] = [];

  constructor(private readonly path: string) {
    mkdirSync(dirname(path), { recursive: true });
    if (existsSync(path)) {
      for (const line of readFileSync(path, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          this.entries.push(JSON.parse(line) as AuditEntry);
        } catch {
          // 깨진 줄(쓰다가 꺼진 경우)은 건너뜁니다.
        }
      }
    }
  }

  append(entry: AuditEntry): void {
    appendFileSync(this.path, `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
    this.entries.push(entry);
  }

  byJob(jobId: string): AuditEntry[] {
    return this.entries.filter((e) => e.jobId === jobId);
  }

  undoOf(jobId: string): AuditEntry[] {
    return this.entries.filter((e) => e.undoOf === jobId);
  }

  all(): AuditEntry[] {
    return this.entries;
  }
}
