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
| 실행 환경 | 당분간 로컬 PC. 원격(HTTPS + OAuth)은 3단계에서 Cloudflare Tunnel로 붙이고, 호스팅은 그 뒤. 앞으로의 이용 환경 두 가지(로컬 앱 / 서버)와 배포 방식은 §12.2 (계획) |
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

Gmail과 네이버 모두 `UIDPLUS`를 지원하므로(probe 확인), 휴지통으로 옮긴 뒤 **새 UID를 기록**해 둘 수 있습니다. 이것으로 `undo_job`(휴지통 → 원래 폴더)을 만듭니다.

실제 구현(`core/ports.ts`)은 배치 대신 `kind: "move" | "copy" | "flags"`, `to.uidMap`(옛 UID → 새 UID), `flags.changed`(실제로 바뀐 UID만)를 남깁니다. 휴지통에 넣기 전 위치·label은 기록하지 않습니다 (§7.5). 대량(apply)과 단건(update_messages)이 **같은 audit**(기본 `data/audit.jsonl`)에 기록하고, 둘 다 jobId로 `undo_job`을 부를 수 있습니다.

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
- **보관 (확정, 2026-12-05 실제 계정 확인)**: INBOX 메일만 대상. `INBOX → [Gmail]/전체보관함 MOVE` = 받은편지함 label만 빠지고 메일·다른 label은 남습니다. 되돌리기는 전체보관함 → INBOX COPY(label 추가). EXPUNGE는 쓰지 않습니다.
- **전체보관함 → label 폴더 "이동"**: MOVE 대신 COPY(label만 추가, 전체보관함에 그대로). label 폴더 → 전체보관함 MOVE는 그 label만 뗍니다 (실측).
- **휴지통 label 동작과 복원**: IMAP 휴지통 이동은 받은편지함 label을 항상 떼고, label 폴더에서 옮기면 그 label도 뗍니다. 휴지통 안 `STORE -X-GM-LABELS (\Trash)`는 무시됩니다. 그래서 복원은 기록 없이 휴지통 → INBOX MOVE (§7.5). 탭 분류(카테고리)는 휴지통을 거쳐도 유지됩니다 (업데이트·프로모션 탭 실측).

### 6.3 네이버 전략 (일반 IMAP)
- 휴지통: `Deleted Messages`(server \Trash)로 `MOVE`.
- 보관: `\Seen` 추가만 하고 폴더는 그대로 (기존 결정).
- `gmailQuery`는 오류로 거부합니다.
- probe에서 naver1 휴지통이 정확히 5,000통이었습니다. 처음에는 휴지통 **저장 상한**(넘으면 오래된 메일이 밀려 영구 삭제)을 의심했지만, 아래 관찰로 **IMAP 표시 제한**으로 결론 냈습니다 (Q4).

#### 6.3.1 관찰 (2026-12-04, 소유자 확인)
- 네이버 메일 웹에서 naver1 휴지통을 직접 열어 보니 **약 8,000통**이 들어 있었습니다. 같은 때 IMAP(`STATUS`, `SEARCH`)으로는 **5,000통**만 보였습니다.
- 따라서 네이버 IMAP은 **폴더당 최대 5,000통까지만 보여 주는 것**으로 봅니다. 저장 상한이 5,000은 아닙니다 (웹에 8,000통).
- 보이는 5,000통이 어떤 기준(오래된 순/최신 순)으로 정해지는지는 확인하지 않았습니다. 테스트용 provider는 UID가 작은 순서로 N통만 보이게 흉내 냅니다(`visible`).
- 이 제한은 휴지통만이 아니라 **모든 폴더**에 해당한다고 가정합니다 (확인 전까지 안전한 쪽).
- **실제 이동 실험 (2026-12-04, naver1 AliExpress·전자신문인터넷 광고 1통 + 3통, 끝난 뒤 모두 프로모션으로 되돌림)**:
  - 휴지통은 **UID가 큰(최신) 5,000통**을 보여 줍니다 (보이는 UID 8645~15460, 가장 오래된 것 2020-09-16). 새로 넣은 메일은 가장 큰 UID라 바로 보이고, 대신 가장 오래된 휴지통 메일이 IMAP에서 밀려납니다(웹에는 남음). 꺼내면 밀려났던 메일이 다시 보입니다.
  - 네이버는 옮겨도 **UID가 그대로**입니다 (COPYUID 15629 → 15629). 휴지통에서 UID FETCH·Message-ID 검색 모두 보였고, 원래 폴더로 MOVE해 읽음 표시까지 처음과 같게 되돌렸습니다.
  - 따라서 휴지통 4,900통 거부는 휴지통에는 지나치게 보수적이라 §6.3.3 2번으로 바꿨습니다. 다른 폴더는 아직 실험하지 않았습니다.

#### 6.3.2 위험: "옮겼는데 IMAP에서 안 보이는 메일"
- 5,000통이 넘는 폴더로 옮기면, 옮긴 메일이 IMAP에서 보이지 않을 수 있습니다. 그러면 Mailfold는 그 메일을 **찾지도, 되돌리지도 못합니다** (undo_job·restore 불가). 메일 자체는 웹에 남아 있습니다.
- 메일이 지워지는 것은 아니지만, "되돌릴 수 있다"는 약속이 깨지므로 미리 막고, 그래도 생기면 바로 멈춥니다.

#### 6.3.3 정책 (일반 IMAP 공통 규칙, `core/write-guards.ts`, 2026-12-04 개정)
1. **휴지통 외 폴더로 옮기기 전 확인 (`checkFolderRoom`)**: move·archive·restore의 목적 폴더가 IMAP으로 **4,900통 이상**이거나, 이번에 넣으면 **5,000통을 넘으면** 거부합니다. `update_messages`, `plan_bulk_action`, `apply_plan`(배치마다) 모두 같은 규칙입니다. 휴지통 외 폴더는 아직 실험하지 않아 보수적으로 둡니다.
   - 막혔을 때 안내: 웹에서 그 폴더를 정리하거나 새 폴더(예: `Mailfold-정리-2`)를 만들어 옮기기.
2. **네이버 휴지통 (`checkTrashRoom`)**: 휴지통은 최신 5,000통이 보이므로(§6.3.1 실험) **휴지통 개수로는 막지 않습니다.** 대신 한 번의 작업(`update_messages` 한 번, plan 하나·apply 하나)에서 계정당 **최대 1,000통**까지만 옮깁니다 (소유자 결정 2026-12-04). 넘으면 계획을 거부하고 조건을 나눠 여러 번 하라고 안내합니다. 한 작업에서 너무 많이 넣으면 같은 작업의 앞쪽 메일이 IMAP에서 밀려나 되돌릴 수 없게 되기 때문입니다.
   - 안내 (plan 미리 보기 warnings, apply·update 결과 notes, undo가 메일을 못 찾았을 때 notes): "네이버 휴지통은 IMAP에 최신 5,000통만 보입니다. 이 메일 뒤로 휴지통에 약 5,000통이 더 들어오면 Mailfold로는 꺼낼 수 없고 메일 웹에서만 복원할 수 있습니다."
3. **옮긴 뒤 확인 (`invisibleAfterMove`)**: 휴지통을 포함한 모든 이동에서, 서버가 알려 준 새 UID(COPYUID)로 목적 폴더를 다시 읽어 **실제로 보이는지** 확인합니다.
   - 대량(apply): 안 보이는 메일이 하나라도 있으면 그 배치를 `NOT_VISIBLE` 실패로 기록하고 **job을 멈춥니다** (남은 배치는 처리하지 않음). 휴지통 이동이면 옮기기 전에 읽어 둔 **제목·보낸이·날짜**를 job의 `unrecoverable`로 돌려줍니다 (메일 웹에서 직접 복원할 목록).
   - 단건(update_messages): 안 보이는 메일은 `failed`로, 제목·보낸이·날짜는 `unrecoverable`로 돌려줍니다.
   - 서버가 새 UID를 알려 주지 않으면 확인할 수 없어 통과시킵니다 (네이버·Gmail 모두 UIDPLUS 지원).
4. Gmail은 이 제한이 없어 확인하지 않습니다.
- 처음 규칙(휴지통도 4,900통 이상이면 거부, 정리용 폴더 move 권장)은 위 실험으로 휴지통에는 지나치게 보수적이라 2번으로 바꿨습니다. 이전의 `trashCapVerified` gate와 저장 상한 실험 절차는 없앴습니다.
- 테스트용 memory provider는 `visible`로 "최신 N통만 보임"을, `visibleOldest`로 "옮긴 메일이 안 보이는" 경우를 흉내 냅니다.

### 6.4 계정별 유의점 요약 (2026-12-05, README와 같은 내용)
근거와 세부 규칙은 Gmail §6.2·§7.5, 네이버 §6.3.1~6.3.3. 여기서는 사용자가 알아야 할 결과만 모읍니다.

- **Gmail**
  - 받은편지함(INBOX)은 탭(기본·프로모션·소셜·업데이트·포럼)을 모두 합친 것입니다. 모바일 "기본"은 그중 기본 탭만, "전체보관함"은 스팸·휴지통을 뺀 모든 메일입니다.
  - 기본 검색 범위는 전체보관함입니다. 같은 메일이 여러 label에 있어도 한 번만 셉니다.
  - 보관 = 받은편지함에서 빼기(INBOX → 전체보관함 MOVE). 메일과 다른 label은 그대로입니다.
  - 전체보관함에 있는 메일을 폴더(label)로 "이동"하면 옮기지 않고 label만 붙입니다(전체보관함에는 그대로).
  - IMAP으로 휴지통에 넣으면 받은편지함 label은 항상 떨어지고, label 폴더에서 넣으면 그 label도 떨어집니다. 다른 label·별표·읽음·탭 분류는 남습니다 (2026-12-04 실험).
  - 휴지통에서 꺼내면(복원·되돌리기) 원래 위치와 상관없이 항상 받은편지함으로 갑니다. 원래 탭(예: 프로모션)으로 돌아가고, 읽음·별표·다른 label은 그대로입니다. 원래 보관돼 있던 메일도 받은편지함에 나타나니 필요하면 다시 보관합니다. 이전 위치는 기록하지 않습니다.
  - 휴지통 메일은 30일 뒤 Gmail이 비웁니다. Mailfold는 영구 삭제를 하지 않습니다.
- **네이버**
  - IMAP(Mailfold, 다른 메일 앱)은 폴더마다 최대 5,000통까지만 보여 줍니다. 웹·네이버 앱에서는 모두 보입니다. 예: naver1 휴지통은 웹 약 8,000통, IMAP 5,000통 (2026-12-04).
  - 휴지통은 최신(UID가 큰) 5,000통이 보입니다. 새로 넣은 메일은 바로 보이고 꺼낼 수 있지만, 그 뒤로 휴지통에 약 5,000통이 더 들어오면 IMAP에서 밀려나 Mailfold로는 꺼낼 수 없고 웹에서만 복원할 수 있습니다.
  - 그래서 휴지통으로는 개수와 상관없이 옮기되 한 번에(계정당, 작업 하나) 1,000통까지만 옮기고, 옮긴 뒤 보이는지 확인합니다. 안 보이면 바로 멈추고 웹에서 복원할 메일(제목·보낸이·날짜)을 알려 줍니다.
  - 휴지통이 아닌 폴더는 아직 실험하지 않아, 4,900통 이상이거나 옮긴 뒤 5,000통을 넘으면 옮기지 않습니다. 지금 naver1 폴더는 모두 5,000통보다 훨씬 적습니다.
  - 휴지통의 오래된 메일까지 Mailfold에서 보려면 웹에서 휴지통을 일부 비워 5,000통 아래로 줄이면 됩니다.
  - 보관은 폴더 이동 없이 읽음 처리만 합니다. 휴지통에서 꺼내면 원래 폴더(예: 프로모션)가 아니라 받은편지함으로 갑니다.
  - 네이버는 메일을 다른 폴더로 옮겨도 UID가 그대로입니다 (실측).

### 6.5 MailProvider port (core가 보는 interface)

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

### 7.5 휴지통 복원 원칙 (2026-12-04 결정 B: 항상 받은편지함)
- **규칙**: 휴지통에서 꺼내는 메일(`undo_job`의 휴지통 되돌리기, `update_messages(action: "restore")`, 웹 UI "복원")은 Gmail·네이버 모두 **원래 폴더와 상관없이 항상 받은편지함(INBOX)** 으로 옮깁니다. Gmail은 `[Gmail]/휴지통 → INBOX` MOVE 한 번입니다.
- **읽음·별표 표시는 바꾸지 않습니다.** Gmail의 다른 사용자 label도 그대로 남습니다 (아래 실험).
- **이전 위치를 기록하지 않습니다.** audit에는 되돌리기에 필요한 최소 정보(옮긴 폴더, 옮긴 뒤 새 UID = `to.uidMap`, 바꾼 표시)만 남깁니다. 예전 버전(5ba5089~abe555e)이 남긴 `labels` 필드는 읽을 때 무시합니다.
- 그 결과:
  - 받은편지함에 있던 메일: 정확히 돌아옵니다.
  - 보관된 메일(전체보관함에만 있던 메일)이나 다른 폴더(네이버 `업무` 등)에 있던 메일: 받은편지함에 나타납니다. 필요하면 다시 보관·이동합니다.
  - Gmail에서 label 폴더로부터 휴지통에 넣은 메일은 그 label이 떨어진 채로 받은편지함에 옵니다 (아래 f).
- restore도 기록되므로 그 jobId로 `undo_job`을 부르면 다시 휴지통으로 갑니다.
- 일반 IMAP은 받은편지함에도 §6.3.3 규칙(4,900통)을 똑같이 지킵니다.

**근거 1: Gmail IMAP 휴지통 실험 (2026-12-04, gmail2 클래스룸 메일 5통, 9가지 경우, 끝난 뒤 43통 모두 처음 상태로 복구 확인)**

| 경우 | 휴지통에 넣은 방법 | 휴지통에서 남은 label | 휴지통 → 전체보관함 MOVE 뒤 |
|---|---|---|---|
| a. 받은편지함(안 읽음) | INBOX에서 MOVE | 없음 (\Inbox 빠짐) | 전체보관함만 |
| a2. 받은편지함(읽음) | INBOX에서 MOVE | 없음 | 전체보관함만, 읽음 그대로 |
| b. 받은편지함 + 사용자 label | INBOX에서 MOVE | 사용자 label | 전체보관함 + 사용자 label |
| c. 보관된 메일 | 전체보관함에서 MOVE | 없음 | 전체보관함 (원래 자리) |
| d. 받은편지함 + 별표 | INBOX에서 MOVE | \Starred | 전체보관함 + 별표 |
| e. 받은편지함 | 전체보관함에서 MOVE | 없음 | 전체보관함만 |
| f. 받은편지함 + 사용자 label | 그 label 폴더에서 MOVE | 없음 (\Inbox, 그 label 모두 빠짐) | 전체보관함만 |
| g. 받은편지함 + 사용자 label | INBOX에서 `STORE +X-GM-LABELS (\Trash)` | 사용자 label | 전체보관함 + 사용자 label |
| h, i. 받은편지함 + 사용자 label | 전체보관함에서 MOVE / STORE +\Trash | 사용자 label | 전체보관함 + 사용자 label |

- IMAP으로 휴지통에 넣으면 **받은편지함 label은 방법과 상관없이 항상 빠집니다.** label 폴더에서 옮기면 그 label도 빠집니다. 다른 사용자 label·별표·읽음은 남고, 꺼낸 뒤에도 유지됩니다. (Gmail 웹·API의 "휴지통"은 label을 유지하지만 IMAP은 다릅니다.)
- 휴지통 안에서 `UID STORE -X-GM-LABELS (\Trash)`는 Gmail이 무시합니다 (메일이 휴지통에 그대로). 그래서 IMAP으로 "휴지통 표시만 지우기"는 휴지통 → 전체보관함 MOVE뿐이고, 그러면 받은편지함 메일도 전체보관함(보관 상태)에 남습니다.
- 그래서 "휴지통 표시만 지우기" 대신 **휴지통 → INBOX MOVE**로 받은편지함에 다시 보이게 합니다.

**근거 2: 사용 방식 (2026-12-04, 읽기만)**: gmail1 보관 메일 0통(받은편지함 281/전체보관함 282), gmail2 3통(221/224), gmail3 0통(418/418). 보관을 거의 쓰지 않으므로 "항상 받은편지함"이 틀리는 경우가 드물고, 받은편지함은 휴대폰·PC에서 바로 보여 되돌린 메일을 놓치지 않습니다. 이전 위치를 따로 기록하는 비용(자원)도 들지 않습니다.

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
| 9 | `update_messages` | **쓰기** | 2 | 몇 통(최대 50)을 id로 직접 옮기기/휴지통/복원(restore)/보관/읽음/별표 처리. 결과에 jobId |
| 10 | `undo_job` | **쓰기** | 2 | apply_plan이나 update_messages의 job 되돌리기 (휴지통 이동은 받은편지함으로, §7.5) |
| 11 | `send_message` | **쓰기** | 5 | 메일 발송 (미리 보기 + 확인, 별도 설계) |

### 8.3 주요 schema

```ts
// 3) search_messages
input:  { filter: Filter, order?: "date_desc" | "date_asc", limit?: 1..100 = 20, cursor?: string }   // 크기순 정렬은 필요해지면 추가
output: { total: number, items: MessageSummary[], nextCursor?: string, partial?: { account, error }[] }
// 쪽 넘김: cursor는 폴더마다 "UID 순서로 앞에서 몇 통 썼는지"만 담습니다. 각 폴더를 UID 순서대로 꺼내며 폴더끼리는
// 맨 앞 메일의 날짜로 합칩니다(k-way 병합). 날짜는 예전인데 UID가 큰 메일(휴지통에서 되돌린 메일)은 다시 들어온 자리에
// 나오고, 쪽을 넘겨도 중복·누락이 없습니다 (2026-12-08 고침, test/integration/search-paging.test.ts).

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
8. undo_job → 폴더 이동은 COPYUID 기록대로 원래 폴더로, 휴지통 이동은 받은편지함으로 돌아오고, 휴지통에 남은 수가 0이 된다.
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
- 검색 조건 판단은 계속 메일 server의 SEARCH가 하고, cache는 결과의 header 요약을 채우는 데만 씁니다
- 결과 한 쪽(UID 200개 이하, `fetchSummaries`): cache에 있는 메일은 flag(Gmail은 label 포함)만 새로 받고, 서버가 돌려주지 않은 UID는 cache에서 지움. 없는 UID만 header를 받음
- 많은 UID(200개 초과, 통계·plan): 폴더 동기화(30초 유지) `UID SEARCH ALL` → 사라진 UID 삭제 → 남은 UID flag 갱신 → 새 UID header
- background 맞추기(`provider.warm` / `MailService.warmCache`): server 시작 때와 그 뒤 5분마다(이미 도는 중이면 건너뜀). 받은편지함 → 기본 범위 폴더 순서. 한 번의 연결 안에서 UIDVALIDITY 확인(바뀌면 폴더 비움)·`SEARCH ALL`·사라진 UID 삭제, 그 뒤 새 UID header를 배치마다 **따로 연결을 잡고** 받음(배치 사이에 화면 요청이 끼어듦, 배치마다 UIDVALIDITY 다시 확인). flag는 갱신하지 않음
- 상태: `MailService.cacheStatus()` → 계정별 idle/syncing/ready/failed, 폴더 진행, 받은 header 수, 마지막 동기화 시각(`folders.synced_at` 최댓값). 웹 UI `GET /api/cache-status`, 사이드바 아래 상태 줄(맞추는 중 2초, 아니면 1분마다 조회)
- 2026-12-08 변경 이유: 시작 때 맞추기가 cache 약 1만 통의 flag를 계정 연결을 잡은 채 다시 받아, 첫 목록이 189초·사이드바가 93초 기다렸음("cache 준비됨" 244초). 바꾼 뒤 켠 직후 첫 화면 5.5초·사이드바 2.7초·준비 11초, 켜 둔 뒤 첫 화면 1.4초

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

### 12.1 원격 쓰기 권한 (설계만, 2026-12-05)
나중에 휴대폰 Claude 앱이나 모바일 웹에서 메일 쓰기·보내기, 옮기기, 읽음 표시 등을 할 수 있게 하되, 지금(원격 = 읽기 전용)에서 한 단계씩 열 수 있도록 권한을 나눕니다. **아직 구현하지 않았습니다.** 지금 원격 MCP는 읽기 tool 5개만 노출하고, 원격에서는 웹 UI(`/ui`, `/api`)를 열지 않습니다.

**OAuth scope (3개)**

| scope | 허용하는 일 | tool |
|---|---|---|
| `mail.read` | 계정·폴더·검색·본문·통계 보기, 대량 정리 **미리 보기**와 job 조회 | list_accounts, list_folders, search_messages, get_message, mailbox_stats, plan_bulk_action, get_job |
| `mail.write` | 옮기기, 읽음/안 읽음, 별표, 휴지통, 복원, 보관, 폴더 만들기, 대량 적용, 되돌리기 | update_messages, create_folder, apply_plan, undo_job (+ `mail.read`) |
| `mail.send` | 메일 보내기 (5단계) | send_message (+ `mail.read`) |

- `mail.write`는 영구 삭제를 포함하지 않습니다 (Mailfold에는 영구 삭제 기능이 없음).
- `plan_bulk_action`은 메일을 바꾸지 않으므로 `mail.read`에 둡니다. 실행(`apply_plan`)만 `mail.write`.

**승인 화면(consent) 문구** — scope마다 한 줄씩 보여 주고, 요청한 scope만 체크합니다.
- `mail.read`: "메일 계정, 폴더, 메일 제목·본문, 통계를 볼 수 있습니다. 메일을 바꾸지 않습니다."
- `mail.write`: "메일을 옮기고, 읽음·별표 표시를 바꾸고, 휴지통으로 옮기거나 되돌리고, 폴더를 만들 수 있습니다. 영구 삭제는 할 수 없습니다."
- `mail.send`: "내 메일 계정으로 메일을 보낼 수 있습니다. 보내기 전에 매번 미리 보기를 확인합니다."

**원격 MCP**
- 서버는 token의 scope를 보고 **그 scope에 해당하는 tool만** 등록합니다 (지금 `createMcpServer(..., { write })`의 확장: `{ scopes }`). 없는 tool은 목록에도 나오지 않으므로 모델이 부를 수 없습니다.
- 호출 시점에도 scope를 다시 확인합니다 (token이 중간에 바뀌거나 범위가 줄어든 경우 대비). 부족하면 `403` + `insufficient_scope`.
- audit의 `via`에 `"remote"`와 token id(client)를 남깁니다.
- **발송**은 2단계로만: `send_message`는 먼저 미리 보기(받는 사람, 제목, 본문 앞부분, 첨부)와 `confirmToken`을 돌려주고, 사용자가 확인한 뒤 같은 내용으로 다시 불러야 실제로 보냅니다 (§13의 5단계).

**원격 대량 적용 추가 확인**
- 원격에서 `apply_plan`(대량)을 실행하려면 승인 화면과 별개로 **OTP를 다시 입력**받습니다. 예: plan 미리 보기 결과에 "적용하려면 OTP 필요"를 표시하고, `apply_plan(planId, fingerprint, otp)`에서 소유자 TOTP(30초)를 확인합니다. 로컬에서는 기존처럼 OTP 없이.
- 단건 `update_messages`(최대 50통)는 `mail.write`만으로 허용하되, 결과의 jobId로 언제든 되돌릴 수 있습니다.

**원격 웹 UI**
- 원격에서 웹 UI를 열려면 **OAuth 로그인 세션 뒤에만** 둡니다: 같은 authorization server로 로그인(비밀번호 + OTP)한 HttpOnly·Secure·SameSite=Strict cookie 세션이 있어야 `/ui`, `/api`를 엽니다. 세션에도 scope를 붙여 `/api`의 쓰기 endpoint를 같은 규칙으로 막습니다.
- 지금처럼 POST에는 같은 Origin + `x-mailfold: 1` header를 계속 요구합니다 (CSRF 방어).
- 원격 웹 UI의 대량 적용도 OTP 재입력.

**구현 순서 제안**: (1) scope별 tool 등록과 호출 시 확인 → (2) consent 화면 scope 선택 → (3) apply_plan OTP → (4) 원격 웹 UI 세션 → (5) 5단계 발송.

### 12.2 이용 환경과 배포 (계획, 2026-12-09 소유자 합의)
> 이 절은 **계획**입니다. 표의 "지금" 열과 "구현됨" 표시가 붙은 것만 현재 코드에 있습니다. 로컬 앱은 소유자가 "나중에"로 정했습니다.

**두 가지 이용 환경**

| | 환경 1. 로컬 PC 전용 | 환경 2. 서버 |
|---|---|---|
| 실행 | **계획:** Mac·Windows 앱으로 실행, 백그라운드 상주. **지금:** 터미널에서 `npm run mcp:http` / Claude 앱이 stdio로 실행 | 24시간 켜 둔 기기에서 상시 실행. 앱 형태일 필요 없음 |
| LLM 연결 | 같은 PC의 LLM·MCP 클라이언트 (Claude Desktop·Claude Code 등). **지금:** stdio, `http://127.0.0.1:8787/mcp` (구현됨) | 외부·휴대폰의 원격 MCP (claude.ai 커스텀 커넥터 등). **지금:** OAuth(비밀번호+OTP) 뒤 읽기 tool만 (구현됨, §12.1이 쓰기 확장 계획) |
| 웹 UI·MCP | 이 PC(127.0.0.1)에서만 접속 (구현됨, 그대로 유지). 같은 네트워크 접속은 하지 않음 (아래 "결정") | **계획:** 외부에서 로그인 뒤 접속 (§12.1 "원격 웹 UI"). **지금:** 원격 모드에서는 `/ui`·`/api`가 꺼져 있음 |
| 외부 접속 | 불가 (원격 MCP도 불가) | 가능. 고정 주소(도메인) 필요 |
| 실행 장소 | 사용자 PC | 미니PC, 상시 켜 둔 서버 기기. 클라우드 직접 실행은 비추천 (아래) |

**모든 형태 공통:** 계정 추가·설정, 상태 확인, 유지보수를 웹 UI(GUI)로 할 수 있어야 합니다. 터미널이나 설정 파일 편집 없이 쓸 수 있는 것이 목표입니다. 지금 웹 UI에 있는 관리 기능은 계정 관리·표시 설정·작업 기록·동기화 상태입니다. 업데이트·로그·서버 상태 화면은 없습니다.

**코드는 하나, 실행 모드 두 개**
- 로컬 앱과 서버를 따로 만들지 않습니다. 같은 core·MCP·웹 UI에 설정 `mode=local|server`만 다르게 줍니다. 기능을 고칠 때 한 곳만 고치면 되도록.
- **지금:** 별도 `mode` 설정은 없고, `MAILFOLD_PUBLIC_URL`이 있으면 원격(서버) 모드, 없으면 로컬 모드로 동작합니다 (`src/adapters/http/main.ts`). 계획은 이것을 명시적인 `mode`로 정리하는 것입니다.

**배포 파일 두 종류 (계획)**
- **로컬 앱** (mode=local 고정)
  - Mac 설치 파일(.dmg), Windows 설치 파일.
  - 실행하면 메뉴바(Mac)·트레이(Windows)에 상주하며 백그라운드에서 돌고, 로그인 시 자동 실행을 켤 수 있습니다.
  - 메뉴: "웹 UI 열기", 끄기 등.
  - 앱 포장 방식(Electron, Tauri, Node 단일 실행 파일 등)은 **미정**입니다. Windows에서의 키 저장소(지금 Mac은 키체인, 그 외는 키 파일)도 **미확인**입니다.
- **서버용** (mode=server 고정)
  - Docker 이미지 또는 설치 스크립트.
  - 인증(OAuth)과 tunnel 설정이 기본으로 켜져 있습니다.
- 사용자는 고를 필요 없이 자기 용도의 파일만 받으면 됩니다.

**추가로 고려할 점 (계획)**
- **결정 (2026-12-09): 로컬 모드는 같은 네트워크 접속을 열지 않습니다.** 웹 UI와 로컬 MCP(HTTP)는 지금처럼 127.0.0.1에서만 받습니다. 같은 와이파이에 열려면 로그인·기기 승인이 필요하고, 집 네트워크는 보통 HTTPS가 아니라 내용이 보일 수 있어 얻는 것에 비해 부담이 큽니다. 다른 기기(휴대폰 등)에서 쓰는 것은 환경 2(서버, 로그인·HTTPS)가 맡습니다. 그래서 로컬 모드에는 로그인을 두지 않습니다.
- **백업·이전:** 계정 설정과 암호화 마스터 키를 내보내고 가져오는 기능. 로컬에서 서버로 옮길 때 씁니다. 키를 함께 내보내므로 내보낸 파일 자체를 비밀번호로 암호화해야 합니다.
- **웹 UI에서 관리:** 새 버전 확인·업데이트, 로그 보기, 서버·계정 연결 상태 확인.
- **원격 MCP 권한:** OAuth 로그인 + 쓰기 권한 범위(읽기 / 정리 / 발송). 설계는 §12.1.
- **고정 주소:** 미니PC는 포트를 열지 않는 Cloudflare Tunnel(named tunnel) + 내 도메인 조합을 기본으로 권합니다. quick tunnel은 재시작하면 주소가 바뀝니다 (README "환경 2").
- **알림:** 서버가 꺼지거나 메일 계정 로그인이 실패하면 알려 주기. 알림 수단(메일, 푸시 등)은 **미정**입니다.

**클라우드 실행에 대한 판단**
- 클라우드(VPS 등)에서 Mailfold를 직접 실행하면 메일 비밀번호(와 암호화 키)를 외부 서버에 두게 됩니다. 그래서 **클라우드 직접 실행은 비추천**입니다.
- 더 안전한 구조: **메일 처리는 집의 미니PC(또는 상시 켜 둔 기기)가 하고, 클라우드는 연결 통로만** 맡습니다. Cloudflare Tunnel이 이 형태라서, 메일 비밀번호와 암호화 키는 집 기기에만 있습니다. 다만 HTTPS는 Cloudflare에서 풀렸다가 tunnel로 다시 전달되므로, MCP 요청·응답(메일 제목·본문 등)은 Cloudflare를 지나갑니다. 메일 계정 비밀번호와 키는 지나가지 않습니다.

---

## 13. 단계별 구현 계획 (개정안)

기존 계획(1 읽기 → 2 쓰기 → 3 발송 → 4 DB → 5 원격 → 6 웹 → 7 배포)에서, "MCP 우선 + 첫 활용이 대량 정리 + 모바일 필수"에 맞게 **원격을 발송보다 앞으로** 당겼습니다 (2026-12-04 확정).

| 단계 | 내용 | 끝났다는 기준 |
|---|---|---|
| **1. 읽기 core + 로컬 MCP + 측정** | core 타입·ports, connection pool, scope, Filter·search compiler, `list_accounts`/`list_folders`/`search_messages`/`get_message`/`mailbox_stats`, stdio + localhost HTTP adapter, `npm run bench` | 단위·통합·계약 테스트 통과, Claude Code에서 5개 계정 stats 조회, bench 결과 공유 |
| **2. 대량 정리** | Policy, plan/apply/job, audit log, `update_messages`, `undo_job`, Gmail 보관 방식 실측 확정, 네이버 휴지통 상한 확인(§6.3, 결론: IMAP 표시 제한) | §10.2 안전 테스트 전부 통과, 실제 계정에서 테스트 메일로 trash→undo 확인, 첫 실제 정리 1건 |
| **3. 원격 MCP (모바일)** | Streamable HTTP + OAuth, consent 화면, Cloudflare Tunnel | claude.ai 모바일 앱에서 stats → plan → apply 성공 |
| 4. 저장소 | SQLite: 계정 암호화(AES-256-GCM), plan/job/audit (header cache는 1단계에서 먼저 도입) | 재시작해도 job·audit 유지 |
| 5. 발송 | `send_message` (미리 보기 + 확인), 보낸편지함 저장 확인. 원격 권한은 §12.1의 `mail.send` | |
| 6. 웹 UI | 같은 core 위 web adapter | |
| 7. 배포 | Docker, 미니PC/VPS 등 | |

각 단계는 지금처럼 **사용자 승인 후** 다음으로 넘어갑니다.

---

## 14. 열린 질문 (결정 필요)

| # | 질문 | 제안 |
|---|---|---|
| Q1 | 원격 MCP(3단계)를 발송(기존 3단계)보다 먼저 할까요? | **확정 (2026-12-04): 먼저 합니다** |
| Q2 | 1~2단계 기간 동안 plan/job/audit을 메모리+JSONL 파일로 둘까요, 처음부터 SQLite로 할까요? | 메모리+JSONL. 구조는 port로 감싸 4단계에 교체 |
| Q3 | Gmail 보관 방식 | **확정 (2026-12-05)**: INBOX → 전체보관함 MOVE (§6.2) |
| Q4 | 네이버 휴지통 5,000통 상한 여부 | **결론 (2026-12-04)**: 웹 약 8,000통 vs IMAP 5,000통 → 저장 상한이 아니라 IMAP 폴더당 표시 제한. §6.3.3 규칙으로 대응 |
| Q5 | 기본 보호 대상 (별표, Gmail 중요, 최근 7일) | 이대로 시작하고 써 보면서 조정 |
| Q6 | 원격 로그인 방식 (비밀번호만 / 비밀번호+OTP) | 비밀번호+OTP (모바일에서도 입력 가능, 공개 URL 노출 대비) |
| Q7 | plan 1개 최대 5,000통, apply 대기 20초 | bench 후 조정 |

---

## 부록 A. 참고
- Claude connector 인증 문서: https://claude.com/docs/connectors/building/authentication.md
- Claude connector 개발 문서 (전송, 결과 크기, 제한 시간): https://claude.com/docs/connectors/building.md
- Gmail 대역폭 한도 (IMAP 다운로드 2,500MB/일, 업로드 500MB/일): https://knowledge.workspace.google.com/admin/gmail/gmail-bandwidth-limits?hl=en
- 이전 검토: 오픈소스 IMAP MCP 평가 문서, 빌드 계획 문서 (프로젝트 메모)
