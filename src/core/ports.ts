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
  /** 웹 UI 원본 모양 보기용: 원래 HTML과 cid 이미지도 돌려줍니다. MCP는 쓰지 않습니다 (글자 본문은 그대로). */
  withHtml?: boolean;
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
  /** cache를 마지막으로 맞춘 때 (선택 기능, 화면 표시용) */
  cacheSyncedAt?(): number | undefined;
  /** 서버 CAPABILITY 목록 (선택 기능). 일반 IMAP 서버의 대량 작업 가능 여부(UIDPLUS) 판단에 씁니다 */
  capabilities?(): Promise<string[]>;

  // ---- 쓰기 (2단계, docs/architecture.md §6.5, §7) ----
  // 공통 규칙
  // - uidValidity가 현재 값과 다르면 아무것도 하지 않고 UidValidityChangedError를 던집니다.
  // - 폴더는 SELECT(쓰기)로 열고, EXPUNGE는 절대 보내지 않습니다 (MOVE / UID STORE만).
  // - 이미 사라진 UID는 오류가 아니라 결과에서 빠집니다 (멱등).
  // - 보관(archive)은 core가 조합합니다: Gmail = INBOX에서 빼기(move 또는 label), 네이버 = setFlags({ seen: true })만.

  /** 다른 폴더(Gmail은 label 폴더)로 옮깁니다. 휴지통으로 옮길 때는 trash를 씁니다. */
  move(folder: string, uidValidity: string, uids: number[], destination: string): Promise<MoveResult>;
  /** 읽음(\Seen)·별표(\Flagged)를 켜거나 끕니다. 지정하지 않은 flag는 그대로 둡니다. */
  setFlags(folder: string, uidValidity: string, uids: number[], change: FlagChange): Promise<FlagResult>;
  /**
   * 휴지통으로 옮깁니다. 휴지통은 서버 special-use(\Trash) 또는 설정한 폴더만 쓰고, 못 찾으면 거부합니다.
   * 휴지통 폴더 자체가 대상이면 거부합니다 (영구 삭제와 같아지므로).
   */
  trash(folder: string, uidValidity: string, uids: number[]): Promise<MoveResult>;
  /**
   * 원본은 그대로 두고 다른 폴더에 복사합니다 (UID COPY). Gmail에서는 label 추가와 같습니다.
   * Gmail 전체보관함(\All)에서 MOVE하면 결과가 불확실하므로, 그때는 core가 이것으로 label만 붙입니다.
   * 결과 형식은 move와 같고 moved = 복사한 원본 UID입니다.
   */
  copy(folder: string, uidValidity: string, uids: number[], destination: string): Promise<MoveResult>;
  /** 폴더(Gmail은 label)를 만듭니다. 이미 있으면 created=false. */
  createFolder(path: string): Promise<CreateFolderResult>;
  /** 연결을 닫습니다. */
  close(): Promise<void>;
}

/** 원래 UID → 옮겨진 폴더의 새 UID (UIDPLUS COPYUID). undo에 씁니다. */
export interface UidMapping {
  from: number;
  to: number;
}

export interface MoveResult {
  /** 실제로 옮긴 UID (이미 없던 UID는 빠짐) */
  moved: number[];
  destination: string;
  /** 서버가 COPYUID를 알려 주면 채웁니다. 없으면 undo는 Message-ID 검색으로 대신합니다. */
  destinationUidValidity?: string;
  uidMap: UidMapping[];
}

/** true = 켜기, false = 끄기, undefined = 그대로 */
export interface FlagChange {
  seen?: boolean;
  flagged?: boolean;
}

export interface FlagResult {
  /** 바뀐 UID (이미 없던 UID는 빠짐) */
  updated: number[];
}

export interface CreateFolderResult {
  path: string;
  created: boolean;
}

/**
 * 쓰기 기록 한 줄 = 한 배치 (docs/architecture.md §4.5). 되돌리기(undo)의 근거입니다.
 * kind: move = 옮김(from에서 빠짐), copy = label 추가(from에 그대로), flags = 표시 변경.
 */
export interface AuditEntry {
  at: string;
  jobId?: string;
  planId?: string;
  /** 이 기록이 되돌리기 job의 것이면 되돌린 원래 job */
  undoOf?: string;
  via: "mcp" | "web" | "script";
  account: string;
  action: string;
  kind: "move" | "copy" | "flags";
  from: { folder: string; uidValidity: string; uids: number[] };
  to?: { folder: string; uidValidity?: string; uidMap: UidMapping[] };
  /** flags: 적용한 변경과, 실제로 상태가 바뀐(이전 값이 달랐던) UID */
  flags?: { change: FlagChange; changed: number[] };
  // 이전 버전이 남긴 labels 필드(Gmail 휴지통 이동 전 label)는 더 쓰지 않습니다. 기존 줄에 있어도 무시합니다 (§7.5).
  ok: boolean;
  error?: string;
}

/** audit 기록 저장소. 기본 구현은 data/audit.jsonl (infra/jsonl-audit.ts) */
export interface AuditLog {
  append(entry: AuditEntry): void;
  byJob(jobId: string): AuditEntry[];
  /** 이 job을 되돌린 기록 (이미 되돌렸는지 확인용) */
  undoOf(jobId: string): AuditEntry[];
  /** 모든 기록 (오래된 순). 휴지통 메일의 원래 위치를 찾을 때 씁니다. */
  all(): AuditEntry[];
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
  /** 계정의 폴더 중 가장 최근에 맞춘 때 (ms). 없으면 undefined */
  lastSynced(account: string): number | undefined;
  cachedUids(account: string, folder: string): number[];
  upsert(account: string, folder: string, rows: CachedRow[]): void;
  updateFlags(account: string, folder: string, updates: Array<{ uid: number; flags: string[]; labels?: string[] }>): void;
  remove(account: string, folder: string, uids: number[]): void;
  get(account: string, folder: string, uids: number[]): CachedRow[];
  close(): void;
}
