# Mailfold 진행 상황과 다음 할 일 (handoff)

갱신: 2026-12-05 KST (A~H 완료). 다음 세션은 이 파일부터 읽고 이어서 진행합니다.

## 현재 상태
- GitHub main = b67f444 (Mac과 같음). 테스트 179개 통과.
- 완료: 1단계 읽기 전용 MCP(tool 5개), header cache(SQLite), 원격 MCP OAuth(비밀번호+OTP), README "이용 방법".
- 사용 방식(사용자 결정): 실제 정리는 Mac 로컬 MCP. Claude Code에 `mailfold` stdio MCP가 local 범위(Mailfold 폴더)로 등록됨.
- 원격 tunnel·server는 꺼 둠. 인증 파일(data/owner-auth.json, data/mailfold-auth.sqlite)은 사용자 삭제 결정 대기.

## 사용자 지시 (2026-12-04 22:03 KST)
1. 쓰기 기능 전부: 폴더 이동, 읽음·별표 표시, 휴지통 이동, 폴더(라벨) 만들기
2. 안전 장치 전부: 대량 작업 미리 보기(plan) → 적용(apply) → 되돌리기(undo)
3. 실제 계정 테스트는 사용자가 알려 주는 "삭제해도 되는 메일"로만. 어떤 메일을 쓸지 먼저 물어볼 것.
4. 테스트가 끝나면 웹 UI.
5. 사용량 제한 때문에 작게 나눠 자주 commit하고 이 파일을 계속 갱신.

## 테스트용 메일 (사용자 지정, 2026-12-04 22:08 KST)
- naver1: aliexpress 광고 메일들
- gmail2(사용자 정정, gmail1일 수도 있음 → 테스트 전 읽기로 어느 계정인지 확인): 이창현(클래스룸) 관련 메일들
실제 계정 쓰기 테스트(G)는 이 메일로만 합니다.

## 2단계 구현 순서 (설계: docs/architecture.md §4.4 Plan, §4.5 Job/Audit, §6 Provider 전략, §7 안전 장치, §8.2 tool 목록, §10.2 테스트)
각 단계를 끝낼 때마다 commit하고 이 목록의 체크를 갱신합니다.

- [x] A. MailProvider port에 쓰기 메서드 추가 (core/ports.ts): move, setFlags(seen/flagged 추가·제거), trash, createFolder.
      규칙: 휴지통은 서버 special-use(\Trash) 또는 MAILFOLD_ACCOUNT_<ID>_TRASH_FOLDER만. 못 찾으면 거부. EXPUNGE 절대 금지(architecture.test가 검사).
      Gmail: 이동 = label 추가/제거(X-GM-LABELS) 또는 MOVE, 보관 = INBOX label 제거. 네이버 "보관" = 읽음 처리만, 폴더 이동 없음.
- [x] B. ImapProvider 구현 + fake IMAP 통합 테스트 (UIDPLUS COPYUID로 이동 후 새 UID를 기록해 undo에 사용).
      쓰기는 EXAMINE이 아닌 SELECT 잠금으로. 연결 풀은 계정당 1개 그대로.
      완료 메모: MOVE 미지원 서버는 이동 거부(원본 삭제 방식 안 씀). 이미 없는 UID는 결과에서 빠짐. move로 휴지통 지정은 거부(trash 사용).
      쓰기 후 header cache: 옮긴 행 삭제, 표시 바꾼 행 flag 갱신. 통합 테스트 test/integration/imap-write.test.ts (12개).
- [x] C. 단건 tool: update_messages (MessageRef ≤ 50개; move/mark/trash), create_folder. 네이버 휴지통은 trashCapVerified=false 동안 대량 금지(§6.3.1).
      완료 메모: MailService.updateMessages/createFolder + MCP tool 2개 (update_messages는 destructiveHint=true).
      archive: Gmail은 INBOX id만 → 전체보관함, 네이버는 읽음 처리 + notes. 네이버 휴지통 4,900통 이상이면 trash 거부.
      옮긴 메일은 moved[].newId로 바로 쓸 수 있음. 계약 테스트 test/unit/mcp-write.test.ts (7개).
- [x] D. PlanStore(메모리 + JSONL 또는 기존 SQLite) + plan_bulk_action (필터 → UID 스냅샷 + fingerprint, TTL 30분, 최대 5000, 보호 규칙: 별표, Gmail 중요, 최근 7일) + 미리 보기 요약.
- [x] E. apply_plan (500 UID 배치, 20초 넘으면 jobId 반환) + get_job + AuditLog (COPYUID 매핑 저장).
- [x] F. undo_job (audit 기록으로 원래 폴더/flag 복구).
      D~F 완료 메모 (2026-12-05): 코드는 src/core/bulk.ts 하나(BulkService). plan·job 상태는 메모리, audit은 data/audit.jsonl
      (MAILFOLD_AUDIT로 변경, 폴더·UID만 기록, 제목·본문 없음) → server 재시작 뒤에도 undo_job 가능, get_job은 불가.
      - plan: 조건 없으면 거부, 스캔 10,000통·대상 5,000통 한도, 보호(별표·Gmail \Important·최근 7일) 제외 수 보고,
        Gmail 중복(X-GM-MSGID) 제거, archive는 scope inbox로, 네이버 trash plan은 계정 설정 없이 항상 거부(trashCapVerified 설정은 아직 없음).
      - apply: fingerprint 일치, 1회만, 만료 거부, 500개 배치 + 실패 시 1회 재시도, 계정별 동시 실행 1개, 20초 넘으면 running.
        표시 변경은 바꾸기 전 상태를 읽어 실제로 바뀐 UID만 undo 대상으로 기록.
      - Gmail 전체보관함(\All)에서 move = MOVE 대신 COPY(label만 붙임). update_messages도 같음. Gmail archive undo = 전체보관함→INBOX COPY.
        → G에서 실제 Gmail로 확인할 것: (1) 전체보관함→label COPY, (2) label→전체보관함 MOVE가 label만 떼는지, (3) 휴지통→원래 폴더 MOVE.
      - 테스트: test/unit/bulk.test.ts(20), test/unit/mcp-write.test.ts(+2), test/integration/bulk-imap.test.ts(2, 처음 상태와 같음 확인).
- [x] G. 실제 계정 테스트: 사용자가 지정한 메일로만, 단건 → 소량 plan/apply/undo 순서.
      결과 (2026-12-05): 대상 naver1 프로모션 AliExpress (광고) 57통, gmail2 classroom 43통(gmail1에는 없음).
      - 단건: 읽음↔안읽음, 별표↔해제, Mailfold-테스트로 이동↔복귀 모두 성공 (두 계정).
        Gmail: 휴지통 이동↔INBOX 복귀, 보관(INBOX label 제거)↔전체보관함→INBOX(label 추가),
        전체보관함→label 폴더 = COPY(label만 추가), label 폴더→전체보관함 MOVE = label만 제거 (메일·INBOX 유지) 확인.
        네이버 휴지통 단건은 휴지통이 5,000통이라 안전 장치로 거부됨 (예상대로, 실험 안 함).
      - 대량(3통씩): naver1 move/mark_read/flag, gmail2 trash/move/mark_read 모두 plan→apply→get_job→undo 후 처음 상태와 같음.
      - 발견한 버그: Gmail은 휴지통으로 옮기면 label(\Inbox 포함)을 모두 뗌 → undo 뒤 전체보관함에만 남음(받은편지함에서 사라짐).
        고침: trash 전에 label을 audit에 기록하고 undo 때 INBOX·사용자 label 폴더로 COPY. 영향받은 3통은 INBOX label을 다시 붙여 복구.
        update_messages trash는 기록이 없어 Gmail 휴지통에서 꺼낼 때 INBOX로 직접 옮겨야 함 (전체보관함으로 옮기면 보관 상태). → I에서 해결(단건도 기록, restore).
      - 남은 것: Mailfold-테스트 폴더(naver1, gmail2)는 비어 있고 지우지 않음. 테스트 스크립트는 저장소에 넣지 않음.
- [x] H. 웹 UI (6단계 계획): 계정·폴더·검색·통계 보기, plan 미리 보기와 apply/undo 버튼.
      완료 메모 (2026-12-05): 로컬 HTTP 모드에서 /ui (src/adapters/http/ui/, 빌드 없는 HTML/CSS/JS) + /api (src/adapters/http/api.ts).
      POST는 같은 Origin + X-Mailfold: 1 header 필수, CSP default-src 'self'. 원격 모드에는 /ui·/api 없음 (테스트로 확인).
      테스트: test/integration/web-ui.test.ts (6), oauth-flow에 원격 404 테스트 1개. 데모 데이터로 화면 확인 (다크·라이트·모바일).
      실제 계정으로 UI를 눌러 본 적은 아직 없음.
- [x] J. 휴지통 복원 규칙 B "항상 받은편지함" (2026-12-04 소유자 결정, architecture §7.5).
      - 실험 (gmail2 클래스룸 5통, 9가지, 끝난 뒤 43통 모두 처음 상태로 확인. 스크립트는 저장소 밖):
        IMAP 휴지통 이동은 방법과 상관없이 \Inbox를 항상 뗌, label 폴더에서 옮기면 그 label도 뗌,
        다른 label·별표·읽음은 유지. 휴지통에서 STORE -X-GM-LABELS \Trash는 Gmail이 무시.
        보관 메일 수: gmail1 0, gmail2 3, gmail3 0 → 거의 보관을 안 씀.
      - 바꾼 것: undo_job의 휴지통 되돌리기와 restore 모두 휴지통 → INBOX MOVE (Gmail·네이버). 이전 위치·label 기록 제거
        (AuditEntry.labels, labelsToKeep, reapplyLabels, findTrashOrigin 삭제). 남긴 것: uidMap(옮긴 뒤 새 UID), flags.changed, from 폴더.
        restore를 undo하면 다시 휴지통(trash 사용). 예전 audit 줄의 labels 필드는 무시하고 읽음(테스트 있음).
      - 결과로 보관 메일·다른 폴더 메일·label 폴더에서 지운 Gmail 메일은 그 자리가 아니라 받은편지함으로 돌아옴 (문서화).
      - 실제 확인 (2026-12-04, gmail2 클래스룸 3통: 업데이트 탭만 2통, 기본+업데이트 1통): update_messages trash → restore → 받은편지함,
        카테고리(탭)·label·읽음·별표 처음과 같음. restore를 undo_job → 휴지통. 새 trash를 undo_job → 받은편지함, 처음과 같음.
        trash → restore → undo(restore) 뒤 처음 trash job을 undo하면 3통 모두 "찾지 못함"으로 건너뜀(UID가 바뀌어서, 예상대로).
        허락된 메일 중 프로모션 탭 메일은 없어 프로모션은 직접 확인 못 함(카테고리 label은 휴지통을 거쳐도 유지됨을 업데이트 탭으로 확인).
        naver1 AliExpress 2통: 휴지통 5,000통이라 trash 거부(예상대로) → 메일은 프로모션 폴더 그대로. 끝난 뒤 클래스룸 43통 처음과 같음, 휴지통 0통.
- [x] I. 휴지통 복원 원칙·네이버 표시 제한·원격 쓰기 설계 (2026-12-05, 코드·테스트·문서만, 실제 계정 변경 없음).
      - 복원 원칙: 처음엔 "휴지통 직전 위치로 + 위치 기록"으로 만들었다가 J에서 "항상 받은편지함, 기록 없음"으로 바꿈.
        update_messages도 audit에 최소 기록(uidMap·표시)을 남기고 jobId를 돌려줌 → undo_job 가능.
        새 action restore (update_messages, /api/update, 웹 UI 휴지통 메일 "복원" 버튼). restore도 기록됨(undo하면 다시 휴지통).
        app.ts에서 MailService와 BulkService가 같은 audit(data/audit.jsonl)을 씀.
      - 네이버 (architecture §6.3): 웹 약 8,000통 vs IMAP 5,000통 관찰 → IMAP 폴더당 5,000통 표시 제한으로 결론.
        공통 규칙 core/write-guards.ts: 옮길 폴더(휴지통 포함)가 4,900통 이상이거나 넣은 뒤 5,000 초과면 거부(단건·plan·apply 배치마다).
        옮긴 뒤 COPYUID 새 UID가 안 보이면 단건은 failed, 대량은 그 배치 NOT_VISIBLE 실패 + job 멈춤(남은 배치 미처리).
        trashCapVerified gate는 없앰 → 네이버 대량 trash도 위 규칙을 지키면 허용(지금 휴지통 5,000이라 사실상 거부). 권장: Mailfold-정리 폴더로 move.
      - 원격 쓰기 권한 설계만 (architecture §12.1): scope mail.read / mail.write / mail.send, 동의 화면 문구, scope별 tool 노출,
        발송 미리 보기+확인, 원격 웹 UI는 OAuth 로그인 세션 뒤에만, 원격 대량 적용은 OTP 재입력. 구현은 아직(원격은 계속 읽기 전용).
      - 테스트: bulk.test.ts(+10, 1개 수정), mcp-write.test.ts(+1, 1개 수정). 전체 242개 통과. memory provider에 visible(표시 제한 흉내) 추가.

- [x] K. 실제 확인 2 (2026-12-04, 소유자 허락 메일: gmail2 renderhub 프로모션, naver1 AliExpress·전자신문인터넷).
      - gmail2 renderhub 프로모션 탭 2통: update_messages trash → restore → 받은편지함·프로모션 탭·label·읽음 처음과 같음. 다시 trash → undo_job도 같음.
      - naver1 (안전 규칙은 일회용 스크립트로 우회, imapflow 직접): 1통, 3통 휴지통 MOVE → COPYUID 새 UID(=원래 UID 그대로)로 휴지통에서 보임,
        Message-ID 검색도 됨 → 프로모션으로 MOVE, 읽음 표시 같음. 휴지통은 최신(UID 큰) 5,000통이 보이고 오래된 것이 밀려났다가 꺼내면 돌아옴.
      - 끝 상태: 휴지통 5,000통·보이는 UID 8645~15460(처음과 같음), AliExpress 프로모션 57, 전자신문 55, renderhub INBOX 그대로, 테스트 메일 휴지통 0통.
      - 네이버 휴지통 새 안전 규칙 제안 (→ L에서 1,000통으로 반영): ① 휴지통 4,900통 사전 거부 없앰 ② 옮긴 뒤 새 UID가 휴지통에서 보이는지 확인,
        안 보이면 즉시 멈추고 목록 보고(지금 코드 그대로) ③ 네이버 휴지통 job 하나는 최대 4,500통(자기 메일이 밀려나지 않게)
        ④ 되돌리기는 그 뒤에 휴지통에 들어온 메일이 약 5,000통을 넘기 전까지만 가능하다고 안내 ⑤ 다른 폴더는 실험 전까지 4,900 규칙 유지.

- [x] L. 네이버 휴지통 새 안전 규칙 (2026-12-04 소유자 결정: 제안과 같되 한 작업 1,000통, architecture §6.3.3). 코드·테스트만, 실제 메일 이동 없음.
      - 휴지통으로의 이동만 4,900/5,000 사전 거부 없앰(checkTrashRoom). 다른 폴더는 checkFolderRoom 4,900 그대로.
      - 한 작업(update_messages 한 번, plan 하나·apply 배치) 계정당 1,000통 초과 거부. 옮긴 뒤 보이는지 확인은 유지,
        안 보이면 즉시 멈추고 unrecoverable(계정·폴더·제목·보낸이·날짜)로 돌려줌 (MCP update_messages·get_job/apply 결과에 표시).
      - 안내 문구(TRASH_RECOVERY_NOTE): plan warnings, 결과 notes, undo가 네이버 휴지통에서 메일을 못 찾았을 때.
      - memory provider: visible = 최신 N통(실측과 같게), visibleOldest = 안 보이는 경우 흉내, 안 보이는 UID는 MOVE 불가.
      - 테스트 245개 (+2, 3개 수정).

- [x] M. 계정별 유의점·정책 정리 (2026-12-05): README "메일 계정별 유의점", architecture §6.4(요약)·§6.2(Gmail 확정 사항)·Q3 확정. 소유자 요청으로 push.

- [x] N. 웹 UI 개편 (2026-12-08 소유자 요청 1~4번, 5번은 답만). 실제 메일 변경 없음(가짜 데이터로 눌러 보고, 실제 계정은 읽기만).
      - "대량 정리" 탭과 조건 기반 미리 보기 화면·/api/plan 삭제. MCP plan_bulk_action 등은 그대로.
      - 대신 선택 일괄 처리: core BulkService.planIds(메일 id 목록 → 같은 Plan, restore 포함, 보호 규칙 제외 없음)
        + /api/plan-ids → 확인 창 하나 → /api/apply → 작업 기록에서 undo. Gmail 보관(받은편지함 밖 notInInbox), 같은 메일 중복,
        이미 그 폴더, 휴지통 안 메일은 복원만, 네이버 휴지통 1,000통 제한 모두 plan과 같음.
      - 검색 filter: folders ["INBOX"]만은 여러 계정에 함께 쓸 수 있게 함(첫 화면 = 모든 계정 받은편지함 최신순).
      - 화면: 메일 | 작업 기록 | 도구▾(통계). 메일 화면 = 사이드바(전체 받은편지함·계정별, 안 읽음/전체 수, 폴더 접기·펼치기,
        네이버 휴지통·5,000통 이상 폴더 안내) + 검색 막대(보낸 사람·제목, 검색 옵션: 계정·폴더·기간·읽음) + 체크박스·전체 선택·일괄 동작 막대 + 본문.
        역할 폴더는 한국어 이름(보낸편지함·휴지통·스팸·전체보관함 등), 서버 경로는 마우스를 올리면 보임.
      - 확인: 가짜 데이터 server로 선택 → 휴지통 → 휴지통 폴더에서 전체 선택 → 복원 → 작업 기록까지 브라우저에서 눌러 봄.
        실제 계정(5개)은 첫 화면·폴더 펼치기·검색만(쓰기 없음, data/audit.jsonl 그대로).
      - 테스트 256개 (planIds 8, web-ui 3 추가·2 수정, mail-service 1 수정).
      - 소유자 질문 5번 답: 지금은 발송 기능이 없어 작업 기록에 발송이 없음. 발송을 만들면 기록에 남김.
        보낸 메일은 SMTP로 회수할 수 없어, 되돌리기는 "보내기 취소"(N초 기다렸다 실제로 보내기) 방식만 가능.

- [x] O. 웹 UI 사용성 A + 쪽 넘김 (2026-12-08). 외형 개편 B(계정 색·글꼴·색 체계)는 시안 확인 전이라 안 함.
      - 키보드: 목록 줄 roving tabindex, j/k·↑↓, Shift 범위, Enter/o, x/Space, r·s·e·#/Delete, [ ] PageUp/Down, /, Esc, ? 도움말. 입력 중에는 꺼짐.
      - 두 줄 목록(52px), 날짜 짧게, 주소·크기·폴더는 title로. 선택(배경) / 연 메일(테두리) / 안 읽음(굵게+띠) 구분. 체크 칸 36×40.
      - 대비 토큰: --field-line(입력·보조 버튼 테두리 ≥3), --danger-bg(다크 #d13a3a, 흰 글자 4.80), --star(밝음 #9a6700 4.87), --picked-bg.
      - 쪽 넘김: offset별 cursor 저장, 먼 쪽은 100통씩 걸음(서버 limit 최대 100). 정리 뒤에는 cursor 버리고 지금 쪽까지 다시 읽음.
      - 검색 결과 모두 선택 → /api/plan-filter (5b3c152). 실행 결과는 토스트 하나 + [되돌리기](12초, hover 시 유지). #job-status·"더 보기" 삭제.
      - 확인: 가짜 데이터 server(스크래치 fake-server.mts)에서 키보드 이동·선택·휴지통 확인·되돌리기·쪽 넘김·전체 선택. 스크린샷 docs/ui-review/after-a (commit 안 함).
      - 남은 점: 되돌리기로 돌아온 메일은 UID가 새로 생겨 목록 맨 앞에 나옴(검색 paging이 UID 순서 기준, §8.3).

- [x] P. 웹 UI 외형 개편 B (2026-12-08, 소유자가 시안 "전체 적용" 선택). 시안: Claude artifact(디자인 캔버스) Main·Dark·Spec.
      - 글꼴 IBM Plex Sans KR 400/500/600: @fontsource/ibm-plex-sans-kr 의존성, server가 /ui/fonts.css(woff2만, 경로 바꿈)와 /ui/fonts/<파일>(이름 정규식으로만)을 줌.
      - 색 토큰 시안대로(라이트·다크), <html data-theme> + theme.js(그리기 전 적용), 도구 메뉴에 자동·라이트·다크.
      - 계정 닉네임·색: src/adapters/http/ui-settings.ts (팔레트 10색, 기본 닉네임 별칭→NAME→ID, data/ui-settings.json, GET/POST /api/ui-settings).
        AccountInfo에 name(설정 표시 이름) 추가 → MCP list_accounts에도 보임(비밀 아님).
      - 시안과 다른 점: 계정 색 라이트 일부를 어둡게(청록 #0E7272, 황토 #9A5C00, 자홍 #B3355F, 초록 #2B742E; 선택 배경 위 대비 4.5 맞춤),
        검색은 보낸 사람·제목 두 칸 + 검색·초기화 버튼 유지, 접힌 사이드바 수는 전체 메일 수.
      - 테스트 270개 (ui-settings 5, web-ui 2 추가). 스크린샷 docs/ui-review/after-b (commit 안 함).

- [x] Q. 웹 UI 본문 원본 모양 보기 (2026-12-08, 소유자 질문 "본문이 깨지는 건 어쩔 수 없나" → A안).
      - 원인: 웹 UI가 글자 본문(text/plain, 없으면 HTML 태그 제거)만 보여 줌. 실제 메일 59통(5계정, 읽기만) 모두 HTML, 문자 집합 깨짐 0, 원격 이미지 대부분, cid 0.
      - provider: parseMessageSource(원문 → 본문, imap-provider) + DetailOptions.withHtml(웹 UI만: 원래 HTML·cid 이미지). MCP 결과 모양은 그대로.
      - src/adapters/http/mail-html.ts: htmlparser2 허용 목록 정리, 원격 이미지 차단/허용, cid → data:, CSS url 규칙, 링크 속성·도메인 불일치 경고.
      - /api/message에 htmlInfo(수만), /api/message-frame?id&images=1 (정리된 문서 + CSP default-src 'none', sandbox). 원문은 최근 20통 10분 캐시.
      - 남은 위험: 메일 CSS로 경고 표시를 가릴 수는 있음(무작위 class·!important로 어렵게만), 링크 추적 주소(googleapis 등)도 경고로 보임.

- [x] R. 웹 UI 메일 로딩 속도 (2026-12-08, 소유자 "메일 로딩이 빠르게 안되네. 캐시 준비됨이 없어져서 그런가?").
      - 원인: "cache 준비됨"은 그대로. 시작 때 warm이 cache 약 1만 통의 flag(Gmail label 포함)를 계정 queue를 잡은 채 다시 받아 첫 목록 189초·사이드바 93초 대기, 준비 로그 244초.
      - provider.warm(folder): 새 header·삭제 정리만, 배치마다 withFolder 따로(화면 요청 끼어듦), UIDVALIDITY 배치마다 확인. fetchSummaries(≤200 UID)는 보이는 메일 flag만 갱신·사라진 UID 삭제.
      - MailService.cacheStatus + GET /api/cache-status, 사이드바 아래 #cache-status (맞추는 중 계정별 폴더 진행, 실패 이유, "마지막 동기화 N분 전"), main.ts 5분마다 재맞추기.
      - 전/후(켠 직후): 첫 화면 189→5.5초(켜 둔 뒤 1.4초), 사이드바 93→2.7초(0.4초), 2쪽 11.7→0.7초, 검색 12.4→0.4초. 남은 시간은 Gmail IMAP 왕복.
      - 스크린샷 docs/ui-review/cache-status (commit 안 함). 가짜 서버 warm은 scratchpad fake-server의 WARM_MS·WARM_FAIL·AGO_MIN으로 흉내.

- [x] S. 메일 보기 좌우 따로 스크롤 + 선택 막대 둘레 채우기 (2026-12-08, 소유자 요청 두 번: 첫 구현 "본문 창이 페이지와 함께 흐름"은 뜻과 달라 되돌림).
      - 소유자 뜻: 왼쪽 목록은 왼쪽대로(=화면 전체 스크롤, 끝은 쪽 넘김·통수 선택 줄), 오른쪽 메일 칸(제목·버튼·본문)은 오른쪽대로 스크롤. 본문만 따로 스크롤하는 이중 스크롤은 없게.
      - 구현: .detail sticky(top --stick-top) + overflow:auto, 높이는 fitDetail(창 맨 위 또는 지금 위치 ~ 화면 아래, 그리고 목록 칸 끝을 넘지 않음).
        원본 모양 iframe은 fitFrame이 내용 높이로 늘림(칸 안 스크롤 하나). 30,000px 넘으면 거기서 멈추고 안내 문구(그때만 iframe 안 스크롤).
        iframe 높이를 읽으려고 sandbox·CSP sandbox에 allow-same-origin 추가 (allow-scripts 없음 + default-src 'none' → 메일 스크립트는 못 돎, 테스트로 고정).
      - 목록이 화면보다 짧을 때: 소유자 선택 B → DETAIL_GROWS_PAGE=true, 메일 칸은 선택 막대 아래~화면 아래, 목록보다 길면 화면이 그만큼 늘어남.
        휠은 메일 칸 안 먼저, 끝에 닿으면 화면으로 이어짐(브라우저 기본 scroll chaining). false면 메일 칸은 목록 칸 끝까지만.
      - 선택 막대: 배경은 원래 불투명. 둘레 틈(상단 메뉴와 8px, 옆·아래, 둥근 모서리)을 box-shadow 페이지 배경색으로 덮음.
      - 스크린샷 docs/ui-review/fix-d(한 덩어리 시도), fix-e(목록 끝까지), fix-e2(최종, 화면 아래까지) (commit 안 함).

## 계정 관리 (2026-12-08, 소유자 "추천안대로 전부 진행")
- 설계·결과: docs/design-accounts.md §9 (설계와 달라진 점과 이유 포함).
- 단계별 commit: 규칙 분리 → 암호화 저장소 → 연결 테스트 API → 관리 API·재시작 없는 반영 → 화면 → stdio 반영·문서 → .env 계정 옮기기.
- 시험은 가짜 IMAP/SMTP(test/support/fake-servers.ts)와 임시 폴더 저장소·키 파일로만. 실제 키체인 항목·data/accounts.json은 만들지 않음.
  키체인 코드는 가짜 SecurityRunner로 시험(키가 명령줄 인자가 아니라 stdin으로 가는지 확인).
- 스크린샷: docs/ui-review/accounts/ (commit 안 함). 가짜 서버 스크립트는 scratchpad에만 두었음.
- 실제 계정으로 확인할 것(소유자가 직접): 도구 > 계정 관리에서 계정 하나 추가 → 키체인 "Mailfold" 항목이 생기는지, 허용 창이 뜨는지.

## 소유자 요청 처리 (2026-12-08~09)
- "저장소로 옮기기" 뒤 "끄기" 오류: `config/accounts.json 오류: "naver2": .env에 없는 계정 ID입니다 (있는 계정: …)`.
  원인: 끈 저장소 계정은 실행 목록에서 빠지는데 accounts.json의 그 ID 설정이 "없는 ID" 검증에 걸림 + 저장소엔 이미 disabled가 적혀 다음 시작도 막힘.
  고침(f82a7af): 저장소가 아는 ID(꺼짐·지움·옮김)의 설정 줄은 건너뜀, 반영 실패 시 저장소 되돌림. 다른 프로세스의 같은 오류 로그는 한 번만.
  소유자 PC: accounts.json의 naver2 줄은 소유자가 쓴 것(Mailfold는 이 파일을 쓰지 않음)이라 그대로 둠. 새 코드로 다시 시작하면 꺼진 상태로 뜨고 화면에서 켜면 됨.
- 지운 ID 다시 쓰기: 같은 이메일로 다시 추가할 때만 허용(design-accounts §9.5). 다른 이메일은 계속 거부.
- 계정 추가·켜기 때 미리 채우기는 바꾼 프로세스(웹 UI)만 함. 다른 프로세스(Desktop stdio)는 3초 감시로 계정만 따라 읽고 채우지 않음
  (header cache 파일 data/mailfold-cache.sqlite를 두 프로세스가 함께 쓰므로; 둘 다 채우면 같은 계정 연결 2개·같은 header 두 번). 검색·통계 때 필요한 만큼은 그대로 받음.
- 동기화: 자동은 HTTP server 5분마다(stdio는 시작 때만). 사이드바 "지금 동기화" 버튼 + `POST /api/cache-sync` 추가. `MailService.syncAll()`이 자동·수동 모두의 중복을 막음.

## 다음에 할 일 후보
- 원격 쓰기 구현 (architecture §12.1 순서): scope별 tool 등록 → consent scope 선택 → apply_plan OTP → 원격 웹 UI 세션 → 5단계 발송.
- 네이버 실제 정리: Mailfold-정리 폴더로 move하는 흐름을 지정 테스트 메일로 확인 (표시 제한 확인 포함).
- 웹 UI 실제 계정 쓰기 확인 (지정 테스트 메일로: 선택 → 휴지통 → 복원, 이동 → 되돌리기).
- 발송(5단계) 때: 보내기 취소(지연 발송) + 작업 기록에 발송 기록.

## 작업 방식 메모
- 코드 원본은 Mac /Users/jinhyuk/Documents/Dev/Mailfold (Remote Control로 작업). cloud 사본은 b67f444와 조금 다름(Origin 처리) — 다음 작업 전 Mac 기준으로 다시 맞출 것.
- .env는 절대 읽거나 출력하지 않음. 메일 변경 명령은 사용자가 지정한 테스트 메일에만.
- Mac의 자동 권한 검사가 main push와 프로그램 설치를 막을 수 있음 → 사용자 확인("푸시해") 받아 진행.
