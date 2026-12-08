# 계정 관리 설계: 메일 서버·계정을 화면에서 추가하기

- 상태: **설계안 (구현 전, 소유자 결정 필요)**, 2026-12-08
- 요청 (소유자, 2026-12-08): "다른 IMAP/SMTP 서버 추가 및 계정 등록, 기존 IMAP/SMTP 서버에 계정 추가 등록할 수 있게 하기."
  PC 앱 포장은 "나중에"이므로 이 문서에서는 다루지 않습니다. 다만 저장 방식은 PC 앱으로 옮겨도 그대로 쓸 수 있게 고릅니다.
- 관련: `docs/architecture.md` §6 Provider 전략, §12 인증·배포, §13의 4단계 "계정 암호화(AES-256-GCM)"

---

## 1. 지금 상태 (코드 조사, 2026-12-08)

### 1.1 계정 설정을 읽는 곳
설정은 `ConfigSource` 인터페이스(`src/config/source.ts`) 뒤에 있고, 지금 구현은 `FileConfigSource` 하나입니다. 세 파일에서 모읍니다.

| 파일 | 내용 | git |
|---|---|---|
| `config/providers.json` | 메일 서버 정의: `label`, `strategy`(`gmail` \| `imap`), IMAP·SMTP `host`·`port`·`secure`, `login`(`email` \| `localpart`) | 올림 |
| `.env` | 계정별 `<PROVIDER><번호>_EMAIL`, `_PASSWORD`, 선택 `_LOGIN` (예: `GMAIL1_EMAIL` → 계정 ID `gmail1`) | 제외 |
| `config/accounts.json` | 계정별 개인 설정: `alias`, `displayName`, `trashFolder` | 제외 |

- 계정 ID는 `.env` 키에서 정해집니다: provider 이름(소문자 영문) + 번호(1부터). 이전 형식 `MAILFOLD_ACCOUNT_<ID>_*`는 오류로 막고 `npm run migrate-env`가 새 형식으로 바꿉니다.
- 서버 주소·포트·보안은 **provider 단위**로만 정할 수 있습니다. 계정 하나만 다른 서버를 쓰려면 `providers.json`에 provider를 새로 만들어야 합니다.
- `.env`에서는 IMAP·SMTP 호스트, 포트, 보안, 휴지통·보관 폴더를 받지 않습니다. 휴지통 폴더는 `accounts.json`의 `trashFolder`로만 지정합니다.
- 비밀번호는 메모리의 `AccountConfig.password`에만 있습니다. `describeAccount`, `AccountInfo`(MCP `list_accounts`, 웹 UI `/api/accounts`)에는 들어가지 않습니다.
- 지금 `providers.json`에는 `gmail`, `naver` 두 개뿐입니다. 그래도 `strategy: "imap"` provider를 하나 더 적으면 일반 IMAP 서버를 바로 쓸 수 있는 구조입니다.

### 1.2 provider별 동작은 무엇으로 갈리나
- **`strategy` 값으로 갈립니다. 호스트 이름은 쓰지 않습니다.**
  - Gmail 전용 동작은 모두 `strategy === "gmail"`일 때만 켜집니다: `X-GM-LABELS`, `X-GM-RAW`(`gmailQuery`), 전체보관함 COPY, 기본 범위 = 전체보관함.
  - 그 밖의 계정은 모두 **네이버 규칙**을 그대로 받습니다(`strategy !== "gmail"`):
    - 폴더당 5,000통 표시 제한 가드(`IMAP_VISIBLE_LIMIT`, `FOLDER_GUARD` 4,900)
    - 휴지통 한 작업 1,000통 제한(`NAVER_TRASH_JOB_LIMIT`)
    - 보관 = 읽음 표시만 하고 폴더는 그대로
    - 옮긴 뒤 보이는지 확인(`invisibleAfterMove`)
  - 오류 안내 한 곳만 `provider === "naver"`로 분기합니다(`explainMailError`: 네이버 IMAP 사용 설정·로그인 아이디 안내).
- **따라서 일반 IMAP 서버를 지금 붙이면 네이버의 보수적인 규칙이 그대로 걸립니다.** 안전한 쪽이지만 문구가 "네이버"로 나오고, 실제로 제약이 없는 서버에는 지나친 제한입니다.
- 서버 기능 확인:
  - `MOVE`가 없으면 이동·휴지통을 거부합니다(`moveUids`). 원본을 지우는 방식으로 대신하지 않고, EXPUNGE도 쓰지 않습니다.
  - 휴지통은 SPECIAL-USE `\Trash` → 이름 추정 → `trashFolder` 순서로 찾고, 못 찾으면 거부합니다(`resolveTrash`).
  - `UIDPLUS`(COPYUID)가 없으면 옮긴 뒤 새 UID를 알 수 없어, "보이는지 확인"을 건너뜁니다.

### 1.3 계정 ID가 쓰이는 곳 (ID는 바꾸면 안 되는 이유)
| 곳 | 형태 |
|---|---|
| 메일 참조(메일 id) | `<계정ID>:<폴더 base64url>:<UIDVALIDITY>:<UID>` (`message-ref.ts`, ID 형식 `^[a-z0-9_]+$`) |
| header cache `data/mailfold-cache.sqlite` | `folders`, `messages` 표의 기본 키에 `account` |
| 작업 기록 `data/audit.jsonl` | 항목마다 `account`. `undo_job`이 이 값으로 provider를 찾음 |
| 웹 UI 표시 설정 `data/ui-settings.json` | `accounts.<ID>.nickname/color` |
| 개인 설정 `config/accounts.json` | 키가 계정 ID |
| MCP tool 인자 | `accounts: ["gmail1", "개인 네이버"]` (ID 또는 별칭) |

ID를 바꾸면 남아 있는 메일 id, 작업 기록(되돌리기), cache, 표시 설정이 모두 어긋납니다. 그래서 **ID는 처음에 정하면 바꾸지 않고, 지운 계정의 ID도 다시 쓰지 않는 것**이 맞습니다.

### 1.4 실행 중 계정 목록 바꾸기
- `createApp`(`src/app.ts`)이 시작할 때 `loadAccounts()`를 한 번만 부르고 provider 목록을 만듭니다. `MailService.providers`는 생성 뒤 바뀌지 않는 `Map`입니다.
  → **지금은 계정을 바꾸면 서버를 다시 시작해야 합니다.**
- 연결 풀(`ConnectionPool`)은 계정 ID별 항목을 처음 쓸 때 만들기 때문에, 새 계정을 받아들이는 데는 문제가 없습니다. 다만 계정 하나만 닫는 함수는 없습니다(`closeAll`만 있음).
- cache 동기화(`warmCache`)는 그때그때 provider 목록을 돌기 때문에, 목록이 바뀌면 다음 번에 자연스럽게 반영됩니다.
- **프로세스가 둘일 수 있습니다.** Claude Desktop/Code가 띄우는 stdio MCP(`npm run mcp:stdio`)와 웹 UI가 있는 HTTP 서버(`npm run mcp:http`)는 서로 다른 프로세스입니다. 웹 UI에서 계정을 바꿔도 stdio 쪽은 모릅니다.

### 1.5 SMTP
- 발송 기능은 아직 없습니다(architecture §13의 5단계).
- SMTP는 `npm run probe`의 연결 점검에서만 씁니다: nodemailer로 로그인(`verify`)만 하고 메일은 보내지 않습니다.

### 1.6 `npm run probe`
- 계정마다 읽기 전용으로 아래를 점검하고 `probe-report.json`에 남깁니다.
  - IMAP 로그인
  - CAPABILITY와 주요 기능 표(MOVE, SPECIAL-USE, UIDPLUS, CONDSTORE, QRESYNC, IDLE, ID, UTF8=ACCEPT, X-GM-EXT-1, LIST-STATUS)
  - 폴더 목록과 역할·근거·개수
  - 휴지통 찾기 결과
  - SMTP 로그인
- 메일을 옮기거나 표시를 바꾸지 않습니다. **이 로직을 그대로 "연결 테스트"에 다시 쓸 수 있습니다.**

### 1.7 다른 비밀 값 저장 선례
원격 로그인 소유자 비밀번호(`data/owner-auth.json`)는 scrypt hash로만 저장하고 파일 권한은 600입니다. 메일 계정 비밀번호는 서버에 그대로 보내야 하므로 hash로는 저장할 수 없고, **풀 수 있는 암호화**가 필요합니다.

---

## 2. 비밀번호(앱 비밀번호) 저장 위치

| | (A) .env만, UI는 표시 설정만 | (B) UI가 .env를 직접 수정 | (C) 암호화 저장소 파일 + 마스터 키 | (D) OS 키체인에만 |
|---|---|---|---|---|
| 화면에서 계정 추가 | ✗ (요청을 못 채움) | ○ | ○ | ○ |
| 파일이 새어 나갈 때 | 평문 노출 | 평문 노출 | 키 없이는 못 읽음 | 파일에 비밀번호 없음 |
| 백업·git 실수 | .env가 백업·동기화 폴더에 그대로 | 같음. UI 저장 때마다 .env 사본·백업이 늘어날 위험 | 저장소만 새면 안전, 키도 같이 새면 위험 | 안전 (키체인은 OS가 보호) |
| Mac → 미니PC·Docker | 쉬움 (.env 복사) | 쉬움 | 쉬움: 키 출처를 바꿈(키체인 → 키 파일/환경 변수) | **어려움**: Linux 서버·Docker에는 키체인이 없거나 잠김 |
| 나중 PC 앱 | 불편 | 불편 | 그대로 씀 (키는 앱의 OS 키체인) | 잘 맞음 |
| 구현 비용 | 0 | 중간: 주석·순서를 지키는 .env 편집, 동시 수정, 백업 | 중간: 암호화·키 관리·재암호화 | 낮음~중간: 네이티브 모듈(@napi-rs/keyring 등), OS마다 시험 |
| 기존 .env 계정 | 그대로 | 그대로 (같은 파일) | 그대로 읽음 (아래 §2.2) | 그대로 읽음 |

### 2.1 추천: (C) 암호화 저장소 + 키는 "OS 키체인 우선, 없으면 키 파일/환경 변수"
- 저장소: `data/accounts.json` (git 제외, 권한 600). 계정 설정은 평문으로 두고, **비밀번호만 계정마다 AES-256-GCM으로 암호화**합니다.
  - 형식 예: `{ "v": 1, "alg": "A256GCM", "kid": "k1", "iv": "...", "ct": "...", "tag": "..." }`
  - 계정 ID와 필드 이름을 AAD로 묶어, 암호문을 다른 계정 칸에 옮겨 붙이면 풀리지 않게 합니다.
- 마스터 키(32바이트 무작위)는 처음 저장할 때 만들고, 아래 순서로 찾습니다.
  1. `MAILFOLD_MASTER_KEY` 환경 변수 (Docker·미니PC용, base64)
  2. macOS 키체인 (서비스 "Mailfold", 항목 "master-key") — Mac 기본값
  3. `data/master.key` 파일 (권한 600) — 키체인을 못 쓸 때만. 이 경우 저장소와 같은 폴더라 보호가 약하다고 화면에 알립니다.
- 이유:
  - 파일이 백업·동기화·실수로 새어도 비밀번호가 드러나지 않습니다. Mac에서는 키가 키체인에 따로 있습니다.
  - 미니PC·Docker로 옮길 때는 키를 환경 변수로 주면 되고, PC 앱으로 포장해도 같은 형식을 씁니다.
  - architecture §13 4단계의 "계정 암호화(AES-256-GCM)" 계획과 같습니다. 지금 이것을 먼저 하는 셈입니다.
  - (D)만 쓰면 Docker·서버 이전이 막힙니다. (B)는 평문 문제를 그대로 둔 채 .env 편집이라는 새 위험만 늘립니다.
- 이전·백업: "계정 내보내기"는 비밀번호를 뺀 설정만 내보냅니다. 비밀번호까지 옮기려면 저장소 파일과 마스터 키를 따로 옮기라고 안내합니다. 둘을 한 파일로 묶는 기능은 만들지 않습니다.

### 2.2 기존 .env 계정과 함께 쓰기 (하위 호환)
- 계정 출처가 둘이 됩니다: **.env 계정**(지금처럼, 읽기 전용)과 **화면에서 만든 계정**(저장소).
- 같은 ID가 두 곳에 있으면 시작할 때 오류로 멈춥니다(어느 쪽을 쓸지 추측하지 않음).
- 화면의 계정 목록에서 .env 계정에는 "파일(.env) 설정"이라고 표시합니다. 고칠 수 있는 것은 닉네임·색·휴지통 폴더(accounts.json, ui-settings.json)뿐입니다.
- 선택 기능 "저장소로 옮기기": .env 계정의 비밀번호를 암호화 저장소로 옮깁니다. .env 줄은 자동으로 지우지 않고, 지울 줄을 안내만 합니다(.env를 프로그램이 고치지 않는 원칙 유지).
- `ConfigSource`에 `CompositeConfigSource(env, store)`를 두어 나머지 코드는 바뀌지 않게 합니다.

---

## 3. 계정 데이터 모델

```ts
interface StoredAccount {
  id: string;                 // ^[a-z][a-z0-9]{1,19}$, 만든 뒤 바꿀 수 없음. 지운 ID는 다시 쓰지 않음(tombstones)
  preset: "gmail" | "naver" | "daum" | "icloud" | "outlook" | "custom";
  profile: "gmail" | "naver" | "generic";   // 동작 규칙 묶음 (§3.1). strategy는 profile에서 나옴
  email: string;
  login: string;              // IMAP/SMTP 로그인 아이디 (프리셋 규칙으로 채우고 고칠 수 있음)
  password: Encrypted;        // §2.1 형식. API·로그·감사 기록에 절대 나가지 않음
  imap: { host: string; port: number; security: "tls" | "starttls" };
  smtp: { host: string; port: number; security: "tls" | "starttls" } | null;  // 없어도 됨 (읽기·정리만)
  alias?: string;             // 지금 accounts.json의 alias와 같은 뜻 (MCP에서 이름으로 가리키기)
  displayName?: string;       // 보내는 사람 이름 (발송 단계에서)
  folders?: { trash?: string; archive?: string };  // 서버가 알려 주지 않을 때만 수동 지정
  limits?: { folderVisible?: number | null; trashPerJob?: number };  // §3.2
  capabilities?: { checkedAt: string; list: string[] };  // 마지막 연결 테스트 결과 (안내용)
  disabled?: boolean;         // 끄기: 목록·검색·동기화에서 빠지고 데이터는 그대로
  createdAt: string; updatedAt: string;
}
```

- 닉네임·색은 지금처럼 `data/ui-settings.json`에 둡니다(화면 전용 설정).
- 보안은 `tls`(993/465)와 `starttls`(143/587)만 둡니다. **암호화 없는 접속은 고를 수 없습니다.**
  - STARTTLS는 반드시 업그레이드해야 접속하게 합니다(imapflow `doSTARTTLS: true`, nodemailer `requireTLS: true`).
  - 지금 `secure: false`는 서버가 STARTTLS를 광고하지 않으면 평문으로 갈 수 있으므로 같이 고칩니다.
- ID 자동 제안: 프리셋 이름 + 번호(`gmail4`, `daum1`, `mail1`). 저장 전에는 바꿀 수 있습니다. 기존 .env ID 규칙(`gmail1` 등)과 같은 모양입니다.
- 같은 이메일 + 같은 IMAP 호스트 계정이 이미 있으면 저장하지 않습니다(중복 동기화·중복 표시 방지).

### 3.1 profile: 계정별 동작 규칙을 "네이버냐 아니냐"에서 분리
지금 `strategy !== "gmail"`로 묶인 규칙을 profile 세 개로 나눕니다.

| 규칙 | gmail | naver | generic (그 밖의 IMAP) |
|---|---|---|---|
| Gmail 확장 (label, X-GM-RAW, 전체보관함) | ○ | ✗ | ✗ |
| 기본 범위 | 전체보관함 | INBOX + 일반 폴더 | INBOX + 일반 폴더 |
| 보관 | INBOX → 전체보관함 MOVE | 읽음 표시만 | `\Archive` 폴더가 있으면(또는 지정하면) MOVE, 없으면 읽음 표시만 |
| 폴더 표시 제한 가드 | 없음 | 5,000통 (관찰값) | **기본 켬(5,000)**: 확인 전까지 안전한 쪽. 계정 설정에서 끌 수 있음 |
| 휴지통 한 작업 상한 | 없음 | 1,000통 | 1,000통 (계정 설정으로 바꿈) |
| 옮긴 뒤 보이는지 확인 | 없음 | ○ | ○ (UIDPLUS가 있을 때) |
| 오류 안내 | 앱 비밀번호 | 네이버 IMAP 설정 | 프리셋별 안내(다음·iCloud·Outlook), 없으면 일반 문구 |

- 코드에서는 `p.account.strategy !== "gmail"` 대신 `p.account.rules.folderVisibleLimit` 같은 **규칙 값**을 읽게 바꿉니다.
- .env 계정은 provider로 profile을 정합니다: gmail → gmail, naver → naver, 그 밖에 `providers.json`에 추가한 imap provider → generic.

### 3.2 서버 기능(capabilities)에 따른 처리 (generic)
| 기능 | 없을 때 |
|---|---|
| `MOVE` | 이동·휴지통·보관 MOVE를 거부합니다(지금과 같음). 읽기·읽음·별표는 됩니다. 연결 테스트에서 "정리 기능 제한"으로 미리 알립니다 |
| `UIDPLUS` | 옮긴 뒤 새 UID를 몰라 "보이는지 확인"과 정확한 되돌리기 위치를 알 수 없습니다. 기본값은 **대량 작업(plan/apply)을 막고 한 통씩 작업만 허용**하는 것입니다 (열린 질문 Q4) |
| `SPECIAL-USE` | 이름으로 휴지통을 추정합니다(지금 규칙). 못 찾으면 수동 지정 전까지 휴지통 작업을 거부합니다 |
| `X-GM-EXT-1` | 일반 서버에서는 원래 없습니다. "직접 입력"으로 넣은 서버에 이 기능이 있으면 "Gmail 프리셋을 쓰세요"라고 안내합니다 |
| `CONDSTORE` | 지금은 쓰지 않습니다(나중에 flag 동기화 최적화용으로 기록만) |

- EXPUNGE 금지, 영구 삭제 없음, UIDVALIDITY 확인은 profile과 상관없이 모든 계정에 그대로 적용합니다.

---

## 4. 화면 흐름 (도구 ▾ > 계정 관리)

### 4.1 계정 목록
- 줄마다: 색 띠, 닉네임, 이메일, 서비스, 출처(화면/.env), 상태(정상·로그인 실패·꺼짐), 마지막 동기화.
- 버튼: [계정 추가], 줄마다 [수정] [끄기/켜기] [삭제]

### 4.2 계정 추가 (한 화면, 단계 표시)
1. **서비스 고르기**: Gmail · 네이버 · 다음/카카오 · iCloud · Outlook · 직접 입력.
   - 프리셋이 호스트·포트·보안·로그인 규칙을 채우고, 앱 비밀번호 만드는 곳 안내 링크를 보여 줍니다.
   - "직접 입력"은 IMAP(필수)과 SMTP(선택)의 호스트·포트·보안을 직접 넣습니다.
2. **이메일·로그인 아이디·앱 비밀번호 입력**
   - 비밀번호 칸: `type=password`, `autocomplete="new-password"`.
   - 이 값은 화면 상태·URL·로그·API 응답·작업 기록 어디에도 다시 나오지 않습니다. 저장 뒤에는 "●●●● (바꾸기)"로만 보입니다.
3. **[연결 테스트]**: probe 로직을 재사용하고 단계별로 결과를 보여 줍니다.
   - IMAP: 접속(TLS) → 로그인 → 폴더 목록 → 휴지통 찾기 → 주요 기능(MOVE·UIDPLUS·SPECIAL-USE…)
   - SMTP: 접속 → 로그인만 (보내지 않음)
   - 실패하면 이유를 사람 말로 보여 줍니다: 로그인 실패(앱 비밀번호·IMAP 사용 설정 안내), 접속 불가, 인증서 오류, 시간 초과.
   - 휴지통을 못 찾으면 폴더 목록에서 고르게 합니다.
4. **저장**: 연결 테스트를 통과해야 저장 버튼이 켜집니다. 소유자가 "그래도 저장"을 고르면 꺼진 상태로 저장합니다.
5. **첫 동기화**: 저장하면 바로 그 계정만 cache 동기화를 시작하고, 사이드바 아래 상태 줄에 진행을 보여 줍니다.

### 4.3 수정·끄기·삭제
- **수정**:
  - 닉네임·색·별칭·휴지통/보관 폴더·안전 한도는 바로 바꿉니다.
  - 비밀번호와 서버 주소는 바꿀 때 다시 연결 테스트를 합니다.
  - 이메일·ID는 바꿀 수 없습니다(바꾸려면 새 계정).
- **끄기**: 목록·검색·통계·동기화·MCP에서 빠집니다. 저장소·cache·기록은 남습니다.
- **삭제** (확인 창: "메일 서버의 메일은 그대로 둡니다. Mailfold에서 이 계정 설정과 저장된 header만 지웁니다"):
  - 지움: 저장소의 계정(비밀번호 포함), cache 행, `ui-settings.json` 항목, 연결
  - 남김: `audit.jsonl` 기록(작업 기록 화면에서는 "삭제된 계정"으로 표시, 되돌리기 불가), ID tombstone
  - .env 계정은 화면에서 지울 수 없고 ".env에서 줄을 지우고 다시 시작"하라고 안내합니다.
- 같은 서비스에 계정 여러 개: 프리셋은 몇 번이든 고를 수 있습니다. ID만 다르게(`gmail4`, `gmail5`) 붙습니다.

### 4.4 입력 검사
- 이메일 형식, 호스트(도메인 이름 또는 IP, 공백·경로·`://` 없음), 포트 1~65535(프리셋 밖 포트는 경고), ID 형식·중복·tombstone.
- 내부망 주소(SSRF): 이 화면은 로컬(127.0.0.1) 전용이고 쓰는 사람이 소유자 한 명입니다.
  - 추천: **사설망 주소(회사 내부 메일 서버 등)도 허용**합니다. 다만 `localhost`·`127.0.0.0/8`·링크 로컬(169.254/16)은 경고 후 허용합니다(시험 서버 용도).
  - 이 결정은 원격 모드에서 계정 관리를 켜게 될 때 다시 봅니다 (열린 질문 Q5).

---

## 5. 보안·권한

- **로컬 전용**: `/api/accounts/*` 관리 API와 화면은 지금 웹 UI처럼 로컬 모드(127.0.0.1)에서만 켭니다. 원격 모드(OAuth, 휴대폰)에는 아예 없습니다. MCP tool로도 계정을 추가·삭제할 수 없게 합니다(AI가 비밀번호를 다루지 않게).
- **CSRF**: 지금 POST 규칙(같은 Origin + `X-Mailfold` header)을 그대로 씁니다. 비밀번호가 담긴 요청은 JSON body로만 받고, 쿼리 문자열은 거부합니다.
- **노출 금지**: 비밀번호가 다음 어디에도 나오지 않는 것을 테스트로 고정합니다.
  - API 응답, `list_accounts`, 오류 메시지, 서버 로그, `audit.jsonl`
  - 연결 테스트 결과: 서버 응답에 들어 있는 경우는 그 부분을 가립니다
- **파일 권한**: 저장소·키 파일은 600으로 만들고, 시작할 때 권한이 넓으면 경고합니다.
- **기록**: 계정 추가·수정·삭제는 `audit.jsonl`에 남깁니다(무엇을 바꿨는지만, 값 없음: `{kind:"account", action:"add", account:"daum1"}`).
- **메모리**: 복호화한 비밀번호는 연결할 때만 꺼내 쓰고, 화면용 객체에는 넣지 않습니다.

---

## 6. 실행 중 반영

| 안 | 내용 | 비용 |
|---|---|---|
| (1) 재시작 안내 | 저장 후 "적용하려면 Mailfold를 다시 시작하세요" | 아주 낮음. 하지만 화면에서 추가한 의미가 반감됨 |
| (2) HTTP 서버만 실행 중 반영 (추천) | `MailService.addProvider/removeProvider`, `ConnectionPool.close(id)`, 추가된 계정만 `warmCache([id])`. MCP `list_accounts`는 매번 현재 목록을 읽으므로 자동 반영 | 중간 |
| (3) 모든 프로세스 반영 | (2) + stdio MCP 프로세스가 tool을 부를 때마다 저장소 파일의 변경 시각을 보고 바뀌었으면 다시 읽음 | (2) + 조금 |

- 추천은 **(2)를 먼저, (3)을 이어서**입니다. stdio 쪽은 파일 변경 시각 확인만 하면 되므로 비용이 작고, Claude Desktop을 다시 켜지 않아도 됩니다.
- 실행 중인 작업(job)이 있는 계정은 삭제·끄기를 거부합니다("작업이 끝난 뒤 다시").

---

## 7. 구현 단계 (작게 commit)

1. **규칙 분리**: profile(gmail/naver/generic)과 계정별 rules 값. `strategy !== "gmail"` 분기를 규칙 값으로 바꿈. STARTTLS 필수화. (동작 변화 없음, 기존 테스트 그대로 통과)
2. **암호화 저장소**: `AccountStore`(AES-256-GCM, 키 출처 3가지, 파일 600, tombstone) + `CompositeConfigSource`(.env + 저장소, ID 충돌 오류). 단위 테스트.
3. **연결 테스트 API**: probe 로직 재사용, 단계별 결과, 비밀번호 가림. `POST /api/accounts/test`.
4. **계정 관리 API**: 추가·수정·끄기·삭제(+ cache·표시 설정 정리), 실행 중 반영 (§6의 2).
5. **화면**: 도구 > 계정 관리 (목록, 추가 단계, 수정, 삭제 확인), 프리셋 표.
6. **stdio 반영** (§6의 3), README·handoff 갱신.
7. (선택) .env 계정을 저장소로 옮기기.

### 7.1 테스트 계획
- 가짜 IMAP/SMTP 서버(지금 통합 테스트가 쓰는 시험 서버 방식)로 연결 테스트를 시험합니다:
  - 성공
  - 로그인 실패
  - 접속 불가(닫힌 포트)
  - 시간 초과
  - 인증서 오류(자체 서명)
  - STARTTLS 미지원 서버 거부
  - capabilities 변형(MOVE 없음, UIDPLUS 없음, SPECIAL-USE 없음, X-GM-EXT-1 있음)
  - 휴지통 없음
- 저장소:
  - 암호화 → 복호화 왕복
  - 다른 키·다른 계정 칸(AAD)으로는 실패
  - 파일 권한 600
  - 손상된 파일은 오류(조용히 비우지 않음)
  - tombstone ID 재사용 거부
- 비밀번호 비노출: 모든 관리 API 응답·오류·로그·audit을 문자열 검색해서 시험 비밀번호가 없는지 확인합니다.
- 삭제: 메일 서버에 어떤 쓰기 명령도 가지 않음(명령 기록 확인), cache·표시 설정만 정리됨.
- 하위 호환: 지금 `.env` + `providers.json` + `accounts.json`만 있는 상태에서 동작·ID·메일 id가 그대로입니다.

---

## 8. 위험과 열린 질문

### 위험
- 마스터 키를 잃으면 저장소의 비밀번호를 되살릴 수 없습니다. 메일은 안전하고 계정 비밀번호만 다시 넣으면 됩니다. 화면에서 이 점을 알립니다.
- `data/master.key`로 대체하는 경우는 저장소와 키가 한 폴더에 있어 보호가 약합니다(백업에 함께 들어감).
- 일반 IMAP 서버는 서버마다 제약이 다릅니다(표시 제한, 휴지통 자동 비우기 등). 확인 전까지는 보수적인 한도를 둡니다.
- 네이티브 키체인 모듈은 OS·Node 버전에 따라 설치가 실패할 수 있습니다. 실패하면 키 파일로 대체하고 알립니다.

### 소유자에게 물어볼 것
| # | 질문 | 제안 |
|---|---|---|
| Q1 | 비밀번호 저장 방식 | **(C) 암호화 저장소 + 키는 Mac 키체인(Docker·미니PC는 환경 변수)** |
| Q2 | 기존 .env 계정 | 그대로 두고(읽기 전용 표시), 원하면 "저장소로 옮기기" 제공 |
| Q3 | 실행 중 반영 범위 | 웹 UI 서버는 바로 반영, Claude Desktop용 stdio MCP도 파일 변경을 보고 반영 |
| Q4 | 일반 IMAP의 안전 한도 기본값 | 폴더 5,000통 가드 켬, 휴지통 1,000통/작업, UIDPLUS 없으면 대량 작업 막음 |
| Q5 | 사내망·로컬 주소 서버 허용 | 허용(로컬 전용이므로), localhost는 경고 |
| Q6 | 먼저 넣을 프리셋 | Gmail, 네이버, 다음/카카오, iCloud, Outlook + 직접 입력 |

---

## 9. 구현 결과와 설계와 달라진 점 (2026-12-08)

소유자 결정: Q1~Q4·Q6은 제안대로, **Q5는 "내부망 기본 차단, 계정마다 허용 토글"**로 정했습니다.

### 9.1 만든 것
| 단계 | 내용 | 주요 파일 |
|---|---|---|
| 1 | profile(gmail·naver·generic)별 규칙, 일반 서버 문구, UIDPLUS 없으면 대량 이동 거부, STARTTLS 필수 | `core/rules.ts`, `core/write-guards.ts` |
| 2 | 암호화 저장소 `data/accounts.json` + 마스터 키(환경 변수·키체인·키 파일), .env 계정과 합쳐 읽기 | `infra/account-store.ts`, `config/stored-accounts.ts`, `config/presets.ts`, `config/source.ts` |
| 3 | 연결 테스트(주소 → IMAP 로그인 → 폴더·휴지통 → SMTP 로그인), `POST /api/accounts/test` | `probe/account-check.ts`, `infra/net-guard.ts` |
| 4 | 관리 API(목록·ID 제안·추가·수정·끄기·삭제), 재시작 없이 반영(`app.reload`) | `accounts/manager.ts`, `app.ts` |
| 5 | 화면: 도구 > 계정 관리 | `adapters/http/ui/*` |
| 6 | 다른 프로세스(Claude Desktop의 stdio MCP ↔ 웹 UI)가 저장소 변경을 3초 안에 따라감 | `app.ts` `watchAccountStore` |

### 9.2 설계와 다르게 한 것 (이유)
- **내부망 서버 기본 차단** (§5·Q5와 다름): 소유자 결정. 서버 이름을 DNS로 풀어 사설·loopback·link-local·CGNAT·예약 주소면 연결 테스트·저장을 거부합니다. 계정의 "내부망 서버 허용"을 켜면 통과합니다. 웹 UI가 이 PC나 내부망의 다른 서비스를 두드려 보는 도구로 쓰이지 않게 하려는 것입니다. 검사는 연결 테스트·저장 때 하고, 실행 중 매 연결마다 다시 하지는 않습니다(로컬 전용 도구라 DNS를 바꿔치기하는 공격 이득이 작음).
- **SMTP 필수**: 메일을 보내는 기능은 아직 없지만, 설정이 반쪽인 계정이 생기지 않게 SMTP 로그인까지 확인합니다.
- **카카오메일을 다음과 따로**: 로그인 아이디 규칙(다음은 @ 앞, 카카오는 이메일 전체)과 서버가 달라 프리셋을 나눴습니다.
- **키체인은 네이티브 모듈이 아니라 `/usr/bin/security`** (§8 위험 항목 해소): 설치가 필요 없고 Node 버전에 영향받지 않습니다.
  - `security`로 만든 항목은 접근 목록에 `security` 자신이 들어가므로, 터미널이나 Claude Desktop이 띄운 Mailfold가 다시 읽을 때 **허용 창이 뜨지 않습니다**.
  - 키 값은 `security -i`에 stdin으로 넘겨 프로세스 목록(`ps`)에 보이지 않게 합니다.
  - 키체인 항목(서비스 "Mailfold", 계정 "master-key")은 **화면에서 계정을 처음 저장할 때 한 번** 만들어집니다. 계정을 추가하지 않으면 키체인에 아무것도 생기지 않고, `data/accounts.json`이 없으면 시작할 때 키체인에 접근하지도 않습니다.
  - 키체인이 잠겨 있으면(예: SSH로만 접속한 세션) 다른 출처로 조용히 바꾸지 않고 오류를 보여 줍니다. 어느 출처를 썼는지는 저장소 파일(`keySource`)에 적어 둡니다.
- **암호문 형식**: `{iv, ct, tag}`(AES-256-GCM, 12바이트 IV)이고 AAD는 `mailfold:v1:account:<id>`입니다. 키가 맞는지 먼저 확인하는 `check` 값을 저장소에 둡니다(틀린 키면 "풀지 못했습니다"로 바로 멈춤).
- **`CompositeConfigSource` 대신 `FileConfigSource({ store })`**: 기존 클래스에 저장소를 붙여 .env 계정 → 저장소 계정 순서로 합칩니다. 같은 ID가 두 곳에 있으면 시작하지 않습니다.
- **계정 관리 기록은 `data/account-events.jsonl`** (§5의 `audit.jsonl`과 다름): `audit.jsonl`은 되돌리기·휴지통 원래 위치 찾기가 줄 모양을 믿고 읽으므로 다른 모양의 줄을 섞지 않았습니다. 기록에는 시각·계정 ID·동작·바꾼 칸 이름만 있고 값은 없습니다.
- **저장은 서버에서 연결 테스트를 다시 통과해야** 합니다(추가, 그리고 아이디·비밀번호·서버·휴지통·내부망 허용을 바꾸는 수정). 별칭만 바꾸면 시험하지 않습니다.
- **진행 중인 대량 작업이 하나라도 있으면** 계정 수정·삭제를 거부합니다(계정별이 아니라 전체). 끄기·켜기만은 허용합니다.
- **stdio 반영은 tool 호출 때가 아니라 3초마다** 저장소 파일의 수정 시각을 봅니다(웹 UI 서버도 같은 방식으로 다른 프로세스 변경을 따라감). 다시 읽다 실패하면 지금 계정을 그대로 둡니다.
- **.env 계정의 휴지통 폴더를 화면에서 고치기는 만들지 않았습니다**: 지금처럼 `config/accounts.json`에 적습니다.
- **일반 IMAP의 "보관"**: 네이버와 같이 읽음 처리만 합니다. `\Archive` 폴더로 옮기는 동작은 서버마다 의미가 달라 미뤘습니다.

### 9.3 사용자가 할 일
- 화면에서 계정을 처음 저장할 때 Mac 키체인에 "Mailfold" 항목이 생깁니다. 보통 허용 창은 뜨지 않지만, 키체인이 잠겨 있으면 저장이 실패하니 Mac에 로그인한 상태에서 하세요.
- 키체인 항목을 지우면 저장한 비밀번호를 풀 수 없습니다. 그때는 `data/accounts.json`을 지우고 계정을 다시 추가하면 됩니다(메일 서버의 메일은 그대로).
- 미니PC·Docker로 옮길 때는 `MAILFOLD_MASTER_KEY`(base64 32바이트)를 주고 저장소를 새로 만들거나, Mac의 키를 그 값으로 옮겨야 합니다(키체인에서 꺼내는 기능은 아직 없음).

### 9.4 .env 계정을 저장소로 옮기기 (7단계)
- 계정 카드의 "저장소로 옮기기"는 **같은 ID**·설정·비밀번호를 암호화 저장소에 넣고 `fromEnv: true`로 표시합니다. ID가 같아 메일 id·cache·작업 기록이 그대로 이어집니다.
- `.env`는 고치지 않습니다. 지울 키 이름(`<ID>_EMAIL`, `<ID>_PASSWORD`, 있으면 `<ID>_LOGIN`)만 화면에 알려 줍니다. 값은 읽어 보여 주지 않습니다.
- `.env` 줄이 남아 있는 동안에는 §2.2의 "같은 ID면 시작하지 않음" 대신 **옮긴 저장소 쪽을 같은 자리(순서)에** 씁니다. 저장소에서 꺼 두면 .env 쪽이 되살아나지 않습니다.
- 옮긴 계정을 지웠는데 .env 줄이 아직 있으면 .env 계정으로 돌아갑니다(ID 기록은 이어짐).
- 옮길 때 연결 테스트는 하지 않습니다(이미 쓰고 있던 같은 설정이므로 실제 메일 서버에 다시 접속하지 않음).

### 9.5 끄기·삭제와 config/accounts.json, 지운 ID 다시 쓰기 (2026-12-08)
- **고친 오류:** 저장소 계정(옮긴 계정 포함)을 끄면 실행 목록에서 빠지는데, `config/accounts.json`에 그 ID의 설정(별칭 등)이 있으면 "없는 계정 ID" 검증에 걸려 다시 읽기가 실패했습니다. 이미 저장소에는 `disabled`가 적힌 뒤라 다음 시작도 막혔습니다. 이제 저장소가 아는 ID(꺼진 것, 지운 것, 옮긴 것)의 설정 줄은 오류가 아니라 쓰지 않고 넘어가며, 바꾼 뒤 다시 읽기가 실패하면 저장소를 바꾸기 전으로 되돌립니다. 다른 프로세스의 자동 다시 읽기가 같은 이유로 계속 실패하면 같은 오류는 한 번만 적습니다.
- **지운 ID 다시 쓰기:** 지운 ID는 지울 때의 이메일 주소와 함께 기록합니다(`removedEmails`). **같은 이메일(대소문자 무시)로 다시 추가할 때만** 그 ID를 다시 쓸 수 있고, 다른 이메일에는 계속 거부합니다.
  - 안전한 이유: §2.1의 걱정은 옛 메일 id·작업 기록이 *다른* 메일함을 가리키는 것입니다. 같은 이메일이면 같은 메일함이라 옛 기록이 가리키는 곳도 같습니다. 삭제 때 cache는 지웠으므로 새로 채우고, 옛 메일 id는 UIDVALIDITY 검사로 서버 쪽이 바뀌었으면 거부됩니다. 작업 기록(audit)은 지우지 않고 그대로 남습니다.
  - 이메일 기록이 없는 예전 삭제 기록은 어느 메일함인지 알 수 없어 계속 거부합니다.
  - 추가 화면은 ID를 직접 고치지 않았으면 이메일을 적은 뒤 같은 이메일로 지웠던 ID를 다시 제안합니다 (`/api/accounts/suggest-id?preset=&email=`).
