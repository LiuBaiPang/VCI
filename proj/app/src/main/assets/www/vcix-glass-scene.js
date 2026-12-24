/* ============================================================
 * vcix-glass-scene.js —— 液态玻璃的极光场景（canvas 版）
 *
 * 0.46.0 起并入主线（lbx-liquid-glass 标准接入）：
 *   原来极光是 CSS（body::before 渐变 + transform 动画），WebGL 采样不到；
 *   现在改为固定全屏 canvas 绘制同一套极光 + 光带，作为 LBXGlass Ultra 档
 *   的背景纹理源（#topbar 的真折射就折射这层）。CSS 版已从 vcix-skins.css 移除。
 *
 * 三条硬约束（来自 lbx-liquid-glass 的坐标映射要求）：
 *   ① canvas 宽高必须等于 CSS 像素尺寸（1:1，不乘 dpr）——
 *      着色器用 bg.width 做归一化，背板与显示尺寸不一致采样就会错位；
 *   ② 每帧画完调 notify() → ui.invalidate(true)，让镜头重传纹理；
 *   ③ 减少动态效果时只画一帧静止；页面隐藏时停帧（skill 的资源红线）。
 *
 * 配色来源：vcix-skin.js 写在 :root 上的 --vcix-aurora-*-rgb / --vcix-glass-rgb
 * （用户在 🎨 里改色 → applyGlassColors → VCIX_SCENE.redraw() 即时跟上）。
 * ============================================================ */
(function () {
  "use strict";

  var canvas = null, ctx = null, rafId = 0, running = false, lastDraw = 0;
  var INTERVAL = 1000 / 15;                 // 15fps：极光移动很慢，够顺且省电
  var reducedMq = null;

  function cssVar(name, fallback) {
    try {
      var v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
      return v || fallback;
    } catch (e) { return fallback; }
  }

  /** 极光参数：与 vcix-skins.css 旧 CSS 版逐层对应（画的时候反序，让第一层在最上面） */
  function layers() {
    var a1 = cssVar("--vcix-aurora-1-rgb", "99,102,241");
    var a2 = cssVar("--vcix-aurora-2-rgb", "6,182,212");
    var a3 = cssVar("--vcix-aurora-3-rgb", "168,85,247");
    var gp = cssVar("--vcix-glass-rgb", "28,38,88");
    // [rx%, ry%, x%, y%, rgb, alpha, stop] —— 顺序 = CSS background 第一层在前
    // 顶部中段补一层极光冠（aurora3 @ 50%,5%），让悬浮 #topbar 的 Ultra 真折射全宽都有光谱可采样，不留中段纯黑空洞
    return [
      [0.40, 0.36, 0.16, 0.20, a1, 0.70, 0.66],
      [0.50, 0.28, 0.50, 0.05, a3, 0.42, 0.75],
      [0.36, 0.40, 0.84, 0.16, a2, 0.60, 0.68],
      [0.44, 0.38, 0.74, 0.80, a3, 0.55, 0.68],
      [0.34, 0.34, 0.24, 0.84, a2, 0.50, 0.70],
      [0.28, 0.30, 0.60, 0.42, a1, 0.34, 0.72],
      [0.70, 0.60, 0.50, 0.50, gp, 0.55, 0.76]
    ];
  }

  /** 慢漂移：模拟旧版 45s 的 translate+scale 动画，各层带相位差更自然 */
  function drift(t, phase) {
    var p = (t / 45000) * Math.PI * 2 + phase;
    return {
      ox: Math.sin(p) * 0.018,
      oy: Math.cos(p * 0.8) * 0.018,
      sc: 1.05 + 0.09 * (0.5 + 0.5 * Math.sin(p + 1.2))
    };
  }

  function blob(w, h, L, d) {
    var rx = L[0] * w * d.sc, ry = L[1] * h * d.sc;
    var cx = (L[2] + d.ox) * w, cy = (L[3] + d.oy) * h;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.scale(rx, ry);
    var g = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
    g.addColorStop(0, "rgba(" + L[4] + "," + L[5] + ")");
    g.addColorStop(L[6], "rgba(" + L[4] + ",0)");
    ctx.fillStyle = g;
    ctx.fillRect(-1, -1, 2, 2);
    ctx.restore();
  }

  /** 高光带：旧版 body::after 的 115deg 白色光带，26s 缓慢横扫 */
  function sheen(w, h, t) {
    var th = 115 * Math.PI / 180;
    var dx = Math.sin(th), dy = -Math.cos(th);
    var len = Math.abs(w * dx) + Math.abs(h * dy);
    var sweep = Math.sin((t / 26000) * Math.PI * 2) * 0.16 * len;
    var cx = w / 2 + dx * sweep, cy = h / 2 + dy * sweep;
    var g = ctx.createLinearGradient(
      cx - dx * len / 2, cy - dy * len / 2,
      cx + dx * len / 2, cy + dy * len / 2);
    g.addColorStop(0.00, "rgba(255,255,255,0)");
    g.addColorStop(0.40, "rgba(255,255,255,0)");
    g.addColorStop(0.48, "rgba(255,255,255,.045)");
    g.addColorStop(0.51, "rgba(255,255,255,.09)");
    g.addColorStop(0.54, "rgba(255,255,255,.04)");
    g.addColorStop(0.62, "rgba(255,255,255,0)");
    g.addColorStop(1.00, "rgba(255,255,255,0)");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, w, h);
  }

  function drawFrame(t) {
    if (!ctx) return;
    var w = canvas.width, h = canvas.height;
    ctx.fillStyle = cssVar("--vcix-page", "#05070f");
    ctx.fillRect(0, 0, w, h);
    var ls = layers();
    for (var i = ls.length - 1; i >= 0; i--) blob(w, h, ls[i], drift(t, i * 0.7));
    sheen(w, h, t);
  }

  /** 通知镜头重传纹理（仅 Ultra 档需要；Standard/Lite 无镜头，零开销） */
  function notify() {
    try {
      var ui = window.__vcixGlassUI;
      if (ui && ui.quality === "ultra") ui.invalidate(true);
    } catch (e) {}
  }

  function tick(now) {
    rafId = 0;
    if (!running) return;
    if (now - lastDraw >= INTERVAL) {
      lastDraw = now;
      drawFrame(now);
      notify();
    }
    rafId = requestAnimationFrame(tick);
  }

  function schedule() {
    if (!running || rafId) return;
    if (reducedMq && reducedMq.matches) return;   // 减少动态：静止一帧，不进循环
    rafId = requestAnimationFrame(tick);
  }

  function onVisibility() {
    if (document.hidden) {
      if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    } else {
      lastDraw = 0;
      schedule();
    }
  }

  function resize() {
    if (!canvas) return;
    var w = Math.max(1, Math.round(window.innerWidth));
    var h = Math.max(1, Math.round(window.innerHeight));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;               // 1:1 CSS 像素（见文件头约束①）
      canvas.height = h;
      drawFrame(performance.now());   // 注意：这里曾误写成不存在的 redraw()，
      notify();                       // ReferenceError 会把 startGlass 打断、mount 被跳过
    }
  }

  window.VCIX_SCENE = {
    /** 创建 canvas（幂等）。返回 canvas 元素，供 LBXGlass 当 source。 */
    ensure: function () {
      if (canvas) return canvas;
      canvas = document.createElement("canvas");
      canvas.id = "lgScene";
      canvas.setAttribute("aria-hidden", "true");
      ctx = canvas.getContext("2d", { alpha: false });
      if (!ctx) { canvas = null; return null; }
      try {
        reducedMq = window.matchMedia("(prefers-reduced-motion: reduce)");
        reducedMq.addEventListener("change", function () {
          if (running) { if (reducedMq.matches && rafId) { cancelAnimationFrame(rafId); rafId = 0; drawFrame(0); notify(); } else schedule(); }
        });
      } catch (e) {}
      document.addEventListener("visibilitychange", onVisibility);
      window.addEventListener("resize", resize, { passive: true });
      document.body.insertBefore(canvas, document.body.firstChild);
      resize();
      drawFrame(0);
      return canvas;
    },
    start: function () {
      if (!canvas) this.ensure();
      if (!canvas) return;
      running = true;
      lastDraw = 0;
      drawFrame(performance.now());
      notify();
      schedule();
    },
    stop: function () {
      running = false;
      if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    },
    /** 配色变化后重画一帧（下一帧动画会自然续上） */
    redraw: function () {
      if (!canvas) return;
      drawFrame(performance.now());
      notify();
    },
    destroy: function () {
      this.stop();
      try { document.removeEventListener("visibilitychange", onVisibility); } catch (e) {}
      try { window.removeEventListener("resize", resize); } catch (e) {}
      if (canvas) { canvas.remove(); }
      canvas = null; ctx = null;
    },
    get el() { return canvas; }
  };
})();
