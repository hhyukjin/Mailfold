/**
 * 웹 UI "원본 모양" 보기용 메일 HTML 정리 (sanitize). MCP의 글자 본문과는 상관없습니다.
 *
 * 안전 설계 (겹겹이):
 * 1. 여기서 허용 목록(태그·속성)에 있는 것만 새로 써서 내보냅니다. 나머지는 버리거나(script, iframe, form 입력 등)
 *    껍데기만 벗깁니다(모르는 태그). on* 속성, javascript:/data: 링크, 상대 주소는 남지 않습니다.
 * 2. 결과는 /api/message-frame이 별도 문서로 주고, 웹 UI는 sandbox iframe(스크립트 권한 없음, 높이를 재려고 같은 출처만 허용)에 넣습니다.
 *    그 응답의 CSP가 스크립트·외부 연결을 다시 막습니다 (img-src는 "이미지 보기"를 눌렀을 때만 https:/http: 허용).
 * 3. 외부(원격) 이미지는 기본으로 뺍니다 (열어 봤는지 알리는 추적 픽셀 방지). 본문에 박힌 cid 이미지는 data: URL로 바꿔 바로 보여 줍니다.
 * 4. 링크는 새 탭(noopener noreferrer nofollow), 마우스를 올리면 실제 주소, 보이는 주소와 실제 도메인이 다르면 경고를 붙입니다.
 */
import { randomBytes } from "node:crypto";
import { parseDocument } from "htmlparser2";
import type { ChildNode, Element } from "domhandler";

export interface SanitizeOptions {
  /** cid(꺾쇠 없이) → data: URL */
  inline?: Map<string, string>;
  /** true면 원격 이미지를 남깁니다 (사용자가 "이 메일의 이미지 보기"를 눌렀을 때) */
  allowRemoteImages?: boolean;
}

export interface SanitizeResult {
  html: string;
  /** 링크 경고에 붙인 class (mailFrameDocument에 넘겨 꾸밈) */
  warnClass: string;
  /** 원격 이미지 수 (img, background, CSS url). allowRemoteImages가 아니면 모두 빠진 것 */
  remoteImages: number;
  inlineImages: number;
  links: number;
  /** 보이는 주소와 실제 주소의 도메인이 달라 경고를 붙인 링크 수 */
  warnedLinks: number;
  /** 너무 커서 앞부분만 정리했는지 */
  truncated: boolean;
}

export const MAX_HTML_CHARS = 1_500_000;
const MAX_DATA_URL = 3_000_000;

/** 내용까지 통째로 버리는 태그 */
const DROP = new Set([
  "script", "noscript", "iframe", "frame", "frameset", "object", "embed", "applet", "noembed", "noframes", "param",
  "input", "textarea", "select", "option", "optgroup", "datalist", "keygen", "output", "progress", "meter",
  "meta", "link", "base", "title", "svg", "math", "template", "canvas", "audio", "video", "source", "track",
  "map", "area", "portal", "dialog", "slot", "xml",
]);
/** 그대로 두는 태그 (속성은 따로 거름) */
const KEEP = new Set([
  "a", "abbr", "address", "article", "aside", "b", "bdi", "bdo", "big", "blockquote", "br", "caption", "center", "cite",
  "code", "col", "colgroup", "dd", "del", "details", "dfn", "div", "dl", "dt", "em", "figcaption", "figure", "font",
  "footer", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr", "i", "img", "ins", "kbd", "li", "main", "mark", "nav",
  "ol", "p", "pre", "q", "s", "samp", "section", "small", "span", "strike", "strong", "sub", "summary", "sup", "table",
  "tbody", "td", "tfoot", "th", "thead", "time", "tr", "tt", "u", "ul", "wbr",
]);
const VOID = new Set(["br", "hr", "img", "col", "wbr"]);
const GLOBAL_ATTRS = new Set([
  "align", "valign", "bgcolor", "color", "width", "height", "border", "cellpadding", "cellspacing", "colspan", "rowspan",
  "dir", "lang", "title", "alt", "style", "class", "nowrap", "face", "size", "span", "start", "type", "scope", "headers",
  "summary", "abbr", "cite", "datetime", "reversed", "open",
]);
/** 이미지 주소를 담는 속성 (원격이면 이미지와 같이 취급) */
const BACKGROUND_TAGS = new Set(["body", "table", "td", "th", "tr"]);

interface Ctx {
  opts: SanitizeOptions;
  /** 이번 정리에서만 쓰는 경고 class (메일 CSS가 미리 알고 숨기기 어렵게) */
  warnClass: string;
  remote: number;
  inline: number;
  links: number;
  warned: number;
}

export function sanitizeMailHtml(input: string, opts: SanitizeOptions = {}): SanitizeResult {
  const truncated = input.length > MAX_HTML_CHARS;
  const doc = parseDocument(truncated ? input.slice(0, MAX_HTML_CHARS) : input, { decodeEntities: true, lowerCaseTags: true, lowerCaseAttributeNames: true });
  const ctx: Ctx = { opts, warnClass: `mfw-${randomBytes(6).toString("hex")}`, remote: 0, inline: 0, links: 0, warned: 0 };
  const html = renderChildren(doc.children, ctx);
  return { html, warnClass: ctx.warnClass, remoteImages: ctx.remote, inlineImages: ctx.inline, links: ctx.links, warnedLinks: ctx.warned, truncated };
}

function renderChildren(nodes: ChildNode[], ctx: Ctx): string {
  let out = "";
  for (const n of nodes) out += renderNode(n, ctx);
  return out;
}

function renderNode(n: ChildNode, ctx: Ctx): string {
  if (n.type === "text") return escapeText(n.data);
  if (n.type === "cdata") return renderChildren(n.children, ctx);
  if (n.type === "style") return renderStyle(n as Element, ctx);
  if (n.type !== "tag" && n.type !== "script") return ""; // 주석, doctype, 처리 명령
  const el = n as Element;
  const name = el.name.toLowerCase();
  if (n.type === "script" || DROP.has(name)) return "";
  if (name === "head") return el.children.filter((c) => c.type === "style").map((c) => renderStyle(c as Element, ctx)).join("");
  if (name === "body") return `<div class="mf-body"${attrs(el, "body", ctx)}>${renderChildren(el.children, ctx)}</div>`;
  if (!KEEP.has(name)) return renderChildren(el.children, ctx); // html, form, button, label, picture, 모르는 태그: 껍데기만 벗김
  const inner = VOID.has(name) ? "" : renderChildren(el.children, ctx);
  const open = `<${name}${attrs(el, name, ctx)}>`;
  if (VOID.has(name)) return open;
  if (name === "a") return `${open}${inner}</a>${linkWarning(el, ctx)}`;
  return `${open}${inner}</${name}>`;
}

function attrs(el: Element, name: string, ctx: Ctx): string {
  const out: [string, string][] = [];
  for (const [rawKey, value] of Object.entries(el.attribs)) {
    const key = rawKey.toLowerCase();
    if (!/^[a-z][a-z0-9-]*$/.test(key) || key.startsWith("on")) continue;
    if (key === "style") {
      const css = cleanCss(value, ctx, false).trim();
      if (css) out.push(["style", css]);
    } else if (key === "background" && BACKGROUND_TAGS.has(name)) {
      const src = imageUrl(value, ctx);
      if (src) out.push(["background", src]);
    } else if (key === "bgcolor" && name === "body") {
      if (/^#?[a-z0-9]{1,20}$/i.test(value.trim())) out.push(["style", `background-color:${value.trim()}`]); // body는 div로 바뀌어 bgcolor가 안 먹음
    } else if (GLOBAL_ATTRS.has(key)) out.push([key, value]);
  }
  if (name === "img") {
    const src = el.attribs.src !== undefined ? imageUrl(el.attribs.src, ctx) : undefined;
    if (src) {
      out.push(["src", src]);
      if (/^https?:/i.test(src)) out.push(["referrerpolicy", "no-referrer"]);
    } else if (el.attribs.src !== undefined) out.push(["data-mf-blocked", "1"]);
  }
  if (name === "a") {
    const href = linkUrl(el.attribs.href);
    if (href) {
      ctx.links++;
      out.push(["href", href], ["target", "_blank"], ["rel", "noopener noreferrer nofollow"]);
      const t = out.findIndex(([k]) => k === "title");
      if (t >= 0) out.splice(t, 1);
      out.push(["title", href.length > 300 ? `${href.slice(0, 300)}…` : href]);
    }
  }
  return out.map(([k, v]) => ` ${k}="${escapeAttr(v)}"`).join("");
}

/** 공백·제어 문자를 지운 값 (java\nscript: 같은 우회 차단) */
const squash = (v: string) => v.replace(/[\u0000- \u007f-\u009f]/g, "");

/** 링크로 남길 주소: http, https, mailto만 */
export function linkUrl(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const v = squash(raw);
  return /^(https?:\/\/|mailto:)/i.test(v) ? v : undefined;
}

/** 이미지 주소: cid → data:, data:image(래스터) → 그대로, 원격 → 허용했을 때만. 나머지는 버림 */
function imageUrl(raw: string, ctx: Ctx): string | undefined {
  const v = squash(raw);
  if (/^cid:/i.test(v)) {
    const cid = safeDecode(v.slice(4)).replace(/^<|>$/g, "");
    const data = ctx.opts.inline?.get(cid) ?? ctx.opts.inline?.get(cid.toLowerCase());
    if (data) ctx.inline++;
    return data;
  }
  if (/^data:image\/(png|gif|jpe?g|webp|bmp);base64,[a-z0-9+/=]+$/i.test(v)) return v.length <= MAX_DATA_URL ? v : undefined;
  if (/^(https?:)?\/\//i.test(v)) {
    ctx.remote++;
    return ctx.opts.allowRemoteImages ? (v.startsWith("//") ? `https:${v}` : v) : undefined;
  }
  return undefined;
}

/**
 * CSS 정리 (style 속성과 <style>): 주석·역슬래시(이스케이프로 url( 감추기)·@import·expression·behavior·-moz-binding 제거,
 * url()은 imageUrl 규칙으로 바꾸고 안 되면 none. image-set은 통째로 끔.
 */
function cleanCss(css: string, ctx: Ctx, block: boolean): string {
  let s = css.replace(/\u0000/g, "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\\/g, "");
  s = s.replace(/@import[^;]*;?/gi, "").replace(/@charset[^;]*;?/gi, "");
  s = s.replace(/expression\s*\(/gi, "blocked(").replace(/(behavior|-moz-binding)\s*:/gi, "x-blocked:").replace(/javascript\s*:/gi, "blocked:");
  s = s.replace(/(-webkit-)?image-set\s*\(/gi, "blocked(");
  const kept: string[] = [];
  s = s.replace(/url\s*\(\s*(['"]?)([^'")]*)\1\s*\)/gi, (_m, _q, u: string) => {
    const src = imageUrl(u, ctx);
    if (!src) return "none";
    kept.push(`url("${src.replace(/"/g, "%22")}")`);
    return `\u0000${kept.length - 1}\u0000`;
  });
  // 위 모양에 안 맞는 url( (따옴표 안 괄호 등)은 끔. 원격이었을 수 있으니 세어 둠
  s = s.replace(/url\s*\(/gi, () => (ctx.remote++, "blocked("));
  s = s.replace(/(https?:)?\/\/[^\s'")]*/gi, ""); // url() 밖에 남은 주소(image-set 등)도 지움
  s = s.replace(/\u0000(\d+)\u0000/g, (_m, i: string) => kept[Number(i)]!);
  if (block) s = s.replace(/</g, "\\3c ");
  return s;
}

function renderStyle(el: Element, ctx: Ctx): string {
  const text = el.children.map((c) => (c.type === "text" ? c.data : "")).join("");
  const css = cleanCss(text, ctx, true).trim();
  return css ? `<style>${css}</style>` : "";
}

/** 보이는 글자가 주소처럼 생겼는데 실제 링크와 도메인이 다르면 경고 */
function linkWarning(el: Element, ctx: Ctx): string {
  const href = linkUrl(el.attribs.href);
  if (!href || !/^https?:/i.test(href)) return "";
  const shown = textOf(el).trim();
  const m = /^(?:https?:\/\/)?((?:[a-z0-9-]+\.)+[a-z]{2,})(?:[/:?#]|$)/i.exec(shown);
  if (!m) return "";
  const shownHost = host(m[1]!);
  const realHost = host(safeHost(href));
  if (!realHost || shownHost === realHost || realHost.endsWith(`.${shownHost}`) || shownHost.endsWith(`.${realHost}`)) return "";
  ctx.warned++;
  return `<span class="${ctx.warnClass}" title="${escapeAttr(`보이는 주소: ${shownHost}\n실제 주소: ${realHost}`)}">⚠ 실제 주소: ${escapeText(realHost)}</span>`;
}

function textOf(n: ChildNode): string {
  if (n.type === "text") return n.data;
  return "children" in n ? (n.children as ChildNode[]).map(textOf).join("") : "";
}
const host = (h: string) => h.toLowerCase().replace(/^www\./, "");
function safeHost(u: string) {
  try {
    return new URL(u).hostname;
  } catch {
    return "";
  }
}
function safeDecode(s: string) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

const escapeText = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escapeAttr = (s: string) => escapeText(s).replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/** 웹 UI iframe에 들어갈 문서. 메일이 흰 바탕을 가정하는 경우가 많아 다크 모드에서도 흰 종이처럼 보여 줍니다. */
export function mailFrameDocument(r: Pick<SanitizeResult, "html" | "warnClass">): string {
  return `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta name="color-scheme" content="light">
<style>
html{background:#fff;color:#1b1d22}
body{margin:0;padding:16px;font:15px/1.6 -apple-system,"Apple SD Gothic Neo","Malgun Gothic",system-ui,sans-serif;word-wrap:break-word;overflow-wrap:anywhere}
img{max-width:100%;height:auto}
table{max-width:100%}
img[data-mf-blocked]{background:#eef0f3;outline:1px dashed #b8bec8}
a{color:#2356c9}
span.${r.warnClass}.${r.warnClass}.${r.warnClass}{display:inline-block!important;visibility:visible!important;opacity:1!important;position:static!important;margin-left:4px!important;padding:0 6px!important;border-radius:4px;background:#fdecec!important;color:#a32020!important;font-size:12px!important;font-weight:600;text-decoration:none}
</style></head><body>${r.html}</body></html>`;
}

/** /api/message-frame 응답의 CSP: 스크립트 없음, 외부 연결 없음(이미지만 허용 시), 양식 없음, 새 탭으로 여는 링크만. */
export function mailFrameCsp(allowRemoteImages: boolean): string {
  return [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    `img-src data:${allowRemoteImages ? " https: http:" : ""}`,
    "font-src data:",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'self'",
    // allow-same-origin: 웹 UI가 문서 높이를 읽어 iframe을 내용 높이로 늘리기 위해 (스크립트는 allow-scripts가 없고 default-src 'none'이라 못 돎)
    "sandbox allow-same-origin allow-popups allow-popups-to-escape-sandbox",
  ].join("; ");
}
