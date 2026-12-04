/* ============================================================
 * VCI 工作台 v0.23.5 · 厂商预设 + 实时拉取可用模型
 *
 * 要解决的问题：
 *   设置页只有 5 个写死的厂商预设，模型名也是写死的。厂商上新模型之后，
 *   用户只能自己去查文档、手打模型名，很容易打错。
 *
 * 做法（关键设计决定）：
 *   「让 App 去爬各厂商的文档网页」这条路**不做**，理由是它不可靠：
 *     ① 各家文档站结构完全不同，且经常改版，解析规则要一家一家维护；
 *     ② 很多文档站是前端渲染（拿到的是空壳 HTML），还有反爬/UA 拦截；
 *     ③ 文档上写「支持某某模型」≠「你的 key 能用」，订阅/额度/地区都会影响，
 *        真正权威的答案是**厂商自己的 API** 给的。
 *   所以改成走 OpenAI 兼容的 `GET {baseUrl}/models`：用用户自己的 key 问厂商
 *   「我这个 key 能用哪些模型」，拿到的是**已鉴权的真实清单**，一家一套代码就够。
 *   另外允许在「自定义备注」里保留厂商文档链接，方便用户自己去看。
 *
 * 具体行为：
 *   1) 预设表扩容（各厂商 baseUrl + 起步模型），选中即填好 Base URL 与模型，
 *      用户只需要粘 API Key（原本就是这个体验，这里补足厂商与模型）
 *   2) 模型输入框旁加「⟳ 拉取可用模型」按钮 → 调厂商 API 拿清单 → 自绘列表点选
 *   3) 打开设置页时**自动后台刷新**（同一厂商 1 小时内不重复请求，
 *      避免每次开设置都发请求被限流；离线/失败静默降级，绝不挡界面）
 *   4) 拉到的清单按 Base URL 存在本地（localStorage），下次离线也能选
 *
 * 与账号通道的关系：互不干扰。账号模式（ai-account.js）走中转站、由账号侧提供模型；
 * 本模块只服务「自定义直连」这条通道，两者是独立的两条路。
 * ============================================================ */
(function () {
  "use strict";
  if (window.VCI_MODELS) return;

  const LS_KEY = "vci.modelList.v1";      // { "<baseUrl>": { at: 时间戳, models: [...], via: "api" } }
  const REFRESH_TTL_MS = 60 * 60 * 1000;  // 同一厂商 1 小时内不重复自动拉取
  const FETCH_TIMEOUT = 25;

  const el = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

  /**
   * 厂商预设。baseUrl 是 OpenAI 兼容端点（模型清单即 {baseUrl}/models），
   * models 只是**起步候选**，真正的清单靠「⟳ 拉取」从厂商 API 拿。
   * 厂商会调整端点，所以 baseUrl 始终可编辑；拉取失败时会提示具体 HTTP 状态，
   * 一眼能看出是端点写错还是 key 不对。
   */
  const EXTRA_PROVIDERS = [
    { name: "DeepSeek 深度求索", baseUrl: "https://api.deepseek.com", model: "deepseek-chat", vision: false },
    { name: "Kimi 月之暗面", baseUrl: "https://api.moonshot.cn/v1", model: "moonshot-v1-8k", vision: false },
    { name: "智谱 GLM", baseUrl: "https://open.bigmodel.cn/api/paas/v4", model: "glm-4-plus", vision: false },
    { name: "阿里云百炼（通义千问）", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen-plus", vision: false },
    { name: "火山方舟（豆包）", baseUrl: "https://ark.cn-beijing.volces.com/api/v3", model: "", vision: false },
    { name: "硅基流动 SiliconFlow", baseUrl: "https://api.siliconflow.cn/v1", model: "deepseek-ai/DeepSeek-V3", vision: false },
    { name: "百度千帆（文心）", baseUrl: "https://qianfan.baidubce.com/v2", model: "ernie-4.5-turbo-128k", vision: false },
    { name: "讯飞星火", baseUrl: "https://spark-api-open.xf-yun.com/v1", model: "generalv3.5", vision: false },
    { name: "腾讯混元", baseUrl: "https://api.hunyuan.cloud.tencent.com/v1", model: "hunyuan-turbos-latest", vision: false },
    { name: "MiniMax", baseUrl: "https://api.minimax.chat/v1", model: "abab6.5s-chat", vision: false },
    { name: "阶跃星辰 StepFun", baseUrl: "https://api.stepfun.com/v1", model: "step-2-16k", vision: false },
    { name: "零一万物 Yi", baseUrl: "https://api.lingyiwanwu.com/v1", model: "yi-lightning", vision: false },
    { name: "Groq", baseUrl: "https://api.groq.com/openai/v1", model: "llama-3.3-70b-versatile", vision: false },
    { name: "Mistral", baseUrl: "https://api.mistral.ai/v1", model: "mistral-large-latest", vision: false },
    { name: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", model: "deepseek/deepseek-chat", vision: false },
    { name: "OpenAI", baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini", vision: true },
    { name: "本地 / 局域网（Ollama、LM Studio、vLLM）", baseUrl: "http://127.0.0.1:11434/v1", model: "", vision: false },
  ];

  // ============================================================
  // 1) 厂商预设扩容（挂到 app.js 的 PROVIDERS 上，不重写它的逻辑）
  // ============================================================
  function providersArr() {
    try { return (typeof PROVIDERS !== "undefined" && Array.isArray(PROVIDERS)) ? PROVIDERS : null; }
    catch (e) { return null; }
  }

  /** 按 baseUrl 去重后追加；返回本次新增的厂商名数组 */
  function extendProviders() {
    const arr = providersArr();
    if (!arr || arr.__vciExtended) return [];
    const has = {};
    arr.forEach(p => { if (p && p.baseUrl) has[String(p.baseUrl).replace(/\/+$/, "")] = 1; });
    const added = [];
    EXTRA_PROVIDERS.forEach(p => {
      const k = String(p.baseUrl).replace(/\/+$/, "");
      if (has[k]) return;
      arr.push(p); has[k] = 1; added.push(p.name);
    });
    arr.__vciExtended = true;
    return added;
  }

  /** 把新增的厂商补进设置页那个下拉（app.js 只渲染了它自己的列表） */
  function refreshProviderSelect() {
    const sel = el("presetSelect");
    const arr = providersArr();
    if (!sel || !arr) return false;
    const cur = sel.options.length;
    if (cur >= arr.length) return true;
    for (let i = cur; i < arr.length; i++) {
      const o = document.createElement("option");
      o.value = String(i); o.textContent = arr[i].name;
      sel.appendChild(o);
    }
    if (sel.__rebuild) sel.__rebuild();
    return true;
  }

  // ============================================================
  // 2) 本地缓存（按 Base URL 存，离线也能选）
  // ============================================================
  function loadCache() {
    try { return JSON.parse(localStorage.getItem(LS_KEY) || "{}") || {}; } catch (e) { return {}; }
  }
  function saveCache(o) {
    try { localStorage.setItem(LS_KEY, JSON.stringify(o)); } catch (e) {}
  }
  function normBase(u) { return String(u || "").trim().replace(/\/+$/, ""); }

  function cacheGet(baseUrl) {
    const c = loadCache();
    return c[normBase(baseUrl)] || null;
  }
  function cachePut(baseUrl, models) {
    const b = normBase(baseUrl);
    if (!b || !models || !models.length) return;
    const c = loadCache();
    c[b] = { at: Date.now(), models: models, via: "api" };
    // 只留最近 12 个厂商，避免 localStorage 无限膨胀
    const keys = Object.keys(c);
    if (keys.length > 12) {
      keys.sort((x, y) => (c[y].at || 0) - (c[x].at || 0)).slice(12).forEach(k => { delete c[k]; });
    }
    saveCache(c);
  }

  function humanAgo(ts) {
    if (!ts) return "从未";
    const d = Date.now() - ts;
    if (d < 60e3) return "刚刚";
    if (d < 3600e3) return Math.floor(d / 60e3) + " 分钟前";
    if (d < 86400e3) return Math.floor(d / 3600e3) + " 小时前";
    return Math.floor(d / 86400e3) + " 天前";
  }

  // ============================================================
  // 3) 拉模型清单：GET {baseUrl}/models
  // ============================================================
  function modelsUrl(baseUrl) {
    let b = normBase(baseUrl);
    if (!b) return "";
    // 用户可能填成 https://api.deepseek.com/v1 或 .../v1/chat/completions，都归一化到 base
    b = b.replace(/\/chat\/completions$/, "");
    return b + "/models";
  }

  /** 从各种返回结构里挑出模型名。优先 OpenAI 的 data[].id，其次 models[]，最后兜底遍历。 */
  function pickModels(root) {
    const out = [], seen = {};
    const JUNK = { object: 1, list: 1, model: 1, data: 1, id: 1, name: 1, type: 1, created: 1, owned_by: 1 };
    const push = (v) => {
      if (typeof v !== "string") return;
      const s = v.trim();
      if (!s || s.length > 120 || seen[s] || JUNK[s.toLowerCase()]) return;
      if (!/[a-zA-Z]/.test(s)) return;      // 纯数字/符号不是模型名
      seen[s] = 1; out.push(s);
    };
    const fromArr = (arr) => {
      if (!Array.isArray(arr)) return 0;
      let n = 0;
      arr.forEach(it => {
        if (typeof it === "string") { const b = out.length; push(it); if (out.length > b) n++; }
        else if (it && typeof it === "object") {
          const b = out.length;
          push(it.id || it.name || it.model || it.model_name);
          if (out.length > b) n++;
        }
      });
      return n;
    };
    if (root && typeof root === "object") {
      if (fromArr(root.data) > 0) return out;
      if (fromArr(root.models) > 0) return out;
      if (root.data && typeof root.data === "object" && fromArr(root.data.models) > 0) return out;
      // 兜底：浅层遍历找数组
      for (const k in root) {
        if (Array.isArray(root[k]) && fromArr(root[k]) > 0) return out;
      }
    }
    return out;
  }

  async function fetchModels(opts) {
    const o = opts || {};
    const base = normBase(el("cfgBaseUrl") ? el("cfgBaseUrl").value : "");
    const key = el("cfgApiKey") ? el("cfgApiKey").value.trim() : "";
    if (!base) { say("还没填 Base URL。先选一个厂商预设。", "var(--c-warn)"); return []; }
    if (!key) { say("还没填 API Key —— 模型清单要用你的 key 向厂商问，填完再拉。", "var(--c-warn)"); return []; }
    if (typeof Bridge === "undefined" || !Bridge.httpGet) { say("当前环境不支持 GET 请求。", "var(--c-danger)"); return []; }

    const url = modelsUrl(base);
    busy(true, "正在向 " + hostOf(url) + " 查询可用模型…");
    try {
      const r = await Bridge.httpGet(url, { "Authorization": "Bearer " + key }, FETCH_TIMEOUT);
      if (!r || r.status === -1) throw new Error(r && r.error ? r.error : "网络错误");
      if (r.status === 401 || r.status === 403) throw new Error("API Key 被拒绝（HTTP " + r.status + "）");
      if (r.status >= 400) throw new Error("厂商返回 HTTP " + r.status + (r.body ? "：" + String(r.body).slice(0, 160) : ""));
      let json = null;
      try { json = JSON.parse(r.body || ""); } catch (e) { throw new Error("返回不是 JSON（可能不是 OpenAI 兼容端点）"); }
      const models = pickModels(json);
      if (!models.length) throw new Error("返回里没有解析出模型名（该端点可能不支持 /models 列表）");
      models.sort((a, b) => a.localeCompare(b));
      cachePut(base, models);                       // 应用到本地
      renderList(models, Date.now());
      say("✓ 拿到 " + models.length + " 个模型（已存本地，离线也能选）", "var(--c-ok)");
      return models;
    } catch (e) {
      say("✗ 拉取失败：" + (e.message || e) + "　—— 可手动填模型名，功能不受影响。", "var(--c-danger)");
      renderList((cacheGet(base) || {}).models || [], 0, true);
      return [];
    } finally {
      busy(false);
    }
  }

  function hostOf(u) { try { return String(u).replace(/^https?:\/\//, "").split("/")[0]; } catch (e) { return u; } }

  // ============================================================
  // 4) 自绘界面：拉取按钮 + 模型清单（内联展开，不用原生控件）
  // ============================================================
  function busy(on, text) {
    const b = el("btnFetchModels");
    if (b) { b.disabled = !!on; b.textContent = on ? "⟳ 查询中…" : "⟳ 拉取可用模型"; }
    if (text) say(text, "var(--c-text-dim)");
  }
  function say(text, color) {
    const n = el("modelFetchMsg");
    if (!n) return;
    n.textContent = text || "";
    n.style.color = color || "";
  }

  let listOpen = false;
  let curList = [];

  function renderList(models, at, keepClosed) {
    const box = el("modelPickList");
    if (!box) return;
    curList = models || [];
    if (!curList.length) {
      box.innerHTML = '<div class="mpEmpty">还没有清单。点「⟳ 拉取可用模型」从厂商 API 取。</div>';
      if (!keepClosed) { box.classList.remove("hidden"); listOpen = true; }
      return;
    }
    const c = cacheGet(el("cfgBaseUrl").value);
    const stamp = at || (c && c.at);
    box.innerHTML =
      '<div class="mpHead"><span>' + curList.length + ' 个模型</span><span class="mpTime">更新于 ' + humanAgo(stamp) + '</span></div>' +
      '<input id="mpFilter" class="mpFilter" placeholder="搜索模型名…">' +
      '<div id="mpRows" class="mpRows"></div>';
    paintRows(curList);
    const f = el("mpFilter");
    if (f) f.oninput = () => {
      const q = f.value.trim().toLowerCase();
      paintRows(q ? curList.filter(m => m.toLowerCase().indexOf(q) >= 0) : curList);
    };
    if (!keepClosed) { box.classList.remove("hidden"); listOpen = true; }
  }

  function paintRows(arr) {
    const rows = el("mpRows");
    if (!rows) return;
    if (!arr.length) { rows.innerHTML = '<div class="mpEmpty">没有匹配的模型名。</div>'; return; }
    const cur = el("cfgModel") ? el("cfgModel").value.trim() : "";
    rows.innerHTML = arr.map(m =>
      '<div class="mpRow' + (m === cur ? " on" : "") + '" data-m="' + esc(m) + '">' + esc(m) + '</div>').join("");
    rows.querySelectorAll(".mpRow").forEach(n => {
      n.onclick = (ev) => {
        ev.stopPropagation();
        if (el("cfgModel")) {
          el("cfgModel").value = n.dataset.m;
          el("cfgModel").dispatchEvent(new Event("input"));
        }
        rows.querySelectorAll(".mpRow").forEach(x => x.classList.remove("on"));
        n.classList.add("on");
        say("已选模型：" + n.dataset.m + "（记得点「保存」生效）", "var(--c-ok)");
      };
    });
  }

  function toggleList() {
    const box = el("modelPickList");
    if (!box) return;
    if (listOpen) { box.classList.add("hidden"); listOpen = false; return; }
    const base = el("cfgBaseUrl") ? el("cfgBaseUrl").value : "";
    const c = cacheGet(base);
    renderList(c ? c.models : [], c ? c.at : 0);
  }

  function injectUI() {
    const box = el("settingsBox");
    if (!box || el("modelTools")) return false;
    const modelInput = el("cfgModel");
    if (!modelInput) return false;

    const wrap = document.createElement("div");
    wrap.id = "modelTools";
    wrap.innerHTML =
      '<div class="row" style="gap:6px;align-items:center;margin-top:4px;">' +
        '<button id="btnFetchModels" type="button">⟳ 拉取可用模型</button>' +
        '<button id="btnModelList" type="button" title="查看本地已缓存的模型清单">▾ 清单</button>' +
      '</div>' +
      '<div id="modelFetchMsg" class="hint"></div>' +
      '<div id="modelPickList" class="modelPickList hidden"></div>';
    modelInput.parentNode.insertBefore(wrap, modelInput.nextSibling);

    el("btnFetchModels").onclick = (e) => { e.stopPropagation(); fetchModels({ force: true }); };
    el("btnModelList").onclick = (e) => { e.stopPropagation(); toggleList(); };
    return true;
  }

  // ============================================================
  // 5) 选厂商后：只让用户填 Key（baseUrl/模型已就位）
  // ============================================================
  function hookPresetChange() {
    const sel = el("presetSelect");
    if (!sel || sel.__vciModelsHooked) return false;
    sel.__vciModelsHooked = true;
    const orig = sel.onchange;
    sel.onchange = function (ev) {
      if (typeof orig === "function") { try { orig.call(sel, ev); } catch (e) {} }
      // app.js 已把 baseUrl / 模型 / 视觉标记填好，这里补体验：把焦点送到 Key
      const key = el("cfgApiKey");
      if (key && !key.value.trim()) {
        say("已填好 Base URL 与模型 —— 只要再粘上 API Key 就能用。", "var(--c-text-dim)");
        try { key.focus(); } catch (e) {}
      }
      // 切厂商时刷新清单显示（换厂商 ≠ 换清单，所以先清空再按缓存渲染）
      const box = el("modelPickList");
      if (box && listOpen) {
        const c = cacheGet(el("cfgBaseUrl") ? el("cfgBaseUrl").value : "");
        renderList(c ? c.models : [], c ? c.at : 0);
      } else {
        say("", "");
      }
    };
    return true;
  }

  /** 打开设置页时自动刷新（TTL 内不重复请求，失败静默） */
  let lastAuto = 0;
  function autoRefreshOnOpen() {
    const modal = el("settingsModal");
    if (!modal || modal.__vciModelsObserved) return false;
    modal.__vciModelsObserved = true;
    const check = () => {
      if (modal.classList.contains("hidden")) return;
      if (Date.now() - lastAuto < 3000) return;      // 防抖：反复开关不重复触发
      lastAuto = Date.now();
      refreshProviderSelect();
      const base = el("cfgBaseUrl") ? el("cfgBaseUrl").value.trim() : "";
      const key = el("cfgApiKey") ? el("cfgApiKey").value.trim() : "";
      const c = cacheGet(base);
      if (c) renderList(c.models, c.at, true);       // 先用本地缓存渲染（秒开）
      if (!base || !key) { say("选一个厂商 → 粘 API Key；模型清单会自动拉取。", "var(--c-text-dim)"); return; }
      if (c && Date.now() - (c.at || 0) < REFRESH_TTL_MS) {
        say("模型清单：" + c.models.length + " 个（" + humanAgo(c.at) + "更新，1 小时内不重复请求）", "var(--c-text-dim)");
        return;
      }
      fetchModels({ auto: true });                   // 超期 → 后台自动拉一次
    };
    try { new MutationObserver(check).observe(modal, { attributes: true, attributeFilter: ["class"] }); }
    catch (e) { console.warn("[models] 观察设置弹窗失败", e); }
    return true;
  }

  // ============================================================
  // 启动（等 app.js 的 initSettings 把下拉和事件都建好）
  // ============================================================
  function init(tries) {
    tries = tries || 0;
    const okInject = injectUI();
    const okSel = refreshProviderSelect();
    const okHook = hookPresetChange();
    const okObs = autoRefreshOnOpen();
    if ((!okInject || !okSel || !okHook || !okObs) && tries < 14) {
      setTimeout(() => init(tries + 1), 250);
      return;
    }
    const added = extendProviders();
    refreshProviderSelect();
    hookPresetChange();
    if (window.console) console.log("[models] 就绪：新增厂商 " + added.length + " 个，UI=" + okInject);
    window.VCI_MODELS._loaded = true;
  }

  window.VCI_MODELS = {
    init: () => init(0),
    fetch: fetchModels,
    list: () => (cacheGet(el("cfgBaseUrl") ? el("cfgBaseUrl").value : "") || {}).models || [],
    cache: loadCache,
    clearCache: () => { try { localStorage.removeItem(LS_KEY); } catch (e) {} },
  };

  window.addEventListener("load", () => setTimeout(() => { try { init(0); } catch (e) { console.error("[models] init 失败", e); } }, 700));
})();
