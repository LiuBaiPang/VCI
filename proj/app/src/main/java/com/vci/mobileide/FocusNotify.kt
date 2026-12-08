package com.vci.mobileide

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.graphics.drawable.Icon
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import org.json.JSONObject

/**
 * 小米超级岛（焦点通知）接入 —— 客户端实现方式
 *
 * 原理：发普通原生通知，在 extras 里附加 miui.focus.param（JSON，描述大岛/小岛/通知内容）
 * 和 miui.focus.pics（小岛图标）。支持的设备上系统会自动把通知提升为岛通知。
 *
 * 两个状态：
 *  - notifyRunning() 运行中：进度型通知 + 岛参数，updatable=true，同 id 重复 notify 刷新
 *  - notifyDone()    运行结束：更新为完成态，几秒后自动下岛（cancel）
 *
 * 非小米设备 / 无焦点通知权限 / OS3 以下：自动降级为普通进度通知，功能不白做。
 */
object FocusNotify {

    // v2：通道重要性创建后不可改，旧 DEFAULT 通道作废换新 ID（Android 通知通道铁律）
    private const val CHANNEL_ID = "vci_focus_v2"
    private const val CHANNEL_NAME = "AI 任务状态"

    /** 公开给 VciKeepAliveService：前台通知必须用同一个 ID，才能和岛上这条无缝接替 */
    const val NOTIF_ID = 4201

    /**
     * 终态（完成 / 待回答）在大岛上的停留时长 —— 用户要求「停留 5 秒」。
     * 关键：这段时间必须保持 ongoing + requestPromotedOngoing，否则系统会立刻把通知
     * 从岛上降级（旧版 setOngoing(false) 就是"闪一下就消失"的根因）。
     */
    private const val HOLD_MS = 5000L

    /** 5 秒后收成小岛/状态栏仍保留的时长；到点彻底清掉，避免长期占位 */
    private const val LINGER_MS = 60_000L

    // ---------------- 环境与权限检测 ----------------

    /** 是否小米/红米设备（超级岛只存在于 HyperOS/MIUI） */
    fun isXiaomiDevice(): Boolean {
        val m = Build.MANUFACTURER.lowercase()
        return m.contains("xiaomi") || m.contains("redmi")
    }

    /** 焦点通知协议版本：0=不支持；1/2=OS2 焦点通知；>=3=OS3 超级岛 */
    fun focusProtocolVersion(context: Context): Int {
        return try {
            Settings.System.getInt(context.contentResolver, "notification_focus_protocol", 0)
        } catch (e: Exception) { 0 }
    }

    /** 系统属性 persist.sys.feature.island（OS3 岛硬件/版本开关，参考社区方案） */
    fun islandFeatureOn(): Boolean {
        return try {
            val sp = Class.forName("android.os.SystemProperties")
            val get = sp.getMethod("get", String::class.java, String::class.java)
            (get.invoke(null, "persist.sys.feature.island", "false") as String).equals("true", true)
        } catch (e: Exception) { false }
    }

    /** 当前应用是否被允许显示焦点通知（小米独立权限开关，耗时操作） */
    fun hasFocusPermission(context: Context): Boolean {
        return try {
            val uri = Uri.parse("content://miui.statusbar.notification.public")
            val extras = Bundle().apply { putString("package", context.packageName) }
            val bundle = context.contentResolver.call(uri, "canShowFocus", null, extras)
            bundle?.getBoolean("canShowFocus", false) ?: false
        } catch (e: Exception) { false }
    }

    /** 基础通知权限（Android 13+ 运行时权限；低版本恒 true） */
    fun hasNotifyPermission(context: Context): Boolean {
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        return nm.areNotificationsEnabled()
    }

    /** 岛通知可用的综合判定（不满足时降级普通通知） */
    fun islandReady(context: Context): Boolean {
        return isXiaomiDevice() && focusProtocolVersion(context) >= 3 && hasFocusPermission(context)
    }

    /** 诊断报告：设备/协议/权限逐项列出，供设置页「测试超级岛」展示 */
    fun diagnose(context: Context): JSONObject {
        val xiaomi = isXiaomiDevice()
        val proto = focusProtocolVersion(context)
        val islandProp = islandFeatureOn()
        val focusPerm = if (xiaomi) hasFocusPermission(context) else false
        val notifyPerm = hasNotifyPermission(context)
        return JSONObject().apply {
            put("manufacturer", Build.MANUFACTURER)
            put("model", Build.MODEL)
            put("isXiaomi", xiaomi)
            put("protocolVersion", proto)          // 0 不支持 / 1-2 OS2 / >=3 OS3 超级岛
            put("islandFeatureProp", islandProp)
            put("focusPermission", focusPerm)
            put("notifyPermission", notifyPerm)
            put("islandReady", islandReady(context))
            put("verdict", when {
                !notifyPerm -> "通知权限未开启：请先在系统设置里允许 VCI 工作台的通知"
                !xiaomi -> "非小米设备：将以普通进度通知运行（无岛）"
                proto <= 0 -> "当前系统不支持焦点通知（非 HyperOS 或版本过低）"
                proto < 3 -> "当前为 OS2 焦点通知协议（无超级岛），将以焦点通知/普通通知运行"
                !focusPerm -> "是 OS3 设备但未获焦点通知权限（小米白名单限制）。请到 设置→通知与状态栏→通知管理→VCI 工作台 开启「焦点通知/实时活动」；若系统级白名单拦截，则需走小米开放平台审核"
                else -> "一切就绪：OS3 超级岛可用，去发个任务试试！"
            })
        }
    }

    // ---------------- 通知构建与发送 ----------------

    private fun ensureChannel(context: Context) {
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (nm.getNotificationChannel(CHANNEL_ID) == null) {
            // IMPORTANCE_HIGH：小米官方示例与 Android 16 Live Updates 的硬性要求，
            // DEFAULT 通道的通知只会被当普通通知渲染（b1 版没上岛的主因之一）
            val ch = NotificationChannel(CHANNEL_ID, CHANNEL_NAME, NotificationManager.IMPORTANCE_HIGH)
            ch.description = "AI 任务与插件后台任务的运行状态"
            ch.lockscreenVisibility = Notification.VISIBILITY_PUBLIC
            ch.setSound(null, null)       // 状态更新类通知：不发声不震动，避免打扰
            ch.enableVibration(false)
            nm.createNotificationChannel(ch)
        }
    }

    /**
     * Android 16 Live Update 三件套（HyperOS 3 基于 Android 16，系统依此自动把通知提升上岛，
     * 这是绕开小米白名单的正路；旧系统忽略这些 extras/调用，无副作用）：
     *  1) extras android.requestPromotedOngoing=true  —— 请求提升为实时更新
     *  2) setShortCriticalText(...)                    —— 状态栏芯片短文本（API36 方法，反射调用）
     *  3) setOngoing(true) + 进度条                     —— Live Update 的准入形态
     */
    private fun applyLiveUpdateExtras(builder: Notification.Builder, chipText: String) {
        builder.extras.putBoolean("android.requestPromotedOngoing", true)
        try {
            val m = Notification.Builder::class.java.getMethod("setShortCriticalText", CharSequence::class.java)
            m.invoke(builder, chipText)
        } catch (e: Exception) { /* API < 36：无此方法，忽略 */ }
    }

    /**
     * 岛参数 JSON（对齐官方模板库：文本组件2 + 识别图形组件1，OS3 用了自动兼容 OS2）：
     *  - ticker/tickerPic：状态栏摘要（OS2 必须，OS3 小岛回落也用它）
     *  - aodTitle/aodPic：息屏显示
     *  - param_island.bigIslandArea：展开大岛（左图文 + 右识别图，识别图缺省取桌面图标）
     *  - param_island.smallIslandArea：摘要小岛（图标）
     *  - baseInfo type=1：通知栏文本组件（title 主要文本 + content 次要文本）
     */
    private fun islandParams(title: String, content: String, running: Boolean): String {
        val textInfo = JSONObject().apply {
            put("frontTitle", "VCI 工作台")
            put("title", title)
            put("content", content)
            put("useHighLight", running) // 运行中标题高亮
        }
        val bigIsland = JSONObject().apply {
            put("imageTextInfoLeft", JSONObject().apply {
                put("type", 1)
                put("textInfo", textInfo)
            })
            // 右侧识别图形组件1：缺省系统自动取桌面图标，无需传 pic
        }
        val smallIsland = JSONObject().apply {
            put("picInfo", JSONObject().apply {
                put("type", 1)
                put("pic", "miui.focus.pic_island_icon")
            })
        }
        return JSONObject().apply {
            put("param_v2", JSONObject().apply {
                put("protocol", 1)
                put("business", "vci_task")
                put("enableFloat", true)
                put("updatable", true)
                put("ticker", "$title：$content")
                put("tickerPic", "miui.focus.pic_ticker")
                put("aodTitle", title)
                put("aodPic", "miui.focus.pic_aod")
                put("param_island", JSONObject().apply {
                    put("islandProperty", 1)
                    put("bigIslandArea", bigIsland)
                    put("smallIslandArea", smallIsland)
                })
                put("baseInfo", JSONObject().apply {
                    put("type", 1)
                    put("title", title)
                    put("content", content)
                })
            })
        }.toString()
    }

    /** 三张图：状态栏 ticker / 息屏 aod / 小岛图标（统一用 App 图标资源） */
    @Suppress("DEPRECATION")
    private fun islandPics(context: Context): Bundle {
        val icon = Icon.createWithResource(context, android.R.drawable.ic_menu_edit)
        return Bundle().apply {
            putParcelable("miui.focus.pic_ticker", icon)
            putParcelable("miui.focus.pic_aod", icon)
            putParcelable("miui.focus.pic_island_icon", icon)
        }
    }

    private fun launchIntent(context: Context): PendingIntent {
        val i = context.packageManager.getLaunchIntentForPackage(context.packageName)
            ?: Intent()
        return PendingIntent.getActivity(
            context, 0, i,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
    }

    /** 状态 1：运行中 —— 高重要性进度通知 + Live Update 提升 + 岛参数（同 id 重复调用即刷新岛内容） */
    /**
     * 「运行中」通知的构造（v0.33 抽出来复用）：
     * 既给 VciKeepAliveService.startForeground 用，也给启动服务失败时的普通通知兜底用。
     * 两条路径必须是同一份构造，否则前台通知和普通通知长不一样、岛上会跳一下。
     */
    fun runningNotification(context: Context, title: String, content: String): Notification {
        ensureChannel(context)
        val builder = Notification.Builder(context, CHANNEL_ID)
            .setContentTitle(title)
            .setContentText(content)
            .setSmallIcon(android.R.drawable.ic_menu_edit)
            .setOngoing(true)                     // 运行中不可滑掉（Live Update 准入形态）
            .setOnlyAlertOnce(true)
            .setProgress(0, 0, true)              // 不确定进度条（普通设备上的降级展示）
            .setCategory(Notification.CATEGORY_PROGRESS)
            .setContentIntent(launchIntent(context))

        // Android 16 Live Update：HyperOS 3 依此自动上岛（绕开白名单的正路）
        applyLiveUpdateExtras(builder, chipText = "执行中")

        // 小米岛参数（在非小米设备上只是无害的多余 extras）
        builder.extras.putString("miui.focus.param", islandParams(title, content, running = true))
        builder.extras.putBundle("miui.focus.pics", islandPics(context))
        return builder.build()
    }

    /**
     * 任务开始（v0.33）：优先走前台服务保活 —— 进程有了前台身份，退后台就不会被系统回收，
     * 任务不会「莫名其妙被打断」。服务启动失败（极端情况下的后台启动限制）时退回普通通知，
     * 保证岛上始终有东西，只是失去保活。
     */
    fun notifyRunning(context: Context, title: String, content: String) {
        try {
            ensureChannel(context)
            val started = VciKeepAliveService.start(context, title, content)
            android.util.Log.i("VCIFocus", "notifyRunning keepAliveStarted=$started")
            if (started) return
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            nm.notify(NOTIF_ID, runningNotification(context, title, content))
            android.util.Log.i("VCIFocus", "notifyRunning fallback nm.notify done")
        } catch (e: Exception) {
            android.util.Log.e("VCIFocus", "notifyRunning failed", e) // 通知失败不影响主流程，但要留痕
        }
    }

    /**
     * 状态 2/3 的公共实现：终态（完成 / 待回答）。
     *
     * 分两段呈现，解决"闪一下就消失"：
     *  - 第一段（HOLD_MS=5s）：保持 ongoing + Live Update 提升 → 稳稳停在大岛上；
     *  - 第二段（之后）：摘掉提升与 ongoing，退化为普通可划掉的通知，
     *    仍在状态栏顶部有显示（"缩回头顶后也有相应显示"），LINGER_MS 后自动清理。
     */
    private fun notifyTerminal(context: Context, title: String, content: String, chip: String) {
        try {
            ensureChannel(context)
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

            // 任务已到终态 → 退出前台保活（服务的 onDestroy 用 stopForeground(false)，
            // 不会把下面刚贴的终态通知一起抹掉）
            VciKeepAliveService.stop(context)

            // --- 第一段：大岛停留 ---
            val hold = Notification.Builder(context, CHANNEL_ID)
                .setContentTitle(title)
                .setContentText(content)
                .setSmallIcon(android.R.drawable.ic_menu_edit)
                .setOngoing(true)                 // 必须保持 ongoing，否则会被系统从岛上降级
                .setOnlyAlertOnce(true)
                .setProgress(0, 0, false)
                .setCategory(Notification.CATEGORY_STATUS)
                .setContentIntent(launchIntent(context))
            applyLiveUpdateExtras(hold, chipText = chip)   // 保持提升：这是停在岛上的前提
            hold.extras.putString("miui.focus.param", islandParams(title, content, running = false))
            hold.extras.putBundle("miui.focus.pics", islandPics(context))
            nm.notify(NOTIF_ID, hold.build())

            val main = Handler(Looper.getMainLooper())

            // --- 第二段：收回后仍保留（普通通知，可划掉） ---
            main.postDelayed({
                try {
                    val linger = Notification.Builder(context, CHANNEL_ID)
                        .setContentTitle(title)
                        .setContentText(content)
                        .setSmallIcon(android.R.drawable.ic_menu_edit)
                        .setOngoing(false)
                        .setAutoCancel(true)
                        .setOnlyAlertOnce(true)
                        .setProgress(0, 0, false)
                        .setCategory(Notification.CATEGORY_STATUS)
                        .setContentIntent(launchIntent(context))
                    linger.extras.putString("miui.focus.param", islandParams(title, content, running = false))
                    linger.extras.putBundle("miui.focus.pics", islandPics(context))
                    nm.notify(NOTIF_ID, linger.build())
                } catch (e: Exception) { /* 忽略 */ }

                // --- 清理：避免长期占位 ---
                main.postDelayed({
                    try { nm.cancel(NOTIF_ID) } catch (e: Exception) {}
                }, LINGER_MS)
            }, HOLD_MS)
        } catch (e: Exception) { /* 通知失败不影响主流程 */ }
    }

    /** 状态 2：任务结束 —— 大岛停留 5 秒，再收回仍保留 */
    fun notifyDone(context: Context, title: String, content: String) {
        notifyTerminal(context, title, content, chip = "已完成")
    }

    /**
     * 状态 3：AI 在等你回答 —— 同样大岛停留 5 秒 + 收回保留。
     * 用户要求：提问时岛上要明确提示"去软件里回答"，而不是继续显示执行中的进度条。
     */
    fun notifyAsk(context: Context, title: String, content: String) {
        notifyTerminal(context, title, content, chip = "待回答")
    }

    /** 立即下岛（用户手动停止等场景） */
    fun cancel(context: Context) {
        try {
            VciKeepAliveService.stop(context) // 手动停止 = 任务结束，同样要退出前台保活
            (context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager)
                .cancel(NOTIF_ID)
        } catch (e: Exception) {}
    }
}
