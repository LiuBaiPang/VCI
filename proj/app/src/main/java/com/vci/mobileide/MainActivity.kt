package com.vci.mobileide

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.MediaStore
import android.provider.Settings
import android.view.View
import android.view.inputmethod.InputMethodManager
import android.webkit.GeolocationPermissions
import android.webkit.PermissionRequest
import android.webkit.WebChromeClient
import android.webkit.WebView
import android.webkit.WebViewClient
import android.text.TextUtils
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.HorizontalScrollView
import android.widget.ImageButton
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.core.content.FileProvider
import java.io.File

class MainActivity : Activity() {

    private lateinit var webView: WebView          // 主 IDE 界面

    // ---------- 浏览器面板：多标签（0.15.a2） ----------
    // 每个标签一个独立 WebView 实例，激活标签的 WebView 挂在 webContainer 下；
    // 控制条按钮/地址栏/指点注入全部按「当前激活标签」路由。
    private data class BrowserTab(val id: Int, val view: WebView, var title: String = "新标签页")
    private val browserTabs = mutableListOf<BrowserTab>()
    private var activeTabIdx = 0
    private var nextTabId = 1
    private val maxTabs = 8                        // 多 WebView 内存开销大，封顶防失控
    private lateinit var browserPanel: LinearLayout
    private lateinit var tabStripRow: LinearLayout
    private lateinit var webContainer: FrameLayout
    private lateinit var urlInput: EditText
    private lateinit var bridge: JsBridge
    private var browserOpen = false
    private var pickArmed = false                 // 点选修改模式：开启后页面每次加载完成重注 picker
    private var regionArmed = false               // 圈选修改模式：开启后页面每次加载完成重注 region-picker

    private fun activeBrowserView(): WebView? = browserTabs.getOrNull(activeTabIdx)?.view

    @SuppressLint("SetJavaScriptEnabled", "JavascriptInterface")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        // 首次启动：引导授权（全量文件访问）
        if (Build.VERSION.SDK_INT >= 30 && !Environment.isExternalStorageManager()) {
            requestAllFilesAccess()
        }

        // 安卓 13+：申请通知运行时权限（超级岛/进度通知需要；系统弹窗只出一次）
        if (Build.VERSION.SDK_INT >= 33) {
            if (checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) !=
                android.content.pm.PackageManager.PERMISSION_GRANTED) {
                requestPermissions(arrayOf(android.Manifest.permission.POST_NOTIFICATIONS), REQ_NOTIF)
            }
        }

        // 主 WebView（IDE 前端）
        webView = WebView(this)
        // debug 包开放 WebView 远程调试（chrome://inspect / adb forward webview_devtools_remote_<pid>）；
        // release 包不开，避免成品被挂调试器（用 FLAG_DEBUGGABLE 判定，不依赖 BuildConfig 生成）
        if (applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE != 0) {
            WebView.setWebContentsDebuggingEnabled(true)
        }
        bridge = JsBridge(this, webView)
        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = true
            allowContentAccess = true
            // 动态模块 iframe（file:// 域）加载与互操作所需
            allowFileAccessFromFileURLs = true
            allowUniversalAccessFromFileURLs = true
            mediaPlaybackRequiresUserGesture = false
            mixedContentMode = android.webkit.WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
        }
        webView.webViewClient = WebViewClient()
        webView.webChromeClient = buildChrome()   // 放行网页硬件权限（摄像头/麦克风/定位）
        webView.addJavascriptInterface(bridge, "AndroidBridge")

        // 右侧原生浏览器面板（控制条 + WebView），初始隐藏
        browserPanel = buildBrowserPanel()
        browserPanel.visibility = View.GONE

        // 根布局：FrameLayout —— 主 WebView 全屏，浏览器面板按 JS 上报的滑轨槽位悬浮停靠
        val root = FrameLayout(this)
        root.addView(webView, FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
        root.addView(browserPanel, FrameLayout.LayoutParams(1, 1))
        setContentView(root)

        // 确保工作区存在
        bridge.ensureWorkspace()

        webView.loadUrl("file:///android_asset/www/index.html")

        // 冷启动：由「插入 ST-Link」系统弹窗拉起时，intent 里带着设备
        handleUsbAttach(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        // 热启动：App 已在后台，插入 ST-Link 选「打开 VCI 工作台」走这里
        handleUsbAttach(intent)
    }

    private fun handleUsbAttach(intent: Intent?) {
        if (intent?.action != android.hardware.usb.UsbManager.ACTION_USB_DEVICE_ATTACHED) return
        val dev: android.hardware.usb.UsbDevice? = if (Build.VERSION.SDK_INT >= 33)
            intent.getParcelableExtra(android.hardware.usb.UsbManager.EXTRA_DEVICE, android.hardware.usb.UsbDevice::class.java)
        else @Suppress("DEPRECATION") intent.getParcelableExtra(android.hardware.usb.UsbManager.EXTRA_DEVICE)
        dev?.let { bridge.onUsbAttached(it) }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun buildBrowserPanel(): LinearLayout {
        val dm = resources.displayMetrics
        val pad = (6 * dm.density).toInt()

        fun roundedBackground(color: Int, radiusDp: Float) = GradientDrawable().apply {
            shape = GradientDrawable.RECTANGLE
            setColor(color)
            cornerRadius = radiusDp * dm.density
        }

        urlInput = EditText(this).apply {
            setSingleLine(true)
            setTextColor(0xFFE3E7F5.toInt())
            background = roundedBackground(0xFF2A3042.toInt(), 22f)
            setPadding((16 * dm.density).toInt(), 0, (16 * dm.density).toInt(), 0)
            textSize = 12f
            layoutParams = LinearLayout.LayoutParams(
                0, (38 * dm.density).toInt(), 1f
            ).apply {
                marginStart = (6 * dm.density).toInt()
                marginEnd = (6 * dm.density).toInt()
            }
            hint = "输入网址或 /本地文件路径"
            setHintTextColor(0xFF7F849C.toInt())
            setOnEditorActionListener { _, _, _ ->
                val u = normalizeUrl(text.toString())
                setText(u)
                activeBrowserView()?.loadUrl(u)
                hideKeyboard()
                true
            }
        }

        fun barBtn(label: String, desc: String, onClick: () -> Unit) = Button(this).apply {
            text = label
            contentDescription = desc
            textSize = 15f
            setTextColor(0xFFE1E6F5.toInt())
            background = roundedBackground(0xFF2A3042.toInt(), 20f)
            minWidth = 0
            minimumWidth = 0
            minHeight = 0
            minimumHeight = 0
            setPadding((12 * dm.density).toInt(), 0, (12 * dm.density).toInt(), 0)
            stateListAnimator = null
            setOnClickListener { onClick() }
        }

        // 图标按钮使用资源或简短符号，保持工具栏紧凑且避免大色块。
        fun barIcon(resId: Int, desc: String, onClick: () -> Unit) = ImageButton(this).apply {
            setImageResource(resId)
            contentDescription = desc
            background = roundedBackground(0xFF2A3042.toInt(), 20f)
            scaleType = ImageView.ScaleType.CENTER_INSIDE
            setPadding((10 * dm.density).toInt(), (8 * dm.density).toInt(), (10 * dm.density).toInt(), (8 * dm.density).toInt())
            stateListAnimator = null
            setOnClickListener { onClick() }
        }

        // 标签条（横向滚动）：标签块(标题+×) + 末尾「＋」新标签
        tabStripRow = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        val tabScroll = HorizontalScrollView(this).apply {
            isHorizontalScrollBarEnabled = false
            setBackgroundColor(0xFF171A26.toInt())
            setPadding((6 * dm.density).toInt(), (3 * dm.density).toInt(), (6 * dm.density).toInt(), 0)
            addView(tabStripRow)
        }

        val bar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            setBackgroundColor(0xFF171A26.toInt())
            setPadding((8 * dm.density).toInt(), (5 * dm.density).toInt(), (8 * dm.density).toInt(), (5 * dm.density).toInt())
            addView(barBtn("‹", "后退") { activeBrowserView()?.let { if (it.canGoBack()) it.goBack() } })
            addView(barBtn("›", "前进") { activeBrowserView()?.let { if (it.canGoForward()) it.goForward() } })
            addView(barIcon(R.drawable.ic_refresh, "刷新") { activeBrowserView()?.reload() })
            addView(urlInput)
            addView(barIcon(R.drawable.ic_open_in_new, "用系统浏览器打开") {
                val u = activeBrowserView()?.url ?: urlInput.text.toString()
                if (u.isNotEmpty() && u != "about:blank") {
                    try {
                        startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(u)))
                    } catch (e: Exception) {}
                }
            })
            addView(barBtn("×", "关闭浏览器") { closeBrowser() })
        }

        webContainer = FrameLayout(this)

        return LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            addView(tabScroll, LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, (34 * dm.density).toInt()))
            addView(bar)
            addView(webContainer, LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f))
        }
    }

    /** 新建一个浏览器标签页用的 WebView：统一设置/客户端/指点桥 */
    @SuppressLint("SetJavaScriptEnabled")
    private fun makeBrowserView(): WebView {
        val v = WebView(this)
        v.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            builtInZoomControls = true
            displayZoomControls = false
            mediaPlaybackRequiresUserGesture = false
            mixedContentMode = android.webkit.WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
            // 本地预览必需：允许 file:// 页面加载同目录/子目录下的 css、js、图片等相对资源。
            // 不开这三项时，用工作区里的 html 预览会出现"页面能开但样式/脚本全没生效"，
            // 表现出来就像"右侧浏览器没显示这个 html"。
            allowFileAccess = true
            allowContentAccess = true
            @Suppress("DEPRECATION")
            allowFileAccessFromFileURLs = true
            @Suppress("DEPRECATION")
            allowUniversalAccessFromFileURLs = true
        }
        v.webViewClient = object : WebViewClient() {
            override fun onPageFinished(view: WebView?, url: String?) {
                val tab = browserTabs.find { it.view === view } ?: return
                tab.title = view?.title?.takeIf { it.isNotBlank() } ?: "新标签页"
                if (view === activeBrowserView()) url?.let { urlInput.setText(it) }
                renderTabStrip()
                if (pickArmed && view === activeBrowserView()) injectPicker(view)   // 点选模式：翻页/刷新后重注
                if (regionArmed && view === activeBrowserView()) injectRegionPicker(view)   // 圈选模式：翻页/刷新后重注
            }
        }
        v.webChromeClient = buildChrome()   // 浏览器面板同样放行硬件权限
        // 指点修改回传桥：页面内 picker 采集完成后 submit(json) → 转发主界面。
        // blank:true（空白添加）走 __blankDone，其余（元素修改）走 __pickDone。
        // 仅一个方法、只转发不执行，恶意页面最坏伪造一条 AI 消息，无文件风险。
        v.addJavascriptInterface(object {
            @android.webkit.JavascriptInterface
            fun submit(json: String) {
                webView.post {
                    val cb = try {
                        if (org.json.JSONObject(json).optBoolean("blank", false))
                            "window.__blankDone" else "window.__pickDone"
                    } catch (e: Exception) { "window.__pickDone" }
                    webView.evaluateJavascript(
                        "$cb && $cb(${org.json.JSONObject.quote(json)})", null)
                }
            }
        }, "VCIPicker")
        // 圈选修改回传桥：region-picker 采集完成后 submit(json) → 转发主界面 __regionDone。
        // 圈选时额外抓一张「该区域」的截图（data URL）一起回传：AI 既得到周围一片 CSS，
        // 也能"看见"那一块实际长什么样（纯文字描述无法替代视觉）。
        v.addJavascriptInterface(object {
            @android.webkit.JavascriptInterface
            fun submit(json: String) {
                val payload = try { org.json.JSONObject(json) } catch (e: Exception) { null }
                fun forward(js: String) {
                    webView.post {
                        webView.evaluateJavascript(
                            "window.__regionDone && window.__regionDone(${org.json.JSONObject.quote(js)})", null)
                    }
                }
                if (payload == null || payload.optString("kind") != "regionPick") { forward(json); return }
                // 采集要跨线程等待 PixelCopy：不能占着桥线程以外的 UI 线程做，另起线程
                Thread {
                    val shot = captureRegionDataUrl(
                        activeBrowserView() ?: v,
                        payload.optJSONObject("rect"),
                        payload.optJSONObject("view")
                    )
                    try { payload.put("shot", shot ?: "") } catch (e: Exception) {}
                    forward(payload.toString())
                }.start()
            }
        }, "VCIRegion")
        return v
    }

    /**
     * 抓取预览页指定区域的截图（圈选用），返回 JPEG data URL；失败返回 null。
     *
     * 用 PixelCopy 从窗口 surface 取像素：硬件加速的 WebView 上 View.draw(Canvas)
     * 常常抓到空白，PixelCopy 拿到的是真实合成结果。
     * rect 是页面视口 CSS 像素，按 density 折算成设备像素后，再加上 WebView 在窗口中的位置。
     */
    private fun captureRegionDataUrl(view: WebView, rect: org.json.JSONObject?, viewInfo: org.json.JSONObject?): String? {
        if (rect == null) return null
        return try {
            val d = resources.displayMetrics.density
            // 预览页可能被双指/双击放大：rect 是布局视口 CSS 像素，
            // 屏幕上要按 (rect - 视口偏移) * density * 缩放 折算，否则放大后截图必然错位。
            val zoom = (viewInfo?.optDouble("scale", 1.0) ?: 1.0).let { if (it > 0.05) it else 1.0 }
            val offX = viewInfo?.optDouble("offX", 0.0) ?: 0.0
            val offY = viewInfo?.optDouble("offY", 0.0) ?: 0.0
            val loc = IntArray(2)
            view.getLocationInWindow(loc)
            val k = d * zoom
            var left = loc[0] + ((rect.optDouble("left", 0.0) - offX) * k).toInt()
            var top = loc[1] + ((rect.optDouble("top", 0.0) - offY) * k).toInt()
            var w = (rect.optDouble("width", 0.0) * k).toInt()
            var h = (rect.optDouble("height", 0.0) * k).toInt()
            if (w < 8 || h < 8) return null
            // 裁进 WebView 可见区域：PixelCopy 越界会直接失败
            val availW = view.width - (left - loc[0])
            val availH = view.height - (top - loc[1])
            if (availW < 8 || availH < 8) return null
            w = Math.min(w, availW)
            h = Math.min(h, availH)
            val bmp = android.graphics.Bitmap.createBitmap(w, h, android.graphics.Bitmap.Config.ARGB_8888)
            val latch = java.util.concurrent.CountDownLatch(1)
            var ok = false
            android.view.PixelCopy.request(
                window,
                android.graphics.Rect(left, top, left + w, top + h),
                bmp,
                { r -> ok = (r == android.view.PixelCopy.SUCCESS); latch.countDown() },
                android.os.Handler(android.os.Looper.getMainLooper())
            )
            latch.await(2500, java.util.concurrent.TimeUnit.MILLISECONDS)
            if (!ok) { bmp.recycle(); return null }
            val out = java.io.ByteArrayOutputStream()
            bmp.compress(android.graphics.Bitmap.CompressFormat.JPEG, 82, out)
            bmp.recycle()
            "data:image/jpeg;base64," + android.util.Base64.encodeToString(out.toByteArray(), android.util.Base64.NO_WRAP)
        } catch (e: Exception) { null }
    }

    /** 新建标签并切换过去；focusInput=true 时地址栏聚焦弹键盘（新标签页体验） */
    private fun newTab(url: String = "about:blank", focusInput: Boolean = false) {
        if (browserTabs.size >= maxTabs) {
            Toast.makeText(this, "标签已达上限 $maxTabs 个", Toast.LENGTH_SHORT).show()
            return
        }
        val tab = BrowserTab(nextTabId++, makeBrowserView())
        browserTabs.add(tab)
        switchTab(browserTabs.size - 1)
        if (url != "about:blank") tab.view.loadUrl(url)
        if (focusInput) {
            urlInput.requestFocus()
            showKeyboard()
        }
    }

    /** 切换激活标签：挂载对应 WebView、同步地址栏、刷新标签条高亮 */
    private fun switchTab(i: Int) {
        val tab = browserTabs.getOrNull(i) ?: return
        activeTabIdx = i
        webContainer.removeAllViews()
        (tab.view.parent as? android.view.ViewGroup)?.removeView(tab.view)
        webContainer.addView(tab.view, FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
        urlInput.setText(tab.view.url ?: "")
        if (pickArmed) injectPicker(tab.view)   // 点选模式：切到的标签立即补注（脚本幂等）
        if (regionArmed) injectRegionPicker(tab.view)   // 圈选模式：切到的标签立即补注
        renderTabStrip()
    }

    /** 关闭标签：销毁 WebView 释放内存；关到最后一个则重置为空白标签 */
    private fun closeTab(i: Int) {
        val tab = browserTabs.getOrNull(i) ?: return
        (tab.view.parent as? android.view.ViewGroup)?.removeView(tab.view)
        tab.view.destroy()
        browserTabs.removeAt(i)
        if (browserTabs.isEmpty()) { activeTabIdx = 0; newTab(); return }
        when {
            i < activeTabIdx -> { activeTabIdx--; renderTabStrip() }
            i == activeTabIdx -> switchTab(activeTabIdx.coerceAtMost(browserTabs.size - 1))
            else -> renderTabStrip()
        }
    }

    /** 重绘标签条：激活高亮 #313244，非激活 #181825；末尾固定「＋」 */
    private fun renderTabStrip() {
        if (!::tabStripRow.isInitialized) return
        val dm = resources.displayMetrics
        val padH = (10 * dm.density).toInt()
        tabStripRow.removeAllViews()
        browserTabs.forEachIndexed { i, tab ->
            val active = i == activeTabIdx
            val item = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                background = GradientDrawable().apply {
                    shape = GradientDrawable.RECTANGLE
                    setColor((if (active) 0xFF30384F else 0xFF202432).toInt())
                    cornerRadius = 12f * dm.density
                }
                setPadding(padH, 0, padH / 2, 0)
                setOnClickListener { switchTab(i) }
            }
            item.addView(TextView(this).apply {
                text = tab.title
                textSize = 12f
                setTextColor(if (active) 0xFFE7EAF5.toInt() else 0xFF9AA3BD.toInt())
                setSingleLine(true)
                ellipsize = TextUtils.TruncateAt.END
                maxWidth = (110 * dm.density).toInt()
                val lp = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.MATCH_PARENT, 1f)
                layoutParams = lp
            })
            item.addView(TextView(this).apply {
                text = "×"
                textSize = 13f
                setTextColor(0xFF7F849C.toInt())
                setPadding(padH / 2, 0, padH / 2, 0)
                setOnClickListener { closeTab(i) }
            })
            val lp = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.MATCH_PARENT)
            lp.marginEnd = (2 * dm.density).toInt()
            tabStripRow.addView(item, lp)
        }
        // 「＋」新标签按钮
        tabStripRow.addView(TextView(this).apply {
            text = "+"
            textSize = 18f
            setTextColor(0xFFD7DCEF.toInt())
            background = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                setColor(0xFF202432.toInt())
                cornerRadius = 12f * dm.density
            }
            gravity = android.view.Gravity.CENTER
            setPadding(padH, 0, padH, 0)
            setOnClickListener { newTab(focusInput = true) }
        }, LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.MATCH_PARENT))
    }

    // ---------- 供 JsBridge 调用的浏览器控制（全部切 UI 线程） ----------

    fun webOpen(url: String) {
        runOnUiThread {
            browserOpen = true
            browserPanel.visibility = View.VISIBLE
            urlInput.setText(url)
            if (browserTabs.isEmpty()) newTab(url)
            else activeBrowserView()?.loadUrl(url)
        }
    }

    fun webClose() = runOnUiThread { closeBrowser() }

    private fun closeBrowser() {
        browserOpen = false
        pickArmed = false
        regionArmed = false   // 浏览器关闭时一并解除两种 pick 模式
        browserPanel.visibility = View.GONE
        if (::webView.isInitialized) {
            webView.evaluateJavascript("window.__webClosed && window.__webClosed()", null)
        }
    }

    /**
     * 滑轨停靠：JS 把浏览器槽位的屏幕坐标（CSS px）报上来，
     * 原生面板精确悬浮对齐；槽位滚出屏幕时 visible=false 暂时隐藏。
     */
    fun webDock(x: Int, y: Int, w: Int, h: Int, visible: Boolean) {
        runOnUiThread {
            if (!browserOpen) return@runOnUiThread
            val dm = resources.displayMetrics
            val lp = browserPanel.layoutParams as FrameLayout.LayoutParams
            lp.leftMargin = (x * dm.density).toInt()
            lp.topMargin = (y * dm.density).toInt()
            lp.width = (w * dm.density).toInt().coerceAtLeast(1)
            lp.height = (h * dm.density).toInt().coerceAtLeast(1)
            browserPanel.layoutParams = lp
            browserPanel.visibility = if (visible) View.VISIBLE else View.GONE
        }
    }

    fun webReload() {
        runOnUiThread { if (browserOpen) activeBrowserView()?.reload() }
    }

    // ---------- 指点修改（0.15.a1）：武装/解除 + picker 注入 ----------

    /** 前端 🎯 开关调用：开启后立即向当前标签页注入 picker；关闭则移除覆盖层 */
    fun webPickArm(enabled: Boolean) {
        pickArmed = enabled
        if (enabled) regionArmed = false   // 互斥：开点选先关圈选
        runOnUiThread {
            val v = activeBrowserView() ?: return@runOnUiThread
            if (!browserOpen) return@runOnUiThread
            if (enabled) injectPicker(v)
            else v.evaluateJavascript(
                "window.__vciPickCleanup && window.__vciPickCleanup()", null)
        }
    }

    /** 前端 ⬜ 圈选开关调用：开启后立即向当前标签页注入 region-picker；关闭则移除 */
    fun webRegionArm(enabled: Boolean) {
        regionArmed = enabled
        if (enabled) pickArmed = false     // 互斥：开圈选先关点选
        runOnUiThread {
            val v = activeBrowserView() ?: return@runOnUiThread
            if (!browserOpen) return@runOnUiThread
            if (enabled) injectRegionPicker(v)
            else v.evaluateJavascript(
                "window.__vciRegion && window.__vciRegion.disarm()", null)
        }
    }

    /** 从 assets 读 picker 脚本注入指定标签页（脚本自身幂等：重复注入先清理旧实例） */
    private fun injectPicker(target: WebView?) {
        target ?: return
        try {
            val js = assets.open("www/pick-overlay.js").bufferedReader().use { it.readText() }
            target.evaluateJavascript(js, null)
        } catch (e: Exception) { /* 资产缺失等：静默，下次翻页再试 */ }
    }

    /** 从 assets 读 region-picker 脚本注入指定标签页 */
    private fun injectRegionPicker(target: WebView?) {
        target ?: return
        try {
            val js = assets.open("www/region-overlay.js").bufferedReader().use { it.readText() }
            target.evaluateJavascript(js, null)
        } catch (e: Exception) { /* 资产缺失等：静默 */ }
    }

    private fun normalizeUrl(u0: String): String {
        var u = u0.trim()
        if (u.isEmpty()) return "about:blank"
        if (u.startsWith("/")) return "file://$u"
        if (!Regex("^[a-zA-Z][a-zA-Z0-9+.-]*:").containsMatchIn(u)) u = "http://$u"
        return u
    }

    private fun hideKeyboard() {
        val imm = getSystemService(INPUT_METHOD_SERVICE) as InputMethodManager
        imm.hideSoftInputFromWindow(urlInput.windowToken, 0)
    }

    private fun showKeyboard() {
        val imm = getSystemService(INPUT_METHOD_SERVICE) as InputMethodManager
        imm.showSoftInput(urlInput, InputMethodManager.SHOW_IMPLICIT)
    }

    override fun onResume() {
        super.onResume()
        if (::webView.isInitialized) {
            webView.evaluateJavascript("window.__onResume && window.__onResume()", null)
        }
    }

    // ---------- 小窗/自由窗口适配（小米无极窗口 2.0） ----------

    /** 进入/退出小窗（freeform）时回调：通知前端刷新布局 */
    override fun onMultiWindowModeChanged(isInMultiWindowMode: Boolean, newConfig: Configuration) {
        super.onMultiWindowModeChanged(isInMultiWindowMode, newConfig)
        notifyWebWindowChanged(isInMultiWindowMode)
    }

    /** 窗口尺寸变化（拖角拉伸、旋转、分屏比例调整）时回调：configChanges 已声明，Activity 不重启 */
    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        notifyWebWindowChanged(null)
    }

    private fun notifyWebWindowChanged(multiWindow: Boolean?) {
        if (::webView.isInitialized) {
            val arg = multiWindow?.let { if (it) "1" else "0" } ?: "-1"
            webView.evaluateJavascript("window.__onWindowResize && window.__onWindowResize($arg)", null)
        }
    }

    override fun onBackPressed() {
        val bv = activeBrowserView()
        when {
            browserOpen && bv != null && bv.canGoBack() -> bv.goBack()
            ::webView.isInitialized && webView.canGoBack() -> webView.goBack()
            else -> super.onBackPressed()
        }
    }

    // ---------- 网页硬件权限放行（摄像头/麦克风/定位） ----------
    // 网页（含插件 iframe）调 getUserMedia/geolocation 时走到这里：
    // App 已有权限 → 直接放行；没有 → 挂起网页请求，弹系统授权框，用户操作后继续网页请求。

    private var pendingWebPerm: PermissionRequest? = null
    private var pendingGeo: Pair<String, GeolocationPermissions.Callback>? = null

    private fun buildChrome() = object : WebChromeClient() {
        override fun onPermissionRequest(request: PermissionRequest) {
            val perms = mutableListOf<String>()
            if (request.resources.contains(PermissionRequest.RESOURCE_VIDEO_CAPTURE))
                perms.add(android.Manifest.permission.CAMERA)
            if (request.resources.contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE))
                perms.add(android.Manifest.permission.RECORD_AUDIO)
            val missing = perms.filter { checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }
            if (missing.isEmpty()) { request.grant(request.resources); return }
            pendingWebPerm = request
            requestPermissions(missing.toTypedArray(), REQ_WEB_PERM)
        }

        override fun onGeolocationPermissionsShowPrompt(origin: String, callback: GeolocationPermissions.Callback) {
            val granted = checkSelfPermission(android.Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED ||
                          checkSelfPermission(android.Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED
            if (granted) { callback.invoke(origin, true, false); return }
            pendingGeo = origin to callback
            requestPermissions(
                arrayOf(android.Manifest.permission.ACCESS_FINE_LOCATION, android.Manifest.permission.ACCESS_COARSE_LOCATION),
                REQ_GEO_PERM)
        }
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        when (requestCode) {
            REQ_WEB_PERM -> pendingWebPerm?.let { req ->
                if (grantResults.isNotEmpty() && grantResults.all { it == PackageManager.PERMISSION_GRANTED })
                    req.grant(req.resources) else req.deny()
                pendingWebPerm = null
            }
            REQ_GEO_PERM -> pendingGeo?.let { (origin, cb) ->
                cb.invoke(origin, grantResults.any { it == PackageManager.PERMISSION_GRANTED }, false)
                pendingGeo = null
            }
            // 相机权限拿到 → 继续刚才那次拍照；被拒 → 回错误，不静默失败
            REQ_CAMERA_PHOTO_PERM -> {
                if (grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
                    launchCameraIntent()
                } else if (::bridge.isInitialized) {
                    bridge.onPhotoTaken(pendingPhotoReqId, null, "相机权限被拒绝")
                    pendingPhotoReqId = ""; pendingPhotoFile = ""
                }
            }
        }
    }

    /** 设置页/桥接按需申请硬件权限（状态由前端复检刷新） */
    fun requestPerms(perms: Array<String>) {
        if (perms.isNotEmpty()) requestPermissions(perms, REQ_HW_GENERIC)
    }

    /** 跳转到系统「所有文件访问」授权页（两级回退：应用专属页 → 总列表 → 应用详情） */
    fun requestAllFilesAccess() {
        if (Build.VERSION.SDK_INT < 30) return
        try {
            val intent = Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION)
            intent.data = Uri.parse("package:$packageName")
            startActivity(intent)
        } catch (e: Exception) {
            try {
                startActivity(Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION))
            } catch (e2: Exception) {
                try {
                    val intent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS)
                    intent.data = Uri.parse("package:$packageName")
                    startActivity(intent)
                } catch (e3: Exception) { /* 无路可退 */ }
            }
        }
    }

    /** 调起系统文件选择器（SAF）选择目录，结果在 onActivityResult 中回传 */
    fun pickDirectory() {
        startActivityForResult(Intent(Intent.ACTION_OPEN_DOCUMENT_TREE), REQ_PICK_DIR)
    }

    /** 调起系统选择器选插件包文件（.vcip/.zip） */
    fun pickPluginFile() {
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = "*/*"
        }
        startActivityForResult(intent, REQ_PICK_PLUGIN)
    }

    /** 调起系统选择器选聊天附件（kind=image 走相册 / kind=file 走文件管理器） */
    fun pickAttachment(kind: String) {
        val intent = Intent(Intent.ACTION_GET_CONTENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = if (kind == "image") "image/*" else "*/*"
        }
        startActivityForResult(intent, if (kind == "image") REQ_PICK_ATTACH_IMG else REQ_PICK_ATTACH_FILE)
    }

    // ---------- 系统相机拍照（v0.31，插件/聊天共用的原生相机入口） ----------
    // 为什么走 Intent 而不是 Camera2：手机自带相机 App 已经适配好自家相机 HAL（小米尤甚），
    // 我们只负责"存哪、怎么回传"，跨机型最稳、代码量最小。
    // 注意：Manifest 声明了 CAMERA 权限 → 按 Android 规则，ACTION_IMAGE_CAPTURE 之前必须已授权。

    private var pendingPhotoReqId: String = ""
    private var pendingPhotoFile: String = ""

    /** 调起系统相机拍一张照。destPath 为绝对路径（须在工作区内），结果经 window.__photoDone 回传 */
    fun takePhotoFromBridge(reqId: String, destPath: String) {
        pendingPhotoReqId = reqId
        pendingPhotoFile = destPath
        if (checkSelfPermission(android.Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(android.Manifest.permission.CAMERA), REQ_CAMERA_PHOTO_PERM)
            return
        }
        launchCameraIntent()
    }

    private fun launchCameraIntent() {
        val dest = pendingPhotoFile
        if (dest.isEmpty()) return
        try {
            val f = File(dest)
            f.parentFile?.mkdirs()
            val uri = FileProvider.getUriForFile(this, "$packageName.fileprovider", f)
            val intent = Intent(MediaStore.ACTION_IMAGE_CAPTURE).apply {
                putExtra(MediaStore.EXTRA_OUTPUT, uri)
                addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            // 有些 OEM 相机（含小米部分版本）不继承 intent 上的授权 flags → 显式再授一次目标包
            val res = intent.resolveActivity(packageManager)
            if (res == null) {
                bridge.onPhotoTaken(pendingPhotoReqId, null, "没有可用的相机应用")
                pendingPhotoReqId = ""; pendingPhotoFile = ""
                return
            }
            grantUriPermission(res.packageName, uri,
                Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION)
            startActivityForResult(intent, REQ_CAMERA_PHOTO)
        } catch (e: Exception) {
            bridge.onPhotoTaken(pendingPhotoReqId, null, e.message ?: "调起相机失败")
            pendingPhotoReqId = ""; pendingPhotoFile = ""
        }
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == REQ_PICK_DIR && ::bridge.isInitialized) {
            bridge.onDirPicked(resultCode, data)
        } else if (requestCode == REQ_PICK_PLUGIN && ::bridge.isInitialized) {
            bridge.onPluginFilePicked(resultCode, data)
        } else if ((requestCode == REQ_PICK_ATTACH_IMG || requestCode == REQ_PICK_ATTACH_FILE) && ::bridge.isInitialized) {
            bridge.onAttachmentPicked(resultCode, data)
        } else if (requestCode == REQ_CAMERA_PHOTO && ::bridge.isInitialized) {
            // 成功与否以"文件真的落盘"为准：部分 OEM 的 resultCode 不可靠（写成功却回 CANCELED）
            bridge.onPhotoTaken(pendingPhotoReqId, pendingPhotoFile,
                if (resultCode == Activity.RESULT_OK) null else "已取消")
            pendingPhotoReqId = ""; pendingPhotoFile = ""
        }
    }

    companion object {
        private const val REQ_PICK_DIR = 4101
        private const val REQ_PICK_PLUGIN = 4102
        private const val REQ_NOTIF = 4103
        private const val REQ_PICK_ATTACH_IMG = 4104
        private const val REQ_PICK_ATTACH_FILE = 4105
        private const val REQ_CAMERA_PHOTO = 4106
        private const val REQ_WEB_PERM = 4201
        private const val REQ_GEO_PERM = 4202
        private const val REQ_CAMERA_PHOTO_PERM = 4204
        private const val REQ_HW_GENERIC = 4203
    }

    override fun onDestroy() {
        if (::webView.isInitialized) webView.destroy()
        browserTabs.forEach { it.view.destroy() }
        browserTabs.clear()
        super.onDestroy()
    }
}
