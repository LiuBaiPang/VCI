package com.vci.mobileide

import android.content.Context
import android.hardware.usb.UsbConstants
import android.hardware.usb.UsbDeviceConnection
import android.hardware.usb.UsbEndpoint
import android.hardware.usb.UsbManager
import android.util.Log
import org.json.JSONObject
import java.io.File

/**
 * STM32 原生烧录器：ST-Link V2/V2-1/V3 USB 协议 + SWD + STM32F4 flash 寄存器直写。
 *
 * 与 QGC 同一架构路线：协议栈全部在 App 进程内实现（bulkTransfer 直连），
 * fd 不跨进程，不依赖 libusb / proot / 终端环境。
 *
 * 协议参考 pyOCD：pyocd/probe/stlink/{constants,usb,stlink}.py
 * Flash 参考 ST RM0090（STM32F4 FLASH 控制器寄存器规范）。
 */
object Stm32Flasher {

    private const val TAG = "STLINK"

    class StlinkException(msg: String) : Exception(msg)

    // ------- ST-Link 命令码（pyocd constants.py） -------
    private const val CMD_GET_VERSION = 0xf1
    private const val CMD_JTAG = 0xf2
    private const val CMD_DFU = 0xf3
    private const val CMD_SWIM = 0xf4
    private const val CMD_GET_CURRENT_MODE = 0xf5
    private const val CMD_GET_TARGET_VOLTAGE = 0xf7
    private const val CMD_GET_VERSION_EXT = 0xfb
    // GET_CURRENT_MODE 返回值
    private const val MODE_DFU = 0x00
    private const val MODE_JTAG = 0x02
    private const val MODE_SWIM = 0x03
    // 退出各模式的子命令
    private const val DFU_EXIT = 0x07
    private const val SWIM_EXIT = 0x01
    // JTAG 子命令
    private const val J_READMEM32 = 0x07
    private const val J_WRITEMEM32 = 0x08
    private const val J_EXIT = 0x21
    private const val J_ENTER2 = 0x30
    private const val J_NRST = 0x3c
    private const val J_LASTRWSTATUS2 = 0x3e
    /** 老固件（jtag < 15）的读/写状态命令：只返回 2 字节 */
    private const val J_LASTRWSTATUS = 0x3b
    private const val J_SWD_SET_FREQ = 0x43
    private const val J_SET_COM_FREQ = 0x61
    // 参数
    private const val ENTER_SWD = 0xa3
    private const val NRST_LOW = 0x00
    private const val NRST_HIGH = 0x01
    private const val NRST_PULSE = 0x02
    // 状态码
    private const val ST_OK = 0x80

    private const val CMD_SIZE = 16
    private const val MAX_XFER = 6144        // 32 位传输单次上限（字节）
    private const val USB_TIMEOUT = 3000
    private const val MIN_JTAG_VERSION = 24
    /** 命令内 CSW[31:8]（非标准 CSW）从 J32 起支持（pyOCD MIN_JTAG_VERSION_MEM_CSW） */
    private const val MIN_JTAG_VERSION_MEM_CSW = 32

    private val STATUS_NAMES = mapOf(
        0x01 to "未知错误", 0x04 to "JTAG 链上无设备", 0x05 to "未连接目标设备",
        0x06 to "内部错误", 0x07 to "命令等待", 0x08 to "命令错误",
        0x09 to "读取 IDCODE 失败（目标未响应，检查 SWD 接线/供电）",
        0x0a to "对齐错误", 0x0b to "调试供电错误", 0x0c to "写错误", 0x0d to "写校验错误",
        0x10 to "SWD AP WAIT", 0x11 to "SWD AP FAULT", 0x12 to "SWD AP 错误",
        0x14 to "SWD DP WAIT", 0x15 to "SWD DP FAULT（目标可能有读保护）", 0x16 to "SWD DP 错误",
        0x18 to "AP WDATA 错误", 0x19 to "AP STICKY 错误", 0x1d to "BAD AP",
        0x42 to "固件不支持该命令"
    )

    // PID → (OUT 端点, IN 端点)，pyocd usb.py USB_PID_EP_MAP
    private val EP_MAP = mapOf(
        0x3748 to (0x02 to 0x81),  // V2
        0x374a to (0x01 to 0x81), 0x374b to (0x01 to 0x81),
        0x3742 to (0x01 to 0x81), 0x3752 to (0x01 to 0x81),  // V2-1
        0x374e to (0x01 to 0x81), 0x374f to (0x01 to 0x81),
        0x3753 to (0x01 to 0x81), 0x3754 to (0x01 to 0x81),
        0x3755 to (0x01 to 0x81), 0x3757 to (0x01 to 0x81)   // V3
    )

    fun isStlinkDevice(vid: Int, pid: Int): Boolean = vid == 0x0483 && EP_MAP.containsKey(pid)

    /** STM32 系统 bootloader（DFU 模式，BOOT0=1 复位后枚举）。本版本不实现 DFU 烧录，但识别出来才能向用户解释。 */
    fun isStm32DfuDevice(vid: Int, pid: Int): Boolean = vid == 0x0483 && pid == 0xDF11

    /**
     * DBGMCU DEV_ID → 型号名，**仅用于日志与提示**，不做准入判断
     * （表不全时宁可放行，也不要拒绝本来可用的芯片）。
     * 注意：不能由 DEV_ID 反推容量——同一 DEV_ID 覆盖多种容量
     * （0x413 的 F405/407/415/417 有 512KB 也有 1MB；0x419 有 1MB 也有 2MB），
     * 容量只能以 FSIZE 读数为准。
     */
    private val DEV_NAMES = mapOf(
        0x413 to "STM32F405/407/415/417", 0x419 to "STM32F42x/43x",
        0x423 to "STM32F401xB/C", 0x433 to "STM32F401xD/E",
        0x431 to "STM32F411", 0x421 to "STM32F446",
        0x441 to "STM32F412", 0x463 to "STM32F413/423", 0x458 to "STM32F410"
    )
    private fun devName(id: Int): String = DEV_NAMES[id] ?: "未知型号（按 STM32F4 处理）"

    /**
     * 找 ST-Link 的调试 bulk 端点：先按 PID 查 EP_MAP，对不上再退回扫描。
     * 烧录与现场表达式会话**共用**这一份（两处若不一致，会出现"能烧录但开不了监视"这类怪现象）。
     */
    private fun findBulkEndpoints(
        dev: android.hardware.usb.UsbDevice, intf: android.hardware.usb.UsbInterface
    ): Pair<UsbEndpoint, UsbEndpoint>? {
        val eps = EP_MAP[dev.productId]
        var epOut: UsbEndpoint? = null
        var epIn: UsbEndpoint? = null
        for (i in 0 until intf.endpointCount) {
            val e = intf.getEndpoint(i)
            if (e.type != UsbConstants.USB_ENDPOINT_XFER_BULK) continue
            if (eps != null) {
                if (e.address == eps.first) epOut = e
                if (e.address == eps.second) epIn = e
            }
            if (epOut == null && e.direction == UsbConstants.USB_DIR_OUT) epOut = e
            else if (epIn == null && e.direction == UsbConstants.USB_DIR_IN && e.address == 0x81) epIn = e
        }
        return if (epOut != null && epIn != null) Pair(epOut, epIn) else null
    }

    // ================= USB 传输层（对齐 pyocd usb.py） =================

    private class Transport(
        private val conn: UsbDeviceConnection,
        private val epOut: UsbEndpoint,
        private val epIn: UsbEndpoint,
        private val maxPacket: Int
    ) {
        /** 命令(≤16B，补零到16) → 可选数据出 → 可选响应入。返回响应数据。 */
        fun transfer(cmd: ByteArray, writeData: ByteArray? = null, readSize: Int = 0): ByteArray {
            require(cmd.size <= CMD_SIZE) { "命令超过16字节" }
            val packet = ByteArray(CMD_SIZE)
            System.arraycopy(cmd, 0, packet, 0, cmd.size)
            writeFully(packet)
            if (writeData != null) writeFully(writeData)
            return if (readSize > 0) readFully(readSize) else ByteArray(0)
        }

        private fun writeFully(data: ByteArray) {
            var off = 0
            while (off < data.size) {
                val n = conn.bulkTransfer(epOut, data, off, data.size - off, USB_TIMEOUT)
                if (n <= 0) throw StlinkException("USB 写失败（返回值 $n，设备可能被拔出）")
                off += n
            }
        }

        private fun readFully(size: Int): ByteArray {
            // 最小读 max_packet_size（pyocd _read）
            val buf = ByteArray(maxOf(size, maxPacket))
            var off = 0
            while (off < size) {
                val n = conn.bulkTransfer(epIn, buf, off, buf.size - off, USB_TIMEOUT)
                if (n <= 0) throw StlinkException("USB 读超时/失败（已收 $off/$size 字节）")
                off += n
            }
            return buf.copyOf(size)
        }

        /** 打开后清空残留 RX（pyocd _flush_rx） */
        fun flush() {
            val buf = ByteArray(maxPacket)
            var idle = 0
            while (idle < 3) {
                val n = conn.bulkTransfer(epIn, buf, buf.size, 80)
                if (n <= 0) idle++ else idle = 0
            }
        }
    }

    // ================= ST-Link 命令层（对齐 pyocd stlink.py） =================

    private class Stlink(private val t: Transport) {
        var hwVersion = 0; private set
        var jtagVersion = 0; private set
        var versionStr = ""; private set
        /** GETLASTRWSTATUS2(0x3E) 返回 12 字节；老固件用 0x3B 只返回 2 字节（OpenOCD: v2>=j15 || v3） */
        var hasStatus2 = false; private set
        /** 固件是否接管命令里的 CSW[31:8]（v2>=j32 || v3） */
        var supportsCsw = false; private set

        fun enterIdle() {
            val r = t.transfer(byteArrayOf(CMD_GET_CURRENT_MODE.toByte()), readSize = 2)
            when (r[0].toInt() and 0xFF) {
                MODE_DFU -> t.transfer(byteArrayOf(CMD_DFU.toByte(), DFU_EXIT.toByte()))
                MODE_JTAG -> t.transfer(byteArrayOf(CMD_JTAG.toByte(), J_EXIT.toByte()))
                MODE_SWIM -> t.transfer(byteArrayOf(CMD_SWIM.toByte(), SWIM_EXIT.toByte()))
            }
        }

        fun getVersion() {
            val r = t.transfer(byteArrayOf(CMD_GET_VERSION.toByte()), readSize = 6)
            val ver = ((r[0].toInt() and 0xFF) shl 8) or (r[1].toInt() and 0xFF) // BE
            hwVersion = (ver shr 12) and 0xF
            jtagVersion = (ver shr 6) and 0x3F
            val mscV = ver and 0x3F
            if (hwVersion >= 3) {
                val re = t.transfer(byteArrayOf(CMD_GET_VERSION_EXT.toByte()), readSize = 12)
                hwVersion = re[0].toInt() and 0xFF
                jtagVersion = re[2].toInt() and 0xFF
                versionStr = "V${hwVersion}J$jtagVersion"
            } else {
                versionStr = "V${hwVersion}J${jtagVersion}M$mscV"
            }
            // 能力判定：条件取 OpenOCD stlink_usb.c 里 flags 的置位条件
            hasStatus2 = hwVersion >= 3 || jtagVersion >= 15
            supportsCsw = hwVersion >= 3 || jtagVersion >= MIN_JTAG_VERSION_MEM_CSW
            if (jtagVersion == 0) throw StlinkException("该 ST-Link 固件不支持 JTAG/SWD，请升级固件")
            if (hwVersion < 3 && jtagVersion < MIN_JTAG_VERSION)
                throw StlinkException("ST-Link 固件过旧（$versionStr），需 ≥ V2J$MIN_JTAG_VERSION，请用 ST 官方工具升级固件")
        }

        fun targetVoltage(): Double {
            val r = t.transfer(byteArrayOf(CMD_GET_TARGET_VOLTAGE.toByte()), readSize = 8)
            val a0 = le32(r, 0); val a1 = le32(r, 4)
            return if (a0 != 0L) 2 * a1 * 1.2 / a0 else 0.0
        }

        fun setSwdFreq(hz: Int) {
            if (hwVersion >= 3) {
                val cmd = byteArrayOf(CMD_JTAG.toByte(), J_SET_COM_FREQ.toByte(), 0, 0) + le32bytes((hz / 1000).toLong())
                checkStatus(t.transfer(cmd, readSize = 8), "设置 SWD 频率(0x61)")
            } else {
                // SWD_FREQ_MAP：1.8MHz→1（默认），低于则依次降档
                val delay = when {
                    hz >= 4600000 -> 0; hz >= 1800000 -> 1; hz >= 1200000 -> 2
                    hz >= 950000 -> 3; hz >= 650000 -> 5; hz >= 480000 -> 7
                    hz >= 400000 -> 9; hz >= 360000 -> 10; hz >= 240000 -> 15
                    hz >= 150000 -> 25; hz >= 125000 -> 31; else -> 40
                }
                // 频率码是 16 位小端（OpenOCD set_swdclk 用 h_u16_to_le），低字节是档位、高字节为 0
                checkStatus(
                    t.transfer(byteArrayOf(CMD_JTAG.toByte(), J_SWD_SET_FREQ.toByte(), delay.toByte(), 0x00), readSize = 2),
                    "设置 SWD 频率(0x43)")
            }
        }

        fun enterSwd() {
            enterIdle()
            checkStatus(t.transfer(
                byteArrayOf(CMD_JTAG.toByte(), J_ENTER2.toByte(), ENTER_SWD.toByte(), 0), readSize = 2), "进入 SWD 模式")
        }

        fun driveNrst(mode: Int) {
            checkStatus(t.transfer(byteArrayOf(CMD_JTAG.toByte(), J_NRST.toByte(), mode.toByte()), readSize = 2), "驱动 NRST")
        }

        /**
         * 退出调试模式（JTAG/SWD）。该命令**无回包**（OpenOCD stlink_usb_mode_leave 原文：
         * "command with no reply, use a valid endpoint but zero size"），所以不需要读响应。
         * 关 USB 之前必须调用：否则 ST-Link 会卡在 busy 态，LED 由绿转红且不再恢复，只能拔插 USB。
         */
        fun exitDebug() {
            t.transfer(byteArrayOf(CMD_JTAG.toByte(), J_EXIT.toByte()))
        }

        fun resetPulse() = driveNrst(NRST_PULSE)

        fun readMem32(addr: Long, len: Int): ByteArray {
            require(addr % 4 == 0L && len % 4 == 0) { "32位读需4字节对齐" }
            val out = ByteArray(len)
            var done = 0
            while (done < len) {
                val n = minOf(MAX_XFER, len - done)
                val data = t.transfer(memCmd(J_READMEM32, addr + done, n), readSize = n)
                // pyOCD _read_mem 每读一块后同样校验一次 rw 状态：这是 AP FAULT 等错误的唯一来源，不要删
                checkLastRw()
                System.arraycopy(data, 0, out, done, n)
                done += n
            }
            return out
        }

        /**
         * READMEM/WRITEMEM_32BIT 命令布局（pyOCD stlink.py _read_mem 的字节表）：
         *   0: JTAG 命令 · 1: 子命令 · 2-5: 地址 · 6-7: 字节数(≤6144) · 8: APSEL · 9-11: CSW[31:8] · 12-15: TCP ID(未用)
         * 长度必须是 2 字节：此前按 4 字节写，把 APSEL 和 CSW 整体挤后一格，0x23 落进了 TCP ID 字段，
         * 等于 CSW[31:8]=0（旧固件忽略多出来的字节才侥幸能用；J32+ 固件会真的按 0 处理）。
         */
        private fun memCmd(sub: Int, addr: Long, len: Int): ByteArray {
            val csw = if (supportsCsw) byteArrayOf(0x00, 0x00, 0x23) else byteArrayOf(0x00, 0x00, 0x00)
            return byteArrayOf(CMD_JTAG.toByte(), sub.toByte()) +
                le32bytes(addr) +
                byteArrayOf((len and 0xFF).toByte(), ((len shr 8) and 0xFF).toByte(), 0x00) +  // 长度(2B) + APSEL=0
                csw
        }

        fun writeMem32(addr: Long, data: ByteArray, off: Int = 0, len: Int = data.size) {
            require(addr % 4 == 0L && len % 4 == 0) { "32位写需4字节对齐" }
            var done = 0
            while (done < len) {
                val n = minOf(MAX_XFER, len - done)
                t.transfer(memCmd(J_WRITEMEM32, addr + done, n),
                    writeData = data.copyOfRange(off + done, off + done + n))
                checkLastRw()
                done += n
            }
        }

        fun readWord(addr: Long): Long = le32(readMem32(addr, 4), 0)
        fun writeWord(addr: Long, v: Long) = writeMem32(addr, le32bytes(v))

        private fun checkLastRw() {
            // 0x3E 返回 12 字节（前 2 字节状态、其后 2 字节保留、4-7 是故障地址），0x3B 只返回 2 字节。
            // 长度必须与固件能力一致：读少了等于把剩下的字节留在 IN 端点，之后所有命令集体错位。
            if (hasStatus2) {
                checkStatus(t.transfer(byteArrayOf(CMD_JTAG.toByte(), J_LASTRWSTATUS2.toByte()), readSize = 12), "读/写状态(0x3E)")
            } else {
                checkStatus(t.transfer(byteArrayOf(CMD_JTAG.toByte(), J_LASTRWSTATUS.toByte()), readSize = 2), "读/写状态(0x3B)")
            }
        }

        /**
         * 状态码固定是响应的第 1 个字节（OpenOCD stlink_usb_xfer_errcheck 只比对 databuf[0]）。
         * 失败时把原始响应字节一起抛出来：手机上拿不到 logcat 时，这行字就是唯一的现场。
         */
        private fun checkStatus(r: ByteArray, what: String = "") {
            val st = if (r.isEmpty()) -1 else r[0].toInt() and 0xFF
            if (st != ST_OK) {
                val hex = r.joinToString(" ") { "%02x".format(it.toInt() and 0xFF) }
                val where = if (what.isEmpty()) "" else "$what "
                val fault = if (r.size >= 8) "，故障地址 0x" + String.format("%08x", le32(r, 4)) else ""
                throw StlinkException(
                    "ST-Link 错误：${STATUS_NAMES[st] ?: "未知状态"}（状态码 0x${st.toString(16)}，${where}原始响应 [ $hex ]）$fault")
            }
        }
    }

    // ================= 固件文件解析 =================

    private class Segment(val addr: Long, val data: ByteArray) {
        val end: Long get() = addr + data.size
    }

    /** Intel HEX → 连续段（4字节对齐，缝隙 0xFF 补齐） */
    private fun parseHex(text: String): List<Segment> {
        var upper = 0L
        val map = java.util.TreeMap<Long, Byte>()
        var eof = false
        text.lines().forEachIndexed { ln, raw ->
            if (eof) return@forEachIndexed
            val line = raw.trim()
            if (line.isEmpty()) return@forEachIndexed
            if (!line.startsWith(":")) throw StlinkException("HEX 第${ln + 1}行缺少 ':'")
            val hex = line.substring(1)
            if (hex.length < 10 || hex.length % 2 != 0) throw StlinkException("HEX 第${ln + 1}行长度错误")
            val b = hex.chunked(2).map { it.toInt(16) }
            val count = b[0]
            if (b.size != count + 5) throw StlinkException("HEX 第${ln + 1}行数据长度与声明不符")
            if ((b.sum() and 0xFF) != 0) throw StlinkException("HEX 第${ln + 1}行校验和错误")
            val addr = (b[1] shl 8) or b[2]
            when (b[3]) {
                0 -> {
                    val base = upper + addr
                    for (i in 0 until count) map[base + i] = b[4 + i].toByte()
                }
                1 -> eof = true
                4 -> upper = ((b[4] shl 8) or b[5]).toLong() shl 16
                2 -> upper = ((b[4] shl 8) or b[5]).toLong() shl 4
                3, 5 -> {} // 起始地址记录，忽略
                else -> throw StlinkException("HEX 第${ln + 1}行：不支持的记录类型 ${b[3]}")
            }
        }
        if (map.isEmpty()) throw StlinkException("HEX 文件中没有数据记录")
        return toSegments(map)
    }

    private fun toSegments(map: java.util.TreeMap<Long, Byte>): List<Segment> {
        val segs = mutableListOf<Segment>()
        var curAddr = -1L
        var cur = java.io.ByteArrayOutputStream()
        var prev = -1L
        for ((a, v) in map) {
            if (curAddr < 0) { curAddr = a }
            if (a != prev + 1 && prev >= 0) { segs.add(makeSeg(curAddr, cur.toByteArray())); curAddr = a; cur = java.io.ByteArrayOutputStream() }
            cur.write(v.toInt()); prev = a
        }
        if (curAddr >= 0) segs.add(makeSeg(curAddr, cur.toByteArray()))
        return segs
    }

    private const val FLASH_BASE = 0x08000000L

    /** 段头尾按 4 字节对齐（0xFF 填充），头不下穿 FLASH_BASE */
    private fun makeSeg(addr: Long, raw: ByteArray): Segment {
        var start = addr and 0x7FFFFFFCL.inv().toLong() and 0x7FFFFFFFL // addr & ~3
        start = addr - (addr % 4)
        if (start < FLASH_BASE) start = FLASH_BASE
        val headPad = (addr - start).toInt()
        val total = headPad + raw.size
        val tailPad = (4 - total % 4) % 4
        val out = ByteArray(total + tailPad) { 0xFF.toByte() }
        System.arraycopy(raw, 0, out, headPad, raw.size)
        return Segment(start, out)
    }

    // ================= F4 Flash 寄存器（RM0090） =================

    private const val FLASH_KEYR = 0x40023C04L
    private const val FLASH_SR = 0x40023C0CL
    private const val FLASH_CR = 0x40023C10L
    /** 选项控制寄存器：RDP=bit[15:8]（0xAA 无保护），nWRP=bit[31:16] */
    private const val FLASH_OPTCR = 0x40023C14L
    private const val CR_PG = 0x1L
    private const val CR_SER = 0x2L
    private const val CR_PSIZE32 = 0x200L
    private const val CR_STRT = 0x10000L
    private const val CR_LOCK = 0x80000000L
    private const val SR_BSY = 0x10000L
    private const val SR_ERRORS = 0x1F3L   // EOP|OPERR|WRPERR|PGAERR|PGPERR|PGSERR|RDERR（写1清）
    private const val FLASH_SIZE_REG = 0x1FFF7A22L       // FSIZE：16 位寄存器，地址只有 2 字节对齐
    /** FSIZE 不是 4 字节对齐，32 位读只能从低 2 字节处起读，FSIZE 落在高 16 位 */
    private const val FLASH_SIZE_ALIGNED = FLASH_SIZE_REG - 2
    private const val DBGMCU_IDCODE = 0xE0042000L
    private const val CPUID = 0xE000ED00L
    private const val DHCSR = 0xE000EDF0L

    private class Sector(val idx: Int, val addr: Long, val size: Int)

    /** F4 扇区表：16K×4 + 64K×1 + 128K×N（F407 1MB → 扇区0-11） */
    private fun buildSectors(flashKB: Int): List<Sector> {
        val list = mutableListOf<Sector>()
        var addr = FLASH_BASE
        var remaining = flashKB.toLong() * 1024
        var idx = 0
        val head = intArrayOf(16, 16, 16, 16, 64)
        for (kb in head) {
            if (remaining < kb * 1024) break
            list.add(Sector(idx++, addr, kb * 1024)); addr += kb * 1024L; remaining -= kb * 1024L
        }
        while (remaining >= 128 * 1024) {
            list.add(Sector(idx++, addr, 128 * 1024)); addr += 128 * 1024L; remaining -= 128 * 1024L
        }
        return list
    }

    // ================= 对外入口 =================

    class Job { @Volatile var cancelled = false }

    /**
     * 烧录主流程（必须在后台线程调用）。
     * @param filePath .hex 或 .bin 文件路径
     * @param baseAddr bin 文件烧写基址（hex 忽略）
     * @param swdKhz SWD 时钟（kHz）。默认 1800（stlink-lib 同）；裸板飞线不稳时可调低（如 950）重试
     * @param mode "flash"=擦除+烧写+校验（默认）；"verify"=只读回校验现有 Flash，不擦不写
     * @param evt 进度回调（后台线程，调用方负责切 UI 线程）
     */
    fun flash(
        context: Context, deviceName: String, filePath: String, baseAddr: Long,
        doVerify: Boolean, job: Job, swdKhz: Int, mode: String, evt: (JSONObject) -> Unit
    ) {
        val um = context.getSystemService(Context.USB_SERVICE) as UsbManager
        val dev = um.deviceList[deviceName] ?: throw StlinkException("设备已断开：$deviceName")
        if (!um.hasPermission(dev)) throw StlinkException("USB 设备未授权，请先在界面点「授权」")
        if (!isStlinkDevice(dev.vendorId, dev.productId))
            Log.w(TAG, "非标准 ST-Link VID/PID: ${dev.vendorId.toString(16)}/${dev.productId.toString(16)}，按 ST-Link 处理")

        val fwFile = File(filePath)
        if (!fwFile.exists()) throw StlinkException("固件文件不存在：$filePath")
        if (fwFile.length() > 16 * 1024 * 1024) throw StlinkException("固件文件过大（>16MB）")

        // 与现场表达式会话互斥：常驻会话占着 USB 句柄，不让出来会 openDevice 失败
        WatchSession.closeForFlash()
        val conn = um.openDevice(dev) ?: throw StlinkException("打开设备失败（可能被其他应用占用）")
        var probe: Stlink? = null                             // 供 finally 收尾用（st 保持 val，才能在 lambda 里直接用）
        var iface: android.hardware.usb.UsbInterface? = null  // 供 finally releaseInterface（claim 的配对动作）
        var resetDone = false                                 // 成功路径已复位过 → finally 不再重复复位
        WatchSession.markFlashing(true)                       // 烧录期间拒绝现场表达式的读写
        try {
            // 端点：PID 查表，失败则扫描 bulk 端点
            val intf = dev.getInterface(0)
            iface = intf
            val (epOut, epIn) = findBulkEndpoints(dev, intf)
                ?: throw StlinkException("找不到调试 bulk 端点（非 ST-Link 设备？）")
            if (!conn.claimInterface(intf, true)) throw StlinkException("claim USB 接口失败")
            Log.i(TAG, "端点 OUT=0x${epOut.address.toString(16)} IN=0x${epIn.address.toString(16)} maxPkt=${epIn.maxPacketSize}")

            val st = Stlink(Transport(conn, epOut, epIn, epIn.maxPacketSize).apply { flush() }).also { probe = it }

            fun emit(stage: String, msg: String, cur: Int = 0, total: Int = 0) {
                evt(JSONObject().apply {
                    put("stage", stage); put("msg", msg)
                    if (total > 0) { put("cur", cur); put("total", total); put("pct", cur * 100 / total) }
                })
                Log.i(TAG, "[$stage] $msg ($cur/$total)")
            }

            // ---- 连接 ST-Link ----
            emit("connect", "正在连接 ST-Link…")
            st.enterIdle()
            st.getVersion()
            val vtg = st.targetVoltage()
            emit("connect", "ST-Link ${st.versionStr} 固件，目标电压 ${String.format("%.2f", vtg)}V")
            Log.i(TAG, "固件 ${st.versionStr}：GETLASTRWSTATUS2=${st.hasStatus2} 命令内CSW=${st.supportsCsw}")
            if (vtg in 0.01..0.5) Log.w(TAG, "目标电压过低，目标板可能未供电")

            // ---- 连接目标（失败则 connect-under-reset 重试一次） ----
            var cpuid = 0L
            var lastErr: Exception? = null
            for (attempt in 0..1) {
                try {
                    if (attempt == 1) {
                        emit("connect", "常规连接失败（${lastErr?.message ?: "原因未知"}），尝试复位下连接…")
                        st.driveNrst(NRST_LOW); Thread.sleep(50)
                    }
                    // 时钟在进 SWD 之前设（OpenOCD 同序：set the speed before entering the mode）。
                    // 飞线/杜邦线不稳时可把 swdKhz 调低重试。
                    st.setSwdFreq(swdKhz * 1000)
                    Log.i(TAG, "[swd] 时钟 ${swdKhz}kHz（默认 1800kHz）")
                    st.enterSwd()
                    if (attempt == 1) {
                        st.writeWord(DHCSR, 0xA05F0003)
                        st.driveNrst(NRST_HIGH); Thread.sleep(100)
                    }
                    cpuid = st.readWord(CPUID)
                    if (cpuid == 0L || cpuid == 0xFFFFFFFFL) throw StlinkException("CPUID 读出无效值")
                    break
                } catch (e: Exception) {
                    lastErr = e
                    Log.w(TAG, "连接尝试 $attempt 失败", e)
                    try { st.driveNrst(NRST_HIGH) } catch (_: Exception) {}
                }
            }
            if (cpuid == 0L || cpuid == 0xFFFFFFFFL) throw StlinkException(
                "SWD 连接目标失败：${lastErr?.message ?: ""}\n请检查 SWDIO/SWCLK/GND 接线与目标供电（若芯片有读保护需先解除）")

            val partNo = (cpuid shr 4) and 0xFFF
            val idcode = st.readWord(DBGMCU_IDCODE)
            val devId = (idcode and 0xFFF).toInt()
            emit("connect", "目标已连接：CPUID=0x${cpuid.toString(16)} IDCODE=0x${devId.toString(16)}")
            if (partNo != 0xC24L) throw StlinkException("仅支持 Cortex-M4（STM32F4），当前 PartNo=0x${partNo.toString(16)}")
            Log.i(TAG, "[chip] DEV_ID=0x${devId.toString(16)} ${devName(devId)}")

            // ---- halt + 读 flash 容量 ----
            st.writeWord(DHCSR, 0xA05F0003)
            // FSIZE 在 0x1FFF7A22（16 位，只 2 字节对齐），而 readWord 走的是 32 位传输，
            // 直接读这个地址会被 readMem32 的 require(addr % 4 == 0) 拦下并抛异常 ——
            // 那正是「连上目标后 1 毫秒就中断、连 parse 都没打印」的根因。
            // 改从 4 字节对齐的 0x1FFF7A20 读一个字，FSIZE 位于它的高 16 位（小端）。
            var flashKB = ((st.readWord(FLASH_SIZE_ALIGNED) shr 16) and 0xFFFF).toInt()
            Log.i(TAG, "芯片容量 FSIZE=${if (flashKB == 0 || flashKB == 0xFFFF) "读不出（按 1024KB）" else flashKB.toString() + "KB"}")
            if (flashKB <= 0 || flashKB == 0xFFFF) { flashKB = 1024; Log.w(TAG, "flash 容量读出无效，按 1024KB") }
            if (flashKB > 1024) { flashKB = 1024; Log.w(TAG, "暂不支持 >1MB（双 bank），按 1024KB 处理") }
            val sectors = buildSectors(flashKB)

            // ---- 选项字节预检（读保护 / 写保护）----
            // FLASH_OPTCR(0x40023C14)：RDP 在 bit[15:8] —— 0xAA=无保护，0xCC=Level2，其它值=Level1。
            // 有读保护时任何 flash 擦/写都会失败（WRPERR），提前讲清楚比中途报错好排查。
            // nWRP 在 bit[31:16]：这里只把原值记进日志，不按位断言（nWRP 的 0/1 语义要对照具体 RM，
            // 猜错会造成误导性告警；真写不进去时 checkSr 的 WRPERR 文案已经足够定位）。
            val optcr = st.readWord(FLASH_OPTCR)
            val rdp = ((optcr shr 8) and 0xFF).toInt()
            Log.i(TAG, "[chip] OPTCR=0x${optcr.toString(16)} RDP=0x${rdp.toString(16)} nWRP=0x${((optcr ushr 16) and 0xFFFF).toString(16)}")
            if (rdp != 0xAA) Log.w(TAG, "[chip] 目标处于读保护（RDP=0x${rdp.toString(16)}），flash 擦/写会失败，需先用 ST 官方工具解除保护")

            // ---- 解析固件 ----
            val isHex = fwFile.extension.equals("hex", true) || fwFile.extension.equals("ihx", true)
            val segs = if (isHex) parseHex(fwFile.readText())
                       else listOf(makeSeg(baseAddr, fwFile.readBytes()))
            val totalBytes = segs.sumOf { it.data.size }
            val maxEnd = segs.maxOf { it.end }
            if (segs.minOf { it.addr } < FLASH_BASE || maxEnd > FLASH_BASE + flashKB * 1024L)
                throw StlinkException("固件地址超出 flash 范围（0x08000000~0x${(FLASH_BASE + flashKB * 1024L).toString(16)}）")
            emit("parse", "固件 ${segs.size} 段，共 $totalBytes 字节（${devName(devId)} · ${flashKB}KB）")

            /** 读回比对（flash 模式的校验与「只校验」模式共用同一套逻辑） */
            fun verifySegs(stage: String) {
                var checked = 0
                for (seg in segs) {
                    if (job.cancelled) throw StlinkException("已取消")
                    val rb = st.readMem32(seg.addr, seg.data.size)
                    checked += seg.data.size
                    for (i in seg.data.indices) {
                        if (rb[i] != seg.data[i])
                            throw StlinkException("校验失败 @0x${(seg.addr + i).toString(16)}：期望 0x${seg.data[i].toInt().and(0xFF).toString(16)} 实得 0x${rb[i].toInt().and(0xFF).toString(16)}")
                    }
                    emit(stage, "校验 0x${seg.addr.toString(16)}（${seg.data.size} 字节）", checked, totalBytes)
                }
            }

            // ---- 只校验模式：不擦不写，直接读回比对 ----
            // 调试时常用来确认「板子里现在的 Flash 内容是不是这份固件」，不碰机器里的东西。
            // 不需要解锁也不该动 FLASH_CR；目标核此刻仍是 halt（上面已 halt），退出时 finally 会自动复位放它运行。
            if (mode == "verify") {
                emit("verify", "只校验模式：读回 $totalBytes 字节比对（不擦不写）")
                verifySegs("verify")
                emit("done", "校验通过：Flash 内容与固件一致（只校验模式，未改动 Flash）", totalBytes, totalBytes)
                return
            }

            // ---- 解锁 ----
            st.writeWord(FLASH_KEYR, 0x45670123)
            st.writeWord(FLASH_KEYR, 0xCDEF89AB)
            if (st.readWord(FLASH_CR) and CR_LOCK != 0L) throw StlinkException("flash 解锁失败")

            // ---- 按扇区擦除 ----
            val need = sectors.filter { s -> segs.any { it.addr < s.addr + s.size && it.end > s.addr } }
            need.forEachIndexed { i, s ->
                if (job.cancelled) throw StlinkException("已取消")
                emit("erase", "擦除扇区 ${s.idx}（${s.size / 1024}KB）", i, need.size)
                st.writeWord(FLASH_SR, SR_ERRORS) // 清错误位
                st.writeWord(FLASH_CR, CR_SER or (s.idx.toLong() shl 3) or CR_PSIZE32)
                st.writeWord(FLASH_CR, CR_SER or (s.idx.toLong() shl 3) or CR_PSIZE32 or CR_STRT)
                waitIdle(st, 30_000)
                checkSr(st)
            }

            // ---- 编程 ----
            st.writeWord(FLASH_SR, SR_ERRORS)
            st.writeWord(FLASH_CR, CR_PG or CR_PSIZE32)
            var written = 0
            for ((si, seg) in segs.withIndex()) {
                emit("program", "段 ${si + 1}/${segs.size}：0x${seg.addr.toString(16)} ~ 0x${(seg.addr + seg.data.size - 1).toString(16)}（${seg.data.size} 字节）", written, totalBytes)
                var off = 0
                while (off < seg.data.size) {
                    if (job.cancelled) { st.writeWord(FLASH_CR, 0); throw StlinkException("已取消") }
                    val n = minOf(MAX_XFER, seg.data.size - off)
                    st.writeMem32(seg.addr + off, seg.data, off, n)
                    waitIdle(st, 5_000)
                    checkSr(st)
                    off += n; written += n
                    // 打的是本段起始地址（以前打的是结束地址，容易误读成"写到了这里"）
                    emit("program", "已写入 0x${seg.addr.toString(16)} 起 $written/$totalBytes 字节", written, totalBytes)
                }
            }
            st.writeWord(FLASH_CR, 0)

            // ---- 校验 ----
            if (doVerify) verifySegs("verify")

            // ---- 锁定 + 复位运行 ----
            st.writeWord(FLASH_CR, CR_LOCK)
            try { st.resetPulse() } catch (e: Exception) { Log.w(TAG, "复位脉冲失败", e) }
            emit("done", "烧录完成：$totalBytes 字节，已复位运行", totalBytes, totalBytes)
            resetDone = true
        } finally {
            // 收尾：别把探针丢在半途。ST-Link 在调试会话进行中被主机突然断开 USB 会卡在 busy 态，
            // 表现为 LED 由绿转红且不再恢复（要拔插 USB 才好），所以任何退出路径都要先礼貌收尾：
            //   1) 没在成功路径复位过（失败/取消/只校验）就补一个复位脉冲，别让目标核停在 halt
            //   2) 退出 SWD/JTAG 调试模式（无回包命令）
            //   3) 释放 USB 接口再关闭（claimInterface 的配对动作）
            val p = probe
            if (p != null) {
                if (!resetDone) { try { p.resetPulse() } catch (_: Exception) {} }
                try { p.exitDebug() } catch (_: Exception) {}
            }
            try { iface?.let { conn.releaseInterface(it) } } catch (_: Exception) {}
            try { conn.close() } catch (_: Exception) {}
            WatchSession.markFlashing(false)
        }
    }

    private fun waitIdle(st: Stlink, timeoutMs: Long) {
        val t0 = System.currentTimeMillis()
        while (System.currentTimeMillis() - t0 < timeoutMs) {
            if (st.readWord(FLASH_SR) and SR_BSY == 0L) return
            Thread.sleep(20)
        }
        throw StlinkException("flash 操作超时（BSY 未清除）")
    }

    private fun checkSr(st: Stlink) {
        val sr = st.readWord(FLASH_SR)
        val err = sr and SR_ERRORS and 0x1F2L.inv() // 排除 EOP(bit0)，EOP 是正常的
        if (err and 0x2L != 0L) { st.writeWord(FLASH_SR, SR_ERRORS); throw StlinkException("flash 操作错误（OPERR）") }
        if (err and 0x10L != 0L) { st.writeWord(FLASH_SR, SR_ERRORS); throw StlinkException("flash 写保护错误（WRPERR）：相关扇区被写保护，需先解除") }
        if (err and 0xE0L != 0L) { st.writeWord(FLASH_SR, SR_ERRORS); throw StlinkException("flash 编程错误（PGAERR/PGPERR/PGSERR，SR=0x${sr.toString(16)}）") }
        st.writeWord(FLASH_SR, SR_ERRORS) // 清 EOP
    }

    // ================= 现场表达式（Live Expressions）会话 =================

    /**
     * 长期保持的 SWD 会话：看变量不能每次 openDevice + 连 SWD（约 0.5s），
     * 会话常驻之后每次读只是一次 USB 往返（1~2ms），才跑得起 10~20Hz 轮询。
     *
     * 为什么放宿主而不是插件里：
     *   ① USB 句柄独占（同一时刻只开一个设备）；
     *   ② 插件 iframe 拖拽/排序/关闭都会重建，会话不能跟着死；
     *   ③ 插件通道与 AI 通道必须共用同一条连接，否则互相抢设备。
     *
     * 与烧录互斥：flash() 进门前会 closeForFlash()，烧录期间 read/write 直接拒绝。
     * 只读写 SRAM（0x20000000~0x2001FFFF）：Flash 走烧录流程，避免误伤固件。
     */
    object WatchSession {
        private const val SRAM_START = 0x20000000L
        private const val SRAM_END = 0x20020000L     // 常规 SRAM 上界（CCM 64KB 不在监视范围内）
        private const val W_CPUID = 0xE000ED00L
        private const val W_DHCSR = 0xE000EDF0L

        private val lock = Any()
        private var conn: UsbDeviceConnection? = null
        private var iface: android.hardware.usb.UsbInterface? = null
        private var st: Stlink? = null
        private var halted = false
        private var meta = JSONObject()

        /** 烧录进行中：此时拒绝一切内存访问，避免两个主人抢同一根 SWD */
        @Volatile var flashing = false
            private set

        private fun werr(msg: String) = JSONObject().put("ok", false).put("error", msg)

        private fun toHex(b: ByteArray): String {
            val sb = StringBuilder(b.size * 2)
            for (x in b) sb.append(String.format("%02x", x.toInt() and 0xFF))
            return sb.toString()
        }

        private fun fromHex(s: String): ByteArray {
            val t = s.trim().replace(" ", "").replace(",", "").removePrefix("0x")
            if (t.isEmpty() || t.length % 2 != 0) throw StlinkException("hex 长度必须是正偶数")
            val out = ByteArray(t.length / 2)
            for (i in out.indices) {
                val hi = Character.digit(t[i * 2], 16); val lo = Character.digit(t[i * 2 + 1], 16)
                if (hi < 0 || lo < 0) throw StlinkException("hex 含非法字符：${t.substring(i * 2, i * 2 + 2)}")
                out[i] = ((hi shl 4) or lo).toByte()
            }
            return out
        }

        /** 地址范围闸门：只放 SRAM。外设区（0x40000000~）默认禁，写坏时钟/看门狗会直接把板子搞死。 */
        private fun checkWatchRange(addr: Long, len: Int) {
            if (len <= 0) throw StlinkException("len 必须为正")
            val end = addr + len
            val inSram = addr >= SRAM_START && end <= SRAM_END
            if (!inSram) throw StlinkException(
                "地址超出可访问范围（只允许 SRAM 0x20000000~0x2001FFFF）：0x${addr.toString(16)}~0x${(end - 1).toString(16)}" +
                if (addr < SRAM_START) "（Flash 请走 stlink_flash 烧录流程）" else "")
        }

        fun status(): JSONObject = synchronized(lock) {
            val o = JSONObject().put("ok", true)
                .put("open", st != null).put("flashing", flashing).put("halted", halted)
            meta.keys().forEach { k -> o.put(k, meta.get(k)) }
            o
        }

        private fun hexAddr(a: Long) = "0x" + a.toString(16)

        /** 地址可以是数字，也可以是 "0x..." 字符串（AI 与插件两种写法都出现过） */
        private fun parseAddr(v: Any?): Long = when (v) {
            is Number -> v.toLong()
            is String -> {
                val t = v.trim().removePrefix("0x").removePrefix("0X")
                if (t.isEmpty()) throw StlinkException("addr 为空")
                try { t.toLong(16) } catch (e: Exception) { throw StlinkException("addr 不是合法的十六进制：$v") }
            }
            else -> throw StlinkException("addr 必须是数字或 0x 开头的十六进制字符串")
        }

        /**
         * 桥的统一入口：{op, addr?, len?, hex?, swdKhz?, deviceName?} → {ok, ...}。
         * 地址/hex 解析与异常都在这层收口，桥那边只做一行转发。
         * read/write 会自动开会话（插件契约就是"直接用"，不该逼它先调 open）。
         */
        fun handle(context: Context, paramsJson: String): JSONObject {
            return try {
                val p = JSONObject(paramsJson)
                val swdKhz = p.optInt("swdKhz", 1800).coerceIn(100, 8000)
                when (val op = p.optString("op", "status")) {
                    "open" -> open(context, p.optString("deviceName", ""), swdKhz)
                    "close" -> close()
                    "status" -> status()
                    "read" -> {
                        ensureOpen(context, swdKhz)?.let { return it }
                        val addr = parseAddr(p.opt("addr"))
                        val d = read(addr, p.optInt("len", 4))
                        JSONObject().put("ok", true).put("addr", hexAddr(addr)).put("len", d.size).put("hex", toHex(d))
                    }
                    "write" -> {
                        ensureOpen(context, swdKhz)?.let { return it }
                        val addr = parseAddr(p.opt("addr"))
                        val d = fromHex(p.optString("hex", ""))
                        write(addr, d)
                        // 立刻回读校验：变量可能被 ISR 覆盖，不回读用户会误以为"没生效"
                        val back = read(addr, d.size)
                        JSONObject().put("ok", true).put("addr", hexAddr(addr)).put("len", d.size)
                            .put("hex", toHex(back)).put("match", back.contentEquals(d))
                    }
                    "halt" -> halt(true)
                    "resume" -> halt(false)
                    else -> werr("未知 op：$op")
                }
            } catch (e: Exception) {
                Log.e(TAG, "[watch] 操作失败", e)
                werr(e.message?.takeIf { it.isNotBlank() } ?: e::class.java.simpleName)
            }
        }

        /** 会话没开就自动开；开不了则返回错误对象（调用方直接 return 它） */
        private fun ensureOpen(context: Context, swdKhz: Int): JSONObject? {
            if (st != null) return null
            val r = open(context, "", swdKhz)
            return if (r.optBoolean("ok", false)) null else r
        }

        /** 打开（或复用）会话。deviceName 为空则取第一个 ST-Link。 */
        fun open(context: Context, deviceName: String?, swdKhz: Int): JSONObject = synchronized(lock) {
            if (st != null) return@synchronized status()
            if (flashing) return@synchronized werr("烧录进行中，请等烧录结束再打开现场表达式")
            try {
                val um = context.getSystemService(Context.USB_SERVICE) as UsbManager
                val dev = if (!deviceName.isNullOrEmpty()) um.deviceList[deviceName]
                          else um.deviceList.values.firstOrNull { isStlinkDevice(it.vendorId, it.productId) }
                if (dev == null) return@synchronized werr("未找到 ST-Link 设备（请插好并在设置页 USB 区授权）")
                if (!um.hasPermission(dev)) return@synchronized werr("ST-Link 未授权：请先在设置页 USB 区点「授权」")
                val c = um.openDevice(dev) ?: return@synchronized werr("打开设备失败（可能被其他程序占用）")
                val intf = dev.getInterface(0)
                val eps = findBulkEndpoints(dev, intf)
                if (eps == null) { c.close(); return@synchronized werr("找不到调试 bulk 端点（非 ST-Link 设备？）") }
                if (!c.claimInterface(intf, true)) { c.close(); return@synchronized werr("claim USB 接口失败") }
                val s = Stlink(Transport(c, eps.first, eps.second, eps.second.maxPacketSize).apply { flush() })
                s.enterIdle(); s.getVersion()
                s.setSwdFreq(swdKhz * 1000); s.enterSwd()
                val cpuid = s.readWord(W_CPUID)
                if (cpuid == 0L || cpuid == 0xFFFFFFFFL) {
                    runCatching { s.exitDebug() }; runCatching { c.releaseInterface(intf) }; c.close()
                    return@synchronized werr("SWD 连接目标失败：请检查 SWDIO/SWCLK/GND 接线与目标供电")
                }
                conn = c; iface = intf; st = s; halted = false
                meta = JSONObject()
                    .put("fw", s.versionStr).put("swdKhz", swdKhz)
                    .put("cpuid", "0x" + cpuid.toString(16))
                    .put("sram", "0x20000000~0x2001FFFF")
                Log.i(TAG, "[watch] 会话已打开：固件=${s.versionStr} CPUID=0x${cpuid.toString(16)} 时钟=${swdKhz}kHz")
                status()
            } catch (e: Exception) {
                Log.e(TAG, "[watch] 打开会话失败", e)
                runCatching { st?.exitDebug() }
                runCatching { iface?.let { i -> conn?.releaseInterface(i) } }
                runCatching { conn?.close() }
                st = null; iface = null; conn = null
                werr(e.message?.takeIf { it.isNotBlank() } ?: e::class.java.simpleName)
            }
        }

        /** 读内存（运行中读，不停机）。自动按 4 字节对齐向下取整再切片，所以任意地址/长度都可用。 */
        fun read(addr: Long, len: Int): ByteArray = synchronized(lock) {
            val s = st ?: throw StlinkException("现场会话未打开（先调 stlink.watch.open）")
            checkWatchRange(addr, len)
            val start = addr - (addr % 4)
            val head = (addr - start).toInt()
            val total = ((head + len + 3) / 4) * 4
            val raw = s.readMem32(start, total)
            raw.copyOfRange(head, head + len)
        }

        /** 写内存（在线调参，不重新烧录）。非对齐时做读-改-写，避免碰坏相邻字节。 */
        fun write(addr: Long, data: ByteArray) = synchronized(lock) {
            val s = st ?: throw StlinkException("现场会话未打开（先调 stlink.watch.open）")
            checkWatchRange(addr, data.size)
            val start = addr - (addr % 4)
            val head = (addr - start).toInt()
            val total = ((head + data.size + 3) / 4) * 4
            if (head == 0 && data.size == total) {
                s.writeMem32(start, data)
            } else {
                val cur = s.readMem32(start, total)     // 读-改-写
                System.arraycopy(data, 0, cur, head, data.size)
                s.writeMem32(start, cur)
            }
        }

        /** halt / resume（结构体、64 位变量需要一致性快照时才用；默认运行中读） */
        fun halt(on: Boolean): JSONObject = synchronized(lock) {
            val s = st ?: return@synchronized werr("现场会话未打开")
            return@synchronized try {
                // DHCSR：0xA05F0003 = DBGKEY|C_HALT|C_DEBUGEN，0xA05F0001 = DBGKEY|C_DEBUGEN
                s.writeWord(W_DHCSR, if (on) 0xA05F0003L else 0xA05F0001L)
                halted = on
                Log.i(TAG, "[watch] 目标${if (on) "已暂停" else "已恢复运行"}")
                status()
            } catch (e: Exception) { werr(e.message ?: e::class.java.simpleName) }
        }

        /** 关会话：退出调试模式、释放接口，但**不复位目标**（用户正在调的程序要继续跑）。 */
        fun close(): JSONObject = synchronized(lock) {
            try {
                if (halted) runCatching { st?.writeWord(W_DHCSR, 0xA05F0001L) }   // 忘了 resume 就强制放它跑
                runCatching { st?.exitDebug() }
                runCatching { iface?.let { i -> conn?.releaseInterface(i) } }
                runCatching { conn?.close() }
                Log.i(TAG, "[watch] 会话已关闭")
            } catch (e: Exception) { Log.w(TAG, "[watch] 关闭时异常", e) }
            st = null; iface = null; conn = null; halted = false; meta = JSONObject()
            JSONObject().put("ok", true)
        }

        /** 烧录前调用：让出设备。烧录期间 read/write 会被 flashing 闸门挡掉。 */
        fun closeForFlash() {
            if (st != null) { Log.i(TAG, "[watch] 烧录前关闭现场会话，让出 USB 设备"); close() }
        }

        internal fun markFlashing(on: Boolean) { flashing = on }
    }

    // ------- 小端工具 -------
    private fun le32(b: ByteArray, off: Int): Long =
        (b[off].toLong() and 0xFF) or ((b[off + 1].toLong() and 0xFF) shl 8) or
        ((b[off + 2].toLong() and 0xFF) shl 16) or ((b[off + 3].toLong() and 0xFF) shl 24)

    private fun le32bytes(v: Long): ByteArray =
        byteArrayOf(v.toByte(), (v shr 8).toByte(), (v shr 16).toByte(), (v shr 24).toByte())
}
