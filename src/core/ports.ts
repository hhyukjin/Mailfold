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
  /** 연결을 닫습니다. */
  close(): Promise<void>;
}
