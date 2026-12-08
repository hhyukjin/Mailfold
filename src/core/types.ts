/**
 * core가 쓰는 데이터 타입. 외부 라이브러리(imapflow, MCP SDK) 타입에 의존하지 않습니다.
 */
import type { FolderInfo } from "../providers/folders.js";

export type { FolderInfo, FolderRole, RoleSource } from "../providers/folders.js";

export type AccountId = string;
export type ProviderStrategy = "gmail" | "imap";
/** 동작 규칙 묶음 (core/rules.ts) */
export type AccountProfile = "gmail" | "naver" | "generic";

/** core에 보여 주는 계정 정보 (비밀번호 없음) */
export interface AccountInfo {
  id: AccountId;
  alias?: string;
  /** 설정의 표시 이름 (NAME). 웹 UI 닉네임 기본값에 씁니다. */
  name?: string;
  provider: string;
  providerLabel: string;
  strategy: ProviderStrategy;
  email: string;
  /** 동작 규칙 묶음. 없으면 strategy·provider로 정합니다 (core/rules.ts profileOf) */
  profile?: AccountProfile;
  /** 일반 IMAP 계정의 안전 한도 조정 (null = 제한 없음) */
  limits?: { folderVisibleLimit?: number | null; trashPerJob?: number | null };
}

export interface Address {
  name?: string;
  address: string;
}

/** 검색 결과·통계에 쓰는 "header만" 정보 */
export interface MessageSummary {
  /** MessageRef 문자열 */
  id: string;
  account: AccountId;
  folder: string;
  /** ISO 8601, INTERNALDATE(서버 도착 시각) 기준 */
  date: string;
  from: Address;
  subject: string;
  /** bytes (RFC822.SIZE) */
  size: number;
  unread: boolean;
  flagged: boolean;
  /** Gmail만: X-GM-LABELS */
  labels?: string[];
  /** Gmail만: X-GM-MSGID. 같은 메일이 여러 폴더에 보일 때 중복 제거에 씁니다. */
  gmailMessageId?: string;
}

export interface Attachment {
  filename: string;
  size: number;
  contentType: string;
}

export interface MessageDetail extends MessageSummary {
  to: Address[];
  cc: Address[];
  text: string;
  truncated: boolean;
  attachments: Attachment[];
  listUnsubscribe?: string;
  headers?: Record<string, string>;
  /** withHtml을 요청했을 때만: 원래 HTML 본문(정리 전, 웹 UI가 정리해서 씀)과 본문에 박힌(cid) 이미지 */
  html?: string;
  inlineImages?: InlineImage[];
}

export interface InlineImage {
  cid: string;
  contentType: string;
  content: Buffer;
}

export interface FolderWithCounts extends FolderInfo {
  messages?: number;
  unseen?: number;
}

/** 한 계정의 한 폴더에서 검색한 결과 */
export interface FolderSearchResult {
  account: AccountId;
  folder: string;
  uidValidity: string;
  /** 오름차순 UID */
  uids: number[];
}

/** 여러 계정 작업에서 일부 계정만 실패했을 때 */
export interface PartialFailure {
  account: AccountId;
  code: string;
  error: string;
}
