# Mailfold

> Mailfold = mail + manifold: many mailboxes folded into one.

Mailfold는 manifold와 mail을 합친 이름으로, 여러 메일 계정(Gmail 여러 개 + 네이버 등)을 하나로 모아 준다는 뜻입니다.

이름 그대로, 흩어져 있는 메일 계정을 IMAP/SMTP로 한곳에 연결해 웹 UI와 claude.ai 원격 MCP(모바일 포함)에서 함께 읽고 관리하는 것을 목표로 하는 메일 서버입니다.
지금은 **1단계(읽기 + 로컬 MCP + 성능 측정)** 입니다. 전체 설계는 [docs/architecture.md](docs/architecture.md)를 보세요.

## 준비

- Node.js 22 이상
- 계정마다 앱 비밀번호(app password)
  - Gmail: 2단계 인증을 켠 뒤 Google 계정 > 보안 > 앱 비밀번호
  - 네이버: 메일 환경설정에서 IMAP/SMTP 사용을 켜고, 2단계 인증 사용 시 애플리케이션 비밀번호 발급

## 이용 방법

Mailfold는 같은 core를 두 가지 환경에서 씁니다. 지금 기본은 환경 1입니다.

앞으로의 방향 (계획, 아직 구현 안 됨, 자세한 내용은 [docs/architecture.md §12.2](docs/architecture.md)):
- **환경 1. 로컬 PC 전용:** Mac·Windows 앱으로 실행해 메뉴바·트레이에서 백그라운드로 돌고, 같은 PC의 LLM이 MCP로 연결합니다. 웹 UI와 MCP는 이 PC에서만 열리고(127.0.0.1), 같은 와이파이의 다른 기기·외부·원격 접속은 하지 않습니다. 휴대폰 등 다른 기기에서 쓰려면 환경 2를 씁니다.
- **환경 2. 서버:** 미니PC나 상시 켜 둔 기기에서 24시간 실행하고, 고정 주소(도메인)로 휴대폰 등 원격 MCP와 외부 접속을 받습니다. 앱 형태일 필요는 없습니다(Docker 또는 설치 스크립트). 클라우드 직접 실행은 메일 비밀번호를 외부에 두게 되어 비추천하고, 대신 집 기기가 메일을 처리하고 Cloudflare Tunnel은 통로만 맡는 구조를 씁니다.
- 코드는 하나이고 설정(`mode=local|server`)만 다릅니다. 배포 파일만 두 종류(로컬 앱 / 서버용)로 나눕니다.
- 어느 쪽이든 계정 관리·상태 확인·업데이트 같은 관리는 웹 UI로 합니다.

아래는 **지금 구현된** 사용법입니다.

### 환경 1. 로컬 PC에서만 작업 (기본)

- Mailfold를 이 PC에서 실행하고, 같은 PC의 Claude(Claude Code, Claude Desktop)가 연결합니다.
- 연결 방식: stdio(`npm run mcp:stdio`, Claude 앱이 직접 실행) 또는 로컬 HTTP(`npm run mcp:http`, `http://127.0.0.1:8787/mcp`, 인증 없음, 이 PC에서만 접속 가능)
- 인터넷에 열지 않으므로 로그인 설정이 필요 없습니다.
- 한계: 이 PC가 꺼져 있거나 Mailfold가 실행 중이 아니면 쓸 수 없습니다. 휴대폰이나 다른 PC에서는 접속할 수 없습니다.
- 설정 방법은 아래 [1단계: 로컬 MCP server](#1단계-로컬-mcp-server-읽기-전용)를 보세요.

### 환경 2. 서버에서 실행해 외부에서도 접속 (휴대폰 Claude 앱, 다른 PC, 다른 LLM)

- Mailfold를 server(이 PC나 미니PC·VPS)에서 원격 모드로 실행하고, HTTPS 주소를 claude.ai 커스텀 커넥터로 등록합니다. 로그인(OAuth, 소유자 비밀번호 + OTP)이 필수입니다.
- 주소를 만드는 방법:
  - **도메인 없음**: Cloudflare 무료 quick tunnel(`cloudflared tunnel --url ...`). server와 tunnel이 계속 켜져 있는 동안은 같은 주소로 쓸 수 있습니다. 단 server(또는 tunnel)가 꺼졌다 켜지면 주소가 바뀌어, 커넥터 주소를 바꾸고 다시 로그인해야 합니다.
  - **도메인 있음**: Cloudflare named tunnel(Cloudflare에 연결한 내 도메인 필요) 등으로 고정 주소를 쓰면, server가 재부팅돼도 커넥터를 다시 등록할 필요가 없습니다. 도메인 없이 무료 고정 주소가 필요하면 Tailscale Funnel(`이름.ts.net`)도 대안입니다.
- 주소가 같으면 server를 재시작해도 로그인은 유지됩니다 (token은 `data/mailfold-auth.sqlite`, 30일 동안 자동 갱신).
- 확인 기록: 2026-12-04 quick tunnel로 휴대폰 Claude 앱에서 커넥터 연결과 메일 읽기 성공.

### 환경 2 설정 방법


휴대폰 앱의 커스텀 커넥터는 Anthropic 서버가 인터넷으로 MCP server에 접속합니다. 그래서 HTTPS 주소와 로그인(OAuth)이 필요합니다.
이 PC가 켜져 있고 server와 tunnel이 돌고 있어야 합니다.

1. 소유자 로그인 만들기 (본인이 터미널에서 직접, 한 번만)
   ```bash
   npm run auth:setup        # 비밀번호 + OTP. 설정 키를 iOS 암호 앱이나 인증 앱에 등록
   npm run auth:setup -- --no-otp       # 비밀번호만
   npm run auth:setup -- --revoke-all   # 발급한 token 모두 무효화
   ```
   `data/owner-auth.json`(권한 600)에 저장합니다. 비밀번호는 scrypt hash로만 저장합니다.
2. tunnel 열기 (Cloudflare 무료 quick tunnel, 실행할 때마다 주소가 바뀜. 설치: `brew install cloudflared`)
   ```bash
   cloudflared tunnel --url http://127.0.0.1:8787    # 출력된 https://xxx.trycloudflare.com 확인
   ```
3. 원격 모드로 server 실행
   ```bash
   MAILFOLD_PUBLIC_URL=https://xxx.trycloudflare.com npm run mcp:http
   ```
4. claude.ai → 설정 → 커넥터 → 커스텀 커넥터 추가 → `https://xxx.trycloudflare.com/mcp`.
   연결하면 Mailfold 승인 화면이 열리고, 비밀번호와 OTP를 넣으면 끝입니다. 휴대폰 앱에도 같은 커넥터가 보입니다.
   tunnel 주소가 바뀌면 기존 커넥터를 지우고 새 주소로 다시 추가한 뒤 다시 로그인합니다.

iOS 암호 앱에 OTP를 등록할 때는 "설정 키"만 넣으면 됩니다 (기본값이 Mailfold와 같은 TOTP·6자리·30초).

보안 동작: 모든 `/mcp` 요청에 access token(1시간) 필요, refresh token(30일)은 쓸 때마다 교체, token은 hash로만 저장,
redirect는 claude.ai·claude.com 콜백과 localhost만 허용, 로그인 5번 실패하면 15분 잠금, 같은 OTP 재사용 거부. 권한은 지금 읽기(`mail.read`)만 있습니다.

## 웹 UI (로컬 전용)

모든 계정의 메일을 한 화면에서 보고, 검색하고, 골라서 한꺼번에 정리할 수 있습니다.

```bash
npm run mcp:http          # 그다음 브라우저에서 http://127.0.0.1:8787/ui
```

- 위쪽 메뉴: **메일** / **작업 기록**(되돌리기) / **도구 ▾** — 통계(보낸 사람·도메인·월·폴더·계정별), **계정 관리**, **계정 표시 설정**, **화면 밝기**(자동·라이트·다크, 브라우저에 기억). 오른쪽 "단축키 보기: ?".
- **계정 관리** (도구 ▾ > 계정 관리): 메일 계정을 화면에서 추가·수정·끄기·삭제합니다. 다시 시작할 필요가 없고, Claude Desktop의 Mailfold도 3초 안에 따라옵니다.
  - 서비스 고르기: Gmail, 네이버, 다음, 카카오메일, iCloud, Outlook, 직접 입력. 앱 비밀번호 만드는 곳을 함께 안내합니다.
  - **연결 테스트**를 통과해야 저장됩니다: 서버 주소 → 받는 서버(IMAP) 로그인 → 폴더·휴지통 → 보내는 서버(SMTP) 로그인. 메일은 읽기만 하고 보내지 않습니다.
  - 암호화 없는 연결은 받지 않습니다(SSL/TLS 또는 STARTTLS). 이 PC·내부망(사설 IP) 메일 서버는 기본으로 막고, 계정마다 "내부망 서버 허용"을 켜야 연결합니다.
  - 비밀번호는 `data/accounts.json`에 계정마다 AES-256-GCM으로 암호화해 둡니다. 마스터 키는 Mac 키체인(항목 "Mailfold", **처음 저장할 때 한 번 만들어짐**), 없으면 `MAILFOLD_MASTER_KEY` 환경 변수나 `data/master.key` 파일에 둡니다.
  - `.env`의 계정은 "파일 설정 (.env)"으로 보이고 화면에서 바꾸지 않습니다(그대로 동작). 같은 ID가 .env와 저장소에 함께 있으면 시작하지 않습니다.
  - "저장소로 옮기기"를 누르면 같은 ID로 저장소에 옮깁니다(메일 목록·작업 기록 이어짐). `.env`는 고치지 않고 지울 줄만 알려 주며, 그 줄이 남아 있어도 옮긴 쪽을 씁니다.
  - 삭제하면 저장한 비밀번호·메일 목록 cache·닉네임 설정을 지우고 작업 기록은 남깁니다. 메일 서버의 메일은 건드리지 않습니다. 지운 ID는 같은 이메일 주소로 다시 추가할 때만 다시 쓸 수 있습니다 (다른 이메일에는 쓰지 않음).
  - 계정 관리 기록은 `data/account-events.jsonl`(무엇을 했는지만, 값 없음). 자세한 내용: [docs/design-accounts.md](docs/design-accounts.md) §9.
- 모양: 글꼴은 IBM Plex Sans KR 한 가지(400·500·600, 숫자 폭 같음). 글꼴 파일은 `@fontsource/ibm-plex-sans-kr` 패키지(SIL Open Font License 1.1)에서
  Mailfold가 직접 주므로 인터넷 없이도 같게 보입니다. 파랑은 선택·현재 위치에만, 빨강은 휴지통 같은 위험 버튼에만 씁니다.
- 계정 닉네임·색: 계정마다 짧은 닉네임과 색 하나를 목록 줄 왼쪽 띠, 계정 이름, 사이드바 띠·안 읽음 수에 씁니다(색만으로 구분하지 않게 닉네임도 항상 표시).
  기본값은 닉네임 = 계정 별칭 → 설정의 표시 이름(NAME) → 계정 ID, 색 = 계정 순서대로 자동(청록·보라·황토·자홍·초록, 6번째부터 같은 계열 변형).
  "도구 > 계정 표시 설정"에서 바꾸면 `data/ui-settings.json`(git 제외, 닉네임과 색 이름만)에 저장됩니다. 색은 글자 대비 4.5 이상인 팔레트에서만 고릅니다 (색 버튼을 누르면 목록이 열리고, 키보드로는 ↓로 열어 화살표·Enter로 고름).
- **메일 화면** (첫 화면)
  - 왼쪽 사이드바: "전체 받은편지함"(모든 계정 합계)과 계정마다 받은편지함. 옆 숫자는 안 읽음(계정 색, 굵게)·전체 메일 수.
    접으면(사이드바 맨 위 « 버튼, 접힌 뒤에도 같은 자리의 » 버튼으로 펼침) 계정 닉네임과 메일 수만 세로로 보입니다. 계정 오른쪽 › 를 누르면 그 계정의 폴더(보낸편지함·휴지통·label 등)와 폴더별 수가 펼쳐집니다(기본은 접힘). "모든 폴더"는 휴지통·스팸을 뺀 범위(Gmail은 전체보관함).
    네이버 휴지통 옆에는 "IMAP은 최신 5,000통만 보입니다 · 웹에는 더 있을 수 있음", 5,000통 이상인 폴더에는 "최신 5,000통만 보입니다"가 붙습니다.
  - 목록: 처음엔 모든 계정의 받은편지함 메일을 최신순으로 한 목록에 보여 줍니다. 한 줄은 두 줄짜리(54px):
    왼쪽 계정 색 띠, 윗줄에 보낸 사람 이름·계정 닉네임·날짜(오늘은 시각, 올해는 월·일, 그 전은 연·월·일), 아랫줄에 제목.
    주소·전체 날짜·크기·폴더는 마우스를 올리면 보입니다. 안 읽은 메일은 보낸 사람·제목이 굵게, 고른 메일은 옅은 파랑 배경, 열어 본 메일은 계정 띠 옆 굵은 파랑 선.
  - 쪽 넘김: 목록 아래(위에도 작게) 이전·다음과 쪽 번호, "51–100 / 전체 N통". 쪽당 25·50·100통(기본 50, 브라우저에 기억).
    가 본 쪽은 바로 열리고, 안 가 본 먼 쪽은 사이를 100통씩 읽어 가며 갑니다(진행 표시). 새 검색은 1쪽부터, 정리한 뒤에는 지금 쪽을 다시 읽습니다(비면 앞 쪽).
  - 검색: 목록 위 보낸 사람·제목 칸과 "검색 옵션"(계정·폴더·시작일·종료일·읽음 여부). 사이드바에서 고른 계정·폴더 안에서 찾습니다. "초기화"는 전체 받은편지함으로.
  - 선택: 메일마다 체크박스(Shift+클릭은 범위), "이 쪽 모두 선택". 쪽을 넘겨도 선택은 남습니다. 고르면 일괄 동작 막대가 나타납니다:
    읽음 · 안 읽음 · 별표 · 별표 해제 · 보관 · 이동(고른 메일의 모든 계정에 있는 폴더) · 휴지통. 휴지통 메일만 고르면 "복원(받은편지함으로)".
  - 검색 결과 모두 선택: 한 쪽을 다 고르고 결과가 더 있으면 "검색 결과 N통 모두 선택"이 나옵니다. 이때는 불러온 메일이 아니라 검색 조건 전체로
    계획을 만듭니다(`/api/plan-filter`, MCP `plan_bulk_action`과 같은 규칙: 조건 없는 계획 거부, 최대 5,000통, 별표·Gmail 중요·최근 7일 메일 제외).
  - 일괄 동작은 확인 창 하나(정확한 통수, 계정별 수, 예시 메일 제목 3개, 제외된 메일과 이유, 네이버 휴지통 안내)를 거친 뒤 실행합니다.
    고른 메일은 `/api/plan-ids`(직접 고른 메일이라 보호 규칙으로 빼지 않음)로 계획 → 적용 → 기록합니다.
  - 실행하면 아래쪽 알림에 결과와 **[되돌리기]** 버튼이 12초 동안 나옵니다(마우스를 올리면 사라지지 않음). 작업 기록에서도 되돌릴 수 있습니다.
  - 메일을 누르면 오른쪽에 본문과 한 통용 버튼이 나옵니다. 왼쪽 목록과 오른쪽 메일 칸은 따로 스크롤됩니다:
    목록은 화면 전체와 함께 스크롤하고(화면 끝 = 목록 끝의 쪽 넘김·통수 선택 줄), 메일 칸은 선택 막대 아래에 붙어
    제목·보낸 사람·버튼·본문이 한 덩어리로 칸 안에서 스크롤됩니다(본문만 따로 스크롤하지 않음). 다른 메일을 열면 메일 칸은 맨 위부터.
    목록이 화면보다 짧아도 메일 칸은 화면 아래까지 쓰고, 그만큼 화면이 길어집니다. 메일 칸 위에서 휠을 돌리면 칸 안이 먼저 스크롤되고,
    칸 끝에 닿으면 화면 스크롤로 이어집니다. (`app.js`의 `DETAIL_GROWS_PAGE`를 false로 바꾸면 메일 칸이 목록 끝까지만 씀)
    좁은 화면(1100px 이하)에서는 메일이 목록 아래에 놓이고 화면 하나로 스크롤합니다.
  - 본문 보기: HTML 메일은 **원본 모양**(링크·표·이미지)으로, **글자만**으로 바꿔 볼 수도 있습니다(글자만 보기에서도 주소는 눌리는 링크).
    원본 모양은 서버가 허용 목록으로 정리한 HTML을 격리된 틀(sandbox iframe: 스크립트·양식·같은 출처 권한 없음, 별도 CSP)에 보여 줍니다.
    외부 이미지는 기본으로 막고(열어 본 사실을 보낸 쪽에 알리는 추적 방지) "이 메일의 이미지 보기"를 누르면 그 메일에서만 보입니다.
    메일에 박힌(cid) 이미지는 바로 보입니다. 링크는 새 탭으로 열리고, 보이는 주소와 실제 도메인이 다르면 "⚠ 실제 주소"를 붙입니다.
    MCP `get_message`가 Claude에게 주는 글자 본문은 그대로입니다.

- 예전 "계정·폴더", "검색", "대량 정리" 탭은 메일 화면으로 합쳤습니다. 조건으로 대량 정리하는 기능은 MCP(`plan_bulk_action`)에 그대로 있습니다.
- MCP tool과 같은 core를 쓰므로 안전 장치도 같습니다: 한 번에 최대 5,000통, 네이버는 옮길 폴더가 4,900통 이상이면 거부(IMAP 폴더당 5,000통 표시 제한), 네이버 휴지통은 개수와 상관없이 한 번에 1,000통까지(그 뒤로 약 5,000통이 더 들어오면 웹에서만 복원), 영구 삭제 없음.
- 휴지통에서 꺼낸 메일(복원, 휴지통 되돌리기)은 원래 폴더와 상관없이 항상 받은편지함으로 갑니다. 읽음·별표와 Gmail의 다른 label은 그대로입니다. 단건 처리 결과의 jobId로도 되돌릴 수 있습니다.
- 이 PC에서만 열립니다 (127.0.0.1, Host·Origin 검사). 메일을 바꾸는 요청은 같은 주소의 화면에서 보낸 것만 받습니다.
- 원격 모드(`MAILFOLD_PUBLIC_URL`)에서는 `/ui`와 `/api`가 꺼집니다 (인증 없는 화면이 인터넷에 열리지 않게).
- 작업 기록 목록은 Mailfold를 켠 뒤의 것만 보입니다(작업 번호는 "자세히" 안에). 되돌리기 근거는 `data/audit.jsonl`에 남습니다.

### 키보드 단축키

검색 칸 등에 글자를 쓰는 동안에는 꺼집니다. 화면에서 `?`를 누르면 이 목록이 나옵니다.

| 키 | 동작 |
| --- | --- |
| `↓` / `j`, `↑` / `k` | 다음·이전 메일 |
| `Shift` + `↓` / `↑` | 선택하며 이동 (범위 선택) |
| `Enter` / `o` | 메일 열기 |
| `x` / `Space` | 선택 켜기·끄기 |
| `r` | 읽음 ↔ 안 읽음 |
| `s` | 별표 켜기·끄기 |
| `e` | 보관 |
| `#` / `Delete` | 휴지통으로 (항상 확인 창) |
| `]` / `PageDown`, `[` / `PageUp` | 다음·이전 쪽 |
| `/` | 검색 칸으로 |
| `Esc` | 본문 닫기 → 선택 해제 |
| `?` | 단축키 도움말 |

`r`·`s`·`e`·`#`는 고른 메일이 있으면 고른 메일 모두(확인 창), 없으면 키보드로 가리킨 한 통에 바로 적용합니다(알림에서 되돌리기).

## 메일 계정별 유의점 (2026-12-05 정리)

실제 계정 실험으로 확인한 동작과, 그에 맞춰 정한 Mailfold 규칙입니다. 자세한 근거는 [docs/architecture.md](docs/architecture.md) §6.2, §6.3, §7.5.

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
- **공통**
  - 삭제 = 휴지통으로 MOVE. 영구 삭제(EXPUNGE)는 하지 않습니다. 휴지통은 서버가 알려 준 휴지통(또는 accounts.json의 trashFolder)으로만 옮기고, 찾지 못하면 거부합니다.
  - 휴지통에서 꺼낸 메일은 계정 종류와 상관없이 항상 받은편지함으로 갑니다.
  - 단건 처리(update_messages)와 대량 정리(apply_plan) 모두 결과의 jobId로 되돌릴 수 있습니다(undo_job). 되돌리기에 필요한 최소 정보(옮긴 뒤 새 UID, 바꾼 표시)만 data/audit.jsonl에 남깁니다.

## 0단계: 연결 점검 (probe)

```bash
npm install
cp .env.example .env    # .env에 이메일과 앱 비밀번호를 채웁니다 (git에는 올라가지 않습니다)
npm run probe           # 모든 계정 점검
npm run probe -- naver1 # 한 계정만 점검 (계정 ID나 별칭)
```

점검은 **읽기 전용**입니다. 메일을 지우거나 옮기거나 읽음 표시를 바꾸지 않고, SMTP는 로그인만 확인하고 메일을 보내지 않습니다.

확인하는 항목은 다음과 같습니다.

- IMAP/SMTP 로그인 성공 여부
- 주요 CAPABILITY (MOVE, SPECIAL-USE, X-GM-EXT-1 등)
- 폴더 목록과 special-use 폴더(휴지통, 보낸편지함 등), 그리고 그 정보를 서버가 알려 준 것인지 이름으로 추정한 것인지
- INBOX의 PERMANENTFLAGS (사용자 정의 키워드 태그 가능 여부)
- 한글 제목 검색 동작
- Gmail이면 최근 메일 1통의 label 읽기

결과는 `probe-report.json`에 저장됩니다. 비밀번호는 들어 있지 않지만 이메일 주소와 폴더 이름이 들어 있으므로 git에서는 제외됩니다.

## 1단계: 로컬 MCP server (읽기 전용)

메일을 옮기거나 지우거나 읽음 표시를 바꾸지 않습니다. tool은 5개입니다.

| tool | 하는 일 |
|---|---|
| `list_accounts` | 계정 ID, 별칭, 종류 |
| `list_folders` | 계정별 폴더, 역할, 메일 수 |
| `search_messages` | 조건으로 여러 계정 검색, header 요약(최신순), `nextCursor`로 다음 쪽 |
| `get_message` | 한 통의 본문·첨부 목록 (읽음 표시 안 바뀜) |
| `mailbox_stats` | 보낸 사람·도메인·월·폴더·계정별 메일 수와 용량 |

### Claude Code에 연결

```bash
claude mcp add mailfold -- npx tsx /Users/<you>/Documents/Dev/Mailfold/src/adapters/stdio/main.ts
```

### Claude Desktop에 연결

`~/Library/Application Support/Claude/claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "mailfold": {
      "command": "npx",
      "args": ["tsx", "/Users/<you>/Documents/Dev/Mailfold/src/adapters/stdio/main.ts"]
    }
  }
}
```

설정 파일(`.env`, `config/`)은 실행 위치와 상관없이 저장소 폴더에서 읽습니다 (`MAILFOLD_ROOT`로 바꿀 수 있음).

### 로컬 HTTP (Streamable HTTP)

```bash
npm run mcp:http        # http://127.0.0.1:8787/mcp  (이 PC에서만 접속 가능, 인증 없음)
```

모바일(claude.ai 커넥터)에서 쓰려면 [환경 2 설정 방법](#환경-2-설정-방법)처럼 OAuth 로그인과 HTTPS tunnel이 필요합니다.

### header cache

네이버는 보낸 사람·제목 같은 header를 받는 속도가 느려서(초당 약 20통), 한 번 받은 header를 `data/mailfold-cache.sqlite`에 저장합니다.
본문은 저장하지 않습니다.

- 웹 UI server(`npm run mcp:http`)는 시작할 때 background로 cache를 맞추고, 그 뒤 5분마다 다시 맞춥니다. 이때는 새 메일 header를 받고 지워진 메일을 cache에서 빼기만 합니다. Claude Desktop용 stdio server는 시작할 때 한 번만 맞춥니다.
- 맞추는 일은 조각마다 계정 연결을 놓기 때문에, 그동안에도 목록·폴더 수 요청이 끼어들어 바로 처리됩니다.
- 읽음·별표(Gmail은 label도)는 화면·검색 결과에 실제로 보이는 메일만 그때그때 서버에서 새로 받습니다.
- 폴더 UIDVALIDITY가 바뀌면 그 폴더 cache를 비우고, 서버에 없는 UID는 cache에서 지웁니다.
- 웹 UI 사이드바 아래에 상태가 한 줄 보입니다: "메일 목록 맞추는 중"(계정별 폴더 진행) 또는 "마지막 동기화 N분 전". 마우스를 올리면 계정별 상태가 나옵니다. 같은 내용을 `GET /api/cache-status`로 볼 수 있습니다.
- 상태 줄 옆 **지금 동기화** 버튼은 5분을 기다리지 않고 곧바로 모든 계정을 맞춥니다(`POST /api/cache-sync`, 로컬 모드 전용). 맞추는 동안에는 버튼이 꺼지고 계정별 진행이 보이며, 실패한 계정은 이유와 함께 빨간 줄로 나옵니다. 자동 동기화가 이미 돌고 있으면 겹쳐 시작하지 않고 그 진행을 따라갑니다. 새 메일을 받으면 목록을 다시 읽습니다.

| 실제 5계정, 서버 켠 직후 | 전 | 후 |
|---|---|---|
| 첫 화면 (전체 받은편지함 50통) | 189초 | 5.5초 (켜 둔 뒤 1.4초) |
| 사이드바 (폴더·메일 수) | 93초 | 2.7초 (켜 둔 뒤 0.4초) |
| 다음 쪽 / 검색 | 12초 / 12초 | 0.7초 / 0.4초 |
| "cache 준비됨" 로그 | 244초 | 11초 |

남은 시간은 대부분 Gmail IMAP 왕복(label 조회, 켤 때 로그인)입니다.

```bash
npm run cache:warm             # cache 채우기 + 걸린 시간 측정 (두 번째 실행은 빨라야 정상)
MAILFOLD_CACHE=off npm run mcp:stdio   # cache 끄기
```

파일을 지워도 다음 실행 때 다시 채워집니다.

### 성능 측정 (읽기 전용)

```bash
npm run bench                  # 모든 계정
npm run bench -- naver1        # 일부 계정
BENCH_SAMPLE=2000 npm run bench
```

계정별 접속 시간, 폴더별 메일 수와 검색 시간, header 처리량(배치 100/250/500), 전체 통계 1회 시간, 최대 메모리를
`bench-report.json`(git 제외)에 남깁니다. 메일 내용과 비밀번호는 들어 있지 않습니다.

## 테스트

```bash
npm test                 # 전체 (단위 + 통합)
npm run test:unit        # 단위 테스트
npm run test:integration # 프로세스 안에 띄운 가짜 IMAP/SMTP 서버로 통합 테스트 (실제 계정 사용 안 함, Docker 불필요)
npm run typecheck
```

## 폴더 구조 (현재)

```
docs/architecture.md          전체 설계
config/providers.json         메일 서버 정의 (git에 올림)
config/accounts.example.json  계정별 개인 설정 예시 (실제 accounts.json은 git 제외)
src/config/                   설정 읽기 (providers.json, .env, accounts.json → AccountConfig)
src/core/                     순수 core: imapflow·MCP SDK를 모릅니다
  types.ts, errors.ts           데이터 타입, 오류 분류
  filter.ts                     검색 조건 schema·검증
  scope.ts                      계정 종류별 "어느 폴더를 볼지"
  stats.ts                      통계 집계 (순수 함수)
  mail-service.ts               여러 계정 검색·조회·통계, 계정별 실패 격리
  ports.ts                      MailProvider interface
  message-ref.ts                계정+폴더+UIDVALIDITY+UID 메일 참조
src/providers/                IMAP 구현
  imap-provider.ts              MailProvider 구현 (읽기 전용 EXAMINE, BODY.PEEK)
  search-compiler.ts            Filter → IMAP SEARCH / X-GM-RAW
  folders.ts                    폴더 역할 분류, 휴지통 확정 규칙
  imap-client.ts, imap-errors.ts, uid-batches.ts
src/infra/connection-pool.ts  계정별 연결 1개 재사용, 순서 보장, 재접속
src/infra/sqlite-cache.ts     header cache (node:sqlite)
src/adapters/mcp/             MCP tool 정의, 결과 크기 제한
src/adapters/stdio, http/     실행 진입점
src/app.ts                    조립 (설정 → 연결 풀 → provider → MailService)
src/probe/                    0단계 연결 점검
scripts/                      probe, bench, bench-headers, cache-warm, migrate-env
test/unit, test/integration   단위 / 가짜 IMAP 서버 통합 / MCP 계약 테스트
```

## 설정

설정은 세 곳으로 나뉩니다. 4단계(원격 서버)에서는 `ConfigSource`를 암호화 DB 구현으로 바꿀 예정입니다.

| 파일 | 내용 | git |
|---|---|---|
| `config/providers.json` | 메일 서버 정의 (IMAP/SMTP 주소, 방식, 로그인 아이디 규칙) | 올림 |
| `.env` | 계정별 이메일과 앱 비밀번호 | 제외 |
| `config/accounts.json` | 계정별 별칭, 보내는 사람 이름, 휴지통 폴더 (없어도 됨) | 제외 (`accounts.example.json`만 올림) |
| `data/accounts.json` | 웹 UI에서 추가한 계정 (비밀번호는 암호화). 화면으로만 고칩니다 | 제외 |

### config/providers.json

```json
{
  "naver": {
    "label": "네이버",
    "strategy": "imap",
    "imap": { "host": "imap.naver.com", "port": 993, "secure": true },
    "smtp": { "host": "smtp.naver.com", "port": 465, "secure": true },
    "login": "localpart"
  }
}
```

- 키는 소문자 영문만 씁니다. 새 서버는 항목만 추가하면 됩니다.
- `strategy`: `gmail`(Gmail 전용 IMAP 확장 사용) 또는 `imap`(일반)
- `login`: `email`(이메일 전체로 로그인) 또는 `localpart`(@ 앞부분만)

### .env

```bash
GMAIL1_EMAIL=you@gmail.com
GMAIL1_PASSWORD=xxxx xxxx xxxx xxxx
NAVER1_EMAIL=you@naver.com
NAVER1_PASSWORD=your-app-password
# NAVER1_LOGIN=you@naver.com   # 로그인 아이디 규칙을 덮어쓸 때만
```

- 키는 `<서버><번호>_EMAIL`, `<서버><번호>_PASSWORD`, 선택 `<서버><번호>_LOGIN`입니다.
- 계정 ID는 서버와 번호를 소문자로 붙인 것입니다 (`NAVER2_EMAIL` → `naver2`).
- 같은 키가 두 번 있거나, providers.json에 없는 서버이거나, 필드 이름이 틀리면 키 이름을 담은 오류가 납니다 (값은 오류에 넣지 않습니다).

### config/accounts.json (선택)

```json
{
  "naver1": { "alias": "개인 네이버", "displayName": "홍길동", "trashFolder": null }
}
```

- `.env`에 없는 계정 ID를 적거나, 별칭이 계정끼리 겹치면 오류가 납니다.
- 계정을 가리킬 때는 계정 ID와 별칭 어느 쪽이든 쓸 수 있습니다 (`npm run probe -- "개인 네이버"`).
- `trashFolder`는 서버가 휴지통을 알려 주지 않는 계정에만 적습니다. 지정이 없고 서버도 모르면 삭제는 거부됩니다 (영구 삭제로 대신하지 않음).

### 이전 형식에서 옮기기

`.env`가 이전 형식(`MAILFOLD_ACCOUNT_<별칭>_...`)이면 실행 시 오류가 나고 아래 명령을 안내합니다.

```bash
npm run migrate-env
```

- 원본을 `.env.backup-<타임스탬프>`로 먼저 복사합니다 (git 제외).
- 번호는 서버별로 `.env`에 나온 순서대로 매기고, 옛 별칭 → 새 계정 ID 매핑만 화면에 보여 줍니다. 값은 출력하지 않습니다.
- `NAME`, `TRASH_FOLDER`는 `config/accounts.json`으로 옮깁니다. 별칭은 비워 두니 원하면 직접 채우세요.
