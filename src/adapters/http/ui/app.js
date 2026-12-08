// Mailfold 웹 UI. 빌드 없이 쓰는 순수 JS입니다. 모든 화면 글자는 textContent로 넣어 메일 내용이 HTML로 해석되지 않게 합니다.

const ACTIONS = {
  mark_read: "읽음 처리",
  mark_unread: "안 읽음 처리",
  flag: "별표",
  unflag: "별표 해제",
  archive: "보관",
  move: "폴더로 이동",
  trash: "휴지통으로",
  restore: "휴지통에서 복원",
};
const REASONS = {
  flagged: "별표",
  important: "Gmail 중요",
  recent: "최근 7일",
  duplicate: "Gmail 같은 메일(다른 label 사본)",
  notInInbox: "받은편지함 밖 (Gmail 보관 대상 아님)",
  alreadyThere: "이미 그 폴더",
  missing: "이미 없어진 메일",
};
const STATUS = { running: "실행 중", done: "완료", partial: "일부 실패", failed: "실패" };
/** 네이버는 IMAP에 폴더마다 최신 5,000통만 보입니다 (docs/architecture.md §6.3). */
const IMAP_VISIBLE_LIMIT = 5000;
const PAGE = 50;

const state = { accounts: [], folders: {}, open: new Set(), partial: [], foldersLoaded: false, stale: false, sideCollapsed: false };
const SIDE_KEY = "mailfold.sidebarCollapsed";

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
  const r = await fetch(path, init);
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = data.error ?? {};
    throw new Error(`${e.message ?? `오류 (${r.status})`}${e.hint ? ` ${e.hint}` : ""}`);
  }
  return data;
}

let toastTimer;
function toast(msg) {
  const t = document.getElementById("toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("show"), 5000);
}

/** 확인 창. lines는 문자열 배열 (첫 줄은 굵게, 나머지는 문단). */
function confirmDialog(lines, okLabel = "실행", danger = true) {
  const d = document.getElementById("confirm");
  put(document.getElementById("confirm-text"), [lines].flat().map((l, i) => el(i === 0 ? "strong" : "p", {}, l)));
  const ok = document.getElementById("confirm-ok");
  ok.textContent = okLabel;
  ok.className = danger ? "danger" : "";
  d.showModal();
  return new Promise((resolve) => d.addEventListener("close", () => resolve(d.returnValue === "ok"), { once: true }));
}

const fmtDate = (iso) => new Date(iso).toLocaleString("ko-KR", { year: "2-digit", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
const fmtBytes = (n) => (n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(1)}MB` : `${Math.max(1, Math.round(n / 1024))}KB`);
const fmtNum = (n) => (n ?? 0).toLocaleString("ko-KR");
const fromText = (f) => (f.name ? `${f.name} <${f.address}>` : f.address);
const accountInfo = (id) => state.accounts.find((a) => a.id === id) ?? { id };
const accountName = (id) => accountInfo(id).alias || id;
const isNaver = (id) => accountInfo(id).provider === "naver";

async function guard(btn, fn) {
  if (btn) btn.disabled = true;
  try {
    return await fn();
  } catch (e) {
    toast(e.message);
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
const ROLE_LABELS = { inbox: "받은편지함", sent: "보낸편지함", drafts: "임시보관함", trash: "휴지통", junk: "스팸", archive: "보관함", all: "전체보관함", flagged: "별표", important: "중요" };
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
  if (name === "mail" && state.stale) {
    state.stale = false;
    refresh().catch((e) => toast(e.message));
  }
  history.replaceState(null, "", name === "mail" ? location.pathname : `#${name}`);
}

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

function sideItem({ account, folder, label, sub, f, extraClass = "" }) {
  const current = view.account === account && view.folder === folder;
  return el(
    "button",
    { class: `side-item ${extraClass}`, "aria-current": current ? "true" : null, title: sub ?? label, onclick: () => go({ account, folder }) },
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
    { class: "side-mini", "aria-current": current ? "true" : null, "aria-label": spoken, title: spoken, onclick: () => go({ account, folder: "INBOX" }) },
    el("span", { class: "mini-name" }, label),
    counts(f),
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
  btn.querySelector(".side-collapse-text").textContent = on ? "" : "접기";
  if (save) {
    try {
      localStorage.setItem(SIDE_KEY, on ? "1" : "0");
    } catch {
      /* 저장할 수 없으면 이번만 */
    }
  }
  renderSidebar();
}

function initSideCollapsed() {
  let saved = null;
  try {
    saved = localStorage.getItem(SIDE_KEY);
  } catch {
    /* 읽을 수 없으면 기본값 */
  }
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
    sideItem({ account: "", folder: "INBOX", label: "전체 받은편지함", sub: `계정 ${state.accounts.length}개`, f: sum, extraClass: "all" }),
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
          onclick: () => {
            if (open) state.open.delete(a.id);
            else state.open.add(a.id);
            renderSidebar();
          },
        },
        "›",
      );
      return el(
        "div",
        { class: "side-account" },
        el("div", { class: "side-row" }, toggle, sideItem({ account: a.id, folder: "INBOX", label: accountName(a.id), sub: a.email || a.id, f: inboxOf(a.id) })),
        open
          ? el(
              "ul",
              { class: "side-folders" },
              folders
                ? folders
                    .filter((f) => !isInbox(a.id, f.path))
                    .map((f) => el("li", {}, sideItem({ account: a.id, folder: f.path, label: folderLabel(a.id, f.path), sub: f.path, f, extraClass: "sub" }), naverNote(a.id, f)))
                : el("li", { class: "muted" }, state.foldersLoaded ? "폴더를 불러오지 못했습니다." : "불러오는 중…"),
              el("li", {}, sideItem({ account: a.id, folder: "", label: "모든 폴더", sub: "휴지통·스팸 제외 (Gmail은 전체보관함)", extraClass: "sub" })),
            )
          : null,
      );
    }),
    ...state.partial.map((p) => el("div", { class: "warn" }, `${p.account}: ${p.error}`)),
  );
  if (focused) side.querySelector(`[data-toggle-for="${CSS.escape(focused)}"]`)?.focus();
}

async function loadSidebar() {
  try {
    const r = await api("/api/folders");
    for (const a of r.accounts) state.folders[a.account] = a.folders;
    state.partial = r.partial ?? [];
  } catch (e) {
    toast(e.message);
  }
  state.foldersLoaded = true;
  renderSidebar();
}

// ───────────── 검색 조건 ─────────────

const form = {};

function buildSearchForm() {
  const f = document.getElementById("search-form");
  form.from = el("input", { name: "from", placeholder: "보낸 사람 (이름·주소 일부)", "aria-label": "보낸 사람" });
  form.subject = el("input", { name: "subject", placeholder: "제목 일부", "aria-label": "제목" });
  form.account = el("select", { name: "account" }, el("option", { value: "" }, "모든 계정"), state.accounts.map((a) => el("option", { value: a.id }, a.alias ? `${a.alias} (${a.id})` : a.id)));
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
      opts.push(el("option", { value: f.path }, folderLabel(accountId, f.path) === f.path ? f.path : `${folderLabel(accountId, f.path)} (${f.path})`));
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

/** 보는 곳(계정·폴더)을 바꾸고 지금 검색 조건으로 목록을 새로 읽습니다. */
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
  document.getElementById("detail").hidden = true;
  document.getElementById("job-status").hidden = true;
  await runSearch(false);
}

function viewTitle() {
  const where = view.account ? `${accountName(view.account)} · ${view.folder ? folderLabel(view.account, view.folder) : "모든 폴더"}` : view.folder ? "전체 받은편지함" : "모든 계정 · 모든 폴더";
  return hasCriteria() ? `${where} · 검색 결과` : where;
}

// ───────────── 목록, 선택, 본문 ─────────────

const list = { filter: {}, cursor: undefined, items: new Map(), selected: new Set() };

async function runSearch(append) {
  if (!append) {
    list.filter = currentFilter();
    list.cursor = undefined;
    list.items.clear();
    list.selected.clear();
    put(document.getElementById("results"));
    document.getElementById("search-summary").textContent = "불러오는 중…";
    renderBulkbar();
  }
  const r = await api("/api/search", { filter: list.filter, limit: PAGE, ...(append && list.cursor ? { cursor: list.cursor } : {}) });
  list.cursor = r.nextCursor;
  const ul = document.getElementById("results");
  for (const m of r.items) {
    if (list.items.has(m.id)) continue;
    list.items.set(m.id, m);
    ul.append(messageRow(m));
  }
  if (!list.items.size) put(ul, el("li", { class: "plain muted" }, "메일이 없습니다."));
  const notes = [...(r.notes ?? []), ...(r.partial ?? []).map((p) => `${p.account}: ${p.error}`)];
  document.getElementById("search-summary").textContent = `${fmtNum(r.total)}통 중 ${fmtNum(list.items.size)}통 표시 (최신순)${notes.length ? ` · ${notes.join(" / ")}` : ""}`;
  document.getElementById("more").hidden = !r.nextCursor;
  renderBulkbar();
}

function messageRow(m) {
  const box = el("input", { type: "checkbox", class: "pick", "aria-label": "선택" });
  box.addEventListener("click", (e) => e.stopPropagation());
  box.addEventListener("change", () => {
    if (box.checked) list.selected.add(m.id);
    else list.selected.delete(m.id);
    box.closest("li").classList.toggle("picked", box.checked);
    renderBulkbar();
  });
  return el(
    "li",
    { class: `msg${m.unread ? " unread" : ""}`, "data-id": m.id, onclick: (e) => openMessage(m.id, e.currentTarget) },
    box,
    el("span", { class: "from" }, m.flagged ? el("span", { class: "star" }, "★ ") : null, fromText(m.from)),
    el("span", { class: "when" }, fmtDate(m.date)),
    el("span", { class: "subject" }, m.subject || "(제목 없음)"),
    el("span", { class: "meta" }, el("span", { class: "acct" }, accountName(m.account)), ` ${folderLabel(m.account, m.folder)} · ${fmtBytes(m.size)}`),
  );
}

function setAll(on) {
  for (const li of document.querySelectorAll("#results li.msg")) {
    if (on) list.selected.add(li.dataset.id);
    else list.selected.delete(li.dataset.id);
    li.querySelector("input.pick").checked = on;
    li.classList.toggle("picked", on);
  }
  renderBulkbar();
}

const selectedMessages = () => [...list.selected].map((id) => list.items.get(id)).filter(Boolean);

let bulkbarSeq = 0;
async function renderBulkbar() {
  const seq = ++bulkbarSeq;
  const bar = document.getElementById("bulkbar");
  const n = list.selected.size;
  const shown = list.items.size;
  const all = el("input", { type: "checkbox", "aria-label": "보이는 메일 모두 선택", checked: shown > 0 && n === shown, disabled: shown === 0 });
  all.indeterminate = n > 0 && n < shown;
  all.addEventListener("change", () => setAll(all.checked));
  const head = el("label", { class: "check" }, all, n ? `${fmtNum(n)}통 선택` : "전체 선택");
  if (!n) return put(bar, head);

  const picked = selectedMessages();
  const accts = [...new Set(picked.map((m) => m.account))];
  // 이동할 폴더: 고른 메일의 모든 계정에 같은 이름으로 있는 폴더 (휴지통 제외)
  const lists = await Promise.all(accts.map((a) => foldersOf(a).catch(() => [])));
  if (seq !== bulkbarSeq) return; // 그 사이 선택이 바뀜
  const common = lists.length ? lists[0].filter((f) => f.role !== "trash" && lists.every((l) => l.some((g) => g.path === f.path && g.role !== "trash"))).map((f) => f.path) : [];
  const dest = el("select", { "aria-label": "옮길 폴더", disabled: !common.length }, common.length ? common.map((p) => el("option", { value: p }, p)) : el("option", { value: "" }, "공통 폴더 없음"));
  const allTrash = picked.length > 0 && picked.every((m) => folderOf(m.account, m.folder)?.role === "trash");
  const btn = (action, label, cls = "secondary") => el("button", { class: cls, onclick: (e) => batch(e.currentTarget, action) }, label);
  put(
    bar,
    head,
    el(
      "div",
      { class: "actions" },
      allTrash
        ? btn("restore", "복원 (받은편지함으로)", "")
        : [
            btn("mark_read", "읽음"),
            btn("mark_unread", "안 읽음"),
            btn("flag", "☆ 별표"),
            btn("unflag", "별표 해제"),
            btn("archive", "보관"),
            el("span", { class: "group" }, dest, el("button", { class: "secondary", disabled: !common.length, onclick: (e) => batch(e.currentTarget, "move", dest.value) }, "이동")),
            btn("trash", "휴지통", "danger"),
          ],
      el("button", { class: "plain-link", onclick: () => setAll(false) }, "선택 해제"),
    ),
  );
}

/**
 * 선택한 메일 일괄 처리. 서버가 계획(plan)을 만들고(메일은 그대로), 확인 창에서 실행을 누르면 적용합니다.
 * 내부는 MCP plan_bulk_action/apply_plan과 같은 core(BulkService)라서 작업 기록에서 되돌릴 수 있습니다.
 */
async function batch(btn, action, destination) {
  const ids = [...list.selected];
  if (!ids.length) return;
  await guard(btn, async () => {
    const p = await api("/api/plan-ids", { ids, action, ...(destination ? { destination } : {}) });
    const excluded = Object.entries(p.excluded.reasons).map(([k, n]) => `${REASONS[k] ?? k} ${n}통`);
    if (p.totals.messages === 0) {
      toast(`처리할 메일이 없습니다${excluded.length ? ` (${excluded.join(", ")})` : ""}.`);
      return;
    }
    const byAccount = Object.entries(p.totals.byAccount).map(([a, n]) => `${accountName(a)} ${fmtNum(n)}통`).join(", ");
    const ok = await confirmDialog(
      [
        `${fmtNum(p.totals.messages)}통 ${ACTIONS[action]}${p.destination ? ` (→ ${p.destination})` : ""}`,
        `계정: ${byAccount}`,
        excluded.length ? `제외: ${excluded.join(", ")}` : null,
        ...(p.warnings ?? []),
        ...(p.partial ?? []).map((w) => `${w.account}: ${w.error}`),
        "실행한 뒤 작업 기록에서 되돌릴 수 있습니다. 영구 삭제는 하지 않습니다.",
      ].filter(Boolean),
      ACTIONS[action],
      action === "trash",
    );
    if (!ok) return;
    let job = await api("/api/apply", { planId: p.planId, fingerprint: p.fingerprint });
    const status = document.getElementById("job-status");
    status.hidden = false;
    for (;;) {
      renderJob(status, job, false);
      if (job.status !== "running") break;
      await new Promise((r) => setTimeout(r, 1500));
      job = await api(`/api/job?id=${encodeURIComponent(job.jobId)}`);
    }
    toast(`${ACTIONS[action]} ${STATUS[job.status]}: ${fmtNum(job.progress.done)}통 · 작업 기록에서 되돌릴 수 있습니다`);
    await refresh();
  });
}

/** 메일을 바꾼 뒤 목록과 폴더 수를 다시 읽습니다. */
async function refresh() {
  state.folders = {};
  await Promise.all([runSearch(false), loadSidebar()]);
}

async function openMessage(id, row) {
  for (const r of document.querySelectorAll("#results li.selected")) r.classList.remove("selected");
  row?.classList.add("selected");
  const box = document.getElementById("detail");
  box.hidden = false;
  put(box, el("p", { class: "muted" }, "불러오는 중…"));
  if (matchMedia("(max-width: 1100px)").matches) box.scrollIntoView({ block: "start" }); // 좁은 화면에서는 목록 아래에 있음
  try {
    const m = await api(`/api/message?id=${encodeURIComponent(id)}`);
    const all = await foldersOf(m.account);
    const inTrash = all.find((f) => f.path === m.folder)?.role === "trash";
    const folders = all.filter((f) => f.path !== m.folder && f.role !== "trash");
    const dest = el("select", { "aria-label": "옮길 폴더" }, folders.map((f) => el("option", { value: f.path }, f.path)));
    const act = (action, extra = {}) => async (e) => {
      if (action === "trash" && !(await confirmDialog([`"${m.subject || "(제목 없음)"}" 메일을 휴지통으로 옮길까요?`, "영구 삭제는 하지 않습니다. 작업 기록에서 되돌릴 수 있습니다."], "휴지통으로"))) return;
      await guard(e.currentTarget, async () => {
        const r = await api("/api/update", { ids: [id], action, ...extra });
        if (r.ok === 0) throw new Error(r.failed[0]?.error ?? "처리하지 못했습니다.");
        toast(`${ACTIONS[action]} 완료${r.notes?.length ? ` · ${r.notes.join(" ")}` : ""}`);
        const next = r.moved?.[0]?.newId ?? (r.moved ? undefined : id);
        await refresh();
        const row2 = next && document.querySelector(`#results li[data-id="${CSS.escape(next)}"]`);
        if (row2) openMessage(next, row2);
        else box.hidden = true;
      });
    };
    put(
      box,
      el("button", { class: "plain-link close", onclick: () => (box.hidden = true), "aria-label": "본문 닫기" }, "닫기 ✕"),
      el("h2", {}, m.subject || "(제목 없음)"),
      el("div", { class: "muted" }, m.to?.length ? `${fromText(m.from)} → ${m.to.map(fromText).join(", ")}` : fromText(m.from)),
      el("div", { class: "muted" }, `${accountName(m.account)} · ${folderLabel(m.account, m.folder)} · ${fmtDate(m.date)} · ${fmtBytes(m.size)}`),
      el(
        "div",
        { class: "actions" },
        inTrash
          ? el("button", { onclick: act("restore") }, "복원 (받은편지함으로)")
          : [
              m.unread ? el("button", { onclick: act("mark_read") }, "읽음") : el("button", { class: "secondary", onclick: act("mark_unread") }, "안 읽음"),
              m.flagged ? el("button", { class: "secondary", onclick: act("unflag") }, "별표 해제") : el("button", { class: "secondary", onclick: act("flag") }, "☆ 별표"),
              el("button", { class: "secondary", onclick: act("archive") }, "보관"),
              el("span", { class: "group" }, dest, el("button", { class: "secondary", onclick: (e) => act("move", { destination: dest.value })(e) }, "이동")),
              el("button", { class: "danger", onclick: act("trash") }, "휴지통"),
            ],
      ),
      m.attachments?.length ? el("div", { class: "muted" }, `첨부: ${m.attachments.map((a) => `${a.filename} (${fmtBytes(a.size)})`).join(", ")}`) : null,
      el("pre", {}, m.text || "(본문 없음)"),
      m.truncated ? el("div", { class: "muted" }, "본문이 길어 앞부분만 보여 줍니다.") : null,
    );
  } catch (e) {
    put(box, el("p", { class: "warn" }, e.message));
  }
}

// ───────────── 통계 (도구 메뉴) ─────────────

function statsForm() {
  const f = document.getElementById("stats-form");
  const account = el("select", { name: "account" }, el("option", { value: "" }, "모든 계정"), state.accounts.map((a) => el("option", { value: a.id }, a.alias ? `${a.alias} (${a.id})` : a.id)));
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
  const r = await api("/api/stats", { filter, groupBy, top: 30 });
  const table = document.getElementById("stats-table");
  table.hidden = false;
  table.tBodies[0].replaceChildren(
    ...r.groups.map((g) =>
      el("tr", {}, el("td", { title: g.key }, g.label ? `${g.label} <${g.key}>` : g.key), el("td", { class: "num" }, g.messages), el("td", { class: "num" }, g.unread ?? ""), el("td", { class: "num" }, fmtBytes(g.bytes)), el("td", {}, g.latest ? fmtDate(g.latest) : "")),
    ),
  );
  const notes = [...(r.notes ?? []), ...(r.partial ?? []).map((p) => `${p.account}: ${p.error}`)];
  document.getElementById("stats-summary").textContent = `총 ${r.total.messages}통 · ${fmtBytes(r.total.bytes)} · ${r.tookMs}ms${notes.length ? ` · ${notes.join(" / ")}` : ""}`;
}

// ───────────── 작업 기록 ─────────────

function renderJob(view, j, withUndo) {
  const p = j.progress;
  const undo =
    withUndo && j.kind === "apply" && j.status !== "running" && !j.undoneBy
      ? el(
          "button",
          {
            class: "secondary",
            onclick: async (e) => {
              if (!(await confirmDialog([`이 작업(${ACTIONS[j.action] ?? j.action} ${p.done}통)을 되돌릴까요?`, "휴지통으로 옮긴 메일은 받은편지함으로 돌아갑니다."], "되돌리기", false))) return;
              await guard(e.currentTarget, async () => {
                const u = await api("/api/undo", { jobId: j.jobId });
                j.undoneBy = u.jobId;
                renderJob(view, j, true);
                const sub = el("div", { class: "panel" });
                view.append(sub);
                let cur = u;
                for (;;) {
                  renderJob(sub, cur, false);
                  if (cur.status !== "running") break;
                  await new Promise((r) => setTimeout(r, 1500));
                  cur = await api(`/api/job?id=${encodeURIComponent(cur.jobId)}`);
                }
                toast(`되돌리기 ${STATUS[cur.status]}: ${cur.progress.done}통`);
                state.stale = true; // 메일 화면으로 돌아가면 다시 읽음
              });
            },
          },
          "되돌리기",
        )
      : null;
  put(
    view,
    el("div", {}, el("strong", {}, j.kind === "undo" ? `되돌리기 (${j.undoOf})` : `${ACTIONS[j.action] ?? j.action}`), " ", el("span", { class: `status-${j.status}` }, STATUS[j.status] ?? j.status), el("span", { class: "muted" }, ` · ${fmtDate(j.startedAt)} · ${j.jobId}`)),
    el("progress", { max: String(Math.max(1, p.total)), value: String(p.done + p.skipped + p.failed) }),
    el("div", { class: "muted" }, `처리 ${p.done} · 건너뜀 ${p.skipped} · 실패 ${p.failed} / 전체 ${p.total}${j.undoneBy ? ` · 되돌림 (${j.undoneBy})` : ""}`),
    ...(j.notes ?? []).map((n) => el("div", { class: "muted" }, n)),
    ...(j.errors ?? []).map((e) => el("div", { class: "warn" }, `${e.account} ${e.folder}: ${e.message} (${e.count}통)`)),
    j.unrecoverable?.length
      ? el("div", { class: "warn" }, `Mailfold로 꺼낼 수 없게 된 메일 ${j.unrecoverable.length}통 (메일 웹에서 복원): `, j.unrecoverable.slice(0, 10).map((m) => `${m.account} "${m.subject}"`).join(", "))
      : null,
    undo ? el("div", { class: "actions" }, undo) : null,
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
            renderJob(li, j, true);
            return li;
          })
        : [el("li", { class: "plain muted" }, "아직 실행한 작업이 없습니다.")]),
    );
  } catch (e) {
    toast(e.message);
  }
}

// ───────────── 시작 ─────────────

async function main() {
  for (const b of document.querySelectorAll("#tabs button[data-tab]")) b.addEventListener("click", () => showTab(b.dataset.tab));
  document.addEventListener("click", (e) => {
    const tools = document.getElementById("tools");
    if (tools.open && !tools.contains(e.target)) tools.open = false;
  });
  try {
    state.accounts = (await api("/api/accounts")).accounts;
  } catch (e) {
    toast(e.message);
    return;
  }
  buildSearchForm();
  statsForm();
  document.getElementById("more").addEventListener("click", (e) => guard(e.currentTarget, () => runSearch(true)));
  showTab(location.hash.slice(1) || "mail");
  initSideCollapsed();
  // 목록과 폴더 수(STATUS)를 함께 읽습니다. 폴더 수는 폴더가 많으면 조금 걸립니다.
  await Promise.all([go({ account: "", folder: "INBOX" }).catch((e) => toast(e.message)), loadSidebar()]);
}

main();
