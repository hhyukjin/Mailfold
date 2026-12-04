# Mailfold 전체 설계 (Architecture)

- 작성: 2026-12-04
- 상태: 2026-12-04 사용자 검토 반영 (Q1 확정, Q4 확인 절차 추가). 1단계 구현 진행 중
- 범위: 전체 구조, 모듈 경계, 데이터 모델, MCP tool, 대량 정리(bulk cleanup) 안전 흐름, 오류 처리, 테스트, 단계별 계획

---

## 0. 한눈에 보기

| 항목 | 결정 |
|---|---|
| 1순위 | **MCP가 잘 동작하는 것** (claude.ai 커스텀 커넥터, 모바일 포함) |
| 구조 | 순수 `core` library + 얇은 adapter. 지금은 MCP adapter만 만들고, 웹 UI·CLI는 나중에 같은 core 위에 붙입니다 |
| 첫 활용 | 대량 메일 정리. **server 안에서 일괄 처리**하고 모델에는 요약만 돌려줍니다 (CLI 없이 "코드로 감싸기" 효과) |
| 대량 작업 흐름 | `통계(stats)` → `계획(plan, dry-run)` → `실행(apply, 계획에 담긴 메일만)` 의 2단계 확인 |
| 삭제 | 항상 휴지통으로 `MOVE`. 휴지통을 확정할 수 없으면 거부. **EXPUNGE 명령은 코드 어디에서도 보내지 않습니다** |
| 보관(archive) | Gmail = INBOX에서 빼기 (Auto-Expunge 설정 기반, §6.3 검증 항목 있음). 네이버 = 읽음 처리만 하고 제자리 |
| 실행 환경 | 당분간 로컬 PC. 원격(HTTPS + OAuth)은 3단계에서 Cloudflare Tunnel로 붙이고, 호스팅은 그 뒤 |
| 단계 순서 | **원격 MCP(모바일)를 메일 발송보다 먼저** (2026-12-04 사용자 확정) |
| 네이버 휴지통 | 휴지통에 개수 상한이 있는지 확인될 때까지 **네이버 대량 휴지통 이동은 막습니다** (§6.3) |
| 메일 규모 (probe 기준) | 5개 계정, 휴지통 제외 약 6,300통. 이 규모에서는 성능보다 **안전성과 정확성**이 설계의 중심입니다 |

---

## 1. 목표와 비목표

### 목표
1. 여러 Gmail 계정 + 네이버 계정을 하나의 MCP server로 묶어, claude.ai 웹·데스크톱·**모바일**에서 검색·조회·정리합니다.
2. 대량 정리를 **안전하게** 합니다. 모델이 메일을 한 통씩 보지 않고, server가 조건으로 묶어 처리하고 결과만 요약합니다.
3. 규칙(삭제·보관·폴더 해석)은 core 한 곳에만 두고 테스트로 고정합니다. adapter는 입력 검증과 출력 형식만 담당합니다.

### 비목표 (이번 설계 범위 밖)
- 메일 본문 전체를 로컬에 동기화하는 메일 클라이언트 기능
- 여러 사용자(multi-tenant) 지원. Mailfold는 **소유자 한 명**용입니다
- CLI (서버 규모가 커지면 그때 검토)
- 자동 규칙(필터)을 주기적으로 돌리는 기능 (나중에 job 구조 위에 얹을 수 있게만 둡니다)

---

## 2. 전체 구조

```
           claude.ai (웹/데스크톱/모바일)          Claude Code / Desktop (로컬)
                     │ Streamable HTTP + OAuth            │ stdio 또는 localhost HTTP
                     ▼                                    ▼
┌────────────────────────────── adapters ───────────────────────────────┐
│  adapters/mcp   : tool 정의(zod schema), 결과 요약·잘라내기, 오류 변환   │
│  adapters/http  : Streamable HTTP, OAuth(3단계), health                 │
│  (나중) adapters/web, adapters/cli                                      │
└───────────────────────────────┬────────────────────────────────────────┘
                                │ core의 공개 API만 호출
┌──────────────────────────────── core ─────────────────────────────────┐
│ MailService      : 계정/폴더/검색/조회/단건 작업                         │
│ CleanupService   : stats → plan → apply, 보호 규칙, 한도                │
│ JobRunner        : 오래 걸리는 apply를 background로, 진행률·재개         │
│ Policy           : 삭제=휴지통 MOVE, 보관 규칙, 보호 메일 판정            │
│ 타입             : MessageRef, Filter, Plan, Job, AuditEntry ...         │
│ ports(interface) : MailProvider, PlanStore, AuditLog, Clock             │
└───────────────────────────────┬────────────────────────────────────────┘
                                │ ports 구현
┌──────────────────────────── providers / infra ────────────────────────┐
│ providers/imap      : imapflow 기반 공통 IMAP 구현                      │
│ providers/gmail     : X-GM-LABELS, X-GM-MSGID, X-GM-RAW, \All 범위       │
│ providers/naver     : 범위 = INBOX + 분류 폴더, 보관 = 읽음 처리          │
│ infra/connection-pool : 계정별 연결 1개 재사용, 명령 큐, 재접속           │
│ infra/plan-store    : 메모리(1~2단계) → SQLite(4단계)                    │
│ infra/audit-log     : JSONL 파일(1~2단계) → SQLite(4단계)                │
│ config/*            : 이미 있는 ConfigSource (파일 → 암호화 DB)          │
└────────────────────────────────────────────────────────────────────────┘
```

### 의존 규칙
- `adapters → core → ports ← providers/infra` 방향만 허용합니다.
- `core`는 `imapflow`, `nodemailer`, MCP SDK를 import하지 않습니다. 그래서 core 테스트는 **메모리 가짜 provider**만으로 빠르게 돌아갑니다.
- `adapters`는 IMAP을 직접 만지지 않습니다. 안전 규칙을 우회할 길을 구조적으로 없애기 위함입니다.
- 이 규칙은 테스트 하나(import 검사)로 고정합니다 (§10.1).

---

## 3. 디렉터리 배치 (목표)

현재 코드(config, core/message-ref, providers/folders, imap-client, probe)는 그대로 살리고 아래처럼 늘립니다.

```
src/
  config/                 (있음) providers.json, .env, accounts.json → AccountConfig
  core/
    types.ts              Account, FolderInfo, MessageSummary, MessageDetail ...
    message-ref.ts        (있음) 계정+폴더+UIDVALIDITY+UID
    filter.ts             Filter schema, 검증, 정규화
    scope.ts              "어느 폴더를 볼지" 계정 종류별 해석
    policy.ts             보호 메일 판정, 작업 한도, 작업별 허용 여부
    mail-service.ts       목록/검색/조회/단건 작업
    cleanup/
      stats.ts            발신자·도메인·월·폴더별 집계
      plan.ts             계획 생성, fingerprint, 만료
      apply.ts            계획 실행 (배치, 재검증, 부분 실패)
    jobs.ts               JobRunner
    errors.ts             오류 분류 (§9)
    ports.ts              MailProvider, PlanStore, AuditLog, Clock
  providers/
    folders.ts            (있음) 역할 분류, resolveTrash
    imap-client.ts        (있음) 클라이언트 생성, 오류 설명
    imap-provider.ts      MailProvider 공통 구현
    gmail.ts              Gmail 전략
    naver.ts              네이버(일반 IMAP) 전략
    search-compiler.ts    Filter → IMAP SEARCH / X-GM-RAW
    uid-batches.ts        UID 목록 → "1:50,52,60:90" 묶음
  infra/
    connection-pool.ts
    plan-store.ts
    audit-log.ts
  adapters/
    mcp/
      server.ts           McpServer 생성, tool 등록
      tools/*.ts          tool별 schema + handler (얇게)
      present.ts          결과를 모델용 짧은 텍스트/JSON으로 만들기, 크기 제한
    http/
      main.ts             Streamable HTTP 진입점 (localhost)
      auth/*              3단계: OAuth 2.1
    stdio/main.ts         로컬 Claude Code/Desktop용
  probe/                  (있음)
scripts/
  probe.ts                (있음)
  bench.ts                1단계: 실제 계정 성능 측정 (읽기 전용)
docs/
  architecture.md         이 문서
```

---

## 4. 데이터 모델

### 4.1 식별자

| 이름 | 형식 | 용도 |
|---|---|---|
| `AccountId` | `gmail1`, `naver2` | `.env` 키에서 정해짐. tool에서는 별칭(`"개인 네이버"`)도 허용하고 core 입구에서 ID로 바꿉니다 |
| `MessageRef` | `<계정>:<폴더 base64url>:<UIDVALIDITY>:<UID>` | (있음) 한 통을 가리키는 유일한 참조. 작업 전에 UIDVALIDITY를 다시 확인합니다 |
| `PlanId` | `pln_` + 랜덤 12자 | 대량 작업 계획 |
| `JobId` | `job_` + 랜덤 12자 | background 실행 |

Gmail은 같은 메일이 INBOX와 전체보관함에 동시에 보이므로, 통계·계획에서는 `X-GM-MSGID`로 중복을 제거합니다 (§6.2).

### 4.2 메일 요약과 상세

```ts
interface MessageSummary {        // 검색·계획 샘플에 쓰는 "header만" 정보
  id: string;                     // MessageRef 문자열
  account: AccountId;
  folder: string;                 // 사람이 읽는 폴더 경로
  date: string;                   // ISO, INTERNALDATE 기준
  from: { name?: string; address: string };
  subject: string;                // 최대 200자로 자름
  size: number;                   // RFC822.SIZE (bytes)
  unread: boolean;
  flagged: boolean;               // Gmail 별표 = \Flagged
  labels?: string[];              // Gmail만
  hasAttachment?: boolean;        // BODYSTRUCTURE를 가져온 경우만
}

interface MessageDetail extends MessageSummary {
  to: Address[]; cc: Address[];
  text: string;                   // text/plain 우선, 없으면 HTML→텍스트. maxChars로 자름
  truncated: boolean;
  attachments: { filename: string; size: number; contentType: string }[];
  listUnsubscribe?: string;       // 구독 해지 링크 (정리 판단에 유용)
}
```

`get_message`가 본문을 가져올 때는 `BODY.PEEK[]`를 써서 **읽음(\Seen)이 바뀌지 않게** 합니다.

### 4.3 Filter (검색·통계·계획 공통 조건)

자유 문장이 아니라 **구조화된 JSON**으로 받습니다. 모델이 만들기 쉽고, server가 검증하고, 계획에 그대로 저장해 재현할 수 있습니다.

```ts
const Filter = z.object({
  accounts: z.array(z.string()).optional(),          // 없으면 전체 계정
  scope: z.enum(["default", "inbox", "all"]).default("default"), // §6.1
  folders: z.array(z.string()).optional(),           // 특정 폴더만 (scope보다 우선)
  from: z.array(z.string()).optional(),              // 주소 또는 부분 문자열, OR
  fromDomain: z.array(z.string()).optional(),        // "coupang.com"
  subjectContains: z.string().optional(),
  textContains: z.string().optional(),               // 본문 검색은 느릴 수 있음 (server 측 SEARCH)
  before: z.string().date().optional(),              // YYYY-MM-DD
  after: z.string().date().optional(),
  unread: z.boolean().optional(),
  flagged: z.boolean().optional(),
  largerThan: z.number().int().positive().optional(),// bytes
  gmailQuery: z.string().optional(),                 // Gmail 전용 X-GM-RAW. 네이버 계정에는 적용 불가 → 오류
}).strict();
```

- 모든 조건은 **AND**, 배열 안은 **OR**입니다.
- `search-compiler`가 IMAP `SEARCH`로 바꿉니다. 검색은 메일 server가 하므로 로컬 부하가 거의 없습니다.
- 빈 Filter(조건 없음)로 대량 작업 계획을 만들면 거부합니다 (전체 삭제 사고 방지, §7.3).

### 4.4 Plan (대량 작업 계획)

```ts
interface Plan {
  id: PlanId;
  createdAt: string; expiresAt: string;    // 기본 30분
  action: "trash" | "archive" | "mark_read" | "mark_unread";
  filter: Filter;                          // 정규화된 조건 (재현용)
  targets: Array<{                         // 계정·폴더별 "그 순간의" UID 목록 (snapshot)
    account: AccountId; folder: string; uidValidity: string; uids: number[];
  }>;
  excluded: { protected: number; reason: Record<string, number> };  // 보호 규칙으로 빠진 수
  totals: { messages: number; bytes: number; byAccount: Record<AccountId, number> };
  samples: MessageSummary[];               // 최대 10통
  fingerprint: string;                     // targets의 hash. apply 확인용
  status: "previewed" | "applying" | "applied" | "expired" | "cancelled";
}
```

핵심은 **plan이 조건이 아니라 UID 목록(snapshot)을 저장한다**는 점입니다. 미리 보기 뒤에 새로 온 메일은 실행 대상에 들어가지 않습니다.

### 4.5 Job과 AuditEntry

```ts
interface Job {
  id: JobId; planId: PlanId; status: "running" | "done" | "failed" | "partial";
  progress: { done: number; total: number; failed: number };
  startedAt: string; finishedAt?: string;
  errors: Array<{ account: AccountId; folder: string; message: string; uids: number[] }>;
}

interface AuditEntry {                    // 한 줄 = 한 배치. 되돌리기(undo)의 근거
  at: string; jobId?: JobId; planId?: PlanId; via: "mcp" | "web" | "script";
  account: AccountId; action: string;
  from: { folder: string; uidValidity: string; uids: number[] };
  to?: { folder: string; uidValidity?: string; uids?: number[] };  // MOVE 시 COPYUID(UIDPLUS)로 받은 새 UID
  ok: boolean; error?: string;
}
```

Gmail과 네이버 모두 `UIDPLUS`를 지원하므로(probe 확인), 휴지통으로 옮긴 뒤 **새 UID를 기록**해 둘 수 있습니다. 이것으로 나중에 `undo_job`(휴지통 → 원래 폴더)을 만들 수 있습니다.

---

## 5. 연결 관리 (Connection Pool)

| 규칙 | 이유 |
|---|---|
| 계정마다 IMAP 연결 **1개**를 열어 두고 재사용 | 로그인 비용 절약, Gmail 동시 연결 제한 회피 |
| 같은 계정의 명령은 **큐로 순서대로** 실행 (imapflow mailbox lock) | 한 연결에서 폴더 SELECT가 섞이지 않게 |
| 계정끼리는 **병렬** | 5개 계정을 동시에 조회해도 계정당 1연결 |
| 5분간 안 쓰면 logout | 로컬 PC 자원과 server 쪽 세션 정리 |
| 끊기면 1s → 2s → 4s … 최대 30s 재접속, 3회 실패 시 그 계정만 오류 | 한 계정 문제로 전체가 멈추지 않게 |
| 인증 실패는 재시도하지 않음 | 반복 실패로 계정이 잠기는 것 방지 |

네이버는 IDLE이 없으므로(probe 확인) 실시간 알림은 만들지 않고, 필요할 때 조회합니다.

---

## 6. Provider 전략

### 6.1 "기본 범위(scope)"의 계정별 해석

| scope | Gmail | 네이버 |
|---|---|---|
| `default` | `[Gmail]/전체보관함`(\All) — 휴지통·스팸 제외, 모든 label 포함 | INBOX + 분류 폴더(SNS, 내게쓴메일함, 청구·결제, 카페, 프로모션 등 special-use 없는 일반 폴더) |
| `inbox` | INBOX | INBOX + 분류 폴더 (네이버는 자동 분류가 받은편지함 역할을 나눠 가짐) |
| `all` | \All + 스팸 | 위 + 보낸메일함 + 스팸 (휴지통은 항상 제외) |

폴더 이름이 아니라 **역할(role)** 로 고릅니다. Gmail 폴더 이름이 한국어(`[Gmail]/휴지통`)여도 문제가 없습니다.

### 6.2 Gmail 전략
- 검색: 기본은 표준 IMAP SEARCH, `gmailQuery`가 있으면 `X-GM-RAW` (Gmail 검색창 문법 그대로).
- 중복 제거: `X-GM-MSGID`.
- label 읽기: `X-GM-LABELS` (probe에서 동작 확인).
- 휴지통: `[Gmail]/휴지통`(server \Trash)으로 `MOVE`. Gmail에서는 이것이 "삭제" 동작입니다. 30일 뒤 Gmail이 비웁니다.
- **보관**: INBOX에서만 의미가 있습니다. 기존 결정대로 Gmail의 Auto-Expunge 설정에 기대는 방식이 기본이지만, `INBOX → [Gmail]/전체보관함 MOVE` 또는 `STORE -X-GM-LABELS (\Inbox)` 중 무엇이 가장 안전하게 "label만 빼기"가 되는지는 **2단계 시작 때 실제 계정의 테스트 메일 1통으로 확인한 뒤 확정**합니다 (열린 질문 Q3). 어느 방식이든 EXPUNGE 명령은 쓰지 않습니다.

### 6.3 네이버 전략 (일반 IMAP)
- 휴지통: `Deleted Messages`(server \Trash)로 `MOVE`.
- 보관: `\Seen` 추가만 하고 폴더는 그대로 (기존 결정).
- `gmailQuery`는 오류로 거부합니다.
- probe에서 naver1 휴지통이 정확히 5,000통이었습니다. 네이버 휴지통에 개수 상한이 있다면, 대량으로 휴지통에 옮길 때 **오래된 휴지통 메일이 밀려 영구 삭제**될 수 있습니다. 아직 확인되지 않았습니다 (Q4).

#### 6.3.1 확인되기 전까지의 안전 장치 (gate)
- 계정 설정에 `trashCapVerified`(기본 `false`)를 둡니다. 네이버 계정에서 이 값이 `false`이면:
  - `plan_bulk_action(action: "trash")`는 **계획을 만들지 않고** 이유와 확인 절차를 안내합니다.
  - 단건·소량 휴지통 이동(`update_messages`, 최대 50통)은 허용하되, 휴지통이 4,900통 이상이면 거부합니다. 상한이 있더라도 밀려날 수 있는 메일 수를 0으로 만들기 위함입니다.
  - 읽음 처리, 보관(=읽음 처리)은 휴지통과 무관하므로 그대로 허용합니다.
- 상한이 없다고 확인되면 `trashCapVerified: true`로 바꾸고, 상한이 있다고 확인되면 그 값(`trashCap: 5000`)을 적어 plan이 "현재 휴지통 수 + 이번 이동 수 ≤ 상한"일 때만 만들어지게 합니다.

#### 6.3.2 상한 확인 절차 (실제 메일이 사라질 위험 0)
1. **웹 화면과 비교 (위험 없음, 사용자 1분)**: 네이버 메일 웹에서 naver1 휴지통의 메일 수를 봅니다. 5,000통보다 많으면 IMAP이 **보여 주는 개수만** 5,000으로 제한되는 것이고, 저장 상한이 아닙니다. 이 경우 IMAP으로 보이지 않는 메일이 있다는 뜻이므로 그 사실만 기록합니다. 같은 화면의 환경설정에서 "휴지통 자동 비우기" 같은 설정이 있는지도 함께 확인합니다.
2. **웹도 5,000통이면 실험 (2단계 시작 때, Claude가 실행)**: 휴지통이 45통뿐인 naver2에서 합니다.
   1. naver2 휴지통의 실제 메일을 새 폴더 `Mailfold-휴지통백업`으로 **먼저 옮겨** 휴지통에 실제 메일이 하나도 없게 합니다.
   2. 새 폴더 `Mailfold-테스트`에 아주 작은 테스트 메일(수백 바이트)을 IMAP `APPEND`로 5,010통 만듭니다 (발송이 아니므로 아무에게도 가지 않습니다. 전체 약 2~3MB).
   3. 테스트 메일을 휴지통으로 옮기고 휴지통 메일 수가 5,000에서 멈추는지, 무엇이 사라지는지 봅니다.
   4. 결과와 상관없이 테스트 메일을 정리하고, 백업 폴더의 메일을 휴지통으로 되돌린 뒤 빈 폴더를 지웁니다.
   - 이 실험에서 밀려날 수 있는 것은 테스트 메일뿐입니다. 실행 전에 사용자 승인을 받습니다.

### 6.4 MailProvider port (core가 보는 interface)

```ts
interface MailProvider {
  listFolders(account): Promise<FolderInfo[]>;
  resolveScope(account, scope, folders?): Promise<FolderTarget[]>;
  search(account, folder, filter): Promise<{ uidValidity: string; uids: number[] }>;
  fetchSummaries(account, folder, uids, opts): AsyncIterable<MessageSummary>; // 배치 스트리밍
  fetchDetail(ref, opts): Promise<MessageDetail>;
  moveToTrash(account, folder, uidValidity, uids): Promise<MoveResult>;       // COPYUID 매핑 포함
  archive(account, folder, uidValidity, uids): Promise<OpResult>;
  setSeen(account, folder, uidValidity, uids, seen: boolean): Promise<OpResult>;
}
```

모든 쓰기 메서드는 **uidValidity를 받아 현재 값과 다르면 아무것도 하지 않고** `UidValidityChangedError`를 던집니다.

---

## 7. 대량 정리 흐름과 안전 장치

### 7.1 흐름

```
사용자: "프로모션 메일 정리하고 싶어"
  │
  ├─ 1) mailbox_stats(group_by: "sender", filter: {...})     읽기 전용, 상위 N개 발신자·용량
  │      → 모델이 사용자와 대상 고르기
  ├─ 2) plan_bulk_action(action: "trash", filter: {...})      읽기 전용, UID snapshot 저장
  │      → 계정·폴더별 수, 용량, 보호로 빠진 수, 샘플 10통, planId, fingerprint
  │      → 모델이 사용자에게 보여 주고 "진행할까요?" 확인
  ├─ 3) apply_plan(planId, fingerprint)                        쓰기
  │      → 작으면 바로 결과, 크면 jobId 반환
  └─ 4) get_job(jobId)                                         진행률·결과
         (필요 시) undo_job(jobId)                              휴지통 → 원래 폴더
```

### 7.2 apply가 지키는 규칙
1. plan이 `previewed` 상태이고 만료되지 않았어야 합니다.
2. `fingerprint`가 일치해야 합니다. 모델이 다른 plan의 id를 잘못 넘기는 실수를 막습니다.
3. 폴더마다 현재 UIDVALIDITY를 다시 확인합니다. 다르면 그 폴더는 건너뛰고 오류로 보고합니다.
4. snapshot의 UID만 대상으로 하고, 이미 사라진 UID는 "이미 처리됨"으로 셉니다 (멱등, idempotent).
5. UID를 **최대 500개씩** 묶어 `UID MOVE` / `UID STORE`로 보냅니다. 배치마다 audit log를 한 줄 씁니다.
6. 한 배치가 실패하면 1회 재시도하고, 그래도 실패하면 그 배치만 실패로 기록하고 계속합니다 (`partial`).
7. 같은 계정에 동시에 두 job이 돌지 않게 합니다.

### 7.3 보호 규칙과 한도 (Policy)
- **기본 보호**: 별표(\Flagged), Gmail `\Important`(중요) label, 최근 7일 메일은 계획에서 자동으로 빠집니다. Filter에 `includeProtected: true`를 명시해야만 포함합니다. (기준은 Q5에서 조정)
- 빈 Filter, 또는 `accounts` 지정 없이 `scope: "all"`인 휴지통 계획은 거부합니다.
- plan 하나의 최대 대상 수: 기본 **5,000통**. 넘으면 조건을 좁히라고 안내합니다.
- 휴지통 폴더 자체를 대상으로 하는 작업은 허용하지 않습니다 (영구 삭제와 같아지므로).
- **EXPUNGE 금지**는 provider 구현에서 지키고, 통합 테스트에서 fake server의 명령 기록으로 검증합니다.

### 7.4 왜 job(background)이 필요한가
claude.ai 커넥터의 tool 실행 제한 시간은 약 300초이고 결과 크기는 약 150,000자입니다 (Claude connector 문서 기준). 지금 규모(수천 통)에서는 대부분 수십 초 안에 끝나겠지만, 네트워크가 느리거나 메일이 많을 때 tool 호출이 잘려도 작업 상태를 잃지 않도록 처음부터 다음과 같이 나눕니다.
- `apply_plan`은 **최대 20초** 기다리고, 그 안에 끝나면 결과를, 아니면 `jobId`와 진행률을 돌려줍니다.
- job은 server 프로세스 안에서 계속 돌고, 상태는 plan-store에 저장합니다.

---

## 8. MCP tool 설계

### 8.1 원칙
- **tool 개수는 적게** (11개). 이름은 `동사_대상`.
- 기본 응답은 **header 요약**이고, 본문은 `get_message`로 요청할 때만 보냅니다.
- 모든 목록 응답은 `limit`(기본 20, 최대 100)과 `cursor`를 갖고, 응답 끝에 "총 N통 중 M통" 을 적습니다.
- 응답은 사람이 읽기 좋은 짧은 텍스트 + `structuredContent`(JSON)로 함께 줍니다. 응답 크기는 adapter의 `present.ts`에서 **약 20,000자**로 제한합니다 (Claude Code 기본 한도도 고려).
- 읽기 전용 tool에는 `readOnlyHint: true`, 쓰기 tool에는 `destructiveHint` annotation을 붙입니다. (MCP 표준 필드입니다. claude.ai가 이것을 어떻게 표시하는지는 문서에 나와 있지 않아 확인하지 못했습니다.)
- 오류는 `isError: true`와 함께 **사용자에게 그대로 전할 수 있는 한국어 문장 + 다음에 할 일**을 줍니다.

### 8.2 tool 목록

| # | tool | 종류 | 단계 | 요약 |
|---|---|---|---|---|
| 1 | `list_accounts` | 읽기 | 1 | 계정 ID, 별칭, 종류, 연결 상태 |
| 2 | `list_folders` | 읽기 | 1 | 계정별 폴더, 역할, 메일 수/안읽음 수 |
| 3 | `search_messages` | 읽기 | 1 | Filter로 검색, header 요약 목록 |
| 4 | `get_message` | 읽기 | 1 | 한 통의 본문·첨부 목록 (읽음 표시 안 바뀜) |
| 5 | `mailbox_stats` | 읽기 | 1 | 발신자/도메인/월/폴더별 수·용량 집계 |
| 6 | `plan_bulk_action` | 읽기 | 2 | 대량 작업 미리 보기, planId 발급 |
| 7 | `apply_plan` | **쓰기** | 2 | 계획 실행 |
| 8 | `get_job` | 읽기 | 2 | 실행 진행률·결과 |
| 9 | `update_messages` | **쓰기** | 2 | 몇 통(최대 50)을 id로 직접 휴지통/보관/읽음 처리 |
| 10 | `undo_job` | **쓰기** | 2 | 휴지통으로 옮긴 job을 원래 폴더로 되돌리기 |
| 11 | `send_message` | **쓰기** | 5 | 메일 발송 (미리 보기 + 확인, 별도 설계) |

### 8.3 주요 schema

```ts
// 3) search_messages
input:  { filter: Filter, order?: "date_desc" | "date_asc", limit?: 1..100 = 20, cursor?: string }   // 크기순 정렬은 필요해지면 추가
output: { total: number, items: MessageSummary[], nextCursor?: string, partial?: { account, error }[] }

// 4) get_message
input:  { id: MessageRef, maxChars?: 500..20000 = 4000, includeHeaders?: boolean }
output: MessageDetail

// 5) mailbox_stats
input:  { filter: Filter, groupBy: "sender" | "domain" | "month" | "folder" | "account", top?: 1..50 = 20,
          metric?: "count" | "bytes" = "count" }
output: { total: { messages, bytes }, groups: [{ key, label?, messages, bytes, unread, latest }], scanned: number,
          tookMs: number }

// 6) plan_bulk_action
input:  { action: "trash" | "archive" | "mark_read" | "mark_unread", filter: Filter,
          includeProtected?: boolean = false }
output: { planId, fingerprint, expiresAt, action,
          totals: { messages, bytes, byAccount: {...} }, byFolder: [{ account, folder, messages }],
          excluded: { protected, reasons: {...} }, samples: MessageSummary[] (≤10),
          warnings: string[] /* 예: "naver1 휴지통이 이미 5,000통입니다" */ }

// 7) apply_plan
input:  { planId: string, fingerprint: string }
output: { status: "done" | "partial" | "running", jobId, progress: { done, total, failed }, errors?: [...] }

// 9) update_messages
input:  { ids: MessageRef[] (1..50), action: "trash" | "archive" | "mark_read" | "mark_unread" }
output: { ok: number, failed: [{ id, error }], moved?: [{ id, newId }] }
```

### 8.4 대화 예시 (모바일)
> 사용자: "네이버 두 계정에서 1년 넘은 프로모션 메일 정리해줘"
> 1. `mailbox_stats({filter:{accounts:["naver1","naver2"], folders:["프로모션"], before:"2025-12-04"}, groupBy:"sender"})`
> 2. 모델: "1,240통, 상위 발신자는 쿠팡 410, 무신사 220 … 모두 휴지통으로 옮길까요?"
> 3. `plan_bulk_action({action:"trash", filter:{...}})` → "1,236통(보호 4통 제외), 샘플 10통"
> 4. 사용자: "응" → `apply_plan({planId, fingerprint})` → "1,236통을 휴지통으로 옮겼습니다. 되돌리려면 말씀하세요."

모델이 실제로 읽는 데이터는 집계표와 샘플 10통뿐이라, 메일 수가 늘어도 token 사용량은 거의 그대로입니다.

---

## 9. 오류 처리

| 오류 | 원인 예 | 처리 | 사용자에게 |
|---|---|---|---|
| `AuthError` | 앱 비밀번호 만료/변경 | 재시도 안 함, 그 계정만 비활성 | "naver1 로그인 실패: 앱 비밀번호를 확인하세요" + 기존 `explainMailError` 안내 |
| `ConnectionError` | 네트워크, server 끊김 | 재접속 backoff 3회 | "잠시 후 다시 시도" |
| `ThrottledError` | Gmail 일일 한도, `[THROTTLED]`/`[OVERQUOTA]` 응답 | 그 계정 작업 중단, job은 `partial` | "Gmail이 일시적으로 제한했습니다. 보통 1시간 정도 뒤 풀립니다" |
| `UidValidityChangedError` | 폴더 재생성 등 | 해당 폴더 작업 건너뜀 | "폴더가 바뀌어 다시 검색해야 합니다" |
| `TrashNotFoundError` | (있음) 휴지통 미확정 | 삭제 거부 | 설정 방법 안내 |
| `PlanError` | 만료, fingerprint 불일치, 한도 초과, 빈 조건 | 실행 안 함 | 무엇을 다시 하면 되는지 |
| `ValidationError` | 잘못된 입력 (zod) | 실행 안 함 | 틀린 필드 이름 |
| `UnsupportedError` | 네이버에 `gmailQuery` | 실행 안 함 | 대체 방법 |

- **여러 계정 작업은 계정 단위로 격리**합니다. 한 계정이 실패해도 나머지 결과는 돌려주고 `partial` 목록에 실패를 적습니다.
- 오류 메시지·로그·audit에 **비밀번호와 메일 본문은 절대 넣지 않습니다**. (주소와 제목은 audit에 남지 않고 UID만 남습니다.)

---

## 10. 테스트 전략

기존 방식(vitest, 단위 + 프로세스 안 가짜 IMAP/SMTP server, Docker 불필요)을 그대로 넓힙니다.

### 10.1 층별 테스트

| 층 | 무엇을 | 어떻게 |
|---|---|---|
| 단위: core | Filter 검증·정규화, scope 해석, 보호 규칙, plan fingerprint·만료, stats 집계, UID 배치 묶기, 중복 제거 | 순수 함수 + 메모리 가짜 `MailProvider` |
| 단위: providers | Filter → IMAP SEARCH/X-GM-RAW 변환, 오류 분류 | 입력→출력 표 테스트 |
| 통합: provider | 실제 imapflow ↔ 가짜 IMAP server: 검색, header fetch, MOVE, STORE, COPYUID | 기존 `fake-servers.ts` 확장 |
| 통합: 안전 | **EXPUNGE가 한 번도 안 나가는지**, 휴지통 미확정 시 거부, UIDVALIDITY 변경 시 무변경, 보호 메일 제외, 계획 뒤 새 메일 미포함 | 가짜 server의 명령 기록 검사 |
| 계약(contract): MCP | tool 목록·schema 스냅샷, 잘못된 입력 거부, 응답 크기 제한, 오류가 `isError`로 나오는지 | MCP SDK의 in-memory client로 server 호출 |
| 구조 | core가 imapflow/MCP SDK를 import하지 않는지 | 파일 import 검사 테스트 |
| 실제 계정 smoke (선택) | 읽기 전용 검색·stats, 테스트 메일 1통 휴지통 이동·되돌리기 | `MAILFOLD_LIVE=1`일 때만, 사용자 PC에서 |

### 10.2 대표 테스트 케이스 (2단계 안전 흐름)
1. plan 생성 후 새 메일 3통 도착 → apply 결과에 3통이 포함되지 않는다.
2. plan의 fingerprint를 바꿔 apply → 거부, server에 쓰기 명령 0건.
3. plan 만료 후 apply → 거부.
4. apply 도중 한 계정 연결 끊김 → 나머지 계정 완료, job `partial`, 실패 UID 기록.
5. 같은 plan을 두 번 apply → 두 번째는 거부.
6. 휴지통을 못 찾는 계정이 포함된 trash plan → 그 계정은 `TrashNotFoundError`, 다른 계정은 정상.
7. 별표 메일이 조건에 맞아도 기본으로 제외되고 `excluded.protected`에 잡힌다.
8. undo_job → COPYUID 기록대로 원래 폴더로 돌아오고, 휴지통에 남은 수가 0이 된다.
9. 5,001통 대상 plan → 한도 초과로 거부.
10. 전체 테스트에서 server가 받은 명령 중 `EXPUNGE`가 0건.

가짜 server(hoodiecrow)가 MOVE/UIDPLUS를 얼마나 지원하는지는 아직 확인하지 않았습니다. 부족하면 fake server에 해당 명령만 작게 덧붙이거나, provider 통합 테스트의 일부를 실제 계정 smoke로 돌립니다.

---

## 11. 성능과 부하

### 11.1 실제 규모 (2026-11-26 probe)
| 계정 | 주요 폴더 메일 수 |
|---|---|
| gmail1 / gmail2 / gmail3 | 전체보관함 281 / 215 / 411 |
| naver1 | INBOX 1,152 + 분류 479 (+ 휴지통 5,000) |
| naver2 | INBOX 2,038 + 분류 1,454 |

정리 대상 범위는 약 **6,000통**입니다.

### 11.2 추정 (측정 전 가정이며, 1단계 bench로 확인합니다)
- header 한 통(ENVELOPE + FLAGS + SIZE + INTERNALDATE) ≈ 0.5~2KB → 6,000통 ≈ **3~12MB**. Gmail IMAP 하루 다운로드 한도(2,500MB, Google Workspace 문서)에 비하면 아주 작습니다.
- 전체 stats 1회: 계정 병렬 기준 **수 초~수십 초**로 예상.
- 휴지통 이동: 500통 배치 기준 6,000통도 **명령 12~20번**.
- 로컬 자원: Node 프로세스 메모리 **수십~150MB**, CPU는 대부분 네트워크 대기.
- token: stats·plan 결과가 요약이라 메일 수와 무관하게 **수천 token 이내**.

### 11.3 header cache (2026-12-04 측정 후 도입 결정)
1단계 실측에서 네이버는 header(보낸 사람·제목)를 받는 속도가 초당 약 20통이었습니다. 필요한 header만 요청(`HEADER.FIELDS`)해도 같았고, flag·날짜·크기만 받으면 초당 3,600~5,800통이었습니다. 그래서 header를 로컬에 저장합니다.
- 저장소: Node 내장 `node:sqlite`, 파일 `data/mailfold-cache.sqlite` (git 제외, `MAILFOLD_CACHE`로 경로 변경, `off`로 끄기)
- 저장 내용: 폴더별 UIDVALIDITY, 메일별 날짜·보낸 사람·제목(200자)·크기·flag·Gmail label/메시지 ID. **본문은 저장하지 않습니다**
- 예상 용량: 한 통 약 260~340B, 현재 6,128통 기준 약 2.4~3.2MB
- 동기화(폴더 단위, 30초 유지): `UID SEARCH ALL` → 사라진 UID 삭제 → 남은 UID는 flag만 갱신 → 새 UID만 header 받기 (최신부터, 배치마다 저장해 중간에 끊겨도 이어감). UIDVALIDITY가 바뀌면 그 폴더를 비우고 다시 받음
- 검색 조건 판단은 계속 메일 server의 SEARCH가 하고, cache는 결과의 header 요약을 채우는 데만 씁니다
- MCP server가 시작되면 background로 cache를 채웁니다 (`warmCache`)
- 첫 채우기는 약 3.5분(네이버 2계정이 대부분), 이후는 수 초가 목표 (`npm run cache:warm`으로 측정)

### 11.4 bench (1단계에 포함, 읽기 전용)
`npm run bench`가 계정별로 다음을 재서 `bench-report.json`(git 제외)에 남깁니다.
- 로그인 시간, 폴더 SELECT 시간
- `UID SEARCH ALL` 시간과 UID 수
- header fetch 처리량 (통/초, 바이트/통), 배치 크기 100/250/500 비교
- 전체 stats 1회 소요 시간, 최대 메모리 (`process.memoryUsage().rss`)

이 결과로 배치 크기, `apply_plan`의 대기 시간(20초), cache 필요 여부를 확정합니다.

---

## 12. 인증·배포 고려 (지금 결정할 부분만)

- **로컬 단계(1~2단계)**: MCP server를 `127.0.0.1`에만 열고 인증 없이 씁니다. Claude Code/Desktop에서 연결해 테스트합니다. 모바일에서는 아직 쓸 수 없습니다.
- **원격 단계(3단계)**: claude.ai 커넥터 요구 사항(Claude connector 문서 기준)에 맞춥니다.
  - 전송: Streamable HTTP
  - 인증: OAuth 2.x + PKCE(S256). client 등록은 DCR 또는 CIMD. 콜백은 `https://claude.ai/api/mcp/auth_callback`
  - 인증 안 된 요청에는 `401` + `WWW-Authenticate: Bearer resource_metadata=...`
  - 사용자는 소유자 한 명이므로, 승인 화면(consent)에서 소유자 비밀번호(+ 선택 OTP)를 확인하는 자체 authorization server를 같은 프로세스에 둡니다 (열린 질문 Q6)
  - 로컬 PC를 Cloudflare Tunnel로 HTTPS 공개해 모바일에서 검증
- 지금 코드에서 미리 지킬 것: adapter가 "누가 호출했는지"를 core에 `via`/`actor`로 넘기게 해 두면, 인증을 붙일 때 core를 고칠 필요가 없습니다.

---

## 13. 단계별 구현 계획 (개정안)

기존 계획(1 읽기 → 2 쓰기 → 3 발송 → 4 DB → 5 원격 → 6 웹 → 7 배포)에서, "MCP 우선 + 첫 활용이 대량 정리 + 모바일 필수"에 맞게 **원격을 발송보다 앞으로** 당겼습니다 (2026-12-04 확정).

| 단계 | 내용 | 끝났다는 기준 |
|---|---|---|
| **1. 읽기 core + 로컬 MCP + 측정** | core 타입·ports, connection pool, scope, Filter·search compiler, `list_accounts`/`list_folders`/`search_messages`/`get_message`/`mailbox_stats`, stdio + localhost HTTP adapter, `npm run bench` | 단위·통합·계약 테스트 통과, Claude Code에서 5개 계정 stats 조회, bench 결과 공유 |
| **2. 대량 정리** | Policy, plan/apply/job, audit log, `update_messages`, `undo_job`, Gmail 보관 방식 실측 확정, 네이버 휴지통 상한 확인(§6.3.2) | §10.2 안전 테스트 전부 통과, 실제 계정에서 테스트 메일로 trash→undo 확인, 첫 실제 정리 1건 |
| **3. 원격 MCP (모바일)** | Streamable HTTP + OAuth, consent 화면, Cloudflare Tunnel | claude.ai 모바일 앱에서 stats → plan → apply 성공 |
| 4. 저장소 | SQLite: 계정 암호화(AES-256-GCM), plan/job/audit (header cache는 1단계에서 먼저 도입) | 재시작해도 job·audit 유지 |
| 5. 발송 | `send_message` (미리 보기 + 확인), 보낸편지함 저장 확인 | |
| 6. 웹 UI | 같은 core 위 web adapter | |
| 7. 배포 | Docker, 미니PC/VPS 등 | |

각 단계는 지금처럼 **사용자 승인 후** 다음으로 넘어갑니다.

---

## 14. 열린 질문 (결정 필요)

| # | 질문 | 제안 |
|---|---|---|
| Q1 | 원격 MCP(3단계)를 발송(기존 3단계)보다 먼저 할까요? | **확정 (2026-12-04): 먼저 합니다** |
| Q2 | 1~2단계 기간 동안 plan/job/audit을 메모리+JSONL 파일로 둘까요, 처음부터 SQLite로 할까요? | 메모리+JSONL. 구조는 port로 감싸 4단계에 교체 |
| Q3 | Gmail 보관 방식 | 2단계 첫 작업으로 실제 계정 테스트 메일 1통에 3가지 방식을 시험해 확정 |
| Q4 | 네이버 휴지통 5,000통 상한 여부 | 사용자도 모름 (2026-12-04). §6.3.1 gate로 막아 두고 §6.3.2 절차로 확인 |
| Q5 | 기본 보호 대상 (별표, Gmail 중요, 최근 7일) | 이대로 시작하고 써 보면서 조정 |
| Q6 | 원격 로그인 방식 (비밀번호만 / 비밀번호+OTP) | 비밀번호+OTP (모바일에서도 입력 가능, 공개 URL 노출 대비) |
| Q7 | plan 1개 최대 5,000통, apply 대기 20초 | bench 후 조정 |

---

## 부록 A. 참고
- Claude connector 인증 문서: https://claude.com/docs/connectors/building/authentication.md
- Claude connector 개발 문서 (전송, 결과 크기, 제한 시간): https://claude.com/docs/connectors/building.md
- Gmail 대역폭 한도 (IMAP 다운로드 2,500MB/일, 업로드 500MB/일): https://knowledge.workspace.google.com/admin/gmail/gmail-bandwidth-limits?hl=en
- 이전 검토: 오픈소스 IMAP MCP 평가 문서, 빌드 계획 문서 (프로젝트 메모)
