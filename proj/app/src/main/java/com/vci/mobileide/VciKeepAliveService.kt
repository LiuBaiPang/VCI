package com.vci.mobileide

import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.IBinder

/**
 * 任务保活前台服务（v0.33）
 *
 * 背景：AI 任务跑在 WebView 里，退后台后进程没有前台身份，会被系统回收
 * （澎湃OS4 一类激进后台管控尤其明显）——表现就是「莫名其妙被打断」，
 * 而旧版 saveChat() 又只在任务收尾调一次，被杀时本轮输出全部丢失。
 *
 * 做法：任务开始（FocusNotify.notifyRunning）时把进程提为前台，任务结束/停止时退出前台。
 * 通知**复用 FocusNotify 的通道与 NOTIF_ID**，用户看到的仍是原来那条「AI 任务状态」，
 * 只是从普通通知升级成前台通知，不会多出一条。
 *
 * targetSdk 28：startForeground(id, notification) 无需 foregroundServiceType，
 * 也不需要 FOREGROUND_SERVICE_* 权限（那是 targetSdk 34+ 的要求）。
 */
class VciKeepAliveService : Service() {

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val title = intent?.getStringExtra(EXTRA_TITLE) ?: "⚙️ AI 正在执行"
        val content = intent?.getStringExtra(EXTRA_CONTENT) ?: "任务运行中…"
        android.util.Log.i(TAG, "onStartCommand title=$title")
        try {
            startForeground(FocusNotify.NOTIF_ID, FocusNotify.runningNotification(this, title, content))
            android.util.Log.i(TAG, "startForeground ok (id=${FocusNotify.NOTIF_ID})")
        } catch (e: Exception) {
            // 提前台失败不能把服务留成空壳；必须留日志，否则静默失败极难排查
            android.util.Log.e(TAG, "startForeground failed", e)
            stopSelf()
        }
        // 不用 START_STICKY：保活只服务「当前这轮任务」，被杀后没必要自行重启
        return START_NOT_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        // false = 只解除前台身份、**不删通知**：
        // FocusNotify.notifyTerminal 可能刚用同一个 NOTIF_ID 贴上「已完成」终态，
        // 这里若用 true 会把刚贴的终态一起抹掉（岛会闪一下就消失）。
        try { stopForeground(false) } catch (e: Exception) {}
        super.onDestroy()
    }

    companion object {
        private const val TAG = "VCIKeepAlive"
        private const val EXTRA_TITLE = "title"
        private const val EXTRA_CONTENT = "content"

        /** 启动保活；返回是否成功 —— 失败时调用方退回普通通知，保证岛上始终有东西 */
        fun start(context: Context, title: String, content: String): Boolean {
            return try {
                val i = Intent(context, VciKeepAliveService::class.java)
                    .putExtra(EXTRA_TITLE, title)
                    .putExtra(EXTRA_CONTENT, content)
                context.startService(i)
                android.util.Log.i(TAG, "startService ok")
                true
            } catch (e: Exception) {
                android.util.Log.e(TAG, "startService failed", e)
                false
            }
        }

        fun stop(context: Context) {
            try {
                context.stopService(Intent(context, VciKeepAliveService::class.java))
            } catch (e: Exception) { /* 忽略 */ }
        }
    }
}
