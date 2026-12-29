(function () {
  "use strict";

  const BOARD = "うちの子ちゃんねる";
  const PAGE = 50;
  const THREAD_COLS = "id,title,category,description,rules,max_res,res_count,is_pinned,is_locked,is_archived,next_thread_id,created_at,last_post_at";
  const POST_COLS = "id,no,author_id,body,created_at,deleted_at,files:sc_files(id,path,name,mime,size)";
  // 並び順もこの通り。ここにない名前は、管理者がスレッド編集で足したもの（後ろに並ぶ）
  const CATEGORIES = ["雑談・趣味", "創作", "夢小説", "制作・開発", "SNS・宣伝", "運営"];
  const NO_CATEGORY = "未分類";
  const BUCKET = "sc-files";
  const MAX_FILES = 4;
  const MAX_SIZE = 20 * 1024 * 1024;
  const MAX_VIDEO = 50 * 1024 * 1024;   // Supabase無料プランで1つに置ける上限
  const TYPES = {
    jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", pdf: "application/pdf",
    txt: "text/plain", md: "text/markdown", csv: "text/csv", json: "application/json", zip: "application/zip",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime", webm: "video/webm",
  };

  const $main = document.getElementById("main");
  const $header = document.getElementById("site-header");
  const $dock = document.getElementById("dock");
  const $status = document.getElementById("status");

  let db = null;
  let me = null;               // 自分の参加者情報
  let members = new Map();     // id → 参加者
  let view = null;             // 表示中の画面 { refresh, onPost, destroy }
  let routeToken = 0;
  let channelOk = false;

  // ---------- 小道具 ----------

  function h(tag, props, ...children) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k === "class") e.className = v;
      else if (k === "on") for (const [ev, fn] of Object.entries(v)) e.addEventListener(ev, fn);
      else if (k in e && typeof v !== "string") e[k] = v;
      else e.setAttribute(k, v === true ? "" : v);
    }
    e.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
    return e;
  }
  const button = (label, onclick, props) => h("button", { type: "button", ...props, on: { click: onclick } }, label);

  // Lucide（ISCライセンス）のアイコン。必ず文字と一緒に使う
  const ICONS = {
    pin: ["M12 17v5", "M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"],
    lock: ["M5 11h14a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2z", "M7 11V7a5 5 0 0 1 10 0v4"],
  };
  function icon(name) {
    const ns = "http://www.w3.org/2000/svg";
    const s = document.createElementNS(ns, "svg");
    for (const [k, v] of Object.entries({ viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": "2", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true", class: "icon" })) s.setAttribute(k, v);
    for (const d of ICONS[name]) { const p = document.createElementNS(ns, "path"); p.setAttribute("d", d); s.append(p); }
    return s;
  }

  // 日時は端末の設定に関係なく、必ず日本時間で表示する
  const DATE = new Intl.DateTimeFormat("ja-JP", { timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  function fmt(iso) {
    const p = Object.fromEntries(DATE.formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
    return `${p.year}/${p.month}/${p.day}(${p.weekday}) ${p.hour}:${p.minute}`;
  }
  const time = (iso) => { const [d, t] = fmt(iso).split(" "); return h("time", { datetime: iso }, h("span", { class: "date" }, d + " "), t); };

  let statusTimer = 0;
  function say(text, isError) {
    clearTimeout(statusTimer);
    $status.textContent = text;
    $status.className = isError ? "show error" : "show";
    statusTimer = setTimeout(() => { $status.className = ""; $status.textContent = ""; }, isError ? 8000 : 4000);
  }

  function explain(error) {
    const m = (error && error.message) || String(error);
    if (/[ぁ-んァ-ヶ一-龠]/.test(m)) return m;
    if (/fetch|network|load failed|timeout|abort|timed out/i.test(m)) return "通信できませんでした。電波の状態を確認して、もう一度お試しください。";
    if (/mime type|exceeded the maximum|too large/i.test(m)) return "このファイルは添付できません（種類か大きさの制限）。";
    if (/jwt|token|session/i.test(m)) return "ログインの有効期限が切れました。もう一度ログインしてください。";
    if (/row-level security|permission denied/i.test(m)) return "この操作をする権限がありません。";
    return "うまくいきませんでした。もう一度お試しください。（" + m + "）";
  }

  async function run(query) {
    const { data, error } = await query;
    if (error) throw error;
    return data;
  }

  const store = {
    get(k) { try { return localStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch { /* 保存できなくても続ける */ } },
    del(k) { try { localStorage.removeItem(k); } catch { /* 同上 */ } },
    // 会話や下書きに関わるものを端末から消す（表示設定だけ残す）
    wipe() {
      try {
        for (const k of Object.keys(localStorage)) if (k.startsWith("sc-") && k !== "sc-theme" && k !== "sc-view") localStorage.removeItem(k);
      } catch { /* 同上 */ }
    },
  };

  async function copy(text, done) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const t = h("textarea", { class: "offscreen", readonly: true });
      t.value = text; document.body.append(t); t.select();
      const ok = document.execCommand("copy"); t.remove();
      if (!ok) { say("コピーできませんでした。文字を選択してコピーしてください。", true); return; }
    }
    say(done);
  }

  const nameOf = (id) => (members.get(id) || {}).name || "不明";
  function author(id) {
    const m = members.get(id);
    const span = h("span", { class: "name" }, m ? m.name : "不明");
    if (m) span.style.setProperty("--c", m.color);
    return [m && m.icon ? h("span", { class: "face", "aria-hidden": "true" }, m.icon) : null, span];
  }

  const url = (params) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") q.set(k, v);
    const s = q.toString();
    return s ? "?" + s : "./";
  };
  const resUrl = (t, no) => url({ t, r: no });

  // ---------- 表示設定 ----------

  function applyTheme() {
    const t = store.get("sc-theme");
    if (t === "light" || t === "dark") document.documentElement.dataset.theme = t;
    else delete document.documentElement.dataset.theme;
    const [light, dark] = document.querySelectorAll('meta[name="theme-color"]');
    light.content = t === "dark" ? "#191A18" : "#F7F7F5";
    dark.content = t === "light" ? "#F7F7F5" : "#191A18";
  }

  // 掲示板表示とトーク表示。中身は同じで、見た目だけを変える
  const isTalk = () => store.get("sc-view") === "talk";
  const applyView = () => document.documentElement.classList.toggle("talk", isTalk());

  // ---------- 画面の切り替え ----------

  function go(href, replace) {
    const target = new URL(href, location.href);
    if (!replace) history.replaceState({ y: scrollY }, "");
    history[replace ? "replaceState" : "pushState"]({}, "", target.pathname + target.search);
    route();
  }

  document.addEventListener("click", (e) => {
    const a = e.target.closest && e.target.closest("a[href]");
    if (!a || e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || a.target || a.hasAttribute("download")) return;
    const to = new URL(a.href);
    if (to.origin !== location.origin || to.pathname !== new URL("./", location.href).pathname) return;
    e.preventDefault();
    const res = Number(to.searchParams.get("r"));
    if (res && view && view.threadId === Number(to.searchParams.get("t"))) {
      const from = a.closest("article");
      view.jump(res, from && a.classList.contains("anchor") ? Number(from.dataset.no) : 0);
    } else go(a.href);
  });
  window.addEventListener("popstate", (e) => route((e.state && e.state.y) || 0));
  // 「戻る」でログアウト前の画面が復元されるのを防ぐ
  window.addEventListener("pageshow", (e) => { if (e.persisted) location.reload(); });

  function show(title, ...nodes) {
    document.title = title ? `${title} | ${BOARD}` : BOARD;
    $main.replaceChildren(...nodes.flat().filter(Boolean));
  }
  function setDock(node) {
    $dock.replaceChildren(...(node ? [node] : []));
  }

  function drawHeader() {
    if (!me) { $header.replaceChildren(h("span", { class: "brand" }, BOARD)); return; }
    $header.replaceChildren(h("div", { class: "bar" },
      h("a", { class: "brand", href: "./" }, BOARD),
      h("p", { class: "whoami" }, h("span", { class: "whoami-label" }, "ログイン中 "), ...author(me.id)),
      h("nav", { "aria-label": "メニュー" },
        me.role === "admin" ? h("a", { href: "?view=admin" }, "管理") : null,
        h("a", { href: "?view=settings" }, "設定"))));
  }

  async function route(y) {
    const token = ++routeToken;
    if (view && view.destroy) view.destroy();
    view = null;
    setDock(null);
    const q = new URLSearchParams(location.search);
    const t = Number(q.get("t")) || 0;
    const v = q.get("view") || "";
    const alive = () => token === routeToken;
    show("", h("p", { class: "loading" }, "読み込み中"));
    try {
      if (!me) return loginView();
      if (t && v === "text") await textView(t, q, alive);
      else if (t && v === "search") await searchView(t, q, alive);
      else if (t && v === "edit") await editView(t, 0, alive);
      else if (t) await threadView(t, Number(q.get("r")) || 0, alive);
      else if (v === "file") await fileView(Number(q.get("f")) || 0, Number(q.get("n")) || 0, alive);
      else if (v === "new") await editView(0, Number(q.get("from")) || 0, alive, q.get("c") || "");
      else if (v === "admin") await adminView(alive);
      else if (v === "settings") settingsView();
      else await listView(v === "archive", q.get("c") || "", alive);
      if (alive() && typeof y === "number") scrollTo(0, y);
      else if (alive() && !(t && !v)) scrollTo(0, 0);
    } catch (error) {
      if (!alive()) return;
      show("エラー", h("div", { class: "notice", role: "alert" },
        h("p", {}, explain(error)),
        button("もう一度読み込む", () => route())));
    }
  }

  const notFound = (text) => show("見つかりません", h("div", { class: "notice" }, h("p", {}, text), h("a", { href: "./" }, "スレッド一覧へ")));
  const adminOnly = () => me.role === "admin" || (show("権限がありません", h("div", { class: "notice" }, h("p", {}, "このページは管理者だけが使えます。"), h("a", { href: "./" }, "スレッド一覧へ"))), false);

  // ---------- ログイン ----------

  function loginView(message) {
    const err = h("p", { class: "form-error", role: "alert" }, message || "");
    const email = h("input", { id: "email", type: "email", autocomplete: "username", inputmode: "email", autocapitalize: "off", required: true });
    const pass = h("input", { id: "password", type: "password", autocomplete: "current-password", required: true });
    const submit = h("button", { type: "submit", class: "primary" }, "ログイン");
    drawHeader();
    show("ログイン", h("form", {
      class: "sheet login", novalidate: true,
      on: {
        submit: async (e) => {
          e.preventDefault();
          if (submit.disabled) return;
          err.textContent = "";
          if (!email.value.trim() || !pass.value) { err.textContent = "メールアドレスとパスワードを入力してください。"; return; }
          submit.disabled = true; submit.textContent = "確認中";
          const { error } = await db.auth.signInWithPassword({ email: email.value.trim(), password: pass.value });
          if (!error) {
            pass.value = "";
            try { await enter(); return; } catch (e2) { err.textContent = explain(e2); }
          } else {
            err.textContent = /invalid|credentials/i.test(error.message) ? "メールアドレスまたはパスワードが違います。" : explain(error);
          }
          submit.disabled = false; submit.textContent = "ログイン";
        },
      },
    },
    h("h1", {}, "ログイン"),
    h("p", { class: "sub" }, "登録された参加者だけが利用できます。"),
    h("label", { for: "email" }, "メールアドレス"), email,
    h("label", { for: "password" }, "パスワード"), pass,
    err, submit));
  }

  async function loadMembers() {
    const { data: { session } } = await db.auth.getSession();
    if (!session) { me = null; members = new Map(); return false; }
    const rows = await run(db.from("sc_members").select("id,user_id,name,icon,color,kind,role,is_active,created_at").order("created_at"));
    members = new Map(rows.map((m) => [m.id, m]));
    me = rows.find((m) => m.user_id === session.user.id && m.is_active) || null;
    return true;
  }

  async function enter() {
    const signedIn = await loadMembers();
    if (signedIn && !me) {
      await signOut();
      loginView("このアカウントは、この掲示板を利用できません。");
      return;
    }
    drawHeader();
    if (me) connect();
    await route();
  }

  async function signOut() {
    if (db.getChannels().length) await db.removeAllChannels().catch(() => {});
    channelOk = false;
    // この端末のログインだけを終える
    try { await db.auth.signOut({ scope: "local" }); } catch { /* 通信できなくても端末側は消す */ }
    store.wipe();
    me = null; members = new Map();
    if (view && view.destroy) view.destroy();
    view = null;
    setDock(null);
    $main.replaceChildren();
    drawHeader();
  }

  // ---------- リアルタイム ----------

  async function connect() {
    // 掃除は非同期でソケットごと閉じるため、終わるのを待ってからつなぐ
    if (db.getChannels().length) await db.removeAllChannels();
    if (!me) return;
    db.channel("sushi")
      .on("postgres_changes", { event: "INSERT", schema: "public", table: "sc_posts" }, (p) => view && view.onPost && view.onPost(p.new))
      .on("postgres_changes", { event: "UPDATE", schema: "public", table: "sc_posts" }, (p) => view && view.onPost && view.onPost(p.new))
      .on("postgres_changes", { event: "*", schema: "public", table: "sc_threads" }, () => view && view.onThread && view.onThread())
      .subscribe((s) => {
        const was = channelOk;
        channelOk = s === "SUBSCRIBED";
        if (channelOk && !was) refresh();
      });
  }

  // 接続が切れていた間の取りこぼしを拾う
  async function refresh() {
    if (!me || !view || !view.refresh || document.visibilityState !== "visible") return;
    try { await view.refresh(); } catch { /* 次の機会に取り直す */ }
  }
  document.addEventListener("visibilitychange", refresh);
  window.addEventListener("online", refresh);
  setInterval(() => { if (!channelOk) refresh(); }, 15000);
  setInterval(refresh, 120000);

  // 閲覧中にアカウントが停止されたら、画面から会話を消す
  async function checkAccess() {
    await loadMembers();
    if (me) return true;
    await signOut();
    loginView("このアカウントは、この掲示板を利用できません。");
    return false;
  }

  // ---------- スレッド一覧 ----------

  const SORTS = {
    updated: ["更新が新しい順", (a, b) => b.last_post_at.localeCompare(a.last_post_at)],
    created: ["作成が新しい順", (a, b) => b.created_at.localeCompare(a.created_at)],
    oldest: ["作成が古い順", (a, b) => a.created_at.localeCompare(b.created_at)],
    count: ["レスが多い順", (a, b) => b.res_count - a.res_count],
    unread: ["未読が多い順", (a, b) => b.unread_count - a.unread_count],
  };

  const categoryOf = (t) => t.category || NO_CATEGORY;
  function sortCategories(names) {
    const rank = (n) => n === NO_CATEGORY ? 999 : CATEGORIES.indexOf(n) < 0 ? 998 : CATEGORIES.indexOf(n);
    return [...new Set(names)].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b, "ja"));
  }
  // カテゴリの選択欄。管理者だけ、新しいカテゴリを作れる
  function categorySelect(id, now, used, onpick) {
    const fill = (value) => s.replaceChildren(
      ...(value ? [] : [h("option", { value: "", selected: true }, "選んでください")]),
      ...sortCategories([...CATEGORIES, ...used.filter(Boolean), ...(value ? [value] : [])]).map((c) => h("option", { value: c, selected: c === value }, c)),
      ...(me.role === "admin" ? [h("option", { value: "+" }, "＋ 新しいカテゴリを作る")] : []));
    let last = now;
    const s = h("select", { id, on: { change: () => {
      if (s.value === "+") {
        const name = (prompt("新しいカテゴリの名前（20文字まで）") || "").trim().slice(0, 20);
        fill(name && name !== NO_CATEGORY ? name : last);
        if (!name || name === NO_CATEGORY) return;
      }
      last = s.value;
      if (onpick) onpick(s.value);
    } } });
    fill(now);
    return s;
  }

  async function listView(archived, category, alive) {
    const tabs = h("nav", { class: "cats", "aria-label": "カテゴリ" });
    const here = (c) => url({ view: archived ? "archive" : "", c });
    const list = h("ul", { class: "threads" });
    const empty = h("p", { class: "notice", hidden: true }, archived ? "過去ログはまだありません。" : "スレッドはまだありません。");
    let sort = store.get("sc-sort");
    if (!SORTS[sort]) sort = "updated";
    let rows = [];

    const draw = () => {
      const names = sortCategories(rows.map(categoryOf));
      if (category && !names.includes(category)) names.push(category);
      const tab = (c, list) => {
        const unread = list.reduce((n, t) => n + t.unread_count, 0);
        return h("a", { href: here(c), "aria-current": c === category ? "page" : null }, `${c || "すべて"} ${list.length}`, unread ? h("strong", { class: "unread" }, `未読${unread}`) : null);
      };
      tabs.replaceChildren(tab("", rows), ...names.map((c) => tab(c, rows.filter((t) => categoryOf(t) === c))));
      const shown = category ? rows.filter((t) => categoryOf(t) === category) : rows;
      const sorted = [...shown].sort((a, b) => (b.is_pinned - a.is_pinned) || SORTS[sort][1](a, b) || b.id - a.id);
      list.replaceChildren(...sorted.map((t) => h("li", {},
        h("a", { class: "thread-title", href: url({ t: t.id }) }, t.title),
        h("p", { class: "thread-meta" },
          t.unread_count ? h("strong", { class: "unread" }, `未読${t.unread_count}`) : null,
          h("span", {}, `${t.res_count}レス`),
          category ? null : h("span", {}, categoryOf(t)),
          t.is_pinned ? h("span", { class: "flag" }, icon("pin"), "ピン留め") : null,
          t.is_locked ? h("span", { class: "flag" }, icon("lock"), "ロック中") : null,
          t.res_count >= t.max_res ? h("span", {}, "上限到達") : null),
        h("p", { class: "thread-last" },
          t.last_post_by ? h("span", { class: "by" }, h("span", { class: "vh" }, "最新："), ...author(t.last_post_by)) : h("span", {}, "書き込みなし"),
          time(t.last_post_at)))));
      empty.hidden = shown.length > 0;
    };
    const load = async () => { rows = await run(db.rpc("sc_list_threads", { p_archived: archived })); };
    await load();
    if (!alive()) return;
    draw();

    const select = h("select", { id: "sort", on: { change: () => { sort = select.value; store.set("sc-sort", sort); draw(); } } },
      Object.entries(SORTS).map(([k, [label]]) => h("option", { value: k, selected: k === sort }, label)));
    show(archived ? "過去ログ" : "",
      h("div", { class: "page-head" },
        h("h1", {}, archived ? "過去ログ" : "スレッド一覧", category ? h("span", { class: "vh" }, `：${category}`) : null),
        h("div", { class: "tools" },
          h("label", { for: "sort", class: "vh" }, "並べ替え"), select,
          archived ? h("a", { href: "./" }, "一覧へ戻る") : h("a", { href: "?view=archive" }, "過去ログ"),
          !archived ? h("a", { href: url({ view: "new", c: category === NO_CATEGORY ? "" : category }) }, "スレッド作成") : null)),
      tabs, list, empty);

    let timer = 0;
    const later = () => { clearTimeout(timer); timer = setTimeout(refresh, 300); };
    view = {
      onThread: later,
      async refresh() {
        await load();
        if (!alive()) return;
        if (!rows.length && !(await checkAccess())) return;
        draw();
      },
      destroy() { clearTimeout(timer); },
    };
  }

  // ---------- スレッド ----------

  const getThread = (id) => run(db.from("sc_threads").select(THREAD_COLS).eq("id", id).maybeSingle());

  function threadState(t) {
    if (t.is_archived) return "このスレッドは過去ログです。書き込みはできません。";
    if (t.is_locked) return "このスレッドはロックされています。書き込みはできません。";
    if (t.res_count >= t.max_res) return `${t.max_res}レスに達したため、書き込みを終了しました。`;
    return "";
  }

  async function threadView(id, wanted, alive) {
    const mine = () => db.from("sc_posts").select("no").eq("thread_id", id).eq("author_id", me.id).is("deleted_at", null).order("no", { ascending: false }).limit(1).maybeSingle();
    let [thread, read, own] = await Promise.all([
      getThread(id),
      run(db.from("sc_reads").select("last_read_no").eq("thread_id", id).maybeSingle()),
      run(mine()),
    ]);
    if (!alive()) return;
    if (!thread) return notFound("このスレッドはありません。");

    const lastRead = read ? read.last_read_no : 0;
    let marked = lastRead;
    let ownNo = own ? own.no : 0;
    const first = await run(db.from("sc_posts").select("no").eq("thread_id", id).gt("no", lastRead).neq("author_id", me.id).is("deleted_at", null).order("no").limit(1).maybeSingle());
    const firstUnread = first ? first.no : 0;

    const posts = new Map();
    let lo = 1, hi = 0;               // 表示中の範囲（番号は欠番なし）
    let pendingNew = 0;
    let signedAt = Date.now();

    const $posts = h("section", { class: "posts", "aria-label": "レス一覧" });
    const $older = button("前のレスを読み込む", () => more(-1), { class: "more" });
    const $newer = button("次のレスを読み込む", () => more(1), { class: "more" });
    const $meta = h("p", { class: "sub thread-info" });
    const $empty = h("p", { class: "notice" }, "まだレスはありません。");

    const range = (a, b) => run(db.from("sc_posts").select(POST_COLS).eq("thread_id", id).gte("no", a).lte("no", b).order("no"));

    function postNode(p) {
      const no = p.no;
      const isMine = p.author_id === me.id;
      const body = h("div", { class: "body" });
      if (p.deleted_at) body.append(h("p", { class: "deleted" }, "このレスは削除されました"));
      else if (p.body) body.append(SushiMarkdown.render(p.body, { hrefFor: (n) => resUrl(id, n) }));
      return h("article", { id: "r" + no, "data-no": String(no), "aria-label": `レス${no} ${nameOf(p.author_id)}`, class: isMine ? "post mine" : "post" },
        h("header", {},
          h("a", { class: "no", href: resUrl(id, no), "aria-label": `レス${no}へのリンク` }, String(no)),
          h("span", { class: "author" }, ...author(p.author_id)),
          isMine ? h("span", { class: "you" }, "自分") : null,
          time(p.created_at)),
        body,
        p.deleted_at ? null : fileNodes(p.files),
        p.deleted_at ? null : h("footer", {},
          writable() ? button("返信", () => composer.insert(`>>${no}\n`), { "aria-label": `レス${no}に返信` }) : null,
          writable() ? button("引用", () => composer.insert(quote(p, body)), { "aria-label": `レス${no}を引用` }) : null,
          p.body ? button("コピー", () => copy(p.body, `レス${no}をコピーしました`), { "aria-label": `レス${no}をコピー` }) : null,
          me.role === "admin" ? button("削除", () => removePost(p), { "aria-label": `レス${no}を削除`, class: "danger" }) : null));
    }

    function quote(p, body) {
      const sel = getSelection();
      const part = sel && !sel.isCollapsed && body.contains(sel.anchorNode) && body.contains(sel.focusNode) ? sel.toString() : p.body;
      if (!part.trim()) return `>>${p.no}\n`;
      return `>>${p.no}\n` + part.trim().split("\n").map((l) => "> " + l).join("\n") + "\n";
    }

    async function removePost(p) {
      if (!confirm(`レス${p.no}（${nameOf(p.author_id)}）を削除します。本文は元に戻せません。`)) return;
      try { await run(db.rpc("sc_delete_post", { p_post_id: p.id })); if (p.files.length) await removeFiles(p.files.map((f) => f.path)); view.onPost({ ...p, thread_id: id, body: "", files: [], deleted_at: new Date().toISOString() }); say(`レス${p.no}を削除しました`); }
      catch (e) { say(explain(e), true); }
    }

    function drawMeta() {
      const after = ownNo ? thread.res_count - ownNo : 0;
      $meta.replaceChildren(
        h("span", {}, `${thread.res_count}レス（上限${thread.max_res}）`),
        thread.is_pinned ? h("span", { class: "flag" }, icon("pin"), "ピン留め") : null || "",
        thread.is_locked ? h("span", { class: "flag" }, icon("lock"), "ロック中") : null || "",
        ownNo ? h("span", { id: "own-info" }, "自分の最終レス ", h("a", { class: "anchor", href: resUrl(id, ownNo) }, `>>${ownNo}`), `（その後${after}件）`) : h("span", { id: "own-info" }, "自分のレスはまだありません"));
      $older.hidden = lo <= 1;
      $newer.hidden = hi >= thread.res_count;
      $empty.hidden = thread.res_count > 0;
    }

    function add(rows) {
      for (const p of rows) {
        const old = document.getElementById("r" + p.no);
        const node = postNode(p);
        posts.set(p.no, p);
        if (old) { old.replaceWith(node); continue; }
        let next = null;
        for (const e of $posts.children) if (Number(e.dataset.no) > p.no) { next = e; break; }
        $posts.insertBefore(node, next);
      }
      const line = $posts.querySelector(".unread-line");
      const target = firstUnread && $posts.querySelector("#r" + firstUnread);
      if (line) line.remove();
      if (target) target.before(h("p", { class: "unread-line", id: "unread" }, "ここから未読"));
      drawDays();
      if (rows.some((p) => p.files && p.files.length)) signFiles({ querySelectorAll: (q) => rows.flatMap((p) => [...(document.getElementById("r" + p.no) || $posts).querySelectorAll(q)]) }).catch(() => {});
    }

    // トーク表示では、日付が変わるところに区切りを入れる
    function drawDays() {
      for (const e of $posts.querySelectorAll(".day-line")) e.remove();
      if (!isTalk()) return;
      let last = "";
      for (const e of $posts.querySelectorAll("article")) {
        const day = fmt(posts.get(Number(e.dataset.no)).created_at).split(" ")[0];
        if (day !== last) e.before(h("p", { class: "day-line" }, day));
        last = day;
      }
    }
    const viewButton = button("", () => {
      const seen = [...$posts.querySelectorAll("article")].find((e) => e.getBoundingClientRect().bottom > 60);
      const end = nearBottom();
      store.set("sc-view", isTalk() ? "board" : "talk");
      applyView(); drawDays(); drawViewButton();
      if (end) scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" });
      else if (seen && scrollY > 200) seen.scrollIntoView({ block: "start", behavior: "instant" });
    });
    const drawViewButton = () => { viewButton.textContent = isTalk() ? "掲示板表示にする" : "トーク表示にする"; };
    drawViewButton();
    // トーク表示では、吹き出しを押すと返信などのボタンが出る
    $posts.addEventListener("click", (e) => {
      if (!isTalk() || e.target.closest("a, button") || !getSelection().isCollapsed) return;
      const a = e.target.closest("article");
      if (!a) return;
      const open = !a.classList.contains("open");
      for (const x of $posts.querySelectorAll(".open")) x.classList.remove("open");
      a.classList.toggle("open", open);
    });

    async function openWindow(a, b) {
      a = Math.max(1, a); b = Math.min(thread.res_count, b);
      const rows = b >= a ? await range(a, b) : [];
      if (!alive()) return;
      $posts.replaceChildren(); posts.clear();
      lo = a; hi = rows.length ? rows[rows.length - 1].no : a - 1;
      add(rows); drawMeta(); markRead(true);
    }

    async function more(dir) {
      const btn = dir < 0 ? $older : $newer;
      btn.disabled = true;
      try {
        if (dir < 0) {
          const a = Math.max(1, lo - PAGE);
          const rows = await range(a, lo - 1);
          if (!alive()) return;
          const anchorEl = $posts.querySelector("article"), top = anchorEl ? anchorEl.getBoundingClientRect().top : 0;
          add(rows); lo = a; drawMeta();
          if (anchorEl && anchorEl.isConnected) scrollBy({ top: anchorEl.getBoundingClientRect().top - top, behavior: "instant" });
        } else {
          const rows = await range(hi + 1, hi + PAGE);
          if (!alive()) return;
          if (rows.length) hi = rows[rows.length - 1].no;
          add(rows); drawMeta(); markRead(true);
        }
      } catch (e) { say(explain(e), true); }
      btn.disabled = false;
    }

    const nearBottom = () => innerHeight + scrollY >= document.documentElement.scrollHeight - 160;

    // 画面に出したところまでを既読にする
    function markRead(force) {
      if (document.visibilityState !== "visible" || hi <= marked) return;
      if (!force && !nearBottom()) return;
      if (lo > marked + 1 && hi < thread.res_count) return;   // 未読を飛ばして途中を開いただけの場合
      const no = hi;
      marked = no;
      db.rpc("sc_mark_read", { p_thread_id: id, p_no: no }).then(({ error }) => { if (error && marked === no) marked = lastRead; });
    }

    function focusRes(no) {
      const e = document.getElementById("r" + no);
      if (!e) return;
      e.scrollIntoView({ block: "start", behavior: "instant" });
      for (const x of $posts.querySelectorAll(".target")) x.classList.remove("target");
      e.classList.add("target");
      e.tabIndex = -1; e.focus({ preventScroll: true });
    }

    async function jump(no, from) {
      if (no < 1 || no > thread.res_count) { say(`レス${no}はありません`, true); return; }
      try {
        if (no < lo || no > hi) await openWindow(no - 10, no + PAGE - 11);
        if (!alive()) return;
        history.replaceState({}, "", resUrl(id, no));
        focusRes(no);
        composer.back(from);
      } catch (e) { say(explain(e), true); }
    }

    async function toLatest() {
      try {
        thread = (await getThread(id)) || thread;
        if (hi < thread.res_count) {
          if (thread.res_count - hi <= PAGE && hi >= lo) { const rows = await range(hi + 1, thread.res_count); if (rows.length) hi = rows[rows.length - 1].no; add(rows); }
          else await openWindow(thread.res_count - PAGE + 1, thread.res_count);
        }
        if (!alive()) return;
        pendingNew = 0; composer.news(0); drawMeta();
        scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" });
        markRead(true);
      } catch (e) { say(explain(e), true); }
    }

    // 新着の取り込み。通知の順番や抜けに左右されないよう、必ず番号の続きから取り直す
    let busy = null, again = false;
    function sync() {
      if (busy) { again = true; return busy; }
      busy = (async () => {
        do {
          again = false;
          const latest = await getThread(id);
          if (!alive()) return;
          if (!latest) {
            if (await checkAccess()) notFound("このスレッドは削除されました。");
            return;
          }
          const wasWritable = threadState(thread);
          const before = thread.res_count;
          const atEnd = hi >= before;
          thread = latest;
          if (threadState(thread) !== wasWritable) composer.draw();
          if (atEnd && thread.res_count > hi) {
            const stick = nearBottom();
            const rows = await range(hi + 1, Math.min(thread.res_count, hi + 200));
            if (!alive()) return;
            if (rows.length) hi = rows[rows.length - 1].no;
            add(rows);
            if (hi < thread.res_count) again = true;
            const others = rows.filter((p) => p.author_id !== me.id).length;
            if (rows.some((p) => p.author_id === me.id)) ownNo = Math.max(ownNo, ...rows.filter((p) => p.author_id === me.id).map((p) => p.no));
            if (stick) { scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" }); markRead(true); }
            else if (others) { pendingNew += others; composer.news(pendingNew); }
          } else if (!atEnd && thread.res_count > before) {
            pendingNew += thread.res_count - before; composer.news(pendingNew);
          }
          drawMeta();
        } while (again);
      })().finally(() => { busy = null; });
      return busy;
    }

    const writable = () => !threadState(thread);
    const composer = makeComposer({
      id, get thread() { return thread; },
      unread: firstUnread, own: () => ownNo,
      jump, toLatest,
      async posted(p) {
        ownNo = Math.max(ownNo, p.no);
        await sync();
        if (!alive()) return;
        if (hi < p.no) await toLatest();
        else { scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" }); markRead(true); }
        say(`投稿しました（レス${p.no}）`);
      },
    });

    show(thread.title,
      h("div", { class: "thread-head" },
        h("p", { class: "crumb" }, h("a", { href: thread.is_archived ? "?view=archive" : "./" }, thread.is_archived ? "過去ログ" : "スレッド一覧"), " ／ ", h("a", { href: url({ view: thread.is_archived ? "archive" : "", c: categoryOf(thread) }) }, categoryOf(thread))),
        h("h1", {}, thread.title),
        $meta,
        thread.description ? h("p", { class: "description" }, thread.description) : null,
        thread.rules ? h("details", { open: !ownNo }, h("summary", {}, "ルール"), h("p", { class: "description" }, thread.rules)) : null,
        h("p", { class: "links" },
          viewButton,
          h("a", { href: url({ t: id, view: "text" }) }, "全文テキスト"),
          h("a", { href: url({ t: id, view: "search" }) }, "スレッド内検索"),
          me.role === "admin" ? h("a", { href: url({ t: id, view: "edit" }) }, "スレッド編集") : null)),
      $older, $posts, $empty, $newer);
    setDock(composer.node);

    // 一番下を見ているときに画像が読み込まれたら、下端に合わせ直す
    let atEnd = true;
    $posts.addEventListener("load", () => { if (atEnd) scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" }); }, true);
    const onScroll = () => { atEnd = nearBottom(); if (atEnd) { if (pendingNew && hi >= thread.res_count) { pendingNew = 0; composer.news(0); } markRead(); } };
    addEventListener("scroll", onScroll, { passive: true });

    view = {
      threadId: id, jump,
      onPost(p) {
        if (Number(p.thread_id) !== id) return;
        if (posts.has(p.no)) { if (p.deleted_at && !posts.get(p.no).deleted_at) add([{ ...posts.get(p.no), body: "", files: [], deleted_at: p.deleted_at }]); }
        else sync().catch(() => {});
      },
      onThread() { sync().catch(() => {}); },
      async refresh() {
        await sync();
        if (!alive() || hi < lo) return;
        if (Date.now() - signedAt > 50 * 60000) { signedAt = Date.now(); signFiles($posts).catch(() => {}); }
        const gone = await run(db.from("sc_posts").select("no,deleted_at").eq("thread_id", id).gte("no", lo).lte("no", hi).not("deleted_at", "is", null));
        if (!alive()) return;
        for (const g of gone) { const p = posts.get(g.no); if (p && !p.deleted_at) add([{ ...p, body: "", files: [], deleted_at: g.deleted_at }]); }
        markRead();
      },
      destroy() { removeEventListener("scroll", onScroll); composer.destroy(); },
    };

    // 最初に開く位置：指定レス → 未読の先頭 → 最新
    if (wanted >= 1 && wanted <= thread.res_count) {
      await openWindow(wanted - 10, wanted + PAGE - 11);
      if (alive()) focusRes(wanted);
    } else if (firstUnread && lastRead) {
      await openWindow(firstUnread - 5, firstUnread + PAGE - 6);
      const line = alive() && document.getElementById("unread");
      if (line) line.scrollIntoView({ block: "start", behavior: "instant" });
    } else if (firstUnread) {
      await openWindow(1, PAGE);
      if (alive()) scrollTo(0, 0);
    } else {
      await openWindow(thread.res_count - PAGE + 1, thread.res_count);
      if (alive()) scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" });
    }
    if (wanted > thread.res_count) say(`レス${wanted}はまだありません`, true);
  }

  // ---------- 投稿欄 ----------

  const newId = () => crypto.randomUUID ? crypto.randomUUID() : ([1e7] + -1e3 + -4e3 + -8e3 + -1e11).replace(/[018]/g, (c) => (c ^ crypto.getRandomValues(new Uint8Array(1))[0] & 15 >> c / 4).toString(16));

  function makeComposer(ctx) {
    const key = `sc-draft-${me.id}-${ctx.id}`;
    let draft = { body: "", cid: newId() };
    try { const d = JSON.parse(store.get(key)); if (d && typeof d.body === "string" && d.cid) draft = d; } catch { /* 壊れた下書きは捨てる */ }
    let sending = false;

    const text = h("textarea", { id: "body", rows: "1", maxlength: "20000", "aria-label": `本文（${me.name}として投稿）`, placeholder: `${me.name}として書き込む`, enterkeyhint: "enter" });
    text.value = draft.body;
    const err = h("p", { class: "form-error", role: "alert" });
    const submit = h("button", { type: "submit", class: "primary" }, "投稿する");
    const expand = button("広げる", () => {
      const on = form.classList.toggle("tall");
      expand.textContent = on ? "縮める" : "広げる"; expand.setAttribute("aria-pressed", String(on)); fit(); text.focus();
    }, { "aria-pressed": "false" });
    // 添付：選んだ時点では端末の中だけ。投稿するときに送る
    let files = [];
    const picked = h("ul", { class: "picked", "aria-label": "添付するファイル" });
    const drawPicked = () => picked.replaceChildren(...files.map((f) => h("li", {}, h("span", {}, `${f.name}（${sizeText(f.blob.size)}）`),
      button("外す", () => { if (sending) return; files = files.filter((x) => x !== f); draft.cid = newId(); drawPicked(); }, { "aria-label": `${f.name}を外す` }))));
    const pick = async (list) => {
      err.textContent = "";
      for (const file of list) {
        if (files.length >= MAX_FILES) { err.textContent = `添付できるのは${MAX_FILES}つまでです。`; break; }
        try { files.push(await prepare(file)); draft.cid = newId(); drawPicked(); } catch (e) { err.textContent = explain(e); }
      }
    };
    const input = h("input", { type: "file", id: "attach", class: "offscreen", multiple: true, accept: "image/jpeg,image/png,image/gif,image/webp,video/mp4,video/quicktime,video/webm,.mp4,.m4v,.mov,.webm,.pdf,.txt,.md,.csv,.json,.zip,.docx,.xlsx", "aria-label": "ファイルを添付",
      on: { change: async () => { const l = [...input.files]; input.value = ""; await pick(l); } } });
    text.addEventListener("paste", (e) => { const l = [...((e.clipboardData && e.clipboardData.files) || [])]; if (l.length) { e.preventDefault(); pick(l); } });
    const news = button("", () => ctx.toLatest(), { class: "pill", hidden: true });
    const back = button("", () => {}, { class: "pill", hidden: true });
    let backTo = 0;
    back.addEventListener("click", () => { const n = backTo; ctx.jump(n, 0); });

    const save = () => { if (text.value) store.set(key, JSON.stringify(draft)); else store.del(key); };
    const fit = () => { text.style.height = "auto"; if (!form.classList.contains("tall")) text.style.height = Math.min(text.scrollHeight + 2, innerHeight * 0.34) + "px"; else text.style.height = ""; };
    // 内容が変わったら別の投稿。同じ内容の再送なら同じIDのままなので二重にならない
    const changed = () => { draft = { body: text.value, cid: newId() }; save(); fit(); };
    text.addEventListener("input", () => { stopVoice(); err.textContent = ""; changed(); });
    text.addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.isComposing) { e.preventDefault(); form.requestSubmit(); } });

    // 音声入力：話した言葉を、カーソルの位置に文字で入れる。投稿は自分で押す
    const Speech = window.SpeechRecognition || window.webkitSpeechRecognition;
    let voice = null;
    const stopVoice = () => { if (!voice) return; const v = voice; voice = null; clearTimeout(v.timer); try { v.rec.abort(); } catch { /* 始まる前 */ } mic.textContent = "音声"; mic.setAttribute("aria-pressed", "false"); };
    const noVoice = (m) => { stopVoice(); err.textContent = m + "キーボードのマイクのボタンなら、ここでも音声で入力できます。"; };
    const mic = button("音声", () => {
      if (voice) return stopVoice();
      if (sending) return;
      err.textContent = "";
      const rec = new Speech(), at = text.selectionStart, before = text.value.slice(0, at), after = text.value.slice(text.selectionEnd);
      const v = voice = { rec, timer: setTimeout(() => { if (voice === v) noVoice("音声入力を始められませんでした。"); }, 8000) };
      rec.lang = "ja-JP"; rec.interimResults = true;
      rec.continuous = !/Android/.test(navigator.userAgent);   // Androidは続けて聞くと同じ言葉が重なるため、一息ずつ
      rec.onstart = () => { if (voice === v) { clearTimeout(v.timer); say("音声入力を始めました"); } };
      rec.onresult = (e) => {
        if (voice !== v) return;
        clearTimeout(v.timer);
        const said = [...e.results].map((x) => x[0].transcript).join("");
        text.value = before + said + after; changed();
        text.setSelectionRange(before.length + said.length, before.length + said.length); text.scrollTop = text.scrollHeight;
      };
      rec.onerror = (e) => {
        if (voice !== v || e.error === "aborted") return;
        if (e.error === "no-speech") { stopVoice(); err.textContent = "声が聞き取れませんでした。もう一度「音声」を押してください。"; }
        else if (e.error === "not-allowed") noVoice("マイクが許可されていません。");
        else noVoice("この開き方では音声入力を使えません。");
      };
      rec.onend = () => { if (voice === v) stopVoice(); };
      mic.textContent = "止める"; mic.setAttribute("aria-pressed", "true");
      try { rec.start(); } catch { noVoice("音声入力を始められませんでした。"); }
    }, { class: "mic", "aria-label": "音声入力", "aria-pressed": "false" });

    const form = h("form", { class: "composer", "aria-label": "投稿欄", novalidate: true, on: { submit: async (e) => {
      e.preventDefault();
      if (sending) return;
      stopVoice();
      err.textContent = "";
      if (!text.value.trim() && !files.length) { err.textContent = "本文を入力してください。"; text.focus(); return; }
      if (text.value !== draft.body) changed();   // 自動入力などで input が届かなかった場合
      sending = true; submit.disabled = true; text.readOnly = true; submit.textContent = "送信中";
      let post = null;
      try {
        for (const [i, f] of files.entries()) {
          if (f.path) continue;              // 送り直しのときは、送れた分を飛ばす
          submit.textContent = `送信中 ${i + 1}/${files.length}`;
          const path = `${me.id}/${newId()}.${f.ext}`;
          await run(db.storage.from(BUCKET).upload(path, f.blob, { contentType: f.mime, upsert: false }));
          f.path = path;
        }
        post = await run(db.rpc("sc_create_post", { p_thread_id: ctx.id, p_body: draft.body, p_client_id: draft.cid, p_files: files.map((f) => ({ path: f.path, name: f.name })) }).abortSignal(AbortSignal.timeout(20000)));
      } catch (error) {
        err.textContent = "投稿できませんでした。入力内容は残っています。" + explain(error);
      }
      sending = false; submit.disabled = false; text.readOnly = false; submit.textContent = "投稿する";
      if (post) {
        text.value = ""; files = []; drawPicked(); changed();
        if (form.classList.contains("tall")) expand.click();
        try { await ctx.posted(post); } catch { say(`投稿しました（レス${post.no}）`); }
      }
    } } },
    err, picked, text,
    h("div", { class: "composer-tools" },
      button("引用", () => {
        // 選択した行（なければカーソル行）の頭に引用記号をつける
        const v = text.value, a = v.lastIndexOf("\n", text.selectionStart - 1) + 1;
        let b = v.indexOf("\n", text.selectionEnd); if (b < 0) b = v.length;
        const q = v.slice(a, b).split("\n").map((l) => "> " + l).join("\n");
        text.setRangeText(q, a, b, "end"); changed(); text.focus();
      }, { "aria-label": "選択した行を引用にする" }),
      expand, h("label", { for: "attach", class: "attach" }, "ファイル"), input, Speech ? mic : null, submit));

    const nav = h("nav", { class: "jumps", "aria-label": "スレッド内の移動" },
      ctx.unread ? button("未読へ", () => ctx.jump(ctx.unread, 0)) : null,
      button("自分の最終へ", () => ctx.own() ? ctx.jump(ctx.own(), 0) : say("自分のレスはまだありません"), { "aria-label": "自分の最終レスへ" }),
      button("最新へ", () => ctx.toLatest(), { "aria-label": "最新レスへ" }));
    const pills = h("div", { class: "pills" }, back, news);
    const slot = h("div");
    const node = h("div", { class: "dock-inner" }, pills, nav, slot);

    const api = {
      node,
      draw() {
        const closed = threadState(ctx.thread);
        const next = ctx.thread.next_thread_id;
        if (closed) slot.replaceChildren(h("p", { class: "closed" }, closed, next ? h("a", { href: url({ t: next }) }, "次スレへ") : ""));
        else slot.replaceChildren(form);
      },
      insert(s) {
        const at = document.activeElement === text ? text.selectionStart : text.value.length;
        const lead = at > 0 && text.value[at - 1] !== "\n" ? "\n" : "";
        text.setRangeText(lead + s, at, at, "end"); changed();
        text.focus(); text.scrollTop = text.scrollHeight;
      },
      news(n) { news.hidden = !n; news.textContent = n ? `新着${n}件を見る` : ""; if (n) say(`新着レスが${n}件あります`); },
      back(no) { backTo = no; back.hidden = !no; back.textContent = no ? `>>${no}へ戻る` : ""; },
      destroy() { stopVoice(); ro.disconnect(); },
    };
    const ro = new ResizeObserver(() => document.documentElement.style.setProperty("--dock", node.offsetHeight + "px"));
    ro.observe(node);
    api.draw();
    requestAnimationFrame(fit);
    return api;
  }

  // iPhoneのキーボードに投稿欄が隠れないよう、見えている範囲の下端に合わせる
  if (window.visualViewport) {
    const vv = visualViewport;
    const place = () => {
      const gap = vv.scale > 1.01 ? 0 : Math.max(0, innerHeight - vv.height - vv.offsetTop);
      document.documentElement.style.setProperty("--kb", gap + "px");
      document.documentElement.classList.toggle("keyboard", gap > 100);
    };
    vv.addEventListener("resize", place);
    vv.addEventListener("scroll", place);
  }

  // ---------- 添付ファイル ----------

  const sizeText = (n) => n >= 1048576 ? (n / 1048576).toFixed(1) + "MB" : Math.max(1, Math.round(n / 1024)) + "KB";
  const extOf = (name) => (/\.([a-z0-9]+)$/i.exec(name) || ["", ""])[1].toLowerCase();

  // 写真は撮影場所などの情報を落とし、大きすぎれば縮める
  async function prepare(file) {
    const ext = extOf(file.name);
    const photo = /^image\/(jpeg|webp|hei[cf])$/.test(file.type) || /^hei[cf]$/.test(ext) || (file.type === "image/png" && file.size > 3 * 1024 * 1024);
    if (photo) {
      try {
        const img = await createImageBitmap(file, { imageOrientation: "from-image" });
        const k = Math.min(1, 2400 / Math.max(img.width, img.height));
        const c = h("canvas", { width: Math.round(img.width * k), height: Math.round(img.height * k) });
        const g = c.getContext("2d");
        g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height);
        g.drawImage(img, 0, 0, c.width, c.height);
        const blob = await new Promise((ok) => c.toBlob(ok, "image/jpeg", 0.86));
        if (blob) return { blob, name: file.name.replace(/\.[^.]+$/, "") + ".jpg", mime: "image/jpeg", ext: "jpg" };
      } catch { /* 下で断る */ }
      throw new Error(`「${file.name}」を写真として読み込めませんでした。`);
    }
    const mime = TYPES[ext];
    if (!mime) throw new Error(`「${file.name}」は添付できない種類です。画像・動画・PDF・テキスト・Word・Excel・ZIPが使えます。`);
    const video = mime.startsWith("video/"), limit = video ? MAX_VIDEO : MAX_SIZE;
    if (file.size > limit) throw new Error(`「${file.name}」は大きすぎます（${sizeText(file.size)}）。${video ? "動画は50MB" : "ファイルは20MB"}までです。`);
    if (!file.size) throw new Error(`「${file.name}」は空のファイルです。`);
    return { blob: video && ext !== "webm" ? await hidePlace(file) : file, name: file.name, mime, ext };
  }

  // 動画（mp4・mov）に入っている撮影場所や機種名を消す。
  // 目次の中の情報欄を同じ大きさのまま「空き」に変えるので、映像と音には触らない
  async function hidePlace(file) {
    const str = (v, p) => String.fromCharCode(v.getUint8(p), v.getUint8(p + 1), v.getUint8(p + 2), v.getUint8(p + 3));
    const boxes = (v, p, end, fn) => {
      while (p + 8 <= end) {
        let size = v.getUint32(p), head = 8;
        if (size === 1 && p + 16 <= end) { size = Number(v.getBigUint64(p + 8)); head = 16; }
        if (size === 0) size = end - p;
        if (size < head || p + size > end) return;
        fn(str(v, p + 4), p, p + head, p + size);
        p += size;
      }
    };
    const clean = (v, from, to) => boxes(v, from, to, (type, at, body, end) => {
      if (type === "udta" || type === "meta") { for (let i = body; i < end; i++) v.setUint8(i, 0); [102, 114, 101, 101].forEach((c, i) => v.setUint8(at + 4 + i, c)); }
      else if (type === "trak") clean(v, body, end);
    });
    const parts = [];
    for (let p = 0; p < file.size;) {
      const v = new DataView(await file.slice(p, p + 16).arrayBuffer());
      if (v.byteLength < 8) { parts.push(file.slice(p)); break; }
      let size = v.getUint32(0);
      if (size === 1 && v.byteLength === 16) size = Number(v.getBigUint64(8));
      if (size === 0) size = file.size - p;
      if (size < 8 || p + size > file.size) throw new Error(`「${file.name}」を動画として読み込めませんでした。`);
      const type = str(v, 4);
      if (["moov", "meta", "udta", "uuid"].includes(type)) {
        const box = new DataView(await file.slice(p, p + size).arrayBuffer());
        if (type === "moov") clean(box, v.getUint32(0) === 1 ? 16 : 8, size);
        else { for (let i = v.getUint32(0) === 1 ? 16 : 8; i < size; i++) box.setUint8(i, 0); [102, 114, 101, 101].forEach((c, i) => box.setUint8(4 + i, c)); }
        parts.push(box.buffer);
      } else parts.push(file.slice(p, p + size));
      p += size;
    }
    return new Blob(parts, { type: file.type });
  }

  // 期限つきのURLを発行して、画像とリンクに入れる
  async function signFiles(root) {
    const els = [...root.querySelectorAll("[data-path]")];
    if (!els.length) return;
    const paths = [...new Set(els.map((e) => e.dataset.path))];
    for (let i = 0; i < paths.length; i += 100) {
      const { data } = await db.storage.from(BUCKET).createSignedUrls(paths.slice(i, i + 100), 3600);
      const map = new Map((data || []).map((d) => [d.path, d.signedUrl]));
      for (const e of els) { const u = map.get(e.dataset.path); 
        if (!u) continue;
        if (e.tagName === "IMG") e.src = u;
        else if (e.tagName !== "VIDEO") e.href = u;
        else if (e.paused && !e.currentTime) e.src = u + "#t=0.001";   // 見ている途中の動画は差し替えない。#tは最初のコマを出すため
      }
    }
  }

  function fileNodes(files) {
    if (!files || !files.length) return null;
    return h("ul", { class: "files", "aria-label": "添付ファイル" }, files.map((f) => {
      const image = f.mime.startsWith("image/");
      if (f.mime.startsWith("video/")) {
        const link = h("a", { "data-path": f.path, target: "_blank", rel: "noopener noreferrer" }, `${f.name}（${sizeText(f.size)}）`);
        const note = h("p", { class: "video-note", hidden: true }, "この端末では、ここで再生できない動画です。下の名前から開いてください。");
        return h("li", { class: "video" }, h("video", { "data-path": f.path, controls: true, playsinline: "", preload: "metadata", "aria-label": `添付動画：${f.name}`, on: { error: () => { note.hidden = false; }, loadedmetadata: () => { note.hidden = true; } } }), note, link);
      }
      if (isText(f) || isZip(f)) return h("li", {}, h("a", { href: url({ view: "file", f: f.id }), class: "file" }, `${f.name}（${sizeText(f.size)}）`));
      return h("li", {}, h("a", { "data-path": f.path, target: "_blank", rel: "noopener noreferrer", class: image ? "image" : "file" },
        image ? h("img", { "data-path": f.path, alt: `添付画像：${f.name}`, loading: "lazy" }) : `${f.name}（${sizeText(f.size)}）`));
    }));
  }
  // テキストはブラウザに直接開かせると文字コードを間違えて化けるので、掲示板の中で読んで表示する
  const isText = (f) => ["txt", "md", "csv", "json"].includes(extOf(f.name));
  const isZip = (f) => extOf(f.name) === "zip";
  function decodeText(buf) {
    const b = new Uint8Array(buf);
    const as = (code) => new TextDecoder(code, { fatal: true }).decode(b);
    if (b[0] === 0xFF && b[1] === 0xFE) return as("utf-16le");
    if (b[0] === 0xFE && b[1] === 0xFF) return as("utf-16be");
    for (const code of ["utf-8", "euc-jp", "shift_jis"]) { try { return as(code); } catch { /* 次の文字コードを試す */ } }
    return new TextDecoder().decode(b);
  }
  // ZIPの目次だけを読む。中身は、開いた一つだけを取り出す
  const ZIP_MAX = 10 * 1024 * 1024;
  function zipList(buf) {
    const d = new DataView(buf), b = new Uint8Array(buf);
    let e = b.length - 22;
    while (e >= 0 && e > b.length - 65558 && d.getUint32(e, true) !== 0x06054b50) e--;
    if (e < 0 || d.getUint32(e, true) !== 0x06054b50) throw new Error("ZIPを読み取れませんでした。");
    const out = [];
    for (let i = 0, p = d.getUint32(e + 16, true), n = d.getUint16(e + 10, true); i < n; i++) {
      if (d.getUint32(p, true) !== 0x02014b50) throw new Error("ZIPを読み取れませんでした。");
      const nl = d.getUint16(p + 28, true), name = b.slice(p + 46, p + 46 + nl);
      const z = { name: decodeText(name), flags: d.getUint16(p + 8, true), method: d.getUint16(p + 10, true), packed: d.getUint32(p + 20, true), size: d.getUint32(p + 24, true), at: d.getUint32(p + 42, true) };
      p += 46 + nl + d.getUint16(p + 30, true) + d.getUint16(p + 32, true);
      if (!z.name.endsWith("/") && !/(^|\/)(__MACOSX\/|\._|\.DS_Store$)/.test(z.name)) out.push(z);
    }
    return out.sort((x, y) => x.name.localeCompare(y.name, "ja", { numeric: true })); // 「次のファイル」が話の順になるように
  }
  async function zipRead(buf, z) {
    if (z.flags & 1) throw new Error("パスワード付きのZIPは、ここでは開けません。");
    if (z.size > ZIP_MAX) throw new Error("大きすぎるため、ここでは開けません。");
    const d = new DataView(buf);
    if (d.getUint32(z.at, true) !== 0x04034b50) throw new Error("ZIPを読み取れませんでした。");
    const s = z.at + 30 + d.getUint16(z.at + 26, true) + d.getUint16(z.at + 28, true), raw = buf.slice(s, s + z.packed);
    if (z.method === 0) return raw;
    if (z.method !== 8 || !window.DecompressionStream) throw new Error("この形式のZIPは、ここでは開けません。");
    // 目次の大きさは信用せず、取り出しながら上限で止める
    const r = new Blob([raw]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader(), parts = [];
    for (let total = 0; ;) {
      const { done, value } = await r.read();
      if (done) return new Blob(parts).arrayBuffer();
      if ((total += value.length) > ZIP_MAX) { r.cancel(); throw new Error("大きすぎるため、ここでは開けません。"); }
      parts.push(value);
    }
  }
  const saveBlob = (blob, name) => {
    const u = URL.createObjectURL(blob);
    const a = h("a", { href: u, download: name }); document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(u), 60000);
  };

  async function fileView(id, n, alive) {
    const f = id ? await run(db.from("sc_files").select("id,path,name,size,post:sc_posts(thread_id,no)").eq("id", id).maybeSingle()) : null;
    if (!alive()) return;
    if (!f || !f.post || !(isText(f) || isZip(f))) return notFound("このファイルは開けません。");
    const buf = await (await run(db.storage.from(BUCKET).download(f.path))).arrayBuffer();
    if (!alive()) return;
    const back = h("a", { href: resUrl(f.post.thread_id, f.post.no) }, `レス${f.post.no}へ戻る`);
    if (!isZip(f)) return textPage(f.name, decodeText(buf), [back]);
    let list, content;
    try {
      list = zipList(buf);
      if (n) {
        if (!list[n - 1] || !isText(list[n - 1])) return notFound("このファイルは開けません。");
        content = decodeText(await zipRead(buf, list[n - 1]));
      }
    } catch (err) {
      if (!alive()) return;
      return show(f.name, h("div", { class: "thread-head" }, h("p", { class: "crumb" }, back), h("h1", {}, f.name),
        h("p", { class: "sub" }, err instanceof RangeError ? "ZIPを読み取れませんでした。" : err.message),
        h("p", { class: "links" }, button("ZIPを保存", () => saveBlob(new Blob([buf]), f.name)))));
    }
    if (!alive()) return;
    const at = (i) => url({ view: "file", f: f.id, n: i });
    if (n) {
      const near = (step) => { for (let i = n - 1 + step; list[i]; i += step) if (isText(list[i])) return i + 1; return 0; };
      const prev = near(-1), next = near(1);
      return textPage(list[n - 1].name, content, [h("a", { href: url({ view: "file", f: f.id }) }, `${f.name}の一覧へ戻る`)],
        [prev ? h("a", { href: at(prev) }, "前のファイル") : null, next ? h("a", { href: at(next) }, "次のファイル") : null]);
    }
    show(f.name,
      h("div", { class: "thread-head" },
        h("p", { class: "crumb" }, back),
        h("h1", {}, f.name),
        h("p", { class: "sub" }, `${list.length}個のファイル`),
        h("p", { class: "links" }, button("ZIPを保存", () => saveBlob(new Blob([buf]), f.name)))),
      h("ul", { class: "files zip", "aria-label": "ZIPの中身" }, list.map((z, i) => h("li", {},
        isText(z) ? h("a", { href: at(i + 1), class: "file" }, `${z.name}（${sizeText(z.size)}）`) : `${z.name}（${sizeText(z.size)}）`))));
  }
  function textPage(name, content, crumb, more) {
    // 端末のアプリでも化けないよう、UTF-8の目印をつけて保存する
    const mark = ["txt", "csv"].includes(extOf(name)) ? "\uFEFF" : "";
    show(name,
      h("div", { class: "thread-head" },
        h("p", { class: "crumb" }, ...crumb),
        h("h1", {}, name),
        h("p", { class: "links" }, ...(more || []), button("全文をコピー", () => copy(content, "コピーしました")),
          button("保存", () => saveBlob(new Blob([mark + content], { type: "text/plain;charset=utf-8" }), name.split("/").pop())))),
      h("pre", { class: "fulltext", "aria-label": "ファイルの中身" }, content));
  }
  async function removeFiles(paths) {
    for (let i = 0; i < paths.length; i += 100) await db.storage.from(BUCKET).remove(paths.slice(i, i + 100));
  }

  // ---------- 全文テキスト・検索 ----------

  async function allPosts(id, from) {
    const out = [];
    for (let after = (from || 1) - 1; ;) {
      const rows = await run(db.from("sc_posts").select(POST_COLS).eq("thread_id", id).gt("no", after).order("no").limit(500));
      out.push(...rows);
      if (rows.length < 500) return out;
      after = rows[rows.length - 1].no;
    }
  }
  const bodyOf = (p) => p.deleted_at ? "（このレスは削除されました）" : [p.body, ...(p.files || []).map((f) => `［添付：${f.name}］`)].filter(Boolean).join("\n");

  function asText(t, posts) {
    return [`スレッド：${t.title}`, t.description ? `説明：${t.description}` : "", t.rules ? `ルール：\n${t.rules}` : "", `レス数：${t.res_count}（日時は日本時間）`].filter(Boolean).join("\n")
      + "\n\n" + posts.map((p) => `${p.no}　${nameOf(p.author_id)}　${fmt(p.created_at)}\n${bodyOf(p)}`).join("\n\n") + "\n";
  }

  async function textView(id, q, alive) {
    const [t, read] = await Promise.all([getThread(id), run(db.from("sc_reads").select("last_read_no").eq("thread_id", id).maybeSingle())]);
    if (!alive()) return;
    if (!t) return notFound("このスレッドはありません。");
    const from = Math.max(1, Number(q.get("from")) || 1);
    const posts = await allPosts(id, from);
    if (!alive()) return;
    const last = read ? read.last_read_no : 0;
    const content = asText(t, posts);
    show(`${t.title}（テキスト）`,
      h("div", { class: "thread-head" },
        h("p", { class: "crumb" }, h("a", { href: url({ t: id }) }, "スレッドへ戻る")),
        h("h1", {}, `${t.title}（テキスト）`),
        h("p", { class: "links" },
          from > 1 ? h("a", { href: url({ t: id, view: "text" }) }, "最初から表示") : null,
          t.res_count > 100 ? h("a", { href: url({ t: id, view: "text", from: t.res_count - 99 }) }, "最新100件") : null,
          last && last < t.res_count ? h("a", { href: url({ t: id, view: "text", from: last + 1 }) }, `未読（${last + 1}以降）`) : null,
          button("表示中のテキストをコピー", () => copy(content, "コピーしました")))),
      h("pre", { class: "fulltext", "aria-label": "全文" }, content));
    const end = posts.length ? posts[posts.length - 1].no : 0;
    if (end > last && from <= last + 1 && document.visibilityState === "visible") db.rpc("sc_mark_read", { p_thread_id: id, p_no: end }).then(() => {});
  }

  async function searchView(id, q, alive) {
    const t = await getThread(id);
    if (!alive()) return;
    if (!t) return notFound("このスレッドはありません。");
    const word = (q.get("q") || "").trim();
    const rows = word ? await run(db.rpc("sc_search_posts", { p_thread_id: id, p_query: word })) : [];
    if (!alive()) return;
    const input = h("input", { id: "q", type: "search", enterkeyhint: "search", value: word });
    show(`${t.title}を検索`,
      h("div", { class: "thread-head" },
        h("p", { class: "crumb" }, h("a", { href: url({ t: id }) }, "スレッドへ戻る")),
        h("h1", {}, "スレッド内検索"),
        h("form", { class: "search", role: "search", on: { submit: (e) => { e.preventDefault(); go(url({ t: id, view: "search", q: input.value.trim() }), true); } } },
          h("label", { for: "q", class: "vh" }, `「${t.title}」の中を検索`), input, h("button", { type: "submit", class: "primary" }, "検索")),
        word ? h("p", { class: "sub" }, rows.length >= 200 ? "200件以上あります。新しい順に200件を表示しています。" : `${rows.length}件見つかりました`) : null),
      h("section", { class: "posts", "aria-label": "検索結果" }, rows.map((p) => {
        // 一致した前後だけを抜き出す
        const at = p.body.toLowerCase().indexOf(word.toLowerCase());
        const s = Math.max(0, at - 60), cut = p.body.slice(s, s + 200);
        const i = at - s;
        const body = at < 0 ? [cut] : [s ? "…" : "", cut.slice(0, i), h("mark", {}, cut.slice(i, i + word.length)), cut.slice(i + word.length)];
        return h("article", { class: "post" },
          h("header", {}, h("a", { class: "no", href: resUrl(id, p.no), "aria-label": `レス${p.no}を開く` }, String(p.no)), h("span", { class: "author" }, ...author(p.author_id)), time(p.created_at)),
          h("div", { class: "body" }, h("p", {}, ...body, s + 200 < p.body.length ? "…" : "")));
      })));
    if (!word) input.focus();
  }

  // ---------- 書き出し ----------

  function asMarkdown(t, posts) {
    return `# ${t.title}\n\n` + (t.description ? t.description + "\n\n" : "") + (t.rules ? `## ルール\n\n${t.rules}\n\n` : "") + "## ログ\n\n"
      + posts.map((p) => `### ${p.no}　${nameOf(p.author_id)}　${fmt(p.created_at)}\n\n${bodyOf(p)}\n`).join("\n");
  }
  function asJson(t, posts) {
    return {
      id: t.id, title: t.title, description: t.description, rules: t.rules, max_res: t.max_res, res_count: t.res_count,
      is_pinned: t.is_pinned, is_locked: t.is_locked, is_archived: t.is_archived, next_thread_id: t.next_thread_id, created_at: t.created_at,
      posts: posts.map((p) => ({ no: p.no, author: nameOf(p.author_id), author_kind: (members.get(p.author_id) || {}).kind || "", created_at: p.created_at, deleted: !!p.deleted_at, body: p.body, files: (p.files || []).map((f) => f.name) })),
    };
  }
  async function saveFile(name, content, type) {
    const file = new File([content], name, { type });
    // iPhoneのホーム画面版ではダウンロードが効かないことがあるため、共有シートを使う
    if (matchMedia("(pointer: coarse)").matches && navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file] }); return; } catch (e) { if (e.name === "AbortError") return; }
    }
    const href = URL.createObjectURL(file);
    const a = h("a", { href, download: name });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(href), 60000);
  }
  async function exportThread(id, kind) {
    try {
      const t = await getThread(id);
      const posts = await allPosts(id);
      const base = `uchinoco-ch_${id}_${new Date().toISOString().slice(0, 10)}`;
      if (kind === "md") await saveFile(base + ".md", asMarkdown(t, posts), "text/markdown");
      else await saveFile(base + ".json", JSON.stringify({ board: BOARD, exported_at: new Date().toISOString(), threads: [asJson(t, posts)] }, null, 2), "application/json");
    } catch (e) { say(explain(e), true); }
  }

  // ---------- 管理 ----------

  // 作成は参加者全員、編集と「上限・次スレ」の指定は管理者だけ
  async function editView(id, from, alive, category) {
    const admin = me.role === "admin";
    if (id && !adminOnly()) return;
    if (!admin) from = 0;
    const all = await run(db.from("sc_threads").select("id,title,category").order("id", { ascending: false }));
    const t = id ? await getThread(id) : null;
    const prev = from ? await getThread(from) : null;
    if (!alive()) return;
    if (id && !t) return notFound("このスレッドはありません。");
    const init = t || { title: prev ? nextTitle(prev.title) : "", description: prev ? prev.description : "", rules: prev ? prev.rules : "", max_res: prev ? prev.max_res : 1000 };

    const title = h("input", { id: "f-title", maxlength: "120", required: true, value: init.title });
    const cat = categorySelect("f-cat", t ? t.category : prev ? prev.category : category || "", all.map((x) => x.category));
    const desc = h("textarea", { id: "f-desc", rows: "3", maxlength: "2000" }); desc.value = init.description;
    const rules = h("textarea", { id: "f-rules", rows: "5", maxlength: "4000" }); rules.value = init.rules;
    const max = h("input", { id: "f-max", type: "number", inputmode: "numeric", min: "1", max: "10000", value: String(init.max_res) });
    const next = h("select", { id: "f-next" }, h("option", { value: "" }, "なし"), all.filter((x) => x.id !== id).map((x) => h("option", { value: String(x.id), selected: !!t && t.next_thread_id === x.id }, x.title)));
    const err = h("p", { class: "form-error", role: "alert" });
    const submit = h("button", { type: "submit", class: "primary" }, t ? "保存する" : "作成する");

    show(t ? "スレッド編集" : "スレッド作成",
      h("form", { class: "sheet", novalidate: true, on: { submit: async (e) => {
        e.preventDefault();
        err.textContent = "";
        const m = Number(max.value);
        if (!title.value.trim()) { err.textContent = "タイトルを入力してください。"; return; }
        if (!cat.value) { err.textContent = "カテゴリを選んでください。"; cat.focus(); return; }
        if (!Number.isInteger(m) || m < 1 || m > 10000) { err.textContent = "レス数の上限は1〜10000で入力してください。"; return; }
        submit.disabled = true;
        const row = { title: title.value.trim(), category: cat.value, description: desc.value.trim(), rules: rules.value.trim(), ...(admin ? { max_res: m, next_thread_id: next.value ? Number(next.value) : null } : {}) };
        try {
          const saved = await run((t ? db.from("sc_threads").update(row).eq("id", id) : db.from("sc_threads").insert(row)).select("id").single());
          if (prev) await run(db.from("sc_threads").update({ next_thread_id: saved.id }).eq("id", prev.id));
          go(url({ t: saved.id }), true);
          say(t ? "保存しました" : "スレッドを作成しました");
        } catch (e2) { err.textContent = explain(e2); submit.disabled = false; }
      } } },
      h("h1", {}, t ? "スレッド編集" : "スレッド作成"),
      prev ? h("p", { class: "sub" }, `「${prev.title}」の次スレとしてリンクします。`) : null,
      h("label", { for: "f-title" }, "タイトル"), title,
      h("label", { for: "f-cat" }, "カテゴリ"), cat,
      h("label", { for: "f-desc" }, "説明"), desc,
      h("label", { for: "f-rules" }, "ルール"), rules,
      admin ? [h("label", { for: "f-max" }, "レス数の上限"), max,
        h("label", { for: "f-next" }, "次スレ"), next] : null,
      err,
      h("div", { class: "actions" }, submit, h("a", { href: t ? url({ t: id }) : "./" }, "やめる"))));
  }
  function nextTitle(s) {
    const m = /^(.*?)(\d+)(\D*)$/.exec(s);
    return m ? m[1] + (Number(m[2]) + 1) + m[3] : s + " 2";
  }

  async function adminView(alive) {
    if (!adminOnly()) return;
    const threads = await run(db.from("sc_threads").select(THREAD_COLS).order("is_archived").order("id", { ascending: false }));
    if (!alive()) return;
    const again = async (msg) => { await loadMembers(); drawHeader(); const y = scrollY; await route(y); say(msg); };
    const act = async (fn, msg) => { try { await fn(); await again(msg); } catch (e) { say(explain(e), true); } };
    const update = (t, patch, msg) => act(() => run(db.from("sc_threads").update(patch).eq("id", t.id).select("id").single()), msg);

    const threadRow = (t) => h("li", {},
      h("a", { class: "thread-title", href: url({ t: t.id }) }, t.title),
      h("p", { class: "sub" }, [`${t.res_count}/${t.max_res}レス`, t.is_pinned && "ピン留め中", t.is_locked && "ロック中", t.is_archived && "過去ログ"].filter(Boolean).join("　")),
      h("div", { class: "row-actions", role: "group", "aria-label": `${t.title}の操作` },
        h("a", { href: url({ t: t.id, view: "edit" }) }, "編集"),
        h("label", { class: "pick" }, "カテゴリ", categorySelect("cat-" + t.id, t.category, threads.map((x) => x.category), (c) => update(t, { category: c }, `「${c}」に移しました`))),
        button(t.is_pinned ? "ピン留めを外す" : "ピン留めする", () => update(t, { is_pinned: !t.is_pinned }, t.is_pinned ? "ピン留めを外しました" : "ピン留めしました")),
        button(t.is_locked ? "ロックを解除する" : "ロックする", () => update(t, { is_locked: !t.is_locked }, t.is_locked ? "ロックを解除しました" : "ロックしました")),
        button(t.is_archived ? "過去ログから戻す" : "過去ログへ移す", () => update(t, { is_archived: !t.is_archived }, t.is_archived ? "一覧に戻しました" : "過去ログへ移しました")),
        t.next_thread_id ? null : h("a", { href: url({ view: "new", from: t.id }) }, "次スレを作る"),
        button("Markdown保存", () => exportThread(t.id, "md")),
        button("JSON保存", () => exportThread(t.id, "json")),
        button("削除", () => {
          if (confirm(`「${t.title}」と${t.res_count}件のレスをすべて削除します。元に戻せません。`)) act(async () => {
            const paths = (await allPosts(t.id)).flatMap((p) => p.files.map((f) => f.path));
            await run(db.from("sc_threads").delete().eq("id", t.id));
            await removeFiles(paths);
          }, "スレッドを削除しました");
        }, { class: "danger" })));

    const field = (id, label, input) => { input.id = id; return h("div", { class: "field" }, h("label", { for: id }, label), input); };
    const memberFields = (k, m) => ({
      name: h("input", { maxlength: "30", value: m.name || "" }),
      icon: h("input", { maxlength: "16", value: m.icon || "" }),
      kind: h("input", { maxlength: "30", value: m.kind || "" }),
      color: h("input", { type: "color", value: m.color || "#3E6652" }),
    });
    const layout = (k, f) => [field(k + "-name", "名前", f.name), field(k + "-icon", "アイコン", f.icon), field(k + "-kind", "種別", f.kind), field(k + "-color", "カラー", f.color)];

    const memberRow = (m) => {
      const f = memberFields(m.id, m);
      return h("li", {}, h("details", {},
        h("summary", {}, ...author(m.id), h("span", { class: "sub" }, `　${[m.kind, m.role === "admin" && m.kind !== "管理者" && "管理者", !m.is_active && "停止中"].filter(Boolean).join("　")}`)),
        h("form", { class: "member-form", novalidate: true, on: { submit: (e) => {
          e.preventDefault();
          act(() => run(db.from("sc_members").update({ name: f.name.value.trim(), icon: f.icon.value.trim(), kind: f.kind.value.trim(), color: f.color.value }).eq("id", m.id).select("id").single()), "保存しました");
        } } }, ...layout(m.id, f),
        h("div", { class: "actions" },
          h("button", { type: "submit", class: "primary" }, "保存する"),
          m.id === me.id ? null : button(m.is_active ? "アクセスを停止する" : "停止を解除する", () => {
            if (!m.is_active || confirm(`${m.name}のアクセスを停止します。閲覧も書き込みもすぐにできなくなります。`)) act(() => run(db.from("sc_members").update({ is_active: !m.is_active }).eq("id", m.id).select("id").single()), m.is_active ? "停止しました" : "停止を解除しました");
          }, { class: m.is_active ? "danger" : "" })))));
    };

    const nf = memberFields("new", {});
    const email = h("input", { type: "email", autocapitalize: "off", autocomplete: "off" });
    show("管理",
      h("div", { class: "page-head" }, h("h1", {}, "管理")),
      h("section", { class: "block", "aria-labelledby": "h-t" },
        h("div", { class: "block-head" }, h("h2", { id: "h-t" }, "スレッド"), h("a", { href: "?view=new" }, "スレッド作成")),
        threads.length ? h("ul", { class: "threads admin" }, threads.map(threadRow)) : h("p", { class: "notice" }, "スレッドはまだありません。")),
      h("section", { class: "block", "aria-labelledby": "h-m" },
        h("div", { class: "block-head" }, h("h2", { id: "h-m" }, "参加者")),
        h("ul", { class: "members" }, [...members.values()].map(memberRow),
          h("li", {}, h("details", {}, h("summary", {}, "参加者を追加"),
            h("p", { class: "sub" }, "先にSupabaseの Authentication → Users でアカウントを作成し、そのメールアドレスを入力します。"),
            h("form", { class: "member-form", novalidate: true, on: { submit: (e) => {
              e.preventDefault();
              if (!email.value.trim() || !nf.name.value.trim()) { say("メールアドレスと名前を入力してください。", true); return; }
              act(() => run(db.rpc("sc_add_member", { p_email: email.value, p_name: nf.name.value, p_icon: nf.icon.value, p_color: nf.color.value, p_kind: nf.kind.value })), "参加者を追加しました");
            } } }, field("new-email", "メールアドレス", email), ...layout("new", nf),
            h("div", { class: "actions" }, h("button", { type: "submit", class: "primary" }, "追加する"))))))));
  }

  // ---------- 設定 ----------

  function settingsView() {
    const cur = store.get("sc-theme") || "auto";
    const theme = h("select", { id: "theme", on: { change: () => { store.set("sc-theme", theme.value); applyTheme(); } } },
      [["auto", "端末に合わせる"], ["light", "ライト"], ["dark", "ダーク"]].map(([v, l]) => h("option", { value: v, selected: v === cur }, l)));
    show("設定", h("div", { class: "sheet" },
      h("h1", {}, "設定"),
      h("p", {}, "ログイン中：", ...author(me.id), me.kind ? `（${me.kind}）` : ""),
      h("label", { for: "theme" }, "表示"), theme,
      h("div", { class: "actions" }, button("ログアウト", async () => { await signOut(); location.replace("./"); }))));
  }

  // ---------- 起動 ----------

  async function start() {
    applyTheme();
    applyView();
    history.scrollRestoration = "manual";
    drawHeader();
    const c = window.SUSHI_CONFIG || {};
    if (!/^https?:\/\/[\w.:-]+\/?$/.test(c.supabaseUrl || "") || !/^[\w.-]+$/.test(c.supabaseKey || "")) {
      show("", h("div", { class: "notice" }, h("p", {}, "config.js にSupabaseのURLと公開キーを設定してください。")));
      return;
    }
    // 秘密のキーが貼られていたら動かさない
    let role = "";
    try { role = JSON.parse(atob(c.supabaseKey.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).role; } catch { /* 新形式のキー */ }
    if (c.supabaseKey.startsWith("sb_secret_") || role === "service_role") {
      show("", h("div", { class: "notice", role: "alert" }, h("p", {}, "config.js に秘密のキーが入っています。公開キーに差し替え、秘密のキーはSupabaseで作り直してください。")));
      return;
    }
    db = supabase.createClient(c.supabaseUrl.replace(/\/$/, ""), c.supabaseKey, { auth: { storageKey: "sc-auth", persistSession: true, autoRefreshToken: true, detectSessionInUrl: false } });
    // 別のタブでログアウト・期限切れになったら、この画面も閉じる
    db.auth.onAuthStateChange((event) => {
      if (event === "SIGNED_OUT" && me) { store.wipe(); location.replace("./"); }
    });
    try { await enter(); }
    catch (e) { show("エラー", h("div", { class: "notice", role: "alert" }, h("p", {}, explain(e)), button("もう一度読み込む", () => location.reload()))); }
  }
  start();
})();
