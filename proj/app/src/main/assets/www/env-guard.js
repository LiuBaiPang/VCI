/* ============================================================
 * VCI 工作台 v0.23 · 终端环境防误删 + 已装包备份恢复
 *
 * 背景（要解决的真实事故）：
 *   TerminalEnv.kt 的 install() 里是 `prefixDir.deleteRecursively()` ——
 *   点一下「安装终端环境」就把整个 $PREFIX（files/usr）静默删掉，包括
 *   var/vci-pkg/installed.db（已装包记录）。用户误点一次，之前 pkg install
 *   的包全部"消失"（文件没了、记录也没了），且无法恢复。
 *
 * 本模块做五件事（不改 app.js 业务逻辑，全部靠挂载）：
 *   1) 设置弹窗右上角常驻「×」：滚动时也贴在角上，随时能关
 *   2) 「诊断终端环境 / 安装终端环境 / App 系统设置」三个按钮加三道确认
 *      （逐级加重语气，第三道用危险色）
 *   3) 【v0.23】黄条里的「立即安装」/「重试」也加三道确认：
 *      用户当初误点的就是这个按钮，而它是 app.js 每次 checkEnvironment()
 *      重建的节点（onclick 会被重新赋值），所以用 MutationObserver 在重建后补挂。
 *      另在 Bridge.installTerminal 收口处留一道兜底确认，防以后新增入口漏网。
 *   4) 包装 Bridge.installTerminal：**清空前自动快照**已装包记录到工作区
 *      _shared/vci-pkg-backup/，重装成功后主动提示一键恢复
 *   5) 设置页新增「已安装的包 · 备份与恢复」区：看包、手动备份、按备份恢复、删除备份
 *
 * 为什么备份放 _shared：$PREFIX 在应用私有目录，会被 deleteRecursively 清掉；
 * _shared（/sdcard/VCodingProjects/_shared）在工作区里，能扛过重置、能被文件管理器看到。
 * .deb 下载缓存在 $VCI_SHARED/dl/vci-pkg，本来就在 _shared 里 → 恢复通常无需重新下载。
 *
 * 注：「重试」也要三道确认。重装失败若发生在下载阶段，此刻环境其实**还没被清空**、
 *     包还在，所以重试同样是一次真实的清空风险，不能因为"刚失败过"就少问。
 * ============================================================ */
(function () {
  "use strict";
  if (window.VCI_ENVGUARD) return;

  const BACKUP_SUBDIR = "_shared/vci-pkg-backup";
  const SNAP_CMD_TIMEOUT = 60;
  const RESTORE_TIMEOUT = 900;      // 恢复可能要下载多个包，给足时间

  let lastSnapshot = null;          // {dir, count, at} —— 最近一次清空前快照
  let busy = false;
  /**
   * 「已通过三道确认」的一次性令牌。
   * 外层（设置页按钮 / 黄条按钮）确认通过后置位，Bridge.installTerminal 收口处的兜底确认**消费**它，
   * 用完即清 —— 这样同一个动作不会被问两遍，也不会像时间窗那样留下余量：
   * 确认过后若安装失败要「重试」，令牌早已被消费，会重新问三道（重试同样会清空环境，必须问）。
   */
  let installConfirmToken = 0;
  const TOKEN_TTL_MS = 60000;       // 兜底：确认后迟迟没走到安装（比如中途抛错）则令牌作废

  /**
   * 「安装终端环境」的确认文案——最危险的一个动作，会清空并重建整个 $PREFIX。
   * 设置页按钮、黄条「立即安装」/「重试」、Bridge.installTerminal 兜底共用这一份，
   * 保证文案只有一个来源（注意：appConfirm 按纯文本渲染，别写 Markdown 星号）。
   */
  const INSTALL_CONFIRM = {
    action: "安装终端环境",
    why: "这会清空并重建整个内置 Linux 环境（$PREFIX）。已安装的包会全部消失，环境回到刚装好的初始状态。",
    dangerLine: "已安装的包（vci-pkg / pkg install 装的）会全部消失，从环境里无法找回。",
    finalLine: "我会在清空前自动备份已装包记录，重装完成后可以一键恢复。",
  };

  const el = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

  function shq(s) { return "'" + String(s).replace(/'/g, "'\\''") + "'"; }
  function wsRoot() {
    try { return (typeof State !== "undefined" && (State.rootWorkspace || State.workspace)) || ""; }
    catch (e) { return ""; }
  }
  function backupDir() { return wsRoot() ? wsRoot() + "/" + BACKUP_SUBDIR : ""; }

  function stamp() {
    const d = new Date(), p = (n) => String(n).padStart(2, "0");
    return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + "-" + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
  }
  function human(ts) {
    const d = new Date(ts), p = (n) => String(n).padStart(2, "0");
    return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes());
  }

  // ============================================================
  // 1) 三道确认
  // ============================================================
  /**
   * 连续三道确认弹窗。全部点「继续」才返回 true；任何一道取消都立刻中止。
   * opts: { action: 动作名, dangerLine: 这个动作会造成什么后果 }
   */
  async function confirmDanger3(opts) {
    if (typeof appConfirm !== "function") return true;   // 兜底：拿不到弹窗组件就不拦（不该发生）
    const a = opts.action || "此操作";
    const steps = [
      {
        msg: "确认执行「" + a + "」？\n\n" + (opts.why || ""),
        ok: "继续", danger: false,
      },
      {
        msg: "再次确认 —— " + (opts.dangerLine || "此操作可能造成不可逆的改动。") + "\n\n确定要继续吗？",
        ok: "仍然继续", danger: true,
      },
      {
        msg: "最后一次确认：点「立即执行」后马上开始，中途无法撤销。\n\n" + (opts.finalLine || ""),
        ok: "立即执行", danger: true,
      },
    ];
    for (let i = 0; i < steps.length; i++) {
      const s = steps[i];
      const yes = await appConfirm(s.msg, { okText: s.ok, danger: s.danger, cancelText: "取消（第 " + (i + 1) + "/3 步）" });
      if (!yes) {
        if (typeof toast === "function") toast("已取消「" + a + "」（第 " + (i + 1) + "/3 步确认未通过）");
        return false;
      }
    }
    // 记令牌：外层已确认过，收口处的兜底确认会消费它，不再重复问同一遍
    if (a === INSTALL_CONFIRM.action) installConfirmToken = Date.now();
    return true;
  }

  /** 取走「安装终端环境」确认令牌（一次性：无论是否新鲜都消费掉） */
  function takeInstallToken() {
    const fresh = !!installConfirmToken && (Date.now() - installConfirmToken) < TOKEN_TTL_MS;
    installConfirmToken = 0;
    return fresh;
  }

  /** 把某个按钮的点击包上一层三道确认（保留原处理函数，不改它的逻辑） */
  function guardButton(btnId, opts, afterWake) {
    const btn = el(btnId);
    if (!btn || btn.__envGuarded) return false;
    const orig = btn.onclick;
    if (typeof orig !== "function") return false;
    btn.__envGuarded = true;
    btn.onclick = async (ev) => {
      const ok = await confirmDanger3(opts);
      if (!ok) return;
      try { if (afterWake) await afterWake(); } catch (e) {}
      return orig.call(btn, ev);
    };
    return true;
  }

  function installGuards() {
    const all = [
      guardButton("btnDiag", {
        action: "诊断终端环境",
        why: "会在终端里实跑一条测试命令并输出结果（不改动环境）。",
        dangerLine: "诊断本身是只读的，但它会关闭设置弹窗并把结果打到聊天区。",
        finalLine: "只是跑一条 echo/uname 测试命令。",
      }),
      guardButton("btnInstallEnv2", INSTALL_CONFIRM, () => snapshotBeforeWipe("手动点击安装终端环境")),
      guardButton("btnTermuxSettings", {
        action: "App 系统设置",
        why: "会跳转到 Android 的应用设置页。",
        dangerLine: "系统设置页里可以清除数据/卸载 App，那是不可逆的。",
        finalLine: "只是打开设置页，App 自身不会改动。",
      }),
    ];
    return all.some(Boolean);
  }

  /**
   * 黄条里的「立即安装」/「重试」（同一个 id=btnEnvInstall）——用户当初误点的就是它。
   * 它是 app.js 每次 checkEnvironment() 重建的节点，onclick 会被重新赋值，
   * 所以这里用 MutationObserver 在它出现/重建后补挂确认（回调走微任务，
   * 必然在 app.js 那句同步的 `b.onclick = installTerminalEnv` 之后执行）。
   */
  function guardBannerInstall() {
    const banner = el("envBanner");
    if (!banner) return false;
    if (banner.__envGuardObserved) return true;
    banner.__envGuardObserved = true;
    const arm = () => {
      const b = el("btnEnvInstall");
      if (!b || b.__envGuarded) return;
      const orig = b.onclick;
      if (typeof orig !== "function") return;
      b.__envGuarded = true;
      b.onclick = async (ev) => {
        const ok = await confirmDanger3(INSTALL_CONFIRM);
        if (!ok) return;          // 取消 → 黄条保持原样，不进入"正在安装"态
        return orig.call(b, ev);
      };
    };
    arm();
    try { new MutationObserver(arm).observe(banner, { childList: true, subtree: true }); }
    catch (e) { console.warn("[envguard] 黄条观察器挂载失败", e); }
    return true;
  }

  // ============================================================
  // 2) 清空前自动快照
  // ============================================================
  /** 把 $PREFIX/var/vci-pkg 的记录拷到工作区 _shared/vci-pkg-backup/<时间戳>/ */
  async function snapshotBeforeWipe(reason) {
    const root = wsRoot();
    if (!root) return null;
    const dest = backupDir() + "/" + stamp();
    // $PREFIX 在应用私有目录，前端 fs* 接口因路径越界读不到 → 必须用 shell 拷
    const cmd =
      'P="$PREFIX/var/vci-pkg"; D=' + shq(dest) + '; ' +
      'mkdir -p "$D"; ' +
      'if [ -s "$P/installed.db" ]; then cp -f "$P/installed.db" "$D/installed.db"; fi; ' +
      'if [ -d "$P/installed" ]; then cp -a "$P/installed" "$D/" 2>/dev/null || true; fi; ' +
      'n=0; [ -s "$D/installed.db" ] && n=$(grep -c . "$D/installed.db"); ' +
      'echo "VCI_SNAPSHOT_COUNT=$n"';
    try {
      const r = await Bridge.shellRun(root, cmd, SNAP_CMD_TIMEOUT);
      const m = String((r && r.stdout) || "").match(/VCI_SNAPSHOT_COUNT=(\d+)/);
      const count = m ? parseInt(m[1], 10) : 0;
      if (!count) {                                  // 没有已装包就不用留空目录
        try { Bridge.fsDelete(dest); } catch (e) {}
        return null;
      }
      const meta = { createdAt: Date.now(), reason: reason || "", pkgCount: count, auto: true };
      try { Bridge.fsWrite(dest + "/meta.json", JSON.stringify(meta, null, 2)); } catch (e) {}
      lastSnapshot = { dir: dest, name: dest.split("/").pop(), count: count, at: meta.createdAt };
      pruneAutoBackups(5);   // 自动快照只留最近 5 个，避免反复重装把备份区堆满（手动备份不动）
      try { toast("已自动备份 " + count + " 个已装包的记录（重装后可一键恢复）"); } catch (e) {}
      return lastSnapshot;
    } catch (e) {
      console.warn("[envguard] 快照失败", e);
      return null;
    }
  }

  /** 包装 Bridge.installTerminal：兜底确认 + 任何路径触发的重装都先快照，成功后提示恢复 */
  function patchInstallTerminal() {
    if (typeof Bridge === "undefined" || !Bridge.installTerminal || Bridge.installTerminal.__envGuarded) return false;
    const orig = Bridge.installTerminal;
    const wrapped = async function () {
      // 兜底层：不管从哪个入口进来（含以后新加的按钮/工具），只要外层没刚确认过，就在这里问三道。
      // 设置页按钮和黄条按钮都会先各自确认一次并留下令牌，所以正常路径这里不会重复弹。
      if (!takeInstallToken()) {
        const ok = await confirmDanger3(INSTALL_CONFIRM);
        if (!ok) return { ok: false, msg: "已取消安装——终端环境保持原样，没有被清空。" };
        installConfirmToken = 0;    // 收口处自己问的这一遍，不把令牌留给下一次
      }
      if (snapshotBeforeWipe && !(this.__envGuardDone)) {
        // 若外层已快照过（比如按钮的 afterWake），这里就不再重复
        if (!lastSnapshot || (Date.now() - lastSnapshot.at) > 120000) {
          await snapshotBeforeWipe("自动：安装终端环境前");
        }
      }
      const r = await orig.apply(this, arguments);
      if (r && r.ok && lastSnapshot && lastSnapshot.count > 0) {
        setTimeout(() => offerRestore(lastSnapshot), 700);
      }
      return r;
    };
    wrapped.__envGuarded = true;
    Bridge.installTerminal = wrapped;
    return true;
  }

  /** 只保留最近 keep 个「自动快照」，手动备份永不自动删除 */
  function pruneAutoBackups(keep) {
    try {
      const autos = listBackups().filter(b => b.auto);
      autos.slice(keep).forEach(b => {
        try { Bridge.fsDelete(b.path); } catch (e) {}
      });
    } catch (e) {}
  }

  /** 重装完成后主动问一句要不要恢复 */
  async function offerRestore(snap) {
    if (typeof appConfirm !== "function") return;
    const yes = await appConfirm(
      "终端环境已重装完成。\n\n检测到重装前备份了 " + snap.count + " 个已装包（" + human(snap.at) + "）。\n" +
      "现在一键恢复吗？\n\n（.deb 缓存在 _shared 里没有丢，通常无需重新下载，会快很多）",
      { okText: "一键恢复", cancelText: "稍后再说" }
    );
    if (yes) restoreFrom(snap.name);
    else try { toast("已保留备份，可在 设置 → 已安装的包·备份与恢复 里随时恢复"); } catch (e) {}
  }

  // ============================================================
  // 3) 读状态
  // ============================================================
  /** 读当前已装包（走 shell，因为 $PREFIX 不在工作区内） */
  async function readInstalled() {
    const root = wsRoot();
    if (!root) return { ok: false, list: [] };
    try {
      const r = await Bridge.shellRun(root,
        'f="$PREFIX/var/vci-pkg/installed.db"; ' +
        'if [ -s "$f" ]; then cat "$f"; else echo "__VCI_NONE__"; fi', 30);
      const out = String((r && r.stdout) || "");
      if (out.includes("__VCI_NONE__") || !out.trim()) return { ok: true, list: [] };
      const list = out.split(/\r?\n/).map(l => l.trim()).filter(Boolean).map(l => {
        const p = l.split(/\s+/);
        return { name: p[0] || "", version: p[1] || "", deps: p[2] || "-" };
      }).filter(x => {
        // 包名只可能是 ASCII 标识符：PC 桥编码错乱产生的乱码（����）在这里直接滤掉（P1-2 乱码清洗）
        if (!x.name || x.name.startsWith("__")) return false;
        if (!/^[A-Za-z0-9][A-Za-z0-9.+:_-]*$/.test(x.name)) return false;
        if (x.version && !/^[\w.+:~-]*$/.test(x.version)) x.version = "";
        return true;
      });
      return { ok: true, list: list };
    } catch (e) {
      return { ok: false, list: [], error: String(e.message || e) };
    }
  }

  /** 列出所有备份 */
  function listBackups() {
    const dir = backupDir();
    if (!dir) return [];
    let r;
    try { r = Bridge.fsList(dir); } catch (e) { return []; }
    if (!r || !r.ok) return [];
    return (r.items || [])
      .filter(it => it.isDir)
      .map(it => {
        let count = 0, at = 0, auto = true;
        try {
          const f = Bridge.fsRead(it.path + "/meta.json");
          if (f && f.ok && f.content) { const j = JSON.parse(f.content); count = j.pkgCount || 0; at = j.createdAt || 0; auto = j.auto !== false; }
        } catch (e) {}
        if (!count) {   // meta 缺失（老备份）→ 数一下文件行数
          try {
            const f = Bridge.fsRead(it.path + "/installed.db");
            if (f && f.ok) count = String(f.content || "").split(/\r?\n/).filter(l => l.trim()).length;
          } catch (e) {}
        }
        return { name: it.name, path: it.path, count: count, at: at, auto: auto };
      })
      .sort((a, b) => (b.at || 0) - (a.at || 0) || b.name.localeCompare(a.name));
  }

  /** 数一下 .deb 缓存里有多少文件（缓存没丢就能离线快速恢复） */
  async function debCacheInfo() {
    try {
      const r = await Bridge.shellRun(wsRoot(),
        'd="${VCI_SHARED:-$PREFIX/tmp}/dl/vci-pkg"; ' +
        'if [ -d "$d" ]; then ls -1 "$d" 2>/dev/null | grep -c "\\.deb$"; else echo 0; fi', 20);
      return parseInt(String((r && r.stdout) || "0").trim(), 10) || 0;
    } catch (e) { return 0; }
  }

  // ============================================================
  // 4) 备份 / 恢复
  // ============================================================
  async function backupNow() {
    if (busy) return;
    const s = await snapshotBeforeWipe("手动备份");
    const all = listBackups();
    if (s) {
      // 手动备份标记为非自动（清理时不会被自动备份挤掉）
      try { Bridge.fsWrite(s.dir + "/meta.json", JSON.stringify({ createdAt: s.at, reason: "手动备份", pkgCount: s.count, auto: false }, null, 2)); } catch (e) {}
    }
    renderBackupSection();
    if (!s) say("envguardMsg", all.length ? "当前没有已安装的包可备份。" : "没有已安装的包可备份。", "var(--c-warn)");
    else say("envguardMsg", "已备份 " + s.count + " 个包 → " + BACKUP_SUBDIR + "/" + s.name, "var(--c-ok)");
  }

  async function restoreFrom(name) {
    if (busy) return;
    const dir = backupDir() + "/" + name;
    const f = Bridge.fsRead(dir + "/installed.db");
    if (!f || !f.ok) { say("envguardMsg", "读不到这个备份的包清单。", "var(--c-danger)"); return; }

    const pkgs = String(f.content || "").split(/\r?\n/)
      .map(l => l.trim().split(/\s+/)[0]).filter(Boolean);
    if (!pkgs.length) { say("envguardMsg", "这个备份是空的，没什么可恢复。", "var(--c-warn)"); return; }

    const yes = await confirmDanger3({
      action: "从备份恢复 " + pkgs.length + " 个包",
      why: "会用 vci-pkg 重新安装备份里的这些包（已存在的会自动跳过）。",
      dangerLine: "会联网下载缺失的包，可能需要几分钟；期间请不要关闭 App 或重装环境。",
      finalLine: "包数量：" + pkgs.length + "。",
    });
    if (!yes) return;

    busy = true;
    say("envguardMsg", "恢复中…（" + pkgs.length + " 个包，请勿关闭 App）");
    try {
      // 索引随 $PREFIX 一起被清过 → 先补索引，再安装
      const cmd =
        'set -e; ' +
        'if [ ! -s "$PREFIX/var/vci-pkg/Packages" ]; then echo "→ 软件索引缺失，先更新索引…"; vci-pkg update; fi; ' +
        'echo "→ 开始恢复 ' + pkgs.length + ' 个包…"; ' +
        'vci-pkg install ' + pkgs.map(shq).join(" ");
      const r = await Bridge.shellRun(wsRoot(), cmd, RESTORE_TIMEOUT);
      const out = String((r && (r.stdout || r.stderr)) || "");
      const code = (r && typeof r.exit !== "undefined") ? r.exit : "?";
      if (r && r.exit === 0) {
        say("envguardMsg", "✓ 恢复完成（" + pkgs.length + " 个包）。", "var(--c-ok)");
        if (typeof toast === "function") toast("已从备份恢复 " + pkgs.length + " 个包 ✓");
      } else {
        say("envguardMsg", "恢复中断（退出码 " + code + "）：" + out.slice(-300), "var(--c-danger)");
      }
      ENV.lastRestoreLog = out.slice(-4000);
    } catch (e) {
      say("envguardMsg", "恢复异常：" + (e.message || e), "var(--c-danger)");
    } finally {
      busy = false;
      renderBackupSection();
    }
  }

  async function deleteBackup(name) {
    const yes = await appConfirm("删除这个备份？\n\n" + name + "\n\n删除后无法找回该备份（已装的包不受影响）。", { okText: "删除", danger: true });
    if (!yes) return;
    try { Bridge.fsDelete(backupDir() + "/" + name); } catch (e) {}
    renderBackupSection();
  }

  function say(id, text, color) {
    const n = el(id);
    if (!n) return;
    n.textContent = text || "";
    n.style.color = color || "";
  }

  // ============================================================
  // 5) UI：设置弹窗常驻 ×
  // ============================================================
  function injectStickyClose() {
    const box = el("settingsBox");
    if (!box || el("settingsCloseSticky")) return;
    const b = document.createElement("button");
    b.id = "settingsCloseSticky";
    b.type = "button";
    b.textContent = "✕";
    b.title = "关闭设置（常驻，滚动时也在）";
    b.onclick = (e) => { e.stopPropagation(); el("settingsModal").classList.add("hidden"); };
    box.insertBefore(b, box.firstChild);
  }

  // ============================================================
  // 6) UI：设置页「已安装的包 · 备份与恢复」区
  // ============================================================
  function injectSection() {
    const box = el("settingsBox");
    if (!box || el("envguardSection")) return;
    const w = document.createElement("div");
    w.id = "envguardSection";
    w.innerHTML =
      '<label style="margin-top:10px;">已安装的包 · 备份与恢复</label>' +
      '<div class="hint">重装终端环境会清空整个 Linux 环境并丢掉已装包记录。本区在每次重装前<b>自动快照</b>，可随时一键恢复。' +
      '备份放在 <b>' + BACKUP_SUBDIR + '/</b>（在工作区里，重装环境不会丢）。</div>' +
      '<div id="envguardCard" class="envguardCard">读取中…</div>' +
      '<div class="row" style="gap:8px;flex-wrap:wrap;">' +
        '<button id="envguardBackup">立即备份当前包</button>' +
        '<button id="envguardRefresh">刷新</button>' +
        '<button id="envguardCopy">复制恢复命令</button>' +
      '</div>' +
      '<div id="envguardList" class="envguardList"></div>' +
      '<div id="envguardMsg" class="hint"></div>';
    // 放在「包管理状态卡」下面，语义聚合
    const anchor = el("pkgStatusCard");
    // 设置页改五分区后 pkgStatusCard 不再是 settingsBox 的直接子节点：
    // 以 anchor 自己的父容器为准插入（挂点 ID 不变，只换容器 —— P1-2 适配）
    if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(w, anchor.nextSibling);
    else box.appendChild(w);

    el("envguardBackup").onclick = (e) => { e.stopPropagation(); backupNow(); };
    el("envguardRefresh").onclick = (e) => { e.stopPropagation(); renderBackupSection(); };
    el("envguardCopy").onclick = (e) => { e.stopPropagation(); copyRestoreCmd(); };
  }

  async function renderBackupSection() {
    if (!el("envguardSection")) return;
    const card = el("envguardCard");
    card.textContent = "读取中…";

    const ins = await readInstalled();
    const debs = await debCacheInfo();
    const backups = listBackups();

    if (!ins.ok) {
      card.innerHTML = '<span style="color:var(--c-danger)">读不到包记录：' + esc(ins.error || "未知错误") +
        '</span><br><span class="hint">（终端环境未安装时属正常）</span>';
    } else {
      const names = ins.list.map(p => p.name);
      card.innerHTML =
        '当前已装：<b style="color:var(--c-ok)">' + ins.list.length + ' 个</b> 包' +
        '　｜　.deb 缓存：<b' + (debs ? ' style="color:var(--c-ok)"' : '') + '>' + debs + ' 个</b>' +
        (debs ? '<span class="hint">（缓存在 _shared，重装不丢 → 恢复通常无需重新下载）</span>'
              : '<span class="hint">（缓存为空，恢复时需要联网下载）</span>') +
        (names.length ? '<div class="envguardNames">' + esc(names.join("、")) + '</div>' : '');
    }

    const box = el("envguardList");
    if (!backups.length) {
      box.innerHTML = '<div class="hint">暂无备份。点「立即备份当前包」或直接重装环境（会自动快照）。</div>';
    } else {
      box.innerHTML = "";
      backups.forEach((b, i) => {
        const row = document.createElement("div");
        row.className = "envguardRow";
        row.innerHTML =
          '<span class="envguardWhen">' + esc(b.at ? human(b.at) : b.name) + '</span>' +
          '<span class="envguardCnt">' + b.count + ' 个包</span>' +
          '<span class="envguardTag">' + (b.auto ? "自动快照" : "手动备份") + '</span>';
        const rb = document.createElement("button");
        rb.textContent = "恢复"; rb.className = "envguardBtn primary"; rb.disabled = busy;
        rb.onclick = (e) => { e.stopPropagation(); restoreFrom(b.name); };
        const db = document.createElement("button");
        db.textContent = "删除"; db.className = "envguardBtn";
        db.onclick = (e) => { e.stopPropagation(); deleteBackup(b.name); };
        row.appendChild(rb); row.appendChild(db);
        box.appendChild(row);
      });
    }
  }

  /** 把恢复命令放到聊天区，方便用户在终端里自己跑（能看实时进度） */
  function copyRestoreCmd() {
    const backups = listBackups();
    if (!backups.length) { say("envguardMsg", "还没有备份。", "var(--c-warn)"); return; }
    const b = backups[0];
    const f = Bridge.fsRead(b.path + "/installed.db");
    if (!f || !f.ok) { say("envguardMsg", "读不到包清单。", "var(--c-danger)"); return; }
    const pkgs = String(f.content || "").split(/\r?\n/).map(l => l.trim().split(/\s+/)[0]).filter(Boolean);
    const cmd = "vci-pkg install " + pkgs.map(shq).join(" ");
    let copied = false;
    try {
      const ta = document.createElement("textarea");
      ta.value = cmd; ta.style.position = "fixed"; ta.style.opacity = "0";
      document.body.appendChild(ta); ta.select();
      copied = document.execCommand("copy");
      ta.remove();
    } catch (e) {}
    // 同时打到聊天区，方便直接长按复制
    try {
      if (typeof addMsg === "function") {
        addMsg("assistant", "📋 恢复命令（共 " + pkgs.length + " 个包，在终端里粘贴执行即可看到实时进度）\n\n" + cmd);
      }
    } catch (e) {}
    say("envguardMsg", copied ? "恢复命令已复制到剪贴板，同时已发到聊天区。" : "已把恢复命令发到聊天区（请长按复制）。", "var(--c-ok)");
  }

  // ============================================================
  // 启动
  // ============================================================
  const ENV = {};

  function init(tries) {
    tries = tries || 0;
    injectStickyClose();          // 最先做，且不依赖别的模块
    const ok = installGuards();
    const ok2 = patchInstallTerminal();
    const ok3 = guardBannerInstall();
    if ((!ok || !ok2 || !ok3) && tries < 12) {   // 等 app.js 的 bindEvents 跑完再挂
      setTimeout(() => init(tries + 1), 250);
      return;
    }
    injectSection();
    // 设置弹窗打开时刷新本区
    const bs = el("btnSettings");
    if (bs) bs.addEventListener("click", () => setTimeout(renderBackupSection, 60));
    renderBackupSection();
    // 注意：要写在 window.VCI_ENVGUARD 上（内部那个 ENV 只是临时状态袋，写它外部看不见）。
    // 其它模块（ai-models / vcix-skin）都用 window.XXX._loaded，保持同一口径便于自检。
    window.VCI_ENVGUARD._loaded = true;
    if (window.console) console.log("[envguard] 就绪：三道确认=" + ok + " installTerminal 已包装=" + ok2 + " 黄条已观察=" + ok3);
  }

  window.VCI_ENVGUARD = {
    init: () => init(0),
    backupNow: backupNow,
    restoreFrom: restoreFrom,
    listBackups: listBackups,
    readInstalled: readInstalled,
    snapshot: snapshotBeforeWipe,
    lastSnapshot: () => lastSnapshot,
  };

  window.addEventListener("load", () => setTimeout(() => { try { init(0); } catch (e) { console.error("[envguard] init 失败", e); } }, 600));
})();
