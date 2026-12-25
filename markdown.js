// 投稿本文の表示。
// HTML文字列を組み立てず、許可した要素だけをDOMとして作る。
// そのため、本文に <script> などが書かれていても必ずただの文字になる。
(function () {
  "use strict";

  const MAX_DEPTH = 4;
  // 行頭の「>>126」は引用ではなくレスアンカー
  const QUOTE = /^[ 　]?(?:>(?!>\d)|＞(?!＞[\d０-９]))[ 　]?/;
  const FENCE = /^\s{0,3}```/;
  const HEADING = /^(#{1,4})[ 　]+(.+)$/;
  const RULE = /^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/;
  const ITEM = /^( {0,8})(?:([-*+])|(\d{1,4})\.)[ 　]+(.*)$/;

  const INLINE = new RegExp([
    "(`+)([^`\\n]+)\\1(?!`)",                                  // 1,2 コード
    "\\*\\*(\\S(?:[^\\n]*?\\S)?)\\*\\*",                        // 3 太字
    "~~(\\S(?:[^\\n]*?\\S)?)~~",                                // 4 打ち消し
    "\\[([^\\[\\]\\n]{1,300})\\]\\((https?:\\/\\/[^\\s()<>]+(?:\\([^\\s()<>]*\\)[^\\s()<>]*)*)\\)", // 5,6 リンク
    "(https?:\\/\\/[^\\s<>\"'`「」『』（）【】、。]+)",         // 7 URL
    "(?:>>|＞＞)([0-9０-９]{1,5})(?:[-－]([0-9０-９]{1,5}))?",   // 8,9 レスアンカー
    "(^|[^\\w(（*\\\\])\\*([^\\s*](?:[^*\\n]*[^\\s*])?)\\*(?![\\w)）*])", // 10,11 斜体（顔文字は対象外）
  ].join("|"), "g");

  const half = (s) => Number(s.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)));

  function el(tag, cls) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    return e;
  }

  function link(href, label) {
    let url;
    try { url = new URL(href); } catch { return document.createTextNode(label); }
    if (url.protocol !== "https:" && url.protocol !== "http:") return document.createTextNode(label);
    const a = el("a");
    a.href = url.href;
    a.target = "_blank";
    a.rel = "noopener noreferrer nofollow";
    a.textContent = label;
    return a;
  }

  function inline(parent, text, ctx, depth) {
    if (depth > MAX_DEPTH) { parent.append(text); return; }
    let last = 0;
    for (const m of text.matchAll(INLINE)) {
      if (m.index > last) parent.append(text.slice(last, m.index));
      last = m.index + m[0].length;
      if (m[2] !== undefined) {
        const c = el("code"); c.textContent = m[2]; parent.append(c);
      } else if (m[3] !== undefined) {
        const b = el("strong"); inline(b, m[3], ctx, depth + 1); parent.append(b);
      } else if (m[4] !== undefined) {
        const d = el("del"); inline(d, m[4], ctx, depth + 1); parent.append(d);
      } else if (m[6] !== undefined) {
        parent.append(link(m[6], m[5]));
      } else if (m[7] !== undefined) {
        const url = m[7].replace(/[.,!?:;)\]}*~]+$/, "");
        parent.append(link(url, url), m[7].slice(url.length));
      } else if (m[8] !== undefined) {
        const no = half(m[8]);
        const a = el("a", "anchor");
        a.href = ctx.hrefFor(no);
        a.dataset.res = String(no);
        a.textContent = ">>" + no + (m[9] ? "-" + half(m[9]) : "");
        parent.append(a);
      } else if (m[11] !== undefined) {
        const i = el("em"); inline(i, m[11], ctx, depth + 1); parent.append(m[10], i);
      }
    }
    if (last < text.length) parent.append(text.slice(last));
  }

  function blocks(parent, lines, ctx, depth) {
    let para = [];
    const flush = () => {
      while (para.length && !para[para.length - 1].trim()) para.pop();
      if (para.length) {
        const p = el("p"); inline(p, para.join("\n"), ctx, 0); parent.append(p);
      }
      para = [];
    };
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      let m;
      if (FENCE.test(line)) {
        flush();
        const code = [];
        for (i++; i < lines.length && !FENCE.test(lines[i]); i++) code.push(lines[i]);
        const pre = el("pre"), c = el("code");
        c.textContent = code.join("\n");
        pre.append(c); parent.append(pre);
      } else if (depth < MAX_DEPTH && QUOTE.test(line)) {
        flush();
        const quoted = [];
        for (; i < lines.length && QUOTE.test(lines[i]); i++) quoted.push(lines[i].replace(QUOTE, ""));
        i--;
        const q = el("blockquote"); blocks(q, quoted, ctx, depth + 1); parent.append(q);
      } else if (RULE.test(line)) {
        flush(); parent.append(el("hr"));
      } else if ((m = HEADING.exec(line))) {
        flush();
        const p = el("p", "md-heading"), b = el("strong");
        inline(b, m[2], ctx, 1); p.append(b); parent.append(p);
      } else if (ITEM.test(line)) {
        flush();
        let list = null;
        for (; i < lines.length && (m = ITEM.exec(lines[i])); i++) {
          const tag = m[3] ? "OL" : "UL";
          if (!list || list.tagName !== tag) { list = el(tag); parent.append(list); }
          const li = el("li");
          if (m[3]) li.value = Number(m[3]);
          const level = Math.min(3, Math.floor(m[1].length / 2));
          if (level) li.className = "indent-" + level;
          inline(li, m[4], ctx, 0); list.append(li);
        }
        i--;
      } else if (!line.trim()) {
        flush();
      } else {
        para.push(line);
      }
    }
    flush();
  }

  // 本文 → DocumentFragment。ctx.hrefFor(番号) はアンカーのリンク先を返す
  window.SushiMarkdown = {
    render(text, ctx) {
      const f = document.createDocumentFragment();
      blocks(f, String(text).replace(/\r\n?/g, "\n").split("\n"), ctx, 0);
      return f;
    },
  };
})();
