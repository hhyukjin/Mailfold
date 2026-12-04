// Mailfold 웹 UI. 빌드 없이 쓰는 순수 JS입니다. 모든 화면 글자는 textContent로 넣어 메일 내용이 HTML로 해석되지 않게 합니다.

const ACTIONS = {
  mark_read: "읽음 처리",
  mark_unread: "안 읽음 처리",
  flag: "별표",
  unflag: "별표 해제",
  archive: "보관",
  move: "폴더로 이동",
  trash: "휴지통으로",
};
const REASONS = {
  flagged: "별표",
  important: "Gmail 중요",
  recent: "최근 7일",
  duplicate: "Gmail 중복",
  notInInbox: "받은편지함 밖 (Gmail 보관 대상 아님)",
  alreadyThere: "이미 그 폴더",
};
const STATUS = { running: "실행 중", done: "완료", partial: "일부 실패", failed: "실패" };

const state = { accounts: [], folders: {} };

// ───────────── 도우미 ─────────────

function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === false) continue;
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
  toastTimer = setTimeout(() => t.classList.remove("show"), 4000);
}

function confirmDialog(text, okLabel = "실행") {
  const d = document.getElementById("confirm");
  document.getElementById("confirm-text").textContent = text;
  document.getElementById("confirm-ok").textContent = okLabel;
  d.showModal();
  return new Promise((resolve) => d.addEventListener("close", () => resolve(d.returnValue === "ok"), { once: true }));
}

const fmtDate = (iso) => new Date(iso).toLocaleString("ko-KR", { year: "2-digit", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
const fmtBytes = (n) => (n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(1)}MB` : `${Math.max(1, Math.round(n / 1024))}KB`);
const fromText = (f) => (f.name ? `${f.name} <${f.address}>` : f.address);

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

// ───────────── 공통 조건(filter) 입력 ─────────────

function filterForm(form, { submitLabel, extra = [], onSubmit }) {
  const account = el("select", { name: "account" }, el("option", { value: "" }, "전체 계정"), state.accounts.map((a) => el("option", { value: a.id }, a.alias ? `${a.id} (${a.alias})` : a.id)));
  const folder = el("select", { name: "folder", disabled: true }, el("option", { value: "" }, "기본 범위"));
  const from = el("input", { name: "from", placeholder: "이름·주소 일부" });
  const subject = el("input", { name: "subject", placeholder: "제목 일부" });
  const after = el("input", { name: "after", type: "date" });
  const before = el("input", { name: "before", type: "date" });
  const unread = el("select", { name: "unread" }, el("option", { value: "" }, "전체"), el("option", { value: "true" }, "안 읽음"), el("option", { value: "false" }, "읽음"));
  const submit = el("button", { type: "submit" }, submitLabel);

  const fillFolders = async () => {
    folder.replaceChildren(el("option", { value: "" }, "기본 범위"));
    folder.disabled = !account.value;
    if (!account.value) return;
    for (const f of await foldersOf(account.value)) folder.append(el("option", { value: f.path }, f.role ? `${f.path} (${f.role})` : f.path));
    form.dispatchEvent(new Event("folders"));
  };
  account.addEventListener("change", fillFolders);

  form.replaceChildren(
    el("label", {}, "계정", account),
    el("label", {}, "폴더", folder),
    el("label", {}, "보낸 사람", from),
    el("label", {}, "제목", subject),
    el("label", {}, "시작일", after),
    el("label", {}, "종료일(미포함)", before),
    el("label", {}, "읽음 여부", unread),
    ...extra,
    submit,
  );

  const getFilter = () => {
    const f = {};
    if (account.value) f.accounts = [account.value];
    if (account.value && folder.value) f.folders = [folder.value];
    if (from.value.trim()) f.from = [from.value.trim()];
    if (subject.value.trim()) f.subjectContains = subject.value.trim();
    if (after.value) f.after = after.value;
    if (before.value) f.before = before.value;
    if (unread.value) f.unread = unread.value === "true";
    return f;
  };
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    guard(submit, () => onSubmit(getFilter()));
  });
  return {
    getFilter,
    account,
    async preset({ accountId, folderPath }) {
      account.value = accountId ?? "";
      await fillFolders();
      folder.value = folderPath ?? "";
    },
    submit: () => form.requestSubmit(),
  };
}

async function foldersOf(accountId) {
  if (!state.folders[accountId]) {
    const r = await api(`/api/folders?account=${encodeURIComponent(accountId)}`);
    state.folders[accountId] = r.accounts[0]?.folders ?? [];
  }
  return state.folders[accountId];
}

// ───────────── 탭 ─────────────

function showTab(name) {
  for (const b of document.querySelectorAll("#tabs button")) {
    if (b.dataset.tab === name) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  }
  for (const s of document.querySelectorAll(".tab")) s.hidden = s.id !== `tab-${name}`;
  if (name === "jobs") loadJobs();
  history.replaceState(null, "", `#${name}`);
}

// ───────────── 계정·폴더 ─────────────

async function loadAccounts() {
  const box = document.getElementById("accounts");
  const r = await api("/api/folders");
  for (const a of r.accounts) state.folders[a.account] = a.folders;
  put(box, 
    ...r.accounts.map((a) => {
      const info = state.accounts.find((x) => x.id === a.account) ?? {};
      return el(
        "div",
        { class: "card" },
        el("h2", {}, info.alias ? `${a.account} · ${info.alias}` : a.account),
        el("div", { class: "muted" }, `${info.email ?? ""} · ${info.providerLabel ?? ""}`),
        el(
          "ul",
          {},
          a.folders.map((f) =>
            el(
              "li",
              {},
              el("a", { onclick: () => openFolder(a.account, f.path), title: "이 폴더 검색" }, f.path, f.role ? el("span", { class: "role" }, f.role) : null),
              el("span", { class: "muted" }, f.messages === undefined ? "" : `${f.unseen ?? 0} / ${f.messages}`),
            ),
          ),
        ),
      );
    }),
    ...r.partial.map((p) => el("div", { class: "card warn" }, `${p.account}: ${p.error}`)),
  );
}

// ───────────── 검색과 본문 ─────────────

const search = { form: undefined, filter: {}, cursor: undefined, selected: undefined };

async function runSearch(filter, append = false) {
  search.filter = filter;
  const r = await api("/api/search", { filter, limit: 50, ...(append && search.cursor ? { cursor: search.cursor } : {}) });
  search.cursor = r.nextCursor;
  const list = document.getElementById("results");
  if (!append) list.replaceChildren();
  for (const m of r.items) list.append(messageRow(m));
  const shown = list.children.length;
  const notes = [...(r.notes ?? []), ...(r.partial ?? []).map((p) => `${p.account}: ${p.error}`)];
  document.getElementById("search-summary").textContent = `총 ${r.total}통 중 ${shown}통${notes.length ? ` · ${notes.join(" / ")}` : ""}`;
  document.getElementById("more").hidden = !r.nextCursor;
}

function messageRow(m) {
  return el(
    "li",
    { class: m.unread ? "unread" : "", "data-id": m.id, onclick: (e) => openMessage(m.id, e.currentTarget) },
    el("span", { class: "dot" }),
    el("span", { class: "from" }, m.flagged ? el("span", { class: "star" }, "★ ") : null, fromText(m.from)),
    el("span", { class: "subject" }, m.subject || "(제목 없음)"),
    el("span", { class: "meta" }, `${m.account} · ${m.folder} · ${fmtDate(m.date)} · ${fmtBytes(m.size)}`),
  );
}

async function openMessage(id, row) {
  for (const r of document.querySelectorAll("#results li.selected")) r.classList.remove("selected");
  row?.classList.add("selected");
  const box = document.getElementById("detail");
  box.hidden = false;
  put(box, el("p", { class: "muted" }, "불러오는 중…"));
  if (matchMedia("(max-width: 760px)").matches) box.scrollIntoView({ block: "start" }); // 좁은 화면에서는 목록 아래에 있음
  try {
    const m = await api(`/api/message?id=${encodeURIComponent(id)}`);
    const all = await foldersOf(m.account);
    const inTrash = all.find((f) => f.path === m.folder)?.role === "trash";
    const folders = all.filter((f) => f.path !== m.folder && f.role !== "trash");
    const dest = el("select", {}, folders.map((f) => el("option", { value: f.path }, f.path)));
    const act = (action, extra = {}) => async (e) => {
      if (action === "trash" && !(await confirmDialog(`"${m.subject}" 메일을 휴지통으로 옮길까요? (영구 삭제는 하지 않습니다)`, "휴지통으로"))) return;
      await guard(e.currentTarget, async () => {
        const r = await api("/api/update", { ids: [id], action, ...extra });
        if (r.ok === 0) throw new Error(r.failed[0]?.error ?? "처리하지 못했습니다.");
        toast(`${ACTIONS[action] ?? "휴지통에서 복원"} 완료${r.notes?.length ? ` · ${r.notes.join(" ")}` : ""}${r.jobId ? ` · 되돌리기 id ${r.jobId}` : ""}`);
        const newId = r.moved?.[0]?.newId;
        await runSearch(search.filter);
        if (newId) openMessage(newId);
        else if (r.moved) box.hidden = true;
        else openMessage(id, document.querySelector(`#results li[data-id="${CSS.escape(id)}"]`));
      });
    };
    put(box, 
      el("h2", {}, m.subject || "(제목 없음)"),
      el("div", { class: "muted" }, m.to?.length ? `${fromText(m.from)} → ${m.to.map(fromText).join(", ")}` : fromText(m.from)),
      el("div", { class: "muted" }, `${m.account} · ${m.folder} · ${fmtDate(m.date)} · ${fmtBytes(m.size)}`),
      el(
        "div",
        { class: "actions" },
        m.unread ? el("button", { onclick: act("mark_read") }, "읽음") : el("button", { class: "secondary", onclick: act("mark_unread") }, "안 읽음"),
        m.flagged ? el("button", { class: "secondary", onclick: act("unflag") }, "별표 해제") : el("button", { class: "secondary", onclick: act("flag") }, "☆ 별표"),
        el("button", { class: "secondary", onclick: act("archive") }, "보관"),
        dest,
        el("button", { class: "secondary", onclick: (e) => act("move", { destination: dest.value })(e) }, "이동"),
        inTrash ? el("button", { onclick: act("restore") }, "복원") : el("button", { class: "danger", onclick: act("trash") }, "휴지통"),
      ),
      m.attachments?.length ? el("div", { class: "muted" }, `첨부: ${m.attachments.map((a) => `${a.filename} (${fmtBytes(a.size)})`).join(", ")}`) : null,
      el("pre", {}, m.text || "(본문 없음)"),
      m.truncated ? el("div", { class: "muted" }, "본문이 길어 앞부분만 보여 줍니다.") : null,
    );
  } catch (e) {
    put(box, el("p", { class: "warn" }, e.message));
  }
}

async function openFolder(accountId, folderPath) {
  showTab("search");
  await search.form.preset({ accountId, folderPath });
  search.form.submit();
}

// ───────────── 통계 ─────────────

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

// ───────────── 대량 정리 ─────────────

function bulkExtras() {
  const action = el("select", { name: "action" }, Object.entries(ACTIONS).map(([k, v]) => el("option", { value: k }, v)));
  const destination = el("select", { name: "destination" });
  const destLabel = el("label", { hidden: true }, "옮길 폴더", destination);
  const protectedBox = el("input", { type: "checkbox", name: "includeProtected" });
  const sync = async (form) => {
    destLabel.hidden = action.value !== "move";
    if (action.value !== "move") return;
    const acct = form.account.value;
    destination.replaceChildren(...(acct ? (await foldersOf(acct)).filter((f) => f.role !== "trash").map((f) => el("option", { value: f.path }, f.path)) : [el("option", { value: "" }, "계정을 먼저 고르세요")]));
  };
  return { action, destination, protectedBox, destLabel, sync, nodes: [el("label", {}, "작업", action), destLabel, el("label", { class: "check" }, protectedBox, "별표·중요·최근 7일도 포함")] };
}

async function showPreview(p) {
  const box = document.getElementById("preview");
  const excluded = Object.entries(p.excluded.reasons).map(([k, n]) => `${REASONS[k] ?? k} ${n}통`);
  const applyBtn = el("button", { class: "danger", disabled: p.totals.messages === 0 }, `${p.totals.messages}통 ${ACTIONS[p.action]} 실행`);
  applyBtn.addEventListener("click", async () => {
    const what = `${p.totals.messages}통에 "${ACTIONS[p.action]}"${p.destination ? ` (→ ${p.destination})` : ""}을(를) 실행할까요? 작업 기록에서 되돌릴 수 있습니다.`;
    if (!(await confirmDialog(what))) return;
    await guard(applyBtn, async () => {
      const job = await api("/api/apply", { planId: p.planId, fingerprint: p.fingerprint });
      applyBtn.remove();
      await followJob(job, box);
    });
  });
  put(box, 
    el(
      "div",
      { class: "panel" },
      el("h3", {}, `미리 보기: ${ACTIONS[p.action]}${p.destination ? ` → ${p.destination}` : ""}`),
      el("div", { class: "big" }, `${p.totals.messages}통 · ${fmtBytes(p.totals.bytes)}`),
      el("div", { class: "muted" }, `계정별: ${Object.entries(p.totals.byAccount).map(([a, n]) => `${a} ${n}`).join(", ") || "-"} · 유효 시간: ${fmtDate(p.expiresAt)}까지`),
      excluded.length ? el("div", { class: "warn" }, `보호 규칙으로 뺀 메일 ${p.excluded.total}통: ${excluded.join(", ")}`) : null,
      ...(p.warnings ?? []).map((w) => el("div", { class: "warn" }, w)),
      ...(p.partial ?? []).map((w) => el("div", { class: "warn" }, `${w.account}: ${w.error}`)),
      el(
        "div",
        { class: "grid2" },
        el("div", {}, el("strong", {}, "폴더별"), el("ul", {}, p.byFolder.map((f) => el("li", {}, `${f.account} · ${f.folder}: ${f.messages}통`)))),
        el("div", {}, el("strong", {}, "주요 발신자"), el("ul", {}, p.topSenders.map((s) => el("li", {}, `${s.name ? `${s.name} ` : ""}<${s.address}> ${s.messages}통`)))),
      ),
      el("strong", {}, "샘플 (최신 10통)"),
      el("ul", { class: "list" }, p.samples.map((m) => el("li", {}, el("span", { class: "dot" }), el("span", { class: "from" }, fromText(m.from)), el("span", { class: "subject" }, m.subject), el("span", { class: "meta" }, `${m.account} · ${m.folder} · ${fmtDate(m.date)}`)))),
      el("div", { class: "actions" }, applyBtn),
    ),
  );
}

async function followJob(job, box) {
  const view = el("div", { class: "panel" });
  box.append(view);
  for (;;) {
    renderJob(view, job, true);
    if (job.status !== "running") break;
    await new Promise((r) => setTimeout(r, 1500));
    job = await api(`/api/job?id=${encodeURIComponent(job.jobId)}`);
  }
  toast(`${STATUS[job.status]}: ${job.progress.done}통 처리`);
}

function renderJob(view, j, withUndo) {
  const p = j.progress;
  const undo =
    withUndo && j.kind === "apply" && j.status !== "running" && !j.undoneBy
      ? el("button", {
          class: "secondary",
          onclick: async (e) => {
            if (!(await confirmDialog(`이 작업(${ACTIONS[j.action] ?? j.action} ${p.done}통)을 되돌릴까요?`, "되돌리기"))) return;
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
            });
          },
        }, "되돌리기")
      : null;
  put(view, 
    el("div", {}, el("strong", {}, j.kind === "undo" ? `되돌리기 (${j.undoOf})` : `${ACTIONS[j.action] ?? j.action}`), " ", el("span", { class: `status-${j.status}` }, STATUS[j.status] ?? j.status), el("span", { class: "muted" }, ` · ${fmtDate(j.startedAt)} · ${j.jobId}`)),
    el("progress", { max: String(Math.max(1, p.total)), value: String(p.done + p.skipped + p.failed) }),
    el("div", { class: "muted" }, `처리 ${p.done} · 건너뜀 ${p.skipped} · 실패 ${p.failed} / 전체 ${p.total}${j.undoneBy ? ` · 되돌림 (${j.undoneBy})` : ""}`),
    ...(j.notes ?? []).map((n) => el("div", { class: "muted" }, n)),
    ...(j.errors ?? []).map((e) => el("div", { class: "warn" }, `${e.account} ${e.folder}: ${e.message} (${e.count}통)`)),
    undo ? el("div", { class: "actions" }, undo) : null,
  );
}

async function loadJobs() {
  const list = document.getElementById("jobs");
  try {
    const r = await api("/api/jobs");
    list.replaceChildren(...(r.jobs.length ? r.jobs.map((j) => { const li = el("li", { class: "plain" }); renderJob(li, j, true); return li; }) : [el("li", { class: "plain muted" }, "아직 실행한 작업이 없습니다.")]));
  } catch (e) {
    toast(e.message);
  }
}

// ───────────── 시작 ─────────────

async function main() {
  for (const b of document.querySelectorAll("#tabs button")) b.addEventListener("click", () => showTab(b.dataset.tab));
  try {
    state.accounts = (await api("/api/accounts")).accounts;
  } catch (e) {
    toast(e.message);
    return;
  }

  search.form = filterForm(document.getElementById("search-form"), { submitLabel: "검색", onSubmit: (f) => runSearch(f) });
  document.getElementById("more").addEventListener("click", (e) => guard(e.currentTarget, () => runSearch(search.filter, true)));

  const groupBy = el("select", { name: "groupBy" }, el("option", { value: "sender" }, "보낸 사람"), el("option", { value: "domain" }, "도메인"), el("option", { value: "month" }, "월"), el("option", { value: "folder" }, "폴더"), el("option", { value: "account" }, "계정"));
  const stats = filterForm(document.getElementById("stats-form"), { submitLabel: "통계 보기", extra: [el("label", {}, "묶음", groupBy)], onSubmit: (f) => runStats(f, groupBy.value) });
  void stats;

  const x = bulkExtras();
  const bulkFormEl = document.getElementById("bulk-form");
  const bulk = filterForm(bulkFormEl, {
    submitLabel: "미리 보기",
    extra: x.nodes,
    onSubmit: async (f) => {
      const body = { action: x.action.value, filter: f, includeProtected: x.protectedBox.checked };
      if (x.action.value === "move") body.destination = x.destination.value;
      document.getElementById("preview").replaceChildren(el("p", { class: "muted" }, "미리 보기를 만드는 중… (메일은 아직 바꾸지 않습니다)"));
      try {
        await showPreview(await api("/api/plan", body));
      } catch (e) {
        document.getElementById("preview").replaceChildren(el("div", { class: "warn" }, e.message));
      }
    },
  });
  x.action.addEventListener("change", () => x.sync(bulk));
  bulk.account.addEventListener("change", () => x.sync(bulk));

  showTab(location.hash.slice(1) || "accounts");
  await loadAccounts().catch((e) => toast(e.message));
}

main();
