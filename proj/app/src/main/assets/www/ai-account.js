/* ============================================================
 * VCI 工作台 v0.21 · 账号登录与中转站接入
 * 分类：AI 扩展能力 —— 本文件是 v0.21 全新增加的能力，不改动 app.js 既有逻辑。
 *
 * 做什么：
 *   1) 右上角加「👤 账号」入口：登录 / 注册 / 查看余额 / 选择本账号的内置模型 / 退出
 *   2) 软件内部做一套「对接中转站（供应商后端）」的接口层
 *      —— 账号接口走 POST {服务器}/vci/*，对话接口走 OpenAI 兼容的 POST {服务器}/v1/chat/completions
 *   3) 账号模式下，全软件 AI 请求自动改走中转站，用户不用再手填 Base URL 和 Key
 *
 * 接入方式（全部靠"挂载"，不侵入 app.js）：
 *   - 包装 getApiConfig()：账号模式返回「中转站地址 + 账号 token + 账号选中的模型」，
 *     其它参数（温度/上下文窗口/超时/轮数上限）全部保留用户本地调参不被覆盖。
 *     callLLM 只从 getApiConfig 取配置，所以包装它 = 对话、Agent 循环、测试连接、
 *     视觉自检全部自动走中转。
 *   - 账号 token 直接放在 OpenAI 的 Authorization: Bearer 位置，所以对话接口就是
 *     标准 OpenAI 协议，后端可直接用现成的 OpenAI 协议栈实现。
 *   - 向 ⚙ 设置页注入「AI 接入方式」切换（账号模式 / 自定义直连）。
 *
 * 重要约束（与原生桥有关，改代码前先读）：
 *   - AndroidBridge.httpPost 只能发 POST（Kotlin 里写死 .post()），所以本文件所有
 *     请求都是 POST，账号接口也用 POST（不要试图改成 GET）。
 *   - 桥是一次性请求，拿不到 SSE 流，所以对话必须非流式（chat 用 stream:false）。
 *   - token 以明文存 localStorage（与现有 vci.apiKey 同等安全等级，工程内无加密存储）。
 * ============================================================ */
(function () {
  "use strict";
  if (window.VCI_ACCOUNT) return;

  const LS_ACCOUNT = "vci.account";   // {token, user, serverUrl, at}
  const LS_MODE = "vci.aiMode";       // "account" | "custom"

  const AC = {
    token: "",
    user: null,          // 账号信息（含余额）
    serverUrl: "",       // 中转站根地址，如 https://api.example.com（不带 /v1）
    models: [],          // [{id,name,vision,contextWindow,maxOutput,description}]
    defaultModel: "",
    _loaded: false,
    _loggingOut: false,
  };

  function el(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, c =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  // ============================================================
  // 本地存储
  // ============================================================
  function restore() {
    let o = null;
    try { o = JSON.parse(localStorage.getItem(LS_ACCOUNT) || "null"); } catch (e) { o = null; }
    if (o && typeof o === "object") {
      AC.token = String(o.token || "");
      AC.user = o.user || null;
      AC.serverUrl = String(o.serverUrl || "");
    }
  }
  function persist() {
    try {
      localStorage.setItem(LS_ACCOUNT, JSON.stringify({
        token: AC.token, user: AC.user, serverUrl: AC.serverUrl, at: Date.now(),
      }));
    } catch (e) {}
  }
  function wipe() {
    AC.token = ""; AC.user = null; AC.models = []; AC.defaultModel = "";
    try { localStorage.removeItem(LS_ACCOUNT); } catch (e) {}
  }

  function getMode() {
    const m = localStorage.getItem(LS_MODE);
    return m === "custom" ? "custom" : "account";   // 默认账号模式
  }
  function setMode(m) {
    localStorage.setItem(LS_MODE, m === "custom" ? "custom" : "account");
  }
  function isLoggedIn() { return !!AC.token; }
  /** 真正生效的账号模式：账号模式 且 已登录 且 服务器地址已填 */
  function accountActive() { return getMode() === "account" && isLoggedIn() && !!AC.serverUrl; }

  // ============================================================
  // 账号 API 调用
  // ============================================================
  function AcctError(code, message, status) {
    const e = new Error(message);
    e.code = code; e.status = status || 0;
    return e;
  }

  /** 服务器根地址归一：去掉尾部斜杠，且容忍用户误填了 /v1 */
  function normServer(u) {
    let s = String(u || "").trim().replace(/\/+$/, "");
    s = s.replace(/\/v1$/i, "");
    return s;
  }

  async function api(path, payload, opts) {
    if (!AC.serverUrl) throw AcctError("NO_SERVER", "还没填服务器地址");
    if (typeof Bridge === "undefined" || !Bridge.httpPost) throw AcctError("NO_BRIDGE", "当前环境不支持网络请求");
    const url = AC.serverUrl + path;
    const headers = { "Accept": "application/json" };
    if (AC.token && !(opts && opts.noAuth)) headers["Authorization"] = "Bearer " + AC.token;

    const res = await Bridge.httpPost(url, headers, JSON.stringify(payload || {}), (opts && opts.timeout) || 30);
    if (!res || res.status === -1) {
      throw AcctError("NETWORK", "连不上服务器：" + ((res && res.error) || "网络错误"));
    }

    let body = null;
    if (res.body) {
      try { body = JSON.parse(res.body); }
      catch (e) { throw AcctError("BAD_RESPONSE", "服务器返回不是合法 JSON（HTTP " + res.status + "）", res.status); }
    }

    const errObj = body && body.error;
    const code = (errObj && errObj.code) || ("HTTP_" + res.status);
    const msg = (errObj && errObj.message) || (body && body.message) || ("请求失败（HTTP " + res.status + "）");

    // 401 = token 失效 → 自动登出，避免用户对着一个死 token 反复重试
    if (res.status === 401) {
      if (!AC._loggingOut) { AC._loggingOut = true; try { doLogout(true); } catch (e) {} AC._loggingOut = false; }
      throw AcctError("UNAUTHORIZED", msg || "登录已失效，请重新登录", 401);
    }
    if (res.status < 200 || res.status >= 300 || (body && body.ok === false)) {
      throw AcctError(code, msg, res.status);
    }
    return body && Object.prototype.hasOwnProperty.call(body, "data") ? body.data : body;
  }

  // ============================================================
  // 账号操作
  // ============================================================
  async function doLogin(username, password) {
    const d = await api("/vci/auth/login", { username: username, password: password }, { noAuth: true });
    if (!d || !d.token) throw AcctError("BAD_RESPONSE", "服务器没返回 token");
    AC.token = String(d.token);
    AC.user = d.user || { username: username };
    persist();
    await refreshModels().catch(() => {});
    applyDefaultModel();
    persist();
    return d;
  }

  async function doRegister(username, password, extra) {
    const payload = Object.assign({ username: username, password: password }, extra || {});
    const d = await api("/vci/auth/register", payload, { noAuth: true });
    // 后端可以直接返回 token（注册即登录），也可以只返回账号让前端再登一次
    if (d && d.token) {
      AC.token = String(d.token);
      AC.user = d.user || { username: username };
      persist();
      await refreshModels().catch(() => {});
      applyDefaultModel();
      persist();
    }
    return d || {};
  }

  /** silent=true 表示 token 失效导致的被动登出（不弹提示，由调用方给提示） */
  function doLogout(silent) {
    const had = !!AC.token;
    if (had) { try { api("/vci/auth/logout", {}, { timeout: 8 }).catch(() => {}); } catch (e) {} }
    wipe();
    if (!silent) { try { toast("已退出登录"); } catch (e) {} }
    try { renderPanel(); renderSettingsSection(); refreshTopbarButton(); } catch (e) {}
  }

  async function refreshProfile() {
    const d = await api("/vci/account/profile", {});
    if (d && typeof d === "object") { AC.user = Object.assign({}, AC.user || {}, d); persist(); }
    return AC.user;
  }

  async function refreshModels() {
    const d = await api("/vci/account/models", {});
    const list = Array.isArray(d) ? d : (d && (d.models || d.data)) || [];
    AC.models = list.filter(m => m && (m.id || m.name)).map(m => ({
      id: String(m.id || m.name),
      name: String(m.name || m.id),
      vision: m.vision === true || m.multimodal === true,
      contextWindow: parseInt(m.contextWindow || m.context_window || 0, 10) || 0,
      maxOutput: parseInt(m.maxOutput || m.max_output || 0, 10) || 0,
      description: String(m.description || ""),
    }));
    AC.defaultModel = String((d && d.defaultModel) || (d && d.default_model) || "");
    return AC.models;
  }

  /** 选中模型：写 vci.model；并把服务端声明的视觉能力/上下文窗口同步到本地设置 */
  function selectModel(id) {
    const m = AC.models.find(x => x.id === id);
    if (!m) return false;
    localStorage.setItem("vci.model", m.id);
    localStorage.setItem("vci.vision", m.vision ? "true" : "false");
    if (m.contextWindow > 0) localStorage.setItem("vci.contextWindow", String(m.contextWindow));
    try { if (el("cfgModel")) el("cfgModel").value = m.id; } catch (e) {}
    try { if (el("cfgVision")) el("cfgVision").checked = m.vision; } catch (e) {}
    try { if (el("cfgContextWindow")) el("cfgContextWindow").value = m.contextWindow > 0 ? m.contextWindow : ""; } catch (e) {}
    syncModelSelect();
    return true;
  }

  /** 首次登录/切换账号后挑一个默认模型：优先服务端 defaultModel，其次当前 vci.model，最后第一个 */
  function applyDefaultModel() {
    if (!AC.models.length) return;
    const cur = localStorage.getItem("vci.model") || "";
    const prefer = [AC.defaultModel, cur].filter(Boolean);
    for (const p of prefer) {
      if (AC.models.some(m => m.id === p)) { selectModel(p); return; }
    }
    selectModel(AC.models[0].id);
  }

  function modelMeta() { return AC.models.find(m => m.id === (localStorage.getItem("vci.model") || "")) || null; }

  // ============================================================
  // 配置桥接：包装 getApiConfig()
  // ============================================================
  function relayBase() { return AC.serverUrl + "/v1"; }

  function patchGetApiConfig() {
    if (typeof getApiConfig !== "function" || getApiConfig.__accountPatched) return;
    const prev = getApiConfig;
    const wrapped = function () {
      const base = prev.apply(this, arguments);
      // 账号模式未就绪时（没登录/没填地址）原样放行，保证手填模式永远可用
      if (!accountActive()) return base;
      const m = modelMeta();
      return Object.assign({}, base, {
        baseUrl: relayBase(),
        apiKey: AC.token,
        model: (localStorage.getItem("vci.model") || "") || base.model,
        // 视觉能力由服务端模型元数据声明，用户不必再手勾
        vision: m ? !!m.vision : base.vision,
      });
    };
    wrapped.__accountPatched = true;
    try { getApiConfig = wrapped; } catch (e) { console.warn("[account] 包装 getApiConfig 失败", e); }
  }

  function accountSummary() {
    if (!isLoggedIn()) return "未登录";
    if (getMode() === "custom") return "已登录（当前用自定义直连）";
    if (!AC.serverUrl) return "已登录（缺服务器地址）";
    return "账号模式生效中";
  }

  // ============================================================
  // UI：右上角入口
  // ============================================================
  function refreshTopbarButton() {
    const b = el("btnAccount");
    if (!b) return;
    if (isLoggedIn()) {
      const nm = (AC.user && (AC.user.displayName || AC.user.username)) || "账号";
      b.textContent = "👤 " + nm;
      b.title = "账号中心（" + accountSummary() + "）";
      b.classList.add("on");
    } else {
      b.textContent = "👤 登录";
      b.title = "登录账号（登录后可直接用账号内的内置模型，无需手填 Key）";
      b.classList.remove("on");
    }
  }

  function injectTopbar() {
    if (el("btnAccount")) return;
    // 放进顶栏右侧操作组（#topActions，v0.23.1 起整组可换行到第二行）；
    // 锚点仍是设置按钮 → 登录排在它左边。没有该容器时退回顶栏本身。
    const bar = el("topActions") || el("topbar");
    if (!bar) return;
    const b = document.createElement("button");
    b.id = "btnAccount";
    b.type = "button";
    const anchor = el("btnSettings");
    if (anchor && anchor.parentNode === bar) bar.insertBefore(b, anchor);
    else bar.appendChild(b);
    b.onclick = (e) => { e.stopPropagation(); openPanel(); };
    refreshTopbarButton();
  }

  // ============================================================
  // UI：账号面板
  // ============================================================
  function injectModal() {
    if (el("accountModal")) return;
    const m = document.createElement("div");
    m.id = "accountModal";
    m.className = "hidden";
    m.innerHTML =
      '<div id="accountBox">' +
        '<h3>账号</h3>' +

        // ---------- 未登录：登录 / 注册 ----------
        '<div id="acctLoginView">' +
          '<div class="acctTabs">' +
            '<button type="button" id="acctTabLogin" class="active">登录</button>' +
            '<button type="button" id="acctTabReg">注册</button>' +
          '</div>' +
          '<label>账号</label>' +
          '<input id="acctUser" placeholder="用户名 / 邮箱" autocomplete="username" spellcheck="false">' +
          '<label>密码</label>' +
          '<input id="acctPass" type="password" placeholder="密码" autocomplete="current-password">' +
          '<div id="acctRegExtra" class="hidden">' +
            '<label>确认密码</label>' +
            '<input id="acctPass2" type="password" placeholder="再输一次密码">' +
            '<label>邮箱（可选，用于找回密码）</label>' +
            '<input id="acctEmail" placeholder="you@example.com" spellcheck="false">' +
            '<label>邀请码（可选）</label>' +
            '<input id="acctInvite" placeholder="有邀请码就填" spellcheck="false">' +
          '</div>' +
          '<div class="row">' +
            '<button id="acctSubmit">登录</button>' +
            '<button id="acctClose" class="cancel">关闭</button>' +
          '</div>' +
          '<div id="acctMsg" class="hint"></div>' +
          serverFieldHtml("acctServer") +
        '</div>' +

        // ---------- 已登录：账号中心 ----------
        '<div id="acctUserView" class="hidden">' +
          '<div class="acctCard">' +
            '<div class="acctRow"><span>账号</span><b id="acctName">-</b></div>' +
            '<div class="acctRow"><span>余额</span><b id="acctBalance">-</b></div>' +
            '<div class="acctRow"><span>可用模型</span><b id="acctModelCount">-</b></div>' +
            '<div class="acctRow"><span>接入状态</span><b id="acctStatus">-</b></div>' +
          '</div>' +
          '<label>内置模型（本账号可用）</label>' +
          '<div id="acctModelWrap"></div>' +
          '<div id="acctModelInfo" class="hint"></div>' +
          '<div class="row">' +
            '<button id="acctRefresh">刷新账号信息</button>' +
            '<button id="acctLogout" class="cancel">退出登录</button>' +
          '</div>' +
          '<div id="acctRedeemWrap" class="hidden">' +
            '<label>兑换码充值</label>' +
            '<div class="row">' +
              '<input id="acctRedeem" placeholder="输入兑换码" spellcheck="false">' +
              '<button id="acctRedeemBtn">兑换</button>' +
            '</div>' +
          '</div>' +
          '<div id="acctMsg2" class="hint"></div>' +
          serverFieldHtml("acctServer2") +
          '<div class="row"><button id="acctClose2" class="cancel">关闭</button></div>' +
        '</div>' +
      '</div>';
    document.body.appendChild(m);

    // 登录 / 注册 tab 切换
    const tabLogin = el("acctTabLogin"), tabReg = el("acctTabReg");
    const setTab = (reg) => {
      tabLogin.classList.toggle("active", !reg);
      tabReg.classList.toggle("active", reg);
      el("acctRegExtra").classList.toggle("hidden", !reg);
      el("acctSubmit").textContent = reg ? "注册并登录" : "登录";
      say("acctMsg", "");
    };
    tabLogin.onclick = (e) => { e.stopPropagation(); setTab(false); };
    tabReg.onclick = (e) => { e.stopPropagation(); setTab(true); };

    el("acctSubmit").onclick = (e) => { e.stopPropagation(); submit(setTab); };
    el("acctClose").onclick = (e) => { e.stopPropagation(); closePanel(); };
    el("acctClose2").onclick = (e) => { e.stopPropagation(); closePanel(); };
    el("acctRefresh").onclick = (e) => { e.stopPropagation(); refreshAll(true); };
    el("acctLogout").onclick = (e) => { e.stopPropagation(); doLogout(false); };
    el("acctRedeemBtn").onclick = (e) => { e.stopPropagation(); redeem(); };

    // 服务器地址：只在没登录时可改（登录后换服务器应该先退出，避免 token 串台）
    const sv = el("acctServer");
    if (sv) {
      sv.value = AC.serverUrl;
      sv.onchange = () => { AC.serverUrl = normServer(sv.value); persist(); };
      sv.oninput = () => { AC.serverUrl = normServer(sv.value); persist(); };
    }
    const sv2 = el("acctServer2");
    if (sv2) {
      sv2.value = AC.serverUrl;
      sv2.onchange = () => { AC.serverUrl = normServer(sv2.value); persist(); };
    }

    // 回车提交（只在登录/注册视图里生效，已登录视图回车不该触发登录）
    m.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      const t = e.target;
      if (!t || t.tagName !== "INPUT") return;
      if (el("acctLoginView").classList.contains("hidden")) return;
      e.preventDefault();
      if (el("acctSubmit")) el("acctSubmit").click();
    });
  }

  function serverFieldHtml(inputId) {
    return '<details class="acctAdv">' +
      '<summary>服务器地址（高级）</summary>' +
      '<input id="' + inputId + '" placeholder="https://api.example.com" spellcheck="false">' +
      '<div class="hint">填你后端服务的地址，<b>不要带 /v1</b>。账号接口走 该地址/vci/*，' +
      '对话接口走 该地址/v1/chat/completions。本地联调可填 http://127.0.0.1:8400</div>' +
      '</details>';
  }

  function say(id, text, color) {
    const n = el(id);
    if (!n) return;
    n.textContent = text || "";
    n.style.color = color || "";
  }

  async function submit(setTab) {
    const reg = el("acctTabReg").classList.contains("active");
    const u = (el("acctUser").value || "").trim();
    const p = el("acctPass").value || "";
    if (!u) return say("acctMsg", "请填账号", "var(--c-danger)");
    if (!p) return say("acctMsg", "请填密码", "var(--c-danger)");
    if (reg && p !== (el("acctPass2").value || "")) return say("acctMsg", "两次输入的密码不一致", "var(--c-danger)");
    if (!AC.serverUrl) return say("acctMsg", "请先在下方「服务器地址」里填后端地址", "var(--c-warn)");

    const btn = el("acctSubmit");
    const old = btn.textContent;
    btn.disabled = true;
    btn.textContent = reg ? "注册中…" : "登录中…";
    say("acctMsg", "");
    try {
      if (reg) {
        const extra = {};
        const em = (el("acctEmail").value || "").trim(); if (em) extra.email = em;
        const iv = (el("acctInvite").value || "").trim(); if (iv) extra.inviteCode = iv;
        await doRegister(u, p, extra);
        if (!isLoggedIn()) { await doLogin(u, p); }   // 后端只返回账号时，前端补一次登录
        say("acctMsg", "注册成功 ✓", "var(--c-ok)");
      } else {
        await doLogin(u, p);
      }
      setMode("account");
      await refreshProfile().catch(() => {});
      try { toast("已登录：" + ((AC.user && (AC.user.displayName || AC.user.username)) || u)); } catch (e) {}
      renderPanel();
      renderSettingsSection();
      refreshTopbarButton();
    } catch (e) {
      say("acctMsg", (e && e.message) || "操作失败", "var(--c-danger)");
    } finally {
      btn.disabled = false;
      btn.textContent = old;
    }
  }

  async function refreshAll(manual) {
    if (!isLoggedIn()) return;
    if (manual) say("acctMsg2", "刷新中…");
    try {
      await refreshProfile();
      await refreshModels();
      applyDefaultModel();
      renderPanel();
      refreshTopbarButton();
      if (manual) say("acctMsg2", "已刷新 ✓", "var(--c-ok)");
    } catch (e) {
      if (manual) say("acctMsg2", (e && e.message) || "刷新失败", "var(--c-danger)");
    }
  }

  async function redeem() {
    const code = (el("acctRedeem").value || "").trim();
    if (!code) return say("acctMsg2", "请先填兑换码", "var(--c-warn)");
    const btn = el("acctRedeemBtn");
    btn.disabled = true;
    say("acctMsg2", "兑换中…");
    try {
      const d = await api("/vci/account/redeem", { code: code });
      el("acctRedeem").value = "";
      say("acctMsg2", "兑换成功 ✓" + (d && d.balance != null ? "（当前余额 " + fmtMoney(d.balance) + "）" : ""), "var(--c-ok)");
      await refreshProfile().catch(() => {});
      renderPanel();
    } catch (e) {
      say("acctMsg2", (e && e.message) || "兑换失败", "var(--c-danger)");
    } finally { btn.disabled = false; }
  }

  function fmtMoney(v) {
    const cur = (AC.user && AC.user.currency) || "元";
    const n = Number(v);
    if (!isFinite(n)) return String(v == null ? "-" : v);
    return n.toFixed(2) + " " + cur;
  }

  function renderPanel() {
    if (!el("accountModal")) return;
    const logged = isLoggedIn();
    el("acctLoginView").classList.toggle("hidden", logged);
    el("acctUserView").classList.toggle("hidden", !logged);
    if (el("acctServer")) el("acctServer").disabled = logged;
    if (el("acctServer2")) el("acctServer2").disabled = logged;

    if (!logged) { syncServerFields(); return; }

    const u = AC.user || {};
    el("acctName").textContent = (u.displayName || u.username || "-");
    el("acctBalance").textContent = u.balance != null ? fmtMoney(u.balance) : "（服务端未提供）";
    el("acctModelCount").textContent = AC.models.length ? (AC.models.length + " 个") : "（未拉到）";
    el("acctStatus").textContent = accountSummary();
    el("acctRedeemWrap").classList.toggle("hidden", !(u.redeemEnabled === true));

    // 模型下拉
    const wrap = el("acctModelWrap");
    wrap.innerHTML = "";
    if (AC.models.length) {
      const sel = document.createElement("select");
      sel.id = "acctModelSel";
      AC.models.forEach(m => {
        const o = document.createElement("option");
        o.value = m.id;
        o.textContent = m.name + (m.vision ? " · 视觉" : "");
        sel.appendChild(o);
      });
      sel.value = localStorage.getItem("vci.model") || AC.models[0].id;
      wrap.appendChild(sel);
      if (typeof enhanceSelect === "function") { try { enhanceSelect(sel); } catch (e) {} }
      sel.onchange = () => {
        selectModel(sel.value);
        renderPanel();
        say("acctMsg2", "已切换模型：" + sel.value, "var(--c-ok)");
      };
      const m = modelMeta();
      el("acctModelInfo").textContent = m
        ? (m.description || "") +
          (m.contextWindow ? "｜上下文 " + Math.round(m.contextWindow / 1000) + "k" : "") +
          (m.vision ? "｜支持图片" : "｜纯文本")
        : "";
    } else {
      wrap.innerHTML = '<div class="hint">没拉到模型列表。点「刷新账号信息」重试，或检查后端 /vci/account/models 是否正常。</div>';
      el("acctModelInfo").textContent = "";
    }
    syncServerFields();
  }

  function syncServerFields() {
    if (el("acctServer") && !el("acctServer").disabled) el("acctServer").value = AC.serverUrl;
    if (el("acctServer2") && !el("acctServer2").disabled) el("acctServer2").value = AC.serverUrl;
  }

  function openPanel() {
    injectModal();
    renderPanel();
    el("accountModal").classList.remove("hidden");
    if (isLoggedIn()) refreshAll(false);
  }
  function closePanel() { if (el("accountModal")) el("accountModal").classList.add("hidden"); }

  // ============================================================
  // UI：⚙ 设置页里的「AI 接入方式」
  // ============================================================
  function injectSettingsSection() {
    const box = el("settingsBox");
    if (!box || el("acctSettingsSection")) return;
    const wrap = document.createElement("div");
    wrap.id = "acctSettingsSection";
    wrap.innerHTML =
      '<label style="margin-top:6px;">AI 接入方式</label>' +
      '<div class="acctSeg">' +
        '<button type="button" id="acctModeAccount">账号模式</button>' +
        '<button type="button" id="acctModeCustom">自定义直连</button>' +
      '</div>' +
      '<div id="acctModeHint" class="hint"></div>' +
      '<div id="acctSettingsModels" class="hidden">' +
        '<label>本账号内置模型</label>' +
        '<div id="acctSettingsModelWrap"></div>' +
      '</div>';
    // 放在「AI 服务设置」标题之后、其它设置项之前（不要顶到标题上面去）
    const h3 = box.querySelector("h3");
    if (h3 && h3.nextSibling) box.insertBefore(wrap, h3.nextSibling);
    else box.insertBefore(wrap, box.firstChild);
    const sep = document.createElement("hr");
    sep.className = "acctSep";
    box.insertBefore(sep, wrap.nextSibling);

    el("acctModeAccount").onclick = (e) => { e.stopPropagation(); pickMode("account"); };
    el("acctModeCustom").onclick = (e) => { e.stopPropagation(); pickMode("custom"); };
    renderSettingsSection();
  }

  function pickMode(mode) {
    if (mode === "account" && !isLoggedIn()) {
      setMode("account");
      renderSettingsSection();
      openPanel();                                   // 没登录就引导去登录
      say("acctMsg", "账号模式需要先登录", "var(--c-warn)");
      return;
    }
    setMode(mode);
    renderSettingsSection();
    try { toast(mode === "account" ? "已切到账号模式：AI 请求走中转站" : "已切到自定义直连：使用你手填的 Base URL 和 Key"); } catch (e) {}
  }

  /** 账号模式下把手填项锁掉（值保留，切回来不丢），并把模型换成服务端下拉 */
  function applyModeToForm() {
    const on = accountActive();
    ["presetSelect", "cfgBaseUrl", "cfgApiKey", "cfgModel", "cfgVision"].forEach(id => {
      const n = el(id);
      if (n) n.disabled = on;
    });
    // 模型：账号模式下用一个 select 顶替手填框（原 input 留在 DOM 里当数据源，增强式替换）
    const old = el("acctSettingsModelSel");
    const mdl = el("cfgModel");
    if (on && mdl) {
      const host = el("acctSettingsModelWrap");
      host.innerHTML = "";
      const sel = document.createElement("select");
      sel.id = "acctSettingsModelSel";
      AC.models.forEach(m => {
        const o = document.createElement("option");
        o.value = m.id; o.textContent = m.name + (m.vision ? " · 视觉" : "");
        sel.appendChild(o);
      });
      sel.value = localStorage.getItem("vci.model") || (AC.models[0] && AC.models[0].id) || "";
      host.appendChild(sel);
      if (typeof enhanceSelect === "function") { try { enhanceSelect(sel); } catch (e) {} }
      sel.onchange = () => {
        selectModel(sel.value);
        renderSettingsSection();
      };
      mdl.classList.add("hidden");
    } else if (mdl) {
      mdl.classList.remove("hidden");
      if (old) old.remove();
    }
  }

  function renderSettingsSection() {
    if (!el("acctSettingsSection")) return;
    const onAccount = getMode() === "account";
    el("acctModeAccount").classList.toggle("active", onAccount);
    el("acctModeCustom").classList.toggle("active", !onAccount);

    let hint;
    if (!onAccount) {
      hint = "当前用底下手填的 Base URL + API Key 直连（老方式，未登录也能用）。";
    } else if (!isLoggedIn()) {
      hint = "账号模式：还没登录。点右上角 👤 登录后就可用账号内的内置模型。";
    } else if (!AC.serverUrl) {
      hint = "账号模式：已登录，但还没填服务器地址。点右上角 👤 进去填。";
    } else {
      hint = "账号模式生效中：AI 请求走 " + esc(AC.serverUrl) + "，鉴权用你的账号 token，下面的手填项已锁定（值保留，切回自定义直连即可恢复）。";
    }
    el("acctModeHint").innerHTML = hint;
    el("acctSettingsModels").classList.toggle("hidden", !accountActive());
    applyModeToForm();
  }

  /** settings 打开 / 已存配置切换后，把账号模型下拉与 vci.model 对齐 */
  function syncModelSelect() {
    const cur = localStorage.getItem("vci.model") || "";
    ["acctModelSel", "acctSettingsModelSel"].forEach(id => {
      const s = el(id);
      if (s && cur && s.querySelector('option[value="' + CSS.escape(cur) + '"]')) {
        s.value = cur;
        if (typeof s.__rebuild === "function") { try { s.__rebuild(); } catch (e) {} }
      }
    });
  }

  // ============================================================
  // 启动
  // ============================================================
  function init() {
    restore();
    // 首次使用：把当前生效配置当作"自定义直连"的既有状态，默认走账号模式但不影响已配置用户
    if (!localStorage.getItem(LS_MODE)) setMode("account");
    injectTopbar();
    injectModal();
    patchGetApiConfig();
    injectSettingsSection();

    // ⚙ 设置打开时、以及切换已存配置后，同步账号模型下拉
    const bs = el("btnSettings");
    if (bs) bs.addEventListener("click", () => setTimeout(() => { renderSettingsSection(); syncModelSelect(); }, 0));
    const ssc = el("cfgSavedSelect");
    if (ssc) ssc.addEventListener("change", () => setTimeout(syncModelSelect, 50));

    // 有本地 token 就静默刷新一次余额/模型（失效会自动登出）
    if (isLoggedIn() && AC.serverUrl) refreshAll(false);

    AC._loaded = true;
    if (window.console) console.log("[account] 账号模块已就绪，模式 =", getMode(), "登录态 =", isLoggedIn());
  }

  window.VCI_ACCOUNT = {
    init: init,
    login: doLogin,
    register: doRegister,
    logout: () => doLogout(false),
    profile: () => AC.user,
    models: () => AC.models,
    refreshModels: refreshModels,
    refreshProfile: refreshProfile,
    selectModel: selectModel,
    openPanel: openPanel,
    // 给别的模块/插件用：拿当前生效的接入信息
    info: () => ({
      mode: getMode(), loggedIn: isLoggedIn(), serverUrl: AC.serverUrl,
      model: localStorage.getItem("vci.model") || "", user: AC.user,
    }),
    setServer: (u) => { AC.serverUrl = normServer(u); persist(); syncServerFields(); },
  };

  // app.js 先执行完自己的顶层逻辑，再挂载（避免碰到尚未初始化的顶层 const）
  window.addEventListener("load", () => setTimeout(() => { try { init(); } catch (e) { console.error("[account] init 失败", e); } }, 500));
})();
