/* ============================================================
 * 界面风格引擎（0.24.0 起并入主线；VCIX 是这套界面系统的开发代号）
 *
 * 两套风格并列，**各自都能调色**：
 *   ① 经典    —— 原来的三套主题（深蓝/高对比/纯白）+ 「自定义编辑器配色」
 *                 配色存在 app.js 的 vci.customColors 里，逻辑完全没动。
 *   ② 液态玻璃 —— iOS 27 质感的真透明玻璃：浮动玻璃条顶栏 + 镜面边缘
 *                 高光 + 染色玻璃主按钮 + 彩色极光背景（VCI-GLASS 分支重做）。
 *                 配色存在本模块的 vcix.glassColors.v1 里。
 *                 0.46.0 起按 lbx-liquid-glass 标准接入：材质核心 glass.css、
 *                 行为核心 glass.js（弹簧按压/触点高光/Ultra→Lite 降级）、
 *                 极光改为 canvas 场景（vcix-glass-scene.js）供顶栏真折射采样，
 *                 本模块负责配色 → --lg-* 映射与挂载/销毁生命周期。
 * 两套的配色互不干扰：切过去再回来，各自的颜色都还在。
 *
 * 玻璃的配色为什么不能沿用经典那套：
 *   经典生成的是**不透明**令牌（--c-bg 直接等于用户选的颜色）；
 *   玻璃必须保持半透明（还要能透出背后的极光），所以颜色进去后要转成
 *   rgba 半透明变体，并且**根据玻璃底色的明暗自动切换文字颜色**——
 *   这样用户选浅色玻璃底也能用（文字变深），不会出现白底白字。
 *
 * 命名说明：文件与全局名（vcix-skin.js / window.VCIX_SKIN）、localStorage 键
 * （vcix.skin.v1 / vcix.glassColors.v1）**刻意保留没改**——VCIX 分支时期的用户
 * 已经调好的颜色存在这些键里，改名会让他们升级后配色丢失。
 * ============================================================ */
(function () {
  "use strict";
  if (window.VCIX_SKIN) return;

  const SKIN_KEY = "vcix.skin.v1";
  const GLASS_COLORS_KEY = "vcix.glassColors.v1";

  const SKINS = {
    liquid: {
      name: "液态玻璃",
      sub: "iOS 27 质感 · 浮动玻璃条",
      baseTheme: "dark-blue",
      cmTheme: "vcix-liquid",
      colorScheme: "dark",
    },
  };

  /** 玻璃配色：4 个极光色 + 1 个玻璃底色 + 1 个强调色 */
  const GLASS_DEFAULTS = {
    aurora1: "#6366f1",   // 极光·主色（画面里占比最大的一团）
    aurora2: "#06b6d4",   // 极光·辅色
    aurora3: "#a855f7",   // 极光·三色
    base: "#12162a",      // 玻璃底色（决定面板透出来偏什么颜色、文字用亮还是暗）
    accent: "#6ed0ff",    // 强调色（按钮/选中/光标）
  };
  const GLASS_FIELDS = [
    { key: "aurora1", label: "极光·主色" },
    { key: "aurora2", label: "极光·辅色" },
    { key: "aurora3", label: "极光·三色" },
    { key: "base", label: "玻璃底色" },
    { key: "accent", label: "强调色" },
  ];

  const el = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

  /** 复用 app.js 里的颜色工具（都是全局函数声明）；取不到时兜底，别让功能整个挂掉 */
  function mix(a, b, k) {
    try { if (typeof mixHex === "function") return mixHex(a, b, k); } catch (e) {}
    return a;
  }
  function lum(hex) {
    try { if (typeof luminanceOf === "function") return luminanceOf(hex); } catch (e) {}
    return 0.1;
  }
  function toRgbTriplet(hex) {
    const h = String(hex || "").replace("#", "");
    const n = parseInt(h.length === 3 ? h.split("").map(c => c + c).join("") : h, 16);
    if (isNaN(n)) return "18,22,42";
    return ((n >> 16) & 255) + "," + ((n >> 8) & 255) + "," + (n & 255);
  }

  // ============================================================
  // 风格状态
  // ============================================================
  /**
   * 三种情况要分清：
   *   ① 从没选过（无记录）→ 默认液态玻璃，开箱即用
   *   ② 记录为 "off"       → 用户切回了经典，尊重他的选择，不要再自动打开
   *   ③ 记录了有效风格名   → 用它
   */
  function getSkin() {
    let k = null;
    try { k = localStorage.getItem(SKIN_KEY); } catch (e) {}
    if (k === "off") return "";
    if (k && SKINS[k]) return k;
    return "liquid";
  }
  const isGlass = () => getSkin() === "liquid";

  function getGlassColors() {
    let c = {};
    try { c = JSON.parse(localStorage.getItem(GLASS_COLORS_KEY) || "{}") || {}; } catch (e) { c = {}; }
    const o = {};
    GLASS_FIELDS.forEach(f => { o[f.key] = (c[f.key] && /^#[0-9a-f]{6}$/i.test(c[f.key])) ? c[f.key] : GLASS_DEFAULTS[f.key]; });
    return o;
  }
  function saveGlassColors(c) {
    try { localStorage.setItem(GLASS_COLORS_KEY, JSON.stringify(c)); } catch (e) {}
  }

  // ============================================================
  // 玻璃配色 → 行内 CSS 变量
  // ============================================================
  /* 每项记 {el, k}：--lg-* 要同时写在 body 上（见 applyGlassColors 注释），
     只记 key 的话清不掉 body 那份。 */
  let glassVarKeys = [];

  function clearGlassVars() {
    glassVarKeys.forEach(e => { try { e.el.style.removeProperty(e.k); } catch (err) {} });
    glassVarKeys = [];
  }

  /**
   * 由 6 个用户色推导整套玻璃变量。
   * 要点：底色明暗决定文字用亮还是暗 → 选浅色玻璃底也能正常用。
   * 0.46.0 起同时输出 LBX 标准的 --lg-*（glass.css 的材质令牌）：
   * 结构、动效、降级全部走标准，颜色仍由用户的 6 色驱动。
   */
  function glassVars(c) {
    const dark = lum(c.base) < 0.5;
    const text = dark ? "#eef2ff" : "#141a2c";
    const accRgb = toRgbTriplet(c.accent);
    const baseRgb = toRgbTriplet(c.base);
    return {
      "--vcix-aurora-1-rgb": toRgbTriplet(c.aurora1),
      "--vcix-aurora-2-rgb": toRgbTriplet(c.aurora2),
      "--vcix-aurora-3-rgb": toRgbTriplet(c.aurora3),
      "--vcix-glass-rgb": baseRgb,
      "--vcix-page": dark ? mix(c.base, "#000000", 0.72) : mix(c.base, "#ffffff", 0.55),
      "--vcix-sheen-max": dark ? "0.10" : "0.42",   // 浅色玻璃需要更强的顶部高光才看得出"玻璃"
      "--vcix-edge": dark ? "0.20" : "0.55",
      "--c-accent": c.accent,
      "--c-accent-rgb": accRgb,
      "--c-accent-2": mix(c.accent, "#ffffff", 0.30),
      "--c-accent-3": mix(c.accent, "#000000", 0.22),
      "--c-on-accent": dark ? "#06121c" : "#ffffff",
      "--c-text": text,
      "--c-text-dim": mix(text, c.base, 0.28),
      "--c-text-muted": mix(text, c.base, 0.48),
      "--c-text-muted2": mix(text, c.base, 0.60),
      "--c-ok": dark ? "#4ade80" : "#0f7a37",
      "--c-warn": dark ? "#fbbf24" : "#8a5300",
      "--c-danger": dark ? "#fb7185" : "#c0002b",
      "--c-ok-rgb": dark ? "74,222,128" : "15,122,55",
      "--c-warn-rgb": dark ? "251,191,36" : "138,83,0",
      /* --- LBX 标准材质令牌（glass.css 消费） --- */
      "--lg-ink": text,
      "--lg-sub": mix(text, c.base, 0.30),
      "--lg-face": "rgba(" + baseRgb + "," + (dark ? ".32" : ".34") + ")",
      "--lg-hair": dark ? "rgba(255,255,255,.22)" : "rgba(255,255,255,.72)",
      "--lg-rim-hi": dark ? "rgba(255,255,255,.24)" : "#ffffff80",
      "--lg-rim-lo": dark ? "rgba(255,255,255,.07)" : "#ffffff52",
      "--lg-rim-shade": dark ? "rgba(3,8,24,.52)" : "#0d236b55",
      "--lg-fallback": dark ? mix(c.base, "#000000", 0.10) : mix(c.base, "#ffffff", 0.55),
      "--lg-accent": c.accent,
      "--lg-track": dark ? "rgba(255,255,255,.16)" : "rgba(25,46,91,.17)",
      "--lg-btn": c.accent,
      "--lg-copy": dark ? "#06121c" : "#ffffff",
      "--lg-pane": "rgba(" + baseRgb + "," + (dark ? ".40" : ".46") + ")",
    };
  }

  function applyGlassColors() {
    clearGlassVars();
    if (!isGlass()) return;
    const vars = glassVars(getGlassColors());
    const root = document.documentElement;
    const body = document.body;
    Object.keys(vars).forEach(k => {
      root.style.setProperty(k, vars[k]);
      glassVarKeys.push({ el: root, k });
      // 关键：--lg-* 必须同时写到 body。glass.css 把这套令牌定义在 .lg-root
      // （就是 body）上，CSS 变量是「就近定义优先」—— 只写 html 的话，
      // body 上的 glass.css 默认值会把用户配色整个遮蔽掉（0.46.0 踩过的坑）。
      if (k.indexOf("--lg-") === 0 && body) {
        body.style.setProperty(k, vars[k]);
        glassVarKeys.push({ el: body, k });
      }
    });
    try {
      // LBX：body 的 data-theme 决定 glass.css 亮/暗默认值；场景重画接上新配色
      if (body) {
        body.dataset.theme = lum(getGlassColors().base) < 0.5 ? "dark" : "light";
      }
      if (window.VCIX_SCENE && VCIX_SCENE.el) VCIX_SCENE.redraw();
    } catch (e) {}
  }

  // ============================================================
  // 应用风格
  // ============================================================
  function applySkin(name) {
    const s = SKINS[name];
    const root = document.documentElement;
    if (!s) {                                   // 回到经典：恢复用户上次用的主题
      stopGlass();                              // 先拆 LBX（销毁镜头/场景/标记），再清令牌
      root.removeAttribute("data-skin");
      clearGlassVars();
      if (typeof applyTheme === "function") applyTheme(typeof getTheme === "function" ? getTheme() : "dark-blue");
      return;
    }
    // 先走一遍 applyTheme：借它清掉经典那套自定义配色写在 root 上的行内变量，
    // 否则那些不透明颜色会盖住玻璃的半透明令牌
    if (typeof applyTheme === "function") applyTheme(s.baseTheme);
    root.setAttribute("data-skin", name);
    try { if (typeof cm !== "undefined" && cm && cm.setOption) cm.setOption("theme", s.cmTheme); } catch (e) {}
    applyGlassColors();                         // 必须放在 applyTheme 之后
    startGlass();                               // LBX：打标 + 挂载 + 极光场景（幂等）
    try {
      document.querySelectorAll("iframe").forEach(f => {
        try {
          f.contentWindow && f.contentWindow.postMessage(
            { type: "vci-theme", theme: s.colorScheme === "dark" ? "hc-light" : "white" }, "*");
        } catch (e) {}
      });
    } catch (e) {}
  }

  function setSkin(name) {
    try {
      // 回到经典时写 "off" 而不是删键：删键会被当成"从没选过"而自动开回玻璃
      if (name) localStorage.setItem(SKIN_KEY, name);
      else localStorage.setItem(SKIN_KEY, "off");
    } catch (e) {}
    applySkin(name);
  }

  // ============================================================
  // LBX 标准挂载（0.46.0，lbx-liquid-glass skill）
  //   · 给静态面打 data-glass（材质由 glass.css/桥接层提供，CSS 即生效）
  //   · #topbar 额外打 data-lens → Ultra 档真折射（采样 #lgScene 极光画布）
  //   · glass.js 负责弹簧按压、触点高光、档位检测（auto → Ultra/Standard/Lite）
  //   · 挂载/销毁必须与风格切换配对（skill 的 SPA 纪律）
  // ============================================================
  const GLASS_SURFACES = [
    "#topbar", "#envBanner", "#updateBanner", ".mod",
    "#settingsBox", "#appModalBox", "#chatListBox", "#newProjBox", "#attachBox",
    "#pluginInstallBox", "#accountBox", "#themePalette", "#appSelectMenu", "#colorWheel",
    "#modMenu", "#fileMenu", "#skillsPanel", "#mcpPanel", "#fileCtxMenu",
    "#cachePanel", "#sendModeMenu", "#setStickyBar", "#tipBubble", "#chatJump"
  ];
  /* 只列静态存在的按钮：glass.js 只在挂载时绑定一次，晚于挂载出现的按钮
     （如 #tpApply，主题弹窗打开时才生成）不打标 —— 它们走普通按钮样式，无回归。 */
  const GLASS_BUTTONS = [
    "#topbar button", "#btnSend", "#cwOk", "#btnSaveSettings", "#btnPmInstall"
  ];
  let lgUI = null;
  let lgObserver = null;
  let lgHealTimer = 0;

  function tagGlassDom() {
    const body = document.body;
    if (!body) return;
    body.classList.add("lg-root");
    body.dataset.theme = lum(getGlassColors().base) < 0.5 ? "dark" : "light";
    try {
      document.querySelectorAll(GLASS_SURFACES.concat(GLASS_BUTTONS).join(","))
        .forEach(n => n.setAttribute("data-glass", ""));
    } catch (e) {}
    const topbar = document.getElementById("topbar");
    if (topbar) {
      topbar.setAttribute("data-lens", "12");       // 折射边宽（skill 表中按钮为 12）
      topbar.setAttribute("data-strength", "0.65"); // 位移强度：演示值 1.7 太夸张，产品收敛
    }
    // 运行时后注入的按钮（如 ai-account.js 的 #btnAccount）补标后同步绑定弹簧与局部像素光斑
    if (lgUI && typeof lgUI.refresh === "function") {
      try { lgUI.refresh(); } catch (e) {}
    }
  }

  function untagGlassDom() {
    const body = document.body;
    if (body) { body.classList.remove("lg-root"); delete body.dataset.theme; }
    try {
      document.querySelectorAll("[data-glass],[data-lens]").forEach(n => {
        n.removeAttribute("data-glass");
        n.removeAttribute("data-lens");
        n.removeAttribute("data-strength");
      });
    } catch (e) {}
  }

  /* 动态面（#accountBox、#fileCtxMenu、主题弹窗内容…）由 app.js 运行时生成：
     观察 DOM 补打标记 —— 材质是纯 CSS（属性选择器），补标即生效，无需重新挂载。 */
  function startGlassObserver() {
    if (lgObserver || !document.body) return;
    let t = 0;
    lgObserver = new MutationObserver(() => {
      clearTimeout(t);
      t = setTimeout(() => { if (isGlass()) { try { tagGlassDom(); } catch (e) {} } }, 400);
    });
    lgObserver.observe(document.body, { childList: true, subtree: true });
  }
  function stopGlassObserver() {
    if (lgObserver) { try { lgObserver.disconnect(); } catch (e) {} lgObserver = null; }
  }

  function syncRangeFill(input) {
    try {
      const min = Number(input.min || 0), max = Number(input.max || 100), v = Number(input.value);
      const p = max > min ? ((v - min) / (max - min)) * 100 : 50; // 零长度范围按 50% 兜底
      input.style.setProperty("--fill", p.toFixed(1) + "%");
    } catch (e) {}
  }

  function startGlass() {
    try {
      tagGlassDom();
      const scene = window.VCIX_SCENE ? VCIX_SCENE.ensure() : null;
      if (window.VCIX_SCENE) VCIX_SCENE.start();
      if (window.LBXGlass && !lgUI && document.body) {
        lgUI = LBXGlass.mount(document.body, {
          source: scene || undefined,
          mode: "auto", amount: 42, blur: 3, dispersion: true,
          onMode: function (m) {
            if (window.console) console.log("[skin] 玻璃渲染档位：" + m);
          }
        });
        window.__vcixGlassUI = lgUI;
      }
      document.querySelectorAll('input[type="range"]').forEach(syncRangeFill);
      startGlassObserver();
      // 首绘兜底：加载期 rAF 可能被浏览器节流（实测 IAB 里透镜会先停在
      // 300×150 默认画布约 2s），300ms 后强制带版本号失效一次，确保镜头立刻出图
      clearTimeout(lgHealTimer);
      lgHealTimer = setTimeout(() => { if (lgUI) { try { lgUI.invalidate(true); } catch (e) {} } }, 300);
    } catch (e) { console.error("[skin] LBX 玻璃挂载失败", e); }
  }

  function stopGlass() {
    clearTimeout(lgHealTimer);
    stopGlassObserver();
    if (lgUI) { try { lgUI.destroy(); } catch (e) {} lgUI = null; delete window.__vcixGlassUI; }
    if (window.VCIX_SCENE) { try { VCIX_SCENE.destroy(); } catch (e) {} }
    untagGlassDom();
  }

  // 玻璃档位下 range 的进度条填充（glass.css 用 --fill 画已滑过的一段）
  document.addEventListener("input", function (e) {
    const t = e.target;
    if (t && t.type === "range") syncRangeFill(t);
  }, true);

  // ============================================================
  // 注入到 🎨 弹窗：顶部风格开关 + 当前风格的配色区
  // ============================================================
  function styleSwitchHTML() {
    const on = isGlass();
    const card = (key, title, sub, active) =>
      '<div class="skinCard' + (active ? " on" : "") + '" data-style-key="' + key + '">' +
        '<div class="skinMeta"><div class="skinName">' + esc(title) + '</div>' +
        '<div class="skinSub">' + esc(sub) + '</div></div>' +
        '<div class="skinTick">' + (active ? "✓" : "") + '</div></div>';
    return '<div class="tpTitle">界面风格 · 点一下切换</div>' +
      '<div class="styleGrid">' +
        card("classic", "经典", "三套主题 + 自定义配色", !on) +
        card("liquid", "液态玻璃", "iOS 27 质感 · 浮动玻璃条", on) +
      '</div>' +
      '<div class="skinHint">' + (on
        ? "当前是液态玻璃：下方可调极光与玻璃颜色。"
        : "当前是经典：下方主题行与自定义配色都可调。") + '</div>';
  }

  function glassColorsHTML() {
    const c = getGlassColors();
    const chips = GLASS_FIELDS.map(f =>
      '<div class="gcField"><span>' + esc(f.label) + '</span>' +
      '<button class="cwChip gcChip" data-gc="' + f.key + '" title="点开取色圆盘" ' +
      'style="background:' + c[f.key] + '"></button></div>').join("");
    const dark = lum(c.base) < 0.5;
    const tier = (window.__vcixGlassUI && window.__vcixGlassUI.quality)
      ? "当前渲染档位：" + String(window.__vcixGlassUI.quality).toUpperCase() +
        "（顶栏真折射 · 其余标准模糊）"
      : "渲染档位检测中…";
    return '<div class="tpDivider"></div>' +
      '<div class="tpTitle">液态玻璃配色（点色块开取色圆盘）</div>' +
      '<div class="gcGrid">' + chips + '</div>' +
      '<div class="skinHint">文字颜色会随「玻璃底色」明暗自动切换（现在：' +
        (dark ? "浅色文字" : "深色文字") + '）。' + tier + '</div>' +
      '<div class="tpBtns"><button id="gcReset">恢复默认玻璃配色</button></div>';
  }

  function sectionHTML() {
    return '<div data-vcix-section="1">' +
      styleSwitchHTML() +
      (isGlass() ? glassColorsHTML() : "") +
      '</div>';
  }

  function bindSection(box) {
    box.querySelectorAll("[data-style-key]").forEach(n => {
      n.onclick = (ev) => {
        ev.stopPropagation();
        const key = n.dataset.styleKey;
        const wantGlass = key === "liquid";
        if (wantGlass === isGlass()) return;              // 已经在这个风格，不用动
        setSkin(wantGlass ? "liquid" : "");
        rerender();
        try { if (typeof toast === "function") toast(wantGlass ? "已切换到液态玻璃" : "已切换回经典风格"); } catch (e) {}
      };
    });
    box.querySelectorAll("[data-gc]").forEach(n => {
      n.onclick = (ev) => {
        ev.stopPropagation();
        const key = n.dataset.gc;
        const cur = getGlassColors();
        if (typeof openColorWheel !== "function") return;
        openColorWheel(n, cur[key], (hex) => {
          if (!hex) return;
          const c = getGlassColors();
          c[key] = hex;
          saveGlassColors(c);
          applyGlassColors();                             // 即时生效，不用点"应用"
          rerender();
        });
      };
    });
    const rs = el("gcReset");
    if (rs) rs.onclick = (ev) => {
      ev.stopPropagation();
      saveGlassColors(Object.assign({}, GLASS_DEFAULTS));
      applyGlassColors();
      rerender();
      try { if (typeof toast === "function") toast("玻璃配色已恢复默认"); } catch (e) {}
    };
  }

  function rerender() {
    if (typeof renderThemePalette === "function") renderThemePalette();
  }

  /**
   * 挂到主题弹窗的渲染流程上：它每次重绘完，我们做两件事：
   *   ① 把风格开关插到最前面（始终可见）
   *   ② 玻璃模式下，把经典那套主题行/自定义配色**隐藏**——两套配色并存但一次只显示一套，
   *      避免"改了没反应"（在玻璃模式下改经典的不透明配色本来也不会生效）
   */
  function patchPalette() {
    if (typeof renderThemePalette !== "function" || renderThemePalette.__vcixPatched) return false;
    const orig = renderThemePalette;
    const wrapped = function () {
      const r = orig.apply(this, arguments);
      try {
        const box = el("themePalette");
        if (box) {
          box.querySelectorAll("[data-vcix-section]").forEach(n => n.remove());
          const glass = isGlass();
          Array.from(box.children).forEach(n => { n.style.display = glass ? "none" : ""; });
          box.insertAdjacentHTML("afterbegin", sectionHTML());
          bindSection(box);
        }
      } catch (e) { console.warn("[skin] 注入风格区失败", e); }
      return r;
    };
    wrapped.__vcixPatched = true;
    renderThemePalette = wrapped;
    return true;
  }

  /** 点经典主题行时退出玻璃（两套并存，但一次只启用一套；必须调 stopGlass 拆掉透镜/极光画布与 data-glass） */
  function patchSetTheme() {
    if (typeof setTheme !== "function" || setTheme.__vcixPatched) return false;
    const orig = setTheme;
    const wrapped = function (name) {
      if (isGlass()) {
        try { localStorage.setItem(SKIN_KEY, "off"); } catch (e) {}
        stopGlass();
        document.documentElement.removeAttribute("data-skin");
        clearGlassVars();
      }
      return orig.apply(this, arguments);
    };
    wrapped.__vcixPatched = true;
    setTheme = wrapped;
    return true;
  }

  /** applyTheme 会把 CM 主题设成底层主题的；玻璃激活时要在它之后再改回来 */
  function patchApplyTheme() {
    if (typeof applyTheme !== "function" || applyTheme.__vcixPatched) return false;
    const orig = applyTheme;
    const wrapped = function () {
      const r = orig.apply(this, arguments);
      const s = SKINS[getSkin()];
      if (s) {
        try { if (typeof cm !== "undefined" && cm && cm.setOption) cm.setOption("theme", s.cmTheme); } catch (e) {}
        applyGlassColors();
      }
      return r;
    };
    wrapped.__vcixPatched = true;
    applyTheme = wrapped;
    return true;
  }

  // ============================================================
  // 启动
  // ============================================================
  const bootSkin = getSkin();
  if (bootSkin) document.documentElement.setAttribute("data-skin", bootSkin);
  if (bootSkin === "liquid") {
    // 解析期预启动（本脚本在 body 末尾、app.js 之前）：首帧就带上材质、
    // 打好标记并挂上 LBX —— 否则要等 load+500ms，会看到半秒无玻璃的闪变。
    // 此时 mixHex/luminanceOf 还没加载（app.js），glassVars 用内置兜底值；
    // init() 里会用真实工具函数重新推导一遍。
    try { applyGlassColors(); startGlass(); } catch (e) { console.error("[skin] 玻璃预启动失败", e); }
  }

  function init(tries) {
    tries = tries || 0;
    const ok = patchPalette() && patchSetTheme() && patchApplyTheme();
    if (!ok && tries < 16) { setTimeout(() => init(tries + 1), 250); return; }
    applySkin(getSkin());                        // 兜底应用一次（含玻璃配色变量）
    setTimeout(() => {
      const s = SKINS[getSkin()];
      if (s && typeof cm !== "undefined" && cm && cm.setOption) cm.setOption("theme", s.cmTheme);
    }, 900);
    window.VCIX_SKIN._loaded = true;
    if (window.console) console.log("[skin] 就绪：" + (getSkin() || "经典") + "（玻璃配色：" + JSON.stringify(getGlassColors()) + "）");
  }

  window.VCIX_SKIN = {
    init: () => init(0),
    styles: () => [{ id: "classic", name: "经典" }, { id: "liquid", name: "液态玻璃" }],
    get: getSkin,
    isGlass: isGlass,
    set: (n) => { setSkin(n); rerender(); },
    apply: applySkin,                            // 只应用不写存储（供预览用）
    glassColors: getGlassColors,
    setGlassColors: (c) => { saveGlassColors(Object.assign(getGlassColors(), c)); applyGlassColors(); rerender(); },
    resetGlassColors: () => { saveGlassColors(Object.assign({}, GLASS_DEFAULTS)); applyGlassColors(); rerender(); },
    _loaded: false,
  };

  window.addEventListener("load", () => setTimeout(() => { try { init(0); } catch (e) { console.error("[skin] init 失败", e); } }, 500));
})();
