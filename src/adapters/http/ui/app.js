// Mailfold 웹 UI. 빌드 없이 쓰는 순수 JS입니다. 모든 화면 글자는 textContent로 넣어 메일 내용이 HTML로 해석되지 않게 합니다.
import { moveIndex } from "/ui/listnav.js";

const ACTIONS = {
  mark_read: "읽음 처리",
  mark_unread: "안 읽음 처리",
  flag: "별표",
  unflag: "별표 해제",
  archive: "보관",
  move: "폴더로 이동",
  trash: "휴지통으로 이동",
  restore: "휴지통에서 복원",
};
const REASONS = {
  flagged: "별표 메일",
  important: "Gmail 중요 메일",
  recent: "최근 7일 메일",
  duplicate: "Gmail 같은 메일(다른 label 사본)",
  notInInbox: "받은편지함 밖 메일 (Gmail 보관 대상 아님)",
  alreadyThere: "이미 그 폴더에 있는 메일",
  missing: "그 사이 없어진 메일",
};
const STATUS = { running: "실행 중", done: "완료", partial: "일부 실패", failed: "실패" };
const ROLE_LABELS = { inbox: "받은편지함", sent: "보낸편지함", drafts: "임시보관함", trash: "휴지통", junk: "스팸", archive: "보관함", all: "전체보관함", flagged: "별표", important: "중요" };
/** 네이버는 IMAP에 폴더마다 최신 5,000통만 보입니다 (docs/architecture.md §6.3). */
const IMAP_VISIBLE_LIMIT = 5000;
const PAGE_SIZES = [25, 50, 100];
const PAGE_KEY = "mailfold.pageSize";
const SIDE_KEY = "mailfold.sidebarCollapsed";
/** 먼 쪽으로 건너뛸 때 한 번에 읽는 수 (서버 최대 100) */
const WALK_STEP = 100;

const KEYS = [
  ["↓ / j", "다음 메일"],
  ["↑ / k", "이전 메일"],
  ["Shift + ↓ / ↑", "선택하며 이동 (범위 선택)"],
  ["Enter / o", "메일 열기"],
  ["x / Space", "선택 켜기·끄기"],
  ["r", "읽음 ↔ 안 읽음"],
  ["s", "별표 켜기·끄기"],
  ["e", "보관"],
  ["# / Delete", "휴지통으로 (확인 창)"],
  ["] / PageDown", "다음 쪽"],
  ["[ / PageUp", "이전 쪽"],
  ["/", "검색 칸으로"],
  ["Esc", "본문 닫기 → 선택 해제"],
  ["?", "이 도움말"],
];

const THEME_KEY = "mailfold.theme";
const state = { accounts: [], display: {}, palette: [], folders: {}, open: new Set(), partial: [], foldersLoaded: false, stale: false, sideCollapsed: false };

// ───────────── 도우미 ─────────────

function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === false || v === null) continue;
    if (k === "class") e.className = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (k === "text") e.textContent = v;
    else e.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) if (c !== undefined && c !== null && c !== false) e.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return e;
}

/** replaceChildren과 같지만 null·undefined·false는 건너뜁니다 (그대로 넘기면 "null" 글자가 보임). */
function put(node, ...kids) {
  node.replaceChildren(...kids.flat().filter((k) => k !== null && k !== undefined && k !== false));
}

async function api(path, body) {
  const init = body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json", "x-mailfold": "1" }, body: JSON.stringify(body) };
  let r;
  try {
    r = await fetch(path, init);
  } catch {
    throw new Error("Mailfold에 연결하지 못했습니다. 터미널에서 npm run mcp:http 가 켜져 있는지 확인한 뒤 다시 시도해 주세요.");
  }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = data.error ?? {};
    throw new Error(`${e.message ?? `요청이 실패했습니다 (${r.status}).`}${e.hint ? ` ${e.hint}` : ""}`);
  }
  return data;
}

// 알림(토스트): 버튼을 붙일 수 있고, 마우스를 올리면 사라지지 않습니다.
const toastState = { timer: undefined, ms: 0 };
function toast(msg, { actions = [], ms = 6000, sticky = false } = {}) {
  const t = document.getElementById("toast");
  document.getElementById("toast-text").textContent = msg;
  put(document.getElementById("toast-actions"), actions.map((a) => el("button", { class: "toast-btn", onclick: () => (hideToast(), a.run()) }, a.label)));
  t.classList.add("show");
  clearTimeout(toastState.timer);
  toastState.ms = sticky ? 0 : ms;
  if (toastState.ms) toastState.timer = setTimeout(hideToast, toastState.ms);
}
function hideToast() {
  clearTimeout(toastState.timer);
  document.getElementById("toast").classList.remove("show");
}

/**
 * 대화 상자를 열고, 열려 있는 동안 뒤 화면(html)의 스크롤을 잠급니다 (modal-open).
 * 창 안의 스크롤이 끝에 닿아도 뒤 화면으로 이어지지 않게 CSS의 overscroll-behavior도 함께 씁니다.
 */
function openModal(d) {
  document.documentElement.classList.add("modal-open");
  d.addEventListener("close", unlockScroll, { once: true });
  d.showModal();
}
function unlockScroll() {
  if (!document.querySelector("dialog[open]")) document.documentElement.classList.remove("modal-open");
}

/**
 * 좌우 분할(넓은 화면): 왼쪽 목록은 페이지와 함께 스크롤하고(페이지 끝 = 목록 끝의 쪽 넘김·통수 선택),
 * 오른쪽 본문 창은 선택 막대 아래에 붙어(sticky) 화면 아래까지 차지하며 제 안에서 따로 스크롤합니다.
 * 본문 창 안에서는 제목·보낸 사람·버튼·본문이 한 덩어리로 같이 스크롤되고, 본문(iframe)만 따로 스크롤하지 않습니다.
 * 붙는 위치(--stick-top)는 선택 막대의 실제 높이, 높이는 "창 맨 위(붙기 전이면 지금 위치)부터 화면 아래까지".
 * 좁은 화면에서는 목록 아래에 놓이고 높이 제한 없이 페이지와 함께 스크롤합니다.
 */
const TOP_BAR = 48;
const narrowView = () => matchMedia("(max-width: 1100px)").matches;
function stickTop() {
  return TOP_BAR + 8 + document.getElementById("bulkbar").offsetHeight + 8;
}
/**
 * 목록이 화면보다 짧을 때(예: 쪽당 25통) 본문 창이 목록 칸보다 길어지면 어떻게 할지:
 * true(소유자 선택, 2026-12-08) = 본문 창은 선택 막대 아래부터 화면 아래까지 쓰고, 목록보다 길면 그만큼 화면 전체가 길어져 스크롤.
 * false = 본문 창을 목록 칸 끝까지만 쓰고 그 안에서 스크롤 → 화면 전체 길이는 언제나 목록 끝(쪽 넘김 줄)까지.
 * 어느 쪽이든 휠은 본문 창 안을 먼저 스크롤하고, 창 끝에 닿으면 화면 스크롤로 이어집니다 (브라우저 기본 동작).
 */
const DETAIL_GROWS_PAGE = true;
function fitDetail() {
  const box = document.getElementById("detail");
  if (box.hidden || narrowView()) return void (box.style.maxHeight = "");
  const top = Math.max(box.getBoundingClientRect().top, stickTop());
  let bottom = innerHeight - 12;
  if (!DETAIL_GROWS_PAGE) bottom = Math.min(bottom, box.previousElementSibling.getBoundingClientRect().bottom);
  box.style.maxHeight = `${Math.max(240, Math.floor(bottom - top))}px`;
}

/**
 * 원본 모양 iframe 높이를 내용 높이에 맞춥니다 (iframe 안 스크롤 없음).
 * sandbox에 allow-same-origin이 있어 이 화면이 iframe 문서의 높이를 읽을 수 있습니다. allow-scripts는 없고
 * CSP도 default-src 'none'이라 메일 쪽에서는 어떤 스크립트도 돌 수 없습니다.
 * 아주 긴 메일은 FRAME_MAX에서 멈추고 그 안에서만 스크롤합니다 (안내 문구 표시).
 */
const FRAME_MAX = 30000;
function fitFrame(frame) {
  let doc;
  try {
    doc = frame.contentDocument;
  } catch {
    return;
  }
  if (!doc?.documentElement || !frame.isConnected) return;
  const wrap = frame.parentElement;
  wrap.style.minHeight = `${wrap.offsetHeight}px`; // 잠깐 높이 0으로 잴 때 페이지 길이·스크롤 위치가 튀지 않게
  frame.style.height = "0px";
  const h = Math.ceil(doc.documentElement.scrollHeight);
  const edge = frame.offsetHeight - frame.clientHeight; // 테두리 (border-box)
  frame.style.height = `${Math.min(Math.max(h, 40), FRAME_MAX) + edge}px`;
  wrap.style.minHeight = "";
  const note = wrap.querySelector(".frame-capped");
  if (note) note.hidden = h <= FRAME_MAX;
}
function fitFrames() {
  for (const f of document.querySelectorAll("#detail iframe.mail-frame")) fitFrame(f);
}

// ───────────── 본문: 원본 모양(격리된 iframe) | 글자만 ─────────────

/**
 * HTML 메일은 서버가 정리한 문서(/api/message-frame)를 sandbox iframe으로 보여 줍니다.
 * sandbox에 allow-scripts가 없고 문서 CSP도 default-src 'none'이라 메일 안의 무엇도 스크립트를 돌리거나 이 화면에 손댈 수 없고,
 * (allow-same-origin은 이 화면이 iframe 문서의 높이를 읽기 위한 것: 스크립트가 없으니 메일 쪽에서는 쓸 수 없음)
 * 링크는 새 탭으로만 열립니다. 원격 이미지는 기본으로 막고, 누르면 이 메일에서만 보여 줍니다.
 */
function bodyView(m, box) {
  const wrap = el("div", { class: "mail-body" });
  let mode = m.htmlInfo ? "html" : "text";
  let images = false;
  const render = () => {
    const info = m.htmlInfo;
    const tools = info
      ? el(
          "div",
          { class: "body-tools" },
          el(
            "div",
            { class: "seg", role: "group", "aria-label": "본문 보기 방식" },
            el("button", { type: "button", class: "secondary", "aria-pressed": String(mode === "html"), onclick: () => ((mode = "html"), render()) }, "원본 모양"),
            el("button", { type: "button", class: "secondary", "aria-pressed": String(mode === "text"), onclick: () => ((mode = "text"), render()) }, "글자만"),
          ),
          mode === "html" && info.remoteImages > 0 && !images
            ? el(
                "div",
                { class: "img-bar", role: "status" },
                el("span", {}, `외부 이미지 ${fmtNum(info.remoteImages)}개를 막았습니다. 열면 보낸 쪽이 읽은 사실을 알 수 있습니다.`),
                el("button", { type: "button", class: "secondary", onclick: () => ((images = true), render()) }, "이 메일의 이미지 보기"),
              )
            : null,
          mode === "html" && info.warnedLinks > 0 ? el("div", { class: "link-warn" }, `⚠ 보이는 주소와 실제 주소가 다른 링크 ${fmtNum(info.warnedLinks)}개에 표시를 했습니다. 누르기 전에 확인하세요.`) : null,
          mode === "html" && info.truncated ? el("div", { class: "muted" }, "본문이 너무 커서 앞부분만 보여 줍니다.") : null,
        )
      : null;
    const content =
      mode === "html"
        ? el("iframe", {
            class: "mail-frame",
            title: `메일 본문: ${m.subject || "(제목 없음)"}`,
            sandbox: "allow-same-origin allow-popups allow-popups-to-escape-sandbox",
            referrerpolicy: "no-referrer",
            src: `/api/message-frame?id=${encodeURIComponent(m.id)}&images=${images ? 1 : 0}`,
            onload: (e) => {
              fitFrame(e.currentTarget);
              // 좁은 화면: 열 때는 본문이 짧아 끝까지 못 내려갔을 수 있으니, 방금 연 메일이면 한 번 더 제목 위치로
              if (narrowView() && list.openId === m.id && Date.now() - (list.openedAt ?? 0) < 3000) box.scrollIntoView({ block: "start" });
            },
          })
        : el("pre", { class: "mail-text" }, m.text ? linkify(m.text) : "(본문 없음)");
    const capped =
      mode === "html"
        ? el("div", { class: "muted frame-capped", hidden: true }, "본문이 아주 길어 일부 높이까지만 펼쳤습니다. 나머지는 본문 안에서 스크롤하거나 '글자만'으로 보세요.")
        : null;
    put(wrap, tools, capped, content, mode === "text" && m.truncated ? el("div", { class: "muted" }, "본문이 길어 앞부분만 보여 줍니다.") : null);
  };
  render();
  return wrap;
}

/** 글자 본문의 http(s)·mailto 주소를 눌리는 링크로 (새 탭, 주소는 마우스를 올리면 보임). 그 밖의 글자는 그대로 글자. */
const URL_IN_TEXT = /(?:https?:\/\/|mailto:)[^\s<>"'\u3000]+/gi;
function linkify(text) {
  const out = [];
  let last = 0;
  for (const match of text.matchAll(URL_IN_TEXT)) {
    let url = match[0];
    const trail = /[.,;:!?)\]}>'"」』]+$/.exec(url);
    if (trail) url = url.slice(0, -trail[0].length);
    // 주소 안에서 연 괄호는 닫는 괄호까지 주소로 (예: .../a_(b))
    while (url.length < match[0].length && match[0][url.length] === ")" && (url.match(/\(/g)?.length ?? 0) > (url.match(/\)/g)?.length ?? 0)) url += ")";
    if (!url.includes(":") || /^[a-z]+:\/*$/i.test(url)) continue;
    out.push(text.slice(last, match.index), el("a", { href: url, target: "_blank", rel: "noopener noreferrer nofollow", title: url }, url));
    last = match.index + url.length;
  }
  out.push(text.slice(last));
  return out.filter((x) => x !== "");
}
function watchLayout() {
  const root = document.documentElement;
  const bar = document.getElementById("bulkbar");
  const sync = () => {
    root.style.setProperty("--stick-top", `${stickTop()}px`);
    fitDetail();
  };
  new ResizeObserver(sync).observe(bar);
  new ResizeObserver(() => fitDetail()).observe(document.querySelector(".list-col")); // 쪽 바뀜·통수 바뀜 → 목록 길이
  let frame = 0;
  addEventListener("scroll", () => (frame ||= requestAnimationFrame(() => ((frame = 0), fitDetail()))), { passive: true });
  // 창 너비가 바뀌면 본문 줄바꿈이 달라지므로 iframe 높이를 다시 잼
  let width = innerWidth;
  addEventListener("resize", () => {
    sync();
    if (innerWidth === width) return;
    width = innerWidth;
    requestAnimationFrame(fitFrames);
  });
  sync();
}

/** 확인 창. lines는 문자열(문단) 또는 노드 배열 (첫 줄은 굵게). */
function confirmDialog(lines, okLabel = "실행", danger = true) {
  const d = document.getElementById("confirm");
  put(document.getElementById("confirm-text"), [lines].flat().filter(Boolean).map((l, i) => (l instanceof Node ? l : el(i === 0 ? "strong" : "p", {}, l))));
  const ok = document.getElementById("confirm-ok");
  ok.textContent = okLabel;
  ok.className = danger ? "danger" : "";
  openModal(d);
  ok.focus();
  return new Promise((resolve) => d.addEventListener("close", () => resolve(d.returnValue === "ok"), { once: true }));
}

/** 날짜: 오늘은 시각만, 올해는 월·일, 그 전은 연·월·일. 전체 날짜는 title로. */
function fmtShortDate(iso) {
  const d = new Date(iso);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString("ko-KR", { hour: "numeric", minute: "2-digit" });
  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}월 ${d.getDate()}일`;
  return `${d.getFullYear()}. ${d.getMonth() + 1}. ${d.getDate()}.`;
}
const fmtDate = (iso) => new Date(iso).toLocaleString("ko-KR", { year: "numeric", month: "long", day: "numeric", weekday: "short", hour: "numeric", minute: "2-digit" });
const fmtBytes = (n) => (n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(1)}MB` : `${Math.max(1, Math.round(n / 1024))}KB`);
const fmtNum = (n) => (n ?? 0).toLocaleString("ko-KR");
const fromText = (f) => (f.name ? `${f.name} <${f.address}>` : f.address);
const fromName = (f) => f.name || f.address;
const accountInfo = (id) => state.accounts.find((a) => a.id === id) ?? { id };
/** 계정 닉네임 (도구 > 계정 표시 설정, 기본값은 별칭 → 표시 이름 → ID) */
const accountName = (id) => state.display[id]?.nickname || accountInfo(id).alias || id;
/** 계정 색 class: --acct 변수를 정합니다 (app.css의 .acct-<팔레트 id>). */
const accountColor = (id) => `acct-${state.display[id]?.color ?? "none"}`;
const isNaver = (id) => accountInfo(id).provider === "naver";
const isTyping = (t) => t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));

async function guard(btn, fn) {
  if (btn) btn.disabled = true;
  try {
    return await fn();
  } catch (e) {
    toast(e.message, { ms: 10000 });
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function foldersOf(accountId) {
  if (!state.folders[accountId]) {
    const r = await api(`/api/folders?account=${encodeURIComponent(accountId)}`);
    state.folders[accountId] = r.accounts[0]?.folders ?? [];
  }
  return state.folders[accountId];
}
const folderOf = (accountId, path) => state.folders[accountId]?.find((f) => f.path === path);
const isInbox = (accountId, path) => path === "INBOX" || folderOf(accountId, path)?.role === "inbox";
/** 폴더 이름: 역할이 있으면 한국어 이름(서버 경로는 title로), 없으면 경로 그대로. */
const folderLabel = (accountId, path) => (path === "INBOX" ? "받은편지함" : ROLE_LABELS[folderOf(accountId, path)?.role] ?? path);

// ───────────── 탭 ─────────────

function showTab(name) {
  if (!document.getElementById(`tab-${name}`)) name = "mail";
  for (const b of document.querySelectorAll("#tabs button[data-tab]")) {
    if (b.dataset.tab === name) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  }
  document.getElementById("tools").open = false;
  for (const s of document.querySelectorAll(".tab")) s.hidden = s.id !== `tab-${name}`;
  if (name === "jobs") loadJobs();
  if (name === "accounts") loadAccountsAdmin();
  if (name === "mail" && state.stale) {
    state.stale = false;
    refresh().catch((e) => toast(e.message));
  }
  history.replaceState(null, "", name === "mail" ? location.pathname : `#${name}`);
}
const currentTab = () => document.querySelector(".tab:not([hidden])")?.id.replace("tab-", "");

// ───────────── 사이드바: 계정과 폴더 ─────────────

/** 지금 보고 있는 곳. account ""는 모든 계정, folder ""는 기본 범위(휴지통·스팸 제외). */
const view = { account: "", folder: "INBOX" };

function counts(f) {
  if (!f || f.messages === undefined) return el("span", { class: "counts" });
  return el(
    "span",
    { class: "counts", title: `안 읽음 ${fmtNum(f.unseen)}통 / 전체 ${fmtNum(f.messages)}통` },
    f.unseen ? el("span", { class: "unseen" }, fmtNum(f.unseen)) : null,
    el("span", { class: "total" }, fmtNum(f.messages)),
  );
}

/** 네이버 폴더 옆 안내: IMAP은 폴더마다 최신 5,000통만 보입니다. */
function naverNote(accountId, f) {
  if (!isNaver(accountId)) return null;
  if (f.role === "trash") return el("div", { class: "side-note" }, "IMAP은 최신 5,000통만 보입니다 · 웹에는 더 있을 수 있음");
  if ((f.messages ?? 0) >= IMAP_VISIBLE_LIMIT) return el("div", { class: "side-note" }, "최신 5,000통만 보입니다");
  return null;
}

function sideItem({ account, folder, label, sub, tip, f, extraClass = "", dot }) {
  const current = view.account === account && view.folder === folder;
  return el(
    "button",
    { class: `side-item ${extraClass}${dot ? ` acct ${accountColor(account)}` : ""}`, "aria-current": current ? "true" : null, title: tip ?? sub ?? label, onclick: () => go({ account, folder }) },
    dot ? el("span", { class: "band", "aria-hidden": "true" }) : null,
    el("span", { class: "side-label" }, label, sub ? el("small", {}, sub) : null),
    counts(f),
  );
}

const inboxOf = (id) => state.folders[id]?.find((f) => f.role === "inbox" || f.path === "INBOX");
function inboxSum() {
  const inboxes = state.accounts.map((a) => inboxOf(a.id)).filter((f) => f?.messages !== undefined);
  return inboxes.length ? { messages: inboxes.reduce((n, f) => n + f.messages, 0), unseen: inboxes.reduce((n, f) => n + (f.unseen ?? 0), 0) } : undefined;
}

/** 접힌 사이드바의 한 칸: 계정 닉네임과 받은편지함 메일 수만. */
function sideMini({ account, label, f }) {
  const current = view.account === account && view.folder === "INBOX";
  const spoken = `${label} 받은편지함${f?.messages !== undefined ? `, 안 읽음 ${fmtNum(f.unseen)}통, 전체 ${fmtNum(f.messages)}통` : ""}`;
  return el(
    "button",
    { class: `side-mini${account ? ` acct ${accountColor(account)}` : " all"}`, "aria-current": current ? "true" : null, "aria-label": spoken, title: spoken, onclick: () => go({ account, folder: "INBOX" }) },
    account ? el("span", { class: "band", "aria-hidden": "true" }) : null,
    el("span", { class: "mini-body" }, el("span", { class: "mini-name" }, label), el("span", { class: "mini-count" }, f?.messages !== undefined ? fmtNum(f.messages) : "")),
  );
}

/** 사이드바 전체 접기·펼치기. 상태는 브라우저(localStorage)에 기억합니다. */
function setSideCollapsed(on, { save = true } = {}) {
  state.sideCollapsed = on;
  document.getElementById("tab-mail").classList.toggle("side-collapsed", on);
  const btn = document.getElementById("side-collapse");
  btn.setAttribute("aria-expanded", on ? "false" : "true");
  btn.setAttribute("aria-label", on ? "사이드바 펼치기" : "사이드바 접기");
  btn.title = on ? "사이드바 펼치기" : "사이드바 접기";
  btn.querySelector(".side-collapse-icon").textContent = on ? "»" : "«";
  if (save) store(SIDE_KEY, on ? "1" : "0");
  renderSidebar();
  renderCacheStatus();
}
function store(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* 저장할 수 없으면 이번만 */
  }
}
function recall(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function initSideCollapsed() {
  const saved = recall(SIDE_KEY);
  const narrow = matchMedia("(max-width: 760px)").matches;
  document.getElementById("side-collapse").addEventListener("click", () => setSideCollapsed(!state.sideCollapsed));
  setSideCollapsed(saved === null ? narrow : saved === "1", { save: false });
}

function renderSidebar() {
  const side = document.getElementById("side-body");
  const focused = document.activeElement?.dataset?.toggleFor; // 다시 그린 뒤 폴더 펼치기 버튼에 focus를 돌려줌
  const sum = inboxSum();
  if (state.sideCollapsed) {
    put(
      side,
      el("div", { class: "side-minis" }, sideMini({ account: "", label: "전체", f: sum }), state.accounts.map((a) => sideMini({ account: a.id, label: accountName(a.id), f: inboxOf(a.id) }))),
      state.partial.length ? el("div", { class: "side-mini-warn", title: state.partial.map((p) => `${p.account}: ${p.error}`).join("\n") }, `⚠ ${state.partial.length}`) : null,
    );
    return;
  }
  put(
    side,
    sideItem({ account: "", folder: "INBOX", label: "전체 받은편지함", tip: `모든 계정(${state.accounts.length}개)의 받은편지함`, f: sum, extraClass: "all" }),
    ...state.accounts.map((a) => {
      const folders = state.folders[a.id];
      const open = state.open.has(a.id);
      const toggle = el(
        "button",
        {
          class: "toggle",
          "data-toggle-for": a.id,
          "aria-expanded": open ? "true" : "false",
          "aria-label": `${accountName(a.id)} 폴더 ${open ? "접기" : "펼치기"}`,
          title: `폴더 ${open ? "접기" : "펼치기"}`,
          onclick: () => {
            if (open) state.open.delete(a.id);
            else state.open.add(a.id);
            renderSidebar();
          },
        },
        el("span", { class: "toggle-icon", "aria-hidden": "true" }, "›"),
      );
      return el(
        "div",
        { class: "side-account" },
        el("div", { class: "side-row" }, sideItem({ account: a.id, folder: "INBOX", label: accountName(a.id), tip: `${accountName(a.id)} 받은편지함 · ${a.email || a.id}`, f: inboxOf(a.id), dot: true }), toggle),
        open
          ? el(
              "ul",
              { class: "side-folders" },
              folders
                ? folders
                    .filter((f) => !isInbox(a.id, f.path))
                    .map((f) => el("li", {}, sideItem({ account: a.id, folder: f.path, label: folderLabel(a.id, f.path), sub: f.path, f, extraClass: "sub" }), naverNote(a.id, f)))
                : el("li", { class: "muted" }, state.foldersLoaded ? "폴더를 불러오지 못했습니다. 새로고침해 보세요." : "불러오는 중…"),
              el("li", {}, sideItem({ account: a.id, folder: "", label: "모든 폴더", sub: "휴지통·스팸 제외 (Gmail은 전체보관함)", extraClass: "sub" })),
            )
          : null,
      );
    }),
    ...state.partial.map((p) => el("div", { class: "warn" }, `${p.account}: ${p.error} — 계정 설정(비밀번호·IMAP 사용)과 네트워크를 확인해 주세요. 다른 계정은 그대로 볼 수 있습니다.`)),
  );
  if (focused) side.querySelector(`[data-toggle-for="${CSS.escape(focused)}"]`)?.focus();
}

async function loadSidebar() {
  try {
    const r = await api("/api/folders");
    for (const a of r.accounts) state.folders[a.account] = a.folders;
    state.partial = r.partial ?? [];
  } catch (e) {
    toast(e.message, { ms: 10000 });
  }
  state.foldersLoaded = true;
  renderSidebar();
}

// ───────────── 캐시 상태 (사이드바 아래) ─────────────

/**
 * 서버가 계정별 메일 목록 cache를 맞추는 중인지, 마지막으로 맞춘 때가 언제인지 작게 보여 줍니다.
 * 맞추는 중에는 2초마다, 아니면 1분마다 다시 묻습니다. (목록의 읽음·별표는 cache와 상관없이 볼 때마다 서버에서 새로 받음)
 */
const cacheState = { timer: 0, last: null, manual: false };
async function pollCacheStatus() {
  clearTimeout(cacheState.timer);
  let syncing = false;
  try {
    cacheState.last = await api("/api/cache-status");
    syncing = cacheState.last.accounts.some((a) => a.state === "syncing");
  } catch {
    /* 상태 표시는 못 해도 화면은 그대로 */
  }
  renderCacheStatus();
  if (!syncing && cacheState.manual && cacheState.last) {
    cacheState.manual = false;
    syncFinished(cacheState.last.accounts);
  }
  cacheState.timer = setTimeout(pollCacheStatus, syncing ? 2000 : 60_000);
}

/** "지금 동기화": 서버가 background로 맞추기 시작하고, 화면은 2초마다 진행을 봅니다 (자동 동기화가 돌고 있으면 그 진행을 따라감). */
async function syncNow() {
  const btn = document.getElementById("cache-sync");
  btn.disabled = true; // 다음 상태 표시(renderCacheStatus)가 동기화 중이면 계속 꺼 둠
  try {
    await api("/api/cache-sync", {});
    cacheState.manual = true;
  } catch (e) {
    toast(e.message, { ms: 10000 });
  }
  await pollCacheStatus();
}

function syncFinished(accounts) {
  const failed = accounts.filter((a) => a.state === "failed");
  const added = accounts.reduce((n, a) => n + (a.added || 0), 0);
  if (failed.length) toast(`동기화 실패: ${failed.map((a) => `${accountName(a.account)} (${a.error ?? "이유 모름"})`).join(", ")}`, { ms: 12000 });
  else toast(added ? `동기화 끝: 새 메일 ${fmtNum(added)}통` : "동기화 끝: 새 메일 없음");
  if (added && currentTab() === "mail") refresh({ keepPage: true }).catch((e) => toast(e.message));
}
function ago(iso) {
  const m = Math.floor((Date.now() - Date.parse(iso)) / 60_000);
  return m < 1 ? "방금" : m < 60 ? `${m}분 전` : `${Math.floor(m / 60)}시간 전`;
}
function renderCacheStatus() {
  const p = document.getElementById("cache-status");
  const r = cacheState.last;
  if (!r || !r.accounts.length) return put(p);
  const syncing = r.accounts.filter((a) => a.state === "syncing");
  const failed = r.accounts.filter((a) => a.state === "failed");
  const times = r.accounts.map((a) => a.lastSyncedAt).filter(Boolean).sort();
  const detail = r.accounts
    .map((a) => `${accountName(a.account)}: ${a.state === "syncing" ? `맞추는 중 ${a.foldersDone}/${a.foldersTotal} 폴더` : a.state === "failed" ? `실패 (${a.error ?? ""})` : a.lastSyncedAt ? `${ago(a.lastSyncedAt)} 맞춤` : "아직 안 맞춤"}${a.added ? ` · header ${fmtNum(a.added)}통 받음` : ""}`)
    .join("\n");
  p.className = `cache-status${syncing.length ? " syncing" : failed.length ? " failed" : ""}`;
  p.title = detail;
  const short = state.sideCollapsed;
  const text = syncing.length
    ? short
      ? "맞추는 중"
      : "메일 목록 맞추는 중"
    : failed.length
      ? short
        ? "실패"
        : `동기화 실패: ${failed.map((a) => `${accountName(a.account)} (${a.error ?? "이유 모름"})`).join(", ")}`
      : times.length
        ? short
          ? ago(times[0])
          : `마지막 동기화 ${ago(times[0])}`
        : "";
  // 맞추는 중에는 계정마다 진행을, 이미 실패한 계정은 이유를 한 줄씩
  const lines =
    syncing.length && !short
      ? el(
          "span",
          { class: "cache-lines" },
          ...syncing.map((a) => el("span", {}, `${accountName(a.account)} ${a.foldersDone}/${a.foldersTotal} 폴더`)),
          ...failed.map((a) => el("span", { class: "cache-failed" }, `${accountName(a.account)} 실패 (${a.error ?? "이유 모름"})`)),
        )
      : "";
  put(p, el("span", { class: "dot", "aria-hidden": "true" }), text, lines);
  const btn = document.getElementById("cache-sync");
  btn.hidden = false;
  btn.disabled = syncing.length > 0;
  btn.setAttribute("aria-label", syncing.length ? "동기화 중" : "지금 동기화");
  btn.querySelector(".cache-sync-label").textContent = syncing.length ? "동기화 중…" : "지금 동기화";
  btn.classList.toggle("busy", syncing.length > 0);
}

// ───────────── 검색 조건 ─────────────

const form = {};

function buildSearchForm() {
  const f = document.getElementById("search-form");
  form.from = el("input", { name: "from", placeholder: "보낸 사람 (이름·주소 일부)", "aria-label": "보낸 사람", title: "검색 칸으로: /" });
  form.subject = el("input", { name: "subject", placeholder: "제목 일부", "aria-label": "제목" });
  form.account = el("select", { name: "account" }, el("option", { value: "" }, "모든 계정"), state.accounts.map((a) => el("option", { value: a.id }, accountName(a.id) === a.id ? a.id : `${accountName(a.id)} (${a.id})`)));
  form.folder = el("select", { name: "folder" });
  form.after = el("input", { name: "after", type: "date" });
  form.before = el("input", { name: "before", type: "date" });
  form.unread = el("select", { name: "unread" }, el("option", { value: "" }, "전체"), el("option", { value: "true" }, "안 읽음만"), el("option", { value: "false" }, "읽은 메일만"));
  form.more = el(
    "details",
    { class: "more-opts" },
    el("summary", {}, "검색 옵션"),
    el(
      "div",
      { class: "filters" },
      el("label", {}, "계정", form.account),
      el("label", {}, "폴더", form.folder),
      el("label", {}, "시작일", form.after),
      el("label", {}, "종료일(미포함)", form.before),
      el("label", {}, "읽음 여부", form.unread),
    ),
  );
  const submit = el("button", { type: "submit" }, "검색");
  const reset = el("button", { type: "button", class: "secondary", onclick: (e) => guard(e.currentTarget, () => go({ account: "", folder: "INBOX" }, { clear: true })) }, "초기화");
  put(f, el("div", { class: "search-row" }, form.from, form.subject, submit, reset), form.more);
  form.account.addEventListener("change", () => fillFolderSelect(form.account.value, "INBOX"));
  f.addEventListener("submit", (e) => {
    e.preventDefault();
    guard(submit, () => go({ account: form.account.value, folder: form.folder.value }));
  });
}

async function fillFolderSelect(accountId, selected) {
  const opts = [el("option", { value: "INBOX" }, "받은편지함"), el("option", { value: "" }, "모든 폴더 (휴지통·스팸 제외)")];
  if (accountId) {
    for (const f of await foldersOf(accountId).catch(() => [])) {
      if (isInbox(accountId, f.path)) continue;
      const label = folderLabel(accountId, f.path);
      opts.push(el("option", { value: f.path }, label === f.path ? f.path : `${label} (${f.path})`));
    }
  }
  put(form.folder, opts);
  form.folder.value = selected;
  if (form.folder.value !== selected) form.folder.value = "INBOX";
}

function currentFilter() {
  const f = {};
  if (view.account) f.accounts = [view.account];
  if (view.folder) f.folders = [view.folder];
  if (form.from.value.trim()) f.from = [form.from.value.trim()];
  if (form.subject.value.trim()) f.subjectContains = form.subject.value.trim();
  if (form.after.value) f.after = form.after.value;
  if (form.before.value) f.before = form.before.value;
  if (form.unread.value) f.unread = form.unread.value === "true";
  return f;
}
const hasCriteria = () => Boolean(form.from.value.trim() || form.subject.value.trim() || form.after.value || form.before.value || form.unread.value);

/** 보는 곳(계정·폴더)을 바꾸고 지금 검색 조건으로 1쪽부터 읽습니다. */
async function go(next, { clear = false } = {}) {
  if (clear) {
    for (const k of ["from", "subject", "after", "before", "unread"]) form[k].value = "";
    form.more.open = false;
  }
  view.account = next.account ?? "";
  form.account.value = view.account;
  await fillFolderSelect(view.account, next.folder ?? "INBOX");
  view.folder = form.folder.value;
  if (view.account && view.folder !== "INBOX") state.open.add(view.account);
  renderSidebar();
  document.getElementById("view-title").textContent = viewTitle();
  closeDetail();
  await newSearch();
}

function viewTitle() {
  const where = view.account ? `${accountName(view.account)} · ${view.folder ? folderLabel(view.account, view.folder) : "모든 폴더"}` : view.folder ? "전체 받은편지함" : "모든 계정 · 모든 폴더";
  return hasCriteria() ? `${where} · 검색 결과` : where;
}
/** 목록 줄에 폴더 이름을 보여 줄지 (받은편지함만 볼 때는 숨김) */
const showFolderInRow = () => view.folder !== "INBOX";
/** 지금 보는 곳이 휴지통인지 (검색 결과 모두 선택 → 복원) */
const viewIsTrash = () => Boolean(view.account && view.folder && folderOf(view.account, view.folder)?.role === "trash");

// ───────────── 목록과 쪽 넘김 ─────────────

/**
 * 쪽 넘김. 서버 cursor는 "폴더별로 UID 순서에서 몇 통 썼는지"라 순서대로만 넘길 수 있습니다 (architecture §8.3).
 * 그래서 "몇 번째 메일부터"(offset)별 cursor를 저장해 두고, 가 본 쪽은 바로, 안 가 본 먼 쪽은 사이를 100통씩 읽어 가며 갑니다.
 */
const list = {
  filter: {},
  pageSize: 50,
  page: 1,
  total: 0,
  cursors: new Map([[0, undefined]]), // offset → cursor
  items: [], // 지금 쪽의 메일
  selected: new Map(), // id → 메일 요약 (쪽을 넘겨도 유지)
  allResults: false, // "검색 결과 N통 모두 선택"
  focus: -1, // 키보드로 고른 줄 (지금 쪽 안의 번호)
  anchor: -1,
  openId: undefined,
  loading: 0,
  walkAbort: undefined,
};
const pageCount = () => Math.max(1, Math.ceil(list.total / list.pageSize));

async function newSearch() {
  list.filter = currentFilter();
  list.cursors = new Map([[0, undefined]]);
  list.selected.clear();
  list.allResults = false;
  list.total = 0;
  await gotoPage(1);
}

/** offset 위치의 cursor를 구합니다. 모르면 가장 가까운 앞 위치에서 100통씩 읽어 가며 저장합니다. */
async function cursorAt(offset, seq) {
  if (list.cursors.has(offset)) return list.cursors.get(offset);
  let from = 0;
  for (const k of list.cursors.keys()) if (k <= offset && k > from) from = k;
  let cursor = list.cursors.get(from);
  while (from < offset) {
    if (seq !== list.loading) throw new Error("__superseded");
    const step = Math.min(WALK_STEP, offset - from);
    renderSkeleton(`${fmtNum(from)}번째 메일까지 읽음 · ${fmtNum(offset)}번째로 가는 중…`);
    const r = await api("/api/search", { filter: list.filter, limit: step, ...(cursor ? { cursor } : {}) });
    list.total = r.total;
    from += r.items.length;
    cursor = r.nextCursor;
    if (!cursor || r.items.length === 0) break;
    list.cursors.set(from, cursor);
  }
  return from === offset ? cursor : null;
}

async function gotoPage(page, { keepFocus = false, scroll = false } = {}) {
  const seq = ++list.loading;
  page = Math.max(1, page);
  const offset = (page - 1) * list.pageSize;
  renderSkeleton();
  try {
    let cursor = await cursorAt(offset, seq);
    if (cursor === null) {
      // 메일이 줄어 그 쪽이 없어짐 → 마지막 쪽으로
      page = pageCount();
      cursor = await cursorAt((page - 1) * list.pageSize, seq);
    }
    if (seq !== list.loading) return;
    const r = await api("/api/search", { filter: list.filter, limit: list.pageSize, ...(cursor ? { cursor } : {}) });
    if (seq !== list.loading) return;
    list.total = r.total;
    list.page = page;
    list.items = r.items;
    if (r.nextCursor) list.cursors.set((page - 1) * list.pageSize + r.items.length, r.nextCursor);
    if (r.items.length === 0 && page > 1) return gotoPage(page - 1, { keepFocus });
    list.focus = !list.items.length ? -1 : keepFocus ? Math.min(Math.max(list.focus, 0), list.items.length - 1) : 0;
    renderList(r);
    if (scroll) {
      // 쪽을 넘기면 목록 맨 위가 보이게 (이미 보이면 그대로)
      const top = document.querySelector(".list-head").getBoundingClientRect().top;
      if (top < 0) window.scrollBy({ top: top - 130 });
    }
  } catch (e) {
    if (e.message === "__superseded") return;
    renderListError(e.message, () => gotoPage(page));
  }
}

function renderSkeleton(note = "불러오는 중…") {
  // 키보드로 목록을 쓰던 중이면, 다시 그린 뒤 focus를 목록 줄로 돌려줍니다.
  if (document.getElementById("results").contains(document.activeElement)) list.refocus = true;
  document.getElementById("search-summary").textContent = note;
  put(document.getElementById("results"), Array.from({ length: Math.min(8, list.pageSize) }, () => el("li", { class: "skeleton", "aria-hidden": "true" }, el("span"), el("span"))));
  document.getElementById("results").setAttribute("aria-busy", "true");
}

function renderListError(msg, retry) {
  document.getElementById("results").removeAttribute("aria-busy");
  document.getElementById("search-summary").textContent = "";
  put(
    document.getElementById("results"),
    el("li", { class: "plain empty" }, el("strong", {}, "메일 목록을 불러오지 못했습니다."), el("p", {}, msg), el("button", { class: "secondary", onclick: (e) => guard(e.currentTarget, retry) }, "다시 시도")),
  );
  renderPager();
}

function renderList(r) {
  const ul = document.getElementById("results");
  ul.removeAttribute("aria-busy");
  if (!list.items.length) {
    put(
      ul,
      el(
        "li",
        { class: "plain empty" },
        el("strong", {}, "조건에 맞는 메일이 없습니다."),
        el("p", {}, hasCriteria() ? "조건을 줄이거나 기간을 넓혀 보세요. 다른 계정·폴더는 왼쪽에서 고를 수 있습니다." : "이 폴더는 비어 있습니다."),
        hasCriteria() ? el("button", { class: "secondary", onclick: (e) => guard(e.currentTarget, () => go({ account: view.account, folder: view.folder }, { clear: true })) }, "검색 조건 지우기") : null,
      ),
    );
  } else {
    put(ul, list.items.map((m, i) => messageRow(m, i)));
    if (list.refocus) setFocus(list.focus);
  }
  list.refocus = false;
  const from = (list.page - 1) * list.pageSize;
  const notes = [...(r?.notes ?? []), ...(r?.partial ?? []).map((p) => `${p.account}: ${p.error}`)];
  document.getElementById("search-summary").textContent = list.items.length
    ? `${fmtNum(from + 1)}–${fmtNum(from + list.items.length)} / 전체 ${fmtNum(list.total)}통${notes.length ? ` · ${notes.join(" / ")}` : ""}`
    : notes.join(" / ");
  renderPager();
  renderBulkbar();
}

function messageRow(m, i) {
  const checked = list.allResults || list.selected.has(m.id);
  const box = el("input", { type: "checkbox", class: "pick", tabindex: "-1", "aria-label": `선택: ${m.subject || "(제목 없음)"}`, checked });
  box.addEventListener("click", (e) => {
    e.stopPropagation();
    if (e.shiftKey && list.anchor >= 0) selectRange(list.anchor, i, box.checked);
    else setPicked(i, box.checked);
    list.anchor = i;
    setFocus(i, false);
  });
  const where = showFolderInRow() ? folderLabel(m.account, m.folder) : "";
  const li = el(
    "li",
    {
      class: `msg ${accountColor(m.account)}${m.unread ? " unread" : ""}${checked ? " picked" : ""}${list.openId === m.id ? " opened" : ""}`,
      "data-id": m.id,
      "data-index": String(i),
      tabindex: i === list.focus ? "0" : "-1",
      "aria-label": `${m.unread ? "안 읽음, " : ""}${m.flagged ? "별표, " : ""}${fromName(m.from)}, ${m.subject || "(제목 없음)"}, ${fmtDate(m.date)}, ${accountName(m.account)}`,
      title: `${fromText(m.from)}\n${fmtDate(m.date)} · ${fmtBytes(m.size)} · ${accountName(m.account)} · ${folderLabel(m.account, m.folder)}`,
      onclick: () => {
        setFocus(i, false);
        openMessage(m.id);
      },
      onfocus: () => setFocus(i, false),
    },
    el("span", { class: "band", "aria-hidden": "true" }),
    el("label", { class: "pick-hit", onclick: (e) => e.stopPropagation() }, box),
    el("span", { class: "line1" },
      m.flagged ? el("span", { class: "star", "aria-hidden": "true", title: "별표" }, "★") : null,
      el("span", { class: "from" }, fromName(m.from)),
      el("span", { class: "acct" }, accountName(m.account)),
      where ? el("span", { class: "where" }, where) : null,
      el("span", { class: "when", title: fmtDate(m.date) }, fmtShortDate(m.date)),
    ),
    el("span", { class: "subject" }, m.subject || "(제목 없음)"),
  );
  return li;
}

const rowEls = () => [...document.querySelectorAll("#results li.msg")];

function setFocus(i, move = true) {
  const rows = rowEls();
  if (!rows.length) return;
  i = Math.max(0, Math.min(rows.length - 1, i));
  list.focus = i;
  rows.forEach((r, k) => r.setAttribute("tabindex", k === i ? "0" : "-1"));
  if (move) {
    rows[i].focus();
    rows[i].scrollIntoView({ block: "nearest" });
  }
}

function setPicked(i, on) {
  const m = list.items[i];
  if (!m) return;
  if (list.allResults) exitAllResults();
  if (on) list.selected.set(m.id, m);
  else list.selected.delete(m.id);
  const row = rowEls()[i];
  if (row) {
    row.classList.toggle("picked", on);
    row.querySelector("input.pick").checked = on;
  }
  renderBulkbar();
}
function selectRange(a, b, on) {
  const [lo, hi] = a < b ? [a, b] : [b, a];
  for (let k = lo; k <= hi; k++) setPicked(k, on);
}
function setPage(on) {
  if (list.allResults && !on) return clearSelection();
  list.items.forEach((_, i) => setPicked(i, on));
}
function clearSelection() {
  list.selected.clear();
  list.allResults = false;
  for (const r of rowEls()) {
    r.classList.remove("picked");
    r.querySelector("input.pick").checked = false;
  }
  renderBulkbar();
}
function exitAllResults() {
  list.allResults = false;
  // 지금 쪽의 메일만 선택된 상태로 돌아갑니다.
  list.selected = new Map(list.items.map((m) => [m.id, m]));
}

function renderPager() {
  const pages = pageCount();
  const cur = list.page;
  const btn = (label, page, attrs = {}) =>
    el("button", { type: "button", class: `page-btn${attrs.step ? " step" : ""}`, disabled: page < 1 || page > pages || (page === cur && !attrs.current), "aria-current": attrs.current ? "page" : null, "aria-label": attrs.aria ?? `${page}쪽`, title: attrs.title, onclick: () => gotoPage(page, { scroll: true }) }, label);
  const nums = new Set([1, pages, cur - 2, cur - 1, cur, cur + 1, cur + 2].filter((p) => p >= 1 && p <= pages));
  const sorted = [...nums].sort((a, b) => a - b);
  const parts = [];
  sorted.forEach((p, k) => {
    if (k > 0 && p - sorted[k - 1] > 1) parts.push(el("span", { class: "page-gap", "aria-hidden": "true" }, "…"));
    parts.push(btn(String(p), p, p === cur ? { current: true, aria: `${p}쪽, 지금 쪽` } : { aria: `${p}쪽${list.cursors.has((p - 1) * list.pageSize) ? "" : " (읽어 가며 이동)"}` }));
  });
  const size = el("select", { "aria-label": "쪽당 메일 수", onchange: (e) => setPageSize(Number(e.currentTarget.value)) }, PAGE_SIZES.map((n) => el("option", { value: String(n), selected: n === list.pageSize }, `${n}통씩`)));
  const show = list.total > 0;
  put(
    document.getElementById("pager"),
    show
      ? [
          el("span", { class: "pager-sum" }, `${fmtNum(Math.min(list.total, (cur - 1) * list.pageSize + 1))}–${fmtNum(Math.min(list.total, (cur - 1) * list.pageSize + list.items.length))} / 전체 ${fmtNum(list.total)}통`),
          el(
            "span",
            { class: "pager-btns" },
            btn("‹", cur - 1, { aria: "이전 쪽", title: "이전 쪽 ([ 또는 PageUp)", step: true }),
            ...parts,
            btn("›", cur + 1, { aria: "다음 쪽", title: "다음 쪽 (] 또는 PageDown)", step: true }),
          ),
          size,
        ]
      : [],
  );
  put(
    document.getElementById("pager-top"),
    show && pages > 1
      ? [btn("‹", cur - 1, { aria: "이전 쪽", title: "이전 쪽 ([)", step: true }), el("span", { class: "page-of" }, `${fmtNum(cur)} / ${fmtNum(pages)}쪽`), btn("›", cur + 1, { aria: "다음 쪽", title: "다음 쪽 (])", step: true })]
      : [],
  );
}

function setPageSize(n) {
  if (!PAGE_SIZES.includes(n)) return;
  const firstShown = (list.page - 1) * list.pageSize;
  list.pageSize = n;
  store(PAGE_KEY, String(n));
  gotoPage(Math.floor(firstShown / n) + 1);
}

// ───────────── 선택 막대 ─────────────

const selectedCount = () => (list.allResults ? list.total : list.selected.size);
const selectedMessages = () => [...list.selected.values()];

let bulkbarSeq = 0;
async function renderBulkbar() {
  const seq = ++bulkbarSeq;
  const bar = document.getElementById("bulkbar");
  const n = selectedCount();
  const shown = list.items.length;
  const pagePicked = list.allResults ? shown : list.items.filter((m) => list.selected.has(m.id)).length;
  const all = el("input", { type: "checkbox", "aria-label": "이 쪽의 메일 모두 선택", checked: shown > 0 && pagePicked === shown, disabled: shown === 0 });
  all.indeterminate = pagePicked > 0 && pagePicked < shown;
  all.addEventListener("change", () => setPage(all.checked));
  const head = el("label", { class: "check pick-all" }, all, n ? `${fmtNum(n)}통 선택됨` : "이 쪽 모두 선택");
  bar.classList.toggle("active", n > 0);
  const allLink = selectAllLink(pagePicked, shown);
  if (!n) return put(bar, head);

  // 선택한 메일의 계정들 (검색 결과 모두 선택이면 지금 보는 계정 또는 모든 계정)
  const accts = list.allResults ? (view.account ? [view.account] : state.accounts.map((a) => a.id)) : [...new Set(selectedMessages().map((m) => m.account))];
  const lists = await Promise.all(accts.map((a) => foldersOf(a).catch(() => [])));
  if (seq !== bulkbarSeq) return; // 그 사이 선택이 바뀜
  const common = lists.length ? lists[0].filter((f) => f.role !== "trash" && lists.every((l) => l.some((g) => g.path === f.path && g.role !== "trash"))).map((f) => f.path) : [];
  const dest = el(
    "select",
    { "aria-label": "옮길 폴더", disabled: !common.length },
    common.length ? common.map((p) => el("option", { value: p }, accts.length === 1 ? folderLabel(accts[0], p) : p === "INBOX" ? "받은편지함" : p)) : el("option", { value: "" }, "공통 폴더 없음"),
  );
  const allTrash = list.allResults ? viewIsTrash() : selectedMessages().every((m) => folderOf(m.account, m.folder)?.role === "trash");
  const b = (action, label, key, cls = "secondary") =>
    el("button", { class: cls, title: key ? `${label} (단축키 ${key})` : label, onclick: (e) => batch(e.currentTarget, action) }, label, key ? el("span", { class: "key", "aria-hidden": "true" }, key) : null);
  put(
    bar,
    head,
    el(
      "div",
      { class: "actions" },
      allTrash
        ? b("restore", "복원 (받은편지함으로)", null, "")
        : [
            b("mark_read", "읽음", "r"),
            b("mark_unread", "안 읽음", "r"),
            b("flag", "☆ 별표", "s"),
            b("unflag", "별표 해제", "s"),
            b("archive", "보관", "e"),
            el("span", { class: "group" }, dest, el("button", { class: "secondary", disabled: !common.length, onclick: (e) => batch(e.currentTarget, "move", dest.value) }, "이동")),
            b("trash", "휴지통", "#", "danger"),
          ],
      el("button", { class: "plain-link", title: "선택 해제 (Esc)", onclick: () => clearSelection() }, "선택 해제"),
    ),
    allLink,
  );
}

/** "검색 결과 N통 모두 선택": 이 쪽을 다 골랐고 결과가 더 있을 때 선택 막대 오른쪽에. */
function selectAllLink(pagePicked, shown) {
  if (list.allResults) return el("span", { class: "select-all", role: "status" }, `검색 결과 ${fmtNum(list.total)}통이 모두 선택되었습니다.`);
  if (shown > 0 && pagePicked === shown && list.total > shown)
    return el(
      "span",
      { class: "select-all" },
      list.selected.size > shown ? el("span", { class: "muted" }, `다른 쪽 포함 ${fmtNum(list.selected.size)}통 · `) : null,
      el("button", { class: "plain-link strong", onclick: () => ((list.allResults = true), renderList(), renderBulkbar()) }, `검색 결과 ${fmtNum(list.total)}통 모두 선택`),
    );
  return null;
}

// ───────────── 일괄 처리, 되돌리기 ─────────────

/**
 * 선택한 메일 일괄 처리. 서버가 계획(plan)을 만들고(메일은 그대로), 확인 창에서 실행을 누르면 적용합니다.
 * - 고른 메일: /api/plan-ids (직접 고른 메일이라 보호 규칙으로 빼지 않음)
 * - 검색 결과 모두: /api/plan-filter (MCP plan_bulk_action과 같은 규칙: 조건 필요, 최대 5,000통, 별표·중요·최근 7일 제외)
 * 내부는 MCP와 같은 core(BulkService)라서 작업 기록에서 되돌릴 수 있습니다.
 */
async function batch(btn, action, destination) {
  if (!selectedCount()) return;
  await guard(btn, async () => {
    let p;
    try {
      p = list.allResults
        ? await api("/api/plan-filter", { action, filter: list.filter, ...(destination ? { destination } : {}) })
        : await api("/api/plan-ids", { ids: [...list.selected.keys()], action, ...(destination ? { destination } : {}) });
    } catch (e) {
      throw new Error(`실행하지 않았습니다. ${e.message}`);
    }
    const excluded = Object.entries(p.excluded.reasons).map(([k, n]) => `${REASONS[k] ?? k} ${fmtNum(n)}통`);
    if (p.totals.messages === 0) {
      toast(`처리할 메일이 없습니다${excluded.length ? ` (제외: ${excluded.join(", ")})` : ""}.`, { ms: 8000 });
      return;
    }
    const byAccount = Object.entries(p.totals.byAccount).map(([a, n]) => `${accountName(a)} ${fmtNum(n)}통`).join(", ");
    const samples = (p.samples ?? []).slice(0, 3);
    const ok = await confirmDialog(
      [
        `${fmtNum(p.totals.messages)}통을 ${ACTIONS[action]}${p.destination ? ` → ${folderLabel(Object.keys(p.totals.byAccount)[0], p.destination)}` : ""}`,
        `계정: ${byAccount}`,
        samples.length
          ? el("ul", { class: "samples", "aria-label": "처리할 메일 예시" }, samples.map((m) => el("li", {}, el("span", { class: "s-subj" }, m.subject || "(제목 없음)"), el("span", { class: "muted" }, ` — ${fromName(m.from)}`))), p.totals.messages > samples.length ? el("li", { class: "muted" }, `외 ${fmtNum(p.totals.messages - samples.length)}통`) : null)
          : null,
        excluded.length ? `빼고 처리: ${excluded.join(", ")}` : null,
        ...(p.warnings ?? []),
        ...(p.partial ?? []).map((w) => `${w.account}: ${w.error}`),
        "실행한 뒤 바로 되돌릴 수 있습니다. 영구 삭제는 하지 않습니다.",
      ],
      ACTIONS[action],
      action === "trash",
    );
    if (!ok) return;
    const job = await followJob(await api("/api/apply", { planId: p.planId, fingerprint: p.fingerprint }), ACTIONS[action]);
    afterChange(job, ACTIONS[action]);
  });
}

/** 작업이 끝날 때까지 토스트에 진행을 보여 줍니다. */
async function followJob(job, label) {
  while (job.status === "running") {
    toast(`${label} 실행 중… ${fmtNum(job.progress.done)} / ${fmtNum(job.progress.total)}통`, { sticky: true });
    await new Promise((r) => setTimeout(r, 1500));
    job = await api(`/api/job?id=${encodeURIComponent(job.jobId)}`);
  }
  return job;
}

/** 실행 결과 토스트 하나: 결과 + [되돌리기] (+ 문제가 있으면 [자세히]). 목록·폴더 수를 다시 읽습니다. */
function afterChange(job, label) {
  const p = job.progress;
  const problems = p.failed > 0 || job.unrecoverable?.length;
  const msg = `${label} ${STATUS[job.status] ?? job.status}: ${fmtNum(p.done)}통${p.skipped ? ` · 건너뜀 ${fmtNum(p.skipped)}` : ""}${p.failed ? ` · 실패 ${fmtNum(p.failed)}` : ""}`;
  const actions = [];
  if (job.jobId && job.kind === "apply" && p.done > 0) actions.push({ label: "되돌리기", run: () => undoJob(job.jobId, label) });
  if (problems) actions.push({ label: "자세히", run: () => showTab("jobs") });
  toast(msg, { actions, ms: 12000 });
  clearSelection();
  refresh({ keepPage: true }).catch((e) => toast(e.message));
}

async function undoJob(jobId, label = "작업") {
  try {
    const u = await followJob(await api("/api/undo", { jobId }), "되돌리기");
    toast(`${label} 되돌림 ${STATUS[u.status] ?? u.status}: ${fmtNum(u.progress.done)}통${u.progress.skipped ? ` · 찾지 못해 건너뜀 ${fmtNum(u.progress.skipped)}` : ""}`, { ms: 8000 });
  } catch (e) {
    toast(`되돌리지 못했습니다. ${e.message} 작업 기록에서 다시 시도할 수 있습니다.`, { ms: 12000, actions: [{ label: "작업 기록", run: () => showTab("jobs") }] });
  }
  if (currentTab() === "mail") await refresh({ keepPage: true });
  else state.stale = true;
  if (currentTab() === "jobs") loadJobs();
}

/**
 * 메일을 바꾼 뒤 목록과 폴더 수를 다시 읽습니다. 앞쪽에서 메일이 빠지면 쪽 경계가 밀리므로
 * 저장한 cursor를 버리고 지금 쪽까지 다시 읽어 갑니다 (빈 쪽이면 앞 쪽으로).
 */
async function refresh({ keepPage = false } = {}) {
  list.cursors = new Map([[0, undefined]]);
  await Promise.all([gotoPage(keepPage ? list.page : 1, { keepFocus: true }), loadSidebar()]);
  if (list.openId && !list.items.some((m) => m.id === list.openId)) closeDetail();
}

// ───────────── 한 통 처리 (본문 창, 키보드) ─────────────

/** 한 통을 바로 처리 (update_messages). 결과 토스트에 되돌리기. 휴지통은 확인 창을 거칩니다. */
async function single(m, action, extra = {}) {
  if (action === "trash" && !(await confirmDialog([`"${m.subject || "(제목 없음)"}" 메일을 휴지통으로 옮길까요?`, `${fromName(m.from)} · ${accountName(m.account)}`, "옮긴 뒤 바로 되돌릴 수 있습니다. 영구 삭제는 하지 않습니다."], "휴지통으로"))) return;
  const r = await api("/api/update", { ids: [m.id], action, ...extra });
  if (r.ok === 0) throw new Error(`처리하지 못했습니다. ${r.failed[0]?.error ?? ""}`);
  const actions = r.jobId ? [{ label: "되돌리기", run: () => undoJob(r.jobId, ACTIONS[action]) }] : [];
  toast(`${ACTIONS[action]} 완료${r.notes?.length ? ` · ${r.notes.join(" ")}` : ""}`, { actions, ms: 12000 });
  const next = r.moved?.[0]?.newId ?? (r.moved ? undefined : m.id);
  if (list.openId === m.id) list.openId = next;
  await refresh({ keepPage: true });
  if (list.openId) openMessage(list.openId, { quiet: true });
}

/** 키보드 단축키 동작: 선택한 메일이 있으면 선택 전체(확인 창), 없으면 포커스한 한 통. */
async function keyAction(kind) {
  if (selectedCount() > 0) {
    const picked = list.allResults ? list.items : selectedMessages();
    const action =
      kind === "read" ? (picked.some((m) => m.unread) ? "mark_read" : "mark_unread") : kind === "star" ? (picked.some((m) => !m.flagged) ? "flag" : "unflag") : kind;
    return batch(null, action);
  }
  const m = list.items[list.focus];
  if (!m) return;
  const action = kind === "read" ? (m.unread ? "mark_read" : "mark_unread") : kind === "star" ? (m.flagged ? "unflag" : "flag") : kind;
  if (action === "archive" && folderOf(m.account, m.folder)?.role === "trash") return toast("휴지통 메일은 보관할 수 없습니다. 복원하려면 선택한 뒤 복원을 누르세요.");
  await guard(null, () => single(m, action));
}

function closeDetail() {
  list.openId = undefined;
  const box = document.getElementById("detail");
  box.hidden = true;
  box.style.maxHeight = "";
  for (const r of document.querySelectorAll("#results li.opened")) r.classList.remove("opened");
}

async function openMessage(id, { quiet = false } = {}) {
  list.openId = id;
  if (!quiet) list.openedAt = Date.now();
  for (const r of document.querySelectorAll("#results li.msg")) r.classList.toggle("opened", r.dataset.id === id);
  const box = document.getElementById("detail");
  box.hidden = false;
  if (!quiet) put(box, el("p", { class: "muted" }, "불러오는 중…"));
  // 좁은 화면에서는 본문이 목록 아래에 있으므로 그 위치로 (선택 막대 밑, html scroll-padding-top)
  const bringIntoView = () => !quiet && narrowView() && box.scrollIntoView({ block: "start" });
  bringIntoView();
  fitDetail();
  try {
    const m = await api(`/api/message?id=${encodeURIComponent(id)}`);
    if (list.openId !== id) return;
    const all = await foldersOf(m.account);
    const inTrash = all.find((f) => f.path === m.folder)?.role === "trash";
    const folders = all.filter((f) => f.path !== m.folder && f.role !== "trash");
    const dest = el("select", { "aria-label": "옮길 폴더" }, folders.map((f) => el("option", { value: f.path }, folderLabel(m.account, f.path))));
    const act = (action, extra = {}) => (e) => guard(e.currentTarget, () => single(m, action, extra));
    put(
      box,
      el("div", { class: "detail-head" }, el("h2", {}, m.subject || "(제목 없음)"), el("button", { class: "plain-link close", onclick: () => closeDetail(), "aria-label": "본문 닫기", title: "닫기 (Esc)" }, "✕")),
      el("div", { class: "muted" }, m.to?.length ? `${fromText(m.from)} → ${m.to.map(fromText).join(", ")}` : fromText(m.from)),
      el("div", { class: "muted" }, `${accountName(m.account)} · ${folderLabel(m.account, m.folder)} · ${fmtDate(m.date)} · ${fmtBytes(m.size)}`),
      el(
        "div",
        { class: "actions" },
        inTrash
          ? el("button", { onclick: act("restore") }, "복원 (받은편지함으로)")
          : [
              m.unread ? el("button", { title: "읽음 (r)", onclick: act("mark_read") }, "읽음") : el("button", { class: "secondary", title: "안 읽음 (r)", onclick: act("mark_unread") }, "안 읽음"),
              m.flagged ? el("button", { class: "secondary", title: "별표 해제 (s)", onclick: act("unflag") }, "별표 해제") : el("button", { class: "secondary", title: "별표 (s)", onclick: act("flag") }, "☆ 별표"),
              el("button", { class: "secondary", title: "보관 (e)", onclick: act("archive") }, "보관"),
              el("span", { class: "group" }, dest, el("button", { class: "secondary", onclick: (e) => act("move", { destination: dest.value })(e) }, "이동")),
              el("button", { class: "danger", title: "휴지통 (#)", onclick: act("trash") }, "휴지통"),
            ],
      ),
      m.attachments?.length ? el("div", { class: "muted" }, `첨부: ${m.attachments.map((a) => `${a.filename} (${fmtBytes(a.size)})`).join(", ")}`) : null,
      bodyView(m, box),
    );
    if (!quiet) {
      box.scrollTop = 0; // 새 메일은 제목부터
      bringIntoView(); // 불러오기 전에는 본문이 짧아 끝까지 못 내려갔을 수 있음
    }
    fitDetail();
  } catch (e) {
    put(box, el("p", { class: "warn" }, `본문을 불러오지 못했습니다. ${e.message} 목록에서 다시 눌러 보세요.`));
  }
}

// ───────────── 키보드 ─────────────

function openHelp() {
  const dl = document.getElementById("help-keys");
  put(dl, KEYS.flatMap(([k, v]) => [el("dt", {}, ...k.split(" / ").flatMap((x, i) => [i ? " / " : null, el("kbd", {}, x)])), el("dd", {}, v)]));
  openModal(document.getElementById("help"));
}

function onKey(e) {
  if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
  if (document.querySelector("dialog[open]")) return;
  if (isTyping(e.target)) {
    if (e.key === "Escape") e.target.blur();
    return;
  }
  if (e.key === "?") return (e.preventDefault(), openHelp());
  if (currentTab() !== "mail") return;
  const k = e.key;
  // 버튼·링크 위의 Enter/Space는 그 버튼 몫
  if ((k === "Enter" || k === " ") && e.target instanceof Element && e.target.closest("button, a, summary, label")) return;
  const handled = () => e.preventDefault();
  switch (k) {
    case "ArrowDown":
    case "j":
    case "ArrowUp":
    case "k": {
      handled();
      const d = k === "ArrowDown" || k === "j" ? 1 : -1;
      const from = list.focus < 0 ? 0 : list.focus;
      const to = Math.max(0, Math.min(list.items.length - 1, from + (list.focus < 0 ? 0 : d)));
      if (e.shiftKey) {
        if (list.anchor < 0) list.anchor = from;
        setPicked(from, true);
        setPicked(to, true);
      } else list.anchor = to;
      return setFocus(to);
    }
    case "J":
    case "K":
      return onKey(new KeyboardEvent("keydown", { key: k === "J" ? "ArrowDown" : "ArrowUp", shiftKey: true }));
    case "Enter":
    case "o":
      if (list.items[list.focus]) {
        handled();
        openMessage(list.items[list.focus].id);
      }
      return;
    case "x":
    case " ":
      if (list.items[list.focus]) {
        handled();
        const id = list.items[list.focus].id;
        setPicked(list.focus, !(list.allResults || list.selected.has(id)));
        list.anchor = list.focus;
      }
      return;
    case "r":
      return handled(), keyAction("read");
    case "s":
      return handled(), keyAction("star");
    case "e":
      return handled(), keyAction("archive");
    case "#":
    case "Delete":
      return handled(), keyAction("trash");
    case "]":
    case "PageDown":
      handled();
      if (list.page < pageCount()) gotoPage(list.page + 1, { scroll: true }).then(() => setFocus(0));
      return;
    case "[":
    case "PageUp":
      handled();
      if (list.page > 1) gotoPage(list.page - 1, { scroll: true }).then(() => setFocus(0));
      return;
    case "/":
      handled();
      form.from.focus();
      form.from.select();
      return;
    case "Escape":
      handled();
      if (!document.getElementById("detail").hidden) {
        closeDetail();
        setFocus(list.focus);
      } else if (selectedCount()) clearSelection();
      return;
  }
}

// ───────────── 통계 (도구 메뉴) ─────────────

function statsForm() {
  const f = document.getElementById("stats-form");
  const account = el("select", { name: "account" }, el("option", { value: "" }, "모든 계정"), state.accounts.map((a) => el("option", { value: a.id }, accountName(a.id) === a.id ? a.id : `${accountName(a.id)} (${a.id})`)));
  const from = el("input", { name: "from", placeholder: "이름·주소 일부" });
  const after = el("input", { name: "after", type: "date" });
  const before = el("input", { name: "before", type: "date" });
  const unread = el("select", { name: "unread" }, el("option", { value: "" }, "전체"), el("option", { value: "true" }, "안 읽음"), el("option", { value: "false" }, "읽음"));
  const groupBy = el("select", { name: "groupBy" }, el("option", { value: "sender" }, "보낸 사람"), el("option", { value: "domain" }, "도메인"), el("option", { value: "month" }, "월"), el("option", { value: "folder" }, "폴더"), el("option", { value: "account" }, "계정"));
  const submit = el("button", { type: "submit" }, "통계 보기");
  put(f, el("label", {}, "계정", account), el("label", {}, "보낸 사람", from), el("label", {}, "시작일", after), el("label", {}, "종료일(미포함)", before), el("label", {}, "읽음 여부", unread), el("label", {}, "묶음", groupBy), submit);
  f.addEventListener("submit", (e) => {
    e.preventDefault();
    const filter = {};
    if (account.value) filter.accounts = [account.value];
    if (from.value.trim()) filter.from = [from.value.trim()];
    if (after.value) filter.after = after.value;
    if (before.value) filter.before = before.value;
    if (unread.value) filter.unread = unread.value === "true";
    guard(submit, () => runStats(filter, groupBy.value));
  });
}

async function runStats(filter, groupBy) {
  document.getElementById("stats-summary").textContent = "세는 중…";
  const r = await api("/api/stats", { filter, groupBy, top: 30 });
  const table = document.getElementById("stats-table");
  table.hidden = false;
  table.tBodies[0].replaceChildren(
    ...r.groups.map((g) =>
      el("tr", {}, el("td", { title: g.key }, g.label ? `${g.label} <${g.key}>` : g.key), el("td", { class: "num" }, fmtNum(g.messages)), el("td", { class: "num" }, g.unread === undefined ? "" : fmtNum(g.unread)), el("td", { class: "num" }, fmtBytes(g.bytes)), el("td", {}, g.latest ? fmtShortDate(g.latest) : "")),
    ),
  );
  const notes = [...(r.notes ?? []), ...(r.partial ?? []).map((p) => `${p.account}: ${p.error}`)];
  document.getElementById("stats-summary").textContent = `총 ${fmtNum(r.total.messages)}통 · ${fmtBytes(r.total.bytes)}${notes.length ? ` · ${notes.join(" / ")}` : ""}`;
}

// ───────────── 작업 기록 ─────────────

function renderJob(view, j) {
  const p = j.progress;
  const undo =
    j.kind === "apply" && j.status !== "running" && !j.undoneBy && p.done > 0
      ? el(
          "button",
          {
            class: "secondary",
            onclick: async (e) => {
              if (!(await confirmDialog([`${ACTIONS[j.action] ?? j.action} ${fmtNum(p.done)}통을 되돌릴까요?`, "휴지통으로 옮긴 메일은 받은편지함으로 돌아갑니다."], "되돌리기", false))) return;
              e.currentTarget.disabled = true;
              await undoJob(j.jobId, ACTIONS[j.action] ?? "작업");
            },
          },
          "되돌리기",
        )
      : null;
  const title = j.kind === "undo" ? "되돌리기" : (ACTIONS[j.action] ?? j.action);
  put(
    view,
    el("div", { class: "job-head" }, el("strong", {}, title), " ", el("span", { class: `status-${j.status}` }, STATUS[j.status] ?? j.status), el("span", { class: "muted" }, ` · ${fmtDate(j.startedAt)}`)),
    j.status === "running" ? el("progress", { max: String(Math.max(1, p.total)), value: String(p.done + p.skipped + p.failed) }) : null,
    el("div", { class: "muted" }, `${fmtNum(p.done)}통 처리${p.skipped ? ` · 건너뜀 ${fmtNum(p.skipped)}` : ""}${p.failed ? ` · 실패 ${fmtNum(p.failed)}` : ""} / ${fmtNum(p.total)}통${j.undoneBy ? " · 되돌림" : ""}`),
    ...(j.notes ?? []).map((n) => el("div", { class: "muted" }, n)),
    ...(j.errors ?? []).map((e) => el("div", { class: "warn" }, `${accountName(e.account)} ${folderLabel(e.account, e.folder)}: ${e.message} (${fmtNum(e.count)}통)`)),
    j.unrecoverable?.length
      ? el("div", { class: "warn" }, `Mailfold로 꺼낼 수 없게 된 메일 ${j.unrecoverable.length}통 — 네이버 메일 웹의 휴지통에서 복원해 주세요: `, j.unrecoverable.slice(0, 10).map((m) => `"${m.subject}"`).join(", "))
      : null,
    undo ? el("div", { class: "actions" }, undo) : null,
    el("details", { class: "job-more" }, el("summary", {}, "자세히"), el("div", { class: "muted" }, `작업 번호 ${j.jobId}${j.undoOf ? ` · 되돌린 작업 ${j.undoOf}` : ""}${j.undoneBy ? ` · 되돌린 작업 번호 ${j.undoneBy}` : ""}`)),
  );
}

async function loadJobs() {
  const ul = document.getElementById("jobs");
  try {
    const r = await api("/api/jobs");
    ul.replaceChildren(
      ...(r.jobs.length
        ? r.jobs.map((j) => {
            const li = el("li", { class: "plain" });
            renderJob(li, j);
            return li;
          })
        : [el("li", { class: "plain muted" }, "아직 한 작업이 없습니다. 메일 화면에서 메일을 골라 읽음·보관·휴지통 등을 하면 여기에 남습니다.")]),
    );
  } catch (e) {
    toast(e.message, { ms: 10000 });
  }
}

// ───────────── 화면 밝기, 계정 표시 설정 (도구 메뉴) ─────────────

/** 자동(OS 설정)·라이트·다크. theme.js가 첫 그림 전에 같은 값을 적용합니다. */
function setTheme(choice, { save = true } = {}) {
  if (choice === "light" || choice === "dark") document.documentElement.dataset.theme = choice;
  else delete document.documentElement.dataset.theme;
  for (const b of document.querySelectorAll("[data-theme-choice]")) b.setAttribute("aria-pressed", b.dataset.themeChoice === (choice || "auto") ? "true" : "false");
  if (save) store(THEME_KEY, choice === "light" || choice === "dark" ? choice : "auto");
}

async function loadDisplay() {
  try {
    const r = await api("/api/ui-settings");
    state.palette = r.palette;
    state.display = Object.fromEntries(r.accounts.map((a) => [a.id, a]));
  } catch (e) {
    toast(`계정 표시 설정을 읽지 못해 기본 이름으로 보여 줍니다. ${e.message}`, { ms: 8000 });
  }
}

function openAccountSettings() {
  document.getElementById("tools").open = false;
  const rows = document.getElementById("account-settings-rows");
  put(
    rows,
    state.accounts.map((a) => {
      const d = state.display[a.id] ?? { nickname: accountName(a.id), color: "", defaultNickname: a.id, defaultColor: "" };
      const nick = el("input", { name: `nick-${a.id}`, value: d.nickname, maxlength: "20", required: true, "aria-label": `${a.email || a.id} 닉네임` });
      const picker = colorPicker({ name: `color-${a.id}`, value: d.color || state.palette[0]?.id, label: `${d.nickname} 색` });
      const reset = el(
        "button",
        {
          type: "button",
          class: "plain-link",
          onclick: () => {
            nick.value = d.defaultNickname;
            if (d.defaultColor) picker.set(d.defaultColor);
          },
        },
        "기본값",
      );
      return el(
        "fieldset",
        { class: "acct-setting", "data-account": a.id },
        el("legend", {}, `${a.email || a.id}`, el("span", { class: "muted" }, ` · ${a.id} · 기본 이름 ${d.defaultNickname}`)),
        el("div", { class: "acct-setting-row" }, el("label", { class: "nick" }, "닉네임", nick), el("div", { class: "color-field" }, el("span", { class: "field-label", "aria-hidden": "true" }, "색"), picker.node), reset),
      );
    }),
  );
  openModal(document.getElementById("account-settings"));
}

/**
 * 색 고르기: 지금 색 견본 버튼 하나만 보이고, 누르면 색 목록(작은 팝오버, listbox)이 열립니다.
 * 고르면 닫힘. Esc·바깥 클릭·Tab으로도 닫힘. 키보드: ↓/↑로 열기, 화살표·Home·End로 이동, Enter/Space로 고르기.
 * 고른 값은 숨은 input(name)에 들어가 저장할 때 읽습니다. 한 번에 하나만 열립니다.
 */
function colorPicker({ name, value, label }) {
  const palette = state.palette;
  const uid = `cp-${name.replace(/[^\w-]/g, "_")}`;
  const hidden = el("input", { type: "hidden", name, value });
  const text = el("span", { class: "color-name" });
  const btn = el(
    "button",
    { type: "button", class: "color-btn", "aria-haspopup": "listbox", "aria-expanded": "false", "aria-controls": `${uid}-list` },
    el("span", { class: "chip", "aria-hidden": "true" }),
    text,
    el("span", { class: "caret", "aria-hidden": "true" }, "▾"),
  );
  const opts = palette.map((p) =>
    el(
      "li",
      { id: `${uid}-${p.id}`, role: "option", class: `color-opt acct-${p.id}`, "data-value": p.id, "aria-label": p.label },
      el("span", { class: "chip", "aria-hidden": "true" }),
      el("span", { class: "color-name", "aria-hidden": "true" }, p.label),
      el("span", { class: "tick", "aria-hidden": "true" }, "✓"),
    ),
  );
  const lb = el("ul", { id: `${uid}-list`, class: "color-list", role: "listbox", tabindex: "-1", "aria-label": label, hidden: true }, opts);
  const root = el("div", { class: "color-pick" }, btn, lb, hidden);
  let active = 0;
  const indexOf = (v) => Math.max(0, palette.findIndex((p) => p.id === v));
  function set(v) {
    const p = palette[indexOf(v)];
    if (!p) return;
    hidden.value = p.id;
    root.className = `color-pick acct-${p.id}${lb.hidden ? "" : " open"}`;
    text.textContent = p.label;
    btn.setAttribute("aria-label", `${label}: ${p.label}. 바꾸려면 누르세요`);
    for (const o of opts) o.setAttribute("aria-selected", o.dataset.value === p.id ? "true" : "false");
  }
  function highlight(i) {
    active = i;
    opts.forEach((o, k) => o.classList.toggle("active", k === i));
    lb.setAttribute("aria-activedescendant", opts[i].id);
    opts[i].scrollIntoView({ block: "nearest" });
  }
  function open() {
    closeColorPickers(root);
    lb.hidden = false;
    root.classList.add("open");
    btn.setAttribute("aria-expanded", "true");
    highlight(indexOf(hidden.value));
    lb.focus();
    lb.scrollIntoView({ block: "nearest" });
  }
  function close(focusButton = true) {
    if (lb.hidden) return;
    lb.hidden = true;
    root.classList.remove("open");
    btn.setAttribute("aria-expanded", "false");
    if (focusButton) btn.focus();
  }
  root.closePicker = close;
  btn.addEventListener("click", () => (lb.hidden ? open() : close()));
  btn.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      open();
    }
  });
  lb.addEventListener("keydown", (e) => {
    const next = moveIndex(e.key, active, opts.length, 2);
    if (next !== null) return void (e.preventDefault(), highlight(next));
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      set(palette[active].id);
      close();
    } else if (e.key === "Escape") {
      e.preventDefault(); // 설정 창은 닫지 않고 색 목록만
      e.stopPropagation();
      close();
    } else if (e.key === "Tab") close(false);
  });
  lb.addEventListener("click", (e) => {
    const o = e.target instanceof Element && e.target.closest("[role=option]");
    if (!o) return;
    set(o.dataset.value);
    close();
  });
  set(value);
  return { node: root, set };
}
function closeColorPickers(except) {
  for (const r of document.querySelectorAll(".color-pick.open")) if (r !== except) r.closePicker(false);
}

async function saveAccountSettings() {
  const accounts = {};
  for (const fs of document.querySelectorAll("#account-settings-rows fieldset")) {
    const id = fs.dataset.account;
    const d = state.display[id];
    const nickname = fs.querySelector("input.nick, input[name^='nick-']").value.trim();
    const color = fs.querySelector("input[name^='color-']")?.value;
    accounts[id] = {
      nickname: !nickname || nickname === d?.defaultNickname ? null : nickname,
      color: !color || color === d?.defaultColor ? null : color,
    };
  }
  const r = await api("/api/ui-settings", { accounts });
  state.display = Object.fromEntries(r.accounts.map((a) => [a.id, a]));
  for (const sel of document.querySelectorAll('select[name="account"]'))
    for (const o of sel.options) if (o.value) o.textContent = accountName(o.value) === o.value ? o.value : `${accountName(o.value)} (${o.value})`;
  document.getElementById("view-title").textContent = viewTitle();
  renderSidebar();
  renderList();
  toast("계정 표시 설정을 저장했습니다.");
}

// ───────────── 계정 관리 (도구 메뉴) ─────────────
// 계정 추가·수정·끄기·삭제. 비밀번호 칸 값은 이 화면에서만 쓰고 저장하거나 다시 보여 주지 않습니다.

const STEP_LABELS = { address: "서버 주소 확인", imap: "받는 메일 서버(IMAP) 로그인", folders: "폴더·휴지통 확인", smtp: "보내는 메일 서버(SMTP) 로그인" };
const STEP_ICON = { ok: "✓", warn: "!", fail: "✕", skip: "–", run: "…" };
const STEP_TEXT = { ok: "성공", warn: "확인 필요", fail: "실패", skip: "건너뜀", run: "확인 중" };
const SECURITY = { tls: "SSL/TLS", starttls: "STARTTLS" };
const admin = { presets: [], accounts: [], store: null, editing: null, testedKey: "", baseKey: "", lastCheck: null, touched: new Set() };

async function loadAccountsAdmin() {
  try {
    const [m, p] = await Promise.all([api("/api/accounts/manage"), admin.presets.length ? null : api("/api/account-presets")]);
    if (p) admin.presets = p.presets;
    admin.accounts = m.accounts;
    admin.store = m.store;
    renderAccountsAdmin();
  } catch (e) {
    toast(e.message, { ms: 10000 });
  }
}

function renderAccountsAdmin() {
  const s = admin.store;
  put(
    document.getElementById("accounts-store"),
    s?.available ? `화면에서 추가한 계정의 비밀번호는 이 PC에 암호화해 저장합니다 (열쇠: ${s.keySourceDescription}). .env 파일 설정 계정은 그대로 둡니다.` : "이 실행 방식에서는 화면에서 계정을 추가할 수 없습니다.",
    s?.warning ? el("span", { class: "warn-inline" }, ` ${s.warning}`) : null,
  );
  document.getElementById("account-add").disabled = !s?.available;
  put(
    document.getElementById("accounts-list"),
    admin.accounts.length ? admin.accounts.map(accountCard) : el("li", { class: "plain muted" }, "아직 계정이 없습니다. 계정 추가를 눌러 메일 계정을 연결하세요."),
  );
}

function accountCard(a) {
  const env = a.origin === "env";
  const actions = env
    ? [
        el("p", { class: "muted acct-note" }, "파일 설정 계정은 여기서 바꾸지 않습니다."),
        admin.store?.available ? el("button", { type: "button", class: "secondary", onclick: () => migrateAccount(a) }, "저장소로 옮기기") : null,
      ]
    : [
        el("button", { type: "button", class: "secondary", onclick: () => openAccountEdit(a) }, "수정"),
        el("button", { type: "button", class: "secondary", "aria-pressed": a.disabled ? "false" : "true", onclick: (e) => guard(e.currentTarget, () => toggleAccount(a)) }, a.disabled ? "켜기" : "끄기"),
        el("button", { type: "button", class: "secondary", onclick: () => removeAccount(a) }, "삭제"),
      ];
  return el(
    "li",
    { class: `acct-card ${accountColor(a.id)}`, "data-account": a.id },
    el(
      "div",
      { class: "acct-card-main" },
      el("div", { class: "acct-card-title" }, el("span", { class: "acct-name" }, accountName(a.id)), el("span", { class: "acct-email" }, a.email)),
      el("div", { class: "acct-card-meta muted" }, `ID ${a.id} · ${a.label} · 받는 서버 ${a.imap.host}:${a.imap.port} (${SECURITY[a.imap.security]}) · 보내는 서버 ${a.smtp.host}:${a.smtp.port}`),
      el(
        "div",
        { class: "acct-badges" },
        el("span", { class: "badge" }, env ? "파일 설정 (.env)" : a.fromEnv ? ".env에서 옮김" : "화면에서 추가"),
        !env && a.disabled ? el("span", { class: "badge off" }, "꺼짐: 메일 목록·검색에서 빠짐") : null,
        a.allowPrivateHost ? el("span", { class: "badge" }, "내부망 서버 허용") : null,
        a.folders?.trash ? el("span", { class: "badge" }, `휴지통: ${a.folders.trash}`) : null,
      ),
      a.envLinesLeft ? el("p", { class: "warn acct-env-left" }, `.env에 이 계정 줄이 남아 있습니다(지금은 저장소 쪽을 씁니다). 정리하려면 .env에서 ${a.envLinesLeft.join(", ")} 줄을 지우세요 (${a.envLinesLeft[2]}는 있을 때만).`) : null,
    ),
    el("div", { class: "acct-card-actions" }, actions),
  );
}

async function toggleAccount(a) {
  await api("/api/accounts/update", { id: a.id, disabled: !a.disabled });
  toast(a.disabled ? `${a.id} 계정을 켰습니다.` : `${a.id} 계정을 껐습니다. 저장된 설정은 그대로입니다.`);
  await refreshAccountsEverywhere();
}

async function removeAccount(a) {
  const input = el("input", { id: "remove-confirm", autocomplete: "off", spellcheck: "false", "aria-describedby": "remove-confirm-hint" });
  const ok = document.getElementById("confirm-ok");
  const p = confirmDialog(
    [
      `${accountName(a.id)} (${a.email}) 계정을 지울까요?`,
      "메일 서버의 메일은 지우지 않습니다. 이 PC에 저장한 비밀번호, 메일 목록 cache, 닉네임·색 설정을 지웁니다. 작업 기록은 남습니다.",
      `지운 계정의 ID(${a.id})는 다시 쓸 수 없습니다. 같은 메일 계정을 다시 연결하려면 새 ID로 추가하세요.`,
      el("label", { class: "field confirm-field" }, el("span", { id: "remove-confirm-hint" }, `확인을 위해 계정 ID ${a.id}를 적어 주세요`), input),
    ],
    "계정 삭제",
  );
  ok.disabled = true;
  input.addEventListener("input", () => (ok.disabled = input.value.trim() !== a.id));
  input.focus();
  const yes = await p;
  ok.disabled = false;
  if (!yes || input.value.trim() !== a.id) return;
  await guard(null, async () => {
    await api("/api/accounts/remove", { id: a.id, confirm: a.id });
    toast(`${a.id} 계정을 지웠습니다.`);
    await refreshAccountsEverywhere();
  });
}

async function migrateAccount(a) {
  const yes = await confirmDialog(
    [
      `${accountName(a.id)} (${a.email}) 계정을 계정 저장소로 옮길까요?`,
      "같은 ID·설정·비밀번호를 이 PC의 암호화 저장소에 넣습니다. ID가 그대로라 메일 목록·작업 기록이 이어지고, 옮긴 뒤에는 화면에서 수정·끄기·삭제할 수 있습니다.",
      ".env 파일은 고치지 않습니다. 옮긴 뒤 지울 줄을 알려 드리며, 그 줄이 남아 있어도 저장소 쪽을 씁니다.",
    ],
    "저장소로 옮기기",
    false,
  );
  if (!yes) return;
  await guard(null, async () => {
    const r = await api("/api/accounts/migrate", { id: a.id });
    toast(`${a.id} 계정을 저장소로 옮겼습니다. .env에서 ${r.removeFromEnv.join(", ")} 줄을 지워 주세요(${r.removeFromEnv[2]}는 있을 때만).`, { sticky: true });
    await refreshAccountsEverywhere();
  });
}

/** 계정이 바뀐 뒤: 계정 목록·닉네임·사이드바·검색 칸의 계정 선택을 새로 읽고, 메일 화면은 돌아갈 때 새로 고침 */
async function refreshAccountsEverywhere() {
  state.accounts = (await api("/api/accounts")).accounts;
  await loadDisplay();
  syncAccountSelects();
  state.folders = {};
  state.stale = true;
  await Promise.all([loadSidebar(), loadAccountsAdmin()]);
  void pollCacheStatus();
}

function syncAccountSelects() {
  for (const sel of document.querySelectorAll('select[name="account"]')) {
    const keep = sel.value;
    put(sel, el("option", { value: "" }, "모든 계정"), state.accounts.map((a) => el("option", { value: a.id }, accountName(a.id) === a.id ? a.id : `${accountName(a.id)} (${a.id})`)));
    sel.value = state.accounts.some((a) => a.id === keep) ? keep : "";
  }
}

// ── 추가·수정 창 ──

const $ = (id) => document.getElementById(id);
function field(label, input, hint, cls = "") {
  return el("label", { class: `field ${cls}` }, el("span", {}, label), input, hint ? el("span", { class: "hint muted" }, hint) : null);
}
function serverRow(kind, s) {
  const name = kind === "imap" ? "받는 메일 서버 (IMAP)" : "보내는 메일 서버 (SMTP)";
  return el(
    "fieldset",
    { class: "server-row" },
    el("legend", {}, name),
    field("서버 주소", el("input", { id: `${kind}-host`, value: s?.host ?? "", required: true, autocomplete: "off", spellcheck: "false", inputmode: "url" })),
    field("포트", el("input", { id: `${kind}-port`, value: s?.port ?? "", required: true, inputmode: "numeric", pattern: "[0-9]{1,5}" })),
    field(
      "보안",
      el("select", { id: `${kind}-security` }, el("option", { value: "tls" }, SECURITY.tls), el("option", { value: "starttls" }, SECURITY.starttls)),
    ),
  );
}

function openAccountEdit(existing) {
  const edit = !!existing;
  admin.editing = existing ?? null;
  admin.testedKey = "";
  admin.lastCheck = null;
  admin.touched = new Set();
  $("account-edit-title").textContent = edit ? `계정 수정: ${existing.id}` : "계정 추가";
  const presets = admin.presets;
  const chooser = edit
    ? el("p", { class: "muted" }, `${existing.label} · ${existing.email} (서비스와 이메일·ID는 바꿀 수 없습니다)`)
    : el(
        "fieldset",
        { class: "preset-choice" },
        el("legend", {}, "메일 서비스"),
        el(
          "div",
          { class: "preset-options" },
          [...presets, { id: "custom", label: "직접 입력" }].map((p, i) =>
            el("label", {}, el("input", { type: "radio", name: "preset", value: p.id, checked: i === 0 }), p.label),
          ),
        ),
      );
  const pw = el("input", { id: "acct-password", type: "password", autocomplete: "new-password", spellcheck: "false", ...(edit ? { placeholder: "바꾸지 않으려면 비워 두세요" } : { required: true }) });
  const reveal = el("button", { type: "button", class: "secondary", "aria-pressed": "false", "aria-controls": "acct-password" }, "보기");
  reveal.addEventListener("click", () => {
    const show = pw.type === "password";
    pw.type = show ? "text" : "password";
    reveal.setAttribute("aria-pressed", String(show));
    reveal.textContent = show ? "숨기기" : "보기";
  });
  const servers = el(
    "details",
    { class: "servers", id: "acct-servers" },
    el("summary", {}, "서버 설정"),
    serverRow("imap", existing?.imap),
    serverRow("smtp", existing?.smtp),
    el(
      "label",
      { class: "check-row" },
      el("input", { type: "checkbox", id: "acct-private", checked: !!existing?.allowPrivateHost }),
      el("span", {}, "내부망 서버 허용", el("span", { class: "muted block" }, "이 PC나 집·회사 내부망(사설 IP)의 메일 서버에 연결합니다. 사내 메일 서버가 아니면 켜지 마세요.")),
    ),
  );
  put(
    $("account-edit-body"),
    chooser,
    el("p", { id: "acct-help", class: "muted help-text" }),
    el("p", { id: "acct-caution", class: "warn", hidden: true }),
    el(
      "div",
      { class: "form-grid" },
      field("이메일 주소", el("input", { id: "acct-email", type: "email", required: true, autocomplete: "off", spellcheck: "false", value: existing?.email ?? "", disabled: edit }), null, "wide"),
      field("로그인 아이디", el("input", { id: "acct-login", required: true, autocomplete: "off", spellcheck: "false", value: existing?.login ?? "" }), "서비스에 따라 이메일 전체 또는 @ 앞 아이디"),
      el("label", { class: "field" }, el("span", {}, "앱 비밀번호"), el("div", { class: "pw-row" }, pw, reveal), el("span", { class: "hint muted" }, "일반 로그인 비밀번호가 아니라 메일 서비스에서 만든 앱 비밀번호")),
      field("계정 ID", el("input", { id: "acct-id", required: true, autocomplete: "off", spellcheck: "false", pattern: "[a-z][a-z0-9]{1,19}", maxlength: "20", value: existing?.id ?? "", disabled: edit }), "영문 소문자로 시작, 소문자·숫자 2~20자. 만든 뒤 바꿀 수 없음"),
      field("별칭 (선택)", el("input", { id: "acct-alias", maxlength: "40", autocomplete: "off", value: existing?.alias ?? "" }), "Claude에게 이 이름으로 계정을 말할 수 있음"),
      el("div", { class: "wide", id: "acct-trash-wrap", hidden: !existing?.folders?.trash }, field("휴지통 폴더", el("select", { id: "acct-trash" }, existing?.folders?.trash ? el("option", { value: existing.folders.trash }, existing.folders.trash) : null), "서버가 휴지통을 알려 주지 않아 직접 고릅니다. 고르기 전에는 휴지통 보내기를 하지 않습니다.")),
    ),
    servers,
    el("ol", { id: "acct-steps", class: "check-steps", "aria-live": "polite", "aria-label": "연결 테스트 결과" }),
    el("p", { id: "acct-error", class: "form-error", role: "alert" }),
  );
  if (edit) {
    $("imap-security").value = existing.imap.security;
    $("smtp-security").value = existing.smtp.security;
    applyPresetHelp(existing.preset);
  } else applyPreset(presets[0]?.id ?? "custom");
  admin.baseKey = edit ? connKey(formValues()) : "";
  admin.baseAll = edit ? JSON.stringify(formValues()) : "";
  updateSaveState();
  openModal($("account-edit"));
  (edit ? $("acct-password") : $("account-edit-body").querySelector("input[name=preset]:checked"))?.focus();
}

function currentPreset() {
  return admin.editing?.preset ?? $("account-edit-body").querySelector("input[name=preset]:checked")?.value ?? "custom";
}

function applyPresetHelp(id) {
  const p = admin.presets.find((x) => x.id === id);
  $("acct-help").textContent = p ? p.help : "메일 서비스의 IMAP·SMTP 서버 주소와 포트, 보안 방식을 서비스 안내에서 확인해 넣으세요. 암호화 없는 연결은 지원하지 않습니다.";
  const c = $("acct-caution");
  c.textContent = p?.caution ?? "";
  c.hidden = !p?.caution;
}

async function applyPreset(id) {
  const p = admin.presets.find((x) => x.id === id);
  applyPresetHelp(id);
  for (const kind of ["imap", "smtp"]) {
    $(`${kind}-host`).value = p ? p[kind].host : "";
    $(`${kind}-port`).value = p ? p[kind].port : kind === "imap" ? 993 : 465;
    $(`${kind}-security`).value = p ? p[kind].security : "tls";
  }
  $("acct-servers").open = !p; // 직접 입력이면 서버 칸을 펼쳐 둠
  fillLogin();
  await suggestAccountId();
  invalidate();
}

// ID를 직접 고치지 않았으면 제안을 받아 채움. 같은 이메일로 지웠던 계정이 있으면 서버가 그 ID를 다시 제안합니다
async function suggestAccountId() {
  if (admin.editing || admin.touched.has("acct-id")) return;
  const email = $("acct-email").value.trim();
  const q = `preset=${encodeURIComponent(currentPreset())}${email ? `&email=${encodeURIComponent(email)}` : ""}`;
  try {
    $("acct-id").value = (await api(`/api/accounts/suggest-id?${q}`)).id;
  } catch {
    /* 제안을 못 받으면 그대로 둠 */
  }
}

function fillLogin() {
  if (admin.editing || admin.touched.has("acct-login")) return;
  const p = admin.presets.find((x) => x.id === currentPreset());
  const email = $("acct-email").value.trim();
  $("acct-login").value = p?.login === "localpart" ? email.split("@")[0] : email;
}

function formValues() {
  const v = (id) => $(id).value.trim();
  const server = (k) => ({ host: v(`${k}-host`), port: Number(v(`${k}-port`)), security: $(`${k}-security`).value });
  const trash = $("acct-trash-wrap").hidden ? "" : $("acct-trash").value;
  return {
    ...(admin.editing ? { id: admin.editing.id } : { id: v("acct-id") }),
    preset: currentPreset(),
    email: admin.editing?.email ?? v("acct-email"),
    login: v("acct-login"),
    password: $("acct-password").value,
    imap: server("imap"),
    smtp: server("smtp"),
    alias: v("acct-alias"),
    allowPrivateHost: $("acct-private").checked,
    ...(trash ? { folders: { trash } } : {}),
  };
}
/** 연결에 관한 값 (바뀌면 다시 시험해야 저장) */
const connKey = (x) => JSON.stringify([x.preset, x.email, x.login, x.password, x.imap, x.smtp, x.allowPrivateHost, x.folders?.trash ?? ""]);

function invalidate() {
  const key = connKey(formValues());
  if (admin.lastCheck && key !== admin.testedKey) {
    admin.lastCheck = null;
    put($("acct-steps"), el("li", { class: "muted" }, "설정이 바뀌어 연결 테스트를 다시 해야 저장할 수 있습니다."));
  }
  updateSaveState();
}

function updateSaveState() {
  const x = formValues();
  const key = connKey(x);
  const tested = admin.lastCheck?.ok && key === admin.testedKey;
  // 수정: 바뀐 것이 없으면 저장할 것도 없음. 연결에 관한 칸이 그대로면 시험 없이 저장 (별칭 등)
  const changed = !admin.editing || JSON.stringify(x) !== admin.baseAll;
  const unchangedConn = !!admin.editing && key === admin.baseKey;
  $("account-save").disabled = !(changed && (unchangedConn || tested));
}

function renderSteps(steps) {
  put(
    $("acct-steps"),
    steps.map((s) =>
      el(
        "li",
        { class: `step step-${s.status}` },
        el("span", { class: "step-icon", "aria-hidden": "true" }, STEP_ICON[s.status]),
        el("span", { class: "step-label" }, STEP_LABELS[s.id]),
        el("span", { class: "step-state" }, STEP_TEXT[s.status]),
        s.message ? el("p", { class: "step-msg" }, s.message) : null,
      ),
    ),
  );
}

/** 입력 칸 기본 검사 (서버도 다시 검사) */
function formProblem(x) {
  if (!admin.editing && !/^[a-z][a-z0-9]{1,19}$/.test(x.id)) return ["acct-id", "계정 ID는 영문 소문자로 시작하고 소문자·숫자 2~20자입니다."];
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x.email)) return ["acct-email", "이메일 주소를 확인해 주세요."];
  if (!x.login) return ["acct-login", "로그인 아이디를 넣어 주세요."];
  if (!admin.editing && !x.password) return ["acct-password", "앱 비밀번호를 넣어 주세요."];
  for (const k of ["imap", "smtp"]) {
    if (!x[k].host) return [`${k}-host`, "서버 주소를 넣어 주세요."];
    if (!(x[k].port >= 1 && x[k].port <= 65535)) return [`${k}-port`, "포트는 1~65535 숫자입니다."];
  }
  return null;
}
function showProblem(p) {
  $("acct-error").textContent = p ? p[1] : "";
  for (const i of $("account-edit-body").querySelectorAll("[aria-invalid]")) i.removeAttribute("aria-invalid");
  if (!p) return false;
  const input = $(p[0]);
  if (input.closest("details")) input.closest("details").open = true;
  input.setAttribute("aria-invalid", "true");
  input.focus();
  return true;
}

async function testAccount() {
  const x = formValues();
  if (showProblem(formProblem(x))) return;
  const body = { ...x };
  if (!body.password) delete body.password; // 수정할 때 비우면 저장된 비밀번호로 시험
  if (!body.alias) delete body.alias;
  renderSteps(Object.keys(STEP_LABELS).map((id) => ({ id, status: "run" })));
  const r = await api("/api/accounts/test", body);
  admin.lastCheck = r;
  admin.testedKey = connKey(x);
  renderSteps(r.steps);
  $("acct-steps").scrollIntoView({ block: "nearest" });
  if (r.privateHost) {
    $("acct-servers").open = true;
    $("acct-private").focus();
  }
  if (r.folders?.length && !r.trash) {
    $("acct-trash-wrap").hidden = false;
    const sel = $("acct-trash");
    put(sel, el("option", { value: "" }, "고르세요"), r.folders.map((f) => el("option", { value: f }, f)));
    if (r.trashCandidate) sel.value = r.trashCandidate;
    $("acct-error").textContent = r.trashCandidate ? `휴지통 후보 "${r.trashCandidate}"를 골라 두었습니다. 맞으면 연결 테스트를 한 번 더 눌러 주세요.` : "휴지통으로 쓸 폴더를 고른 뒤 연결 테스트를 한 번 더 눌러 주세요.";
  } else $("acct-error").textContent = r.ok ? "" : "실패한 단계를 고친 뒤 다시 시험해 주세요.";
  updateSaveState();
}

async function saveAccount() {
  const x = formValues();
  if (showProblem(formProblem(x))) return;
  if (admin.editing) {
    const a = admin.editing;
    const patch = { id: a.id };
    if (x.login !== a.login) patch.login = x.login;
    if (x.password) patch.password = x.password;
    if (JSON.stringify(x.imap) !== JSON.stringify(a.imap)) patch.imap = x.imap;
    if (JSON.stringify(x.smtp) !== JSON.stringify(a.smtp)) patch.smtp = x.smtp;
    if (x.allowPrivateHost !== !!a.allowPrivateHost) patch.allowPrivateHost = x.allowPrivateHost;
    if ((x.folders?.trash ?? "") !== (a.folders?.trash ?? "")) patch.folders = x.folders ?? null;
    if (x.alias !== (a.alias ?? "")) patch.alias = x.alias || null;
    if (Object.keys(patch).length === 1) return void $("account-edit").close("cancel");
    await api("/api/accounts/update", patch);
    toast(`${a.id} 계정 설정을 저장했습니다.`);
  } else {
    const body = { ...x };
    if (!body.alias) delete body.alias;
    await api("/api/accounts/add", body);
    toast(`${x.id} 계정을 추가했습니다. 메일 목록을 불러오는 중입니다.`, { ms: 8000 });
  }
  $("acct-password").value = "";
  $("account-edit").close("saved");
  await refreshAccountsEverywhere();
}

function initAccountAdmin() {
  $("account-add").addEventListener("click", () => openAccountEdit());
  $("account-edit-cancel").addEventListener("click", () => $("account-edit").close("cancel"));
  $("account-test").addEventListener("click", (e) => guard(e.currentTarget, testAccount));
  const form = $("account-edit-form");
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    if (!$("account-save").disabled) guard($("account-save"), saveAccount);
  });
  form.addEventListener("input", (e) => {
    const t = e.target;
    if (!(t instanceof HTMLElement)) return;
    if (t.id) admin.touched.add(t.id);
    if (t.id === "acct-email") fillLogin();
    invalidate();
  });
  form.addEventListener("change", (e) => {
    const t = e.target;
    if (t instanceof HTMLInputElement && t.name === "preset") void applyPreset(t.value);
    else if (t instanceof HTMLElement && t.id === "acct-email") void suggestAccountId().then(invalidate);
    else invalidate();
  });
  // 닫으면 비밀번호 칸을 비움 (다음에 열 때 남지 않게)
  $("account-edit").addEventListener("close", () => {
    const pw = document.getElementById("acct-password");
    if (pw) pw.value = "";
  });
}

// ───────────── 시작 ─────────────

async function main() {
  for (const b of document.querySelectorAll("#tabs button[data-tab]")) b.addEventListener("click", () => showTab(b.dataset.tab));
  document.addEventListener("click", (e) => {
    const tools = document.getElementById("tools");
    if (tools.open && !tools.contains(e.target)) tools.open = false;
  });
  document.addEventListener("keydown", onKey);
  document.getElementById("help-open").addEventListener("click", openHelp);
  for (const b of document.querySelectorAll("[data-theme-choice]")) b.addEventListener("click", () => setTheme(b.dataset.themeChoice));
  setTheme(recall(THEME_KEY) ?? "auto", { save: false });
  document.getElementById("open-account-settings").addEventListener("click", openAccountSettings);
  initAccountAdmin();
  document.addEventListener("pointerdown", (e) => {
    if (!(e.target instanceof Element && e.target.closest(".color-pick"))) closeColorPickers();
  });
  document.getElementById("account-settings").addEventListener("cancel", (e) => {
    // Esc가 열린 색 목록을 닫는 데 쓰였으면 설정 창은 그대로 둡니다 (브라우저가 keydown 전에 cancel을 보낼 때 대비)
    if (document.querySelector(".color-pick.open")) {
      e.preventDefault();
      closeColorPickers();
    }
  });
  document.getElementById("account-settings").addEventListener("close", (e) => {
    if (e.currentTarget.returnValue === "save") guard(null, saveAccountSettings);
  });
  const t = document.getElementById("toast");
  t.addEventListener("mouseenter", () => clearTimeout(toastState.timer));
  t.addEventListener("mouseleave", () => {
    if (toastState.ms) toastState.timer = setTimeout(hideToast, 4000);
  });
  t.addEventListener("focusin", () => clearTimeout(toastState.timer));
  const savedSize = Number(recall(PAGE_KEY));
  if (PAGE_SIZES.includes(savedSize)) list.pageSize = savedSize;
  try {
    state.accounts = (await api("/api/accounts")).accounts;
    await loadDisplay();
  } catch (e) {
    toast(e.message, { sticky: true });
    return;
  }
  buildSearchForm();
  statsForm();
  showTab(location.hash.slice(1) || "mail");
  initSideCollapsed();
  watchLayout();
  document.getElementById("cache-sync").addEventListener("click", () => void syncNow());
  void pollCacheStatus();
  renderSkeleton();
  // 목록과 폴더 수(STATUS)를 함께 읽습니다. 폴더 수는 폴더가 많으면 조금 걸립니다.
  await Promise.all([go({ account: "", folder: "INBOX" }).catch((e) => toast(e.message)), loadSidebar()]);
}

main();
