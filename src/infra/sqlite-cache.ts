/**
 * SummaryCache의 SQLite 구현. Node 내장 node:sqlite를 써서 별도 native 모듈이 필요 없습니다.
 *
 * - 저장하는 것: 폴더별 UIDVALIDITY, 메일별 날짜·보낸 사람·제목(최대 200자)·크기·flag·(Gmail) label·메시지 ID
 * - 저장하지 않는 것: 메일 본문, 첨부, 비밀번호
 * - 파일은 기본 data/mailfold-cache.sqlite (git 제외). 지워도 다음 실행 때 다시 채워집니다.
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { CachedRow, FolderCacheState, SummaryCache } from "../core/ports.js";

const SCHEMA_VERSION = 1;

export class SqliteSummaryCache implements SummaryCache {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    const version = (this.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
    if (version !== SCHEMA_VERSION) {
      // cache라서 형식이 바뀌면 지우고 다시 채웁니다.
      this.db.exec("DROP TABLE IF EXISTS messages; DROP TABLE IF EXISTS folders;");
      this.db.exec(`
        CREATE TABLE folders (
          account TEXT NOT NULL, folder TEXT NOT NULL,
          uid_validity TEXT NOT NULL, synced_at INTEGER,
          PRIMARY KEY (account, folder)
        );
        CREATE TABLE messages (
          account TEXT NOT NULL, folder TEXT NOT NULL, uid INTEGER NOT NULL,
          date TEXT NOT NULL, from_name TEXT, from_address TEXT NOT NULL, subject TEXT NOT NULL,
          size INTEGER NOT NULL, flags TEXT NOT NULL, labels TEXT, gmail_msgid TEXT,
          PRIMARY KEY (account, folder, uid)
        ) WITHOUT ROWID;
        PRAGMA user_version = ${SCHEMA_VERSION};
      `);
    }
  }

  folderState(account: string, folder: string): FolderCacheState | undefined {
    const r = this.db.prepare("SELECT uid_validity, synced_at FROM folders WHERE account = ? AND folder = ?").get(account, folder) as
      | { uid_validity: string; synced_at: number | null }
      | undefined;
    if (!r) return undefined;
    return { uidValidity: r.uid_validity, ...(r.synced_at != null ? { syncedAt: r.synced_at } : {}) };
  }

  resetFolder(account: string, folder: string, uidValidity: string): void {
    this.tx(() => {
      this.db.prepare("DELETE FROM messages WHERE account = ? AND folder = ?").run(account, folder);
      this.db
        .prepare("INSERT INTO folders (account, folder, uid_validity, synced_at) VALUES (?, ?, ?, NULL) ON CONFLICT(account, folder) DO UPDATE SET uid_validity = excluded.uid_validity, synced_at = NULL")
        .run(account, folder, uidValidity);
    });
  }

  markSynced(account: string, folder: string, at: number): void {
    this.db.prepare("UPDATE folders SET synced_at = ? WHERE account = ? AND folder = ?").run(at, account, folder);
  }

  lastSynced(account: string): number | undefined {
    const r = this.db.prepare("SELECT MAX(synced_at) AS at FROM folders WHERE account = ?").get(account) as { at: number | null } | undefined;
    return r?.at ?? undefined;
  }

  cachedUids(account: string, folder: string): number[] {
    const rows = this.db.prepare("SELECT uid FROM messages WHERE account = ? AND folder = ? ORDER BY uid").all(account, folder) as Array<{ uid: number }>;
    return rows.map((r) => r.uid);
  }

  upsert(account: string, folder: string, rows: CachedRow[]): void {
    if (rows.length === 0) return;
    const stmt = this.db.prepare(`
      INSERT INTO messages (account, folder, uid, date, from_name, from_address, subject, size, flags, labels, gmail_msgid)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(account, folder, uid) DO UPDATE SET
        date = excluded.date, from_name = excluded.from_name, from_address = excluded.from_address,
        subject = excluded.subject, size = excluded.size, flags = excluded.flags,
        labels = excluded.labels, gmail_msgid = excluded.gmail_msgid`);
    this.tx(() => {
      for (const r of rows) {
        stmt.run(
          account, folder, r.uid, r.date, r.fromName ?? null, r.fromAddress, r.subject, r.size,
          JSON.stringify(r.flags), r.labels ? JSON.stringify(r.labels) : null, r.gmailMessageId ?? null,
        );
      }
    });
  }

  updateFlags(account: string, folder: string, updates: Array<{ uid: number; flags: string[]; labels?: string[] }>): void {
    if (updates.length === 0) return;
    const withLabels = this.db.prepare("UPDATE messages SET flags = ?, labels = ? WHERE account = ? AND folder = ? AND uid = ?");
    const flagsOnly = this.db.prepare("UPDATE messages SET flags = ? WHERE account = ? AND folder = ? AND uid = ?");
    this.tx(() => {
      for (const u of updates) {
        if (u.labels) withLabels.run(JSON.stringify(u.flags), JSON.stringify(u.labels), account, folder, u.uid);
        else flagsOnly.run(JSON.stringify(u.flags), account, folder, u.uid);
      }
    });
  }

  remove(account: string, folder: string, uids: number[]): void {
    if (uids.length === 0) return;
    const stmt = this.db.prepare("DELETE FROM messages WHERE account = ? AND folder = ? AND uid = ?");
    this.tx(() => {
      for (const uid of uids) stmt.run(account, folder, uid);
    });
  }

  get(account: string, folder: string, uids: number[]): CachedRow[] {
    if (uids.length === 0) return [];
    const out: CachedRow[] = [];
    // SQLite 변수 개수 제한을 피하려고 나눠서 읽습니다.
    for (let i = 0; i < uids.length; i += 500) {
      const part = uids.slice(i, i + 500);
      const rows = this.db
        .prepare(`SELECT * FROM messages WHERE account = ? AND folder = ? AND uid IN (${part.map(() => "?").join(",")})`)
        .all(account, folder, ...part) as Array<Record<string, unknown>>;
      for (const r of rows) {
        out.push({
          uid: r.uid as number,
          date: r.date as string,
          ...(r.from_name ? { fromName: r.from_name as string } : {}),
          fromAddress: r.from_address as string,
          subject: r.subject as string,
          size: r.size as number,
          flags: JSON.parse(r.flags as string) as string[],
          ...(r.labels ? { labels: JSON.parse(r.labels as string) as string[] } : {}),
          ...(r.gmail_msgid ? { gmailMessageId: r.gmail_msgid as string } : {}),
        });
      }
    }
    return out;
  }

  /** 계정을 지울 때 그 계정의 header cache를 모두 지웁니다 (메일 서버의 메일은 그대로). */
  deleteAccount(account: string): void {
    this.tx(() => {
      this.db.prepare("DELETE FROM messages WHERE account = ?").run(account);
      this.db.prepare("DELETE FROM folders WHERE account = ?").run(account);
    });
  }

  close(): void {
    if (this.db.isOpen) this.db.close();
  }

  private tx(fn: () => void) {
    this.db.exec("BEGIN");
    try {
      fn();
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
}
