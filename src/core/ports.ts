/**
 * core가 바깥(메일 서버, 저장소)과 이야기하는 통로(port).
 * 실제 구현은 providers/·infra/에 있고, 테스트에서는 메모리 가짜 구현을 끼웁니다.
 * core는 이 interface만 알고 imapflow를 직접 쓰지 않습니다.
 */
import type { Filter } from "./filter.js";
import type { AccountInfo, FolderSearchResult, FolderWithCounts, MessageDetail, MessageSummary } from "./types.js";

export interface SummaryOptions {
  /** 한 번에 가져올 UID 수 (기본 250) */
  batchSize?: number;
}

export interface DetailOptions {
  maxChars: number;
  includeHeaders?: boolean;
}

export interface MailProvider {
  readonly account: AccountInfo;
  /** 폴더 목록과 메일 수. withCounts=false면 STATUS를 생략해 빠릅니다. */
  listFolders(opts?: { withCounts?: boolean }): Promise<FolderWithCounts[]>;
  /** 한 폴더에서 조건에 맞는 UID를 찾습니다 (메일 서버가 검색). 읽기 전용으로 엽니다. */
  search(folder: string, filter: Filter): Promise<FolderSearchResult>;
  /** header 요약을 배치로 가져옵니다. UID 순서는 보장하지 않습니다. 읽음 표시는 바뀌지 않습니다. */
  fetchSummaries(folder: string, uidValidity: string, uids: number[], opts?: SummaryOptions): Promise<MessageSummary[]>;
  /** 한 통의 본문. 읽음 표시는 바뀌지 않습니다. UIDVALIDITY가 다르면 오류입니다. */
  fetchDetail(folder: string, uidValidity: string, uid: number, opts: DetailOptions): Promise<MessageDetail>;
  /** header cache를 미리 채웁니다 (선택 기능). */
  warm?(folder: string): Promise<WarmResult>;
  /** 연결을 닫습니다. */
  close(): Promise<void>;
}

export interface WarmResult {
  added: number;
  updated: number;
  removed: number;
}

/**
 * header 요약 cache (2026-12-04 결정).
 * 네이버는 header를 받는 속도가 초당 약 20통이라, 한 번 받은 header를 로컬에 저장하고
 * 이후에는 새 메일의 header와 읽음 표시 변화만 반영합니다. 메일 본문은 저장하지 않습니다.
 */
export interface CachedRow {
  uid: number;
  date: string;
  fromName?: string;
  fromAddress: string;
  subject: string;
  size: number;
  flags: string[];
  labels?: string[];
  gmailMessageId?: string;
}

export interface FolderCacheState {
  uidValidity: string;
  /** 마지막으로 전체 동기화를 끝낸 시각 (ms). 한 번도 끝내지 못했으면 undefined */
  syncedAt?: number;
}

export interface SummaryCache {
  folderState(account: string, folder: string): FolderCacheState | undefined;
  /** UIDVALIDITY가 바뀌었거나 처음 보는 폴더: 기존 행을 모두 지우고 새로 시작합니다. */
  resetFolder(account: string, folder: string, uidValidity: string): void;
  markSynced(account: string, folder: string, at: number): void;
  cachedUids(account: string, folder: string): number[];
  upsert(account: string, folder: string, rows: CachedRow[]): void;
  updateFlags(account: string, folder: string, updates: Array<{ uid: number; flags: string[]; labels?: string[] }>): void;
  remove(account: string, folder: string, uids: number[]): void;
  get(account: string, folder: string, uids: number[]): CachedRow[];
  close(): void;
}
