/** 원격 MCP 연결 승인 화면 (휴대폰에서도 쓰기 쉽게). script 없이 form만 씁니다. */

export type LoginPageInput =
  | { expired: true }
  | {
      expired?: false;
      action: string;
      requestId: string;
      clientName: string;
      redirectHost: string;
      scopes: string[];
      needOtp: boolean;
      error?: string;
    };

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const SCOPE_TEXT: Record<string, string> = { "mail.read": "메일 목록·내용 읽기 (변경 없음)" };

export function loginPage(p: LoginPageInput): string {
  const body = p.expired
    ? `<h1>요청이 만료되었습니다</h1><p>연결하려던 앱(claude.ai 등)에서 다시 연결을 시작해 주세요.</p>`
    : `<h1>Mailfold 연결 승인</h1>
<p class="who"><b>${esc(p.clientName)}</b> 이(가) 내 메일에 연결하려고 합니다.</p>
<p class="meta">돌아갈 주소: ${esc(p.redirectHost)}</p>
<ul>${p.scopes.map((s) => `<li>${esc(SCOPE_TEXT[s] ?? s)}</li>`).join("")}</ul>
${p.error ? `<p class="err" role="alert">${esc(p.error)}</p>` : ""}
<form method="post" action="${esc(p.action)}">
  <input type="hidden" name="request_id" value="${esc(p.requestId)}">
  <label>소유자 비밀번호<input type="password" name="password" autocomplete="current-password" required autofocus></label>
  ${p.needOtp ? `<label>인증 앱 6자리 코드<input type="text" name="otp" inputmode="numeric" pattern="[0-9 ]{6,7}" autocomplete="one-time-code" required></label>` : ""}
  <button type="submit" name="action" value="approve">승인</button>
  <button type="submit" name="action" value="deny" class="secondary" formnovalidate>거부</button>
</form>`;
  return `<!doctype html>
<html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Mailfold 연결 승인</title>
<style>
:root{color-scheme:light dark;--bg:#f6f6f4;--card:#fff;--fg:#1d1d1b;--muted:#6b6b66;--accent:#2f5d50;--err:#b3261e;--line:#d9d9d4}
@media (prefers-color-scheme:dark){:root{--bg:#161615;--card:#1f1f1d;--fg:#ececea;--muted:#a3a39d;--accent:#7fb8a6;--err:#f2b8b5;--line:#3a3a37}}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 -apple-system,BlinkMacSystemFont,"Apple SD Gothic Neo","Noto Sans KR",sans-serif}
main{max-width:420px;margin:0 auto;padding:32px 16px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:24px}
h1{font-size:20px;margin:0 0 12px}.meta{color:var(--muted);font-size:14px}.err{color:var(--err)}
label{display:block;margin:16px 0 0;font-size:14px}
input{display:block;width:100%;box-sizing:border-box;margin-top:6px;padding:12px;font-size:16px;border:1px solid var(--line);border-radius:8px;background:transparent;color:inherit}
button{width:100%;margin-top:16px;padding:12px;font-size:16px;border-radius:8px;border:0;background:var(--accent);color:var(--card)}
button.secondary{background:transparent;color:var(--muted);border:1px solid var(--line)}
</style></head>
<body><main><div class="card">${body}</div></main></body></html>`;
}
