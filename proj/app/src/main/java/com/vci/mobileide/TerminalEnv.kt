package com.vci.mobileide

import android.content.Context
import android.os.Build
import android.system.Os
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.TimeUnit

/**
 * 内置 Linux 终端环境（Termux bootstrap）。
 * - 环境位于应用私有目录 files/usr（$PREFIX），无需任何权限、无需外部 App。
 * - targetSdk 28 下可从私有目录 exec 二进制（Android 10+ 对 targetSdk≥29 禁止）。
 */
object TerminalEnv {

    private lateinit var prefixDir: File
    private lateinit var homeDir: File
    private var appContext: Context? = null

    /** 环境组件标记（v8：安装期固化 proot loader 修复——探针也注入 PROOT_LOADER + 部署 wrapper/profile.d；v7：vci-pkg 兜底 CA 证书 env；v6：b13 修 deb 绝对布局解包嵌套 bug + 清遗留；v5：b12 索引 404 回退；v4：b11 按架构部署；v3：b5 vci-pkg 转正；v2：b4 二进制安全 patch） */
    private const val PATCH_MARK = ".env_v8"

    /** GitHub releases API：查最新 bootstrap 资产地址（自选代际免维护） */
    private const val BOOTSTRAP_API = "https://api.github.com/repos/termux/termux-packages/releases?per_page=5"
    /** API 失败时的兜底地址前缀（2026.08.16 代际），后接 <arch>.zip */
    private const val FALLBACK_BOOT_URL_PREFIX =
        "https://github.com/termux/termux-packages/releases/download/bootstrap-2026.08.16-r1%2Bapt.android-7/bootstrap-"

    /**
     * GitHub 加速镜像前缀（实测均返回 200）。直连 github.com 在国内多数网络下 TCP 能连、
     * TLS 收不到字节（12s 超时），这正是 x86_64 设备（MuMu 等模拟器）装不上终端环境的根因。
     * 用法：前缀 + 原始 github URL。
     */
    private val GH_MIRRORS = listOf(
        "https://ghfast.top/",
        "https://gh-proxy.com/",
        "https://ghproxy.net/",
    )

    /** 按顺序给出候选下载地址：直连优先，再逐个走镜像（含兜底 URLs） */
    private fun bootstrapCandidates(arch: String): List<String> {
        val fallback = FALLBACK_BOOT_URL_PREFIX + arch + ".zip"
        val direct = queryLatestBootstrapUrl(arch) ?: fallback
        val out = mutableListOf<String>()
        out.add(direct)
        GH_MIRRORS.forEach { m -> out.add(m + direct) }
        if (!out.contains(fallback)) {
            out.add(fallback)
            GH_MIRRORS.forEach { m -> out.add(m + fallback) }
        }
        return out.distinct()
    }

    @Volatile
    var installing = false
        private set

    fun init(context: Context) {
        prefixDir = File(context.filesDir, "usr")
        homeDir = File(context.filesDir, "home")
        appContext = context.applicationContext
        if (!isInstalled()) return
        val ctx = appContext
        Thread {
            try {
                if (!isHealthy()) {
                    // 环境已损坏（如被 b3 的文本 patch 改坏了 bash/.so）：
                    // 删除安装标记 → 前端黄条自动提示「立即安装」，用户点一下即全新重装
                    File(prefixDir, ".install_ok").delete()
                    return@Thread
                }
                // 环境健康但组件不是最新（老版本标记）→ 后台静默补做（安全 patch + 部署 vci-pkg/pkg）
                if (!File(prefixDir, PATCH_MARK).isFile) {
                    patchTermuxPaths()
                    if (ctx != null) deployScripts(ctx)
                    File(prefixDir, PATCH_MARK).writeText("ok", Charsets.UTF_8)
                }
                // 每次启动体检一次 proot loader 修复：pkg install proot 会覆盖 wrapper，这里自动补回
                ensureProotLoaderFix()
            } catch (e: Exception) { /* 下次启动再试 */ }
        }.start()
    }

    /**
     * 环境健康检测：实跑 `bash -c "echo ok"`（3 秒超时）。
     * bash 或其依赖的 .so 损坏时跑不通 → 判定损坏，触发重装引导。
     */
    fun isHealthy(): Boolean {
        if (!::prefixDir.isInitialized) return false
        val bash = File(prefixDir, "bin/bash")
        if (!bash.isFile) return false
        return try {
            val pb = ProcessBuilder(bash.absolutePath, "-c", "echo vci_health_ok")
            val env = pb.environment()
            env["PREFIX"] = prefixDir.absolutePath
            env["HOME"] = homeDir.absolutePath
            env["PATH"] = "${prefixDir.absolutePath}/bin:/system/bin"
            env["LD_LIBRARY_PATH"] = "${prefixDir.absolutePath}/lib"
            env["TMPDIR"] = "${prefixDir.absolutePath}/tmp"
            val proc = pb.redirectErrorStream(true).start()
            if (!proc.waitFor(3, TimeUnit.SECONDS)) {
                proc.destroyForcibly()
                false
            } else proc.exitValue() == 0
        } catch (e: Exception) { false }
    }

    fun isInstalled(): Boolean = ::prefixDir.isInitialized
        && File(prefixDir, "bin/bash").isFile
        && File(prefixDir, ".install_ok").isFile

    fun prefixPath(): String = prefixDir.absolutePath

    // ---------- 路径修复：Termux bootstrap 写死 /data/data/com.termux/files/usr ----------

    /**
     * 全量文本 patch：把 bin/、etc/、lib/ 下所有脚本/配置里硬编码的旧 Termux 路径，
     * 替换为实际的 $PREFIX。这是 apt/pkg/termux-* 能正常工作的前提。
     *
     * b4 修复：必须先判定二进制文件并跳过（b3 用纯文本读写改坏了 bash 和 .so，导致 shell 瘫痪）。
     */
    private fun patchTermuxPaths() {
        val badOld = "/data/data/com.termux/files/usr"
        val actual = prefixDir.absolutePath
        if (badOld == actual) return // 不可能发生，但防死循环

        val patchableDirs = arrayOf("bin", "etc", "lib")
        for (d in patchableDirs) {
            val dir = File(prefixDir, d)
            if (!dir.isDirectory) continue
            dir.walkTopDown().filter { it.isFile }.forEach { f ->
                if (f.length() > 5 * 1024 * 1024) return@forEach // 跳过 >5MB
                if (isBinaryFile(f)) return@forEach             // 跳过 ELF/.so/图片等一切二进制
                try {
                    val text = f.readText(Charsets.UTF_8)
                    if (!text.contains(badOld)) return@forEach
                    val fixed = text.replace(badOld, actual)
                    f.writeText(fixed, Charsets.UTF_8)
                } catch (e: Exception) { /* 读取失败跳过 */ }
            }
        }
    }

    /**
     * 判定文件是否为二进制（两道保险）：
     *  1) 前 4 字节是 ELF 魔数 \x7fELF → 二进制
     *  2) 前 8KB 内含 NUL(0x00) 字节     → 二进制（文本文件不会含 NUL）
     * 读不出内容时按二进制处理（宁可不 patch，不可改坏）。
     */
    private fun isBinaryFile(f: File): Boolean {
        return try {
            val buf = ByteArray(8192)
            val n = f.inputStream().use { it.read(buf) }
            if (n <= 0) return false
            if (n >= 4 && buf[0] == 0x7f.toByte() && buf[1] == 'E'.code.toByte()
                && buf[2] == 'L'.code.toByte() && buf[3] == 'F'.code.toByte()) return true
            for (i in 0 until n) if (buf[i] == 0.toByte()) return true
            false
        } catch (e: Exception) { true }
    }

    // ---------- 部署内置脚本（vci-pkg 转正 + pkg shim） ----------

    /** 当前设备的 Termux 架构名（aarch64/x86_64/x86/arm），用于 vci-pkg 索引与 bootstrap 选择 */
    fun termuxArch(): String = when (Build.SUPPORTED_ABIS.firstOrNull()) {
        "x86_64" -> "x86_64"
        "x86" -> "x86"
        "armeabi-v7a", "armeabi" -> "arm"
        else -> "aarch64"
    }

    /** 从 assets 部署文本脚本到 bin/，并替换 __PREFIX__ / __ARCH__ 占位符 */
    private fun deployScript(context: Context, asset: String, outName: String) {
        val out = File(prefixDir, "bin/$outName")
        val body = context.assets.open(asset).bufferedReader(Charsets.UTF_8).use { it.readText() }
            .replace("__PREFIX__", prefixDir.absolutePath)
            .replace("__ARCH__", termuxArch())
        out.writeText(body, Charsets.UTF_8)
        try { Os.chmod(out.absolutePath, 0b111101101) } catch (_: Exception) {}
    }

    private fun deployScripts(context: Context) {
        // vci-pkg 完整包管理器（依赖解析 / 下载 / 解包 / 卸载 / 升级）
        deployScript(context, "vci-pkg.sh", "vci-pkg")
        // pkg 命令兼容入口（替换原 Termux pkg 脚本）
        deployScript(context, "pkg-shim.sh", "pkg")
        // 镜像源配置（默认清华）
        val mirrorFile = File(prefixDir, "etc/vci-pkg-mirror")
        if (!mirrorFile.isFile) {
            mirrorFile.parentFile?.mkdirs()
            mirrorFile.writeText("https://mirrors.tuna.tsinghua.edu.cn/termux/apt/termux-main\n", Charsets.UTF_8)
        }
        // b13 起：清理 b5-b12 解包 bug 的遗留——Termux deb 绝对布局被直接解到 $PREFIX，
        // 文件嵌套在 $PREFIX/data/data/com.termux/...（$PREFIX/data 不可能是合法目录，直接删）；
        // 同期的 installed.db/.list 记录也都指向嵌套路径，一并清空让重装走新逻辑。
        // 仅在污染存在时清记录：无污染的设备（如纯 bootstrap）升级重部署时保留已装清单。
        try {
            val nested = File(prefixDir, "data")
            if (nested.exists()) {
                nested.deleteRecursively()
                File(prefixDir, "var/vci-pkg/installed.db").delete()
                File(prefixDir, "var/vci-pkg/installed").deleteRecursively()
            }
        } catch (_: Exception) {}

        // proot loader 路径修复（wrapper + profile.d）：新装环境天然带修复，用户不必再手动打补丁
        ensureProotLoaderFix()
    }

    /** 供前端查询的包管状态 */
    fun packageManagerStatus(): Map<String, Any> = mapOf(
        "vci_pkg" to File(prefixDir, "bin/vci-pkg").isFile,
        "pkg_shim" to File(prefixDir, "bin/pkg").isFile,
        "index_ready" to File(prefixDir, "var/vci-pkg/Packages").isFile,
        "installed_count" to try {
            File(prefixDir, "var/vci-pkg/installed.db").let { if (it.isFile) it.readLines().count { l -> l.isNotBlank() } else 0 }
        } catch (_: Exception) { 0 }
    )

    // ---------- 安装（从 assets 解压 bootstrap） ----------

    /** 查 GitHub releases 取最新 bootstrap 资产地址；失败返回 null 走兜底 URL */
    private fun queryLatestBootstrapUrl(arch: String): String? {
        return try {
            val client = okhttp3.OkHttpClient.Builder()
                .connectTimeout(15, TimeUnit.SECONDS)
                .readTimeout(20, TimeUnit.SECONDS)
                .build()
            val req = okhttp3.Request.Builder()
                .url(BOOTSTRAP_API)
                .header("User-Agent", "vci-mobileide")
                .build()
            client.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) return null
                val arr = org.json.JSONArray(resp.body?.string() ?: return null)
                for (i in 0 until arr.length()) {
                    val rel = arr.getJSONObject(i)
                    val tag = rel.optString("tag_name", "")
                    if (!tag.startsWith("bootstrap-") || !tag.contains("apt.android-7")) continue
                    val assets = rel.optJSONArray("assets") ?: continue
                    for (j in 0 until assets.length()) {
                        val a = assets.getJSONObject(j)
                        if (a.optString("name") == "bootstrap-$arch.zip") {
                            return a.optString("browser_download_url").ifBlank { null }
                        }
                    }
                }
                null
            }
        } catch (e: Exception) { null }
    }

    /** 下载文件并回报进度（每 4MB 一次）；成功 true */
    private fun downloadFile(url: String, dest: File, onProgress: (String) -> Unit): Boolean {
        return try {
            val client = okhttp3.OkHttpClient.Builder()
                .connectTimeout(20, TimeUnit.SECONDS)
                .readTimeout(120, TimeUnit.SECONDS)
                .followRedirects(true)
                .build()
            val req = okhttp3.Request.Builder().url(url).header("User-Agent", "vci-mobileide").build()
            client.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) return false
                val body = resp.body ?: return false
                val total = body.contentLength()
                body.byteStream().use { input ->
                    FileOutputStream(dest).use { output ->
                        val buf = ByteArray(64 * 1024)
                        var read = 0L
                        var lastReport = 0L
                        while (true) {
                            val n = input.read(buf)
                            if (n < 0) break
                            output.write(buf, 0, n)
                            read += n
                            if (total > 0 && read - lastReport > 4 * 1024 * 1024) {
                                lastReport = read
                                onProgress("下载环境包… ${read / 1048576}MB / ${total / 1048576}MB")
                            }
                        }
                    }
                }
                true
            }
        } catch (e: Exception) { false }
    }

    fun install(context: Context, onProgress: (String) -> Unit): Pair<Boolean, String> {
        if (installing) return false to "安装正在进行中，请稍候"
        installing = true
        try {
            onProgress("清理旧环境…")
            if (prefixDir.exists()) prefixDir.deleteRecursively()
            prefixDir.mkdirs()
            homeDir.mkdirs()
            File(prefixDir, "tmp").mkdirs()

            // 先复制到缓存文件：ZipFile（随机访问）才能读到 zip 中央目录里的 unix 权限位，
            // 流式 ZipArchiveInputStream 遍历条目时权限位不可用（这是上一版 bash 无执行权的原因）
            onProgress("准备环境包…")
            val arch = termuxArch()
            val tmpZip = File(context.cacheDir, "bootstrap-work.zip")
            if (arch == "aarch64") {
                onProgress("读取内置安装包…")
                context.assets.open("bootstrap-aarch64.zip").use { input ->
                    tmpZip.outputStream().use { output -> input.copyTo(output) }
                }
            } else {
                // x86_64 等宿主（MuMu/模拟器/PC）：内置 aarch64 在翻译层下段错误（实测 exit=139），
                // 必须下载对应架构的原生 bootstrap，首次安装需联网
                onProgress("当前设备 CPU 为 $arch（内置包是 aarch64，不能在此运行）")
                onProgress("下载 $arch 终端环境（约 35MB，仅首次需联网）…")
                // 直连 github.com 在国内常被阻断 → 依次尝试直连与国内镜像
                var ok = false
                val cands = bootstrapCandidates(arch)
                for ((i, u) in cands.withIndex()) {
                    if (i > 0) onProgress("直连/镜像第 $i 个失败，换下一个（${i + 1}/${cands.size}）…")
                    if (downloadFile(u, tmpZip, onProgress)) { ok = true; break }
                }
                if (!ok) {
                    return false to "环境包下载失败：已尝试直连与 ${GH_MIRRORS.size} 个国内镜像均不可用（约 35MB），请检查网络后重试"
                }
            }

            var fileCount = 0
            val pendingSymlinks = mutableListOf<Pair<String, String>>() // target to linkpath

            onProgress("解压终端环境（约 30MB，首次较慢）…")
            org.apache.commons.compress.archivers.zip.ZipFile(tmpZip).use { zf ->
                val entries = zf.entries
                while (entries.hasMoreElements()) {
                    val entry = entries.nextElement()
                    val name = entry.name.removePrefix("./").trimEnd('/')
                    if (name.isEmpty()) continue
                    val outFile = File(prefixDir, name)
                    when {
                        entry.isDirectory -> outFile.mkdirs()
                        entry.isUnixSymlink -> {
                            val target = zf.getInputStream(entry).use { it.readBytes().toString(Charsets.UTF_8) }
                            outFile.parentFile?.mkdirs()
                            outFile.delete()
                            try { Os.symlink(target, outFile.absolutePath) } catch (e: Exception) {}
                        }
                        name == "SYMLINKS.txt" -> {
                            // 老格式：逐行 "target←linkpath"（U+2190）
                            val content = zf.getInputStream(entry).use { it.readBytes().toString(Charsets.UTF_8) }
                            content.lineSequence().forEach { line ->
                                val parts = line.split("←")
                                if (parts.size == 2) pendingSymlinks.add(parts[0] to parts[1])
                            }
                        }
                        else -> {
                            outFile.parentFile?.mkdirs()
                            zf.getInputStream(entry).use { input ->
                                FileOutputStream(outFile).use { fos -> input.copyTo(fos) }
                            }
                            // 优先用 zip 内权限位；bin/lib 下的可执行文件强制 0755 兜底
                            val zipMode = entry.unixMode and 0b111111111 // 0777
                            val mode = when {
                                zipMode != 0 -> zipMode
                                name.startsWith("bin/") || name.startsWith("lib/") -> 0b111101101 // 0755
                                else -> 0b110110000 // 0660
                            }
                            try { Os.chmod(outFile.absolutePath, mode) } catch (e: Exception) {}
                            fileCount++
                            if (fileCount % 500 == 0) onProgress("解压中… $fileCount 个文件")
                        }
                    }
                }
            }
            tmpZip.delete()

            // 应用 SYMLINKS.txt 里的链接（老格式）
            for ((target, link) in pendingSymlinks) {
                val linkFile = File(prefixDir, link)
                linkFile.parentFile?.mkdirs()
                linkFile.delete()
                try { Os.symlink(target, linkFile.absolutePath) } catch (e: Exception) {}
            }

            // 双重保险：bin 与动态链接器必须可执行
            File(prefixDir, "bin").listFiles()?.forEach {
                try { Os.chmod(it.absolutePath, 0b111101101) } catch (e: Exception) {}
            }
            File(prefixDir, "lib").listFiles()?.forEach {
                if (it.name.startsWith("ld-") || it.name.endsWith(".so")) {
                    try { Os.chmod(it.absolutePath, 0b111101101) } catch (e: Exception) {}
                }
            }

            onProgress("配置国内软件源…")
            // apt 源：清华镜像优先，官方源兜底
            File(prefixDir, "etc/apt/sources.list").writeText(
                "deb https://mirrors.tuna.tsinghua.edu.cn/termux/apt/termux-main stable main\n" +
                "deb https://packages.termux.dev/apt/termux-main stable main\n", Charsets.UTF_8)

            // 根治：patch 所有写死旧 Termux 包名路径的脚本（实机 bug：apt/pkg 因此全坏）
            onProgress("修复环境路径（文本脚本 patch）…")
            patchTermuxPaths()
            // 部署 vci-pkg 包管理器与 pkg 入口（apt 替代品，不依赖硬编码路径）
            onProgress("部署内置包管理器 vci-pkg…")
            deployScripts(context)
            File(prefixDir, PATCH_MARK).writeText("ok", Charsets.UTF_8)

            // 安装完成标记（安装被中断时不会有此文件，isInstalled 会判定未安装并提示重装）
            File(prefixDir, ".install_ok").writeText("ok", Charsets.UTF_8)

            onProgress("完成")
            return if (isInstalled()) true to "终端环境安装完成（$fileCount 个文件）"
                   else false to "解压完成但未找到 bin/bash，安装包可能损坏"
        } catch (e: Exception) {
            return false to "安装失败: ${e.message}"
        } finally {
            installing = false
        }
    }

    // ---------- proot 实验模式（设置页开关，默认关） ----------
    // 原理：自建虚拟根 rootfs，把 $PREFIX 绑定到 Termux 二进制硬编码的
    // /data/data/com.termux/files/usr，让 apt/dpkg 以为自己在 Termux 里。
    // 所有挂载点父链在 rootfs 里预先建好 → 不需要 glue（proot 的 glue 在部分机型有 bug）。
    // 默认走 vci-pkg 直连；此模式仅供高级用户在设置里手动开启。

    private const val TERMUX_PREFIX = "/data/data/com.termux/files/usr"
    private const val TERMUX_HOME = "/data/data/com.termux/files/home"

    fun prootMode(): Boolean = try {
        appContext?.getSharedPreferences("vci", Context.MODE_PRIVATE)
            ?.getBoolean("proot_mode", false) == true
    } catch (e: Exception) { false }

    fun setProotMode(on: Boolean) {
        try {
            appContext?.getSharedPreferences("vci", Context.MODE_PRIVATE)
                ?.edit()?.putBoolean("proot_mode", on)?.apply()
            if (on) prootProbeDone = false   // 重新开启时重新探针
        } catch (e: Exception) { /* 忽略 */ }
    }

    fun prootInstalled(): Boolean = ::prefixDir.isInitialized && File(prefixDir, "bin/proot").isFile

    @Volatile private var prootProbeDone = false
    @Volatile private var prootProbeOk = false

    /**
     * proot loader 路径修复（免重编译）：Termux 版 proot 是 unbundled 构建，
     * loader 路径编译期被硬编码为 /data/data/com.termux/files/usr/libexec/proot/loader
     * （PROOT_UNBUNDLE_LOADER 宏），在 VCI 私有目录下读不到 → execve 拦截时 SIGSEGV。
     * 源码实证（termux/proot src/execve/enter.c get_loader_path）：
     *     return getenv("PROOT_LOADER") ?: PROOT_UNBUNDLE_LOADER "/loader";
     * 环境变量优先于硬编码路径，指向 VCI 自己的 loader 即可。loader 由 proot 宿主进程
     * 读取，必须用 host 侧真实路径（不能用访客视角的 TERMUX_PREFIX）。
     */
    private fun injectProotLoaderEnv(env: MutableMap<String, String>) {
        val ldr = File(prefixDir, "libexec/proot/loader")
        if (ldr.isFile) env["PROOT_LOADER"] = ldr.absolutePath
        val ldr32 = File(prefixDir, "libexec/proot/loader32")
        if (ldr32.isFile) {
            env["PROOT_LOADER_32"] = ldr32.absolutePath
            env["PROOT_LOADER32"] = ldr32.absolutePath   // 两种命名都写上，不同构建读的变量名不一致
        }
    }

    private const val PROOT_WRAP_MARK = "vci-proot-loader-wrapper"

    /**
     * 把 proot 的 loader 修复固化进环境（让"新装的包天然没有这个问题"）。
     *
     * 背景：Termux 版 proot 是 unbundled 构建，loader 路径编译期写死成
     * /data/data/com.termux/files/usr/libexec/proot/loader；本项目把环境装在私有目录，
     * proot 读不到 loader → execve ENOENT / 段错误。App 自己 exec proot 时靠
     * injectProotLoaderEnv 注入了变量，但**用户在终端里手动敲 proot、或脚本调用** 时没有环境变量，
     * 于是表现为"proot 单跑就崩"。
     *
     * 这里做两件幂等的事：
     *  1) 写 etc/profile.d/vci-proot-loader.sh —— 登录 shell 自动导出正确路径。
     *     pkg 重装覆盖了 wrapper 也能兜住（环境变量优先级高于硬编码）。
     *  2) 给 bin/proot 套 wrapper（原件备份到 libexec/proot/proot.real）—— 非交互调用也生效。
     *     若发现是 pkg 新装的真实二进制（ELF 且无我们的标记），自动重新备份并套上。
     */
    fun ensureProotLoaderFix() {
        if (!::prefixDir.isInitialized) return
        try {
            val prefix = prefixDir.absolutePath
            val termuxPrefix = TERMUX_PREFIX
            val ldr = "$prefix/libexec/proot/loader"
            val ldr32 = "$prefix/libexec/proot/loader32"
            val tmp = "$prefix/tmp"

            // 1) profile.d 导出（每次覆盖，保证内容最新）
            val profDir = File(prefixDir, "etc/profile.d")
            profDir.mkdirs()
            File(profDir, "vci-proot-loader.sh").writeText(
                "# $PROOT_WRAP_MARK —— proot loader 路径修复（勿删）\n" +
                "# Termux 版 proot 的 loader 路径编译期写死为 $termuxPrefix/libexec/proot/loader，\n" +
                "# 本项目环境在私有目录下，proot 读不到 loader 会 ENOENT/SIGSEGV。\n" +
                "# 环境变量优先于硬编码路径，且 loader 由 proot 宿主进程读取，必须给 host 侧真实路径。\n" +
                "[ -f \"$ldr\" ] && export PROOT_LOADER=\"$ldr\"\n" +
                "[ -f \"$ldr32\" ] && export PROOT_LOADER_32=\"$ldr32\" && export PROOT_LOADER32=\"$ldr32\"\n" +
                "export PROOT_TMP_DIR=\"\${PROOT_TMP_DIR:-$tmp}\"\n",
                Charsets.UTF_8)

            // 2) bin/proot wrapper
            val real = File(prefixDir, "bin/proot")
            if (!real.isFile) return          // proot 还没装：不能先放 wrapper，否则 prootInstalled() 会误判已装

            val backup = File(prefixDir, "libexec/proot/proot.real")
            backup.parentFile?.mkdirs()
            // 自愈：备份件必须可执行。Kotlin 的 File.copyTo 不保留执行位，
            // 曾因此让 proot.real 无法 exec → wrapper 报 "can't execute: Permission denied"（退码 126）。
            if (backup.isFile && !backup.canExecute()) backup.setExecutable(true, false)

            val magic = ByteArray(4)
            val n = real.inputStream().use { it.read(magic) }
            val isElf = n >= 4 && magic[0] == 0x7f.toByte() && magic[1] == 'E'.code.toByte() &&
                magic[2] == 'L'.code.toByte() && magic[3] == 'F'.code.toByte()
            if (!isElf) {
                val head = try { real.readText(Charsets.UTF_8).take(800) } catch (e: Exception) { "" }
                if (head.contains(PROOT_WRAP_MARK)) return   // 已经是我们的 wrapper，无需重做
            }

            if (isElf && !backup.isFile) {
                real.copyTo(backup, overwrite = true)
                backup.setExecutable(true, false)   // copyTo 不保留权限位，必须显式补回
            }
            if (!backup.isFile) return        // 没有可用原件，不动它（避免把 wrapper 当原件覆盖）

            // shebang 用 /system/bin/sh：host 视图与 proot 访客视图（/system 已 bind）里都存在，
            // 用 Termux 路径当 shebang 在 host 视图下会找不到解释器。
            real.writeText(
                "#!/system/bin/sh\n" +
                "# $PROOT_WRAP_MARK\n" +
                "# 补上 proot 自己找不到的 loader 路径，再转交真实二进制。原件：libexec/proot/proot.real\n" +
                "VCI_HOST=\"$prefix\"\n" +
                "VCI_GUEST=\"$termuxPrefix\"\n" +
                "if [ -x \"\$VCI_GUEST/libexec/proot/proot.real\" ]; then\n" +
                "  VCI_REAL=\"\$VCI_GUEST/libexec/proot/proot.real\"\n" +
                "else\n" +
                "  VCI_REAL=\"\$VCI_HOST/libexec/proot/proot.real\"\n" +
                "fi\n" +
                "[ -f \"\$VCI_HOST/libexec/proot/loader\" ] && export PROOT_LOADER=\"\$VCI_HOST/libexec/proot/loader\"\n" +
                "[ -f \"\$VCI_HOST/libexec/proot/loader32\" ] && export PROOT_LOADER_32=\"\$VCI_HOST/libexec/proot/loader32\"\n" +
                "[ -f \"\$VCI_HOST/libexec/proot/loader32\" ] && export PROOT_LOADER32=\"\$VCI_HOST/libexec/proot/loader32\"\n" +
                "export PROOT_TMP_DIR=\"\${PROOT_TMP_DIR:-\$VCI_HOST/tmp}\"\n" +
                "exec \"\$VCI_REAL\" \"\$@\"\n",
                Charsets.UTF_8)
            real.setExecutable(true, false)
        } catch (e: Exception) { /* 修复失败不影响主流程；下次启动再试 */ }
    }

    /** 已打开的 USB 设备 fd（JsBridge.usbOpen 设置）：exec 时注入 VCI_USB_FD / VCI_USB_DEV。
     *  usbfs fd 非 CLOEXEC，fork 出的 shell 子进程自然继承，工具经 /proc/self/fd/<fd> 访问。 */
    @Volatile
    var usbFdForExec: Int = -1

    /**
     * proot 会话探针：每进程首次启用时实跑 `bash -c true`。
     * 启动即崩溃（段错误/不兼容）则自动关开关并整会话回退直连——
     * 防止小白开了开关后每条命令都 139 的"环境全瘫"假象。
     */
    private fun prootUsable(): Boolean {
        if (!prootInstalled()) return false
        if (prootProbeDone) return prootProbeOk
        synchronized(this) {
            if (prootProbeDone) return prootProbeOk
            prootProbeOk = try {
                val pb = ProcessBuilder(*buildProotCmd(homeDir, "true"))
                val env = pb.environment()
                env["LD_LIBRARY_PATH"] = "${prefixDir.absolutePath}/lib"
                env["PROOT_TMP_DIR"] = File(prefixDir, "tmp").absolutePath
                env["HOME"] = TERMUX_HOME
                // 关键修复：探针以前没注入 loader 路径 → proot 去读编译期写死的 Termux 路径、
                // 读不到就 ENOENT/崩溃 → 探针必失败 → 开关被自动弹回（用户看到"开不起来"）。
                // 真正执行命令的 exec() 路径一直有注入，唯独探针漏了，这里补齐。
                injectProotLoaderEnv(env)
                val proc = pb.redirectErrorStream(true).start()
                if (!proc.waitFor(10, TimeUnit.SECONDS)) { proc.destroyForcibly(); false }
                else proc.exitValue() == 0
            } catch (e: Exception) { false }
            prootProbeDone = true
            if (!prootProbeOk) setProotMode(false)   // 崩溃 → 自动关开关
        }
        return prootProbeOk
    }

    /**
     * proot 下是否伪装 root（uid=0）。**默认关**，这是实测结论：
     * Termux 版 apt/dpkg 拒绝以 root 运行，一开 -0 就报
     * "Ability to run this command as root has been disabled permanently for safety purposes."，
     * 也就是开关的本来目的（恢复 apt/dpkg 生态）会直接失效。
     * 确实需要 uid=0 的场景可以单独打开，但此时 apt/dpkg 不可用。
     */
    fun prootFakeRoot(): Boolean = try {
        appContext?.getSharedPreferences("vci", Context.MODE_PRIVATE)
            ?.getBoolean("proot_fakeroot", false) == true
    } catch (e: Exception) { false }

    fun setProotFakeRoot(on: Boolean) {
        try {
            appContext?.getSharedPreferences("vci", Context.MODE_PRIVATE)
                ?.edit()?.putBoolean("proot_fakeroot", on)?.apply()
            prootProbeDone = false   // 参数变了，重新探针
        } catch (e: Exception) { /* 忽略 */ }
    }

    /** 构造 proot 包装命令；同时在 files/rootfs 下预建全部挂载点（避免触发 glue） */
    private fun buildProotCmd(workdir: File, command: String): Array<String> {
        val rootfs = File(appContext!!.filesDir, "rootfs")
        val prefixHost = prefixDir.absolutePath
        // Termux 视角的 /data/data/com.termux/cache：apt 的 deb 下载/解包目录在它下面
        // （不绑的话 apt install 直接报 "Archives directory .../cache/apt/archives/partial is missing"）
        val cacheHost = File(appContext!!.filesDir, "cache")
        listOf(
            "data/data/com.termux/files/usr",
            "data/data/com.termux/files/home",
            "data/data/com.termux/cache",
            "system", "vendor", "apex", "product",
            "sdcard", "storage/emulated/0",
            "dev", "proc", "tmp", "linkerconfig",
            prefixHost.trimStart('/')        // 宿主私有前缀自身的挂载点（身份绑定用）
        ).forEach { File(rootfs, it).mkdirs() }
        cacheHost.mkdirs()
        File(cacheHost, "apt/archives/partial").mkdirs()

        val args = mutableListOf(
            File(prefixDir, "bin/proot").absolutePath,
            "--link2symlink",
            "-r", rootfs.absolutePath,
            "-b", "$prefixHost:$TERMUX_PREFIX",
            "-b", "${homeDir.absolutePath}:$TERMUX_HOME",
            "-b", "$cacheHost:/data/data/com.termux/cache",
            // 身份绑定：patchTermuxPaths() 会把脚本内的 Termux 路径改写成宿主私有路径
            // （apt-key 的 shebang 就是宿主路径）。访客里没有这条绑定就执行不了该脚本，
            // apt 会报 "Couldn't execute .../bin/apt-key" → 判定源未签名 → 整个源不可用。
            // 把宿主前缀在访客里也映射一份，两种路径写法就都能用了。
            "-b", "$prefixHost:$prefixHost",
            "-b", "/system:/system",
            "-b", "/sdcard:/sdcard",
            "-b", "/storage/emulated/0:/storage/emulated/0",
            "-b", "/dev:/dev",
            "-b", "/proc:/proc"
        )
        if (File("/linkerconfig").isDirectory) args.addAll(listOf("-b", "/linkerconfig:/linkerconfig"))
        if (File("/vendor").isDirectory) args.addAll(listOf("-b", "/vendor:/vendor"))
        if (File("/apex").isDirectory) args.addAll(listOf("-b", "/apex:/apex"))
        if (File("/product").isDirectory) args.addAll(listOf("-b", "/product:/product"))
        if (prootFakeRoot()) args.add(1, "-0")   // 默认不加：见 prootFakeRoot() 的说明
        args.addAll(listOf(
            "-w", if (workdir.isDirectory) workdir.absolutePath else TERMUX_HOME,
            "$TERMUX_PREFIX/bin/bash", "-c", command
        ))
        return args.toTypedArray()
    }

    // ---------- 执行 ----------

    /**
     * 在内置环境中执行命令，输出（stdout+stderr）写入 outFile。
     * 返回退出码；超时返回 null（进程已被强杀）。
     */
    /** 正在运行的外部进程（按调用方给的 key 注册），供「停止」时立即终止，而不是干等到超时 */
    private val runningProcs = java.util.concurrent.ConcurrentHashMap<String, Process>()

    /** 立即终止某个 key 对应的命令；返回是否找到并终止 */
    fun killProcess(key: String): Boolean {
        val p = runningProcs.remove(key) ?: return false
        return try { p.destroy(); true } catch (e: Exception) { false }
    }

    fun exec(workdir: File, command: String, outFile: File, timeoutSec: Int, key: String? = null): Int? {
        // proot 实验模式：开关开了但 proot 未装/探针崩溃时自动回退直连（vci-pkg 永远可用）
        val prootWanted = prootMode()
        val useProot = prootWanted && prootUsable()
        if (prootWanted && !useProot) {
            outFile.appendText("[vci] 提示：proot 模式已开启但 proot 不可用（未安装或启动即崩溃），已自动回退为直连模式并关闭开关。\n")
        }

        // USB 设备 fd 无法经 Java ProcessBuilder 继承（见 wrapUsbFdReopen），命令前包一段重开逻辑
        val cmdFinal = if (usbFdForExec >= 0) wrapUsbFdReopen(command) else command
        val pb = if (useProot) ProcessBuilder(*buildProotCmd(workdir, cmdFinal))
                 else ProcessBuilder(File(prefixDir, "bin/bash").absolutePath, "-c", cmdFinal)
        if (workdir.isDirectory) pb.directory(workdir)

        // proot 模式下访客视角的根是虚拟 rootfs：$PREFIX 出现在 Termux 硬编码路径上。
        // 注意 LD_LIBRARY_PATH 始终用真实路径：proot 进程自身（host 侧）需要它加载 libtalloc；
        // 访客内该路径不存在会被动态链接器跳过，访客二进制走自身 RPATH（Termux 路径，已映射）。
        val pfx = if (useProot) TERMUX_PREFIX else prefixDir.absolutePath
        val env = pb.environment()
        env["PREFIX"] = pfx
        env["HOME"] = if (useProot) TERMUX_HOME else homeDir.absolutePath
        env["PATH"] = "$pfx/bin:/system/bin"
        env["LD_LIBRARY_PATH"] = "${prefixDir.absolutePath}/lib"
        env["LANG"] = "en_US.UTF-8"
        env["TMPDIR"] = "$pfx/tmp"
        if (useProot) {
            env["PROOT_TMP_DIR"] = File(prefixDir, "tmp").absolutePath // proot 自身临时目录（host 视角）
            injectProotLoaderEnv(env) // loader 路径硬编码修复（host 视角真实路径）
        }
        env["PS1"] = "$ "
        env["COLORTERM"] = "truecolor"

        // SSL 证书：curl/git/python 的 HTTPS 硬编码证书路径在 Termux 下读不到，
        // 用环境变量指向 bootstrap 自带的 CA 包（etc/tls/cert.pem），无需 patch 二进制
        val caBundle = "$pfx/etc/tls/cert.pem"
        env["CURL_CA_BUNDLE"] = caBundle
        env["GIT_SSL_CAINFO"] = caBundle
        env["SSL_CERT_FILE"] = caBundle

        // USB 烧录器：已授权打开的设备 fd 随环境变量暴露。
        // 注意：Java ProcessBuilder fork 后 exec 前会主动关闭全部非 0/1/2 的继承 fd
        // （libcore ProcessImpl 行为，与 CLOEXEC 标志无关，usbOpen 里清标志也救不回），
        // 所以真正的"继承"靠 wrapUsbFdReopen：子 shell 内经 /proc/<宿主pid>/fd/<fd>
        // 重新 open 同一 usbfs 设备拿新 fd，再把下列变量改指到新 fd 号。
        // 宿主 libusb 二进制（strings 实测）只认 TERMUX_USB_FD 这个名字（termux-usb 约定）。
        if (usbFdForExec >= 0) {
            val fdStr = usbFdForExec.toString()
            val devPath = "/proc/self/fd/$fdStr"
            env["VCI_USB_FD"] = fdStr
            env["VCI_USB_DEV"] = devPath
            env["USB_FD"] = fdStr
            env["USB_DEV"] = devPath
            env["TERMUX_USB_FD"] = fdStr
            env["TERMUX_USB_DEV"] = devPath
            env["VCI_USB_OWNER_PID"] = android.os.Process.myPid().toString()
        }

        // 机制级根治：pip 默认 --user，所有 Python 用户包装到 $VCI_SHARED/python，全项目共用
        env["PIP_USER"] = "1"
        env["PIP_DEFAULT_TIMEOUT"] = "120"

        // 共享依赖库（/sdcard 可见）：python 用户包、maven 仓库、pip/npm 缓存全项目共用
        val shared = File(android.os.Environment.getExternalStorageDirectory(), "VCodingProjects/_shared")
        env["VCI_SHARED"] = shared.absolutePath
        env["PYTHONUSERBASE"] = File(shared, "python").absolutePath
        env["PIP_CACHE_DIR"] = File(shared, "cache/pip").absolutePath
        env["NPM_CONFIG_CACHE"] = File(shared, "cache/npm").absolutePath
        env["MAVEN_OPTS"] = "-Dmaven.repo.local=" + File(shared, "m2").absolutePath
        // gradle 缓存留在私有 HOME（AGP 需在其中执行 aapt2 等二进制，/sdcard 无执行权限位）

        pb.redirectErrorStream(true)
        pb.redirectOutput(outFile)

        val proc = pb.start()
        if (key != null) runningProcs[key] = proc
        try {
            val deadline = System.currentTimeMillis() + timeoutSec * 1000L
            while (System.currentTimeMillis() < deadline) {
                if (proc.waitFor(300, TimeUnit.MILLISECONDS)) {
                    return proc.exitValue()
                }
            }
            proc.destroyForcibly()
            proc.waitFor(2, TimeUnit.SECONDS)
            return null
        } finally {
            if (key != null) runningProcs.remove(key)
        }
    }

    /**
     * USB fd "继承"绕行：Java ProcessBuilder 在 fork 后 exec 前会主动关闭所有非 0/1/2 的
     * 继承 fd（libcore ProcessImpl 的固定行为，清 CLOEXEC 标志无效）。
     * 但宿主 app 进程一直持有该 fd（usbConns 保活），子 shell 可以 open
     * /proc/<宿主pid>/fd/<fd> —— /proc/fd 的 open 不做设备节点的路径权限检查，
     * usbfs 的 open 钩子也不查 uid —— 从而拿到一个指向同一设备的本进程新 fd。
     * 拿到后把 TERMUX_USB_FD 等变量改指到新 fd 号，libusb(wrap_sys_device)/openocd 直接用。
     * proot 模式下 /proc 是宿主 /proc 的恒等绑定，同样适用；fd 级 ioctl 不经 proot 翻译。
     */
    private fun wrapUsbFdReopen(command: String): String {
        val pre = """if [ -n "${'$'}TERMUX_USB_FD" ] && [ ! -e "/proc/self/fd/${'$'}TERMUX_USB_FD" ] && [ -n "${'$'}VCI_USB_OWNER_PID" ]; then
  if exec {vci_usb_fd}<>"/proc/${'$'}VCI_USB_OWNER_PID/fd/${'$'}TERMUX_USB_FD" 2>/dev/null; then
    export TERMUX_USB_FD=${'$'}vci_usb_fd VCI_USB_FD=${'$'}vci_usb_fd USB_FD=${'$'}vci_usb_fd
    export TERMUX_USB_DEV=/proc/self/fd/${'$'}vci_usb_fd VCI_USB_DEV=/proc/self/fd/${'$'}vci_usb_fd USB_DEV=/proc/self/fd/${'$'}vci_usb_fd
    echo "[vci] USB 设备 fd 已从宿主进程重开（fd ${'$'}vci_usb_fd）"
  elif [ -n "${'$'}PREFIX" ] && [ ! -e "${'$'}PREFIX/var/.usb-fd-unavailable" ]; then
    # 只提示一次（以前每条命令都刷屏）。Android 在 exec 时关闭子进程继承的 fd，且 ptrace 限制
    # 让我们读不到宿主进程的 /proc/fd，所以 shell 侧拿不到 USB 设备句柄。
    # App 内置的 ST-Link 原生烧录栈不受影响 —— 用不了的是 shell 里的 openocd/dfu-util 这类工具。
    mkdir -p "${'$'}PREFIX/var" 2>/dev/null; : > "${'$'}PREFIX/var/.usb-fd-unavailable" 2>/dev/null
    echo "[vci] 提示：USB 设备句柄无法传给 shell 子进程（Android 限制），shell 里的 openocd/dfu-util 等工具暂不可用；烧录请用 App 内置的 ST-Link 原生栈。"
  fi
fi
"""
        return pre + "\n" + command
    }
}
