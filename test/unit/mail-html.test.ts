/**
 * 웹 UI 원본 모양 보기: 메일 HTML 정리(sanitize). 허용 목록 밖은 남지 않아야 합니다.
 */
import { describe, expect, it } from "vitest";
import { linkUrl, mailFrameCsp, mailFrameDocument, sanitizeMailHtml } from "../../src/adapters/http/mail-html.js";

const clean = (html: string, opts = {}) => sanitizeMailHtml(html, opts);

describe("sanitizeMailHtml", () => {
  it("script·iframe·object·embed·form 입력·meta·base는 내용까지 사라지고, on* 속성도 없다", () => {
    const r = clean(`<script>alert(1)</script><p onclick="x()" onmouseover=y()>글</p><iframe src="https://e.com"></iframe>
      <object data="x"></object><embed src="x"><form action="https://e.com"><input name="pw"><button>로그인</button></form>
      <meta http-equiv="refresh" content="0;url=https://e.com"><base href="https://e.com/"><svg onload="x()"><script>1</script></svg><img src=x onerror="alert(1)">`);
    expect(r.html).not.toMatch(/<script|<iframe|<object|<embed|<form|<input|<meta|<base|<svg|onclick|onmouseover|onerror|onload|alert/i);
    expect(r.html).toContain("<p>글</p>");
    expect(r.html).toContain("로그인"); // 버튼 글자는 남되 버튼은 아님
  });

  it("javascript:·vbscript:·data: 링크와 공백·제어 문자로 감춘 javascript:는 href가 없어진다", () => {
    for (const href of ["javascript:alert(1)", " JaVaScRiPt:alert(1)", "java\nscript:alert(1)", "java&#x09;script:alert(1)", "vbscript:x", "data:text/html,<script>1</script>", "/relative", "#top"]) {
      const r = clean(`<a href="${href}">x</a>`);
      expect(r.html, href).toBe("<a>x</a>");
    }
    expect(linkUrl("mailto:a@b.c")).toBe("mailto:a@b.c");
  });

  it("링크는 새 탭 + rel noopener noreferrer nofollow + 실제 주소 title", () => {
    const r = clean(`<a href="https://shop.example.com/a?b=1&amp;c=2" title="속임 제목" target="_self">사러 가기</a>`);
    expect(r.html).toBe(
      `<a href="https://shop.example.com/a?b=1&amp;c=2" target="_blank" rel="noopener noreferrer nofollow" title="https://shop.example.com/a?b=1&amp;c=2">사러 가기</a>`,
    );
    expect(r.links).toBe(1);
  });

  it("보이는 주소와 실제 도메인이 다르면 경고를 붙이고, 같은 도메인(하위 도메인 포함)이면 붙이지 않는다", () => {
    const bad = clean(`<a href="https://phish.example.net/login">https://www.naver.com/security</a>`);
    expect(bad.warnedLinks).toBe(1);
    expect(bad.html).toContain(`<span class="${bad.warnClass}"`);
    expect(bad.html).toContain("⚠ 실제 주소: phish.example.net");
    const ok = clean(`<a href="https://mail.naver.com/x">naver.com</a><a href="https://e.com">여기를 누르세요</a>`);
    expect(ok.warnedLinks).toBe(0);
    expect(bad.warnClass).toMatch(/^mfw-[0-9a-f]{12}$/);
    expect(clean("").warnClass).not.toBe(bad.warnClass); // 정리할 때마다 달라 메일 CSS가 미리 숨길 수 없음
  });

  it("원격 이미지는 기본으로 빠지고 수를 센다. 허용하면 남기고 referrerpolicy no-referrer", () => {
    const html = `<img src="https://t.example.com/open.gif?u=1" width="1" height="1"><img src="//cdn.example.com/b.png" alt="배너">
      <table background="http://t.example.com/bg.jpg"><tr><td>표</td></tr></table>`;
    const blocked = clean(html);
    expect(blocked.remoteImages).toBe(3);
    expect(blocked.html).not.toMatch(/example\.com/);
    expect(blocked.html).toContain('<img alt="배너" data-mf-blocked="1">');
    const shown = clean(html, { allowRemoteImages: true });
    expect(shown.html).toContain('src="https://t.example.com/open.gif?u=1" referrerpolicy="no-referrer"');
    expect(shown.html).toContain('src="https://cdn.example.com/b.png"');
    expect(shown.html).toContain('background="http://t.example.com/bg.jpg"');
  });

  it("cid 이미지는 data: URL로 바뀌고, 없는 cid·이상한 주소·svg data는 빠진다", () => {
    const inline = new Map([["logo@x", "data:image/png;base64,iVBORw0KGgo="]]);
    const r = clean(`<img src="cid:logo@x"><img src="CID:%3Clogo@x%3E"><img src="cid:none@x"><img src="file:///etc/passwd"><img src="data:image/svg+xml;base64,PHN2Zz4=">`, { inline });
    expect(r.inlineImages).toBe(2);
    expect(r.html.match(/src="data:image\/png;base64,iVBORw0KGgo="/g)).toHaveLength(2);
    expect(r.html).not.toMatch(/file:|svg|cid:/);
  });

  it("style: url()은 이미지 규칙대로, @import·expression·behavior·image-set·역슬래시 감추기는 없앤다", () => {
    const r = clean(`<style>@import url(https://e.com/x.css); .a{background:url('https://t.e.com/bg.png')} .b{width:expression(alert(1))} .c{background:u\\72l(https://t.e.com/x)} .d{background-image:image-set("https://t.e.com/y.png" 1x)} </style>
      <div style="background:url(&quot;https://t.e.com/z.png&quot;);color:red;behavior:url(x.htc)">글</div><p style="background:url(&quot;https://t.e.com/a)b.png&quot;)">괄호</p></style>`);
    expect(r.html).not.toMatch(/https?:|@import|expression\(|behavior|image-set|\\/i);
    expect(r.html).toContain("color:red");
    expect(r.remoteImages).toBeGreaterThanOrEqual(3);
    const withCid = clean(`<div style="background:url(cid:bg@x)">x</div>`, { inline: new Map([["bg@x", "data:image/gif;base64,R0lGOD=="]]) });
    expect(withCid.html).toContain('url(&quot;data:image/gif;base64,R0lGOD==&quot;)');
  });

  it("<style> 안의 </ 로 태그를 빠져나갈 수 없고, 글자와 속성은 이스케이프된다", () => {
    const r = clean(`<style>p{color:red}</style><p title='"><script>x</script>'>&lt;b&gt;안녕&lt;/b&gt;</p>`);
    expect(r.html).toBe(`<style>p{color:red}</style><p title="&quot;&gt;&lt;script&gt;x&lt;/script&gt;">&lt;b&gt;안녕&lt;/b&gt;</p>`);
  });

  it("body는 div로 바뀌고 bgcolor는 style로, 주석·doctype은 사라진다", () => {
    const r = clean(`<!doctype html><!-- 주석 --><html><body bgcolor="#f4f4f4" onload="x()"><p>본문</p></body></html>`);
    expect(r.html).toBe(`<div class="mf-body" style="background-color:#f4f4f4"><p>본문</p></div>`);
  });

  it("iframe 문서와 CSP: 스크립트·외부 연결 없음, 원격 이미지는 허용할 때만", () => {
    expect(mailFrameCsp(false)).toContain("default-src 'none'");
    expect(mailFrameCsp(false)).toContain("img-src data:;");
    expect(mailFrameCsp(false)).not.toMatch(/script-src|https:/);
    expect(mailFrameCsp(false)).toContain("sandbox allow-same-origin allow-popups allow-popups-to-escape-sandbox");
    expect(mailFrameCsp(true)).not.toMatch(/allow-scripts|allow-forms|allow-top-navigation/);
    expect(mailFrameCsp(true)).toContain("img-src data: https: http:");
    const doc = mailFrameDocument({ html: "<p>x</p>", warnClass: "mfw-1" });
    expect(doc).toContain('<meta name="referrer" content="no-referrer">');
    expect(doc).not.toMatch(/<script/i);
  });
});
