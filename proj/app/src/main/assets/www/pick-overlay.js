// ============================================================
// 指点修改 overlay（0.15.a1）——注入浏览器预览页的 picker
// 由 MainActivity.webPickArm(true) 经 evaluateJavascript 注入；
// 指点模式开启期间，页面每次加载完成（onPageFinished）自动重注。
// 通信：采集完成后经 window.VCIPicker.submit(json) 回传宿主。
// 幂等：重复注入先执行上一实例的清理函数。
// ============================================================
(function () {
  "use strict";
  if (window.__vciPickCleanup) { try { window.__vciPickCleanup(); } catch (e) {} }
  if (!window.VCIPicker) return;   // 无桥（不该发生）：静默退出

  var ball = null, card = null, ta = null;
  var target = null;               // 当前焦点元素
  var lastX = 0, lastY = 0;

  // ---------- 样式 ----------
  var BALL_CSS =
    "position:fixed;width:18px;height:18px;margin:-9px 0 0 -9px;border-radius:50%;" +
    "background:radial-gradient(circle at 35% 35%,#cdd6f4 0%,#89b4fa 45%,#1e66f5 100%);" +
    "box-shadow:0 0 10px 3px rgba(137,180,250,.85),0 0 2px 1px #fff inset;" +
    "z-index:2147483646;pointer-events:none;";
  var CARD_CSS =
    "position:fixed;width:300px;max-width:calc(100vw - 16px);box-sizing:border-box;" +
    "background:#1e1e2e;border:1px solid #45475a;border-radius:10px;padding:8px;" +
    "box-shadow:0 6px 24px rgba(0,0,0,.5);z-index:2147483647;" +
    "font:13px/1.5 sans-serif;color:#cdd6f4;";
  var TA_CSS =
    "width:100%;box-sizing:border-box;resize:none;border-radius:6px;border:1px solid #45475a;" +
    "background:#181825;color:#cdd6f4;padding:6px;font:13px/1.4 sans-serif;outline:none;";
  var BTN_CSS =
    "border:none;border-radius:6px;padding:5px 14px;font:13px sans-serif;cursor:pointer;";
  var TAG_CSS = "font-size:11px;color:#a6adc8;margin:0 0 6px;word-break:break-all;" +
    "max-height:34px;overflow:hidden;";

  // ---------- 元素描述符 ----------
  function cssPath(el) {
    var parts = [], depth = 0;
    while (el && el.nodeType === 1 && depth < 6) {
      var seg = el.tagName.toLowerCase();
      if (el.id) { seg += "#" + el.id; parts.unshift(seg); break; }
      var cls = (el.className && typeof el.className === "string")
        ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 2) : [];
      if (cls.length) seg += "." + cls.join(".");
      var sameTag = 0, idx = 0, sib = el.parentElement ? el.parentElement.children : [];
      for (var i = 0; i < sib.length; i++) {
        if (sib[i].tagName === el.tagName) { sameTag++; if (sib[i] === el) idx = sameTag; }
      }
      if (sameTag > 1) seg += ":nth-of-type(" + idx + ")";
      parts.unshift(seg);
      el = el.parentElement;
      depth++;
    }
    return parts.join(" > ");
  }

  // 要交给 AI 的计算样式属性（顺序固定，便于模型对照；默认值会被过滤掉）
  var STYLE_KEYS = [
    "display", "position", "top", "right", "bottom", "left", "width", "height",
    "margin", "padding", "box-sizing", "color", "background-color", "background-image",
    "border", "border-radius", "font-family", "font-size", "font-weight", "line-height",
    "text-align", "letter-spacing", "box-shadow", "opacity", "z-index", "overflow",
    "flex-direction", "justify-content", "align-items", "gap", "transform", "transition"
  ];
  var DEFAULTY = { "none": 1, "normal": 1, "auto": 1, "0px": 1, "static": 1, "visible": 1, "rgba(0, 0, 0, 0)": 1 };

  /** 该元素的实际生效样式（只保留非默认值，避免把整张表塞给模型） */
  function computedStyles(el) {
    var out = {};
    try {
      var cs = window.getComputedStyle(el);
      STYLE_KEYS.forEach(function (k) {
        var v = cs.getPropertyValue(k);
        if (!v) return;
        v = String(v).trim();
        if (!v || DEFAULTY[v]) return;
        out[k] = v;
      });
    } catch (e) {}
    return out;
  }

  /**
   * 命中该元素的 CSS 规则原文 —— 这就是「点到 CSS 详细代码上」的关键：
   * 不只是说"它长什么样"，而是把真正作用在它身上的选择器与声明给出来，
   * 让 AI 能直接定位到源码里该改哪条规则。跨域样式表读不到 cssRules，跳过。
   */
  function matchedRules(el) {
    var out = [], LIMIT = 12;
    try {
      var sheets = document.styleSheets;
      for (var i = 0; i < sheets.length && out.length < LIMIT; i++) {
        var rules = null;
        try { rules = sheets[i].cssRules; } catch (e) { continue; }
        if (!rules) continue;
        var href = sheets[i].href || "(页面内 <style>)";
        for (var j = 0; j < rules.length && out.length < LIMIT; j++) {
          var r = rules[j];
          if (!r.selectorText || !r.style) continue;   // 跳过 @media 等分组规则
          var hit = false;
          try { hit = el.matches(r.selectorText); } catch (e2) { hit = false; }
          if (!hit) continue;
          var css = r.style.cssText || "";
          if (css.length > 300) css = css.slice(0, 300) + "…";
          out.push({ sheet: href, selector: r.selectorText, css: css });
        }
      }
    } catch (e) {}
    return out;
  }

  /** 祖先链（带 id/class），给 AI 判断"这个元素在页面结构里的位置" */
  function ancestorChain(el) {
    var out = [], p = el.parentElement, n = 0;
    while (p && p.nodeType === 1 && n < 5) {
      var s = p.tagName.toLowerCase();
      if (p.id) s += "#" + p.id;
      else if (p.className && typeof p.className === "string") {
        var c = p.className.trim().split(/\s+/).filter(Boolean).slice(0, 2);
        if (c.length) s += "." + c.join(".");
      }
      out.push(s);
      p = p.parentElement; n++;
    }
    return out;
  }

  function describe(el) {
    var html = (el.outerHTML || "").replace(/\s+/g, " ").trim();
    if (html.length > 800) html = html.slice(0, 800) + "…";
    var text = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
    if (text.length > 200) text = text.slice(0, 200) + "…";
    var r = el.getBoundingClientRect();
    return {
      url: location.href,
      cssPath: cssPath(el),
      tag: el.tagName.toLowerCase(),
      id: el.id || "",
      classes: (el.className && typeof el.className === "string") ? el.className.trim() : "",
      html: html,
      text: text,
      inlineStyle: el.getAttribute("style") || "",
      rect: { left: Math.round(r.left), top: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) },
      computed: computedStyles(el),
      rules: matchedRules(el),
      ancestors: ancestorChain(el),
      childCount: el.children ? el.children.length : 0
    };
  }

  // ---------- 覆盖层 ----------
  function ensureBall() {
    if (ball) return ball;
    ball = document.createElement("div");
    ball.setAttribute("style", BALL_CSS);
    ball.style.display = "none";
    (document.documentElement || document.body).appendChild(ball);
    return ball;
  }

  function closeCard() {
    if (card && card.parentNode) card.parentNode.removeChild(card);
    card = null; ta = null;
  }

  function placeCard() {
    if (!card) return;
    var w = card.offsetWidth, h = card.offsetHeight;
    var vw = window.innerWidth, vh = window.innerHeight;
    var left = Math.max(8, Math.min(lastX - w / 2, vw - w - 8));
    var top = lastY + 16;
    if (top + h > vh - 8) top = Math.max(8, lastY - h - 16);   // 近底边上翻到球上方
    card.style.left = Math.round(left) + "px";
    card.style.top = Math.round(top) + "px";
  }

  function openCard(el) {
    closeCard();
    var d = describe(el);
    card = document.createElement("div");
    card.setAttribute("style", CARD_CSS);

    var tag = document.createElement("div");
    tag.setAttribute("style", TAG_CSS);
    tag.textContent = "🎯 " + (d.tag + (d.id ? "#" + d.id : "")) + " — " + d.text.slice(0, 40);

    ta = document.createElement("textarea");
    ta.setAttribute("style", TA_CSS);
    ta.rows = 3;
    ta.placeholder = "想让这里变成什么样？（如：改成圆角蓝色按钮）";

    var bar = document.createElement("div");
    bar.setAttribute("style", "display:flex;gap:8px;justify-content:flex-end;margin-top:6px;");

    var btnCancel = document.createElement("button");
    btnCancel.textContent = "取消";
    btnCancel.setAttribute("style", BTN_CSS + "background:#45475a;color:#cdd6f4;");
    btnCancel.addEventListener("click", function (ev) {
      ev.stopPropagation(); ev.preventDefault();
      closeCard();
    });

    var btnSend = document.createElement("button");
    btnSend.textContent = "发送给 AI";
    btnSend.setAttribute("style", BTN_CSS + "background:#89b4fa;color:#11111b;font-weight:bold;");
    btnSend.addEventListener("click", function (ev) {
      ev.stopPropagation(); ev.preventDefault();
      var instruction = (ta.value || "").trim();
      if (!instruction) { ta.focus(); return; }
      var payload = describe(el);
      payload.instruction = instruction;
      try { window.VCIPicker.submit(JSON.stringify(payload)); } catch (e) {}
      closeCard();
      flash("已发送给 AI ✓");
    });

    bar.appendChild(btnCancel);
    bar.appendChild(btnSend);
    card.appendChild(tag);
    card.appendChild(ta);
    card.appendChild(bar);
    (document.documentElement || document.body).appendChild(card);
    placeCard();
    setTimeout(function () { if (ta) ta.focus(); }, 120);
  }

  function flash(msg) {
    var t = document.createElement("div");
    t.textContent = msg;
    t.setAttribute("style",
      "position:fixed;left:50%;bottom:40px;transform:translateX(-50%);" +
      "background:#1e1e2e;color:#a6e3a1;border:1px solid #45475a;border-radius:8px;" +
      "padding:6px 14px;font:13px sans-serif;z-index:2147483647;pointer-events:none;");
    (document.documentElement || document.body).appendChild(t);
    setTimeout(function () { if (t.parentNode) t.parentNode.removeChild(t); }, 1600);
  }

  // ---------- 触摸拦截（capture 阶段，防链接跳转/按钮触发） ----------
  function inOverlay(el) {
    return (card && card.contains(el)) || (ball && ball === el);
  }

  function onTap(ev) {
    var t = ev.target;
    if (t && inOverlay(t)) return;                 // 输入卡内部交互放行
    ev.preventDefault();
    ev.stopPropagation();
    if (ev.stopImmediatePropagation) ev.stopImmediatePropagation();
    var x = lastX, y = lastY;
    if (ev.changedTouches && ev.changedTouches.length) {
      x = ev.changedTouches[0].clientX; y = ev.changedTouches[0].clientY;
    } else if (typeof ev.clientX === "number") {
      x = ev.clientX; y = ev.clientY;
    }
    lastX = x; lastY = y;
    var el = document.elementFromPoint(x, y);
    if (!el || el === document.documentElement || el === document.body) {
      // 点到空白：打开添加模式卡片
      ensureBall().style.display = "block";
      ball.style.left = x + "px"; ball.style.top = y + "px";
      closeCard();
      openBlankCard(x, y);
      return;
    }
    target = el;
    ensureBall().style.display = "block";
    ball.style.left = x + "px"; ball.style.top = y + "px";
    openCard(el);
  }

  function openBlankCard(x, y) {
    closeCard();
    card = document.createElement("div");
    card.setAttribute("style", CARD_CSS);

    var tag = document.createElement("div");
    tag.setAttribute("style", TAG_CSS);
    tag.textContent = "➕ 空白区域 — 在此添加新内容";

    ta = document.createElement("textarea");
    ta.setAttribute("style", TA_CSS);
    ta.rows = 3;
    ta.placeholder = "想在这里添加什么？（如：一个蓝色按钮，文字是\"点击我\"）";

    var bar = document.createElement("div");
    bar.setAttribute("style", "display:flex;gap:8px;justify-content:flex-end;margin-top:6px;");

    var btnCancel = document.createElement("button");
    btnCancel.textContent = "取消";
    btnCancel.setAttribute("style", BTN_CSS + "background:#45475a;color:#cdd6f4;");
    btnCancel.addEventListener("click", function (ev) {
      ev.stopPropagation(); ev.preventDefault();
      closeCard();
    });

    var btnSend = document.createElement("button");
    btnSend.textContent = "发送给 AI";
    btnSend.setAttribute("style", BTN_CSS + "background:#a6e3a1;color:#11111b;font-weight:bold;");
    btnSend.addEventListener("click", function (ev) {
      ev.stopPropagation(); ev.preventDefault();
      var instruction = (ta.value || "").trim();
      if (!instruction) { ta.focus(); return; }
      var payload = {
        url: location.href,
        blank: true,
        pos: { x: x, y: y },
        instruction: instruction
      };
      try { window.VCIPicker.submit(JSON.stringify(payload)); } catch (e) {}
      closeCard();
      flash("已发送给 AI ✓");
    });

    bar.appendChild(btnCancel);
    bar.appendChild(btnSend);
    card.appendChild(tag);
    card.appendChild(ta);
    card.appendChild(bar);
    (document.documentElement || document.body).appendChild(card);
    lastX = x; lastY = y;
    placeCard();
    setTimeout(function () { if (ta) ta.focus(); }, 120);
  }

  // click 在 touchend 后触发，拦 click 即可覆盖触摸与鼠标；touchend 拦一道防快速导航
  document.addEventListener("click", onTap, true);
  document.addEventListener("touchend", onTap, true);

  // ---------- 清理（重复注入或关闭指点模式时调用） ----------
  window.__vciPickCleanup = function () {
    document.removeEventListener("click", onTap, true);
    document.removeEventListener("touchend", onTap, true);
    if (ball && ball.parentNode) ball.parentNode.removeChild(ball);
    closeCard();
    ball = null; target = null;
    delete window.__vciPickCleanup;
  };
})();
