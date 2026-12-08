/* ============================================================
 * 界面风格引擎（0.24.0 起并入主线；VCIX 是这套界面系统的开发代号）
 *
 * 两套风格并列，**各自都能调色**：
 *   ① 经典    —— 原来的三套主题（深蓝/高对比/纯白）+ 「自定义编辑器配色」
 *                 配色存在 app.js 的 vci.customColors 里，逻辑完全没动。
 *   ② 液态玻璃 —— iOS 27 质感的真透明玻璃：浮动玻璃条顶栏 + 镜面边缘
 *                 高光 + 染色玻璃主按钮 + 彩色极光背景（VCI-GLASS 分支重做）。
 *                 配色存在本模块的 vcix.glassColors.v1 里。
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
  let glassVarKeys = [];

  function clearGlassVars() {
    const root = document.documentElement;
    glassVarKeys.forEach(k => { try { root.style.removeProperty(k); } catch (e) {} });
    glassVarKeys = [];
  }

  /**
   * 由 6 个用户色推导整套玻璃变量。
   * 要点：底色明暗决定文字用亮还是暗 → 选浅色玻璃底也能正常用。
   */
  function glassVars(c) {
    const dark = lum(c.base) < 0.5;
    const text = dark ? "#eef2ff" : "#141a2c";
    const accRgb = toRgbTriplet(c.accent);
    return {
      "--vcix-aurora-1-rgb": toRgbTriplet(c.aurora1),
      "--vcix-aurora-2-rgb": toRgbTriplet(c.aurora2),
      "--vcix-aurora-3-rgb": toRgbTriplet(c.aurora3),
      "--vcix-glass-rgb": toRgbTriplet(c.base),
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
    };
  }

  function applyGlassColors() {
    clearGlassVars();
    if (!isGlass()) return;
    const vars = glassVars(getGlassColors());
    const root = document.documentElement;
    Object.keys(vars).forEach(k => { root.style.setProperty(k, vars[k]); glassVarKeys.push(k); });
  }

  // ============================================================
  // 应用风格
  // ============================================================
  function applySkin(name) {
    const s = SKINS[name];
    const root = document.documentElement;
    if (!s) {                                   // 回到经典：恢复用户上次用的主题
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
    return '<div class="tpDivider"></div>' +
      '<div class="tpTitle">液态玻璃配色（点色块开取色圆盘）</div>' +
      '<div class="gcGrid">' + chips + '</div>' +
      '<div class="skinHint">文字颜色会随「玻璃底色」明暗自动切换（现在：' +
        (dark ? "浅色文字" : "深色文字") + '）。</div>' +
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

  /** 点经典主题行时退出玻璃（两套并存，但一次只启用一套） */
  function patchSetTheme() {
    if (typeof setTheme !== "function" || setTheme.__vcixPatched) return false;
    const orig = setTheme;
    const wrapped = function (name) {
      if (isGlass()) {
        try { localStorage.setItem(SKIN_KEY, "off"); } catch (e) {}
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
