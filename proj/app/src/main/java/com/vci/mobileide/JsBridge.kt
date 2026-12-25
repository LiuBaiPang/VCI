package com.vci.mobileide

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.provider.Settings
import android.util.Log
import android.webkit.JavascriptInterface
import android.webkit.WebView
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * JS <-> Kotlin 桥接层
 * 同步方法直接返回字符串；耗时操作（http/shell）异步执行后通过
 * window.__httpDone / window.__shellDone 回调 JS。
 */
class JsBridge(private val context: Context, private val webView: WebView) {

    private val executor = Executors.newCachedThreadPool()
    private val httpClient = OkHttpClient()
    /** 在途 HTTP 请求（reqId → Call），供 httpCancel 立即取消 */
    private val httpCalls = java.util.concurrent.ConcurrentHashMap<String, okhttp3.Call>()
    /** 在途更新包下载（reqId → Call），供 downloadCancel 立即取消 */
    private val dlCalls = java.util.concurrent.ConcurrentHashMap<String, okhttp3.Call>()

    private val workspaceRoot: File
        get() = File(Environment.getExternalStorageDirectory(), "VCodingProjects")

    private val jobsDir: File
        get() = File(workspaceRoot, ".vci-jobs")

    fun ensureWorkspace() {
        workspaceRoot.mkdirs()
        jobsDir.mkdirs()
        // 共享依赖库目录（文件管理器可见：/sdcard/VCodingProjects/_shared）
        File(workspaceRoot, "_shared/cache/pip").mkdirs()
        File(workspaceRoot, "_shared/cache/npm").mkdirs()
        File(workspaceRoot, "_shared/python").mkdirs()
        File(workspaceRoot, "_shared/m2").mkdirs()
        TerminalEnv.init(context)
    }

    // ---------- 基础信息 ----------

    @JavascriptInterface
    fun getWorkspaceRoot(): String = workspaceRoot.absolutePath

    @JavascriptInterface
    fun hasAllFilesAccess(): String {
        return if (Build.VERSION.SDK_INT >= 30) {
            Environment.isExternalStorageManager().toString()
        } else "true"
    }

    /** 跳转系统「所有文件访问」授权页（授权后用户自行返回，前端监听 focus 复检） */
    @JavascriptInterface
    fun requestAllFilesAccess(): String {
        return try {
            (context as? MainActivity)?.requestAllFilesAccess()
                ?: return err("无法打开授权页")
            ok()
        } catch (e: Exception) {
            err(e.message ?: "打开授权页失败")
        }
    }

    @JavascriptInterface
    fun termuxInstalled(): String {
        return try {
            context.packageManager.getPackageInfo("com.termux", 0)
            "true"
        } catch (e: PackageManager.NameNotFoundException) {
            "false"
        }
    }

    @JavascriptInterface
    fun getSdkVersion(): String = Build.VERSION.SDK_INT.toString()

    /** App 版本号（versionName），用于界面显示和确认安装版本 */
    @JavascriptInterface
    fun getAppVersion(): String {
        return try {
            context.packageManager.getPackageInfo(context.packageName, 0).versionName ?: "unknown"
        } catch (e: Exception) { "unknown" }
    }

    /** 跳转到系统应用详情设置页（which: "termux" | "self"），方便用户改权限 */
    @JavascriptInterface
    fun openAppSettings(which: String): String {
        return try {
            val pkg = if (which == "termux") "com.termux" else context.packageName
            val intent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                data = Uri.parse("package:$pkg")
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(intent)
            ok()
        } catch (e: Exception) {
            err(e.message ?: "无法打开设置页")
        }
    }

    /** 终端环境状态：供前端自检和引导安装 */
    @JavascriptInterface
    fun terminalStatus(): String {
        return JSONObject().apply {
            put("installed", TerminalEnv.isInstalled())
            put("installing", TerminalEnv.installing)
            put("prefix", if (TerminalEnv.isInstalled()) TerminalEnv.prefixPath() else "")
            put("arch", TerminalEnv.termuxArch())   // aarch64 用内置离线包；x86_64 等需联网下载对应环境
        }.toString()
    }

    // ---------- 硬件/传感器权限（插件开发按需授权） ----------

    /** 各权限组授权状态：camera/mic/location/bluetooth/body（nfc 等为普通权限恒 true） */
    @JavascriptInterface
    fun hardwarePermStatus(): String {
        fun granted(p: String) = context.checkSelfPermission(p) == android.content.pm.PackageManager.PERMISSION_GRANTED
        return JSONObject().apply {
            put("camera", granted(android.Manifest.permission.CAMERA))
            put("mic", granted(android.Manifest.permission.RECORD_AUDIO))
            put("location", granted(android.Manifest.permission.ACCESS_FINE_LOCATION)
                    || granted(android.Manifest.permission.ACCESS_COARSE_LOCATION))
            put("bluetooth", Build.VERSION.SDK_INT < 31 || granted(android.Manifest.permission.BLUETOOTH_CONNECT))
            put("body", (Build.VERSION.SDK_INT < 29 || granted(android.Manifest.permission.ACTIVITY_RECOGNITION))
                    && granted(android.Manifest.permission.BODY_SENSORS))
            put("nfc", true) // NFC/振动/防休眠为普通权限，Manifest 声明即得
        }.toString()
    }

    /** 按组申请硬件权限：camera/mic/location/bluetooth/body */
    @JavascriptInterface
    fun requestHardwarePerm(group: String): String {
        val act = context as? MainActivity ?: return err("无法申请权限")
        val perms = when (group) {
            "camera" -> arrayOf(android.Manifest.permission.CAMERA)
            "mic" -> arrayOf(android.Manifest.permission.RECORD_AUDIO)
            "location" -> arrayOf(
                android.Manifest.permission.ACCESS_FINE_LOCATION,
                android.Manifest.permission.ACCESS_COARSE_LOCATION)
            "bluetooth" -> if (Build.VERSION.SDK_INT >= 31) arrayOf(
                android.Manifest.permission.BLUETOOTH_SCAN,
                android.Manifest.permission.BLUETOOTH_CONNECT,
                android.Manifest.permission.BLUETOOTH_ADVERTISE) else emptyArray()
            "body" -> if (Build.VERSION.SDK_INT >= 29) arrayOf(
                android.Manifest.permission.BODY_SENSORS,
                android.Manifest.permission.ACTIVITY_RECOGNITION)
                else arrayOf(android.Manifest.permission.BODY_SENSORS)
            else -> return err("未知权限组: $group")
        }
        if (perms.isEmpty()) return ok()
        act.requestPerms(perms)
        return ok()
    }

    // ---------- USB Host（ST-Link/USB-TTL 烧录器：授权→打开→fd 暴露给 shell） ----------
    // 与 termux-usb 同原理但路径更短：App 直接 openDevice 拿 usbfs fd（非 CLOEXEC），
    // shell 子进程 fork 时自然继承，工具经 /proc/self/fd/<fd>（即 $VCI_USB_DEV）访问。

    private val usbPermAction = "com.vci.mobileide.USB_PERMISSION"
    private var usbPermReqId = ""
    private var usbPermDeviceName = ""
    private var usbReceiverRegistered = false
    private val usbConns = java.util.concurrent.ConcurrentHashMap<Int, android.hardware.usb.UsbDeviceConnection>()

    private fun usbManager() =
        context.getSystemService(Context.USB_SERVICE) as android.hardware.usb.UsbManager

    /** 已连接 USB 设备清单（含授权状态） */
    @JavascriptInterface
    fun usbList(): String {
        return try {
            val um = usbManager()
            val arr = JSONArray()
            um.deviceList.values.forEach { d ->
                arr.put(JSONObject().apply {
                    put("name", d.deviceName)
                    put("vid", String.format("%04x", d.vendorId))
                    put("pid", String.format("%04x", d.productId))
                    put("product", d.productName ?: "")
                    put("manufacturer", d.manufacturerName ?: "")
                    put("permitted", um.hasPermission(d))
                })
            }
            JSONObject().put("ok", true).put("devices", arr).toString()
        } catch (e: Exception) { err(e.message ?: "usbList 失败") }
    }

    /** 申请设备授权（系统弹框），结果回调 window.__usbDone */
    @JavascriptInterface
    fun usbRequestPerm(reqId: String, deviceName: String): String {
        return try {
            val um = usbManager()
            val dev = um.deviceList[deviceName] ?: return err("设备不存在或未连接: $deviceName")
            if (um.hasPermission(dev)) {
                callbackJs("window.__usbDone", reqId,
                    JSONObject().put("ok", true).put("granted", true).put("already", true))
                return ok()
            }
            usbPermReqId = reqId
            usbPermDeviceName = deviceName
            if (!usbReceiverRegistered) {
                val filter = android.content.IntentFilter(usbPermAction)
                if (Build.VERSION.SDK_INT >= 33) {
                    context.registerReceiver(usbPermReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
                } else {
                    @Suppress("UnspecifiedRegisterReceiverFlag")
                    context.registerReceiver(usbPermReceiver, filter)
                }
                usbReceiverRegistered = true
            }
            val pi = android.app.PendingIntent.getBroadcast(
                context, 0, Intent(usbPermAction).setPackage(context.packageName),
                android.app.PendingIntent.FLAG_IMMUTABLE
            )
            um.requestPermission(dev, pi)
            ok()
        } catch (e: Exception) { err(e.message ?: "usbRequestPerm 失败") }
    }

    private val usbPermReceiver = object : android.content.BroadcastReceiver() {
        override fun onReceive(ctx: Context, intent: Intent) {
            if (intent.action != usbPermAction) return
            val reqId = usbPermReqId
            val devName = usbPermDeviceName
            usbPermReqId = ""; usbPermDeviceName = ""
            if (reqId.isEmpty()) return
            val granted = intent.getBooleanExtra(
                android.hardware.usb.UsbManager.EXTRA_PERMISSION_GRANTED, false)
            callbackJs("window.__usbDone", reqId, JSONObject().apply {
                put("ok", true)
                put("granted", granted)
                put("device", devName)
                if (!granted) put("error", "用户拒绝了 USB 授权")
            })
        }
    }

    /** 打开已授权设备 → 返回文件描述符；shell 内经 /proc/self/fd/<fd>（$VCI_USB_DEV）访问 */
    @JavascriptInterface
    fun usbOpen(deviceName: String): String {
        return try {
            val um = usbManager()
            val dev = um.deviceList[deviceName] ?: return err("设备不存在或未连接: $deviceName")
            if (!um.hasPermission(dev)) return err("未授权：请先在设置里点「授权」")
            val conn = um.openDevice(dev) ?: return err("打开失败（设备可能被占用）")
            val fd = conn.fileDescriptor
            // 关键：UsbDeviceConnection 返回的 fd 带 FD_CLOEXEC，shell 经 ProcessBuilder exec 时
            // 会被内核自动关闭（实测子进程 fd 表只剩 0 1 2 3）。这里清掉 CLOEXEC 使其可继承。
            // adoptFd→detachFd：借用 FileDescriptor 调 fcntl，但不接管所有权（仍归 conn，靠 usbConns 强引用保活）
            try {
                val pfd = android.os.ParcelFileDescriptor.adoptFd(fd)
                android.system.Os.fcntlInt(pfd.fileDescriptor, android.system.OsConstants.F_SETFD, 0)
                pfd.detachFd()
            } catch (e: Exception) {
                android.util.Log.w("VCI", "清除 USB fd CLOEXEC 失败", e)
            }
            usbConns[fd] = conn
            TerminalEnv.usbFdForExec = fd   // exec 时自动注入 VCI_USB_FD / TERMUX_USB_FD 等
            JSONObject().put("ok", true)
                .put("fd", fd)
                .put("devPath", "/proc/self/fd/$fd")
                .toString()
        } catch (e: Exception) { err(e.message ?: "usbOpen 失败") }
    }

    @JavascriptInterface
    fun usbClose(fd: String): String {
        return try {
            val n = fd.toInt()
            usbConns.remove(n)?.close()
            if (TerminalEnv.usbFdForExec == n) TerminalEnv.usbFdForExec = -1
            ok()
        } catch (e: Exception) { err(e.message ?: "usbClose 失败") }
    }

    // ---------- STM32 原生烧录（ST-Link 协议 App 进程内实现，不依赖终端环境） ----------

    private val stlinkJobs = java.util.concurrent.ConcurrentHashMap<String, Stm32Flasher.Job>()

    /** 扫描 ST-Link 调试器（VID 0483），返回设备清单与授权状态 */
    @JavascriptInterface
    fun stlinkList(): String {
        return try {
            val um = usbManager()
            val arr = JSONArray()
            val dfu = JSONArray()
            um.deviceList.values.forEach { d ->
                // STM32 系统 bootloader（BOOT0=1 复位后枚举，VID:PID = 0483:DF11）：
                // 本版本不支持 DFU 烧录，但要单独报出来，否则用户只看到"未检测到 ST-Link"完全不明白为什么。
                if (Stm32Flasher.isStm32DfuDevice(d.vendorId, d.productId)) {
                    dfu.put(JSONObject().apply {
                        put("name", d.deviceName)
                        put("product", d.productName ?: "STM32 DFU")
                        put("permitted", um.hasPermission(d))
                    })
                    return@forEach
                }
                if (!Stm32Flasher.isStlinkDevice(d.vendorId, d.productId)) return@forEach
                arr.put(JSONObject().apply {
                    put("name", d.deviceName)
                    put("vid", String.format("%04x", d.vendorId))
                    put("pid", String.format("%04x", d.productId))
                    put("product", d.productName ?: "")
                    put("permitted", um.hasPermission(d))
                })
            }
            JSONObject().put("ok", true).put("probes", arr).put("dfu", dfu).toString()
        } catch (e: Exception) { err(e.message ?: "stlinkList 失败") }
    }

    /**
     * 开始烧录（异步）：params = {reqId, deviceName, filePath, baseAddr?, verify?}
     * 进度/结果回调 window.__stlinkEvent(reqId, {stage,msg,cur,total,pct}|{stage:"error",error})
     */
    @JavascriptInterface
    fun stlinkFlashStart(paramsJson: String): String {
        return try {
            val params = JSONObject(paramsJson)
            val reqId = params.optString("reqId", System.currentTimeMillis().toString())
            val deviceName = params.getString("deviceName")
            val filePath = params.getString("filePath")
            val baseAddr = params.optString("baseAddr", "0x08000000")
                .removePrefix("0x").toLong(16)
            val verify = params.optBoolean("verify", true)
            val swdKhz = params.optInt("swdKhz", 1800).coerceIn(100, 8000)
            val mode = params.optString("mode", "flash")
            // 防重入：一个 USB 设备不可能被两个烧录任务同时用，第二个只会撞「打开设备失败」，
            // 那种报错很难懂，所以在这里提前拦下并说清楚。
            if (stlinkJobs.values.any { !it.cancelled })
                return err("已有烧录任务正在进行中：请等它跑完，或先点「停止」取消后再试")
            val job = Stm32Flasher.Job()
            stlinkJobs[reqId] = job
            executor.execute {
                try {
                    Stm32Flasher.flash(context, deviceName, filePath, baseAddr, verify, job, swdKhz, mode) { ev ->
                        callbackJs("window.__stlinkEvent", reqId, ev)
                    }
                } catch (e: Exception) {
                    // 失败必须留下可诊断的现场：message 为空时退化为异常类名，
                    // 否则界面上只看到"烧录失败: "，无法区分 CancellationException / NPE / IllegalArgumentException。
                    // tag 与 Stm32Flasher.TAG 一致，便于用 `adb logcat -s STLINK` 一条命令抓全。
                    Log.e("STLINK", "烧录异常终止", e)
                    val msg = e.message?.takeIf { it.isNotBlank() } ?: e::class.java.simpleName
                    // error / msg 两个字段都带：前端读的是 msg，这边原本只发 error → 错误文本被前端丢掉，
                    // 界面上只剩「烧录失败: 」（这是"空 message"现象的真正来源）
                    callbackJs("window.__stlinkEvent", reqId, JSONObject()
                        .put("stage", "error").put("error", msg).put("msg", msg))
                } finally {
                    stlinkJobs.remove(reqId)
                }
            }
            JSONObject().put("ok", true).put("reqId", reqId).toString()
        } catch (e: Exception) { err(e.message ?: "stlinkFlashStart 失败") }
    }

    /** 取消进行中的烧录 */
    @JavascriptInterface
    fun stlinkFlashCancel(reqId: String): String {
        stlinkJobs[reqId]?.cancelled = true
        return ok()
    }

    /**
     * 现场表达式（Live Expressions）：**常驻** SWD 会话的内存读写入口。
     * params = {op:"open"|"close"|"status"|"read"|"write"|"halt"|"resume", addr?, len?, hex?, swdKhz?, deviceName?}
     * 一律返回 {ok, ...}；失败是 {ok:false, error}（不抛异常，插件与 AI 都好处理）。
     * 只允许 SRAM（0x20000000~0x2001FFFF）；烧录期间会被拒（flashing 闸门）。
     */
    @JavascriptInterface
    fun stlinkMem(paramsJson: String): String =
        Stm32Flasher.WatchSession.handle(context, paramsJson).toString()

    // ---------- USB 插入事件（manifest USB_DEVICE_ATTACHED 拉起 App 时转发前端） ----------

    private var pendingUsbAttach: JSONObject? = null

    fun onUsbAttached(dev: android.hardware.usb.UsbDevice) {
        val j = JSONObject().apply {
            put("name", dev.deviceName)
            put("vid", String.format("%04x", dev.vendorId))
            put("pid", String.format("%04x", dev.productId))
            put("product", dev.productName ?: "")
            put("stlink", Stm32Flasher.isStlinkDevice(dev.vendorId, dev.productId))
        }
        pendingUsbAttach = j
        webView.post {
            webView.evaluateJavascript("window.__usbAttached && window.__usbAttached($j)", null)
        }
    }

    /** 前端启动时拉取冷启动期间可能错过的 USB 插入事件（消费一次即清） */
    @JavascriptInterface
    fun popUsbAttached(): String = (pendingUsbAttach?.also { pendingUsbAttach = null } ?: JSONObject()).toString()

    // ---------- proot 实验模式（设置页开关） ----------

    @JavascriptInterface
    fun getProotMode(): String = TerminalEnv.prootMode().toString()

    @JavascriptInterface
    fun setProotMode(enabled: String): String {
        TerminalEnv.setProotMode(enabled == "true")
        return ok()
    }

    /** proot 下是否伪装 root（uid=0）。默认 false —— Termux 版 apt/dpkg 拒绝以 root 运行，
     *  开着就没法用 apt 生态（这正是 proot 开关的主要用途）。 */
    @JavascriptInterface
    fun getProotFakeRoot(): String = TerminalEnv.prootFakeRoot().toString()

    @JavascriptInterface
    fun setProotFakeRoot(enabled: String): String {
        TerminalEnv.setProotFakeRoot(enabled == "true")
        return ok()
    }

    /** 包管理状态：vci-pkg/pkg 是否部署、索引是否就绪、已装包数、proot 状态 */
    @JavascriptInterface
    fun pkgManagerStatus(): String {
        val s = TerminalEnv.packageManagerStatus()
        return JSONObject().apply {
            put("vci_pkg", s["vci_pkg"] as Boolean)
            put("pkg_shim", s["pkg_shim"] as Boolean)
            put("index_ready", s["index_ready"] as Boolean)
            put("installed_count", s["installed_count"] as Int)
            put("proot_mode", TerminalEnv.prootMode())
            put("proot_installed", TerminalEnv.prootInstalled())
        }.toString()
    }

    /** 异步安装内置终端环境，完成后回调 window.__installDone */
    @JavascriptInterface
    fun installTerminal(reqId: String) {
        executor.execute {
            val result = try {
                val (ok, msg) = TerminalEnv.install(context) { /* 进度可由 reqId 扩展 */ }
                JSONObject().put("ok", ok).put("msg", msg)
            } catch (e: Exception) {
                JSONObject().put("ok", false).put("msg", e.message ?: "安装异常")
            }
            callbackJs("window.__installDone", reqId, result)
        }
    }

    // ---------- 文件系统 ----------

    // 除默认工作区外，用户通过系统文件选择器注册的外部项目根目录
    private val extraRoots = mutableSetOf<String>()

    @JavascriptInterface
    fun addAllowedRoot(path: String): String {
        return try {
            extraRoots.add(File(path).canonicalPath)
            ok()
        } catch (e: Exception) {
            err(e.message ?: "addAllowedRoot 失败")
        }
    }

    private fun resolveSafe(path: String): File {
        val f = File(path)
        val canonical = f.canonicalPath
        if (canonical.startsWith(workspaceRoot.canonicalPath)) return f
        for (root in extraRoots) {
            if (canonical.startsWith(root)) return f
        }
        // 阻止越界
        throw SecurityException("路径越界: $path（仅允许工作区及已注册的项目目录）")
    }

    @JavascriptInterface
    fun fsList(path: String): String {
        return try {
            val dir = resolveSafe(path)
            if (!dir.isDirectory) return err("不是目录: $path")
            val arr = JSONArray()
            dir.listFiles()?.sortedWith(compareBy({ !it.isDirectory }, { it.name.lowercase() }))?.forEach { f ->
                arr.put(JSONObject().apply {
                    put("name", f.name)
                    put("isDir", f.isDirectory)
                    put("size", if (f.isFile) f.length() else 0)
                    put("path", f.absolutePath)
                    put("mtime", f.lastModified())
                })
            }
            JSONObject().put("ok", true).put("items", arr).toString()
        } catch (e: Exception) {
            err(e.message ?: "fsList 失败")
        }
    }

    @JavascriptInterface
    fun fsRead(path: String): String {
        return try {
            val f = resolveSafe(path)
            if (!f.isFile) return err("文件不存在: $path")
            // 上限 20MB：整文件内容经 JS 桥一次性往返，过大会拖慢并占用 WebView 内存。
            // 超限时前端不会卡死：html 仍可在右侧浏览器直接预览（file:// 直载，无需读入编辑器）。
            if (f.length() > 20L * 1024 * 1024) {
                return err("文件过大(>20MB)，不便载入编辑器；html 可用右侧浏览器预览，其他类型请用终端工具分段处理")
            }
            JSONObject().put("ok", true).put("content", f.readText(Charsets.UTF_8)).toString()
        } catch (e: Exception) {
            err(e.message ?: "fsRead 失败")
        }
    }

    @JavascriptInterface
    fun fsWrite(path: String, content: String): String {
        return try {
            val f = resolveSafe(path)
            f.parentFile?.mkdirs()
            f.writeText(content, Charsets.UTF_8)
            ok()
        } catch (e: Exception) {
            err(e.message ?: "fsWrite 失败")
        }
    }

    @JavascriptInterface
    fun fsMkdir(path: String): String {
        return try {
            resolveSafe(path).mkdirs()
            ok()
        } catch (e: Exception) {
            err(e.message ?: "fsMkdir 失败")
        }
    }

    @JavascriptInterface
    fun fsDelete(path: String): String {
        return try {
            resolveSafe(path).deleteRecursively()
            ok()
        } catch (e: Exception) {
            err(e.message ?: "fsDelete 失败")
        }
    }

    @JavascriptInterface
    fun fsRename(from: String, to: String): String {
        return try {
            val ok = resolveSafe(from).renameTo(resolveSafe(to))
            if (ok) ok() else err("重命名失败")
        } catch (e: Exception) {
            err(e.message ?: "fsRename 失败")
        }
    }

    /** 复制文件/文件夹（二进制安全，逐字节复制，支持递归复制整个目录）。目标已存在则拒绝，避免误覆盖。 */
    @JavascriptInterface
    fun fsCopy(from: String, to: String): String {
        return try {
            val src = resolveSafe(from)
            val dest = resolveSafe(to)
            if (!src.exists()) return err("源文件不存在: $from")
            if (dest.exists()) return err("目标已存在: $to")
            dest.parentFile?.mkdirs()
            if (src.isDirectory) src.copyRecursively(dest) else src.copyTo(dest)
            ok()
        } catch (e: Exception) {
            err(e.message ?: "fsCopy 失败")
        }
    }

    /** 读取二进制文件为 base64（供 PDF/Office 等预览），上限 30MB */
    @JavascriptInterface
    fun fsReadBase64(path: String): String {
        return try {
            val f = resolveSafe(path)
            if (!f.isFile) return err("文件不存在: $path")
            if (f.length() > 30L * 1024 * 1024) return err("文件过大(>30MB)，暂不支持预览")
            val b64 = android.util.Base64.encodeToString(f.readBytes(), android.util.Base64.NO_WRAP)
            JSONObject().put("ok", true).put("base64", b64).toString()
        } catch (e: Exception) {
            err(e.message ?: "fsReadBase64 失败")
        }
    }

    /**
     * 图片 → 多模态 data URL（视觉模型直接读图用）。
     *
     * 原生做完 解码+采样缩放+EXIF旋转+白底合成+JPEG压缩+base64：
     * - 避免把多兆原图塞进请求体（网关普遍拒收/忽略超限图片，表现就是"图发了模型看不见"）；
     * - 避免 JS canvas 解码大 dataURL 失败（旧路径失败即静默丢弃整张图，退化成纯文字）；
     * - 采样解码（inSampleSize）先降尺寸再进内存，防大图 OOM。
     *
     * @param maxEdge 长边上限，主流视觉模型 1568 附近性价比最好
     * @param quality JPEG 质量 1-100
     */
    @JavascriptInterface
    fun imageToDataUrl(path: String, maxEdge: Int, quality: Int): String {
        return try {
            val f = resolveSafe(path)
            if (!f.isFile) return err("文件不存在: $path")
            val edge = if (maxEdge in 64..4096) maxEdge else 1568
            val q = if (quality in 1..100) quality else 82

            // 1) 只读边界算采样率，不整图解码
            val bounds = android.graphics.BitmapFactory.Options().apply { inJustDecodeBounds = true }
            android.graphics.BitmapFactory.decodeFile(f.absolutePath, bounds)
            if (bounds.outWidth <= 0 || bounds.outHeight <= 0) {
                return err("图片解码失败（可能是不支持的格式，如 HEIC/AVIF）: ${f.name}")
            }
            var sample = 1
            while (maxOf(bounds.outWidth, bounds.outHeight) / (sample * 2) >= edge) sample *= 2

            var bmp = android.graphics.BitmapFactory.decodeFile(
                f.absolutePath, android.graphics.BitmapFactory.Options().apply { inSampleSize = sample })
                ?: return err("图片解码失败: ${f.name}")
            val rawBytes = f.length()

            // 2) EXIF 旋转：竖拍照片只带方向标记，不转会以躺倒姿态喂给模型
            try {
                val exif = android.media.ExifInterface(f.absolutePath)
                val deg = when (exif.getAttributeInt(
                    android.media.ExifInterface.TAG_ORIENTATION,
                    android.media.ExifInterface.ORIENTATION_NORMAL)) {
                    android.media.ExifInterface.ORIENTATION_ROTATE_90 -> 90
                    android.media.ExifInterface.ORIENTATION_ROTATE_180 -> 180
                    android.media.ExifInterface.ORIENTATION_ROTATE_270 -> 270
                    else -> 0
                }
                if (deg != 0) {
                    val m = android.graphics.Matrix().apply { postRotate(deg.toFloat()) }
                    val rotated = android.graphics.Bitmap.createBitmap(bmp, 0, 0, bmp.width, bmp.height, m, true)
                    if (rotated != bmp) { bmp.recycle(); bmp = rotated }
                }
            } catch (e: Exception) { /* 非 JPEG / 无 EXIF：忽略，不影响出图 */ }

            // 3) 长边精确收到 edge 以内
            val long = maxOf(bmp.width, bmp.height)
            if (long > edge) {
                val scale = edge.toFloat() / long
                val sw = maxOf(1, Math.round(bmp.width * scale))
                val sh = maxOf(1, Math.round(bmp.height * scale))
                val scaled = android.graphics.Bitmap.createScaledBitmap(bmp, sw, sh, true)
                if (scaled != bmp) { bmp.recycle(); bmp = scaled }
            }

            // 4) 带透明通道的图合成到白底，否则 JPEG 会把透明区压成黑块
            if (bmp.hasAlpha()) {
                val flat = android.graphics.Bitmap.createBitmap(
                    bmp.width, bmp.height, android.graphics.Bitmap.Config.ARGB_8888)
                android.graphics.Canvas(flat).apply {
                    drawColor(android.graphics.Color.WHITE)
                    drawBitmap(bmp, 0f, 0f, null)
                }
                bmp.recycle(); bmp = flat
            }

            val out = java.io.ByteArrayOutputStream()
            bmp.compress(android.graphics.Bitmap.CompressFormat.JPEG, q, out)
            val w = bmp.width
            val h = bmp.height
            bmp.recycle()
            val bytes = out.toByteArray()
            val b64 = android.util.Base64.encodeToString(bytes, android.util.Base64.NO_WRAP)
            JSONObject()
                .put("ok", true)
                .put("dataUrl", "data:image/jpeg;base64,$b64")
                .put("width", w)
                .put("height", h)
                .put("bytes", bytes.size)
                .put("rawBytes", rawBytes)
                .toString()
        } catch (e: Exception) {
            err(e.message ?: "imageToDataUrl 失败")
        }
    }

    /** 解压 zip 到指定目录（插件包承接；防 Zip Slip 越界） */
    @JavascriptInterface
    fun unzip(zipPath: String, destDir: String): String {
        return try {
            val zipFile = resolveSafe(zipPath)
            if (!zipFile.isFile) return err("zip 不存在: $zipPath")
            val dest = resolveSafe(destDir)
            dest.mkdirs()
            java.util.zip.ZipInputStream(zipFile.inputStream().buffered()).use { zis ->
                var entry = zis.nextEntry
                while (entry != null) {
                    val out = File(dest, entry.name)
                    if (!out.canonicalPath.startsWith(dest.canonicalPath)) {
                        throw SecurityException("zip 内含越界路径: ${entry.name}")
                    }
                    if (entry.isDirectory) {
                        out.mkdirs()
                    } else {
                        out.parentFile?.mkdirs()
                        out.outputStream().use { zis.copyTo(it) }
                    }
                    zis.closeEntry()
                    entry = zis.nextEntry
                }
            }
            ok()
        } catch (e: Exception) {
            err(e.message ?: "解压失败")
        }
    }

    /** 调起系统文件选择器（SAF）让用户选一个目录作为项目根；结果回调 window.__dirPicked */
    @JavascriptInterface
    fun pickProjectDir(reqId: String) {
        dirPickReqId = reqId
        try {
            (context as? MainActivity)?.pickDirectory()
                ?: callbackJs("window.__dirPicked", reqId, JSONObject().put("path", JSONObject.NULL).put("error", "无法调起选择器"))
        } catch (e: Exception) {
            callbackJs("window.__dirPicked", reqId, JSONObject().put("path", JSONObject.NULL).put("error", e.message))
        }
    }

    private var dirPickReqId: String = ""

    // ---------- 聊天附件（＋号：相册/文件 → 复制进项目 inbox/） ----------

    private var attachReqId: String = ""
    private var attachDestDir: File? = null

    @JavascriptInterface
    fun pickAttachment(reqId: String, kind: String, destDir: String) {
        attachReqId = reqId
        attachDestDir = try { resolveSafe(destDir) } catch (e: Exception) { workspaceRoot }
        try {
            (context as? MainActivity)?.pickAttachment(kind)
                ?: callbackJs("window.__attachPicked", reqId, JSONObject().put("error", "无法调起选择器"))
        } catch (e: Exception) {
            callbackJs("window.__attachPicked", reqId, JSONObject().put("error", e.message))
        }
    }

    /** 选择器返回：把 content:// 内容流式复制到项目 inbox/（相册/云盘等内容源统一落盘） */
    fun onAttachmentPicked(resultCode: Int, data: Intent?) {
        val reqId = attachReqId
        if (reqId.isEmpty()) return
        attachReqId = ""
        executor.execute {
            val result = try {
                val uri = data?.data
                if (resultCode != android.app.Activity.RESULT_OK || uri == null) {
                    JSONObject().put("error", if (uri == null) "已取消" else "选择失败")
                } else {
                    // 取显示名（相册/网盘内容源通常带 DISPLAY_NAME）
                    var name = "file_" + System.currentTimeMillis()
                    context.contentResolver.query(uri, null, null, null, null)?.use { c ->
                        val i = c.getColumnIndex(android.provider.OpenableColumns.DISPLAY_NAME)
                        if (i >= 0 && c.moveToFirst()) c.getString(i)?.let { if (it.isNotBlank()) name = it }
                    }
                    // 净化非法字符 + 重名自动加 (n) 后缀
                    name = name.replace(Regex("[\\\\/:*?\"<>|]"), "_")
                    val dir = attachDestDir ?: workspaceRoot
                    dir.mkdirs()
                    var out = File(dir, name)
                    var n = 1
                    while (out.exists()) {
                        val dot = name.lastIndexOf('.')
                        out = File(dir, if (dot > 0) "${name.substring(0, dot)}($n)${name.substring(dot)}" else "$name($n)")
                        n++
                    }
                    val mime = context.contentResolver.getType(uri) ?: ""
                    context.contentResolver.openInputStream(uri).use { input ->
                        if (input == null) throw Exception("无法读取所选内容")
                        out.outputStream().use { input.copyTo(it) }
                    }
                    JSONObject()
                        .put("ok", true)
                        .put("path", out.absolutePath)
                        .put("name", out.name)
                        .put("mime", mime)
                        .put("size", out.length())
                }
            } catch (e: Exception) {
                JSONObject().put("error", e.message ?: "附件导入失败")
            }
            callbackJs("window.__attachPicked", reqId, result)
        }
    }

    // ---------- 相机拍照（v0.31，插件/聊天共用） ----------
    // 走系统相机 App（Intent + EXTRA_OUTPUT），不经 Camera2：跨机型最稳，小米相机 HAL 由小米自己适配。
    // 为什么不让插件直接用 getUserMedia：插件 iframe 是 sandbox 无 allow-same-origin 的 opaque origin，
    // 实测报 `SecurityError: Invalid security origin`（Permissions Policy 之外的第二道闸），
    // 要解开只能加 allow-same-origin，那会让插件绕过 VCI.call 直接摸到 AndroidBridge —— 破坏整个权限模型。
    // 主页面（顶层、非 iframe）的 getUserMedia 是通的，那条路留给主界面自己用。

    private var photoReqId: String = ""

    /**
     * 拍照。params = {reqId, destPath?}；destPath 缺省落到工作区根 inbox/。
     * 立即返回 {ok, reqId}，真正结果经 window.__photoDone(reqId, {ok,path,name|error}) 异步回传。
     */
    @JavascriptInterface
    fun cameraTakePhoto(paramsJson: String): String {
        return try {
            val p = JSONObject(paramsJson)
            val reqId = p.optString("reqId", "p" + System.currentTimeMillis())
            photoReqId = reqId
            // 目标路径：只允许工作区内（与 resolveSafe 同规则），默认 inbox/
            val dest = p.optString("destPath", "")
            val out = if (dest.isNotEmpty()) {
                val f = resolveSafe(dest); f.parentFile?.mkdirs(); f
            } else {
                val dir = File(workspaceRoot, "inbox").apply { mkdirs() }
                File(dir, "photo_" + System.currentTimeMillis() + ".jpg")
            }
            val act = context as? MainActivity
            if (act == null) {
                photoReqId = ""
                return err("无法调起相机")
            }
            act.takePhotoFromBridge(reqId, out.absolutePath)
            JSONObject().put("ok", true).put("reqId", reqId).toString()
        } catch (e: Exception) {
            photoReqId = ""
            err(e.message ?: "cameraTakePhoto 失败")
        }
    }

    /**
     * MainActivity 拍照结果回传。以**文件真的落盘**为准，不看 resultCode——
     * 部分 OEM（小米部分版本）写成功却回 CANCELED，看 resultCode 会把成功当失败。
     */
    fun onPhotoTaken(reqId: String, destPath: String?, error: String?) {
        if (reqId.isEmpty()) return
        photoReqId = ""
        executor.execute {
            val f = destPath?.let { File(it) }
            var ok = f != null && f.exists() && f.length() > 0
            // 相机 App 返回时文件可能还没 flush 完 → 轮询最多 1.5s 等它写完
            var waited = 0
            while (!ok && waited < 1500) { Thread.sleep(150); waited += 150
                ok = f != null && f.exists() && f.length() > 0 }
            val res = JSONObject().put("reqId", reqId)
            if (ok) {
                res.put("ok", true).put("path", f!!.absolutePath).put("name", f!!.name)
                    .put("size", f!!.length())
            } else {
                res.put("ok", false).put("error", error ?: "拍照失败（未生成照片）")
            }
            callbackJs("window.__photoDone", reqId, res)
        }
    }

    /** 相机可用性自检：权限状态 + 系统里有没有相机 App（给插件/设置页显示） */
    @JavascriptInterface
    fun cameraStatus(): String {
        return try {
            val granted = context.checkSelfPermission(android.Manifest.permission.CAMERA) ==
                android.content.pm.PackageManager.PERMISSION_GRANTED
            val probe = Intent(MediaStore.ACTION_IMAGE_CAPTURE)
            val hasApp = probe.resolveActivity(context.packageManager) != null
            JSONObject().put("ok", true)
                .put("permission", granted)
                .put("hasCameraApp", hasApp)
                .toString()
        } catch (e: Exception) { err(e.message ?: "cameraStatus 失败") }
    }

    private var pluginPickReqId: String = ""

    /** 调起系统文件选择器（SAF）选插件包；复制进 _plugins/ 后回调 window.__pluginFilePicked */
    @JavascriptInterface
    fun pickPluginFile(reqId: String) {
        pluginPickReqId = reqId
        try {
            (context as? MainActivity)?.pickPluginFile()
                ?: callbackJs("window.__pluginFilePicked", reqId, JSONObject().put("error", "无法调起选择器"))
        } catch (e: Exception) {
            callbackJs("window.__pluginFilePicked", reqId, JSONObject().put("error", e.message))
        }
    }

    /** MainActivity onActivityResult 回调入口：复制所选文件到 _plugins/ */
    fun onPluginFilePicked(resultCode: Int, data: Intent?) {
        val reqId = pluginPickReqId
        if (reqId.isEmpty()) return
        pluginPickReqId = ""
        executor.execute {
            val result = try {
                if (resultCode != android.app.Activity.RESULT_OK || data?.data == null) {
                    throw Exception("已取消")
                }
                val uri = data.data!!
                val name = queryDisplayName(uri) ?: "plugin-${System.currentTimeMillis()}.vcip"
                val dir = File(workspaceRoot, "_plugins")
                dir.mkdirs()
                val dest = File(dir, name)
                context.contentResolver.openInputStream(uri)?.use { input ->
                    dest.outputStream().use { input.copyTo(it) }
                } ?: throw Exception("无法读取所选文件")
                JSONObject().put("path", dest.absolutePath).put("name", name)
            } catch (e: Exception) {
                JSONObject().put("error", e.message ?: "安装失败")
            }
            callbackJs("window.__pluginFilePicked", reqId, result)
        }
    }

    /** 取 SAF 文档的显示文件名 */
    private fun queryDisplayName(uri: Uri): String? {
        return try {
            context.contentResolver.query(uri, null, null, null, null)?.use { c ->
                val i = c.getColumnIndex(android.provider.OpenableColumns.DISPLAY_NAME)
                if (i >= 0 && c.moveToFirst()) c.getString(i) else null
            }
        } catch (e: Exception) { null }
    }

    /** MainActivity onActivityResult 回调入口 */
    fun onDirPicked(resultCode: Int, data: Intent?) {
        val reqId = dirPickReqId
        if (reqId.isEmpty()) return
        dirPickReqId = ""
        val uri = data?.data
        val path = if (resultCode == android.app.Activity.RESULT_OK && uri != null) treeUriToPath(uri) else null
        // 注册为允许访问的根
        if (path != null) { try { extraRoots.add(File(path).canonicalPath) } catch (e: Exception) {} }
        callbackJs("window.__dirPicked", reqId, JSONObject().apply {
            put("path", path ?: JSONObject.NULL)
            if (path == null) put("error", if (uri == null) "已取消" else "无法识别该位置（路径不存在或不受支持）")
        })
    }

    /** content://com.android.externalstorage.documents/tree/<卷标>:xxx → 实际文件路径（支持内部存储和 SD 卡） */
    private fun treeUriToPath(uri: Uri): String? {
        if (uri.authority != "com.android.externalstorage.documents") return null
        val docId = uri.lastPathSegment?.let { Uri.decode(it) } ?: return null
        val parts = docId.split(":", limit = 2)
        val sub = if (parts.size > 1 && parts[1].isNotEmpty()) "/" + parts[1] else ""
        return when (parts[0]) {
            "primary" -> Environment.getExternalStorageDirectory().absolutePath + sub
            else -> {
                // SD 卡等外置卷：/storage/<卷标>/<路径>
                val extPath = "/storage/" + parts[0] + sub
                if (File(extPath).exists()) extPath else null
            }
        }
    }

    /** 在系统浏览器中打开 URL（用于 X-Frame-Options 拒绝嵌入的外站） */
    @JavascriptInterface
    fun openExternal(url: String): String {
        return try {
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(intent)
            ok()
        } catch (e: Exception) {
            err(e.message ?: "打开失败")
        }
    }

    // ---------- 超级岛（焦点通知）：运行中 / 运行结束 ----------

    /** 开始/刷新「运行中」岛通知；返回 JSON（ok, islandReady 表示是否真上岛） */
    @JavascriptInterface
    fun focusStart(title: String, content: String): String {
        return try {
            FocusNotify.notifyRunning(context, title, content)
            JSONObject().put("ok", true).put("islandReady", FocusNotify.islandReady(context)).toString()
        } catch (e: Exception) {
            err(e.message ?: "focusStart 失败")
        }
    }

    /** 「运行结束」岛通知（完成态：大岛停留 5 秒，收回后仍保留一段时间） */
    @JavascriptInterface
    fun focusDone(title: String, content: String): String {
        return try {
            FocusNotify.notifyDone(context, title, content)
            ok()
        } catch (e: Exception) {
            err(e.message ?: "focusDone 失败")
        }
    }

    /**
     * 「等你回答」岛通知。
     * AI 用 ask_user / present_plan 停下来等用户时调用：岛上要明确提示去 App 里回答，
     * 而不是继续显示"执行中"的进度条（否则用户以为任务还在跑）。
     */
    @JavascriptInterface
    fun focusAsk(title: String, content: String): String {
        return try {
            FocusNotify.notifyAsk(context, title, content)
            ok()
        } catch (e: Exception) {
            err(e.message ?: "focusAsk 失败")
        }
    }

    /** 立即下岛 */
    @JavascriptInterface
    fun focusCancel(): String {
        return try {
            FocusNotify.cancel(context)
            ok()
        } catch (e: Exception) {
            err(e.message ?: "focusCancel 失败")
        }
    }

    /** 超级岛诊断：设备/协议/权限逐项报告（设置页「测试超级岛」用） */
    @JavascriptInterface
    fun focusDiagnose(): String {
        return try {
            FocusNotify.diagnose(context).put("ok", true).toString()
        } catch (e: Exception) {
            err(e.message ?: "focusDiagnose 失败")
        }
    }

    // ---------- 悬浮停靠浏览器面板控制（转发 MainActivity） ----------

    @JavascriptInterface
    fun webOpen(url: String) { (context as? MainActivity)?.webOpen(url) }

    @JavascriptInterface
    fun webClose() { (context as? MainActivity)?.webClose() }

    /** 滑轨槽位坐标上报：x/y/w/h 为 CSS px，visible 表示槽位是否在屏幕内 */
    @JavascriptInterface
    fun webDock(x: Int, y: Int, w: Int, h: Int, visible: Boolean) {
        (context as? MainActivity)?.webDock(x, y, w, h, visible)
    }

    @JavascriptInterface
    fun webReload() { (context as? MainActivity)?.webReload() }

    /** 指点修改模式开关（浏览器模块 🎯 按钮）：armed 后页面内点元素出焦点球+输入卡 */
    @JavascriptInterface
    fun webPickArm(enabled: String): String {
        (context as? MainActivity)?.webPickArm(enabled == "true")
        return ok()
    }

    /** 圈选修改模式开关（浏览器模块 ⬜ 按钮）：armed 后页面内拖拽框选出元素列表 */
    @JavascriptInterface
    fun webRegionArm(enabled: String): String {
        (context as? MainActivity)?.webRegionArm(enabled == "true")
        return ok()
    }

    // ---------- HTTP（AI API 代理，绕过 WebView CORS） ----------

    @JavascriptInterface
    fun httpPost(reqId: String, url: String, headersJson: String, body: String, timeoutSec: Int) {
        doHttp(reqId, url, headersJson, body, timeoutSec, get = false)
    }

    /**
     * GET 请求。拉取模型列表（OpenAI 兼容的 /models）必须用 GET——
     * 之前只有 httpPost，服务商会对 POST /models 返回 404/405。
     */
    @JavascriptInterface
    fun httpGet(reqId: String, url: String, headersJson: String, timeoutSec: Int) {
        doHttp(reqId, url, headersJson, "", timeoutSec, get = true)
    }

    private fun doHttp(reqId: String, url: String, headersJson: String, body: String, timeoutSec: Int, get: Boolean) {
        executor.execute {
            val result = try {
                val client = httpClient.newBuilder()
                    .connectTimeout(30, TimeUnit.SECONDS)
                    .readTimeout(timeoutSec.toLong(), TimeUnit.SECONDS)
                    .writeTimeout(timeoutSec.toLong(), TimeUnit.SECONDS)
                    .build()
                val reqBuilder = Request.Builder().url(url)
                if (get) reqBuilder.get()
                else reqBuilder.post(body.toRequestBody("application/json; charset=utf-8".toMediaType()))
                val headers = JSONObject(headersJson)
                headers.keys().forEach { k -> reqBuilder.addHeader(k, headers.getString(k)) }
                val call = client.newCall(reqBuilder.build())
                httpCalls[reqId] = call          // 登记，供「停止」时立即 cancel
                try {
                    call.execute().use { resp ->
                        // 0.47.0：强制按 UTF-8 解码（mimo 乱码防线之一）。
                        // JSON(RFC 8259) 只允许 UTF-8，但个别网关/中转会把 charset
                        // 错标成 gbk 等，OkHttp 的 string() 会照错标的解 → 中文整体
                        // 变乱码，而工具调用的 ASCII 参数反而幸存（现象极具迷惑性）。
                        val text = String(resp.body?.bytes() ?: ByteArray(0), Charsets.UTF_8)
                        JSONObject().apply {
                            put("status", resp.code)
                            put("body", text)
                        }
                    }
                } finally {
                    httpCalls.remove(reqId)
                }
            } catch (e: Exception) {
                JSONObject().put("status", -1).put("body", "").put("error", e.message ?: "网络请求失败")
            }
            callbackJs("window.__httpDone", reqId, result)
        }
    }

    /**
     * 立即取消一个在途 HTTP 请求（「停止」按钮用）。
     * 不加这个的话，用户点了停止仍要等 readTimeout（默认 600 秒）过去才会真正停下。
     */
    @JavascriptInterface
    fun httpCancel(reqId: String): String {
        return try {
            val c = httpCalls.remove(reqId)
            c?.cancel()
            JSONObject().put("ok", true).put("found", c != null).toString()
        } catch (e: Exception) {
            err(e.message ?: "httpCancel 失败")
        }
    }

    /** 立即终止一个在跑的 shell 命令（「停止」按钮用） */
    @JavascriptInterface
    fun shellCancel(jobId: String): String {
        return try {
            JSONObject().put("ok", true).put("killed", TerminalEnv.killProcess(jobId)).toString()
        } catch (e: Exception) {
            err(e.message ?: "shellCancel 失败")
        }
    }

    // ---------- 更新包下载 / 安装（v0.44） ----------

    /**
     * 流式下载到文件。
     *
     * 为什么不用现成的 `httpGet`：那个把整个 body 读成**字符串**，
     * 33MB 的 APK 会被 UTF-8 解码搅烂，而且一次性全进内存。
     * 这里边下边写；先写 `.part`，**校验通过才改名**——
     * 否则半截包会留在目录里，用户点开就是一个装不上的坏文件。
     *
     * 进度节流到 200ms 一次：文件是 64KB 一块读的，不节流会把 WebView 刷爆。
     */
    @JavascriptInterface
    fun httpDownload(reqId: String, url: String, destPath: String, expectBytes: Long) {
        executor.execute {
            val dest = File(destPath)
            val part = File(destPath + ".part")
            val result = JSONObject()
            try {
                dest.parentFile?.mkdirs()
                if (part.exists()) part.delete()
                val client = httpClient.newBuilder()
                    .connectTimeout(20, TimeUnit.SECONDS)
                    .readTimeout(300, TimeUnit.SECONDS)
                    .followRedirects(true)
                    .build()
                val call = client.newCall(
                    Request.Builder().url(url).header("User-Agent", "vci-mobileide").build())
                dlCalls[reqId] = call
                try {
                    call.execute().use { resp ->
                        if (!resp.isSuccessful) {
                            result.put("ok", false).put("msg", "HTTP ${resp.code}")
                        } else {
                            // 这个 OkHttp 版本的 resp.body 是 ResponseBody?，不给 ?: 会编译不过
                            val body = resp.body ?: throw IOException("空响应体")
                            val total = body.contentLength()
                            var read = 0L
                            var lastAt = 0L
                            body.byteStream().use { input ->
                                FileOutputStream(part).use { out ->
                                    val buf = ByteArray(64 * 1024)
                                    while (true) {
                                        val n = input.read(buf)
                                        if (n < 0) break
                                        out.write(buf, 0, n)
                                        read += n
                                        val now = System.currentTimeMillis()
                                        if (now - lastAt >= 200) {
                                            lastAt = now
                                            callbackJs("window.__dlProgress", reqId,
                                                JSONObject().put("done", read).put("total", total))
                                        }
                                    }
                                }
                            }
                            if (expectBytes > 0 && read != expectBytes) {
                                part.delete()
                                result.put("ok", false)
                                    .put("msg", "大小不符：下了 $read 字节，应为 $expectBytes（已丢弃）")
                            } else {
                                if (dest.exists()) dest.delete()
                                if (!part.renameTo(dest)) throw IOException("改名失败：$destPath")
                                result.put("ok", true).put("path", dest.absolutePath).put("bytes", read)
                            }
                        }
                    }
                } finally {
                    dlCalls.remove(reqId)
                }
            } catch (e: Exception) {
                try { if (part.exists()) part.delete() } catch (_: Exception) {}
                result.put("ok", false).put("msg", e.message ?: "下载失败")
            }
            callbackJs("window.__dlDone", reqId, result)
        }
    }

    /** 立即取消在途下载（「取消下载」按钮用） */
    @JavascriptInterface
    fun downloadCancel(reqId: String): String {
        return try {
            val c = dlCalls.remove(reqId)
            c?.cancel()
            JSONObject().put("ok", true).put("found", c != null).toString()
        } catch (e: Exception) {
            err(e.message ?: "downloadCancel 失败")
        }
    }

    /**
     * 安装已下载的 APK（走 FileProvider 授权 URI，`file://` 在 API 24+ 会被拦）。
     *
     * 两个前置：
     *  ① 目标必须在工作区内（`resolveSafe`）——不给任意路径开口子；
     *  ② 要有 `REQUEST_INSTALL_PACKAGES`，且用户在系统里给本 App 开过一次
     *     「安装未知应用」。没开就直接把那个开关页拉起来，开完回来再点一次。
     */
    @JavascriptInterface
    fun installApk(path: String): String {
        return try {
            val f = resolveSafe(path)
            if (!f.exists() || !f.isFile) return err("文件不存在：$path")
            if (f.length() < 1024 * 1024) return err("文件太小，不像 APK（${f.length()} 字节）：$path")
            if (!context.packageManager.canRequestPackageInstalls()) {
                val go = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:" + context.packageName))
                go.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                context.startActivity(go)
                return JSONObject().put("ok", false).put("needPermission", true)
                    .put("msg", "请先打开「允许安装未知应用」，然后回来再点一次安装").toString()
            }
            val uri = androidx.core.content.FileProvider.getUriForFile(
                context, context.packageName + ".fileprovider", f)
            val go = Intent(Intent.ACTION_VIEW)
                .setDataAndType(uri, "application/vnd.android.package-archive")
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            context.startActivity(go)
            ok()
        } catch (e: Exception) {
            err(e.message ?: "安装失败")
        }
    }

    // ---------- Shell（内置 Linux 环境直接执行） ----------

    /**
     * 在 App 内置的 Linux 环境中执行命令（不依赖外部 Termux、不需要任何权限）。
     * 输出写入 .vci-jobs/<id>/out.log，执行完回调 JS。
     */
    @JavascriptInterface
    fun shellRun(jobId: String, workdir: String, command: String, timeoutSec: Int) {
        executor.execute {
            try {
                if (!TerminalEnv.isInstalled()) {
                    callbackJs("window.__shellDone", jobId, JSONObject().apply {
                        put("exit", -1)
                        put("stdout", "")
                        put("stderr", "终端环境未安装。点顶部黄色提示条中的「立即安装」，或到 ⚙ 设置里安装（内置离线安装包，无需联网）。")
                    })
                    return@execute
                }

                val jobDir = File(jobsDir, jobId)
                jobDir.mkdirs()
                val outFile = File(jobDir, "out.log")
                outFile.delete()

                val wd = try { resolveSafe(workdir) } catch (e: Exception) { workspaceRoot }
                val exitCode = TerminalEnv.exec(wd, command, outFile, timeoutSec, key = jobId)

                // 顺手清理老 job 目录：保留最近 30 个，防止 .vci-jobs 无限堆积
                try {
                    jobsDir.listFiles()?.filter { it.isDirectory }
                        ?.sortedByDescending { it.lastModified() }
                        ?.drop(30)
                        ?.forEach { it.deleteRecursively() }
                } catch (e: Exception) { /* 清理失败不影响主流程 */ }

                val stdout = if (outFile.isFile) outFile.readText(Charsets.UTF_8) else ""
                val result = if (exitCode != null) {
                    JSONObject().put("exit", exitCode).put("stdout", stdout).put("stderr", "")
                } else {
                    JSONObject().put("exit", -2).put("stdout", stdout)
                        .put("stderr", "执行超时(${timeoutSec}s)，进程已终止。输出已保存在 ${outFile.absolutePath}")
                }
                callbackJs("window.__shellDone", jobId, result)
            } catch (e: Exception) {
                callbackJs("window.__shellDone", jobId, JSONObject().apply {
                    put("exit", -1).put("stdout", "").put("stderr", e.message ?: "shell 执行失败")
                })
            }
        }
    }

    // ---------- 工具 ----------

    private fun callbackJs(func: String, id: String, data: JSONObject) {
        val js = "$func(${JSONObject.quote(id)}, ${data})"
        webView.post { webView.evaluateJavascript(js, null) }
    }

    private fun ok() = JSONObject().put("ok", true).toString()
    private fun err(msg: String) = JSONObject().put("ok", false).put("error", msg).toString()
}
