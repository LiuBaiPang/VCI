/* VCI RegionPick v2 — 圈选模式：拖拽画矩形，检测区域内组件，支持修改或添加 */
(function () {
  if (window.__vciRegion) { window.__vciRegion.arm(); return }

  var overlay = null, box = null, startX = 0, startY = 0, isDown = false
  var active = false, lastRect = null, selectedEls = [], pickedIdx = -1

  /* ---------- helpers ---------- */
  function $(id) { return document.getElementById(id) }
  function send(m) { m.__vci = 1; window.VCIRegion && window.VCIRegion.submit(JSON.stringify(m)) }
  function esc(s) { var d = document.createElement('div'); d.textContent = s; return d.innerHTML }

  function cssPath(el) {
    if (!el || el === document.body) return 'body'
    if (el.id) return '#' + el.id
    var parts = [], cur = el
    while (cur && cur !== document.body) {
      var p = cur.tagName.toLowerCase()
      if (cur.className && typeof cur.className === 'string') {
        var c = cur.className.trim().split(/\s+/).filter(Boolean).slice(0, 2)
        if (c.length) p += '.' + c.join('.')
      }
      var sib = cur.parentElement ? Array.from(cur.parentElement.children).filter(function (e) { return e.tagName === cur.tagName }) : []
      if (sib.length > 1) p += ':nth-of-type(' + (sib.indexOf(cur) + 1) + ')'
      parts.unshift(p); cur = cur.parentElement
    }
    return parts.join(' > ')
  }

  var REGION_STYLE_KEYS = ['display', 'position', 'width', 'height', 'margin', 'padding',
    'color', 'background-color', 'border', 'border-radius', 'font-size', 'font-weight',
    'line-height', 'text-align', 'flex-direction', 'justify-content', 'align-items', 'gap', 'box-shadow'];

  /** 元素的关键样式（只留非默认值，避免消息过长） */
  function keyStyles(el) {
    var out = {}, cs
    try { cs = window.getComputedStyle(el) } catch (e) { return out }
    REGION_STYLE_KEYS.forEach(function (k) {
      var v = String(cs.getPropertyValue(k) || '').trim()
      if (!v || v === 'none' || v === 'normal' || v === 'auto' || v === '0px' || v === 'static' || v === 'rgba(0, 0, 0, 0)') return
      out[k] = v
    })
    return out
  }

  /** 命中该元素的 CSS 规则原文（同源表；跨域读不到就跳过） */
  function matchedRules(el) {
    var out = [], LIMIT = 6
    try {
      var sheets = document.styleSheets
      for (var i = 0; i < sheets.length && out.length < LIMIT; i++) {
        var rules = null
        try { rules = sheets[i].cssRules } catch (e) { continue }
        if (!rules) continue
        for (var j = 0; j < rules.length && out.length < LIMIT; j++) {
          var r = rules[j]
          if (!r.selectorText || !r.style) continue
          var hit = false
          try { hit = el.matches(r.selectorText) } catch (e2) { hit = false }
          if (!hit) continue
          var css = (r.style.cssText || '').slice(0, 220)
          out.push({ selector: r.selectorText, css: css })
        }
      }
    } catch (e) {}
    return out
  }

  function findElsInRect(rect) {
    var els = document.querySelectorAll('body *')
    var found = []
    for (var i = 0; i < els.length; i++) {
      var el = els[i]
      if (el.closest('#__vciRegionOverlay')) continue
      var r = el.getBoundingClientRect()
      if (r.width < 2 || r.height < 2) continue
      /* 元素与矩形有交集即算在内 */
      if (r.left < rect.right && r.right > rect.left && r.top < rect.bottom && r.bottom > rect.top) {
        var style = window.getComputedStyle(el)
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue
        found.push({
          el: el,
          rect: { left: Math.round(r.left), top: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) },
          selector: cssPath(el),
          tag: el.tagName.toLowerCase(),
          text: (el.textContent || '').trim().slice(0, 60),
          html: el.outerHTML.slice(0, 400),
          isContainer: el.children.length > 0,
          styles: keyStyles(el),
          rules: matchedRules(el)
        })
      }
    }
    /* 按面积排序，小的在前（更具体的元素优先） */
    found.sort(function (a, b) { return (a.rect.width * a.rect.height) - (b.rect.width * b.rect.height) })
    return found
  }

  /** 区域元素清单（给 AI 的"周围一片 CSS"；最多 10 个，每项带选择器+样式+命中规则） */
  function regionElements() {
    return selectedEls.slice(0, 10).map(function (e) {
      return { selector: e.selector, tag: e.tag, text: e.text, rect: e.rect, styles: e.styles, rules: e.rules }
    })
  }

  /* ---------- overlay UI ---------- */
  function build() {
    if (overlay) return
    overlay = document.createElement('div')
    overlay.id = '__vciRegionOverlay'
    overlay.innerHTML =
      '<style>' +
      '#__vciRegionOverlay{position:fixed;inset:0;z-index:2147483646;cursor:crosshair;background:rgba(56,139,253,.05)}' +
      '#__vciRegionBox{position:fixed;border:2px solid #388bfd;background:rgba(56,139,253,.12);display:none;pointer-events:none;z-index:2147483647}' +
      '#__vciRegionTip{position:fixed;top:10px;left:50%;transform:translateX(-50%);background:#0d1117;border:1px solid #30363d;color:#c9d1d9;padding:8px 14px;border-radius:8px;font:13px/1.4 system-ui;z-index:2147483647;box-shadow:0 4px 12px rgba(0,0,0,.4)}' +
      '#__vciRegionList{position:fixed;background:#161b22;border:1px solid #30363d;border-radius:10px;padding:10px;max-width:320px;max-height:400px;overflow:auto;z-index:2147483647;box-shadow:0 8px 24px rgba(0,0,0,.5);display:none}' +
      '#__vciRegionList h4{margin:0 0 8px;font:600 13px system-ui;color:#f0f6fc}' +
      '#__vciRegionList .item{padding:8px;border:1px solid #21262d;border-radius:6px;margin-bottom:6px;cursor:pointer;background:#0d1117}' +
      '#__vciRegionList .item:hover{border-color:#388bfd}' +
      '#__vciRegionList .item.sel{border-color:#388bfd;background:#161f33;box-shadow:0 0 0 1px #388bfd inset}' +
      '#__vciRegionList .item b{color:#79c0ff;font-size:12px}' +
      '#__vciRegionList .item span{color:#8b949e;font-size:11px;display:block;margin-top:2px}' +
      '#__vciRegionList .empty{color:#8b949e;text-align:center;padding:20px;font-size:13px}' +
      '#__vciRegionList textarea{width:100%;box-sizing:border-box;margin-top:8px;resize:none;border-radius:6px;' +
        'border:1px solid #30363d;background:#0d1117;color:#c9d1d9;padding:6px;font:12px/1.4 system-ui;outline:none}' +
      '#__vciRegionList textarea:focus{border-color:#388bfd}' +
      '#__vciRegionList .actions{display:flex;gap:8px;margin-top:10px}' +
      '#__vciRegionList .actions button{flex:1;padding:8px;border-radius:6px;border:1px solid #30363d;background:#21262d;color:#c9d1d9;cursor:pointer;font-size:12px}' +
      '#__vciRegionList .actions button.primary{background:#1f6feb;border-color:#388bfd;color:#fff}' +
      '</style>' +
      '<div id="__vciRegionTip">按住拖拽圈选区域 · 松开后选择操作 · 点击右上角 ✕ 退出</div>' +
      '<div id="__vciRegionBox"></div>' +
      '<div id="__vciRegionList"></div>'
    document.body.appendChild(overlay)

    /* 结果列表是 overlay 子元素：事件源自列表内部时放行（滚动/点击 item），否则按拖拽处理 */
    function inList(e) { var t = e.target; return t && t.closest && t.closest('#__vciRegionList') }
    overlay.addEventListener('mousedown', function (e) { if (inList(e)) return; onDown(e) })
    overlay.addEventListener('mousemove', function (e) { if (inList(e)) return; onMove(e) })
    overlay.addEventListener('mouseup', function (e) { if (inList(e)) return; onUp(e) })
    overlay.addEventListener('touchstart', function (e) { if (inList(e)) return; e.preventDefault(); onDown(e.touches[0]) }, { passive: false })
    overlay.addEventListener('touchmove', function (e) { if (inList(e)) return; e.preventDefault(); onMove(e.touches[0]) }, { passive: false })
    overlay.addEventListener('touchend', function (e) { if (inList(e)) return; e.preventDefault(); onUp(e.changedTouches[0]) }, { passive: false })
  }

  function onDown(e) {
    if (!active) return
    isDown = true
    startX = e.clientX; startY = e.clientY
    box = $('__vciRegionBox')
    box.style.display = 'block'
    box.style.left = startX + 'px'; box.style.top = startY + 'px'
    box.style.width = '0'; box.style.height = '0'
    hideList()
    if (e.preventDefault) e.preventDefault()
  }

  function onMove(e) {
    if (!isDown || !box) return
    var x = Math.min(e.clientX, startX), y = Math.min(e.clientY, startY)
    var w = Math.abs(e.clientX - startX), h = Math.abs(e.clientY - startY)
    box.style.left = x + 'px'; box.style.top = y + 'px'
    box.style.width = w + 'px'; box.style.height = h + 'px'
    if (e.preventDefault) e.preventDefault()
  }

  function onUp(e) {
    if (!isDown) return
    isDown = false
    var rect = {
      left: parseInt(box.style.left), top: parseInt(box.style.top),
      width: parseInt(box.style.width), height: parseInt(box.style.height),
      right: parseInt(box.style.left) + parseInt(box.style.width),
      bottom: parseInt(box.style.top) + parseInt(box.style.height)
    }
    box.style.display = 'none'
    if (rect.width < 10 || rect.height < 10) { showTip('区域太小，请重新圈选'); return }
    lastRect = rect
    selectedEls = findElsInRect(rect)
    showList(rect)
    if (e.preventDefault) e.preventDefault()
  }

  function showTip(t) { $('__vciRegionTip').textContent = t }
  function hideList() { $('__vciRegionList').style.display = 'none' }

  function showList(rect) {
    var list = $('__vciRegionList')
    // 默认选中面积最小的元素（最具体、通常就是用户想改的那个）
    pickedIdx = selectedEls.length ? 0 : -1
    var html = '<h4>圈选结果：' + selectedEls.length + ' 个元素</h4>'
    if (selectedEls.length === 0) {
      html += '<div class="empty">该区域没有组件<br>可以直接描述要在这里添加什么</div>'
    } else {
      selectedEls.slice(0, 8).forEach(function (item, i) {
        html += '<div class="item' + (i === pickedIdx ? ' sel' : '') + '" data-idx="' + i + '"><b>' + esc(item.tag) + '</b><span>' + esc(item.text || item.selector) + '</span></div>'
      })
      if (selectedEls.length > 8) html += '<div style="color:#8b949e;font-size:11px;text-align:center">还有 ' + (selectedEls.length - 8) + ' 个…</div>'
    }
    // 输入框：和「点选」一致，让你说清楚要改成什么样（此前圈选是点一下就发，没法表达意图）
    html += '<textarea id="__vciRegionTa" rows="3" placeholder="想让这里变成什么样？（如：改成圆角绿色按钮／在此加一个提交按钮）"></textarea>'
    html += '<div class="actions"><button id="__vciRegionCancel">取消</button>' +
            '<button class="primary" id="__vciRegionSend">发送给 AI</button></div>'
    list.innerHTML = html
    list.style.display = 'block'
    /* 定位在矩形附近 */
    var x = Math.min(rect.right + 10, window.innerWidth - 330)
    var y = Math.min(rect.top, window.innerHeight - 220)
    list.style.left = Math.max(10, x) + 'px'; list.style.top = Math.max(10, y) + 'px'

    /* 点元素 = 选中目标（不再立即发送） */
    list.querySelectorAll('.item').forEach(function (el) {
      el.addEventListener('click', function () {
        pickedIdx = parseInt(el.dataset.idx)
        list.querySelectorAll('.item').forEach(function (x) { x.classList.remove('sel') })
        el.classList.add('sel')
      })
    })
    $('__vciRegionSend').addEventListener('click', function () {
      var ta = $('__vciRegionTa')
      var instruction = ((ta && ta.value) || '').trim()
      var item = (pickedIdx >= 0 && selectedEls[pickedIdx]) ? selectedEls[pickedIdx] : null
      // 视口缩放/平移信息：预览页被双指或双击放大后，getBoundingClientRect 给的是布局视口坐标，
      // 不带上这个的话，原生按 density 折算会把截图区域算偏（页面放大后必然错位）。
      var vv = window.visualViewport
      var payload = {
        kind: 'regionPick',
        mode: item ? 'modify' : 'add',
        url: location.href,
        rect: lastRect,
        view: {
          scale: (vv && vv.scale) ? vv.scale : 1,
          offX: (vv && vv.offsetLeft) ? vv.offsetLeft : 0,
          offY: (vv && vv.offsetTop) ? vv.offsetTop : 0
        },
        element: item ? {
          selector: item.selector, tag: item.tag,
          text: item.text.slice(0, 300), html: item.html,
          pos: item.rect, styles: item.styles, rules: item.rules
        } : null,
        elements: regionElements(),
        allCount: selectedEls.length,
        instruction: instruction
      }
      // 关键：先把我们自己的覆盖层藏起来再回传。截图在原生侧是"当下抓屏"，
      // 面板还在屏幕上的话，拍到的就是"圈选结果"面板本身，而不是那块页面内容。
      if (overlay) overlay.style.display = 'none'
      hideList()
      isDown = false
      requestAnimationFrame(function () {
        setTimeout(function () {
          send(payload)
          disarm()
        }, 150)   // 留一帧合成时间，确保面板已经真的从画面上消失
      })
    })
    $('__vciRegionCancel').addEventListener('click', function () { hideList() })
  }

  /* ---------- arm / disarm ---------- */
  function arm() {
    active = true
    build()
    overlay.style.display = 'block'
    showTip('按住拖拽圈选区域 · 松开后选择操作')
  }
  function disarm() {
    active = false; isDown = false
    if (overlay) overlay.style.display = 'none'
    hideList()
    send({ kind: 'disarmed' })
  }

  window.__vciRegion = { arm: arm, disarm: disarm }

  window.addEventListener('message', function (e) {
    if (e.data === '__vciRegionArm') arm()
    if (e.data === '__vciRegionDisarm') disarm()
  })

  arm()   /* 首次注入即激活（重复注入走开头 arm() 分支） */
})()
