/* ============================================================
 * VCI 工作台 - 前端主逻辑
 * 架构：WebView UI + AndroidBridge(Kotlin) + Termux 执行环境
 * AI：OpenAI 兼容接口 + function calling Agent 循环
 * ============================================================ */

// ---------- 桥接封装 ----------
const Bridge = {
  // 同步接口（直接返回值）
  getWorkspaceRoot: () => AndroidBridge.getWorkspaceRoot(),
  hasAllFilesAccess: () => AndroidBridge.hasAllFilesAccess() === "true",
  termuxInstalled: () => AndroidBridge.termuxInstalled() === "true",
  fsList: (p) => JSON.parse(AndroidBridge.fsList(p)),
  fsRead: (p) => JSON.parse(AndroidBridge.fsRead(p)),
  fsWrite: (p, c) => JSON.parse(AndroidBridge.fsWrite(p, c)),
  fsMkdir: (p) => JSON.parse(AndroidBridge.fsMkdir(p)),
  fsDelete: (p) => JSON.parse(AndroidBridge.fsDelete(p)),
  fsRename: (a, b) => JSON.parse(AndroidBridge.fsRename(a, b)),
  fsCopy: (a, b) => JSON.parse(AndroidBridge.fsCopy(a, b)),
  fsReadBase64: (p) => JSON.parse(AndroidBridge.fsReadBase64(p)),
  // 图片 → 多模态 dataUrl（原生解码/EXIF旋转/缩放/JPEG压缩，视觉模型直传用）
  imageToDataUrl: (p, edge, q) => JSON.parse(AndroidBridge.imageToDataUrl(p, edge, q)),

  // USB Host（ST-Link/USB-TTL 烧录器：授权→打开→fd 暴露给 shell）
  usbList: () => JSON.parse(AndroidBridge.usbList()),
  usbOpen: (d) => JSON.parse(AndroidBridge.usbOpen(d)),
  usbClose: (fd) => JSON.parse(AndroidBridge.usbClose(String(fd))),

  // ST-Link 原生烧录（App 进程内实现 ST-Link/SWD 协议，无需终端环境）
  stlinkList: () => JSON.parse(AndroidBridge.stlinkList()),
  stlinkFlashCancel: (reqId) => JSON.parse(AndroidBridge.stlinkFlashCancel(reqId)),
  /** 现场表达式：常驻 SWD 会话的读写（{op,addr,len,hex,swdKhz} → {ok,...}） */
  stlinkMem: (json) => JSON.parse(AndroidBridge.stlinkMem(json)),
  popUsbAttached: () => JSON.parse(AndroidBridge.popUsbAttached()),

  // 超级岛（焦点通知）
  focusStart: (t, c) => JSON.parse(AndroidBridge.focusStart(t, c)),
  focusDone: (t, c) => JSON.parse(AndroidBridge.focusDone(t, c)),
  focusAsk: (t, c) => JSON.parse(AndroidBridge.focusAsk(t, c)),
  focusCancel: () => JSON.parse(AndroidBridge.focusCancel()),
  focusDiagnose: () => JSON.parse(AndroidBridge.focusDiagnose()),

  // 异步接口：Promise 化
  _pending: { http: {}, shell: {}, install: {}, dir: {}, pluginFile: {}, attach: {}, usb: {}, stlink: {}, photo: {}, dl: {} },
  _lastFlashReqId: "",

  httpPost(url, headers, body, timeoutSec = 300) {
    return new Promise((resolve) => {
      const id = "h" + Date.now() + Math.random().toString(36).slice(2);
      this._pending.http[id] = resolve;
      this._curHttp = id;   // 供「停止」立即取消
      AndroidBridge.httpPost(id, url, JSON.stringify(headers), body, timeoutSec);
    });
  },

  /** GET 请求（拉取模型列表用；服务商对 POST /models 会返 404/405） */
  httpGet(url, headers, timeoutSec = 30) {
    return new Promise((resolve) => {
      const id = "g" + Date.now() + Math.random().toString(36).slice(2);
      this._pending.http[id] = resolve;
      AndroidBridge.httpGet(id, url, JSON.stringify(headers), timeoutSec);
    });
  },

  /**
   * 流式下载到文件（v0.44 应用内更新用）。
   * 不能用 httpGet——它把整个 body 读成字符串，33MB 的 APK 会被 UTF-8 解码搅烂。
   * 进度经 window.__dlProgress 上报，完成经 window.__dlDone 落到这里的 promise。
   */
  httpDownload(url, destPath, expectBytes = 0) {
    return new Promise((resolve) => {
      const id = "d" + Date.now() + Math.random().toString(36).slice(2);
      this._pending.dl[id] = resolve;
      this._curDl = id;
      try {
        AndroidBridge.httpDownload(id, url, destPath, Number(expectBytes) || 0);
      } catch (e) {
        delete this._pending.dl[id];
        resolve({ ok: false, msg: String(e && e.message || e) });
      }
    });
  },

  /** 取消在途下载（半截文件由 Kotlin 侧删掉） */
  cancelDownload() {
    try { if (this._curDl) AndroidBridge.downloadCancel(this._curDl); } catch (e) {}
  },

  /** 安装已下载的 APK。同步返回 {ok|needPermission,error} */
  installApk(path) {
    try { return JSON.parse(AndroidBridge.installApk(path)); }
    catch (e) { return { ok: false, error: String(e && e.message || e) }; }
  },

  /**
   * 立即取消在途的 AI 请求与 shell 命令。
   * 不加这个的话，点「停止」还要等请求超时（默认 600s）才会真正停下——用户观感就是"点了没反应"。
   */
  cancelInflight() {
    try { if (this._curHttp) AndroidBridge.httpCancel(this._curHttp); } catch (e) {}
    try { if (this._curShell) AndroidBridge.shellCancel(this._curShell); } catch (e) {}
  },

  shellRun(workdir, command, timeoutSec = SHELL_TIMEOUT_DEFAULT) {
    // 唯一收口点：agent 的 shell_run / 插件的 shell.run / 终端手动执行都从这里过，
    // 统一夹进 [1, SHELL_TIMEOUT_MAX]，防止一个过大的 timeout_sec 把任务挂死（P1-⑥）
    const t = clampShellTimeout(timeoutSec);
    return new Promise((resolve) => {
      const id = "s" + Date.now() + Math.random().toString(36).slice(2);
      this._curShell = id;   // 供「停止」立即终止
      this._pending.shell[id] = resolve;
      AndroidBridge.shellRun(id, workdir, command, t);
    });
  },

  installTerminal() {
    return new Promise((resolve) => {
      const id = "i" + Date.now() + Math.random().toString(36).slice(2);
      this._pending.install[id] = resolve;
      AndroidBridge.installTerminal(id);
    });
  },

  pickProjectDir() {
    return new Promise((resolve) => {
      const id = "d" + Date.now() + Math.random().toString(36).slice(2);
      this._pending.dir[id] = resolve;
      AndroidBridge.pickProjectDir(id);
    });
  },

  pickPluginFile() {
    return new Promise((resolve) => {
      const id = "pf" + Date.now() + Math.random().toString(36).slice(2);
      this._pending.pluginFile[id] = resolve;
      AndroidBridge.pickPluginFile(id);
    });
  },

  /** 选附件（kind: image/file），系统选择器选完复制到 destDir 后回调 */
  pickAttachment(kind, destDir) {
    return new Promise((resolve) => {
      const id = "at" + Date.now() + Math.random().toString(36).slice(2);
      this._pending.attach[id] = resolve;
      AndroidBridge.pickAttachment(id, kind, destDir);
    });
  },

  /** 系统相机拍照（v0.31）：调起手机自带相机，结果经 __photoDone 异步回传 {ok,path,name|error} */
  cameraTakePhoto(destPath) {
    return new Promise((resolve) => {
      const id = "ph" + Date.now() + Math.random().toString(36).slice(2);
      this._pending.photo[id] = resolve;
      AndroidBridge.cameraTakePhoto(JSON.stringify({ reqId: id, destPath: destPath || "" }));
    });
  },

  /** 申请 USB 设备授权（系统弹框），结果回调 __usbDone */
  usbRequestPerm(device) {
    return new Promise((resolve) => {
      const id = "u" + Date.now() + Math.random().toString(36).slice(2);
      this._pending.usb[id] = resolve;
      AndroidBridge.usbRequestPerm(id, device);
    });
  },

  /** ST-Link 烧录：原生线程异步执行，进度经 __stlinkEvent 推送，终态(done/error) resolve */
  stlinkFlashStart(params, onEvent) {
    return new Promise((resolve) => {
      const id = "f" + Date.now() + Math.random().toString(36).slice(2);
      this._pending.stlink[id] = { resolve, onEvent };
      this._lastFlashReqId = id;
      let r;
      try { r = JSON.parse(AndroidBridge.stlinkFlashStart(JSON.stringify(Object.assign({}, params, { reqId: id })))); }
      catch (e) { r = { ok: false, error: String(e) }; }
      if (!r.ok) {
        delete this._pending.stlink[id];
        resolve({ stage: "error", msg: r.error || "启动失败" });
      }
    });
  },
};

// Kotlin 回调入口
window.__httpDone = (id, data) => {
  const r = Bridge._pending.http[id];
  if (Bridge._curHttp === id) Bridge._curHttp = null;
  if (r) { delete Bridge._pending.http[id]; r(data); }
};
window.__dlProgress = (id, data) => { onUpdateDownloadProgress(id, data); };
window.__dlDone = (id, data) => {
  const r = Bridge._pending.dl[id];
  if (Bridge._curDl === id) Bridge._curDl = null;
  if (r) { delete Bridge._pending.dl[id]; r(data); }
};
window.__shellDone = (id, data) => {
  const r = Bridge._pending.shell[id];
  if (Bridge._curShell === id) Bridge._curShell = null;
  if (r) { delete Bridge._pending.shell[id]; r(data); }
};
window.__installDone = (id, data) => {
  const r = Bridge._pending.install[id];
  if (r) { delete Bridge._pending.install[id]; r(data); }
};
window.__dirPicked = (id, data) => {
  const r = Bridge._pending.dir[id];
  if (r) { delete Bridge._pending.dir[id]; r(data); }
};
window.__pluginFilePicked = (id, data) => {
  const r = Bridge._pending.pluginFile[id];
  if (r) { delete Bridge._pending.pluginFile[id]; r(data); }
};
window.__attachPicked = (id, data) => {
  const r = Bridge._pending.attach[id];
  if (r) { delete Bridge._pending.attach[id]; r(data); }
};
window.__usbDone = (id, data) => {
  const r = Bridge._pending.usb[id];
  if (r) { delete Bridge._pending.usb[id]; r(data); }
};
// 相机拍照结果（原生 → JS）
window.__photoDone = (id, data) => {
  const r = Bridge._pending.photo[id];
  if (r) { delete Bridge._pending.photo[id]; r(data); }
};
// ST-Link 烧录进度/终态事件（Kotlin 烧录线程 → JS）
window.__stlinkEvent = (id, ev) => {
  const p = Bridge._pending.stlink[id];
  if (!p) return;
  if (p.onEvent) { try { p.onEvent(ev); } catch (e) {} }
  if (ev.stage === "done" || ev.stage === "error") {
    delete Bridge._pending.stlink[id];
    p.resolve(ev);
  }
};
// USB 设备插入（manifest 弹起 App → MainActivity → JsBridge）
window.__usbAttached = (dev) => { try { onUsbAttached(dev); } catch (e) { console.warn("usbAttached", e); } };

/** USB 插入提示：ST-Link 插入拉起 App 时，打开设置页烧录区（对齐 QGC 的插入即弹体验） */
function onUsbAttached(dev) {
  if (!dev || !dev.name) return;
  const label = dev.product || dev.name;
  if (!dev.stlink) { toast(`检测到 USB 设备「${label}」`); return; }
  toast(`检测到 ST-Link「${label}」，可烧录 STM32 固件`);
  const m = $("settingsModal");
  if (m) m.classList.remove("hidden");
  try { renderStlinkBox(); } catch (e) {}
  const box = $("stlinkBox");
  if (box && box.scrollIntoView) box.scrollIntoView({ behavior: "smooth", block: "center" });
}

// ---------- STM32 原生烧录面板（设置页） ----------
let stlinkFlashing = false;
let stlinkFwPath = "";      // 已选固件绝对路径
let stlinkReqId = "";       // 当前烧录请求 id（取消用）
let stlinkLines = [];       // 进度日志行（重渲染后恢复）

function stlinkProgEl() { const b = $("stlinkBox"); return b ? b.querySelector(".stlinkProg") : null; }

async function renderStlinkBox() {
  const box = $("stlinkBox");
  if (!box) return;
  let res;
  try { res = Bridge.stlinkList(); } catch (e) { res = { ok: false, error: String(e) }; }
  if (!res.ok) {
    // PC 桥没有原生 USB 枚举：给一句人话，不再裸奔红色 TypeError（P1-2 清理）
    const unsupported = /is not a function|is not defined|undefined/.test(String(res.error || ""));
    box.innerHTML = unsupported
      ? `<div style="font-size:12px;color:var(--c-text-dim);">当前环境不支持 USB 枚举（PC 桥模式）——ST-Link 烧录请在安卓设备上使用。</div>`
      : `<div style="font-size:12px;color:var(--c-danger);">ST-Link 枚举失败：${esc(res.error || "未知错误")}</div>`;
    return;
  }
  const probes = res.probes || [];
  box.innerHTML = "";
  if (!probes.length) {
    box.innerHTML = `<div style="font-size:12px;color:var(--c-text-dim);">未检测到 ST-Link（插入后自动弹起本页；ST-Link V2 / V2-1 / V3 均支持）</div>`;
    return;
  }
  probes.forEach((p) => {
    const row = document.createElement("div");
    row.style.cssText = "display:flex;justify-content:space-between;align-items:center;margin:4px 0;gap:8px;";
    const name = document.createElement("span");
    name.style.cssText = "font-size:12px;flex:1;overflow:hidden;text-overflow:ellipsis;";
    name.textContent = `${p.product || p.name}（${p.vid}:${p.pid}）`;
    name.title = p.name;
    const right = document.createElement("span");
    right.style.cssText = "display:flex;gap:6px;align-items:center;flex-shrink:0;";
    if (!p.permitted) {
      const btnPerm = document.createElement("button");
      btnPerm.textContent = "授权";
      btnPerm.onclick = async () => {
        const r = await Bridge.usbRequestPerm(p.name);
        toast(r && r.granted ? "ST-Link 授权成功 ✓" : "授权失败：" + ((r && r.error) || "用户拒绝"));
        renderStlinkBox();
      };
      right.appendChild(btnPerm);
    } else if (stlinkFlashing) {
      const btnCancel = document.createElement("button");
      btnCancel.textContent = "取消烧录";
      btnCancel.onclick = () => { try { Bridge.stlinkFlashCancel(stlinkReqId); } catch (e) {} };
      right.appendChild(btnCancel);
    } else {
      right.innerHTML = `<span style="color:var(--c-ok);font-size:12px;">✓ 已授权</span>`;
      const btnPick = document.createElement("button");
      btnPick.textContent = stlinkFwPath ? "重选固件" : "选固件";
      btnPick.onclick = async () => {
        const r = await Bridge.pickAttachment("file", State.workspace + "/inbox");
        if (r && r.ok) { stlinkFwPath = r.path; toast("固件已选: " + r.name); renderStlinkBox(); }
        else if (r && r.error && r.error !== "已取消") toast("选择失败: " + r.error);
      };
      right.appendChild(btnPick);
      const btnFlash = document.createElement("button");
      btnFlash.textContent = "烧录";
      btnFlash.disabled = !stlinkFwPath;
      btnFlash.onclick = () => startStlinkFlash(p);
      right.appendChild(btnFlash);
    }
    row.appendChild(name);
    row.appendChild(right);
    box.appendChild(row);
  });
  if (stlinkFwPath && !stlinkFlashing) {
    const fw = document.createElement("div");
    fw.style.cssText = "font-size:11px;color:var(--c-text-dim);overflow:hidden;text-overflow:ellipsis;";
    fw.textContent = "固件：" + stlinkFwPath;
    box.appendChild(fw);
  }
  const prog = document.createElement("div");
  prog.className = "stlinkProg";
  prog.style.cssText = "font-size:12px;color:var(--c-text);margin-top:4px;white-space:pre-wrap;" + (stlinkLines.length ? "" : "display:none;");
  prog.textContent = stlinkLines.join("\n");
  box.appendChild(prog);
}

async function startStlinkFlash(probe) {
  if (stlinkFlashing || !stlinkFwPath) return;
  stlinkFlashing = true;
  stlinkLines = [];
  const pr = Bridge.stlinkFlashStart(
    { deviceName: probe.name, filePath: stlinkFwPath },
    (e) => {
      stlinkLines.push(`[${e.stage}${e.pct != null ? " " + e.pct + "%" : ""}] ${e.msg || ""}`);
      if (stlinkLines.length > 40) stlinkLines.shift();
      const el = stlinkProgEl();
      if (el) { el.style.display = "block"; el.textContent = stlinkLines.join("\n"); }
    }
  );
  stlinkReqId = Bridge._lastFlashReqId;
  renderStlinkBox();
  const ev = await pr;
  stlinkFlashing = false;
  if (ev.stage === "error") {
    stlinkLines.push("❌ " + (ev.msg || "烧录失败"));
    toast("烧录失败：" + (ev.msg || ""));
  } else {
    stlinkLines.push("✅ " + (ev.msg || "烧录完成"));
    toast("烧录完成 ✓");
  }
  renderStlinkBox();
}
window.__onResume = () => checkEnvironment();

/** 窗口尺寸/模式变化（小窗拖角拉伸、进出小窗、旋转）：刷新编辑器、布局、浏览器停靠 */
window.__onWindowResize = (multiWindow) => {
  State.miniWindow = multiWindow === 1 ? true : multiWindow === 0 ? false : State.miniWindow;
  if (cm) cm.refresh();
  ModuleBus.rebuildSplitters();
  RailMap.render();
  scheduleDockSync();
};

// ---------- 全局状态 ----------
const State = {
  rootWorkspace: "",   // 大工作区 /sdcard/VCodingProjects（固定默认根）
  workspace: "",       // 当前项目根目录（绝对路径，可为任意已注册目录）
  currentProject: "",  // 当前项目显示名，"" = 工作区根目录
  projects: [],        // 系统选择器注册的外部项目 [{name, path}]
  currentFile: null,
  dirty: false,
  viewerMode: false,   // 中间区域是否处于媒体预览模式
  webOpen: false,      // 右侧原生浏览器面板是否打开
  pickArmed: false,    // 点选修改模式：🎯 开关状态
  regionArmed: false,  // 圈选修改模式：⬜ 开关状态
  miniWindow: false,   // 是否处于小窗（freeform）模式
  agentRunning: false,
  agentAbort: false,
  planMode: true,      // PLAN=先出计划等批准；ACT=直接执行（持久化到 localStorage）
  guideNow: false,     // 引导开关（0.45.0）：亮=按⏎立即发（中断当前任务）；灭=排队（默认）
  guidePending: null,  // 引导打断时暂存的那条，等 agentLoop 的 finally 接手
  chatHistory: [],   // OpenAI messages 格式
  projectContext: "", // 项目上下文（README / context.md 等自动注入，对用户不可见）
  sessionId: "",      // 当前会话 id（chats/<id>.json）
  sessionCreated: 0,  // 当前会话创建时间
  fileClipboard: null, // W5：文件剪贴板 {path, mode:'copy'|'cut'}
  sendQueue: [],       // 0.42.0 运行中排队待发：[{text, images?, at}]（images 只在内存，不落盘）
};

// ---------- 工具函数 ----------
const $ = (id) => document.getElementById(id);
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// ---------- 环境自检 ----------
function checkEnvironment() {
  const banner = $("envBanner");
  const problems = [];

  if (!Bridge.hasAllFilesAccess()) {
    problems.push(`⚠️ 未获得「所有文件访问」权限，无法读写工作区。 <button id="btnGrantFiles">去授权</button>（在系统页面打开开关后返回即可）`);
  }
  try {
    const ts = JSON.parse(AndroidBridge.terminalStatus());
    if (!ts.installed) {
      if (ts.installing) {
        problems.push(`⏳ 正在安装终端环境（解压约 30MB，请稍候）…`);
      } else if (ts.arch && ts.arch !== "aarch64") {
        problems.push(`⚠️ 终端环境未安装。当前设备 CPU 为 ${ts.arch}：首次安装需联网下载对应环境包（约 35MB）。 <button id="btnEnvInstall">立即安装</button>`);
      } else {
        problems.push(`⚠️ 终端环境未安装。App 已内置离线安装包（约 30MB），无需联网。 <button id="btnEnvInstall">立即安装</button>`);
      }
    }
  } catch (e) {}

  if (problems.length) {
    banner.innerHTML = problems.join("<br>");
    banner.classList.remove("hidden");
    const b = $("btnEnvInstall");
    if (b) b.onclick = installTerminalEnv;
    const g = $("btnGrantFiles");
    if (g) g.onclick = () => { AndroidBridge.requestAllFilesAccess(); };
  } else {
    banner.classList.add("hidden");
  }
}

// 从系统授权页返回前台时自动复检（黄条消失 / 提示仍在）
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) checkEnvironment();
});
window.addEventListener("focus", () => checkEnvironment());

// 一键安装内置终端环境
async function installTerminalEnv() {
  const banner = $("envBanner");
  banner.innerHTML = "⏳ 正在安装终端环境（解压约 30MB，请勿关闭 App）…";
  banner.classList.remove("hidden");
  try {
    const r = await Bridge.installTerminal();
    if (r.ok) {
      banner.classList.add("hidden");
      toast("终端环境安装完成 ✓");
      checkEnvironment();
    } else {
      banner.innerHTML = `❌ ${esc(r.msg || "安装失败")} <button id="btnEnvInstall">重试</button>`;
      const b = $("btnEnvInstall");
      if (b) b.onclick = installTerminalEnv;
    }
  } catch (e) {
    banner.innerHTML = `❌ 安装异常: ${esc(e.message)} <button id="btnEnvInstall">重试</button>`;
    const b = $("btnEnvInstall");
    if (b) b.onclick = installTerminalEnv;
  }
}

// ---------- 软件更新提醒（0.42.0） ----------
/**
 * 查 GitHub Releases 有没有新版。三条硬约束：
 *  1) **静默失败**——断网 / 被墙 / 限流一律不打扰用户；更新提醒是锦上添花，不是开机自检项；
 *  2) **6 小时最多查一次**——未认证的 GitHub API 每 IP 每小时只有 60 次配额；
 *  3) **忽略过的版本不再提醒**，否则同一条会天天弹到用户烦。
 */
const UPDATE_CHECK = {
  api: "https://api.github.com/repos/LiuBaiPang/VCI/releases/latest",
  // 直连 api.github.com 在国内常不通 → 复用终端环境那套镜像前缀（ghfast.top 等）
  mirrors: ["https://ghfast.top/", "https://gh-proxy.com/", "https://ghproxy.net/"],
  intervalMs: 6 * 3600 * 1000,
  timeoutSec: 12,
};

/** "v0.42.0" / "0.42.0" → [0,42,0]；认不出返回 null（宁可不提醒，也不误报） */
function parseVersionTag(tag) {
  const m = String(tag == null ? "" : tag).trim().match(/^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/i);
  if (!m) return null;
  return [Number(m[1]), Number(m[2] || 0), Number(m[3] || 0)];
}

/** latest 是否比 current 新（逐段数值比；任一端认不出 → false，不误报） */
function isNewerVersion(latest, current) {
  const a = parseVersionTag(latest), b = parseVersionTag(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}

/** 依次尝试直连与镜像，返回第一个可解析的 release 对象；全失败返回 null */
async function fetchLatestRelease() {
  const urls = [UPDATE_CHECK.api].concat(UPDATE_CHECK.mirrors.map(m => m + UPDATE_CHECK.api));
  for (const u of urls) {
    try {
      const r = await Bridge.httpGet(u, { "Accept": "application/vnd.github+json" }, UPDATE_CHECK.timeoutSec);
      if (!r || Number(r.status) !== 200 || !r.body) continue;
      const j = JSON.parse(r.body);
      if (j && j.tag_name) return j;
    } catch (e) { /* 换下一个源 */ }
  }
  return null;
}

/**
 * 更新包下载状态机。
 *
 * 原来那个按钮叫「查看 / 下载」，动作是跳**内置浏览器面板**——面板没起来时，
 * 用户看到的就是"点了没反应"。改成直接把 APK 下到工作区根目录的 `VCI更新/`，
 * 下完给「立即安装」；浏览器降级入口保留在失败态里，不当主路径。
 */
const UPDATE_DIR_NAME = "VCI更新";
const UpdateDl = {
  rel: null, latest: "", cur: "", state: "ready",
  dest: "", name: "", done: 0, total: 0, err: "", cancelled: false,
  _text: null, _fill: null,
};

/** 下载地址候选：直连优先，再逐个走与终端环境同一套国内镜像 */
function updateDlCandidates(url) {
  const u = String(url || "");
  if (!u) return [];
  return [u].concat(UPDATE_CHECK.mirrors.map(m => m + u));
}

/**
 * 从 release 里挑 APK 资产；没有 assets 就按 GitHub 固定的资产命名规则拼一个兜底地址。
 * 返回 null 只有一种情况：连 tag 都没有（那就无从下载）。
 */
function pickUpdateAsset(rel) {
  const ver = String((rel && rel.tag_name) || "").trim().replace(/^v/i, "");
  // 必须是能解析的版本号：`VCI-GLASS-2` 这类分支标签去掉开头的 V 会剩 `CI-GLASS-2`，
  // 拿它拼 URL 只会 404，还让人以为"下载失败是网络问题"
  if (!parseVersionTag(ver)) return null;
  const list = (rel && Array.isArray(rel.assets)) ? rel.assets : [];
  const apk = list.find(a => a && /\.apk$/i.test(String(a.name || a.browser_download_url || "")));
  // 体积即使在「没有 URL」的分支里也要取到——Kotlin 侧拿它做字节数校验
  const name = apk && apk.name ? String(apk.name) : `VCI-Workbench-v${ver}-release.apk`;
  const size = apk && Number(apk.size) > 0 ? Number(apk.size) : 0;
  const url = apk && apk.browser_download_url
    ? String(apk.browser_download_url)
    : `https://github.com/LiuBaiPang/VCI/releases/download/v${ver}/${name}`;
  return { url, name, size };
}

function fmtBytes(n) {
  const b = Number(n) || 0;
  if (b >= 1048576) return (b / 1048576).toFixed(1) + " MB";
  if (b >= 1024) return Math.round(b / 1024) + " KB";
  return b + " B";
}

/** Kotlin 侧的进度回调落到这里（那边已节流到 200ms 一次） */
function onUpdateDownloadProgress(id, data) {
  const d = UpdateDl;
  if (d.state !== "downloading" || d.reqId !== id) return;
  const done = Number(data && data.done);
  if (done > 0) d.done = done;
  const total = Number(data && data.total);
  if (total > 0) d.total = total;
  // 就地改文本与进度条宽度，别每次重画整条横幅——重画会把「取消」按钮换掉，正点的时候会点空
  if (d._text) d._text.textContent = downloadLabel();
  if (d._fill) d._fill.style.width = d.total > 0
    ? Math.min(100, (d.done * 100) / d.total).toFixed(1) + "%" : "6%";
}

function downloadLabel() {
  const d = UpdateDl;
  return `⬇️ 正在下载 v${d.latest}… ${fmtBytes(d.done)}` +
    (d.total > 0 ? " / " + fmtBytes(d.total) : "");
}

/**
 * 更新包**固定落在工作区根**，不是当前打开的项目。
 *
 * 0.45.1 实测反馈：原来写的是 `State.workspace`，而它会跟着所选项目变——
 * 可能是 `VCodingProjects` 下的子目录，甚至是用户在外面注册的项目根，
 * 于是安装包被下到了「当前项目根目录」，在文件树的工作区根上根本找不到。
 * 固定根是 `State.rootWorkspace`（启动时 `Bridge.getWorkspaceRoot()` 定死，不随切项目变化）。
 */
function updateDir() {
  const root = State.rootWorkspace || State.workspace || "";
  return root + "/" + UPDATE_DIR_NAME;
}

function showUpdateBanner(rel, latest, cur) {
  Object.assign(UpdateDl, {
    rel, latest, cur, state: "ready",
    dest: "", name: "", done: 0, total: 0, err: "", cancelled: false,
    _text: null, _fill: null,
  });
  paintUpdateBanner();
}

function paintUpdateBanner() {
  const b = $("updateBanner");
  if (!b) return;
  const d = UpdateDl;
  b.innerHTML = "";
  // 必须显式摘掉 hidden：HTML 里这个节点默认就是 hidden，
  // 漏了这句按钮照样在 DOM 里（querySelectorAll 查得到），但用户什么都看不见——
  // 症状和「点了没反应」一模一样。真机回归时 bannerShown 就是靠它抓出来的。
  b.classList.remove("hidden");
  d._text = null; d._fill = null;
  const text = (t) => {
    const e = document.createElement("span");
    e.className = "uText";
    e.textContent = t;
    b.appendChild(e);
    return e;
  };
  const btn = (label, fn, cls) => {
    const e = document.createElement("button");
    if (cls) e.className = cls;
    e.textContent = label;
    e.onclick = fn;
    b.appendChild(e);
    return e;
  };
  const closeBtn = () => btn("✕", () => b.classList.add("hidden"), "uX");

  if (d.state === "downloading") {
    d._text = text(downloadLabel());
    const bar = document.createElement("span");
    bar.className = "uBar";
    d._fill = document.createElement("i");
    d._fill.style.width = d.total > 0
      ? Math.min(100, (d.done * 100) / d.total).toFixed(1) + "%" : "6%";
    bar.appendChild(d._fill);
    b.appendChild(bar);
    btn("取消", () => {
      d.cancelled = true;
      try { Bridge.cancelDownload(); } catch (e) { warnCtx("update.cancel", e); }
    });
    return;
  }
  if (d.state === "done") {
    text(`✅ 已下载到 ${UPDATE_DIR_NAME}/${d.name}`);
    btn("立即安装", () => installUpdate());
    closeBtn();
    return;
  }
  if (d.state === "error") {
    text(`❌ 下载失败：${d.err || "未知错误"}`);
    btn("重试", () => startUpdateDownload());
    btn("改用浏览器", () => openReleasePage());
    closeBtn();
    return;
  }
  text(`⬆️ 发现新版本 v${d.latest}（当前 v${d.cur}）` + (d.rel && d.rel.name ? " · " + d.rel.name : ""));
  btn("下载更新", () => startUpdateDownload());
  btn("忽略此版本", () => {
    try { localStorage.setItem("vci.update.dismissed", d.latest); } catch (e) {}
    b.classList.add("hidden");
    toast("已忽略 v" + d.latest);
  });
  closeBtn();
}

/** 降级入口：还是走原来的内置浏览器面板 */
function openReleasePage() {
  try {
    AndroidBridge.webOpen((UpdateDl.rel && UpdateDl.rel.html_url) ||
      "https://github.com/LiuBaiPang/VCI/releases/latest");
  } catch (e) { warnCtx("update.open", e); }
}

async function startUpdateDownload() {
  const d = UpdateDl;
  const asset = pickUpdateAsset(d.rel);
  if (!asset) {
    d.state = "error"; d.err = "Release 里没找到 APK 资产"; paintUpdateBanner(); return;
  }
  try { Bridge.fsMkdir(updateDir()); } catch (e) { warnCtx("update.mkdir", e); }
  const dest = updateDir() + "/" + asset.name;
  Object.assign(d, {
    state: "downloading", done: 0, total: asset.size,
    dest, name: asset.name, err: "", cancelled: false, reqId: "",
  });
  paintUpdateBanner();

  for (const u of updateDlCandidates(asset.url)) {
    const p = Bridge.httpDownload(u, dest, asset.size);
    // reqId 在 httpDownload 内部生成，这里拿不到 → 用 _curDl 对齐进度回调
    d.reqId = Bridge._curDl || "";
    const r = await p;
    if (d.cancelled) {
      d.state = "ready"; d.cancelled = false; paintUpdateBanner();
      toast("已取消下载");
      return;
    }
    if (r && r.ok) {
      d.state = "done";
      d.dest = String(r.path || dest);
      paintUpdateBanner();
      toast(`✅ 更新包已下载到 ${UPDATE_DIR_NAME}/${asset.name}`);
      return;
    }
    d.err = String((r && (r.msg || r.error)) || "下载失败");
  }
  d.state = "error";
  paintUpdateBanner();
  warnCtx("update.download:" + asset.name, d.err);
}

function installUpdate() {
  const d = UpdateDl;
  if (!d.dest) { toast("还没有下载完成的更新包"); return; }
  const r = Bridge.installApk(d.dest);
  if (r && r.ok) { toast("已唤起系统安装界面"); return; }
  if (r && r.needPermission) { toast(r.msg || "请先允许安装未知应用"); return; }
  toast("❌ " + String((r && (r.error || r.msg)) || "安装失败"));
}

async function checkForUpdate(opts) {
  const manual = !!(opts && opts.manual);
  try {
    if (State.agentRunning) { // 检查会占用 _curHttp，别和任务抢「停止」的取消通道
      if (manual) toast("任务运行中，等本轮结束再检查更新");
      return;
    }
    const cur = String(AndroidBridge.getAppVersion() || "");
    if (!parseVersionTag(cur)) return; // PC 桥 / 未知版本不比
    const last = Number(localStorage.getItem("vci.update.lastAt") || 0);
    if (!manual && Date.now() - last < UPDATE_CHECK.intervalMs) return;
    try { localStorage.setItem("vci.update.lastAt", String(Date.now())); } catch (e) {}
    if (manual) toast("正在检查更新…");
    const rel = await fetchLatestRelease();
    if (!rel) {
      if (manual) toast("检查更新失败：网络不通或 GitHub 不可达");
      return;
    }
    const latest = String(rel.tag_name || "").replace(/^v/i, "");
    if (!isNewerVersion(latest, cur)) {
      if (manual) toast(`已是最新版本（v${cur}）`);
      return;
    }
    if (!manual && localStorage.getItem("vci.update.dismissed") === latest) return;
    showUpdateBanner(rel, latest, cur);
  } catch (e) { warnCtx("checkForUpdate", e); }
}

// ---------- 文件树 ----------
async function loadTree(dir, container) {
  const res = Bridge.fsList(dir);
  if (!res.ok) {
    container.innerHTML = `<div class="treeItem">❌ ${esc(res.error || "读取失败")}</div>`;
    return;
  }
  container.innerHTML = "";
  let shown = 0;
  for (const item of res.items) {
    if (item.name === ".vci-jobs" || item.name === ".vci") continue;
    const div = document.createElement("div");
    div.className = "treeItem";
    div.dataset.path = item.path;
    div.dataset.isDir = item.isDir ? "1" : "";
    div.innerHTML = `<span class="icon">${item.isDir ? "📁" : fileIcon(item.name)}</span>${esc(item.name)}`;
    if (State.fileClipboard && State.fileClipboard.mode === "cut" && State.fileClipboard.path === item.path) {
      div.classList.add("cutPending"); // W5：剪切中的文件/文件夹半透明提示，粘贴或取消后刷新即消失
    }
    container.appendChild(div);

    if (item.isDir) {
      const child = document.createElement("div");
      child.className = "treeChildren hidden";
      container.appendChild(child);
      div.onclick = (e) => {
        e.stopPropagation();
        if (div.__lpSuppress) return; // W5：刚拖完手指抬起，忽略这次误触的点击
        if (child.classList.contains("hidden")) {
          child.classList.remove("hidden");
          if (!child.dataset.loaded) { loadTree(item.path, child); child.dataset.loaded = "1"; }
        } else {
          child.classList.add("hidden");
        }
      };
    } else {
      div.onclick = (e) => {
        e.stopPropagation();
        if (div.__lpSuppress) return;
        openFile(item.path);
      };
    }
    // 长按 / 右键 → 文件菜单（新建/复制/剪切/粘贴/复制路径/重命名/删除/侧边栏预览）
    attachFileMenu(div, item.path, item.isDir);
    // W5：长按拖动 → 移动文件/文件夹到目标文件夹
    attachFileDrag(div, item.path, item.isDir);
    shown++;
  }
  // 空状态引导（P2-2）：不再是一块纯空白，告诉用户是空的、下一步点哪
  if (!shown && container === $("fileTree")) {
    container.innerHTML = '<div class="treeEmpty">📂 这个目录还没有文件<br><span>点上方「+文」新建第一个文件</span></div>';
  }
}

// ---------- 文件树长按/右键菜单（W5：新建/复制/剪切/粘贴/复制路径/重命名/删除/侧边栏预览） ----------
let fileCtxMenu = null;
function closeFileMenu() {
  fileCtxMenu?.remove(); fileCtxMenu = null;
  document.getElementById("ctxBackdrop")?.remove(); // 背板随菜单一起走（P2-2）
}

function dirnameOf(p) { const i = p.lastIndexOf("/"); return i > 0 ? p.substring(0, i) : p; }
function basenameOf(p) { return p.substring(p.lastIndexOf("/") + 1); }

function showFileMenu(x, y, path, isDir) {
  closeFileMenu();
  const baseDir = isDir ? path : dirnameOf(path); // 新建文件/文件夹的落地目录：右键的是文件夹本身，或文件所在的父目录
  fileCtxMenu = document.createElement("div");
  fileCtxMenu.id = "fileCtxMenu";
  const clip = State.fileClipboard;
  const items = [
    ["📎 加入对话", () => {
      const inp = $("chatInput");
      inp.value = (inp.value ? inp.value.replace(/\s+$/, "") + " " : "") + path;
      inp.focus();
      toast("路径已加入输入框，补充描述后发送");
    }],
    ["🆕 新建文件", async () => {
      // 落点写进标题 + 空值拦截（UX 改造 P1-1/P1-3）
      const at = baseDir.startsWith(State.workspace) ? "工作区/" + baseDir.slice(State.workspace.length).replace(/^\//, "") : baseDir;
      const name = await appPrompt("新建文件 · 将创建到 " + (at || "工作区根目录") + "/", "", "文件名，例如 index.html", {
        validate: (v) => String(v || "").trim() ? "" : "文件名不能为空——请输入名字，或点「取消」",
      });
      if (!name) return;
      const r = Bridge.fsWrite(baseDir + "/" + name, "");
      if (r.ok) { refreshTree(); openFile(baseDir + "/" + name); toast("已创建 " + name); } else toast(r.error);
    }],
    ["🆕 新建文件夹", async () => {
      const at = baseDir.startsWith(State.workspace) ? "工作区/" + baseDir.slice(State.workspace.length).replace(/^\//, "") : baseDir;
      const name = await appPrompt("新建文件夹 · 将创建到 " + (at || "工作区根目录") + "/", "", "文件夹名", {
        validate: (v) => String(v || "").trim() ? "" : "文件夹名不能为空——请输入名字，或点「取消」",
      });
      if (!name) return;
      const r = Bridge.fsMkdir(baseDir + "/" + name);
      if (r.ok) { refreshTree(); toast("已创建文件夹 " + name); } else toast(r.error);
    }],
    ["📋 复制", () => {
      State.fileClipboard = { path, mode: "copy" };
      toast("已复制，选择目标文件夹后「粘贴」");
    }],
    ["✂️ 剪切", () => {
      State.fileClipboard = { path, mode: "cut" };
      refreshTree();
      toast("已剪切，选择目标文件夹后「粘贴」");
    }],
    ["📌 粘贴" + (clip ? "" : "（剪贴板为空）"), () => {
      if (!clip) { toast("剪贴板为空"); return; }
      const dest = baseDir + "/" + basenameOf(clip.path);
      const r = clip.mode === "copy" ? Bridge.fsCopy(clip.path, dest) : Bridge.fsRename(clip.path, dest);
      if (r.ok) { if (clip.mode === "cut") State.fileClipboard = null; refreshTree(); toast("已粘贴 ✓"); }
      else toast(r.error);
    }, !clip],
    ["🔗 复制路径", () => {
      copyTextAny(path, () => toast("路径已复制 ✓"));
    }],
    ["✏️ 重命名", async () => {
      const name = await appPrompt("重命名", basenameOf(path), "新名称");
      if (!name || name === basenameOf(path)) return;
      const r = Bridge.fsRename(path, dirnameOf(path) + "/" + name);
      if (r.ok) refreshTree(); else toast(r.error);
    }],
    ["👁 在侧边栏打开", () => { FilePreview.spawn(path); }],
    ["🗑 删除", async () => {
      const ok = await appConfirm(`确定删除「${basenameOf(path)}」？此操作不可撤销。`,
        { danger: true, okText: "删除" });
      if (!ok) return;
      const r = Bridge.fsDelete(path);
      if (r.ok) refreshTree(); else toast(r.error);
    }],
  ];
  // P2-2：按索引分组渲染（对象操作 / 剪贴板 / 危险隔离），删除红字独占一段；
  // 根目录禁用 重命名/剪切/删除；宽度自适应 + 背板防误触
  const isRoot = isDir && path === State.rootWorkspace;
  const groupDefs = [
    [null, [0, 1, 2, 7, 8]],          // 对象操作（新建×2、重命名、侧边栏预览）
    ["剪贴板", [3, 4, 5, 6]],
    ["危险操作", [9]],
  ];
  for (const [groupTitle, idxs] of groupDefs) {
    if (groupTitle) {
      const h = document.createElement("div");
      h.className = "fmGroup";
      h.textContent = groupTitle;
      fileCtxMenu.appendChild(h);
    }
    for (const i of idxs) {
      const [label, fn, disabled] = items[i];
      const btn = document.createElement("button");
      btn.textContent = label;
      if (i === 9) btn.classList.add("dangerItem");
      let dis = !!disabled;
      if (isRoot && (i === 7 || i === 4 || i === 9)) dis = true; // 根目录：不许重命名/剪切/删除
      if (dis) { btn.disabled = true; btn.style.opacity = ".4"; }
      btn.onclick = () => { closeFileMenu(); fn(); };
      fileCtxMenu.appendChild(btn);
    }
  }
  // 背板：点菜单外任意处即关，同时挡住下层误触（P2-2）
  const backdrop = document.createElement("div");
  backdrop.id = "ctxBackdrop";
  backdrop.onclick = closeFileMenu;
  document.body.appendChild(backdrop);
  document.body.appendChild(fileCtxMenu);
  // 宽度自适应（P2-2：去掉写死 180px，长项不再顶出屏幕右缘）
  const mw = fileCtxMenu.offsetWidth, mh = fileCtxMenu.offsetHeight;
  fileCtxMenu.style.left = Math.max(6, Math.min(x, window.innerWidth - mw - 8)) + "px";
  fileCtxMenu.style.top = Math.max(6, Math.min(y, window.innerHeight - mh - 10)) + "px";
}

function attachFileMenu(el, path, isDir) {
  // 鼠标右键
  el.oncontextmenu = (e) => {
    e.preventDefault();
    e.stopPropagation();
    showFileMenu(e.clientX, e.clientY, path, isDir);
  };
  // 触屏长按（500ms，移动或抬起则取消）
  let timer = null;
  el.addEventListener("touchstart", (e) => {
    el.__menuOpen = false;
    timer = setTimeout(() => {
      // 拖拽已在进行/刚结束就不弹菜单（与 longPressDrag 的位移阈值方案配套，P1-3）
      if (el.__lpSuppress || el.classList.contains("menuDragSrc")) return;
      showFileMenu(e.touches[0].clientX, e.touches[0].clientY, path, isDir);
      el.__menuOpen = true;
    }, 500);
  });
  el.addEventListener("touchend", () => clearTimeout(timer));
  el.addEventListener("touchmove", () => clearTimeout(timer));
}

// ---------- 文件树长按拖动 → 移动到目标文件夹（沿用 renderModMenu 的长按拖拽方案） ----------
function attachFileDrag(el, path, isDir) {
  let dropTarget = null;
  longPressDrag(el,
    (e) => {
      closeFileMenu();
      return makeDragGhost(el, e);
    },
    (e, g) => {
      g.move(e.clientX, e.clientY);
      const overEl = document.elementFromPoint(e.clientX, e.clientY)?.closest(".treeItem");
      document.querySelectorAll(".treeItem.dropHover").forEach(n => n.classList.remove("dropHover"));
      dropTarget = null;
      if (overEl && overEl !== el && overEl.dataset.isDir === "1") {
        overEl.classList.add("dropHover");
        dropTarget = overEl.dataset.path;
      }
    },
    (e, g) => {
      g.ghost.remove();
      document.querySelectorAll(".treeItem.dropHover").forEach(n => n.classList.remove("dropHover"));
      if (!dropTarget || dropTarget === dirnameOf(path)) { dropTarget = null; return; } // 未落到有效目标，或落回原目录：不移动
      const dest = dropTarget + "/" + basenameOf(path);
      const r = Bridge.fsRename(path, dest);
      if (r.ok) { refreshTree(); toast("已移动 ✓"); } else toast(r.error);
      dropTarget = null;
    });
}

function fileIcon(name) {
  const ext = name.split(".").pop().toLowerCase();
  const map = { html: "🌐", htm: "🌐", js: "📜", ts: "📜", css: "🎨", py: "🐍", java: "☕", kt: "☕", json: "📋", md: "📝", sh: "⚙️", xml: "📋", gradle: "🐘" };
  return map[ext] || "📄";
}

function refreshTree() {
  loadTree(State.workspace, $("fileTree"));
}

// ---------- 项目管理（根目录切换，支持系统任意位置） ----------
function loadProjects() {
  try { State.projects = JSON.parse(localStorage.getItem("vci.projects") || "[]"); } catch (e) { State.projects = []; }
}
function saveProjects() {
  localStorage.setItem("vci.projects", JSON.stringify(State.projects));
}

/**
 * 把持久化的外部项目根重新注册到 Kotlin 的 extraRoots（内存态，重启即丢）。
 * 必须在启动早期执行——否则外部项目会因"路径越界"失效，且被误判为已删除而回退。
 */
function registerRoots() {
  try { AndroidBridge.addAllowedRoot(State.workspace); } catch (e) {}
  // 插件路径安装等场景需要读取工作区外的常见目录（已持所有文件访问权限）
  try { AndroidBridge.addAllowedRoot("/sdcard"); } catch (e) {}
  for (const p of State.projects) {
    try { AndroidBridge.addAllowedRoot(p.path); } catch (e) {}
  }
}

function refreshProjectList() {
  const sel = $("projectSelect");
  sel.innerHTML = "";
  const addOpt = (label, path) => {
    const o = document.createElement("option");
    o.value = path; o.textContent = label;
    sel.appendChild(o);
  };
  addOpt("📂 工作区根目录", State.rootWorkspace);
  // 工作区内一级目录（P2-2：过滤 _ 开头的内部目录，别把 _modules/_plugins 当项目列出来）
  const r = Bridge.fsList(State.rootWorkspace);
  if (r.ok) {
    for (const it of r.items) {
      if (!it.isDir || it.name.startsWith(".") || it.name.startsWith("_")) continue;
      addOpt("📁 " + it.name, it.path);
    }
  }
  // 系统选择器注册的外部目录
  for (const p of State.projects) {
    if (p.path.startsWith(State.rootWorkspace)) continue;
    addOpt("🗂 " + p.name, p.path);
  }
  // 直达入口：新建/打开项目不再藏在 ☰ 菜单里（P2-2）
  addOpt("🆕 新建 / 打开项目…", "__newProject__");
  sel.value = State.workspace;
  if (sel.__rebuild) sel.__rebuild();   // 自绘下拉的显示文本跟随 value 变化
}

async function switchProject(path) {
  if (!path || path === State.workspace) { refreshProjectList(); return; }
  if (State.agentRunning) {
    if (!(await appConfirm("AI 正在执行任务，切换项目将中断。继续？", { okText: "继续切换" }))) { refreshProjectList(); return; }
    abortAgent();
  }
  if (State.dirty && !(await appConfirm("当前文件未保存，切换项目将丢失修改。继续？", { okText: "继续切换" }))) { refreshProjectList(); return; }
  try { AndroidBridge.addAllowedRoot(path); } catch (e) {} // 双保险：切换即注册
  saveChat(); // 保存旧项目对话
  State.workspace = path;
  State.currentProject = (path === State.rootWorkspace) ? "" : path.substring(path.lastIndexOf("/") + 1);
  State.currentFile = null;
  State.dirty = false;
  if (cm) cm.setValue("");
  hideViewer();
  syncFileTitles();
  // 所有终端切到新的根目录
  Terms.list.forEach(t => { t.cwd = path; });
  localStorage.setItem("vci.projectPath", path);
  refreshProjectList();
  refreshTree();
  restoreSession(); // 决定新项目的当前会话
  loadChat(); // 加载该会话
  loadProjectContext(); // 加载项目背景（.vci/context.md / README.md 等）
  toast("已切换到: " + (State.currentProject || "工作区根目录"));
}

// ---------- 新工程自动创建交接文档（.vci/context.md） ----------
// 目的：项目迁移到新设备/新会话后，新的 AI 能通过本文件快速了解工程背景。
// 内容会被下方 loadProjectContext() 自动读取注入 AI，随开发进展持续补充维护即可。
function ensureProjectHandoff(path, name) {
  const ctxPath = path + "/.vci/context.md";
  const exist = Bridge.fsRead(ctxPath);
  if (exist.ok && exist.content && exist.content.trim()) return; // 已有内容不覆盖
  Bridge.fsMkdir(path + "/.vci");
  const content = [
    "# 项目交接文档",
    "",
    "> 本文件由 VCI 在新建工程时自动生成，用于帮助新的 AI（尤其项目迁移到新设备后）快速了解本工程背景。",
    "> 内容会在打开工程时自动作为背景注入给 AI，请随着开发进展持续补充维护。",
    "",
    "## 基本信息",
    "- 项目名称：" + name,
    "- 根目录：" + path,
    "- 创建时间：" + new Date().toLocaleString(),
    "",
    "## 目录结构快照",
    "（新建工程，暂无内容。后续可让 AI 补充关键目录/文件说明。）",
    "",
    "## 待补充信息（请 AI 或用户在使用过程中逐步完善）",
    "- 项目目标是什么？",
    "- 当前进展到哪一步？",
    "- 有哪些关键文件/模块，分别负责什么？",
    "- 有没有需要注意的坑或约定？",
    "- 下一步计划是什么？",
    ""
  ].join("\n");
  Bridge.fsWrite(ctxPath, content);
}

// ---------- 项目上下文自动加载（.vci/context.md / README.md） ----------
function loadProjectContext() {
  State.projectContext = "";
  if (!State.workspace) return;
  const candidates = [
    ".vci/context.md", ".vci/context.txt",
    "README.md", "readme.md", "README.txt",
  ];
  for (const rel of candidates) {
    const r = Bridge.fsRead(State.workspace + "/" + rel);
    if (r.ok && r.content && r.content.trim()) {
      State.projectContext = r.content.trim().slice(0, 8000); // 限长防爆炸
      return;
    }
  }
}

// ---------- 对话持久化（按项目 + 多会话存储） ----------
const CHAT_MAX_MSGS = 200; // 本地存档上限：防单会话文件超 fsRead 2MB（工具结果单条≤8KB，200 条最坏约 1.6MB）

function chatsDir() { return State.workspace + "/.vci/chats"; }

function loadSessionIndex() {
  const r = Bridge.fsRead(chatsDir() + "/_index.json");
  if (r.ok) {
    try { const a = JSON.parse(r.content); if (Array.isArray(a)) return a; } catch (e) {}
  }
  return [];
}
function saveSessionIndex(idx) {
  Bridge.fsWrite(chatsDir() + "/_index.json", JSON.stringify(idx));
}

function sessionTitle() {
  const firstUser = State.chatHistory.find(m => m.role === "user");
  if (!firstUser) return "新对话";
  // 多模态消息的 content 是数组，取文本部分做标题
  const c = Array.isArray(firstUser.content)
    ? (firstUser.content.find(p => p && p.type === "text") || {}).text || ""
    : firstUser.content;
  return String(c).slice(0, 24) || "新对话";
}

/**
 * 统一错误留痕（v0.32.2 · P0-①）。
 *
 * 为什么需要它：本文件原有 122 个 catch，其中 77 个是空的——出错时既不上抛也不记日志，
 * 表现为"状态悄悄不对"（最典型：saveChat 整个包在 catch(e){} 里，存档失败用户完全不知情，
 * 正是「输出没被保存」那类投诉的成因）。参考 ZCode 自评根因 5「错误吞噬 + 兜底文化」。
 *
 * 规则：**关键路径的 catch 必须过这里**（存档、模型请求、桥调用、插件回包）；
 * 真正的 best-effort（清理临时文件、解析可选字段）可以继续静默，但要写明为什么可以静默。
 */
function warnCtx(ctx, e) {
  try {
    const msg = (e && (e.message || e.error)) || String(e);
    console.warn("[VCI]", ctx, msg, e && e.stack ? e.stack : "");
    (State.errLog = State.errLog || []).push({ t: Date.now(), ctx, msg });
    if (State.errLog.length > 50) State.errLog.shift(); // 只留最近 50 条，别撑爆内存
  } catch (_) { /* 留痕本身绝不能把调用方带崩 */ }
}

/**
 * 命令超时分层（v0.32.2 · P1-⑥）
 *
 * 原状：shell 只有默认 120s，`timeout_sec` 完全不设上限——模型或插件传个 999999
 * 就能把整个任务挂死，界面上还只显示"执行中"。
 * 对齐 ZCode 的 `resolveBashTimeoutMs`（default 120s / max 600s）：
 * 请求值一律夹进 [1, MAX]；真要跑更久的走 `nohup … &` 后台（系统提示里本就有这条）。
 *
 * 只有 Bridge.shellRun 一个收口点，所以 agent 的 shell_run、插件的 shell.run、
 * 终端手动执行三条路径都自动受控，不用各自记得夹一次。
 */
const SHELL_TIMEOUT_DEFAULT = 120;
const SHELL_TIMEOUT_MAX = 600;

function clampShellTimeout(sec) {
  const n = Number(sec);
  if (!Number.isFinite(n) || n <= 0) return SHELL_TIMEOUT_DEFAULT;
  return Math.min(Math.round(n), SHELL_TIMEOUT_MAX);
}

function saveChat() {
  if (!State.workspace || !State.sessionId) return;
  try {
    if (State.chatHistory.length > CHAT_MAX_MSGS) {
      State.chatHistory = State.chatHistory.slice(State.chatHistory.length - CHAT_MAX_MSGS);
    }
    Bridge.fsMkdir(chatsDir());
    // 会话文件
    Bridge.fsWrite(chatsDir() + "/" + State.sessionId + ".json", JSON.stringify({
      id: State.sessionId,
      title: sessionTitle(),
      created: State.sessionCreated,
      messages: State.chatHistory,
      // 排队消息跟着会话走：进程被杀后回来还能看到自己排了什么（0.42.0）
      // 图片 dataURL 不落盘——会把会话文件撑爆，且正文里已带 [附件] 路径行
      sendQueue: (State.sendQueue || []).map(q => ({ text: q.text, at: q.at })),
    }));
    // 索引（upsert）
    const idx = loadSessionIndex();
    const entry = { id: State.sessionId, title: sessionTitle(), created: State.sessionCreated };
    const i = idx.findIndex(s => s.id === State.sessionId);
    if (i >= 0) idx[i] = entry; else idx.push(entry);
    saveSessionIndex(idx);
    Bridge.fsWrite(chatsDir() + "/_current", State.sessionId);
  } catch (e) {
    // 存档失败必须让用户知道：否则"输出没保存"只能靠猜。
    // 同一原因 60 秒内只提示一次，避免长任务里刷屏。
    warnCtx("saveChat:" + State.sessionId, e);
    const now = Date.now();
    if (now - (saveChat._lastWarn || 0) > 60000) {
      saveChat._lastWarn = now;
      try { toast("⚠️ 会话存档失败，本轮输出可能丢失（" + String(e && e.message || e).slice(0, 60) + "）"); } catch (_) {}
    }
  }
  updateCtxMeter(); // 存档后刷新 🧠 指示
}

/**
 * 节流版存档（v0.33）：任务过程中每轮/每个工具结果都调一次，避免整轮成果压到任务结束才落盘。
 * 背景：saveChat() 原本只在 agentLoop 收尾调一次，退后台被系统杀进程时本轮输出全部丢失。
 * 最小间隔 2s —— 既把丢失窗口压到 2 秒内，又不会因为每步都写盘而在主线程上卡顿。
 */
let _lastSaveAt = 0;
function saveChatThrottled(minGapMs) {
  const now = Date.now();
  if (now - _lastSaveAt < (minGapMs || 2000)) return;
  _lastSaveAt = now;
  saveChat();
}

/** 旧版单会话 .vci/chat.json → 迁移为 chats 目录会话；返回是否发生了迁移 */
function migrateLegacyChat() {
  const idx = loadSessionIndex();
  if (idx.length) return false;
  const r = Bridge.fsRead(State.workspace + "/.vci/chat.json");
  if (!r.ok) return false;
  try {
    const hist = JSON.parse(r.content);
    if (Array.isArray(hist) && hist.length) {
      State.sessionId = "s_legacy";
      State.chatHistory = hist;
      State.sessionCreated = Date.now();
      saveChat();
      Bridge.fsDelete(State.workspace + "/.vci/chat.json");
      return true;
    }
  } catch (e) {}
  return false;
}

/** 决定当前会话 id（启动/切项目时调用），然后由 loadChat 载入 */
function restoreSession() {
  Bridge.fsMkdir(chatsDir());
  if (migrateLegacyChat()) return;
  let sid = "";
  const cur = Bridge.fsRead(chatsDir() + "/_current");
  if (cur.ok) sid = (cur.content || "").trim();
  if (!sid) {
    const idx = loadSessionIndex();
    sid = idx.length ? idx.sort((a, b) => b.created - a.created)[0].id : "s" + Date.now();
  }
  State.sessionId = sid;
}

/** 新对话：保存当前 → 开空白会话 */
async function newChat() {
  if (State.agentRunning) {
    if (!(await appConfirm("AI 正在执行任务，开始新对话将中断。继续？", { okText: "继续" }))) return;
    abortAgent();
  }
  saveChat();
  State.sessionId = "s" + Date.now();
  State.sessionCreated = Date.now();
  State.chatHistory = [];
  State.sendQueue = [];
  renderSendQueue();
  $("chatLog").innerHTML = "";
  addMsg("assistant", "🆕 新对话已开始。历史对话可在上方 ☰ 中查看切换。");
  saveChat(); // 立即建档，让列表里出现该会话
  updateCtxMeter();
}

/** 切换到指定会话 */
async function switchChat(id) {
  if (id === State.sessionId) return;
  if (State.agentRunning) {
    if (!(await appConfirm("AI 正在执行任务，切换对话将中断。继续？", { okText: "继续" }))) return;
    abortAgent();
  }
  saveChat();
  State.sessionId = id;
  loadChat();
}

/** 删除会话 */
async function deleteChat(id) {
  if (!(await appConfirm("删除这条对话？不可恢复。", { danger: true, okText: "删除" }))) return;
  Bridge.fsDelete(chatsDir() + "/" + id + ".json");
  const idx = loadSessionIndex().filter(s => s.id !== id);
  saveSessionIndex(idx);
  if (id === State.sessionId) {
    State.sessionId = "";
    restoreSession();
    loadChat();
  }
}

/** 会话列表弹层 */
function openChatList() {
  const idx = loadSessionIndex().sort((a, b) => b.created - a.created);
  const box = $("chatListItems");
  box.innerHTML = idx.length ? "" : "<div class='chatListEmpty'>暂无历史对话</div>";
  for (const s of idx) {
    const row = document.createElement("div");
    row.className = "chatListRow" + (s.id === State.sessionId ? " current" : "");
    const title = document.createElement("div");
    title.className = "chatListTitle";
    title.textContent = s.title || "新对话";
    const time = document.createElement("div");
    time.className = "chatListTime";
    time.textContent = new Date(s.created).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
    const del = document.createElement("button");
    del.className = "chatListDel";
    del.textContent = "×";
    del.onclick = (e) => { e.stopPropagation(); deleteChat(s.id); $("chatListModal").classList.add("hidden"); };
    row.appendChild(title); row.appendChild(time); row.appendChild(del);
    row.onclick = () => { $("chatListModal").classList.add("hidden"); switchChat(s.id); };
    box.appendChild(row);
  }
  $("chatListModal").classList.remove("hidden");
}

function renderHistoryMsg(m) {
  if (m.role === "user") {
    addMsg("user", String(m.content || ""));
  } else if (m.role === "assistant") {
    if (m.content) addMsg("assistant", String(m.content));
    if (Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        if (tc.function.name === "ask_user") continue; // 提问气泡不还原（按钮已失效）
        if (tc.function.name === "present_plan") { // 计划降级为只读 Markdown 卡片还原
          try { addMsg("assistant", "📋 历史计划：\n\n" + (JSON.parse(tc.function.arguments || "{}").plan || "")); } catch (e) {}
          continue;
        }
        addToolCallMsg(tc.function.name, String(tc.function.arguments || ""));
      }
    }
  }
  // role=tool 的结果消息跳过渲染，保持界面简洁
}

function loadChat() {
  State.chatHistory = [];
  State.sendQueue = []; // 换会话就换队列，不能把 A 会话的消息发进 B 会话
  renderSendQueue();
  $("chatLog").innerHTML = "";
  hidePlanChip(); // 换会话后旧的“计划待批准”提示不再适用（P2-1）
  try { $("chatJump")?.classList.add("hidden"); } catch (e) {}
  if (!State.sessionId) { showWelcome(); return; }
  const r = Bridge.fsRead(chatsDir() + "/" + State.sessionId + ".json");
  if (r.ok) {
    try {
      const data = JSON.parse(r.content);
      State.sendQueue = normalizeSendQueue(data && data.sendQueue);
      renderSendQueue();
      const hist = Array.isArray(data) ? data : data.messages;
      if (Array.isArray(hist) && hist.length) {
        State.chatHistory = hist;
        State.sessionCreated = (data && data.created) || Date.now();
        for (const m of hist) renderHistoryMsg(m);
        addMsg("assistant", `📂 已恢复「${State.currentProject || "工作区根目录"}」的对话（${hist.length} 条），可继续聊。`);
        $("chatLog").scrollTop = $("chatLog").scrollHeight; // 打开会话定位到底部（不再停在半句话）
        updateCtxMeter(); // 启动即显示 🧠 指示
        return;
      }
    } catch (e) {}
  }
  State.sessionCreated = Date.now();
  showWelcome();
}

function showWelcome() {
  addMsg("assistant", `你好！我是 VCI 工作台的 AI 助手。

当前项目：**${State.currentProject || "工作区根目录"}**

我可以在这台平板上自主完成开发任务：建项目、写代码、装依赖、跑服务、修 bug。直接告诉我你想做什么，比如：
- 用 Python Flask 写一个博客后端，带 SQLite 数据库
- 做一个待办事项网页，能增删改查
- 用 Node.js 写个 API 并部署运行

---

💡 输入框上方有 **PLAN / ACT** 开关：
- **PLAN**：我先探索项目、出完整计划，你批准后才动手
- **ACT**：我直接开干（遇歧义仍会向你提问）

项目根目录：\`${State.workspace}\``);
}

// ---------- 编辑器 ----------
let cm = null;
function initEditor() {
  cm = CodeMirror.fromTextArea($("editor"), {
    lineNumbers: true,
    theme: themeSpec(getTheme()).cm, // 跟随当前主题（必须经 themeSpec，"custom" 不在 THEMES 里）
    mode: "htmlmixed",
    indentUnit: 2,
    tabSize: 2,
    lineWrapping: false,
    extraKeys: { "Ctrl-S": saveCurrentFile },
  });
  cm.on("change", () => { State.dirty = true; syncFileTitles(); });
}

function modeForFile(path) {
  const ext = path.split(".").pop().toLowerCase();
  const map = {
    html: "htmlmixed", htm: "htmlmixed", js: "javascript", json: "javascript",
    ts: "javascript", css: "css", py: "python", java: "text/x-java",
    kt: "text/x-java", md: "markdown", sh: "shell", xml: "xml",
  };
  return map[ext] || "text/plain";
}

// 媒体/文档预览类型表
const MEDIA_TYPES = {
  image: ["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico"],
  video: ["mp4", "webm", "mkv", "mov", "m4v", "3gp"],
  audio: ["mp3", "wav", "ogg", "m4a", "flac", "aac"],
  pdf: ["pdf"],
  docx: ["docx"],
  xlsx: ["xlsx"],
  mermaid: ["mmd", "mermaid"],
  unsupported: ["ppt", "pptx", "doc", "xls"],
  binaryBlock: ["zip", "apk", "so", "dex", "class", "jar", "ttf", "otf", "woff", "woff2", "exe", "bin", "db"],
};
function mediaKindOf(ext) {
  for (const k of Object.keys(MEDIA_TYPES)) {
    if (MEDIA_TYPES[k].includes(ext)) return k;
  }
  return null;
}

/** 顶栏当前文件 + 编辑区标题统一刷新（P2-3）：文件名进标题条，未保存加 ● 脏点。
 *  兼容 / 与 \ 两种分隔符（PC 桥路径是反斜杠，只按 / 切会把全路径当文件名） */
function syncFileTitles() {
  try {
    const cur = State.currentFile;
    let rel = "未打开文件";
    if (cur) {
      rel = cur;
      const ws = State.workspace;
      if (ws && (cur.startsWith(ws + "/") || cur.startsWith(ws + "\\"))) rel = cur.substring(ws.length + 1);
    }
    const dot = (State.dirty && cur) ? "● " : "";
    if ($("currentFile")) $("currentFile").textContent = dot + rel;
    const t = document.querySelector("#centerCol .modTitle");
    if (t) {
      if (!cur) { t.textContent = "编辑区"; t.title = ""; }
      else {
        const name = rel.substring(Math.max(rel.lastIndexOf("/"), rel.lastIndexOf("\\")) + 1);
        t.textContent = dot + name;
        t.title = cur;
      }
    }
  } catch (e) {}
}

function openFile(path) {
  // 切换即保存（默认，不再弹确认）；文件浏览器顶部「免存」开关打开时才直接丢弃未保存修改
  if (State.dirty && State.currentFile && localStorage.getItem("vci.noSaveOnSwitch") !== "1") {
    saveCurrentFile();
  }
  const ext = path.split(".").pop().toLowerCase();
  const kind = mediaKindOf(ext);

  State.currentFile = path;
  State.dirty = false;
  $("currentFile").textContent = path.replace(State.workspace + "/", "");
  syncFileTitles();
  document.querySelectorAll(".treeItem").forEach(el =>
    el.classList.toggle("active", el.dataset.path === path));

  if (kind) {
    // 媒体/文档 → 预览模式
    showViewer(path, ext, kind);
    return;
  }

  // 文本 → 编辑器
  hideViewer();
  const res = Bridge.fsRead(path);
  if (!res.ok) {
    // 读取失败（多数是超出体积上限）。
    // 关键：html/htm 必须继续打开右侧网页面板——预览走 file:// 直载，不依赖把全文读进编辑器。
    // 旧版在这里直接 return，导致大文件既进不了编辑器、右侧也永远不显示，属于纯吃亏。
    if (ext === "html" || ext === "htm") {
      openInWebPanel("file://" + path);
      showTextTooLarge(path, res.error);
    } else {
      showTextTooLarge(path, res.error);
      toast("打开失败: " + res.error);
    }
    return;
  }
  cm.setValue(res.content || "");
  // 大文件 CodeMirror 会明显变卡，提前打个招呼（只影响编辑，右侧预览无影响）
  if ((res.content || "").length > 5 * 1024 * 1024) {
    toast("文件较大，编辑器可能略卡（右侧预览不受影响）");
  }
  cm.setOption("mode", modeForFile(path));
  // html 文件：中间显示代码，右侧网页面板联动显示渲染效果
  if (ext === "html" || ext === "htm") {
    openInWebPanel("file://" + path);
  }
}

function saveCurrentFile() {
  if (State.viewerMode) { toast("媒体文件为预览模式，无需保存"); return; }
  if (!State.currentFile) { toast("没有打开的文件"); return; }
  const res = Bridge.fsWrite(State.currentFile, cm.getValue());
  if (res.ok) {
    State.dirty = false; toast("已保存 ✓"); syncFileTitles();
    // 保存的是 html 且浏览器开着 → 同步刷新渲染
    const ext = (State.currentFile || "").split(".").pop().toLowerCase();
    if ((ext === "html" || ext === "htm") && State.webOpen) {
      AndroidBridge.webReload();
    }
  }
  else toast("保存失败: " + res.error);
}

// ---------- 媒体预览层（共用渲染逻辑：主编辑区 #viewer 与 W5 侧边栏预览模块均调用此函数） ----------
async function renderIntoViewer(v, path, ext, kind) {
  v.innerHTML = '<div class="viewerMsg">加载中…</div>';
  const fileUrl = "file://" + path;
  try {
    if (kind === "image") v.innerHTML = `<img class="media" src="${fileUrl}">`;
    else if (kind === "video") v.innerHTML = `<video controls autoplay src="${fileUrl}"></video>`;
    else if (kind === "audio") v.innerHTML = `<audio controls autoplay src="${fileUrl}"></audio>`;
    else if (kind === "pdf") await renderPdf(v, path);
    else if (kind === "docx") await renderDocx(v, path);
    else if (kind === "xlsx") await renderXlsx(v, path);
    else if (kind === "mermaid") await renderMermaid(v, path);
    else if (kind === "unsupported") v.innerHTML = `<div class="viewerMsg">暂不支持预览 .${ext} 格式<br>建议导出为 PDF 或图片后再查看</div>`;
    else if (kind === "binaryBlock") v.innerHTML = `<div class="viewerMsg">二进制文件（.${ext}）不可预览</div>`;
    else v.innerHTML = `<div class="viewerMsg">文本文件，请在编辑区打开</div>`;
  } catch (e) {
    v.innerHTML = `<div class="viewerMsg">预览失败: ${esc(e.message)}</div>`;
  }
}

function showViewer(path, ext, kind) {
  State.viewerMode = true;
  const v = $("viewer");
  v.classList.remove("hidden");
  renderIntoViewer(v, path, ext, kind);
}

function hideViewer() {
  State.viewerMode = false;
  const v = $("viewer");
  v.classList.add("hidden");
  v.innerHTML = "";
}

/**
 * 超大文本未能载入编辑器时的占位提示。
 * 进 viewerMode 还有一个好处：saveCurrentFile() 会拒绝保存，避免误把提示写回原文件。
 */
function showTextTooLarge(path, why) {
  State.viewerMode = true;
  const v = $("viewer");
  v.classList.remove("hidden");
  const isHtml = /\.(html?|htm)$/i.test(path);
  v.innerHTML =
    `<div class="viewerMsg">文件过大，未载入编辑器<br>` +
    `<span style="font-size:11px;color:var(--c-text-muted)">${esc(why || "")}</span><br>` +
    `<span style="font-size:11px;color:var(--c-text-muted)">` +
    `${isHtml ? "已在右侧浏览器直接渲染该文件（预览不需要读入编辑器）。" : "可用终端工具分段处理，如 head / grep / sed。"}` +
    `</span></div>`;
}

// ---------- W5：侧边栏文件预览模块（滑轨上的独立页面，可与编辑区同时打开；不经 iframe，直接渲染本地文件） ----------
const FilePreview = {
  seq: 0,
  /** 在滑轨上新开一页预览指定文件；同一文件已开则聚焦复用 */
  spawn(path) {
    const name = basenameOf(path);
    const existing = Object.keys(ModuleBus.defs).find(id => ModuleBus.defs[id]?.__previewPath === path);
    if (existing) { ModuleBus.open(existing); return existing; }
    const id = "preview-" + (++this.seq);
    const sec = document.createElement("section");
    sec.className = "mod";
    sec.dataset.mod = id;
    sec.innerHTML =
      `<div class="pane-head modHead" data-title="${esc(name)}">` +
      `<span class="modTitle">👁 ${esc(name)}</span>` +
      `<button class="modClose" title="关闭">×</button>` +
      `</div><div class="modBody"><div class="viewerPane"></div></div>`;
    $("rail").appendChild(sec);
    ModuleBus.register({ id, title: name, defaultW: 380, minW: 260, __previewPath: path });
    sec.querySelector(".modClose").onclick = () => ModuleBus.unregister(id);
    ModuleBus.open(id);
    const ext = name.split(".").pop().toLowerCase();
    const kind = mediaKindOf(ext);
    renderIntoViewer(sec.querySelector(".viewerPane"), path, ext, kind);
    return id;
  },
};

// ---------- 第三方渲染引擎（v0.20：已内置到 assets/www/vendor，离线可用，不再依赖境外 CDN） ----------
const CDN = {
  pdfjs: "vendor/engines/pdf.min.js",
  pdfjsWorker: "vendor/engines/pdf.worker.min.js",
  mammoth: "vendor/engines/mammoth.browser.min.js",
  xlsx: "vendor/engines/xlsx.full.min.js",
  mermaid: "vendor/engines/mermaid.min.js",
};
const _loadedScripts = {};
function loadScript(url) {
  if (_loadedScripts[url]) return _loadedScripts[url];
  _loadedScripts[url] = new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = url;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error("引擎加载失败：" + url));
    document.head.appendChild(s);
  });
  return _loadedScripts[url];
}
function b64ToBuf(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

async function renderPdf(v, path) {
  v.innerHTML = '<div class="viewerMsg">PDF 渲染中（首次需联网加载引擎）…</div>';
  await loadScript(CDN.pdfjs);
  pdfjsLib.GlobalWorkerOptions.workerSrc = CDN.pdfjsWorker;
  const r = Bridge.fsReadBase64(path);
  if (!r.ok) throw new Error(r.error);
  const pdf = await pdfjsLib.getDocument({ data: b64ToBuf(r.base64) }).promise;
  v.innerHTML = "";
  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const viewport = page.getViewport({ scale: 1.6 });
    const canvas = document.createElement("canvas");
    canvas.className = "pdfPage";
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    v.appendChild(canvas);
    await page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;
  }
}

async function renderDocx(v, path) {
  v.innerHTML = '<div class="viewerMsg">Word 文档解析中…</div>';
  await loadScript(CDN.mammoth);
  const r = Bridge.fsReadBase64(path);
  if (!r.ok) throw new Error(r.error);
  const result = await mammoth.convertToHtml({ arrayBuffer: b64ToBuf(r.base64) });
  v.innerHTML = '<div class="docPreview">' + result.value + '</div>';
}

async function renderXlsx(v, path) {
  v.innerHTML = '<div class="viewerMsg">表格解析中…</div>';
  await loadScript(CDN.xlsx);
  const r = Bridge.fsReadBase64(path);
  if (!r.ok) throw new Error(r.error);
  const wb = XLSX.read(b64ToBuf(r.base64));
  v.innerHTML = "";
  for (const name of wb.SheetNames) {
    const h = document.createElement("h4");
    h.textContent = "📊 " + name;
    h.style.color = "var(--c-accent)";
    v.appendChild(h);
    const div = document.createElement("div");
    div.innerHTML = XLSX.utils.sheet_to_html(wb.Sheets[name]);
    div.querySelector("table")?.classList.add("sheet");
    v.appendChild(div);
  }
}

async function renderMermaid(v, path) {
  v.innerHTML = '<div class="viewerMsg">Mermaid 图渲染中…</div>';
  await loadScript(CDN.mermaid);
  const r = Bridge.fsRead(path);
  if (!r.ok) throw new Error(r.error);
  mermaid.initialize({ startOnLoad: false, theme: themeSpec(getTheme()).mermaid }); // 跟随当前主题
  const { svg } = await mermaid.render("mmd" + Date.now(), r.content);
  v.innerHTML = '<div class="mermaidSvg">' + svg + '</div>';
}

// ---------- 多终端 ----------
const Terms = { list: [], activeId: 0, seq: 0 };

function activeTerm() { return Terms.list.find(t => t.id === Terms.activeId); }

function addTerminal(switchTo = true) {
  const id = ++Terms.seq;
  const el = document.createElement("div");
  el.className = "termPage";
  $("termPages").appendChild(el);
  const t = { id, name: "T" + id, cwd: State.workspace, el };
  Terms.list.push(t);
  if (switchTo || Terms.list.length === 1) switchTerm(id);
  else renderTermTabs();
  return t;
}

function switchTerm(id) {
  Terms.activeId = id;
  Terms.list.forEach(t => t.el.classList.toggle("active", t.id === id));
  renderTermTabs();
}

function closeTerm(id) {
  if (Terms.list.length <= 1) { toast("至少保留一个终端"); return; }
  const i = Terms.list.findIndex(t => t.id === id);
  if (i < 0) return;
  Terms.list[i].el.remove();
  Terms.list.splice(i, 1);
  if (Terms.activeId === id) switchTerm(Terms.list[Math.max(0, i - 1)].id);
  else renderTermTabs();
}

function renderTermTabs() {
  const bar = $("termTabs");
  bar.innerHTML = "";
  for (const t of Terms.list) {
    const b = document.createElement("button");
    b.className = "termTab" + (t.id === Terms.activeId ? " active" : "");
    b.innerHTML = `${t.name}<span class="close">×</span>`;
    b.onclick = () => switchTerm(t.id);
    b.querySelector(".close").onclick = (e) => { e.stopPropagation(); closeTerm(t.id); };
    bar.appendChild(b);
  }
}

function termPrint(text, cls = "", term) {
  const t = term || activeTerm();
  if (!t) return;
  const div = document.createElement("div");
  if (cls) div.className = cls;
  div.textContent = text;
  t.el.appendChild(div);
  t.el.scrollTop = t.el.scrollHeight;
}

async function runInTerminal(command, term) {
  const t = term || activeTerm();
  if (!t) return { exit: -1, stdout: "", stderr: "无终端" };
  termPrint(`${t.cwd.replace(State.workspace, "~")} $ ${command}`, "cmd", t);
  const res = await Bridge.shellRun(t.cwd, command, 300);
  if (res.stdout) termPrint(res.stdout, "", t);
  if (res.stderr) termPrint(res.stderr, "err", t);
  termPrint(`[退出码 ${res.exit}]`, res.exit === 0 ? "ok" : "err", t);
  return res;
}

function runCurrentFile() {
  if (State.viewerMode) { toast("媒体文件不可运行"); return; }
  if (!State.currentFile) { toast("没有打开的文件"); return; }
  if (State.dirty) saveCurrentFile();
  const p = State.currentFile;
  const dir = p.substring(0, p.lastIndexOf("/"));
  const name = p.substring(p.lastIndexOf("/") + 1);
  const ext = name.split(".").pop().toLowerCase();
  const cmdMap = {
    py: `python "${name}"`,
    js: `node "${name}"`,
    sh: `bash "${name}"`,
    html: `python -m http.server 8080 & echo "静态服务已启动，网页地址 http://127.0.0.1:8080/${name}"`,
    java: `javac "${name}" && java "${name.replace(/\.java$/, "")}"`,
  };
  const cmd = cmdMap[ext];
  if (!cmd) { toast("暂不支持运行 ." + ext + " —— 可直接运行 .py .js .sh .html .java，其它文件可在终端里执行"); return; }
  const t = activeTerm();
  if (t) t.cwd = dir;
  runInTerminal(cmd, t);
}

// ============================================================
// 模块总线 ModuleBus —— 滑轨可扩展架构的核心
//
// 每个模块：{ id, title, core(不可关闭), defaultW, minW, onOpen, onClose }
// 扩展新模块（多 Agent 协同区 / 嵌入式编程区等）只需：
//   ModuleBus.register({ id: "agents", title: "多Agent", defaultW: 320, minW: 200, ... });
//   并在 index.html 的 #rail 中放一个 <section class="mod" data-mod="agents">…</section>
// 排序/开关/宽度/布局持久化全部由总线接管。
// ============================================================
const ModuleBus = {
  defs: {},     // id → 模块定义
  order: [],    // 轨上顺序（含关闭的模块，保持相对位置记忆）
  KEY: "vci.rail",

  register(def) {
    this.defs[def.id] = Object.assign({ core: false, defaultW: 300, minW: 170 }, def);
    if (!this.order.includes(def.id)) this.order.push(def.id);
  },

  el(id) { return document.querySelector(`[data-mod="${id}"]`); },
  isOpen(id) { const e = this.el(id); return e && !e.classList.contains("modClosed"); },

  open(id) {
    const e = this.el(id);
    if (!e || this.isOpen(id)) return;
    e.classList.remove("modClosed");
    if (!e.style.width) e.style.width = (this.defs[id]?.defaultW || 300) + "px";
    this.defs[id]?.onOpen?.();
    this.afterLayout();
  },

  close(id) {
    const def = this.defs[id];
    const e = this.el(id);
    if (!e || !def || def.core || !this.isOpen(id)) return; // 核心模块不可关闭；已关闭则防重入
    def.onClose?.();
    e.classList.add("modClosed");
    this.afterLayout();
  },

  toggle(id) { this.isOpen(id) ? this.close(id) : this.open(id); },

  /** 卸载模块：移除 DOM、定义和顺序记录（仅动态模块使用，核心/内置模块不可卸载） */
  unregister(id) {
    const def = this.defs[id];
    if (!def || def.core) return;
    const wasOpen = this.isOpen(id);
    this.el(id)?.remove();
    delete this.defs[id];
    this.order = this.order.filter(m => m !== id);
    if (wasOpen) this.afterLayout(); else this.save();
  },

  /** 拖动换位：把模块移动到目标序号（基于所有模块的稳定顺序） */
  move(id, toIndex) {
    const from = this.order.indexOf(id);
    if (from < 0) return;
    this.order.splice(from, 1);
    this.order.splice(Math.max(0, Math.min(toIndex, this.order.length)), 0, id);
    this.applyOrder();
    this.afterLayout();
  },

  /** 按 this.order 重排 #rail 中的模块顺序。
   *  用 CSS order（flex 子项）而非 appendChild/insertBefore——DOM 移动会让 iframe 重载，
   *  插件（如系统构建图的 Agent 集群）运行态会被静默清空。 */
  applyOrder() {
    this.order.forEach((id, i) => {
      const e = this.el(id);
      if (e) e.style.order = i * 2; // 偶数位留给模块，奇数位留给分隔条
    });
    this.rebuildSplitters();
  },

  /** 在相邻的打开模块之间重建分隔条（末尾模块后也补一条，保证每个模块宽度都可调） */
  rebuildSplitters() {
    $("rail").querySelectorAll(".splitter.rail").forEach(s => s.remove());
    const visible = this.order.filter(id => this.isOpen(id));
    for (let i = 0; i < visible.length; i++) {
      const leftId = visible[i];
      const s = document.createElement("div");
      s.className = "splitter v rail";
      s.title = "拖动调整模块宽度";
      this.el(leftId).after(s);
      s.style.order = this.order.indexOf(leftId) * 2 + 1; // 跟住 CSS order 序列（applyOrder 用偶数位）
      const def = this.defs[leftId];
      makeSplitterRef(s,
        () => this.el(leftId).offsetWidth,
        (w) => {
          this.el(leftId).style.width = w + "px";
          if (leftId === "editor" && cm) cm.refresh();
          scheduleDockSync();
        },
        def?.minW || 170, 1400, false,
        () => { this.save(); RailMap.render(); });
    }
  },

  /** 布局变化后统一收尾：重建分隔条、持久化、预览条、插件条、浏览器停靠 */
  afterLayout() {
    this.rebuildSplitters();
    this.save();
    RailMap.render();
    PluginBar.render();
    scheduleDockSync();
    if (cm) cm.refresh();
  },

  save() {
    try {
      const widths = {};
      for (const id of this.order) {
        const e = this.el(id);
        if (e && e.style.width) widths[id] = e.style.width;
      }
      localStorage.setItem(this.KEY, JSON.stringify({
        order: this.order,
        closed: this.order.filter(id => !this.isOpen(id)),
        widths,
        termH: $("terminalPanel").style.height || "",
        chatInH: $("chatInputRow").style.height || "",
      }));
    } catch (e) {}
  },

  /** 启动时恢复布局（在 DOM 就绪后调用一次） */
  restore() {
    let st = null;
    try { st = JSON.parse(localStorage.getItem(this.KEY) || "null"); } catch (e) {}
    if (st) {
      // 顺序：按保存的顺序，新注册的模块追加在后
      const saved = (st.order || []).filter(id => this.defs[id]);
      const fresh = this.order.filter(id => !saved.includes(id));
      this.order = saved.concat(fresh);
      for (const id of this.order) {
        if (st.widths && st.widths[id]) this.el(id).style.width = st.widths[id];
      }
      for (const id of (st.closed || [])) {
        if (!this.defs[id]?.core) this.el(id)?.classList.add("modClosed");
      }
      if (st.termH) $("terminalPanel").style.height = st.termH;
      if (st.chatInH) $("chatInputRow").style.height = st.chatInH;
    } else {
      // 默认布局：每个模块给默认宽；浏览器默认关闭（HTML 已标 modClosed）
      for (const id of this.order) {
        const e = this.el(id);
        if (e && !e.style.width) e.style.width = this.defs[id].defaultW + "px";
      }
    }
    this.applyOrder();
    RailMap.render();
    PluginBar.render(); // 启动即渲染插件条（含常驻安装入口）
  },
};

// ============================================================
// 滑轨预览条（顶栏 minimap）：模块色块 + 可拖动的视窗框
// ============================================================
const RailMap = {
  el() { return $("railMap"); },
  viewportEl: null,

  /** 按模块宽度比例重绘色块和视窗框 */
  render() {
    const map = this.el();
    if (!map) return;
    map.querySelectorAll(".mapBlock").forEach(b => b.remove());
    $("mapViewport")?.remove();
    const total = $("rail").scrollWidth || 1;
    const mapW = map.clientWidth || 1;
    let x = 0;
    for (const id of ModuleBus.order) {
      if (!ModuleBus.isOpen(id)) continue;
      const e = ModuleBus.el(id);
      const w = e.offsetWidth / total * mapW;
      const b = document.createElement("div");
      b.className = "mapBlock" + (ModuleBus.defs[id]?.core ? " core" : "") + (id === "browser" ? " browser" : "");
      b.style.left = (x / total * mapW) + "px";
      b.style.width = Math.max(3, w - 1) + "px";
      map.appendChild(b);
      x += e.offsetWidth;
    }
    const vp = document.createElement("div");
    vp.id = "mapViewport";
    map.appendChild(vp);
    this.viewportEl = vp;
    this.sync();
  },

  /** 视窗框跟随主视口滚动 */
  sync() {
    const map = this.el();
    const vp = this.viewportEl;
    if (!map || !vp) return;
    const view = $("viewport");
    const total = view.scrollWidth || 1;
    const mapW = map.clientWidth || 1;
    vp.style.left = (view.scrollLeft / total * mapW) + "px";
    vp.style.width = Math.max(14, view.clientWidth / total * mapW) + "px";
  },

  /** 交互：立即拖动 = 移动视窗；按住不动(450ms) = 长按色块进入编排模式（剪映式重排） */
  init() {
    const map = this.el();
    if (!map) return;
    let mode = null;           // null | "scroll" | "reorder"
    let grabOffset = 0, pressTimer = 0, pressX = 0, pressY = 0;
    let reorderId = null, ghost = null, dropLine = null;

    const jumpTo = (clientX) => {
      const r = map.getBoundingClientRect();
      const mapW = r.width || 1;
      const view = $("viewport");
      const ratio = (clientX - r.left - grabOffset) / mapW;
      const total = view.scrollWidth;
      view.scrollLeft = Math.max(0, Math.min(ratio * total, total - view.clientWidth));
      this.sync();
    };

    /** 预览条坐标 → 该位置的模块 id（用布局数据算，与色块/视窗框遮挡无关） */
    const blockAt = (clientX) => {
      const r = map.getBoundingClientRect();
      const x = clientX - r.left;
      const total = $("rail").scrollWidth || 1;
      const mapW = r.width || 1;
      let acc = 0;
      for (const id of ModuleBus.order) {
        if (!ModuleBus.isOpen(id)) continue;
        const w = ModuleBus.el(id).offsetWidth / total * mapW;
        if (x >= acc && x < acc + w) return id;
        acc += w;
      }
      return null;
    };

    const startReorder = (x, y) => {
      const id = blockAt(x);
      if (!id) return;
      mode = "reorder";
      reorderId = id;
      ghost = document.createElement("div");
      ghost.className = "modGhost";
      ghost.textContent = ModuleBus.defs[id]?.title || id;
      document.body.appendChild(ghost);
      dropLine = document.createElement("div");
      dropLine.className = "mapDropLine";
      map.appendChild(dropLine);
      moveGhost(x, y);
      placeLine(x);
    };
    const moveGhost = (x, y) => {
      ghost.style.left = (x + 10) + "px";
      ghost.style.top = (y - 34) + "px";
    };
    const placeLine = (clientX) => {
      const r = map.getBoundingClientRect();
      const mapW = r.width || 1;
      const total = $("rail").scrollWidth || 1;
      const x = clientX - r.left;
      let acc = 0, beforeId = "", lineX = mapW;
      for (const id of ModuleBus.order) {
        if (!ModuleBus.isOpen(id)) continue;
        const w = ModuleBus.el(id).offsetWidth / total * mapW;
        if (id !== reorderId && x < acc + w / 2) { beforeId = id; lineX = acc; break; }
        acc += w;
        lineX = acc;
      }
      dropLine.style.left = Math.max(0, lineX - 1.5) + "px";
      dropLine.dataset.beforeId = beforeId;
    };
    const endReorder = () => {
      const beforeId = dropLine?.dataset.beforeId;
      ghost?.remove(); ghost = null;
      dropLine?.remove(); dropLine = null;
      const id = reorderId; reorderId = null;
      if (!id) return;
      const arr = ModuleBus.order.filter(m => m !== id);
      const toIndex = beforeId ? arr.indexOf(beforeId) : arr.length;
      if (toIndex >= 0) ModuleBus.move(id, toIndex); // 落点即新轨道顺序（自动持久化）
    };

    const onDown = (e) => {
      const p = e.touches ? e.touches[0] : e;
      pressX = p.clientX; pressY = p.clientY;
      mode = null;
      pressTimer = setTimeout(() => startReorder(pressX, pressY), 450);
      const vpR = this.viewportEl?.getBoundingClientRect();
      grabOffset = (vpR && pressX >= vpR.left && pressX <= vpR.right) ? pressX - vpR.left : (vpR ? vpR.width / 2 : 0);
      e.preventDefault();
    };
    const onMove = (e) => {
      const p = e.touches ? e.touches[0] : e;
      if (mode === "reorder") { moveGhost(p.clientX, p.clientY); placeLine(p.clientX); e.preventDefault(); return; }
      if (pressTimer && (Math.abs(p.clientX - pressX) > 8 || Math.abs(p.clientY - pressY) > 8)) {
        clearTimeout(pressTimer); pressTimer = 0; mode = "scroll";
      }
      if (mode === "scroll") { jumpTo(p.clientX); e.preventDefault(); }
    };
    const onUp = () => {
      if (pressTimer) { clearTimeout(pressTimer); pressTimer = 0; }
      if (mode === "reorder") endReorder();
      mode = null;
    };

    map.addEventListener("mousedown", onDown);
    map.addEventListener("touchstart", onDown, { passive: false });
    document.addEventListener("mousemove", onMove);
    document.addEventListener("touchmove", onMove, { passive: false });
    document.addEventListener("mouseup", onUp);
    document.addEventListener("touchend", onUp);
    document.addEventListener("touchcancel", onUp);
    // 主视口滚动 → 视窗框跟随
    $("viewport").addEventListener("scroll", () => {
      this.sync();
      scheduleDockSync();
    }, { passive: true });
    window.addEventListener("resize", () => { this.render(); scheduleDockSync(); });
  },
};

// ============================================================
// 模块标题条长按拖拽换位
// ============================================================
const ModDrag = {
  init() {
    document.querySelectorAll(".modHead").forEach(head => {
      const mod = head.closest(".mod");
      const id = mod?.dataset.mod;
      if (!id) return;
      this.bind(head, id);
    });
  },

  bind(head, id) {
    let timer = null, dragging = false, ghost = null, dropLine = null;
    let moved = false;

    const startDrag = (x, y) => {
      dragging = true;
      head.classList.add("dragging");
      $("viewport").style.overflowX = "hidden"; // 拖拽时锁定视口滚动
      ghost = document.createElement("div");
      ghost.className = "modGhost";
      ghost.textContent = head.dataset.title || id;
      document.body.appendChild(ghost);
      dropLine = document.createElement("div");
      dropLine.className = "dropLine";
      moveGhost(x, y);
      placeLine(x);
    };
    const moveGhost = (x, y) => {
      ghost.style.left = (x + 12) + "px";
      ghost.style.top = (y - 14) + "px";
    };
    const placeLine = (x) => {
      // 计算落点：视口坐标 → 轨上序号
      const rail = $("rail");
      const mods = ModuleBus.order.map(m => ModuleBus.el(m)).filter(Boolean);
      let insertBefore = null;
      for (const m of mods) {
        const r = m.getBoundingClientRect();
        if (x < r.left + r.width / 2) { insertBefore = m; break; }
      }
      if (insertBefore) rail.insertBefore(dropLine, insertBefore);
      else rail.appendChild(dropLine);
      dropLine.dataset.beforeId = insertBefore ? insertBefore.dataset.mod : "";
    };
    const endDrag = () => {
      if (!dragging) return;
      dragging = false;
      head.classList.remove("dragging");
      $("viewport").style.overflowX = "";
      ghost?.remove(); ghost = null;
      const beforeId = dropLine?.dataset.beforeId;
      dropLine?.remove(); dropLine = null;
      // 换算成 order 序号并移动
      const arr = ModuleBus.order.filter(m => m !== id);
      const toIndex = beforeId ? arr.indexOf(beforeId) : arr.length;
      if (toIndex >= 0) ModuleBus.move(id, toIndex);
    };

    head.addEventListener("touchstart", (e) => {
      if (e.target.tagName === "BUTTON" || e.target.tagName === "INPUT") return; // 按钮/滑杆不触发拖拽
      moved = false;
      const t = e.touches[0];
      timer = setTimeout(() => startDrag(t.clientX, t.clientY), 450);
    }, { passive: true });
    head.addEventListener("touchmove", (e) => {
      const t = e.touches[0];
      if (!dragging) {
        if (timer && !moved) { moved = true; clearTimeout(timer); } // 移动视为滚动，取消长按
        return;
      }
      moveGhost(t.clientX, t.clientY);
      placeLine(t.clientX);
      e.preventDefault();
    }, { passive: false });
    head.addEventListener("touchend", () => { clearTimeout(timer); endDrag(); });
    head.addEventListener("touchcancel", () => { clearTimeout(timer); endDrag(); });

    // 桌面鼠标：按住即拖（便于调试）
    head.addEventListener("mousedown", (e) => {
      if (e.target.tagName === "BUTTON" || e.target.tagName === "INPUT" || e.button !== 0) return;
      const sx = e.clientX, sy = e.clientY;
      let started = false;
      const mv = (ev) => {
        if (!started && Math.abs(ev.clientX - sx) > 8) { started = true; startDrag(sx, sy); }
        if (dragging) { moveGhost(ev.clientX, ev.clientY); placeLine(ev.clientX); }
      };
      const up = () => {
        document.removeEventListener("mousemove", mv);
        document.removeEventListener("mouseup", up);
        endDrag();
      };
      document.addEventListener("mousemove", mv);
      document.addEventListener("mouseup", up);
    });
  },
};

// ---------- 原生浏览器面板（悬浮停靠在浏览器模块槽位上，跟随滑轨滚动） ----------

let dockRaf = 0;
/** 把浏览器槽位的屏幕坐标上报给原生层（rAF 节流，滚动/缩放/换位后调用） */
function scheduleDockSync() {
  if (dockRaf) return;
  dockRaf = requestAnimationFrame(() => {
    dockRaf = 0;
    syncBrowserDock();
  });
}

function syncBrowserDock() {
  if (!State.webOpen || !ModuleBus.isOpen("browser")) return;
  const r = $("browserDock").getBoundingClientRect();
  const vw = window.innerWidth;
  const visible = r.right > 0 && r.left < vw && r.width > 60;
  AndroidBridge.webDock(Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height), visible);
}

function openInWebPanel(url) {
  State.webOpen = true;
  ModuleBus.open("browser");
  AndroidBridge.webOpen(url);
  scheduleDockSync();
}

function closeWebPanel() {
  State.webOpen = false;
  AndroidBridge.webClose();
}

window.__webClosed = () => {
  // 原生面板上的 × 被点击 → 同步关闭模块
  State.webOpen = false;
  State.pickArmed = false;
  syncPickBtn();
  ModuleBus.close("browser");
};

// ---------- 指点修改（0.15.a1）：🎯 开关 + picker 回传处理 ----------

/** 双按钮视觉状态同步 */
function syncPickBtn() {
  const bp = $("btnPointPick");
  const br = $("btnRegionPick");
  if (bp) {
    bp.style.background = State.pickArmed ? "var(--c-accent)" : "";
    bp.style.color = State.pickArmed ? "var(--c-on-accent)" : "";
  }
  if (br) {
    br.style.background = State.regionArmed ? "var(--c-ok)" : "";
    br.style.color = State.regionArmed ? "var(--c-on-accent)" : "";
  }
}

/** 关闭所有 pick 模式 */
function disarmAllPick() {
  State.pickArmed = false;
  State.regionArmed = false;
  try { AndroidBridge.webPickArm("false"); } catch (e) {}
  try { AndroidBridge.webRegionArm("false"); } catch (e) {}
  syncPickBtn();
}

/** 页面内 picker 回传：{url, cssPath, tag, id, html, text, instruction} → 组装任务给 AI */
window.__pickDone = (json) => {
  let p = null;
  try { p = JSON.parse(json); } catch (e) {}
  if (!p || !p.instruction) return;
  disarmAllPick();
  const lines = [
    "【指点修改】我在预览页点了一个元素，请按我的要求修改它的源码：",
    "- 页面：" + p.url,
    "- 元素：" + (p.tag || "") + (p.id ? "#" + p.id : "") + (p.classes ? "." + String(p.classes).split(/\s+/).join(".") : ""),
    "- CSS 选择器（直接在源码里搜它）：" + p.cssPath,
    (p.ancestors && p.ancestors.length) ? "- 祖先链：" + p.ancestors.join(" ← ") : "",
    p.rect ? "- 位置尺寸：left=" + p.rect.left + " top=" + p.rect.top + " w=" + p.rect.width + " h=" + p.rect.height : "",
    "- HTML：" + p.html,
    p.text ? "- 文本片段：" + p.text : "",
    p.inlineStyle ? "- 元素内联 style：" + p.inlineStyle : "",
  ].filter(Boolean);
  // 实际生效样式（computed）：告诉 AI"它现在到底长什么样"，而不是让它猜
  const comp = p.computed || {};
  const ckeys = Object.keys(comp);
  if (ckeys.length) {
    lines.push("", "【实际生效样式 computed】");
    ckeys.forEach(function (k) { lines.push("  " + k + ": " + comp[k]); });
  }
  // 命中该元素的 CSS 规则原文：这是"点到 CSS 详细代码上"的关键，AI 照选择器就能改到点上
  if (Array.isArray(p.rules) && p.rules.length) {
    lines.push("", "【命中该元素的 CSS 规则（源码里搜这些选择器即可定位）】");
    p.rules.forEach(function (r) { lines.push("  " + r.selector + " { " + r.css + " }    ← " + r.sheet); });
  }
  lines.push("", "我的要求：" + p.instruction, "",
    "请按上面的 CSS 选择器与规则原文，在项目源码里定位对应文件与那条规则再修改（可用 grep 搜选择器/类名）；改完总结改动点，并提醒我点浏览器的 ⟳ 刷新看效果。");
  const text = lines.join("\n");
  if (State.agentRunning || pendingAsk || pendingPlan) {
    $("chatInput").value = text;
    toast("指点内容已放入输入框，点「发送」即可");
    return;
  }
  agentLoop(text);
};

/** 空白添加回传 */
window.__blankDone = (json) => {
  let p = null;
  try { p = JSON.parse(json); } catch (e) {}
  if (!p || !p.instruction) return;
  disarmAllPick();
  const lines = [
    "【空白添加】我在预览页空白处点击，想在此位置添加新内容：",
    "- 页面：" + p.url,
    "- 坐标：(" + p.pos.x + ", " + p.pos.y + ")",
    "",
    "我的要求：" + p.instruction,
    "",
    "请在该位置插入合适的 HTML 元素，改完总结改动点，并提醒我刷新看效果。",
  ].filter(Boolean);
  const text = lines.join("\n");
  if (State.agentRunning || pendingAsk || pendingPlan) {
    $("chatInput").value = text;
    toast("添加内容已放入输入框，点「发送」即可");
    return;
  }
  agentLoop(text);
};

/** 圈选回传 */
window.__regionDone = (json) => {
  let p = null;
  try { p = JSON.parse(json); } catch (e) {}
  if (!p || p.kind === 'disarmed') return;  // disarm 回环通知：忽略，防与原生桥 ping-pong 死循环
  disarmAllPick();
  const R = p.rect || {};
  const isAdd = (p.mode === 'add' || !p.element);
  const lines = [
    (isAdd ? "【圈选添加】我在预览页框选了一个区域，想在此添加内容："
           : "【圈选修改】我在预览页框选了一个区域，想修改其中的元素："),
    "- 页面：" + (p.url || ''),
    "- 区域：left=" + R.left + " top=" + R.top + " w=" + R.width + " h=" + R.height,
    "- 区域内元素数：" + (p.allCount || 0),
    p.shot ? "- 附件：该区域的**截图**已随本条消息一起发给你，请结合截图判断视觉效果。" : "",
  ].filter(Boolean);

  if (p.element) {
    lines.push("", "【目标元素】",
      "- 元素：" + p.element.tag + " — " + String(p.element.text || '').slice(0, 60),
      "- CSS 选择器（源码里搜它）：" + p.element.selector,
      "- HTML：" + p.element.html);
    const st = p.element.styles || {};
    const ks = Object.keys(st);
    if (ks.length) {
      lines.push("- 当前生效样式：");
      ks.forEach(function (k) { lines.push("    " + k + ": " + st[k]); });
    }
    if (Array.isArray(p.element.rules) && p.element.rules.length) {
      lines.push("- 命中该元素的 CSS 规则：");
      p.element.rules.forEach(function (r) { lines.push("    " + r.selector + " { " + r.css + " }"); });
    }
  }

  // 「周围一片 CSS」：区域内其它元素的选择器 + 生效样式 + 命中规则
  const els = Array.isArray(p.elements) ? p.elements : [];
  if (els.length) {
    lines.push("", "【区域内其它元素（周围一片 CSS，按面积从小到大排列）】");
    els.forEach(function (e, i) {
      lines.push((i + 1) + ") " + e.selector + " [" + e.tag + "]" +
        (e.text ? "  文本:" + String(e.text).slice(0, 40) : ""));
      const st = e.styles || {};
      const ks = Object.keys(st);
      if (ks.length) lines.push("   样式：" + ks.map(function (k) { return k + ":" + st[k]; }).join("; "));
      if (Array.isArray(e.rules) && e.rules.length) {
        e.rules.slice(0, 3).forEach(function (r) { lines.push("   规则：" + r.selector + " { " + r.css + " }"); });
      }
    });
  }

  lines.push("", "我的要求：" + (p.instruction || (isAdd ? '请在此区域添加合适的内容' : '请修改这个元素')), "",
    p.shot
      ? "请结合那张区域截图 + 上面的 CSS 规则原文，在项目源码里定位并修改；改完总结改动点，并提醒我刷新看效果。"
      : "请按上面的 CSS 选择器与规则原文，在项目源码里定位并修改；改完总结改动点，并提醒我刷新看效果。");
  const text = lines.join("\n");

  // 圈选截图作为多模态图片一起发给模型（视觉模型能直接"看到"那一块）
  const images = p.shot ? [{ name: "region-shot.jpg", dataUrl: p.shot }] : null;

  if (State.agentRunning || pendingAsk || pendingPlan) {
    $("chatInput").value = text;
    // 任务进行中不能在输入框里带图：把截图挂起来，等下次点发送时自动带上，避免丢图
    if (images) {
      pendingSpecImages = images;
      toast("圈选截图与 CSS 已备好：等当前任务结束后点「发送」即可（截图会自动带上）");
    } else {
      toast("圈选内容已放入输入框，点「发送」即可");
    }
    return;
  }
  agentLoop(text, images);
};

// ---------- 聊天 UI ----------

/** 轻量 Markdown 渲染器（AI 气泡 + 计划卡片用；输出带 .md 容器样式） */
function mdRender(src) {
  if (!src) return "";
  const codeBlocks = [];
  // 先抽出围栏代码块，防止内部内容被行内规则误处理
  let text = String(src).replace(/```(\w*)\n([\s\S]*?)```/g, (m, lang, code) => {
    codeBlocks.push(`<pre><code>${esc(code.replace(/\n$/, ""))}</code></pre>`);
    return `${codeBlocks.length - 1}`;
  });
  const lines = text.split("\n");
  const html = [];
  let para = [], list = null; // list: "ul" | "ol" | null
  const inline = (t) => {
    let s = esc(t);
    s = s.replace(/`([^`]+)`/g, "<code>$1</code>");
    s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
    s = s.replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
    return s;
  };
  const flushPara = () => { if (para.length) { html.push("<p>" + para.map(inline).join("<br>") + "</p>"); para = []; } };
  const flushList = () => { if (list) { html.push(`</${list}>`); list = null; } };
  const flushAll = () => { flushPara(); flushList(); };

  const isTableRow = (l) => /^\s*\|.+\|\s*$/.test(l);
  const isTableSep = (l) => /^\s*\|[\s:|-]+\|\s*$/.test(l);
  const cells = (l) => l.trim().replace(/^\||\|$/g, "").split("|").map(c => inline(c.trim()));

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // 代码块占位行
    const ph = line.match(/^\s*(\d+)\s*$/);
    if (ph && codeBlocks[+ph[1]] !== undefined) { flushAll(); html.push(codeBlocks[+ph[1]]); continue; }
    // 表格：连续表格行聚合，第二行为分隔行时首行作表头
    if (isTableRow(line)) {
      flushAll();
      const block = [];
      while (i < lines.length && isTableRow(lines[i])) { block.push(lines[i]); i++; }
      i--; // 回退一格，for 循环自增对准下一行
      let headHtml = "", bodyHtml = "";
      for (let r = 0; r < block.length; r++) {
        if (isTableSep(block[r])) continue;
        const tds = cells(block[r]);
        if (r === 0 && block.length > 1 && isTableSep(block[1])) headHtml = "<tr>" + tds.map(c => `<th>${c}</th>`).join("") + "</tr>";
        else bodyHtml += "<tr>" + tds.map(c => `<td>${c}</td>`).join("") + "</tr>";
      }
      html.push("<table>" + headHtml + bodyHtml + "</table>");
      continue;
    }
    const h = line.match(/^(#{1,4})\s+(.*)$/);
    if (h) { flushAll(); html.push(`<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`); continue; }
    if (/^\s*(---|\*\*\*|___)\s*$/.test(line)) { flushAll(); html.push("<hr>"); continue; }
    const bq = line.match(/^>\s?(.*)$/);
    if (bq) { flushAll(); html.push(`<blockquote>${inline(bq[1])}</blockquote>`); continue; }
    const ul = line.match(/^\s*[-*•]\s+(.*)$/);
    if (ul) { flushPara(); if (list !== "ul") { flushList(); html.push("<ul>"); list = "ul"; } html.push(`<li>${inline(ul[1])}</li>`); continue; }
    const ol = line.match(/^\s*\d+[.)、]\s+(.*)$/);
    if (ol) { flushPara(); if (list !== "ol") { flushList(); html.push("<ol>"); list = "ol"; } html.push(`<li>${inline(ol[1])}</li>`); continue; }
    if (/^\s*$/.test(line)) { flushAll(); continue; }
    flushList();
    para.push(line);
  }
  flushAll();
  return html.join("\n");
}

// ---------- 气泡复制（W3：每个气泡头行右侧 📋 按钮；dataset.raw 优先取原始 Markdown） ----------
function copyTextAny(text, done) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(done).catch(() => legacyCopy(text, done));
  } else {
    legacyCopy(text, done);
  }
}
function legacyCopy(text, done) {
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.cssText = "position:fixed;opacity:0;top:0;left:0";
  document.body.appendChild(ta);
  ta.focus(); ta.select();
  try { document.execCommand("copy"); } catch (e) {}
  ta.remove();
  if (done) done();
}
function attachBubbleCopy(div, bubble) {
  const btn = div.querySelector(".bubbleCopy");
  if (!btn) return;
  btn.onclick = (e) => {
    e.stopPropagation();
    const text = (bubble.dataset.raw != null && bubble.dataset.raw !== "") ? bubble.dataset.raw : bubble.innerText;
    copyTextAny(text, () => {
      btn.textContent = "✅";
      setTimeout(() => { btn.textContent = "📋"; }, 1200);
    });
  };
}

/** 聊天是否贴底（追加内容前调用：贴底才跟随，翻历史不打断 —— UX 改造 P2-1） */
function chatAtBottom() {
  const log = $("chatLog");
  return !log || log.scrollHeight - log.scrollTop - log.clientHeight < 90;
}
/** 追加后按需滚动（配合 chatAtBottom 在追加前记录的值用） */
function scrollChatBottom(force) {
  const log = $("chatLog");
  if (log && (force || chatAtBottom())) log.scrollTop = log.scrollHeight;
}

/** 「回到底部」按钮状态（P2-1）：贴底隐藏，翻上去就浮出 */
function syncChatJump() {
  const jump = $("chatJump"), log = $("chatLog");
  if (!jump || !log) return;
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 90;
  jump.classList.toggle("hidden", atBottom);
}

/**
 * 长消息折叠（P2-1；v0.33 加阈值参数）：超阈值收起 + 展开/收起按钮；幂等，可对同一气泡重复调用。
 *
 * threshold 决定"多长算长"：
 *  - 默认 560px —— 最终正文，允许多看几行再决定展开；
 *  - 传更小值（如 150）—— Agent 每轮的「思考/执行」气泡，收得更紧，避免长篇大段一下刷满屏。
 * 收起高度用内联 max-height 覆盖 CSS 里写死的 560px，否则低阈值只加类不生效。
 */
function clampLongBubble(div, threshold) {
  try {
    if (!div) return;
    const limit = threshold || 560;
    const b = div.querySelector(":scope > .bubble");
    if (!b) return;
    const need = b.scrollHeight > limit;
    let btn = div.querySelector(":scope > .expandBtn");
    if (!need && !btn) return;              // 短内容且没按钮 → 无需处理
    if (need) {
      b.classList.add("clamped");
      b.style.maxHeight = limit + "px";
    }
    if (!btn) {
      div.dataset.clampDone = "1";
      btn = document.createElement("button");
      btn.className = "expandBtn";
      btn.onclick = () => {
        const clamped = b.classList.toggle("clamped");
        b.style.maxHeight = clamped ? limit + "px" : "";
        btn.textContent = clamped ? "展开全文 ▾" : "收起 ▴";
        if (clamped) b.scrollIntoView({ block: "nearest" });
      };
      div.appendChild(btn);
    }
    btn.textContent = b.classList.contains("clamped") ? "展开全文 ▾" : "收起 ▴";
  } catch (e) {}
}

/** 计划挂起常驻提示（P2-1）：生成即亮、批准/答复即灭，点击跳到计划卡 */
function showPlanChip() { const c = $("planChip"); if (c) c.classList.remove("hidden"); }
function hidePlanChip() { const c = $("planChip"); if (c) c.classList.add("hidden"); }

function addMsg(role, content, cls = "") {
  const log = $("chatLog");
  const div = document.createElement("div");
  div.className = `msg ${role} ${cls}`;
  // assistant 消息走 Markdown 渲染；user/tool 保持纯文本（含换行）
  const body = role === "assistant"
    ? `<div class="bubble md" tabindex="0">${mdRender(content)}</div>`
    : `<div class="bubble" tabindex="0">${esc(content)}</div>`;
  div.innerHTML = `<div class="role">${role === "user" ? "我" : role === "tool" ? "🔧 工具" : "AI"}<button class="bubbleCopy" title="复制本气泡">📋</button></div>${body}`;
  // 只有本来就贴底（或首屏空日志）才自动跟随滚动；用户翻历史时不再被拽到底部
  const nearBottom = !log.children.length || chatAtBottom();
  log.appendChild(div);
  attachBubbleCopy(div, div.querySelector(".bubble"));
  if (nearBottom) log.scrollTop = log.scrollHeight;
  else syncChatJump(); // 没跟滚（用户在翻历史）→ 浮出「回到底部」
  if (role === "assistant") requestAnimationFrame(() => clampLongBubble(div));
  return div.querySelector(".bubble");
}

// ---------- 气泡级全选（W3 + 长按"全选"兜底） ----------
// 目标：不管用 Ctrl+A 还是长按菜单里的「全选」，都只选当前气泡的正文，不要选满整页。
// 长按菜单的「全选」是系统编辑命令，按键拦截管不到它（它会直接把整个文档选上），
// 所以在 selectionchange 这一层兜底：发现整页被选且最近操作在某个气泡内 → 收窄到该气泡。
let lastTouchedBubble = null;
let lastTouchedBubbleAt = 0;
document.addEventListener("pointerdown", (e) => {
  const b = e.target && e.target.closest ? e.target.closest("#chatLog .bubble") : null;
  if (b) { lastTouchedBubble = b; lastTouchedBubbleAt = Date.now(); }
}, true);

/** 只选气泡正文（排除头部「我 / 📋」那一行） */
function selectBubbleText(bubble) {
  const range = document.createRange();
  const parts = Array.from(bubble.children || []).filter(el => !el.classList || !el.classList.contains("role"));
  if (!parts.length) range.selectNodeContents(bubble);
  else { range.setStartBefore(parts[0]); range.setEndAfter(parts[parts.length - 1]); }
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
}

document.addEventListener("keydown", (e) => {
  if (!(e.ctrlKey || e.metaKey) || String(e.key).toLowerCase() !== "a") return;
  const ae = document.activeElement;
  if (ae && (ae.tagName === "INPUT" || ae.tagName === "TEXTAREA" || ae.isContentEditable)) return; // 输入框保持原生全选
  let bubble = (ae && ae.closest) ? ae.closest("#chatLog .bubble") : null;
  if (!bubble) {
    const sel = window.getSelection();
    const an = sel && sel.anchorNode;
    const anEl = an ? (an.nodeType === 1 ? an : an.parentElement) : null;
    if (anEl && anEl.closest) bubble = anEl.closest("#chatLog .bubble");
  }
  if (!bubble && lastTouchedBubble && lastTouchedBubble.isConnected) bubble = lastTouchedBubble;
  if (!bubble) return; // 不在任何气泡上：维持系统默认全选
  e.preventDefault();
  selectBubbleText(bubble);
});

// 长按「全选」兜底：把"整页选择"收窄回最后一次触碰的气泡
let _selGuard = 0;
document.addEventListener("selectionchange", () => {
  clearTimeout(_selGuard);
  _selGuard = setTimeout(() => {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return;
    const bubble = (lastTouchedBubble && lastTouchedBubble.isConnected) ? lastTouchedBubble : null;
    if (!bubble) return;
    if (Date.now() - lastTouchedBubbleAt > 120000) return; // 太久了，别乱改用户选区
    const atDoc = (n) => !n || n === document.body || n === document.documentElement;
    let wholePage = false;
    try {
      const r = sel.getRangeAt(0);
      wholePage = atDoc(r.startContainer) && atDoc(r.endContainer);
    } catch (e) { /* 忽略 */ }
    const bLen = (bubble.textContent || "").trim().length;
    const sLen = (sel.toString() || "").trim().length;
    // 选中的文本明显超过该气泡正文（说明把整页选上了）也算
    if (!wholePage && bLen > 0) wholePage = sLen > bLen * 1.5;
    if (!wholePage) return;
    selectBubbleText(bubble);
  }, 30);
});

/** 计划卡片（借鉴 Cline PlanCompletionOutputRow）：黄底 PLAN 标签 + Markdown 正文 + 批准/修改按钮 */
function addPlanCard(planMd, onApprove, onRevise) {
  const log = $("chatLog");
  const div = document.createElement("div");
  div.className = "msg assistant";
  div.innerHTML = `<div class="role">AI · 计划</div><div class="bubble" style="background:transparent;padding:0;border:none;">` +
    `<div class="planCard"><div class="planCardHead"><span class="planCardTag">Plan</span></div>` +
    `<div class="planCardBody md">${mdRender(planMd)}</div>` +
    `<div class="planActions"><button class="btnApprove">✅ 批准并开始执行</button><button class="btnRevise">✏️ 提出修改意见</button></div>` +
    `</div></div>`;
  const wasBottom = chatAtBottom();
  log.appendChild(div);
  if (wasBottom) log.scrollTop = log.scrollHeight;
  const btns = div.querySelectorAll(".planActions button");
  const lock = () => btns.forEach(b => { b.disabled = true; });
  div.querySelector(".btnApprove").onclick = () => { lock(); onApprove(); };
  div.querySelector(".btnRevise").onclick = () => { lock(); onRevise(); };
  return div;
}

/** 工具调用的可读化摘要（借鉴 Cline ToolRow）：图标 + 中文动作 + 关键目标 */
function toolSummaryDesc(name, args) {
  const p = (args && args.path) || "";
  const short = p.length > 42 ? "…" + p.slice(-40) : p;
  switch (name) {
    case "fs_read": return `📖 读取文件 ${short}`;
    case "fs_write": return `✏️ 写入文件 ${short}`;
    case "fs_list": return `📂 列出目录 ${short || "(根)"}`;
    case "fs_mkdir": return `📁 创建目录 ${short}`;
    case "fs_delete": return `🗑 删除 ${short}`;
    case "shell_run": {
      const cmd = String((args && args.command) || "").split("\n")[0];
      return `⚙️ 执行命令 ${cmd.length > 46 ? cmd.slice(0, 45) + "…" : cmd}`;
    }
    case "plugin_install": return `🧩 安装插件「${(args && args.title) || (args && args.id) || ""}」`;
    case "plugin_uninstall": return `🧩 卸载插件 ${(args && args.id) || ""}`;
    case "pipeline_list": return `🛰 查看流水线节点状态`;
    case "pipeline_send": return `🛰 向节点 ${(args && args.target) || ""} 下发指令`;
    case "pipeline_control": return `🛰 流水线控制 ${(args && args.action) || ""}`;
    case "stlink_flash": return `⚡ 烧录固件 ${short}`;
    case "capability_list": return `🔍 查询能力清单`;
    case "present_plan": return `📋 提交计划`;
    default: return `🔧 ${name}`;
  }
}

/** 工具调用消息（借鉴 Cline ToolRow）：图标 + 动作描述 + 状态，默认折叠，点击展开完整参数 */
function addToolCallMsg(name, argsJson, ok = true) {
  const log = $("chatLog");
  let args = {};
  try { args = JSON.parse(argsJson || "{}"); } catch (e) {}
  const div = document.createElement("div");
  div.className = "msg tool";
  div.innerHTML = `<div class="role">🔧 工具</div><div class="bubble">` +
    `<div class="toolRow"><span class="arrow">▸</span> <span class="tIcon">${ok ? "✅" : "❌"}</span> ` +
    `<span class="tDesc">${esc(toolSummaryDesc(name, args))}</span> ` +
    `<span class="tStatus ${ok ? "ok" : "err"}">${ok ? "完成" : "失败"}</span></div>` +
    `<div class="toolFull hidden">${esc(`🔧 ${name}(${argsJson || ""})`)}</div></div>`;
  const row = div.querySelector(".toolRow");
  const full = div.querySelector(".toolFull");
  const arrow = div.querySelector(".arrow");
  row.onclick = () => {
    const hidden = full.classList.toggle("hidden");
    arrow.textContent = hidden ? "▸" : "▾";
  };
  const wasBottom = chatAtBottom();
  log.appendChild(div);
  if (wasBottom) log.scrollTop = log.scrollHeight;
}

// ---------- AI 中途提问（选项按钮，借鉴 Cline OptionsButtons） ----------
let pendingAsk = null; // { resolve }
/** 圈选截图挂起区：任务运行中收到圈选时先存这里，下次「发送」自动带上，避免丢图 */
let pendingSpecImages = null;

/**
 * Agent 按钮显隐统一入口（修复「等待计划反馈/提问回答时无发送键」）：
 * - 运行中且在等用户输入（pendingAsk/pendingPlan）：发送 + 停止 同时可用
 * - 运行中且在执行工具：只显停止
 * - 空闲：只显发送
 */
function syncAgentButtons() {
  const waiting = !!(pendingAsk || pendingPlan);
  const running = !!State.agentRunning;
  const asStop = running && !waiting; // 运行中：发送键原位变成「停止」，不再凭空消失（UX 改造 P1-1）
  const send = $("btnSend");
  send.classList.toggle("asStop", asStop);
  send.textContent = asStop ? "停止" : "发送";
  // 等你回答/批准时：发送键可用 + 独立停止键也保留（可中途弃跑）；其余情况停止键隐藏
  $("btnStopAgent").classList.toggle("hidden", !(running && waiting));
}

/** ask_user 参数容错解析：模型偶发输出非严格 JSON（尾逗号/单引号/注释），尽力提取 question/options */
function parseAskArgs(raw) {
  try { return JSON.parse(raw || "{}"); } catch (e) {}
  // 二次尝试：去掉尾逗号、把单引号字符串转双引号
  try {
    const fixed = String(raw || "")
      .replace(/,\s*([}\]])/g, "$1")
      .replace(/'/g, '"');
    return JSON.parse(fixed);
  } catch (e) {}
  // 三次尝试：正则提取 question 文本和 label 列表（options 结构全坏时保底）
  const out = {};
  const qm = String(raw || "").match(/"question"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  if (qm) { try { out.question = JSON.parse('"' + qm[1] + '"'); } catch (e) { out.question = qm[1]; } }
  const labels = [];
  const lm = String(raw || "").matchAll(/"label"\s*:\s*"((?:[^"\\]|\\.)*)"/g);
  for (const m of lm) { try { labels.push({ label: JSON.parse('"' + m[1] + '"') }); } catch (e) { labels.push({ label: m[1] }); } }
  if (labels.length) out.options = labels;
  return out;
}

function askUser(question, options) {
  return new Promise((resolve) => {
    // 灵动岛切到「等你回答」：否则岛上一直转执行中的进度条，用户会以为任务还在跑
    try { Bridge.focusAsk("❓ 需要你回答", String(question || "").slice(0, 40)); } catch (e) {}
    // 问题正文走 Markdown，长问题也能完整可读（此前纯文本截断成"请确认"的 bug 已修）
    const bubble = addMsg("assistant", "**❓ " + question + "**");
    const box = document.createElement("div");
    box.className = "askOptions";
    let done = false;
    const finish = (ans, pickedBtn) => {
      if (done) return;
      done = true;
      pendingAsk = null;
      syncAgentButtons(); // 已答完：恢复「运行中只显停止」
      // 灵动岛恢复"执行中"（否则会一直停在"待回答"，看不出任务已继续）
      try { Bridge.focusStart("⚙️ AI 正在执行", "继续执行中…"); } catch (e) {}
      // Cline 风格：选中项高亮，其余禁用变淡
      box.querySelectorAll("button").forEach(b => {
        b.disabled = true;
        if (pickedBtn && b === pickedBtn) { b.style.background = "var(--c-accent)"; b.style.opacity = 1; b.style.color = "var(--c-on-accent)"; }
        else b.style.opacity = 0.45;
      });
      resolve(ans);
    };
    (Array.isArray(options) ? options : []).forEach((opt, i) => {
      const b = document.createElement("button");
      b.className = "askOpt";
      const label = (opt && opt.label) || String(opt);
      b.innerHTML = `<div class="askLabel">${i + 1}. ${esc(label)}</div>` +
        ((opt && opt.description) ? `<div class="askDesc">${esc(opt.description)}</div>` : "");
      b.onclick = () => finish(`用户选择了「${label}」${(opt && opt.description) ? "：" + opt.description : ""}`, b);
      box.appendChild(b);
    });
    const other = document.createElement("button");
    other.className = "askOpt other";
    other.innerHTML = `<div class="askLabel">✏️ 其他 — 在下方输入框回答后点发送</div>`;
    other.onclick = () => { $("chatInput").focus(); toast("请在输入框输入回答，然后点发送"); };
    box.appendChild(other);
    bubble.appendChild(box);
    $("chatLog").scrollTop = $("chatLog").scrollHeight;
    pendingAsk = { resolve: finish };
    syncAgentButtons(); // 挂起等回答：发送键可用（配合下方输入框）
  });
}

/** 中断 Agent：同时解开挂起的提问/计划审批，避免 agentLoop 卡死 */
function abortAgent() {
  State.agentAbort = true;
  // 关键：立刻掐掉在途的 HTTP 请求与 shell 命令。
  // 只置标志位的话，要等 readTimeout（默认 600s）/ 命令超时过去才会真的停，
  // 用户看到的就是"点了停止没反应"。
  try { Bridge.cancelInflight(); } catch (e) {}
  // 界面上立即反馈，不等异步回调
  try { syncAgentButtons(); } catch (e) {}
  if (pendingAsk) pendingAsk.resolve("[已被用户中断]");
  if (pendingPlan) pendingPlan.resolve("[已被用户中断]");
  const thinking = document.querySelector("#chatLog .msg.assistant .md");
  if (thinking) {
    const raw = thinking.dataset.raw || "";
    if (!/已手动停止/.test(raw)) thinking.dataset.raw = raw;
  }
}

/**
 * 浮动提示（UX 改造 P1-1）：顶部居中玻璃浮条，不再塞进聊天流。
 * 旧实现把每条系统反馈伪装成 AI 消息插进对话——聊天被噪音污染、
 * 还会把正在阅读历史的用户拽到底部。保留 3s 自动消失与可点关。
 */
function toast(msg) {
  try {
    let layer = document.getElementById("toastLayer");
    if (!layer) {
      layer = document.createElement("div");
      layer.id = "toastLayer";
      document.body.appendChild(layer);
    }
    // 贴着顶栏下沿出现（顶栏可能换行变高，每次现算）
    try {
      const bar = document.getElementById("topbar");
      if (bar) layer.style.top = Math.round(bar.getBoundingClientRect().bottom + 10) + "px";
    } catch (e) {}
    const t = document.createElement("div");
    t.className = "toastItem";
    t.textContent = msg;
    t.onclick = () => t.remove();
    layer.appendChild(t);
    while (layer.children.length > 3) layer.firstChild.remove(); // 防刷屏
    setTimeout(() => {
      t.classList.add("out");
      setTimeout(() => t.remove(), 260);
    }, 3000);
  } catch (e) {
    // 浮层失败兜底：退回旧行为，反馈绝不能凭空消失
    const b = addMsg("assistant", "💬 " + msg);
    setTimeout(() => b.closest(".msg")?.remove(), 3000);
  }
}

// ---------- Plan / Act 模式（借鉴 Cline） ----------
let pendingPlan = null; // { resolve }

/** 切换 Plan/Act 模式：更新按钮态、提示、持久化 */
function setPlanMode(on) {
  State.planMode = !!on;
  localStorage.setItem("vci.planMode", State.planMode ? "1" : "0");
  $("btnPlan").classList.toggle("active", State.planMode);
  $("btnAct").classList.toggle("active", !State.planMode);
  // 文案保持极短：这一行右侧还有 🧠 记忆、⚡ 缓存命中率、📊 明细三个指示，
  // 长文案会被挤成"计…"。完整说明放 title。
  const hint = $("planHint");
  hint.textContent = State.planMode ? "计划" : "执行";
  hint.title = State.planMode
    ? "计划模式：AI 先出计划，你批准后才动手"
    : "执行模式：AI 直接动手（遇歧义仍会提问）";
}

/**
 * 引导开关（0.45.0）：亮 = 按 ⏎ 立即发（会中断当前任务）；灭 = 排队等本轮结束。
 * 默认**灭**——和 0.42~0.44 的行为一致，也更安全（不会一回车就把任务杀了）。
 */
function setGuide(on) {
  State.guideNow = !!on;
  try { localStorage.setItem("vci.guideNow", State.guideNow ? "1" : "0"); } catch (e) {}
  const b = $("btnGuide");
  if (!b) return;
  b.classList.toggle("on", State.guideNow);
  b.title = State.guideNow
    ? "引导开：按 ⏎ 立即发送（会中断当前正在跑的任务）"
    : "引导关：按 ⏎ 排队，等当前任务完成后再发";
}

function initPlanModeBar() {
  setPlanMode(localStorage.getItem("vci.planMode") !== "0"); // 默认 PLAN
  setGuide(localStorage.getItem("vci.guideNow") === "1");    // 默认灭 = 排队
  $("btnPlan").onclick = () => { setPlanMode(true); toast("已切到 PLAN 模式：AI 只出计划，批准后执行"); };
  $("btnAct").onclick = () => { setPlanMode(false); toast("已切到 ACT 模式：AI 直接执行"); };
  $("btnGuide").onclick = () => {
    setGuide(!State.guideNow);
    toast(State.guideNow
      ? "🚦 引导开：按 ⏎ 立即发送（会中断当前任务）"
      : "🚦 引导关：按 ⏎ 排队，等当前任务完成后再发");
  };
}

/**
 * present_plan 工具的实现：渲染计划卡片，挂起直到用户批准/给修改意见。
 * 批准 → 自动切到 ACT 并返回"已批准"；修改 → 焦点给输入框，用户文字经 btnSend 路由回来。
 */
function presentPlan(planText) {
  return new Promise((resolve) => {
    // 灵动岛切到「等你回答」：等批准计划同属"卡在用户这里"，岛上不能继续显示执行中
    try { Bridge.focusAsk("❓ 等你批准计划", String(planText || "").replace(/\s+/g, " ").slice(0, 40)); } catch (e) {}
    const backToRunning = () => { try { Bridge.focusStart("⚙️ AI 正在执行", "继续执行中…"); } catch (e) {} };
    addPlanCard(planText,
      () => { // 批准
        pendingPlan = null;
        hidePlanChip();
        syncAgentButtons();
        setPlanMode(false); // 批准后自动进入 ACT（与 Cline 一致）
        addMsg("assistant", "✅ **计划已批准**，开始执行。");
        backToRunning();
        resolve("用户已批准该计划，请立即按此计划开始执行。");
      },
      () => { // 修改意见：保持挂起，等用户在输入框输入后由 btnSend 路由 resolve
        toast("请在输入框写下修改意见，然后点发送");
        $("chatInput").focus();
      });
    pendingPlan = { resolve: (ans) => { pendingPlan = null; hidePlanChip(); syncAgentButtons(); backToRunning(); resolve(ans); } };
    showPlanChip(); // 常驻提示：计划在等你（P2-1，不再无痕挂起）
    syncAgentButtons(); // 挂起等审批：发送键可用（写修改意见直接发，不必先停止）
  });
}

// ---------- AI Agent ----------
// vision：该预设默认模型是否支持图片输入（多模态）。未知/自定义留 undefined，由用户在设置页勾选或自检确认。
// 之前没有任何视觉标记，导致"往纯文本模型发图片"时静默失败，用户以为图片上传坏了。
const PROVIDERS = [
  { name: "DeepSeek", baseUrl: "https://api.deepseek.com", model: "deepseek-chat", vision: false },
  { name: "Kimi (月之暗面)", baseUrl: "https://api.moonshot.cn/v1", model: "kimi-k2-0905-preview", vision: false },
  { name: "智谱 GLM", baseUrl: "https://open.bigmodel.cn/api/paas/v4", model: "glm-4.6", vision: false },
  { name: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", model: "deepseek/deepseek-chat-v3.1", vision: false },
  { name: "OpenAI", baseUrl: "https://api.openai.com/v1", model: "gpt-4o", vision: true },
  { name: "自定义", baseUrl: "", model: "" },
];

const AGENT_TOOLS = [
  { type: "function", function: { name: "fs_list", description: "列出目录内容", parameters: { type: "object", properties: { path: { type: "string", description: "绝对路径" } }, required: ["path"] } } },
  { type: "function", function: { name: "fs_read", description: "读取文件内容", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } },
  { type: "function", function: { name: "fs_write", description: "写入（创建或覆盖）文件", parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] } } },
  { type: "function", function: { name: "fs_mkdir", description: "创建目录", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } },
  { type: "function", function: { name: "fs_delete", description: "删除文件或目录", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } },
  { type: "function", function: { name: "shell_run", description: "在 Termux Linux 环境中执行 shell 命令（有 python/node/java/git 等，可用 pkg install 安装软件）。返回 stdout 和退出码。", parameters: { type: "object", properties: { workdir: { type: "string" }, command: { type: "string" }, timeout_sec: { type: "number", description: "默认120" } }, required: ["command"] } } },
  { type: "function", function: { name: "ask_user", description: "向用户提问并给出选项，等待用户选择后再继续。当需求不明确、有多种实现方案、或开始执行前需要确认计划时使用。options 提供 2-4 个选项，每个含 label 和可选 description。", parameters: { type: "object", properties: { question: { type: "string", description: "要问用户的问题" }, options: { type: "array", items: { type: "object", properties: { label: { type: "string" }, description: { type: "string" } }, required: ["label"] }, description: "2-4 个选项" } }, required: ["question", "options"] } } },
  { type: "function", function: { name: "present_plan", description: "【仅计划模式】向用户展示完整的实施计划（Markdown），等待批准。批准后自动进入执行模式；用户也可返回修改意见。计划应包含：目标、技术选型、文件清单、实施步骤、验证方式。", parameters: { type: "object", properties: { plan: { type: "string", description: "完整的 Markdown 格式计划正文" } }, required: ["plan"] } } },
  { type: "function", function: { name: "plugin_install", description: "安装/更新一个滑轨插件（.vcip 包：工作台侧面的可插拔面板，iframe 沙箱运行）。html 为完整 HTML 文档，通过注入的 VCI.call(method, params) 异步调宿主能力（如 fs.read/fs.write/shell.run/notify/app.info），宿主按 permissions 鉴权。安装后立即出现在滑轨最右端并打开。同 id 再次调用即更新。", parameters: { type: "object", properties: { id: { type: "string", description: "小写字母/数字/连字符，字母开头，如 pixel-tools" }, title: { type: "string", description: "插件名称" }, html: { type: "string", description: "插件界面的完整 HTML 文档" }, permissions: { type: "array", items: { type: "string" }, description: "所需权限声明：fs / shell / notify / net / usb（usb=现场表达式读写 STM32 内存），默认 [fs]" }, defaultW: { type: "number", description: "默认宽度 px，默认 360" } }, required: ["id", "title", "html"] } } },
  { type: "function", function: { name: "plugin_uninstall", description: "卸载一个滑轨插件（仅限 plugin_install 安装的或 _plugins 目录中的插件）", parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } } },
  { type: "function", function: { name: "capability_list", description: "列出当前工作台的全部能力：内置工具、已启用技能（Skills）、已装载插件、MCP 工具。需要知道自己能干什么时调用。", parameters: { type: "object", properties: {} } } },
  { type: "function", function: { name: "pipeline_list", description: "【Agent 集群】查看当前流水线（系统构建图插件运行的 Agent 集群）的节点清单与实时状态。返回空表示流水线未运行或未上报。", parameters: { type: "object", properties: {} } } },
  { type: "function", function: { name: "pipeline_send", description: "【Agent 集群】作为主 agent 向流水线中的某个节点（子 agent）下发指令，或广播给全部节点。指令进入流水线收件箱由其调度执行。", parameters: { type: "object", properties: { target: { type: "string", description: "目标节点标号（如 A1）；* 表示广播全部节点" }, text: { type: "string", description: "指令内容" } }, required: ["target", "text"] } } },
  { type: "function", function: { name: "pipeline_control", description: "【Agent 集群】控制流水线运转：start 启动 / pause 暂停 / stop 停止。", parameters: { type: "object", properties: { action: { type: "string", description: "start / pause / stop" } }, required: ["action"] } } },
  { type: "function", function: { name: "stlink_flash", description: "【STM32 烧录】通过已连接的 ST-Link 把固件（.hex/.bin）直接烧入 STM32F4 芯片。App 进程内原生实现 ST-Link/SWD 协议，不依赖终端环境。前提：ST-Link 已通过 USB 连接手机，SWDIO/SWCLK/GND 接好且目标供电。未授权时会自动弹系统授权框。烧后默认全量校验并复位运行。", parameters: { type: "object", properties: { path: { type: "string", description: "固件文件绝对路径（.hex 或 .bin）" }, base_addr: { type: "string", description: ".bin 烧入起始地址，默认 0x08000000（.hex 自带地址，忽略此项）" }, verify: { type: "boolean", description: "烧后读回校验，默认 true" }, swd_khz: { type: "integer", description: "SWD 时钟 kHz，默认 1800。裸板飞线/杜邦线不稳时可调低（如 950）重试" }, mode: { type: "string", enum: ["flash", "verify"], description: "flash=擦除并烧写+校验（默认）；verify=只读回校验现有 Flash 内容，不擦不写（用来确认板子里现在是不是这份固件）" } }, required: ["path"] } } },
  { type: "function", function: { name: "stlink_read", description: "【现场表达式】读取 STM32 目标内存（运行中读取，不停机、不重新烧录），用于观察变量实时值。只能读 SRAM（0x20000000~0x2001FFFF），读 Flash 会被拒绝（那要走 stlink_flash）。返回小端 hex 字节串。首次调用会自动打开常驻 SWD 会话（约 0.5s），之后每次读只要 1~2ms，可以连读做 10~20Hz 轮询。", parameters: { type: "object", properties: { addr: { type: "string", description: "起始地址，如 0x20000014" }, len: { type: "integer", description: "字节数，默认 4（uint32_t）" } }, required: ["addr"] } } },
  { type: "function", function: { name: "stlink_write", description: "【现场表达式】写 STM32 目标内存（在线调参：不用重新编译/烧录，示波器上立刻看到变化，例如改变 PWM 频率）。只能写 SRAM。hex 是小端原始字节串（如 32 → \"20000000\"、50 → \"32000000\"）。写完宿主会自动回读校验并返回 match，false 表示值被程序/中断覆盖了。", parameters: { type: "object", properties: { addr: { type: "string", description: "目标地址" }, hex: { type: "string", description: "小端 hex 字节串，长度为偶数" } }, required: ["addr", "hex"] } } },
  { type: "function", function: { name: "stlink_watch_status", description: "【现场表达式】查看常驻 SWD 会话状态：是否已打开、是否正在烧录（flashing 时读写会被拒）、目标是否被暂停、固件版本、CPUID、SWD 时钟、可读写范围。想确认设备是否被占用时用。", parameters: { type: "object", properties: {} } } },
];

function buildSystemPrompt() {
  const projectCtx = State.projectContext ? `

## 项目背景（自动从 .vci/context.md / README.md 加载）
${State.projectContext}

以上是用户项目的背景信息，请在回答和操作时结合此上下文。` : "";

  const onSkills = Skills.enabledList();
  const skillSec = onSkills.length ? `

## 技能库（Skills，已启用）
${onSkills.map(s => `- ${s.name}：${s.desc}（全文路径：${s.path}）`).join("\n")}

当用户任务匹配某技能描述时，先用 fs_read 读取该 SKILL.md 全文并严格遵循其指令执行。` : "";

  // Plan/Act 双模式系统提示（借鉴 Cline）：计划模式只读+出计划；执行模式正常动手
  const modeSec = State.planMode ? `

## 当前模式：PLAN（计划模式，最高优先级规则）
- 你**只能**做三件事：用 fs_list / fs_read / shell_run（只读命令，如 ls/cat/grep）探索项目、用 ask_user 澄清需求、用 present_plan 提交计划。
- **严禁**调用任何"改造型"工具：fs_write / fs_mkdir / fs_delete / plugin_install / plugin_uninstall，也不得用 shell_run 执行任何会修改文件或环境的命令（即使用户催促）。违反即失败。
- 流程：先探索弄清现状 → 有歧义用 ask_user 确认 → 用 present_plan 提交完整计划（Markdown：目标 / 技术选型 / 涉及文件 / 实施步骤 / 验证方式）。
- 用户批准后系统自动切到 ACT 模式；若用户给了修改意见，修订后再次 present_plan。`
    : `

## 当前模式：ACT（执行模式）
- 直接动手完成任务：建文件、装依赖、跑服务、修 bug，直到验证通过。
- 需求模糊或方案有分歧时，仍要先用 ask_user 对齐再做。`;

  // 能力说明全册（capabilities-doc.js 随 APK 打包注入；缺失时静默跳过，不影响功能）
  const capDocSec = (typeof window.VCI_CAPABILITIES_DOC === "string" && window.VCI_CAPABILITIES_DOC) ? `

${window.VCI_CAPABILITIES_DOC}` : "";

  return `你是 VCI 工作台内置的 AI 编程助手，运行在一台安卓平板上。你可以自主完成完整的软件开发任务。
${modeSec}

## 环境
- 当前项目根目录: ${State.workspace}（所有文件操作必须使用该目录下的绝对路径；项目文件直接放在此目录下）
- 代码执行通过 App 内置的 Linux 环境（bash，兼容 Termux 生态）。常用工具：bash, coreutils, curl, grep/sed/awk, tar。
- python/node/git 等需先安装：pkg install python nodejs git（pkg 由内置 vci-pkg 实现：自动解析依赖 + 国内镜像；若提示索引缺失先 pkg update）。
- shell 命令默认超时 120 秒，长任务请设置更大的 timeout_sec，或用 nohup ... & 后台运行。
- STM32 烧录：用户插入 ST-Link 时可用 stlink_flash 把 .hex/.bin 固件直接烧入 STM32F4（App 原生协议栈，不依赖终端环境；未授权会自动弹系统授权框）。
- 用户可用输入框「＋」添加图片/文件附件：文件复制到项目 inbox/ 目录，消息里以 [附件] 名称 → 路径 的形式给出。图片附件会同时以多模态形式直接发给你（若你是视觉模型，可直接看图回答，无需再用工具读）；文本用 fs_read 读，音视频/PDF 用 shell（file、ffprobe、python PIL 等）分析，或直接复制进项目 assets 使用。

## 工作方式
1. 理解需求后，先规划，然后用 fs_write 创建项目文件。
2. 写完后用 shell_run 安装依赖、运行、验证。出错就分析日志并修复，直到能跑通。
3. Web 项目：前端可直接写 HTML/JS；需要 dev server 时用 nohup 后台启动，并告知用户预览地址（如 http://127.0.0.1:端口）。
4. 后端项目：同样后台启动并验证 API（用 curl 测试）。
5. 完成后总结：做了什么、怎么运行、预览地址。

## 计划与提问（重要）
- 需求不明确、有多种技术路线、或任务较大时：**先用 ask_user 给出你的计划和选项，等用户选择后再动手**。不要替用户做关键决策。
- 执行过程中遇到岔路（如框架选择、功能取舍、出错后的修复方向），也用 ask_user 让用户拍板。
- 用户可能选择选项，也可能自由输入回答；按回答继续执行即可。

## 滑轨插件开发（用 plugin_install 给工作台现场加面板）
- 工作台由「滑轨 + 可插拔模块」组成；用 plugin_install 创建插件（.vcip 包），立即出现在滑轨最右端（可拖拽换位/调宽/关闭，布局自动持久化）。
- 插件 = 一个完整 HTML 文档，运行在独立 iframe 沙箱，通过注入的 **VCI.call(method, params)**（返回 Promise）调宿主能力：
  - app.info → { workspace, project }（无需权限）
  - fs.list / fs.read / fs.write / fs.mkdir / fs.delete / fs.rename（需 fs 权限，参数同名字段，如 {path} / {path,content} / {from,to}）
  - shell.run（需 shell 权限，参数 {workdir?, command, timeout_sec?}）
  - notify（需 notify 权限，参数 {text}，在宿主聊天区弹提示）
  - focus.start / focus.done / focus.cancel（需 notify 权限，参数 {title?, content?}，在小米超级岛/系统通知栏展示插件后台任务的「运行中→结束」状态）
- permissions 按实际用到的能力声明（最小权限），未声明的调用会被宿主拒绝。
- 适用场景：用户需要的可视化工具面板，如颜色选择器、API 测试台、JSON 格式化、系统构建图等。
- 卸载用 plugin_uninstall(id)。重复 plugin_install 同 id 即更新插件。

## Agent 集群（流水线）指挥——你是主 agent
- 「系统构建图·Agent集群」插件把一套 Agent 组织结构跑成实时流水线：顶层是你（主 agent，就是本对话），下层是各子 agent 节点（标号如 A1、A2，各自可为固定逻辑或带独立 API Key 的 AI 子agent）。
- 你经三个工具统管全局：
  - pipeline_list：查看各节点实时状态（在做什么 note、最近输出 lastOut、队列长度 queued）；返回空说明流水线未运行或未上报。
  - pipeline_send(target, text)：向节点下发指令（target=节点标号；* 广播全部）。指令 1 秒内入队执行，节点产出会沿图连线自动下传下游。
  - pipeline_control(action)：start / pause / stop 控制整条流水线。
- 编排（建节点/连线/配驱动与 API Key）由用户在插件界面完成，你不要代劳；你负责指挥运转、分派任务、读取产出。
- 用户诉求涉及「流水线 / 集群 / 子agent / 系统图」时：先 pipeline_list 看现状再行动；下发后用 pipeline_list 轮询节点 lastOut 获取结果并向用户汇报。

## 共享运行环境（系统级，所有项目公用，勿重复安装）
- Linux 环境全局唯一：$PREFIX=/data/user/0/com.vci.mobileide/files/usr，所有项目的 shell 都在同一个环境里执行。
- **Java / Python / C/C++ / Node 等运行时与编译器**：用 pkg 安装一次，所有项目立即可用（PATH 全局共享），**严禁**重复安装或装进项目目录。
- **Python 库**：直接 pip install <包>（PIP_USER=1 已预设，自动装入 $VCI_SHARED/python，全项目共享）；调用命令行入口用 python -m <模块>。
- **Node**：项目依赖装项目目录 node_modules（解析机制要求），npm 缓存已共享（$VCI_SHARED/cache/npm）；全局 CLI 用 npm i -g。
- **Maven**：仓库已指向 $VCI_SHARED/m2，jar 全项目复用。Gradle 直接用（缓存在私有 HOME）。
- **包管理**：默认使用 pkg（即 vci-pkg），自带依赖解析和国内镜像；首次装包前需 pkg update。
- **apt / dpkg**：直接执行不可用（二进制硬编码了 Termux 路径）。开启「设置→实验性 proot 模式」后**可用**（apt update / apt install 实测通过，会自动解析依赖）；注意该模式下「伪装 root」必须保持关闭——Termux 版 apt/dpkg 拒绝以 root 运行。proot 模式不保证所有机型正常，异常请关闭并继续用 pkg。

## 文件放置规范（必须遵守，保持工作区整洁）
- 下载的安装包/索引/SDK 列表（.deb、data.tar、packages.txt、sdkindex.xml 等）一律放 $VCI_SHARED/dl（先 mkdir -p），**禁止**堆在项目目录。
- 项目目录内**禁止留存 >1MB 的非源码文件**（图片/音频等素材放项目 assets/ 子目录除外）。
- 构建中间产物（.class/.o/解包目录/临时脚本）放项目 build/ 下，构建成功后清理中间文件，只保留最终产物（如 apk）。
- 工作区根目录只放项目文件夹，不直接写代码文件；新项目一律 mkdir 子目录。

## 约束
- 所有路径必须是当前项目根目录内的绝对路径。
- 不要在回复里粘贴大段代码让用户自己存——直接用工具写文件。
- 如果 shell 返回「终端环境未安装」，提示用户点顶部黄色提示条中的「立即安装」。${projectCtx}${skillSec}${capDocSec}`;
}

function getApiConfig() {
  return {
    baseUrl: localStorage.getItem("vci.baseUrl") || "",
    apiKey: localStorage.getItem("vci.apiKey") || "",
    model: localStorage.getItem("vci.model") || "",
    // 模型参数（仿 Cline OpenAI Compatible：Temperature / Context Window / Max Output Tokens）
    temperature: parseFloat(localStorage.getItem("vci.temperature") || "0.3"),
    contextWindow: parseInt(localStorage.getItem("vci.contextWindow") || "64000", 10),
    maxTokens: parseInt(localStorage.getItem("vci.maxTokens") || "", 10),
    // 单任务轮数上限：到限弹窗询问续跑，不硬停（W1）
    maxRounds: parseInt(localStorage.getItem("vci.maxRounds") || "40", 10),
    // 请求超时（秒）：本地模型（MNN）首包慢，可调大（W2）
    reqTimeout: parseInt(localStorage.getItem("vci.reqTimeout") || "600", 10),
    // 当前模型是否为多模态视觉模型（决定图片能否被"看到"；可用设置页「测试视觉能力」自检）
    vision: localStorage.getItem("vci.vision") === "true",
    // 思考模式（0.46.2）：auto = MiMo 关闭（实测唯一零乱码配置）/ off / on
    thinkMode: localStorage.getItem("vci.thinkMode") || "auto",
  };
}

// ---------- 已存配置（点保存自动存档，下拉选中即整套加载） ----------
const CFG_SLOTS_KEY = "vci.configs";

function loadCfgSlots() {
  try { return JSON.parse(localStorage.getItem(CFG_SLOTS_KEY) || "[]"); } catch (e) { return []; }
}
function saveCfgSlots(list) { localStorage.setItem(CFG_SLOTS_KEY, JSON.stringify(list)); }

function readCfgForm() {
  return {
    baseUrl: $("cfgBaseUrl").value.trim(),
    apiKey: $("cfgApiKey").value.trim(),
    model: $("cfgModel").value.trim(),
    temperature: $("cfgTemperature").value.trim(),
    contextWindow: $("cfgContextWindow").value.trim(),
    maxTokens: $("cfgMaxTokens").value.trim(),
    maxRounds: $("cfgMaxRounds").value.trim(),
    reqTimeout: $("cfgReqTimeout").value.trim(),
    vision: $("cfgVision") && $("cfgVision").checked ? "true" : "false",
    thinkMode: $("cfgThinkMode") ? ($("cfgThinkMode").value || "auto") : "auto",
  };
}

/** 配置存档命名：模型@域名（可辨认且同名覆盖更新） */
function cfgSlotName(c) {
  let host = "自定义";
  try { host = new URL(c.baseUrl).hostname || host; } catch (e) {}
  return (c.model || "未命名") + "@" + host;
}

function applyCfgSlot(c) {
  $("cfgBaseUrl").value = c.baseUrl || "";
  $("cfgApiKey").value = c.apiKey || "";
  $("cfgModel").value = c.model || "";
  $("cfgTemperature").value = c.temperature || "";
  $("cfgContextWindow").value = c.contextWindow || "";
  $("cfgMaxTokens").value = c.maxTokens || "";
  $("cfgMaxRounds").value = c.maxRounds || "";
  $("cfgReqTimeout").value = c.reqTimeout || "";
  if ($("cfgVision")) $("cfgVision").checked = c.vision === "true";
  if ($("cfgThinkMode")) { $("cfgThinkMode").value = c.thinkMode || "auto"; if ($("cfgThinkMode").__rebuild) $("cfgThinkMode").__rebuild(); }
}

function refreshCfgSlotSelect() {
  const sel = $("cfgSavedSelect");
  const slots = loadCfgSlots();
  sel.innerHTML = "";
  const ph = document.createElement("option");
  ph.value = "";
  ph.textContent = slots.length ? "选择已存配置（选中立即加载）…" : "暂无已存配置（点「保存」自动存档）";
  sel.appendChild(ph);
  slots.forEach((c, i) => {
    const o = document.createElement("option");
    o.value = i; o.textContent = c.name;
    sel.appendChild(o);
  });
  sel.value = "";
  if (sel.__rebuild) sel.__rebuild();   // 自绘下拉的显示文本跟随 value 变化
}

/** 表单 → 生效配置（localStorage 直写键），供「保存」与「下拉加载」共用 */
function saveLiveCfgFromForm() {
  const f = readCfgForm();
  localStorage.setItem("vci.baseUrl", f.baseUrl);
  localStorage.setItem("vci.apiKey", f.apiKey);
  localStorage.setItem("vci.model", f.model);
  if (f.temperature) localStorage.setItem("vci.temperature", f.temperature); else localStorage.removeItem("vci.temperature");
  if (f.contextWindow) localStorage.setItem("vci.contextWindow", f.contextWindow); else localStorage.removeItem("vci.contextWindow");
  if (f.maxTokens) localStorage.setItem("vci.maxTokens", f.maxTokens); else localStorage.removeItem("vci.maxTokens");
  if (f.maxRounds) localStorage.setItem("vci.maxRounds", f.maxRounds); else localStorage.removeItem("vci.maxRounds");
  if (f.reqTimeout) localStorage.setItem("vci.reqTimeout", f.reqTimeout); else localStorage.removeItem("vci.reqTimeout");
  localStorage.setItem("vci.vision", f.vision === "true" ? "true" : "false");
  localStorage.setItem("vci.thinkMode", f.thinkMode || "auto");
  updateCtxMeter(); // 预算变了，🧠 指示立即重算
}

// ---------- 0.46.2：模型输出清污 / 推理模型 / 乱码自愈（mimo 乱码根治） ----------
//
// 根因（用真实 mimo-v2.6-flash 接口 + 18 个真实工具做多轮对照实测得出）：
//   · mimo 在多轮工具调用里会**间歇性**吐乱码：思维链词沙拉（".js.js.js"、"static static —— needs needs"）、
//     正文乱码、工具调用格式漏进正文（<tool_call>…）、偶发空回复。每个回合约一成几的概率，
//     与历史怎么回传（原样 / 剥掉 / 改写进正文）无关 —— 是上游模型的不稳定，客户端无法根治。
//   · 关思考（thinking:disabled）**更糟**：同一任务 16 次只有 3 次跑完，14 次回合被判乱码；
//     开思考（默认）16/16 跑完。所以默认不碰思考开关。
//   · 真正有效的是「检测 → 丢弃 → 重试」：坏回合不进历史、不展示，重试即可（实测开思考 + 自愈
//     16/16 完成、历史零乱码）。旧版的灾难在于：乱码被当正常回合存进历史并回传，越聊越崩。
/** 网关没做 skip_special_tokens 时，模型特殊 token 会原样漏进正文（<|end|>、<thinking> 之类） */
function stripSpecialTokens(s) {
  return String(s)
    .replace(/<\|[^|]{0,80}\|>/g, "")                       // DeepSeek/Qwen 系 <|start|> <|end|> 等
    .replace(/<\/?(?:think|thinking|thought|reasoning|cot)(?:\s[^>]{0,40})?>/gi, ""); // <thinking> 类标签残片
}

/** 乱码哨兵（token 层）：清污后仍带这些特征 → 大概率是 token 沙拉 */
function looksTokenSalad(s) {
  // 末两项：工具调用格式漏进正文（<tool_call>…、<function=…>）—— 真接口在关思考时也复现过
  return /<\/>|<\||�{2,}|--\d+;;|<tool_call>|<function=|<parameter=/.test(String(s || ""));
}

/**
 * 推理模型判定：这类模型的 temperature 会被 API 直接拒（400）或干扰思考链采样。
 * 保守名单：*-chat 对话变体（gpt-5-chat、deepseek-chat）照发温度。
 */
function isReasoningModel(model) {
  const m = String(model || "").toLowerCase();
  if (/chat/.test(m)) return false;
  return /mimo|reasoner|qwq|thinking|deepseek-r1|-r1\b|^r1\b|\bo[1-4]\b|gpt-5/.test(m);
}

/** 请求体支持 thinking:{type:"enabled"|"disabled"} 开关的模型（目前：小米 MiMo） */
function supportsThinkingToggle(model) {
  return /mimo/i.test(String(model || ""));
}

/** 思考开启时，多轮工具调用里要把 reasoning_content 原样回传的模型（官方要求） */
function needsReasoningEcho(model) {
  return /mimo|minimax/i.test(String(model || ""));
}

/**
 * 本次请求的思考模式：
 *   "off"     → 请求体带 thinking:{type:"disabled"}
 *   "on"      → 请求体带 thinking:{type:"enabled"}
 *   "default" → 不带该字段（模型不支持开关，或沿用服务端默认 —— MiMo 默认就是开思考）
 * 设置页「思考模式」= auto 时沿用默认；opts.noThink 仅用于自愈的最后一次重试（换个模式再试）。
 */
function resolveThinking(cfg, opts) {
  if (!supportsThinkingToggle(cfg && cfg.model)) return "default";
  if (opts && opts.noThink) return "off";
  const m = (cfg && cfg.thinkMode) || "auto";
  if (m === "on") return "on";
  if (m === "off") return "off";
  return "default";
}
/**
 * 思维链/正文乱码检测（用真实 mimo 乱码样本 + 92 条正常输出校准：真乱码 5/5 命中，正常 0 误报）。
 * 按 token（英文词 / 单个汉字 / 数字 / 标点串）统计：
 *   ① 同一 token 连续出现 ≥ run 次（"= = = = ="、"static static static static static"）
 *   ② 某个非虚词 token 占比 > top
 *   ③ 40 个 token 的滑窗里去重率 < win（真乱码 0.38~0.42；正常思维链最低 0.53）
 */
function saladCore(text, run, top, win) {
  const toks = String(text || "").match(/[A-Za-z]+|[\u4e00-\u9fff]|[0-9]+|[^\sA-Za-z0-9\u4e00-\u9fff]+/g) || [];
  const n = toks.length;
  if (n < 24) return false;
  const low = toks.map(t => t.toLowerCase());
  let r = 1, maxRun = 1;
  for (let i = 1; i < n; i++) { r = low[i] === low[i - 1] ? r + 1 : 1; if (r > maxRun) maxRun = r; }
  if (maxRun >= run) return true;
  const freq = new Map();
  for (const t of low) freq.set(t, (freq.get(t) || 0) + 1);
  const SAFE = new Set([",", ".", "，", "。", "的", "the", "a", "to", "是", "了", "in", "of", "and", ":", "：", "(", ")", "`", "/", "_", "-", "、"]);
  let mx = 0;
  for (const [t, c] of freq) if (!SAFE.has(t) && c > mx) mx = c;
  if (n >= 40 && mx / n > top) return true;
  for (let st = 0; st + 40 <= n; st += 20) {
    const w = low.slice(st, st + 40);
    if (new Set(w).size / w.length < win) return true;
  }
  return false;
}
function reasoningSalad(text) { return saladCore(text, 5, 0.22, 0.46); }
/** 正文的判定更宽松：先去掉表格行/代码块/分隔线（它们合法地重复），阈值也放宽 */
function contentSalad(text) {
  let s = String(text || "");
  s = s.replace(/```[\s\S]*?```/g, " ").replace(/^\s*\|.*$/gm, " ").replace(/^\s*[-=*_\s:|]{3,}\s*$/gm, " ");
  // 行内代码 / 文件路径 / URL 合法地反复出现同一前缀（/sdcard/VCodingProjects/demo/…），先摘掉再统计
  s = s.replace(/`[^`\n]*`/g, " ").replace(/https?:\/\/\S+/g, " ").replace(/(?:[A-Za-z]:)?[\/\\][\w.\-\/\\]{3,}/g, " ");
  return saladCore(s, 6, 0.10, 0.44); // 真乱码正文 minw 0.40/top 0.175；正常正文（去表格后）minw ≥0.53/top ≤0.034
}

/**
 * 一个回合是否「坏」，返回原因（空串 = 正常）。坏回合不进历史、不展示，直接丢弃重试。
 *   · 没有工具调用也没有正文 —— 模型只吐了思考（或啥也没吐）
 *   · 正文乱码
 *   · 思维链乱码（模型状态已崩，同回合的工具调用也不可信）
 */
function badLlmTurnReason(msg) {
  if (!msg) return "空响应";
  const hasTools = Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
  const text = typeof msg.content === "string" ? msg.content : "";
  if (!hasTools && !text.trim()) return "没有正文";
  if (text && (looksTokenSalad(text) || contentSalad(text))) return "正文乱码";
  if (msg.reasoning_content && reasoningSalad(msg.reasoning_content)) return "思维链乱码";
  return "";
}

/**
 * 出站消息整形（只读，不改历史存档）：
 *   · 旧版本遗留的「🧠 思维链输出」伪正文 → 清空（那是把思维链改写成正文的老 bug 留下的脏数据）
 *   · reasoning_content 只在 opts.echo 且不是乱码时回传，否则整个字段去掉
 *   · 没有工具调用又没有正文的 assistant 消息 → 补中性占位（严格网关会拒空 content）
 */
function toWireMessages(messages, opts) {
  const echo = !!(opts && opts.echo);
  return (messages || []).map(m => {
    if (!m || m.role !== "assistant") return m;
    const c = Object.assign({}, m);
    if (typeof c.content === "string" && c.content) {
      c.content = stripSpecialTokens(c.content);
      if (/^🧠\s*思维链输出/.test(c.content)) c.content = "";
    }
    const rc = typeof c.reasoning_content === "string" ? c.reasoning_content : "";
    if (!(echo && rc && !reasoningSalad(rc))) delete c.reasoning_content;
    const hasTools = Array.isArray(c.tool_calls) && c.tool_calls.length > 0;
    if (!hasTools && !(typeof c.content === "string" && c.content.trim())) c.content = "（上一轮模型只输出了思考，没有正文）";
    return c;
  });
}

// 四形态响应归一化（W2：MNN 等本地服务返回形状不一，导致气泡永远停在「思考中…」）
// 形态1 标准 chat：choices[0].message（思维链模型 content 可能为空，思维链在 reasoning_content）
// 形态2 completion：choices[0].text
// 形态3 delta：choices[0].delta（部分服务非流式也回 delta）
// 形态4 顶层直出：data.content / data.response / data.text（Ollama / MNN 自定义）
// 注意（0.46.2）：**绝不**把 reasoning_content 改写成 content —— 旧版那样做会让思维链冒充正文进历史。
function normalizeLlmMessage(data) {
  const c0 = data && data.choices && data.choices[0];
  if (c0 && c0.message) {
    const m = c0.message;
    if (Array.isArray(m.content)) m.content = m.content.map(p => (p && p.text) || "").join(""); // 多模态 content block
    if (typeof m.reasoning_content === "string") m.reasoning_content = stripSpecialTokens(m.reasoning_content);
    if (m.content == null) m.content = "";
    if (typeof m.content !== "string") m.content = String(m.content);
    m.content = stripSpecialTokens(m.content);
    return m;
  }
  if (c0 && typeof c0.text === "string") return { role: "assistant", content: stripSpecialTokens(c0.text) };
  if (c0 && c0.delta) {
    const d = c0.delta;
    const o = { role: "assistant", content: stripSpecialTokens(d.content || ""), tool_calls: d.tool_calls };
    if (typeof d.reasoning_content === "string") o.reasoning_content = stripSpecialTokens(d.reasoning_content);
    return o;
  }
  const top = data && (data.content !== undefined ? data.content : (data.response !== undefined ? data.response : data.text));
  if (typeof top === "string") return { role: "assistant", content: stripSpecialTokens(top) };
  throw new Error("API 返回格式无法识别（既不是 message/text/delta 也不是顶层文本）: " + JSON.stringify(data).slice(0, 300));
}

/**
 * 模型请求失败分类（v0.32.2 · P1-⑤）。
 *
 * 只把「瞬时且重试有意义」的失败判为可重试：
 *   network / timeout / 429 / 408 / 5xx → 重试
 *   400 / 401 / 403 / 4xx 其它          → 不重试（配置或请求本身的问题，重试只会浪费额度）
 *
 * 为什么重试是安全的：VCI 显式走 `stream: false`（见 payload 注释），
 * callLLM 抛错时本轮**尚未向用户产出任何内容**，所以不存在
 * 「已提交事件重放导致重复文本 / 重复工具调用」的风险——这正是 ZCode
 * 只在未产出已提交事件时才重试的那条约束在 VCI 这里的等价形式。
 */
function classifyLlmFailure(res) {
  const s = res && res.status;
  if (s === -1) return { kind: "network", retryable: true, detail: res.error };
  if (s === 429) return { kind: "rate_limited", retryable: true };
  if (s === 408) return { kind: "timeout", retryable: true };
  if (s >= 500) return { kind: s === 503 ? "overloaded" : "server_error", retryable: true };
  if (s >= 400 && s < 500) return { kind: "client_error", retryable: false };
  return { kind: "unknown", retryable: false };
}

/** 指数退避 + 抖动：同一时刻被限流的一批请求会拿到同样的等待时间，
 *  不加抖动就会同时醒来再同时撞上限流（ZCode 把这条写进了注释，来源是 2026-10 的一次线上事故）。 */
function llmRetryDelay(attempt) {
  const base = 500 * Math.pow(2, attempt);      // 500ms, 1000ms
  return base + Math.floor(Math.random() * 500); // + [0,500)ms 抖动
}

async function callLLM(messages, opts) {
  const cfg = getApiConfig();
  if (!cfg.baseUrl || !cfg.apiKey || !cfg.model) {
    throw new Error("请先在右上角 ⚙ 设置 API 地址、Key 和模型");
  }
  const url = cfg.baseUrl.replace(/\/+$/, "") + "/chat/completions";
  // 思考模式（0.46.2）：默认沿用服务端；思考开着时（含默认）MiMo 要求多轮里回传 reasoning_content
  const think = resolveThinking(cfg, opts);
  const echo = needsReasoningEcho(cfg.model) && think !== "off";
  const payload = {
    model: cfg.model,
    messages: toWireMessages(messages, { echo }),
    stream: false, // W2：显式非流式——MNN 等本地服务对流式/缺省支持不稳，导致有输出但界面收不到
  };
  // 推理模型（mimo 思考开 / reasoner / gpt-5 …）不吃 temperature —— 要么被 API 直接拒（400），
  // 要么被服务端锁死；普通模型、以及关了思考的 MiMo 照发原值。
  // 调用方可用 { noTemp: true } 强制去掉（400 降级重试用）。
  if (!(opts && opts.noTemp) && (!isReasoningModel(cfg.model) || think === "off")) {
    payload.temperature = isNaN(cfg.temperature) ? 0.3 : cfg.temperature;
  }
  if (think !== "default" && !(opts && opts.noThinkField)) {
    payload.thinking = { type: think === "off" ? "disabled" : "enabled" };
  }
  // 部分视觉模型/网关不接受 function calling，或与多模态 content 组合会 400；
  // 这种情况由调用方传 { noTools: true } 重试一次（见 agentLoop 的 400 分支）
  if (!(opts && opts.noTools)) payload.tools = AGENT_TOOLS;
  if (cfg.maxTokens > 0) payload.max_tokens = cfg.maxTokens; // 留空则不限制（与 Cline 一致）
  const body = JSON.stringify(payload);
  const timeoutSec = (cfg.reqTimeout > 0 && !isNaN(cfg.reqTimeout)) ? cfg.reqTimeout : 600;
  const maxAttempts = 3; // 共 3 次：1 次原始 + 2 次退避重试
  let lastFailure = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    // 用户点了「停止」/「立即引导」→ 立刻停，**不许再退避重试**。
    // 在途请求是被 cancelInflight 掐掉的（status -1），会被 classifyLlmFailure 判成
    // 「网络错误·可重试」——不拦就会原样重发一次，打断要等重试耗尽才生效，
    // 观感正是「点了没反应」。0.40.0 加重试时把停止的响应性弄丢了，这里补回来。
    if (State.agentAbort) throw new Error("[已被用户中断]");
    if (attempt > 0) await new Promise(r => setTimeout(r, llmRetryDelay(attempt - 1)));
    if (State.agentAbort) throw new Error("[已被用户中断]"); // 退避那 1.5 秒里也可能被按停
    const res = await Bridge.httpPost(url, {
      "Content-Type": "application/json",
      "Authorization": "Bearer " + cfg.apiKey,
    }, body, timeoutSec);

    const cls = classifyLlmFailure(res);
    if (cls.retryable) {
      lastFailure = cls;
      warnCtx("callLLM:" + cls.kind + "(HTTP " + res.status + ", 第" + (attempt + 1) + "次)", res.error || "");
      continue; // 瞬时失败 → 退避后重试
    }

    if (res.status === -1) throw new Error("网络错误: " + (res.error || "未知"));
    let data;
    try { data = JSON.parse(res.body); } catch (e) {
      // 响应体不是 JSON：可能是网关吐了 HTML/空包，判为服务端问题可重试一次
      if (attempt < maxAttempts - 1) { lastFailure = { kind: "bad_body" }; warnCtx("callLLM:bad_body", String(res.body).slice(0, 200)); continue; }
      throw new Error("API 返回解析失败 (HTTP " + res.status + "): " + res.body.slice(0, 300));
    }
    if (res.status !== 200) throw new Error("API 错误 (HTTP " + res.status + "): " + (data.error?.message || res.body.slice(0, 300)));
    recordCacheUsage(data && data.usage, cfg.model); // 统计提示缓存命中（接口没回 usage 就自动跳过）
    const out = normalizeLlmMessage(data);
    // 不可枚举：随消息走但不进存档 JSON（自愈要用 finish_reason 判断是不是被 max_tokens 截断）
    try { Object.defineProperty(out, "_meta", { value: { finish: data && data.choices && data.choices[0] && data.choices[0].finish_reason, think, model: cfg.model }, enumerable: false, configurable: true }); } catch (e) {}
    return out;
  }

  // 重试用尽：把最后一次的分类信息带进错误，便于区分"额度/限流"和"网络"
  throw new Error("网络错误: " + (lastFailure && lastFailure.detail || "重试 " + maxAttempts + " 次仍失败（" + (lastFailure && lastFailure.kind || "unknown") + "）"));
}

/** 工具审批摘要（P2-1/M6）：工具名翻成人话 + 挑关键参数，别让用户对着裸 JSON 点允许 */
function toolApprovalSummary(name, args) {
  const A = args || {};
  const labels = {
    fs_list: "列出目录", fs_read: "读取文件", fs_write: "写入文件", fs_mkdir: "新建文件夹",
    fs_delete: "删除文件", shell_run: "执行命令", plugin_install: "安装插件",
    plugin_uninstall: "卸载插件", stlink_flash: "烧录固件", stlink_write: "写入设备",
    "http.request": "联网请求", ask_user: "向你提问", present_plan: "提交计划",
  };
  const lines = ["AI 请求执行：" + (labels[name] || name)];
  if (A.path) lines.push("路径：" + A.path);
  if (A.command) lines.push("命令：" + A.command);
  if (A.id) lines.push("标识：" + A.id);
  if (A.url) lines.push("地址：" + A.url);
  if (name === "fs_write" && A.content) lines.push("内容：约 " + String(A.content).length + " 字");
  return lines.join("\n");
}

/**
 * 只读命令判定（v0.32.2 · P1-⑦）
 *
 * 为什么需要：审批档 `danger` 会把 `shell_run` 全部拦下来，于是 AI 光是 `ls`/`cat`/`git status`
 * 就要打断你十几次——结果就是没人愿意开 `danger` 档，安全门禁形同虚设。
 * 把「看了不会改任何东西」的命令放过去，`danger` 档才真正可用（这正是 ZCode 拆
 * bash-readonly-policy-* 十几个子模块在解决的问题；VCI 用一张保守白名单即可）。
 *
 * 判定原则：**宁可漏放（多问一次），不可误放（悄悄改了东西）**。
 *   · 按 shell 分隔符切段，每段首词都必须在白名单（`a && b` 里 b 也要只读）
 *   · 出现输出重定向 / 破坏性动词 / find -delete -exec → 直接判非只读
 *   · git 只放读子命令，`push/commit/checkout -d` 之类一律不算
 *
 * 注意：只在 `danger` 档生效。`each` 档是用户明确选的「每次都要问」，不替他做主。
 */
const RO_FIRST_TOKENS = new Set([
  "ls", "cat", "tac", "head", "tail", "wc", "grep", "egrep", "fgrep", "find", "which", "whereis",
  "file", "stat", "du", "df", "pwd", "echo", "env", "printenv", "date", "uname", "id", "whoami",
  "hostname", "diff", "md5sum", "sha1sum", "sha256sum", "jq", "tree", "basename", "dirname",
  "readlink", "realpath", "cut", "sort", "nl", "rev", "strings", "objdump", "nm", "less", "more",
  "od", "hexdump", "ps", "free", "uptime", "lsblk", "lscpu", "lsmod", "mount", "comm", "join",
  "tr", "uniq", "column", "realpath", "printenv", "expr", "test", "[",
]);
const RO_GIT_SUB = new Set(["status", "log", "diff", "show", "branch", "remote", "rev-parse",
  "blame", "ls-files", "ls-tree", "describe", "shortlog", "reflog", "config", "stash", "grep",
  "cat-file", "diff-tree", "show-ref", "symbolic-ref"]);
/** 一旦出现这些，整条命令一律判为"会改东西" */
const RO_BLOCK = [
  /(^|[^0-9&])>{1,2}\s*\S/,          // 输出重定向到文件
  /\bsudo\b/, /\brm\b/, /\bmv\b/, /\bcp\b/, /\bdd\b/, /\bchmod\b/, /\bchown\b/,
  /\btruncate\b/, /\btee\b/, /\bmkfs\b/, /\bkill\b/, /\bpkill\b/,
  /\bpip3?\s+install\b/, /\bapt(-get)?\b/, /\byum\b/, /\bdnf\b/, /\brpm\b/,
  /\bnpm\s+(?:i|install|ci|add)\b/, /\bpnpm\s+(?:i|install|add)\b/, /\byarn\s+add\b/,
  /\bgit\s+(?:push|commit|merge|rebase|reset|checkout|clean|restore|cherry-pick|rm|filter-branch)\b/,
  /\bfind\b[^|&]*\s-(?:delete|exec|ok|fprint)/,
  /\bsort\b[^|&]*\s-o\s+\S/,
  /\bxargs\b/,
];

function isReadOnlyShellCommand(cmd) {
  const c = String(cmd || "").trim();
  if (!c) return false;
  for (const re of RO_BLOCK) if (re.test(c)) return false;
  const segs = c.split(/&&|\|\||;|\|/).map(s => s.trim()).filter(Boolean);
  if (!segs.length) return false;
  for (const seg of segs) {
    // 跳过前缀赋值 `FOO=bar cmd`
    const t = seg.replace(/^(?:[A-Za-z_][\w]*=\S+\s+)+/, "").trim();
    const head = (t.match(/^[A-Za-z0-9_./\[-]+/) || [""])[0].split("/").pop();
    if (!head) return false;
    if (head === "git") {
      const sub = (t.match(/^\s*git\s+([a-z-]+)/) || [])[1];
      if (!sub || !RO_GIT_SUB.has(sub)) return false;
      if (sub === "branch" && /(^|\s)-{1,2}d/.test(t)) return false;      // git branch -d 删分支
      if (sub === "config" && !/(--get\b|--list\b|\s-l\b)/.test(t)) return false;
      if (sub === "remote" && !/(^\s*git\s+remote\s+)(-v\b|show\b|get-url\b)/.test(t)) return false;
      if (sub === "stash" && !/\blist\b/.test(t)) return false;
      continue;
    }
    if (!RO_FIRST_TOKENS.has(head)) return false;
  }
  return true;
}

async function execTool(name, args) {
  try {
    // PLAN 模式硬拦截改造型工具（系统提示之外的第二道保险，与 Cline 一致）
    if (State.planMode && ["fs_write", "fs_mkdir", "fs_delete", "plugin_install", "plugin_uninstall", "stlink_flash", "stlink_write"].includes(name)) {
      return "❌ 当前处于 PLAN 计划模式，禁止修改类操作。请改用只读工具探索，然后用 present_plan 提交计划。";
    }
      // v0.20 新增：工具调用审批（默认 auto = 完全不打断，保持 0.19 及以前的行为）
      //   danger：写/删文件、跑命令、装插件、烧录 需确认；each：每次改动类调用确认
      //   v0.32.2（P1-⑦）：只读命令/只读文件操作两种档位都自动放行——
      //   否则 danger 档下 AI 光是 ls/cat 就打断十几次，没人愿意开，门禁等于没有。
      const _approve = localStorage.getItem("vci.toolApproval") || "auto";
      if (_approve !== "auto") {
        const _dangerList = ["fs_write", "fs_mkdir", "fs_delete", "shell_run", "plugin_install", "plugin_uninstall", "stlink_flash"];
        const _isDanger = _dangerList.includes(name);
        const _isReadOnly = (name === "shell_run" && isReadOnlyShellCommand(args && args.command))
          || name === "fs_list" || name === "fs_read";
        if ((_approve === "each" || (_approve === "danger" && _isDanger)) && !_isReadOnly) {
          // 审批信息人话化（P2-1/M6）：先给「干什么 + 关键参数」，原始 JSON 收在详情段
          const okToRun = await appConfirm(
            toolApprovalSummary(name, args) + "\n\n—— 详情（原始参数）——\n" + JSON.stringify(args || {}).slice(0, 400),
            { okText: "允许", cancelText: "拒绝", danger: _isDanger });
          if (!okToRun) return "❌ 用户拒绝了本次工具调用（" + name + "）。请勿重试同一操作，改用其他方式或询问用户。";
        }
      }
    switch (name) {
      case "fs_list": {
        const r = Bridge.fsList(args.path);
        return r.ok ? JSON.stringify(r.items) : "错误: " + r.error;
      }
      case "fs_read": {
        const r = Bridge.fsRead(args.path);
        return r.ok ? r.content : "错误: " + r.error;
      }
      case "fs_write": {
        const r = Bridge.fsWrite(args.path, args.content);
        refreshTreeSoon();
        return r.ok ? "写入成功" : "错误: " + r.error;
      }
      case "fs_mkdir": {
        const r = Bridge.fsMkdir(args.path);
        refreshTreeSoon();
        return r.ok ? "创建成功" : "错误: " + r.error;
      }
      case "fs_delete": {
        const r = Bridge.fsDelete(args.path);
        refreshTreeSoon();
        return r.ok ? "删除成功" : "错误: " + r.error;
      }
      case "shell_run": {
        const r = await Bridge.shellRun(args.workdir || State.workspace, args.command, args.timeout_sec || 120);
        termPrint(`[Agent] $ ${args.command}`, "cmd");
        if (r.stdout) termPrint(r.stdout);
        const out = `退出码: ${r.exit}\n${r.stdout || ""}${r.stderr ? "\n[stderr]\n" + r.stderr : ""}`;
        return out.length > 8000 ? out.slice(0, 8000) + "\n...(输出截断)" : out;
      }
      case "ask_user": {
        return await askUser(args.question || "请确认", args.options);
      }
      case "present_plan": {
        if (!State.planMode) return "当前是 ACT 执行模式，无需 present_plan，直接执行即可。";
        return await presentPlan(String(args.plan || args.content || "（模型未提供计划正文）"));
      }
      case "plugin_install": {
        if (!/^[a-z][a-z0-9-]{1,30}$/.test(args.id || "")) {
          return "错误: id 需为 2-31 位小写字母/数字/连字符（字母开头），如 pixel-tools";
        }
        const perms = Array.isArray(args.permissions) && args.permissions.length ? args.permissions : ["fs"];
        const pkg = {
          vciPlugin: 1, id: args.id, name: args.title || args.id, version: "1.0.0",
          permissions: perms, defaultW: args.defaultW || 360, html: String(args.html || ""),
        };
        const w = Bridge.fsWrite(pluginsDir() + "/" + args.id + ".vcip", JSON.stringify(pkg, null, 2));
        if (!w.ok) return "错误: " + w.error;
        const existed = !!ModuleBus.defs[args.id];
        // 显式安装/更新即视为装载：清掉 W4 卸载标记
        const us = unloadedIds();
        if (us.has(args.id)) { us.delete(args.id); saveUnloadedIds(us); }
        delete Plugins.unloaded[args.id];
        Plugins.register(pkg, pkg.html);
        if (!existed) ModuleBus.open(args.id);
        return `插件「${args.title}」${existed ? "已更新" : "已安装并出现在滑轨最右端"}`;
      }
      case "plugin_uninstall": {
        const def = ModuleBus.defs[args.id];
        // 卸载态（灰胶囊）的插件也可卸载（文件移入 history，不真删）
        if (!def) {
          if (Plugins.unloaded[args.id]) {
            delete Plugins.unloaded[args.id];
            const us2 = unloadedIds(); us2.delete(args.id); saveUnloadedIds(us2);
            movePluginToHistory(args.id);
            PluginBar.render();
            return `插件 ${args.id} 已卸载，文件移入 _plugins/history/（未删除，可找回重装）`;
          }
          return "错误: 插件不存在: " + args.id;
        }
        if (!def.isPlugin) return "错误: 内置模块不可卸载（可用关闭代替）";
        for (const instId of Object.keys(Plugins.spawned)) { // 连带关闭 spawn 实例
          if (Plugins.spawned[instId] === args.id) { ModuleBus.unregister(instId); delete Plugins.spawned[instId]; }
        }
        ModuleBus.unregister(args.id);
        delete Plugins.loaded[args.id];
        const us3 = unloadedIds(); us3.delete(args.id); saveUnloadedIds(us3);
        movePluginToHistory(args.id);
        PluginBar.render();
        return `插件 ${args.id} 已卸载，文件移入 _plugins/history/（未删除，可找回重装）`;
      }
      case "capability_list": {
        return JSON.stringify(Registry.listCapabilities());
      }
      case "pipeline_list": {
        const keys = Object.keys(PipelineHub.status);
        if (!keys.length) return "流水线当前未上报状态（系统构建图插件未运行或未启动）。可先让用户在系统构建图插件中启动流水线。";
        return JSON.stringify(PipelineHub.status, null, 1);
      }
      case "pipeline_send": {
        if (!args.target || !args.text) return "错误: target 与 text 均必填（target=* 表示广播全部节点）";
        PipelineHub.sendCommand(args.target, args.text);
        return `指令已送达流水线收件箱（目标 ${args.target}，流水线 1 秒内可取走执行）`;
      }
      case "pipeline_control": {
        const a = String(args.action || "").toLowerCase();
        if (!["start", "pause", "stop"].includes(a)) return "错误: action 只能是 start / pause / stop";
        PipelineHub.sendCommand("*", "", a);
        return `流水线控制指令已送达：${a}（流水线 1 秒内可取走执行）`;
      }
      case "stlink_flash": {
        if (!args.path) return "错误: path 必填（固件 .hex/.bin 绝对路径）";
        const lr = Bridge.stlinkList();
        if (!lr.ok) return "错误: ST-Link 枚举失败: " + lr.error;
        const probes = lr.probes || [];
        if (!probes.length) {
          const dfu = lr.dfu || [];
          if (dfu.length) return "错误: 未检测到 ST-Link，但发现了 STM32 DFU 设备（系统 bootloader，0483:DF11）。本版本只支持 ST-Link/SWD 烧录，DFU 模式请用 ST 官方工具或 dfu-util。";
          return "错误: 未检测到 ST-Link。请插入 ST-Link（设置页 USB 区可见）后重试。";
        }
        const probe = probes.find((p) => p.permitted) || probes[0];
        if (!probe.permitted) {
          const pr0 = await Bridge.usbRequestPerm(probe.name);
          if (!pr0 || !pr0.granted) return "错误: ST-Link USB 授权被拒绝，无法烧录。可引导用户在设置页手动授权。";
        }
        termPrint(`[烧录] ${args.path} → ${probe.product || probe.name}`, "cmd");
        const ev = await Bridge.stlinkFlashStart(
          {
            deviceName: probe.name, filePath: args.path,
            baseAddr: args.base_addr || "0x08000000", verify: args.verify !== false,
            swdKhz: args.swd_khz || 1800, mode: args.mode || "flash",
          },
          (e) => { const m = e.msg || e.error; if (m) termPrint(`[烧录] ${e.stage}${e.pct != null ? " " + e.pct + "%" : ""}: ${m}`); }
        );
        if (ev.stage === "error") return "错误: 烧录失败: " + (ev.msg || ev.error || "未知原因");
        return `烧录完成 ✓ ${ev.msg || ""}`;
      }
      case "stlink_read": {
        const r = Bridge.stlinkMem(JSON.stringify({ op: "read", addr: args.addr, len: args.len || 4 }));
        if (!r.ok) return "错误: " + (r.error || "读取失败");
        return `读取 ${r.addr} 共 ${r.len} 字节 → ${r.hex}（小端；4 字节时按 uint32 小端解读）`;
      }
      case "stlink_write": {
        if (!args.hex) return "错误: hex 必填（小端 hex 字节串）";
        const r = Bridge.stlinkMem(JSON.stringify({ op: "write", addr: args.addr, hex: args.hex }));
        if (!r.ok) return "错误: " + (r.error || "写入失败");
        const base = `已写入 ${r.addr}，回读 ${r.hex}（小端）`;
        return r.match ? base + "，一致 ✓" : base + "，⚠ 回读不一致：值可能被程序/中断覆盖";
      }
      case "stlink_watch_status": {
        const r = Bridge.stlinkMem(JSON.stringify({ op: "status" }));
        if (!r.ok) return "错误: " + (r.error || "查询失败");
        if (!r.open) return "现场表达式会话未打开（下次读写会自动打开）。" + (r.flashing ? "当前有烧录任务在跑，读写会被拒绝。" : "");
        return `现场会话已打开：固件 ${r.fw}，CPUID ${r.cpuid}，SWD ${r.swdKhz}kHz，目标${r.halted ? "已暂停" : "运行中"}；可读写 ${r.sram}`;
      }
      default:
        return "错误: 未知工具 " + name;
    }
  } catch (e) {
    return "工具异常: " + e.message;
  }
}

let treeRefreshTimer = null;
function refreshTreeSoon() {
  clearTimeout(treeRefreshTimer);
  treeRefreshTimer = setTimeout(refreshTree, 800);
}

/**
 * 任务收件箱（P4-⑫ · 0.41.0）
 *
 * 解决什么：进程被系统杀掉后回来，用户面对的是一段"看起来还在"的对话，却不知道
 * 刚才那个任务是死是活——这是 0.32.1 修「退后台被打断」之后剩下的另一半问题：
 * **打断可以接受，不知道结果不可接受**。
 *
 * 与 saveChat 的分工（两者不可互相替代）：
 *   saveChat   → 存**对话内容**，防"输出丢了"
 *   TaskInbox  → 存**任务生命周期**，防"不知道任务怎么了"
 *                （对话能恢复 ≠ 用户知道该接着干什么）
 *
 * 落盘位置：`<工作区>/.vci/tasks/`
 *   _active.json     任务进行中的标记；进程若被杀，它会留下来 → 下次启动判定为"中断"
 *   receipts.json    任务回执（成功/失败 + 轮数 + 摘要），最多留 20 条
 * "是否已看过"记在 localStorage（按工作区隔离），避免每次启动都重复播报。
 */
const TaskInbox = {
  base(ws) { return (ws || State.workspace || "") + "/.vci/tasks"; },

  _read(p) {
    try { const r = Bridge.fsRead(p); return r.ok ? JSON.parse(r.content) : null; }
    catch (e) { warnCtx("TaskInbox.read", e); return null; }
  },
  _write(p, obj) {
    try { Bridge.fsWrite(p, JSON.stringify(obj)); return true; }
    catch (e) { warnCtx("TaskInbox.write", e); return false; }
  },

  /** 任务开始：留下"在跑"标记 */
  begin(brief) {
    const ws = State.workspace; if (!ws) return;
    this._write(this.base(ws) + "/_active.json", {
      brief: String(brief || ""), sessionId: State.sessionId, ws,
      startedAt: Date.now(), rounds: 0,
    });
  },

  /** 每轮刷新进度（调用方负责节流）：进程被杀时至少知道断在第几轮 */
  progress(round) {
    const ws = State.workspace; if (!ws) return;
    const p = this.base(ws) + "/_active.json";
    const a = this._read(p); if (!a) return;
    a.rounds = round; a.updatedAt = Date.now();
    this._write(p, a);
  },

  /** 任务终态：写回执 + 清标记。ok/detail 用于回执摘要 */
  finish(ok, detail) {
    const ws = State.workspace; if (!ws) return null;
    const base = this.base(ws);
    const a = this._read(base + "/_active.json") || {};
    const receipt = {
      brief: a.brief || "", sessionId: a.sessionId || State.sessionId || "", ws,
      startedAt: a.startedAt || Date.now(), finishedAt: Date.now(),
      rounds: a.rounds || 0, ok: !!ok, detail: String(detail || "").slice(0, 300),
    };
    try {
      const list = this._read(base + "/receipts.json") || [];
      list.push(receipt);
      while (list.length > 20) list.shift(); // 只留最近 20 条，别把工作区塞满
      this._write(base + "/receipts.json", list);
    } catch (e) { warnCtx("TaskInbox.finish", e); }
    try { Bridge.fsDelete(base + "/_active.json"); } catch (e) {}
    return receipt;
  },

  /**
   * 启动时扫描。返回：
   *   interrupted —— _active 还在 = 上次没走到 finish = 进程被杀在半路
   *   receipts    —— 自上次"看过"以来新完成的任务（最多展示 3 条，避免刷屏）
   */
  scan() {
    const ws = State.workspace;
    if (!ws) return { interrupted: null, receipts: [] };
    const base = this.base(ws);
    const active = this._read(base + "/_active.json");
    let all = [];
    try { all = this._read(base + "/receipts.json") || []; } catch (e) {}
    const seenKey = "vci.taskInbox.seen:" + ws;
    const seen = Number(localStorage.getItem(seenKey) || 0);
    const pending = all.filter(r => (r.finishedAt || 0) > seen).slice(-3);
    if (all.length) { try { localStorage.setItem(seenKey, String(Date.now())); } catch (e) {} }
    return { interrupted: active, receipts: pending };
  },
};

/** 启动时把"上次任务怎么了"递到聊天里（收件箱式交付） */
// ---------- 发送排队（0.42.0） ----------
/**
 * 任务运行中按 ⏎ 不再直接中断任务：先把消息排队，本轮跑完自动接着发。
 *
 * 为什么要有：运行中发送键已切成「停止」，用户打完一段话按回车 = 误杀任务，
 * 而那句话还留在输入框里，观感是「我发了但它没反应」——既丢了任务也丢了消息。
 * 引导与排队两件事一起做：有内容 → 排队并明说；没内容 → 提示怎么做，而不是默默停掉。
 */
/**
 * 按 ⏎ 之后走哪条路（0.45.0 引导开关）。
 * 空闲时两种状态都直接发——排队只有「有东西在跑」时才有意义。
 * 单独抽出来是因为这是这条功能的**规格表**，值得有测试盯着。
 */
function sendRoute(running, guideNow) {
  if (!running) return "send";
  return guideNow ? "guide" : "queue";
}

const SEND_QUEUE_MAX = 20;

/** 规范化从会话文件恢复的队列：只认字符串正文、丢空的、按上限截断（坏数据不能带崩启动） */
function normalizeSendQueue(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const it of raw) {
    if (!it || typeof it !== "object") continue;
    const text = typeof it.text === "string" ? it.text.trim() : "";
    if (!text) continue;
    out.push({ text, at: Number(it.at) > 0 ? Number(it.at) : Date.now() });
    if (out.length >= SEND_QUEUE_MAX) break;
  }
  return out;
}

/** 排队条：与附件条同一套胶囊样式，可单条移出 */
/**
 * 排队条（0.45.0 改版）：每条排队消息是一张卡片，带三个处理按钮——
 * **立即引导 / 修改编辑 / 取消发送**。
 * 从「胶囊 + ✕」改成卡片，是因为用户要的是在**等待期间**能改主意；
 * 只给一个删除键等于逼他删掉重打。
 */
function renderSendQueue() {
  const box = $("sendQueue");
  if (!box) return;
  const q = State.sendQueue || [];
  if (!q.length) { box.classList.add("hidden"); box.innerHTML = ""; return; }
  box.classList.remove("hidden");
  box.innerHTML = "";
  const label = document.createElement("span");
  label.className = "qLabel";
  label.textContent = `📤 排队 ${q.length} 条 · 本轮结束自动发送`;
  box.appendChild(label);

  q.forEach((item, i) => {
    const card = document.createElement("div");
    card.className = "qCard";

    const t = document.createElement("div");
    t.className = "qText";
    const flat = String(item.text).replace(/\s+/g, " ");
    t.textContent = flat.length > 80 ? flat.slice(0, 80) + "…" : flat;
    t.title = flat; // 用属性赋值而不是拼 HTML：正文里可能带引号
    card.appendChild(t);

    const acts = document.createElement("div");
    acts.className = "qActs";
    [["立即引导", () => queueItemGuideNow(i)],
     ["修改编辑", () => queueItemEdit(i)],
     ["取消发送", () => queueItemDrop(i)]].forEach(([name, fn]) => {
      const b = document.createElement("button");
      b.textContent = name;
      b.onclick = fn;
      acts.appendChild(b);
    });
    card.appendChild(acts);
    box.appendChild(card);
  });
}

/** 立即引导：插到最前并打断当前任务（引导开时按 ⏎ 走的也是同一条路） */
function queueItemGuideNow(i) {
  const item = (State.sendQueue || [])[i];
  if (!item) return;
  State.sendQueue.splice(i, 1);
  renderSendQueue();
  const payload = { text: item.text, images: item.images || null };
  if (!State.agentRunning) {
    saveChat();
    agentLoop(payload.text, payload.images);
    return;
  }
  State.guidePending = payload;
  saveChat();
  toast("⚡ 已打断当前任务，先发这条");
  abortAgent();
}

/** 修改编辑：取回到输入框，改完再按 ⏎（不自动发，避免改一半被送出去） */
function queueItemEdit(i) {
  const item = (State.sendQueue || [])[i];
  if (!item) return;
  State.sendQueue.splice(i, 1);
  renderSendQueue();
  saveChat();
  const inp = $("chatInput");
  inp.value = item.text;
  try { inp.focus(); } catch (e) {}
  toast("已取回到输入框，改完按 ⏎ 发送");
}

/** 取消发送：直接丢掉 */
function queueItemDrop(i) {
  if (!(State.sendQueue || [])[i]) return;
  State.sendQueue.splice(i, 1);
  renderSendQueue();
  saveChat();
  toast("已取消发送");
}

/**
 * 上一轮跑完 → 取队列第一条接着发（在 agentLoop 的 finally 里调）。
 * 注意：**先等到真正要发的那一刻才 shift**——如果先出队再延迟启动，
 * 期间用户手动开了新任务，那条消息就凭空消失了。
 */
function drainSendQueue() {
  try {
    if (State.agentRunning || pendingAsk || pendingPlan) return;
    if (!(State.sendQueue || []).length) return;
    setTimeout(() => {
      try {
        if (State.agentRunning || pendingAsk || pendingPlan) return;
        const next = State.sendQueue.shift();
        if (!next) return;
        renderSendQueue();
        saveChat();
        agentLoop(next.text, next.images || null);
      } catch (e) { warnCtx("drainSendQueue", e); }
    }, 400);
  } catch (e) { warnCtx("drainSendQueue", e); }
}

function deliverTaskInbox() {
  try {
    if (!State.workspace) return;
    const { interrupted, receipts } = TaskInbox.scan();
    if (interrupted) {
      addMsg("assistant",
        "⚠️ **上次任务没能跑完**（进程在半路被系统回收）\n\n" +
        `- 任务：${interrupted.brief || "（未记录）"}\n` +
        `- 已进行到第 ${interrupted.rounds || 0} 轮\n` +
        "- 对话内容已存档，直接发「继续」即可接着跑");
    }
    for (const r of receipts) {
      addMsg("assistant",
        `${r.ok ? "✅" : "❌"} **上次任务${r.ok ? "已完成" : "未完成"}**\n\n` +
        `- 任务：${r.brief || "（未记录）"}\n` +
        `- 共 ${r.rounds} 轮` + (r.detail ? `\n- ${r.detail}` : ""));
    }
  } catch (e) { warnCtx("deliverTaskInbox", e); }
}

async function agentLoop(userText, images) {
  State.agentRunning = true;
  State.agentAbort = false;
  syncAgentButtons();
  // 引导：开跑时输入框里还留着字，说明用户想接着说 —— 告诉他按 ⏎ 是排队，不是中断
  try {
    if ($("chatInput") && $("chatInput").value.trim()) {
      toast("任务运行中 · 按 ⏎ 把这段排队，本轮结束后自动发送");
    }
  } catch (e) {}

  // 超级岛状态 1：运行中（非小米设备自动降级为普通进度通知）
  const taskBrief = userText.length > 40 ? userText.slice(0, 38) + "…" : userText;
  try { Bridge.focusStart("⚙️ AI 正在执行", taskBrief); } catch (e) {}
  try { TaskInbox.begin(taskBrief); } catch (e) { warnCtx("TaskInbox.begin", e); } // 留"在跑"标记，进程被杀时下次启动能判定为中断

  const userBubble = addMsg("user", userText);
  if (images && images.length) {
    // 气泡内展示图片缩略图，直观确认哪几张图发给了模型
    const box = document.createElement("div");
    box.style.cssText = "display:flex;flex-wrap:wrap;gap:6px;margin-top:6px";
    images.forEach(im => {
      const el = document.createElement("img");
      el.src = im.dataUrl;
      el.title = im.name;
      el.style.cssText = "max-width:120px;max-height:120px;border-radius:6px;border:1px solid var(--c-border)";
      box.appendChild(el);
    });
    userBubble.appendChild(box);
  }
  State.chatHistory.push(images && images.length
    ? { role: "user", content: [{ type: "text", text: userText },
        ...images.map(im => ({ type: "image_url", image_url: { url: im.dataUrl } }))] }
    : { role: "user", content: userText });
  saveChat(); // 立刻落盘：任务刚开始就被杀，至少用户的提问不丢

  let thinking = addMsg("assistant", "思考中…");
  let thinkingMsg = thinking.closest(".msg");
  const log = $("chatLog");

  let loopError = null; // 记录异常，避免 finally 里重复发结束通知
  try {
    let retried400 = false;
    let retriedNoTools = false;
    let retriedNoTemp = false; // 采样参数 400 降级（去 temperature 重试）
    let retriedNoThinkField = false; // 网关不认 thinking 字段 400 降级（0.46.2）
    // 轮数上限可控（设置页「单任务轮数上限」，默认 40）：到限不硬停，弹窗询问续跑
    const cfgRounds = getApiConfig().maxRounds;
    const roundLimit = (cfgRounds > 0 && !isNaN(cfgRounds)) ? cfgRounds : 40;
    let round = 0;
    let roundBudget = roundLimit; // 当前配额；续跑一次加一个 roundLimit
    while (true) {
      if (State.agentAbort) { thinking.innerHTML = mdRender((thinking.dataset.raw || "") + "\n\n---\n⛔ *[已手动停止]*"); break; }
      if (round >= roundBudget) {
        // 到限续跑询问：续跑 / 停止，由用户拍板（不再是「达到最大轮数直接卡死」）
        const ans = await askUser(
          `AI 已连续工作 ${round} 轮，达到单任务轮数上限（${roundLimit} 轮）。任务可能还没做完，要继续吗？`,
          [
            { label: `继续跑 ${roundLimit} 轮`, description: "任务没干完，让 AI 接着干（随时可点 ⏹ 停止）" },
            { label: "停止任务", description: "到此为止，已完成的部分全部保留" },
          ]);
        if (State.agentAbort || /停止/.test(ans)) {
          thinking.innerHTML = mdRender((thinking.dataset.raw || "") + `\n\n---\n⛔ *[已达轮数上限（${round} 轮），已停止]*`);
          break;
        }
        roundBudget += roundLimit;
        addMsg("assistant", `▶️ 已续跑：轮数配额提升至 ${roundBudget} 轮（可在设置页调整「单任务轮数上限」）`);
      }

      sanitizeHistory(); // 发送前强制自愈：任何残缺历史都能继续对话，杜绝 400
      let msg;
      // 等待心跳（W2）：本地模型首包慢，气泡每秒刷新已等待时长，避免误以为卡死
      const hbStart = Date.now();
      const hbTimer = setInterval(() => {
        try {
          if (thinking.isConnected) thinking.textContent = "思考中… 已等待 " + Math.floor((Date.now() - hbStart) / 1000) + "s（本地模型首包较慢属正常）";
        } catch (e) {}
      }, 1000);
      try {
        msg = await callLLM([{ role: "system", content: buildSystemPrompt() }, ...buildSendHistory()]);
      } catch (e) {
        // 协议性 400 自愈重试（各一次）：
        //  0) 接口不接受采样参数（temperature/top_p…，推理模型常见）→ 去掉温度重试
        //  1) tool_calls 配对残缺 → 深度清理历史重试
        //  2) 接口不接受 tools（尤其视觉模型 + 多模态组合）→ 去掉工具参数重试
        const em = String((e && e.message) || "");
        if (!retriedNoThinkField && /thinking|enable_thinking/i.test(em)) {
          retriedNoThinkField = true;
          addMsg("assistant", "ℹ️ 该接口不认 thinking 字段，已自动去掉重试一次。");
          msg = await callLLM([{ role: "system", content: buildSystemPrompt() }, ...buildSendHistory()], { noThinkField: true });
        } else if (!retriedNoTemp && /temperature|top_p|logit_bias|penalt/i.test(em)) {
          retriedNoTemp = true;
          addMsg("assistant", "ℹ️ 该接口不接受采样参数（temperature/top_p），已自动去掉重试一次。");
          msg = await callLLM([{ role: "system", content: buildSystemPrompt() }, ...buildSendHistory()], { noTemp: true });
        } else if (!retried400 && /tool_call/i.test(em)) {
          retried400 = true;
          hardSanitizeHistory();
          msg = await callLLM([{ role: "system", content: buildSystemPrompt() }, ...buildSendHistory()]);
        } else if (!retriedNoTools && /tool|function.?call|multimodal|image_url|vision/i.test(em)) {
          retriedNoTools = true;
          addMsg("assistant", "ℹ️ 该接口似乎不接受「函数调用 + 多模态」组合，已去掉工具参数重试一次（本轮 AI 无法调用工具，但能看到图片）。");
          msg = await callLLM([{ role: "system", content: buildSystemPrompt() }, ...buildSendHistory()], { noTools: true });
        } else {
          throw e;
        }
      } finally {
        clearInterval(hbTimer);
      }

      // ── 乱码 / 空回合自愈（0.46.2）──
      // mimo 等推理模型会间歇性吐出思维链乱码或空回复。坏回合**不进历史、不展示**，
      // 直接丢弃重试：第 1 次原设置重新采样，第 2 次对支持开关的模型换思考模式。
      let badWhy = badLlmTurnReason(msg);
      let healN = 0;
      while (badWhy && healN < 2 && !State.agentAbort && !(msg && msg._meta && msg._meta.finish === "length")) {
        healN++;
        warnCtx("llm.bad_turn", badWhy + " | " + String((msg && (msg.reasoning_content || msg.content)) || "").slice(0, 200));
        try { toast("模型输出异常（" + badWhy + "），已丢弃并自动重试 " + healN + "/2"); } catch (e) {}
        try { thinking.textContent = "思考中… 输出异常，自动重试 " + healN + "/2"; } catch (e) {}
        // 第 1 次重试沿用原设置（乱码是间歇性的，重新采样通常就好）；第 2 次才换思考模式再试
        const healOpts = (healN >= 2 && supportsThinkingToggle(getApiConfig().model)) ? { noThink: true } : {};
        msg = await callLLM([{ role: "system", content: buildSystemPrompt() }, ...buildSendHistory()], healOpts);
        badWhy = badLlmTurnReason(msg);
      }
      if (badWhy === "思维链乱码") {
        delete msg.reasoning_content; // 正文/工具调用可用：留下，但乱码思维链绝不进历史
        badWhy = "";
      }
      if (badWhy) {
        // 连续坏回合：丢弃，不污染历史，给出明确指引
        log.appendChild(thinkingMsg);
        const trunc = msg && msg._meta && msg._meta.finish === "length";
        thinking.dataset.raw = "";
        thinking.innerHTML = mdRender(trunc
          ? "⚠️ **模型输出被 max_tokens 截断，没有产出正文。** 请在设置里调大「最大输出 tokens」或留空。"
          : "⚠️ **模型连续 " + (healN + 1) + " 次返回异常输出（" + badWhy + "），本轮已丢弃，对话历史没有被污染。**\n\n" +
            "可以直接再发一次；若总是如此，可到 ⚙ 设置 → 参数与审批 →「思考模式」切换开/关试试，或换个模型。");
        break;
      }

      State.chatHistory.push(msg);
      updateCtxMeter(); // 每轮刷新 🧠 指示
      saveChatThrottled(); // 每轮落盘（节流 2s）：中途被杀只丢当前这轮，不再丢整个任务

      // 关键：每轮回复独立成泡（修复旧版单泡复用导致前轮蓝色文本被覆盖消失），
      // 本轮气泡定格为历史，工具块在其后追加，不再被后轮内容替换
      log.appendChild(thinkingMsg);
      thinking.dataset.raw = msg.content || ""; // 保留原始 Markdown，停止/满轮时叠加提示用
      if (msg.content) {
        thinking.innerHTML = mdRender(msg.content); // 气泡是 .md 容器，走 Markdown 渲染
      } else if (msg.tool_calls && msg.tool_calls.length) {
        thinking.innerHTML = mdRender(`⚙️ *执行 ${msg.tool_calls.length} 个操作…*`);
      } else {
        // W2 兜底：正文与工具调用都为空时明确提示，不再让气泡永远停在「思考中…」
        thinking.innerHTML = mdRender("⚠️ *模型返回了空内容（本地模型可能只输出了思维链，或不支持工具调用协议）*");
      }
      const isFinal = !msg.tool_calls || msg.tool_calls.length === 0;
      // 思考/执行轮次收得紧（150px ≈ 三行），最终正文仍留 560px：
      // 过程不长篇大段刷屏，答案本身还能多看几行再决定展开
      clampLongBubble(thinkingMsg, isFinal ? 560 : 150);

      if (isFinal) break; // Agent 完成
      scrollChatBottom(); // 贴底才跟随：用户翻历史时执行过程不再抢滚动

      for (const tc of msg.tool_calls) {
        if (State.agentAbort) break;
        // ask_user 用容错解析（修问题/选项丢失 bug）；其余工具严格解析，失败退化为空参数
        let args = {};
        if (tc.function.name === "ask_user") args = parseAskArgs(tc.function.arguments);
        else { try { args = JSON.parse(tc.function.arguments || "{}"); } catch (e) {} }
        const result = await execTool(tc.function.name, args);
        if (tc.function.name === "ask_user") {
          addMsg("assistant", `💬 已收到你的回答：${String(result)}`);
        } else if (tc.function.name === "present_plan") {
          // 计划卡片已渲染；批准提示由 presentPlan 内部输出，修改意见在此回显
          if (!String(result).startsWith("用户已批准")) addMsg("assistant", `💬 已收到你的计划反馈：${String(result)}`);
        } else {
          addToolCallMsg(tc.function.name, JSON.stringify(args), !String(result).startsWith("错误") && !String(result).startsWith("工具异常"));
        }
        State.chatHistory.push({ role: "tool", tool_call_id: tc.id, content: String(result) });
        saveChatThrottled(); // 每个工具结果也进存档：长任务里最耗时的就是工具执行段
      }

      if (State.agentAbort) break;
      round++;
      try { TaskInbox.progress(round); } catch (e) {} // 断在第几轮要有据可查（P4-⑫）
      // 下一轮：新开思考气泡（本轮气泡已成为历史，永不覆盖）
      thinking = addMsg("assistant", "思考中…");
      thinkingMsg = thinking.closest(".msg");
    }
  } catch (e) {
    if (State.agentAbort) {
      // 用户主动停止：在途请求是被我们 cancel 掉的，不显示"网络错误"之类噪音
      try { thinking.innerHTML = mdRender((thinking.dataset.raw || "") + "\n\n---\n⛔ *[已手动停止]*"); } catch (err) {}
    } else {
      loopError = e;
      const errBubble = addMsg("assistant", "❌ " + e.message, "error");
      // 错误带直达动作：让你去设置的错误给一键跳转，不再只靠文字指路（UX 改造 P1-1）
      if (/设置 API|⚙.*设置|右上角/.test(e.message || "")) {
        const go = document.createElement("button");
        go.className = "errAction";
        go.textContent = "⚙ 打开设置";
        go.onclick = () => { try { $("btnSettings").click(); } catch (err) {} };
        errBubble.appendChild(go);
      }
      thinking.closest(".msg")?.remove();
    }
  } finally {
    State.agentRunning = false;
    syncAgentButtons();
    // 超级岛状态 2：运行结束（出错 / 被停止 / 完成）
    try {
      Bridge.focusDone(
        loopError ? "❌ 任务出错" : (State.agentAbort ? "⛔ 已手动停止" : "✅ 任务完成"),
        loopError ? String(loopError.message || "").slice(0, 40) : taskBrief);
    } catch (e) {}
    sanitizeHistory(); // 中断后补全 tool_calls 响应，否则后续请求必被 API 拒绝(400)
    // 图片 base64 只随本次任务发送：收尾后降级为文本占位，
    // 否则会话存档会被 base64 撑爆（超 fsRead 2MB 上限导致历史丢失），后续任务也会重复带图
    for (const m of State.chatHistory) {
      if (Array.isArray(m.content)) {
        const texts = m.content.filter(p => p && p.type === "text").map(p => p.text);
        const nImg = m.content.filter(p => p && p.type === "image_url").length;
        m.content = texts.join("\n") + (nImg ? `\n[${nImg} 张图片已在本次任务中发送给模型，文件路径见上文 [附件] 行]` : "");
      }
    }
    // 任务终态 → 写回执并清掉"在跑"标记（P4-⑫）。
    // 必须在 saveChat 之前：回执里带的轮数来自 _active.json，而 finish 会删掉它。
    try {
      TaskInbox.finish(
        !loopError && !State.agentAbort,
        loopError ? String(loopError.message || loopError)
          : (State.agentAbort ? "已手动停止" : "任务完成"));
    } catch (e) { warnCtx("TaskInbox.finish", e); }
    saveChat();
    refreshTree();
    // 收尾后接着发谁：**引导打断的优先**（0.45.0，刚插进来的、用户要立刻看到），
    // 没有才轮到排队的（0.42.0）。两条路不能合并——guidePending 那条跑完后
    // 它自己的 finally 会回来调 drainSendQueue，队列不会丢。
    const guided = State.guidePending;
    if (guided) {
      State.guidePending = null;
      setTimeout(() => {
        try { agentLoop(guided.text, guided.images || null); } catch (e) { warnCtx("guidePending", e); }
      }, 250);
    } else {
      drainSendQueue();
    }
  }
}

// ---------- 历史长度裁剪（控制 token 成本，防 context 爆炸） ----------
// 预算跟随设置页的「上下文窗口」自动推算（仿 Cline：context window 决定记忆容量），
// 预留系统提示约 1.2 万 tokens + 输出 maxTokens，1 token ≈ 2.5 字符（中英混排保守值）。
function historyLimits() {
  const cfg = getApiConfig();
  const ctx = cfg.contextWindow > 0 ? cfg.contextWindow : 64000;
  const maxOut = cfg.maxTokens > 0 ? cfg.maxTokens : 8192;
  const availTokens = Math.max(8000, ctx - maxOut - 12000);
  return {
    msgs: Math.max(40, Math.min(300, Math.floor(availTokens / 1000))),
    chars: Math.floor(availTokens * 2.5),
  };
}

/** 消息字符数估算：多模态 content 数组 = 文本长度 + 每图 1500 字符折算（不按 base64 原长，否则一张图就误爆上下文表） */
function msgChars(m) {
  let n = 0;
  if (typeof m.content === "string") n += m.content.length;
  else if (Array.isArray(m.content)) {
    for (const p of m.content) {
      if (p && p.type === "text") n += (p.text || "").length;
      else if (p && p.type === "image_url") n += 1500;
    }
  }
  if (Array.isArray(m.tool_calls)) n += JSON.stringify(m.tool_calls).length;
  return n;
}

/** 🧠 上下文用量指示（仿 Cline ContextWindow 条）：当前历史规模 / 发送预算 */
function updateCtxMeter() {
  const el = $("ctxMeter");
  if (!el) return;
  const { msgs, chars } = historyLimits();
  const n = State.chatHistory.length;
  const used = State.chatHistory.reduce((s, m) => s + msgChars(m), 0);
  const pct = Math.min(100, Math.round(used / chars * 100));
  el.textContent = `🧠 ${n}条·${pct}%`;
  el.style.color = pct >= 85 ? "var(--c-danger)" : (pct >= 60 ? "var(--c-warn)" : "");
  el.title = `记忆规模：${n} 条 / 约 ${used} 字符；发送预算 ${msgs} 条 / ${chars} 字符（由上下文窗口设置推算，超出后最老的整组省略）`;
}

// ---------- 提示缓存命中率（DeepSeek / OpenAI 的 prompt cache） ----------
// 缓存命中时，这部分 prompt 按更低价格计费、且首包更快，所以命中率值得一直摆在眼前。
// 两种字段都兼容：DeepSeek 用 usage.prompt_cache_hit_tokens / prompt_cache_miss_tokens，
// OpenAI 用 usage.prompt_tokens_details.cached_tokens。
const CACHE_KEY = "vci.cacheStats";
const CACHE_RECENT_MAX = 30;

function loadCacheStats() {
  let s = {};
  try { s = JSON.parse(localStorage.getItem(CACHE_KEY) || "{}"); } catch (e) { s = {}; }
  return {
    hit: s.hit || 0,
    miss: s.miss || 0,
    reqs: s.reqs || 0,
    recent: Array.isArray(s.recent) ? s.recent : [],
  };
}
function saveCacheStats(s) { try { localStorage.setItem(CACHE_KEY, JSON.stringify(s)); } catch (e) {} }
let cacheStats = loadCacheStats();

/** 从 usage 里取缓存命中/未命中（拿不到就返回 null，不污染统计） */
function extractCacheUsage(usage) {
  if (!usage || typeof usage !== "object") return null;
  const hit = (typeof usage.prompt_cache_hit_tokens === "number") ? usage.prompt_cache_hit_tokens
    : (usage.prompt_tokens_details && typeof usage.prompt_tokens_details.cached_tokens === "number")
      ? usage.prompt_tokens_details.cached_tokens : null;
  const prompt = (typeof usage.prompt_tokens === "number") ? usage.prompt_tokens : null;
  let miss = (typeof usage.prompt_cache_miss_tokens === "number") ? usage.prompt_cache_miss_tokens : null;
  if (miss == null && prompt != null && hit != null) miss = Math.max(0, prompt - hit);
  if (hit == null && prompt == null) return null;
  const h = hit || 0, m = miss || 0;
  return { hit: h, miss: m, prompt: prompt != null ? prompt : h + m };
}

function recordCacheUsage(usage, model) {
  const c = extractCacheUsage(usage);
  if (!c || c.prompt <= 0) return;   // 接口没回 usage（如部分网关）：直接不统计，避免显示假数据
  cacheStats.hit += c.hit;
  cacheStats.miss += c.miss;
  cacheStats.reqs += 1;
  cacheStats.recent.unshift({ t: Date.now(), model: model || "", hit: c.hit, miss: c.miss, prompt: c.prompt });
  if (cacheStats.recent.length > CACHE_RECENT_MAX) cacheStats.recent.length = CACHE_RECENT_MAX;
  saveCacheStats(cacheStats);
  updateCacheMeter();
  if ($("cachePanel") && !$("cachePanel").classList.contains("hidden")) renderCachePanel();
}

function cacheRate() {
  const tot = cacheStats.hit + cacheStats.miss;
  return tot > 0 ? cacheStats.hit / tot : null;
}
function fmtTok(n) { return n >= 1000 ? (n / 1000).toFixed(1) + "k" : String(n); }

function updateCacheMeter() {
  const el = $("cacheMeter");
  if (!el) return;
  const r = cacheRate();
  if (r == null) {
    el.textContent = "缓存 --"; // 去行话（P2-3）：⚡ 对不了解 prompt caching 的用户无意义
    el.style.color = "";
    el.title = "还没有数据：命中率来自接口返回的 usage（DeepSeek / OpenAI 兼容接口都有）";
    return;
  }
  const pct = Math.round(r * 100);
  el.textContent = `缓存 ${pct}%`;
  el.style.color = pct >= 60 ? "var(--c-ok)" : (pct >= 20 ? "var(--c-warn)" : "var(--c-text-muted)");
  el.title = `提示缓存命中率 ${pct}%（命中 ${fmtTok(cacheStats.hit)} / 共 ${fmtTok(cacheStats.hit + cacheStats.miss)} tokens，${cacheStats.reqs} 次请求）`;
}

function renderCachePanel() {
  const box = $("cachePanel");
  const r = cacheRate();
  const tot = cacheStats.hit + cacheStats.miss;
  const pct = r == null ? "--" : Math.round(r * 100) + "%";
  const rateColor = r == null ? "var(--c-text-muted)"
    : (r >= 0.6 ? "var(--c-ok)" : (r >= 0.2 ? "var(--c-warn)" : "var(--c-danger))"));
  const items = cacheStats.recent.length
    ? cacheStats.recent.map(x => {
        const p = x.hit + x.miss;
        const rr = p > 0 ? Math.round(x.hit / p * 100) : 0;
        const d = new Date(x.t);
        const hh = String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
        return `<div class="cpItem"><span>${hh} · ${esc((x.model || "").slice(0, 22))}</span>` +
               `<span><b>${rr}%</b> ${fmtTok(x.hit)}/${fmtTok(p)}</span></div>`;
      }).join("")
    : `<div class="cpItem"><span>暂无记录</span></div>`;
  box.innerHTML =
    `<div class="cpTitle">整体提示缓存命中</div>` +
    `<div class="cpRate"><b style="color:${rateColor}">${pct}</b><span>${tot > 0 ? `命中 ${fmtTok(cacheStats.hit)} / 共 ${fmtTok(tot)} tokens` : "尚无数据"}</span></div>` +
    `<div class="cpGrid">` +
      `<div class="cpKv"><span>请求次数</span><b>${cacheStats.reqs}</b></div>` +
      `<div class="cpKv"><span>未命中</span><b>${fmtTok(cacheStats.miss)}</b></div>` +
    `</div>` +
    `<div class="cpDivider"></div>` +
    `<div class="cpTitle">最近 ${Math.min(cacheStats.recent.length, CACHE_RECENT_MAX)} 次（命中率 / 命中/总量）</div>` +
    `<div class="cpList">${items}</div>` +
    `<div class="cpBtns"><button id="cpClear">清空统计</button></div>`;
  $("cpClear").onclick = (ev) => {
    ev.stopPropagation();
    cacheStats = { hit: 0, miss: 0, reqs: 0, recent: [] };
    saveCacheStats(cacheStats);
    updateCacheMeter();
    renderCachePanel();
    toast("已清空缓存统计");
  };
}

// ---------- 弹层定位：放不下就翻到上方 ----------
function positionPop(el, anchor) {
  const r = anchor.getBoundingClientRect();
  const w = el.offsetWidth || 240;
  const h = el.offsetHeight || 140;
  const left = Math.max(8, Math.min(r.left, window.innerWidth - w - 10));
  let top = r.bottom + 6;
  if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 6);
  el.style.left = left + "px";
  el.style.top = top + "px";
}

function openCachePanel() {
  const box = $("cachePanel");
  renderCachePanel();
  box.classList.remove("hidden");
  positionPop(box, $("btnCacheInfo"));
}
function closeCachePanel() { $("cachePanel").classList.add("hidden"); }

// ============================================================
// 自绘控件（替代 Android 原生弹窗）
// 1) appDialog/appPrompt/appConfirm/appAlert —— 替代 alert/confirm/prompt
// 2) enhanceSelect —— 替代原生 select 的系统列表弹层
// 3) openColorWheel —— 替代原生 input[type=color] 的系统取色器
// 4) 自定义配色方案（保存/删除/套用）
// ============================================================

/** 应用内弹窗。返回 {ok, value}；cancelText 传 null 表示只有一个确定按钮 */
function appDialog(opts) {
  const o = Object.assign(
    { title: "", message: "", input: false, value: "", placeholder: "", okText: "确定", cancelText: "取消", danger: false },
    opts || {});
  return new Promise(resolve => {
    const modal = $("appModal");
    const inp = $("appModalInput");
    const btns = $("appModalBtns");
    $("appModalTitle").textContent = o.title || "";
    $("appModalMsg").textContent = o.message || "";
    $("appModalMsg").classList.remove("err"); // 清掉上一次校验的红字
    inp.classList.toggle("hidden", !o.input);
    inp.value = o.value || "";
    inp.placeholder = o.placeholder || "";
    // 输入框：回车=确定（避免与「回车发送」等全局快捷键冲突，用捕获阶段拦下）
    inp.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); finish(true); } };
    const onKey = (e) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); finish(false); }
    };
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      // 校验槽（UX 改造 P1-1）：validate 返回非空字符串 = 不关闭弹窗、原地红字提示。
      // 修掉「空输入点确定 = 弹窗默默关掉、零反馈」的静默失败。
      if (ok && typeof o.validate === "function") {
        const err = o.validate(inp.value);
        if (err) {
          const msg = $("appModalMsg");
          msg.textContent = String(err);
          msg.classList.add("err");
          try { inp.focus(); } catch (e) {}
          return;
        }
      }
      settled = true;
      document.removeEventListener("keydown", onKey, true);
      modal.classList.add("hidden");
      $("appModalMsg").classList.remove("err");
      resolve({ ok, value: inp.value });
    };
    btns.innerHTML = "";
    if (o.cancelText !== null) {
      const c = document.createElement("button");
      c.textContent = o.cancelText;
      c.onclick = () => finish(false);
      btns.appendChild(c);
    }
    const k = document.createElement("button");
    k.textContent = o.okText;
    k.style.background = o.danger ? "var(--c-danger)" : "var(--c-accent)";
    k.style.color = "var(--c-on-accent)";
    k.style.borderColor = o.danger ? "var(--c-danger)" : "var(--c-accent)";
    k.style.fontWeight = "600";
    k.onclick = () => finish(true);
    btns.appendChild(k);
    modal.classList.remove("hidden");
    document.addEventListener("keydown", onKey, true);
    modal.onclick = (e) => { if (e.target === modal) finish(false); };
    if (o.input) setTimeout(() => { try { inp.focus(); inp.select(); } catch (e) {} }, 40);
  });
}

/** 替代 window.prompt：取消/空串都返回 null。opts.validate 可拦截空值（弹窗内红字提示，不关闭） */
async function appPrompt(title, value, placeholder, opts) {
  const r = await appDialog(Object.assign(
    { title, input: true, value: value || "", placeholder: placeholder || "" }, opts || {}));
  if (!r.ok) return null;
  const v = String(r.value || "").trim();
  return v || null;
}

/** 替代 window.confirm */
async function appConfirm(message, opts) {
  const r = await appDialog(Object.assign(
    { title: "请确认", message, okText: "继续", cancelText: "取消" }, opts || {}));
  return r.ok;
}

/** 替代 window.alert */
async function appAlert(message, title) {
  await appDialog({ title: title || "提示", message, okText: "知道了", cancelText: null });
}

// ---------- 自定义下拉 ----------
let _aselCtx = null;

function closeAppSelect() {
  $("appSelectMenu").classList.add("hidden");
  _aselCtx = null;
}

function openAppSelect(sel, anchor) {
  const box = $("appSelectMenu");
  const opts = Array.from(sel.options || []);
  box.innerHTML = opts.map((o, i) =>
    `<div class="aselRow${i === sel.selectedIndex ? " on" : ""}" data-i="${i}">${esc(o.textContent)}</div>`).join("");
  box.classList.remove("hidden");
  // 菜单宽度对齐触发按钮，位置放不下会自动翻到上方
  box.style.minWidth = Math.max(160, Math.round(anchor.getBoundingClientRect().width)) + "px";
  positionPop(box, anchor);
  _aselCtx = { sel, anchor };
  box.querySelectorAll(".aselRow").forEach(el => {
    el.onclick = (ev) => {
      ev.stopPropagation();
      sel.selectedIndex = parseInt(el.dataset.i, 10);
      closeAppSelect();
      sel.dispatchEvent(new Event("change"));   // 触发原有 onchange 逻辑
      if (sel.__rebuild) sel.__rebuild();
    };
  });
}

/**
 * 把原生 <select> 换成自绘下拉。
 * 原生 select 本体保留在 DOM 里（业务代码照旧读写 value / 挂 onchange），只是视觉隐藏，
 * 这样替换风险最小。
 */
function enhanceSelect(sel) {
  if (!sel || sel.__enhanced) return;
  sel.__enhanced = true;
  const wrap = document.createElement("div");
  wrap.className = "asel";
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "aselBtn";
  const rebuild = () => {
    const o = sel.options[sel.selectedIndex];
    btn.textContent = o ? o.textContent : "";
    btn.disabled = !!sel.disabled;
  };
  btn.onclick = (e) => {
    e.stopPropagation();
    if ($("appSelectMenu").classList.contains("hidden")) openAppSelect(sel, btn);
    else closeAppSelect();
  };
  sel.parentNode.insertBefore(wrap, sel);
  wrap.appendChild(btn);
  wrap.appendChild(sel);
  sel.classList.add("aselNative");
  sel.__rebuild = rebuild;
  sel.addEventListener("change", rebuild);
  try { new MutationObserver(rebuild).observe(sel, { childList: true, subtree: true }); } catch (e) {}
  rebuild();
}

// ---------- 取色圆盘 ----------
let cwH = 0, cwS = 1, cwV = 1, cwDragging = false, cwOnPick = null, cwDiskCache = null;

function hsvToRgb(h, s, v) {
  const c = v * s, hp = (h % 360) / 60, x = c * (1 - Math.abs(hp % 2 - 1));
  let r = 0, g = 0, b = 0;
  if (hp < 1) { r = c; g = x; } else if (hp < 2) { r = x; g = c; }
  else if (hp < 3) { g = c; b = x; } else if (hp < 4) { g = x; b = c; }
  else if (hp < 5) { r = x; b = c; } else { r = c; b = x; }
  const m = v - c;
  return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
}
function rgbToHex(r, g, b) {
  return "#" + [r, g, b].map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("");
}
function hexToRgbArr(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || "").trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
function normalizeHex(hex) {
  const a = hexToRgbArr(hex);
  return a ? rgbToHex(a[0], a[1], a[2]) : null;
}
function rgbToHsv(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  let h = 0;
  if (d !== 0) {
    if (mx === r) h = 60 * (((g - b) / d) % 6);
    else if (mx === g) h = 60 * ((b - r) / d + 2);
    else h = 60 * ((r - g) / d + 4);
  }
  if (h < 0) h += 360;
  return [h, mx === 0 ? 0 : d / mx, mx];
}
function hsvToHex(h, s, v) {
  const [r, g, b] = hsvToRgb(h, s, v);
  return rgbToHex(r, g, b);
}

/** 画一次「明度=1」的色相/饱和度圆盘，缓存起来（每像素算一次，只做一次） */
function buildHueDisk(size) {
  const cv = document.createElement("canvas");
  cv.width = size; cv.height = size;
  const ctx = cv.getContext("2d");
  const c = size / 2, R = size / 2 - 2;
  const img = ctx.createImageData(size, size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = x - c, dy = y - c;
      const r = Math.hypot(dx, dy);
      const i = (y * size + x) * 4;
      if (r > R) { img.data[i + 3] = 0; continue; }
      let h = Math.atan2(dy, dx) * 180 / Math.PI;
      if (h < 0) h += 360;
      const [rr, gg, bb] = hsvToRgb(h, Math.min(1, r / R), 1);
      img.data[i] = rr; img.data[i + 1] = gg; img.data[i + 2] = bb; img.data[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return cv;
}

function cwColor() { return hsvToHex(cwH, cwS, cwV); }

function cwRender() {
  const cv = $("cwCanvas");
  if (!cv) return;
  const ctx = cv.getContext("2d");
  const size = cv.width;
  if (!cwDiskCache || cwDiskCache.width !== size) cwDiskCache = buildHueDisk(size);
  ctx.clearRect(0, 0, size, size);
  // 圆盘始终保持"满明度"：色相/饱和度才看得清、好挑。
  // 明度的影响由标记点填充色 + 预览块体现；否则挑深色时整盘被压成黑，根本没法选色。
  ctx.drawImage(cwDiskCache, 0, 0);
  // 当前位置标记：填充当前色，白圈描边保证在任何颜色上都看得见
  const c = size / 2, R = size / 2 - 2;
  const ang = cwH * Math.PI / 180, rad = cwS * R;
  const mx = c + Math.cos(ang) * rad, my = c + Math.sin(ang) * rad;
  ctx.beginPath(); ctx.arc(mx, my, 9, 0, Math.PI * 2);
  ctx.fillStyle = cwColor(); ctx.fill();
  ctx.lineWidth = 3; ctx.strokeStyle = "#ffffff"; ctx.stroke();
  ctx.beginPath(); ctx.arc(mx, my, 10.5, 0, Math.PI * 2);
  ctx.lineWidth = 1.5; ctx.strokeStyle = "rgba(0,0,0,.5)"; ctx.stroke();
}

/** 同步圆盘之外的控件（hex 输入框 / 预览块 / 明度滑条渐变） */
function cwSyncUI() {
  const hex = cwColor();
  $("cwHex").value = hex;
  $("cwPreview").style.background = hex;
  $("cwVal").value = String(Math.round(cwV * 100));
  $("cwVal").style.background = `linear-gradient(90deg, #000, ${hsvToHex(cwH, cwS, 1)})`;
}

function cwSetFromHex(hex) {
  const a = hexToRgbArr(hex);
  if (!a) return false;
  const [h, s, v] = rgbToHsv(a[0], a[1], a[2]);
  cwH = h; cwS = s; cwV = v;
  return true;
}

const CW_PRESETS = [
  "#1e1e2e", "#11111b", "#181825", "#cdd6f4", "#89b4fa", "#a6e3a1", "#f9e2af", "#f38ba8",
  "#ffffff", "#f7f7f9", "#eef0f4", "#1c1c1e", "#0a84ff", "#34c759", "#ff9f0a", "#ff3b30",
  "#000000", "#6fd2ff", "#cba6f7", "#94e2d5",
];

/** 打开取色圆盘。anchor 为定位锚点；onPick(hex) 在「确定」时回调 */
function openColorWheel(anchor, currentHex, onPick) {
  const box = $("colorWheel");
  cwOnPick = onPick || null;
  if (!cwSetFromHex(currentHex || "#89b4fa")) cwSetFromHex("#89b4fa");
  $("cwSwatches").innerHTML = CW_PRESETS.map(c => `<span class="cwSw" data-c="${c}" style="background:${c}"></span>`).join("");
  $("cwSwatches").querySelectorAll(".cwSw").forEach(el => {
    el.onclick = (ev) => { ev.stopPropagation(); cwSetFromHex(el.dataset.c); cwRender(); cwSyncUI(); };
  });
  box.classList.remove("hidden");
  box.style.left = "0px"; box.style.top = "0px";
  positionPop(box, anchor);
  cwRender();
  cwSyncUI();
}

function closeColorWheel() { $("colorWheel").classList.add("hidden"); cwOnPick = null; }

// ---------- 自定义配色方案（保存 / 套用 / 删除） ----------
const SCHEMES_KEY = "vci.customSchemes";
function loadSchemes() {
  try { return JSON.parse(localStorage.getItem(SCHEMES_KEY) || "[]"); } catch (e) { return []; }
}
function saveSchemes(list) { try { localStorage.setItem(SCHEMES_KEY, JSON.stringify(list)); } catch (e) {} }

// ---------- 发送方式（回车 / 无按键 / Shift+回车 / Ctrl+回车） ----------
const SEND_MODES = [
  { key: "enter", label: "回车发送", hint: "Shift+回车 换行", icon: "⏎" },
  { key: "none", label: "无按键发送", hint: "只能用「发送」按钮", icon: "🚫" },
  { key: "shift-enter", label: "Shift+回车发送", hint: "单独回车 换行", icon: "⇧⏎" },
  { key: "ctrl-enter", label: "Ctrl+回车发送", hint: "单独回车 换行", icon: "Ctrl⏎" },
];
const SEND_MODE_KEY = "vci.sendMode";

function getSendMode() {
  const m = localStorage.getItem(SEND_MODE_KEY) || "enter";
  return SEND_MODES.some(x => x.key === m) ? m : "enter";
}
function syncSendModeBtn() {
  const b = $("btnSendMode");
  if (!b) return;
  const m = getSendMode();
  const spec = SEND_MODES.find(x => x.key === m) || SEND_MODES[0];
  b.textContent = spec.icon;
  b.title = "发送方式：" + spec.label + "（" + spec.hint + "）";
}
function setSendMode(m) {
  if (!SEND_MODES.some(x => x.key === m)) return;
  localStorage.setItem(SEND_MODE_KEY, m);
  syncSendModeBtn();
}
/** 这次按键是否应触发发送 */
function shouldSendOnKey(e) {
  if (e.key !== "Enter") return false;
  const m = getSendMode();
  if (m === "enter") return !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey;
  if (m === "shift-enter") return e.shiftKey && !e.ctrlKey && !e.metaKey;
  if (m === "ctrl-enter") return e.ctrlKey || e.metaKey;
  return false; // none：只能点按钮
}

function renderSendModeMenu() {
  const box = $("sendModeMenu");
  const cur = getSendMode();
  box.innerHTML = SEND_MODES.map(m =>
    `<div class="smRow${cur === m.key ? " on" : ""}" data-send-mode="${m.key}">` +
    `<span>${esc(m.label)}</span><span class="smHint">${esc(m.hint)}</span>` +
    `<span class="smTick">${cur === m.key ? "✓" : ""}</span></div>`).join("");
  box.querySelectorAll(".smRow").forEach(el => {
    el.onclick = (ev) => {
      ev.stopPropagation();
      setSendMode(el.dataset.sendMode);
      renderSendModeMenu();
      closeSendModeMenu();
      toast("发送方式：" + (SEND_MODES.find(x => x.key === getSendMode()) || {}).label);
    };
  });
}
function openSendModeMenu() {
  const box = $("sendModeMenu");
  renderSendModeMenu();
  box.classList.remove("hidden");
  positionPop(box, $("btnSendMode"));
}
function closeSendModeMenu() { $("sendModeMenu").classList.add("hidden"); }
function toggleSendModeMenu() {
  if ($("sendModeMenu").classList.contains("hidden")) openSendModeMenu();
  else closeSendModeMenu();
}

/**
 * 生成用于发送的历史副本（State.chatHistory 完整保留在本地，这里只影响本次 API 请求）。
 * 按"组"从最老的开始丢：assistant(tool_calls) 与其 tool 响应绑定为一组整组丢弃，
 * 不会破坏 tool_calls 配对（孤配对会 HTTP 400）。
 */
/**
 * microcompact：清掉较老工具结果的**正文**，保留对话骨架（v0.32.2 · P1-④）
 *
 * 与旧版「整组丢弃」的差别：
 *   旧 —— 超预算就从最老开始丢整轮，模型连"我们做过什么"都忘了，长任务里表现为反复重问、重复探索。
 *   新 —— 先只把老工具结果（读文件/跑命令的返回体，通常占体积大头）换成占位符，
 *         角色、tool_calls 配对、assistant 结论全部保留；只有实在还不够，才退回整组丢。
 *
 * 与 ZCode microcompact 的对应：它保留最近 5 条工具结果、清其余（DEFAULT_MICROCOMPACT_KEEP_RECENT_TOOL_RESULTS=5）。
 *
 * **必须在副本上做**：State.chatHistory 同时是本地存档（saveChat 落盘的那份），
 * 直接改消息体等于把用户的历史永久清掉——这里 map 出新对象，存档不受影响。
 */
const MICROCOMPACT_KEEP_TOOL_RESULTS = 5;
const MICROCOMPACT_PLACEHOLDER = "[旧工具结果已清理：为节省上下文仅保留最近 5 条工具结果的原文]";

/** 对一组消息做 microcompact，返回 { list, msgs, chars }；不修改入参 */
function microcompactGroups(groups) {
  const flat = groups.flat();
  const totalTools = flat.reduce((n, m) => n + (m.role === "tool" ? 1 : 0), 0);
  let seen = 0;
  const list = flat.map(m => {
    if (m.role !== "tool") return m;
    seen++;
    if (seen > totalTools - MICROCOMPACT_KEEP_TOOL_RESULTS) return m; // 最近 N 条留原文
    // 只清正文，其余字段（role / tool_call_id）原样保留 —— 丢 tool_call_id 会直接 400
    return Object.assign({}, m, { content: MICROCOMPACT_PLACEHOLDER });
  });
  return { list, msgs: list.length, chars: list.reduce((s, m) => s + msgChars(m), 0) };
}

function buildSendHistory() {
  const { msgs: maxMsgs, chars: maxChars } = historyLimits();
  const src = State.chatHistory;
  const sizeOf = msgChars;
  const totalChars = src.reduce((s, m) => s + sizeOf(m), 0);
  if (src.length <= maxMsgs && totalChars <= maxChars) return src;

  // 分组：assistant 带 tool_calls 时，连同紧随其后的匹配 tool 响应为一组
  const groups = [];
  let i = 0;
  while (i < src.length) {
    const m = src[i];
    if (m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const ids = new Set(m.tool_calls.map(tc => tc.id));
      const g = [m]; i++;
      while (i < src.length && src[i].role === "tool" && ids.has(src[i].tool_call_id)) { g.push(src[i]); i++; }
      groups.push(g);
    } else { groups.push([m]); i++; }
  }

  // 先试 microcompact：能靠清老工具结果达标就**不丢任何一轮**
  let dropped = 0;
  for (;;) {
    const cand = microcompactGroups(groups);
    if (cand.msgs <= maxMsgs && cand.chars <= maxChars) {
      const out = cand.list;
      if (dropped > 0) {
        out.unshift({ role: "user", content: `[系统提示：本对话较早的 ${dropped} 组消息已省略（工具结果另已清理），如需回顾请直接询问]` });
      }
      return out;
    }
    if (groups.length <= 2) break; // 至少留 2 组，剩下的尽力而为
    groups.shift(); dropped++;
  }

  // 兜底：清完工具结果仍超预算 → 退回整组丢（至少留 2 组）
  const cand = microcompactGroups(groups);
  const out = cand.list;
  if (dropped > 0) {
    out.unshift({ role: "user", content: `[系统提示：本对话较早的 ${dropped} 组消息已省略（工具结果另已清理），如需回顾请直接询问]` });
  }
  return out;
}

/**
 * 修复 chatHistory 协议完整性（双向），保证任何状态下都能继续对话：
 * 1) 正向：assistant 的 tool_calls 缺 tool 响应（中断造成）→ 补"已中断"占位
 * 2) 反向：tool 响应没有前驱 tool_calls（裁剪/乱序造成的孤儿）→ 直接删除
 * 缺了会 HTTP 400（停止后再发不输出）；多了也会 HTTP 400（裁剪后无法对话）。
 */
function sanitizeHistory() {
  // ---- 0) 丢弃缺 role / role 非法的残片 ----
  // 历史存档损坏（或早期版本写入的畸形条目）会出现没有 role 的消息，
  // 严格的服务端一律 400（role is required），表现为"整个请求发不出去"，
  // 且报错与图片无关，极易被误判成"图片上传坏了"。
  const VALID_ROLES = new Set(["system", "user", "assistant", "tool"]);
  State.chatHistory = State.chatHistory.filter(m => m && VALID_ROLES.has(m.role));

  // ---- 反向清理：删除孤儿 tool 响应 ----
  const validCallIds = new Set();
  const cleaned = [];
  for (const m of State.chatHistory) {
    if (m.role === "assistant" && Array.isArray(m.tool_calls)) {
      m.tool_calls.forEach(tc => validCallIds.add(tc.id));
      cleaned.push(m);
    } else if (m.role === "tool") {
      if (m.tool_call_id && validCallIds.has(m.tool_call_id)) cleaned.push(m);
      // 否则为孤儿（前驱 assistant 被裁剪），丢弃
    } else {
      cleaned.push(m);
    }
  }
  State.chatHistory = cleaned;

  // ---- 旧脏数据迁移（0.46.2）----
  // 0.46.0 及以前把思维链改写成「🧠 思维链输出：…」伪正文存进历史；这里把它清空
  // （出站时 toWireMessages 会补中性占位）。reasoning_content 字段原样保留，是否回传由 callLLM 决定。
  State.chatHistory.forEach(m => {
    if (m && m.role === "assistant" && typeof m.content === "string" && /^🧠\s*思维链输出/.test(m.content)) m.content = "";
  });

  // ---- 正向补全：缺失的 tool 响应补占位 ----
  const seen = new Set();
  for (const m of State.chatHistory) {
    if (m.role === "tool" && m.tool_call_id) seen.add(m.tool_call_id);
  }
  const patches = [];
  State.chatHistory.forEach((m, i) => {
    if (m.role === "assistant" && Array.isArray(m.tool_calls)) {
      const missing = m.tool_calls.filter(tc => !seen.has(tc.id));
      if (missing.length) patches.push({ idx: i + 1, missing });
      missing.forEach(tc => seen.add(tc.id));
    }
  });
  // 从后往前插入，避免索引偏移
  for (let k = patches.length - 1; k >= 0; k--) {
    const { idx, missing } = patches[k];
    const fills = missing.map(tc => ({ role: "tool", tool_call_id: tc.id, content: "[已被用户中断，未执行]" }));
    State.chatHistory.splice(idx, 0, ...fills);
  }
}

/**
 * 深度清理（应对 API 仍报 tool_calls 400 的情况）：
 * 直接摘除所有 assistant 消息上的 tool_calls（连同其 tool 响应一起移除），
 * 把历史降级为纯文本对话。比 sanitizeHistory 更激进，只在 400 重试时用。
 */
function hardSanitizeHistory() {
  const out = [];
  for (const m of State.chatHistory) {
    if (m.role === "tool") continue; // 丢弃所有工具响应
    if (m.role === "assistant" && Array.isArray(m.tool_calls)) {
      const c = { role: "assistant", content: m.content || "[此前执行过工具调用，记录已清理]" };
      out.push(c);
    } else {
      out.push(m);
    }
  }
  State.chatHistory = out;
}

/**
 * 解析主题规格（CodeMirror / Mermaid / colorScheme）。
 * 必须走这个函数而不是直接 THEMES[getTheme()]：主题可能是 "custom"，
 * 而 THEMES 里没有 custom 项——直接索引会 undefined.cm 抛错，
 * 一旦在启动路径（initEditor）抛错，后面的模块注册与布局恢复就全不执行，界面会空掉。
 */
function themeSpec(name) {
  if (name === "custom") {
    const dark = luminanceOf(getCustomColors().bg) < 0.5;
    return { cm: dark ? "dracula" : "neo", mermaid: dark ? "dark" : "default", colorScheme: dark ? "dark" : "light" };
  }
  return THEMES[name] || THEMES["dark-blue"];
}

// ---------- 界面主题（顶栏 🎨 色盘） ----------
// 三套预设由 CSS 变量驱动（style.css 的 :root[data-theme=...]）；
// 另有「自定义」：用户在色盘里挑底色/面板/文字/强调 4 个色，其余表面色由它们推导，
// 以行内 CSS 变量覆盖到 <html>，所以任何自定义都能得到协调的整套配色。
// 注意：CodeMirror 与 Mermaid 用各自的主题，独立于 style.css，必须一起切。
// swatch 顺序与自定义 4 色一致：[底色, 面板, 强调色, 文字]，供色盘预览 + 自定义取色起点
const THEMES = {
  "dark-blue": { label: "深蓝（默认）", cm: "dracula", mermaid: "dark", colorScheme: "dark",
                 swatch: ["#1e1e2e", "#181825", "#89b4fa", "#cdd6f4"] },
  // 高对比：深黑底 + 浅蓝。编辑器必须用深色 CodeMirror 主题，否则中间编辑区会是一大块白。
  "hc-light": { label: "高对比黑 + 浅蓝", cm: "dracula", mermaid: "dark", colorScheme: "dark",
                swatch: ["#000000", "#0a0e14", "#6fd2ff", "#ffffff"] },
  "white": { label: "纯白", cm: "neo", mermaid: "default", colorScheme: "light",
             swatch: ["#ffffff", "#f7f7f9", "#0a84ff", "#1c1c1e"] },
};

const THEME_KEY = "vci.theme";
const CUSTOM_KEY = "vci.customColors";
/** 自定义可调的 4 个关键色（正好覆盖编辑器观感：底色 / 面板 / 文字 / 强调） */
const CUSTOM_FIELDS = [
  { key: "bg", label: "编辑区底色" },
  { key: "panel", label: "面板侧栏" },
  { key: "text", label: "文字" },
  { key: "accent", label: "强调色" },
];
let _customVarKeys = [];   // 记录行内覆盖过的变量名，切回预设时逐条清除
let tpDraft = null;        // 主题色盘里的"自定义配色草稿"（点应用/保存才落地）

function getTheme() {
  const t = localStorage.getItem(THEME_KEY) || "dark-blue";
  return (t === "custom" || THEMES[t]) ? t : "dark-blue";
}

/**
 * 自定义配色的当前值。
 * 没存过自定义时，用"当前主题的颜色"作为起点——这样进色盘微调是从现在看到的样子出发，
 * 而不是每次都跳回默认深蓝（否则用户会以为色盘坏了）。
 */
function getCustomColors() {
  let c = {};
  try { c = JSON.parse(localStorage.getItem(CUSTOM_KEY) || "{}"); } catch (e) { c = {}; }
  const cur = localStorage.getItem(THEME_KEY) || "dark-blue";
  const base = (THEMES[cur] || THEMES["dark-blue"]).swatch; // [底色, 面板, 强调色, 文字]
  return {
    bg: c.bg || base[0],
    panel: c.panel || base[1],
    accent: c.accent || base[2],
    text: c.text || base[3],
  };
}

/** 相对亮度 0~1：判断自定义底色偏深还是偏浅，用来选编辑器暗/亮主题、决定前景反差色 */
function luminanceOf(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ""));
  if (!m) return 0;
  const n = parseInt(m[1], 16);
  return (0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255;
}

function hexToRgbTriple(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ""));
  if (!m) return "137,180,250";
  const n = parseInt(m[1], 16);
  return [ (n >> 16) & 255, (n >> 8) & 255, n & 255 ].join(",");
}

/** 两色线性混合：k=0 取 a，k=1 取 b */
function mixHex(a, b, k) {
  const pa = parseInt(String(a).slice(1), 16), pb = parseInt(String(b).slice(1), 16);
  const ch = (sh) => Math.round((((pa >> sh) & 255) * (1 - k) + ((pb >> sh) & 255) * k));
  return "#" + [ch(16), ch(8), ch(0)].map(v => Math.max(0, Math.min(255, v)).toString(16).padStart(2, "0")).join("");
}

/** 由 4 个用户色推导出整套主题变量（只挑 4 个色，也能得到协调的整屏） */
function customVars(c) {
  const dark = luminanceOf(c.bg) < 0.5;
  const toward = dark ? "#ffffff" : "#000000";
  const okC = dark ? "#a6e3a1" : "#1b7f3a";
  const warnC = dark ? "#f9e2af" : "#8a5300";
  const dangerC = dark ? "#f38ba8" : "#c0002b";
  return {
    "--c-bg": c.bg,
    "--c-chrome": mixHex(c.bg, toward, dark ? 0.05 : 0.05),
    "--c-panel": c.panel,
    "--c-deep": mixHex(c.bg, toward, dark ? 0.25 : 0.05), // 浅色主题只需比底色"稍深一点"，系数大了会变中灰
    "--c-surface": mixHex(c.bg, toward, dark ? 0.16 : 0.10),
    "--c-surface-2": mixHex(c.bg, toward, dark ? 0.22 : 0.15),
    "--c-surface-3": mixHex(c.bg, toward, dark ? 0.26 : 0.18),
    "--c-elev": mixHex(c.panel, toward, dark ? 0.08 : 0.0),
    "--c-border": mixHex(c.bg, toward, dark ? 0.28 : 0.22),
    "--c-border-strong": mixHex(c.bg, toward, dark ? 0.42 : 0.34),
    "--c-text": c.text,
    "--c-text-dim": mixHex(c.text, c.bg, 0.25),
    "--c-text-muted": mixHex(c.text, c.bg, 0.45),
    "--c-text-muted2": mixHex(c.text, c.bg, 0.55),
    "--c-accent": c.accent,
    "--c-accent-2": mixHex(c.accent, dark ? "#ffffff" : "#000000", 0.3),
    "--c-accent-3": mixHex(c.accent, dark ? "#000000" : "#ffffff", 0.25),
    "--c-on-accent": luminanceOf(c.accent) > 0.55 ? "#11111b" : "#ffffff",
    "--c-bubble-user": mixHex(c.bg, c.accent, dark ? 0.18 : 0.14),
    "--c-bubble-ai": mixHex(c.bg, toward, dark ? 0.07 : 0.03),
    "--c-bubble-tool": mixHex(c.bg, okC, 0.14),
    "--c-bubble-error": mixHex(c.bg, dangerC, 0.16),
    "--c-menu-head": mixHex(c.bg, toward, dark ? 0.05 : 0.04),
    "--c-ok": okC,
    "--c-warn": warnC,
    "--c-danger": dangerC,
    "--c-danger-2": mixHex(dangerC, dark ? "#ffffff" : "#000000", 0.25),
    "--c-minimap-1": mixHex(c.bg, toward, dark ? 0.30 : 0.25),
    "--c-minimap-2": mixHex(c.bg, okC, 0.30),
    "--c-ok-dim": mixHex(c.bg, okC, 0.12),
    "--c-ok-dim2": mixHex(c.bg, okC, 0.20),
    "--c-warn-dim": mixHex(c.bg, warnC, 0.16),
    "--c-danger-dim": mixHex(c.bg, dangerC, 0.16),
    "--c-danger-dim2": mixHex(c.bg, dangerC, 0.26),
    "--c-grey": mixHex(c.text, c.bg, 0.5),
    "--c-accent-rgb": hexToRgbTriple(c.accent),
    "--c-ok-rgb": hexToRgbTriple(okC),
    "--c-warn-rgb": hexToRgbTriple(warnC),
    "--c-border-rgb": hexToRgbTriple(mixHex(c.bg, toward, dark ? 0.28 : 0.22)),
    "--shadow-rgb": dark ? "0,0,0" : "15,23,42",
  };
}

/** 应用主题：html[data-theme] 驱动 CSS 变量；自定义则改走行内变量覆盖 */
function applyTheme(name) {
  const key = (name === "custom" || THEMES[name]) ? name : "dark-blue";
  const root = document.documentElement;
  // 先清掉上一次自定义写入的行内变量，否则自定义会残留并盖住预设
  _customVarKeys.forEach(k => root.style.removeProperty(k));
  _customVarKeys = [];

  let cmTheme, mmTheme, scheme, themeAttr;
  if (key === "custom") {
    const vars = customVars(getCustomColors());
    _customVarKeys = Object.keys(vars);
    _customVarKeys.forEach(k => root.style.setProperty(k, vars[k]));
  }
  const spec = themeSpec(key);
  cmTheme = spec.cm; mmTheme = spec.mermaid; scheme = spec.colorScheme;
  themeAttr = key;
  root.setAttribute("data-theme", themeAttr);
  root.style.colorScheme = scheme;
  try { if (typeof cm !== "undefined" && cm && cm.setOption) cm.setOption("theme", cmTheme); } catch (e) {}
  try { if (window.mermaid) mermaid.initialize({ startOnLoad: false, theme: mmTheme }); } catch (e) {}
  // 插件只认三套预设名；自定义主题按底色明暗映射到最接近的一套，让插件至少跟随明/暗基调
  const pluginTheme = (themeAttr === "custom")
    ? (themeSpec("custom").colorScheme === "dark" ? "hc-light" : "white")
    : themeAttr;
  try {
    document.querySelectorAll("iframe").forEach(f => {
      try { f.contentWindow && f.contentWindow.postMessage({ type: "vci-theme", theme: pluginTheme }, "*"); } catch (e) {}
    });
  } catch (e) {}
}

function setTheme(name) {
  localStorage.setItem(THEME_KEY, name);
  applyTheme(name);
}

// ---------- 顶栏 🎨 色盘 ----------
function renderThemePalette() {
  const box = $("themePalette");
  const cur = getTheme();
  const rows = Object.keys(THEMES).map(k => {
    const t = THEMES[k];
    const chips = t.swatch.map(c => `<i style="background:${c}"></i>`).join("");
    return `<div class="tpRow${cur === k ? " on" : ""}" data-theme-key="${k}">` +
      `<span class="tpSwatch">${chips}</span>` +
      `<span class="tpName">${esc(t.label)}</span>` +
      `<span class="tpTick">${cur === k ? "✓" : ""}</span></div>`;
  }).join("");

  // 自定义配色走"草稿"：先在这里调，点「应用自定义」才落地，点「保存自定义」另存为方案
  if (!tpDraft) tpDraft = Object.assign({}, getCustomColors());
  // 色块按钮：点开自绘取色圆盘（不再用原生 input[type=color]）
  const fields = CUSTOM_FIELDS.map(f =>
    `<div class="tpField"><span>${esc(f.label)}</span>` +
    `<button class="cwChip" data-cf="${f.key}" title="点开取色圆盘" ` +
    `style="width:38px;height:26px;padding:0;border-radius:6px;border:1px solid var(--c-border);` +
    `background:${tpDraft[f.key]}"></button></div>`).join("");

  const schemes = loadSchemes();
  const schemeRows = schemes.length ? (
    `<div class="tpDivider"></div>` +
    `<div class="tpTitle">已保存的配色方案（点一行套用）</div>` +
    schemes.map((s, i) =>
      `<div class="tpSchemeRow" data-scheme="${i}">` +
      `<span class="tpSwatch">${["bg", "panel", "accent", "text"].map(k => `<i style="background:${s.colors[k]}"></i>`).join("")}</span>` +
      `<span class="tpName">${esc(s.name)}</span>` +
      `<button class="tpDel" data-del="${i}" title="删除方案">✕</button></div>`).join("")
  ) : "";

  box.innerHTML =
    `<div class="tpTitle">界面主题 · 点一行即时切换</div>` +
    rows +
    `<div class="tpDivider"></div>` +
    `<div class="tpTitle">自定义编辑器配色（点色块开取色圆盘）</div>` +
    `<div class="tpCustom">${fields}</div>` +
    `<div class="tpBtns"><button id="tpApply">应用自定义</button><button id="tpSave">保存自定义</button></div>` +
    `<div class="tpBtns"><button id="tpReset">恢复默认</button></div>` +
    schemeRows;

  // 注意：处理器里必须 stopPropagation。re-render 会把旧节点从 DOM 摘掉，
  // 于是冒泡到 document 的"点面板外关闭"判断会认为点在面板外，把面板关掉（点一次就关）。
  box.querySelectorAll(".tpRow").forEach(el => {
    el.onclick = (ev) => { ev.stopPropagation(); setTheme(el.dataset.themeKey); renderThemePalette(); };
  });
  box.querySelectorAll(".cwChip").forEach(el => {
    el.onclick = (ev) => {
      ev.stopPropagation();
      const key = el.dataset.cf;
      openColorWheel(el, tpDraft[key], (hex) => {
        tpDraft[key] = hex;
        renderThemePalette();
      });
    };
  });
  $("tpApply").onclick = (ev) => {
    ev.stopPropagation();
    localStorage.setItem(CUSTOM_KEY, JSON.stringify(tpDraft));
    setTheme("custom");
    renderThemePalette();
    toast("已应用自定义配色");
  };
  $("tpSave").onclick = async (ev) => {
    ev.stopPropagation();
    const name = await appPrompt("保存配色方案", "我的配色 " + (loadSchemes().length + 1), "给这套配色起个名字");
    if (!name) return;
    const list = loadSchemes();
    const at = list.findIndex(s => s.name === name);
    const item = { name, colors: Object.assign({}, tpDraft) };
    if (at >= 0) list[at] = item; else list.push(item);   // 同名覆盖
    saveSchemes(list);
    // 顺手落地为当前配色，避免"存了但没生效"的困惑
    localStorage.setItem(CUSTOM_KEY, JSON.stringify(tpDraft));
    setTheme("custom");
    renderThemePalette();
    toast("已保存配色方案：" + name);
  };
  $("tpReset").onclick = (ev) => {
    ev.stopPropagation();
    localStorage.removeItem(CUSTOM_KEY);
    tpDraft = null;
    setTheme("dark-blue");
    renderThemePalette();
    toast("已恢复默认配色");
  };
  box.querySelectorAll(".tpSchemeRow").forEach(el => {
    el.onclick = (ev) => {
      ev.stopPropagation();
      if (ev.target && ev.target.dataset && ev.target.dataset.del != null) return; // 点在删除上
      const s = loadSchemes()[parseInt(el.dataset.scheme, 10)];
      if (!s) return;
      tpDraft = Object.assign({}, s.colors);
      localStorage.setItem(CUSTOM_KEY, JSON.stringify(tpDraft));
      setTheme("custom");
      renderThemePalette();
      toast("已套用方案：" + s.name);
    };
  });
  box.querySelectorAll(".tpDel").forEach(el => {
    el.onclick = (ev) => {
      ev.stopPropagation();
      const i = parseInt(el.dataset.del, 10);
      const list = loadSchemes();
      const gone = list.splice(i, 1)[0];
      saveSchemes(list);
      renderThemePalette();
      if (gone) toast("已删除方案：" + gone.name);
    };
  });
}

function openThemePalette() {
  const box = $("themePalette");
  renderThemePalette();
  box.classList.remove("hidden");
  // 贴着 🎨 按钮下方展开；按视口右边界回退，避免超出屏幕
  const r = $("btnTheme").getBoundingClientRect();
  const w = box.offsetWidth || 280;
  box.style.left = Math.max(8, Math.min(r.left, window.innerWidth - w - 10)) + "px";
  box.style.top = (r.bottom + 6) + "px";
}

function closeThemePalette() { $("themePalette").classList.add("hidden"); }

function toggleThemePalette() {
  if ($("themePalette").classList.contains("hidden")) openThemePalette();
  else closeThemePalette();
}

// ---------- 视觉自检：一次性判定"模型到底能不能看到图" ----------
// 现场画一张带随机数字 + 上红下蓝的测试图，按标准 image_url+base64 发一次，
// 看模型能否读回数字。把"图看不见"从玄学变成可判定结论（问题一直悬而未决的根因就是没有这个闭环）。
async function visionSelfTest() {
  const out = $("visionTestMsg");
  const btn = $("btnVisionTest");
  const say = (t, color) => { out.textContent = t; out.style.color = color || ""; };
  const cfg = getApiConfig();
  if (!cfg.baseUrl || !cfg.apiKey || !cfg.model) { say("请先填写 API 地址、Key、模型，并点「保存」。", "var(--c-danger)"); return; }
  btn.disabled = true;
  try {
    const num = String(Math.floor(1000 + Math.random() * 9000));
    const cv = document.createElement("canvas");
    cv.width = 480; cv.height = 240;
    const g = cv.getContext("2d");
    g.fillStyle = "#ffffff"; g.fillRect(0, 0, 480, 240);
    g.fillStyle = "#000000";
    g.font = "bold 128px monospace"; g.textBaseline = "middle";
    g.fillText(num, 20, 120);
    g.fillStyle = "#e11d48"; g.fillRect(320, 34, 130, 62);  // 上：红
    g.fillStyle = "#2563eb"; g.fillRect(320, 144, 130, 62); // 下：蓝
    const dataUrl = cv.toDataURL("image/jpeg", 0.92);
    say(`① 测试图已生成（数字 ${num}，右侧上红下蓝，约 ${Math.round(dataUrl.length / 1024)} KB）→ ② 正在发送…`);
    const t0 = Date.now();
    const msg = await callLLM([
      { role: "user", content: [
        { type: "text", text: "这是一张测试图。请直接回答：左侧的数字是多少？右侧上、下两个色块分别是什么颜色？格式：数字,上色,下色" },
        { type: "image_url", image_url: { url: dataUrl } },
      ] },
    ], { noTools: true });
    const secs = ((Date.now() - t0) / 1000).toFixed(1);
    const answer = String(msg.content || "").trim();
    const saw = answer.includes(num);
    say(`${saw ? "✅ 模型能看到图片" : "❌ 图片已发出，但模型没读出图中内容"}（用时 ${secs}s）\n` +
        `期望数字：${num}\n模型回答：${answer.slice(0, 200) || "(空)"}\n` +
        (saw ? "该模型具备视觉能力，可放心用「＋」加图或直接贴图片路径/链接。"
             : "请求已按标准 image_url + base64 发出。读不出多为：模型本身不支持视觉（如 deepseek-chat / glm-4.6），或该网关会丢弃图片字段。请换用真正的视觉模型后重测。"),
        saw ? "var(--c-ok)" : "var(--c-danger)");
  } catch (e) {
    say("❌ 自检失败：" + String((e && e.message) || e) +
        "\n说明：若报错提到 tools / 函数调用不支持，属该接口不能与多模态组合（已自动去工具参数重试）；仍失败则问题在模型或网关本身。", "var(--c-danger)");
  } finally {
    btn.disabled = false;
  }
}

// ---------- 设置 ----------
function initSettings() {
  const sel = $("presetSelect");
  PROVIDERS.forEach((p, i) => {
    const opt = document.createElement("option");
    opt.value = i; opt.textContent = p.name;
    sel.appendChild(opt);
  });
  sel.onchange = () => {
    const p = PROVIDERS[sel.value];
    if (p.baseUrl) $("cfgBaseUrl").value = p.baseUrl;
    if (p.model) $("cfgModel").value = p.model;
    // 预设自带视觉标记（未知则不覆盖用户已勾选的状态）
    if (typeof p.vision === "boolean" && $("cfgVision")) $("cfgVision").checked = p.vision;
  };

  const cfg = getApiConfig();
  $("cfgBaseUrl").value = cfg.baseUrl;
  $("cfgApiKey").value = cfg.apiKey;
  $("cfgModel").value = cfg.model;
  if ($("cfgVision")) $("cfgVision").checked = cfg.vision === true;
  if ($("cfgThinkMode")) $("cfgThinkMode").value = cfg.thinkMode || "auto";
  // v0.20 新增：AI 工具调用审批档位（默认 auto=不打断，保持旧行为）
  if ($("cfgToolApproval")) {
    $("cfgToolApproval").value = localStorage.getItem("vci.toolApproval") || "auto";
    $("cfgToolApproval").onchange = () => {
      localStorage.setItem("vci.toolApproval", $("cfgToolApproval").value);
      const m = {
        auto: "全自动（不打断）",
        danger: "危险操作时确认（只读命令自动放行）",
        each: "每次改动类调用确认（只读自动放行）",
      }[$("cfgToolApproval").value] || "";
      toast("AI 工具审批已设为：" + m);
    };
  }
  // 模型参数（仿 Cline）：温度 / 上下文窗口 / 最大输出
  $("cfgTemperature").value = isNaN(cfg.temperature) ? "" : cfg.temperature;
  $("cfgContextWindow").value = cfg.contextWindow > 0 ? cfg.contextWindow : "";
  $("cfgMaxTokens").value = cfg.maxTokens > 0 ? cfg.maxTokens : "";
  $("cfgMaxRounds").value = cfg.maxRounds > 0 ? cfg.maxRounds : "";
  $("cfgReqTimeout").value = cfg.reqTimeout > 0 ? cfg.reqTimeout : "";
  const refreshBudgetHint = () => {
    const ctx = parseInt($("cfgContextWindow").value || "64000", 10) || 64000;
    const maxOut = parseInt($("cfgMaxTokens").value || "8192", 10) || 8192;
    const avail = Math.max(8000, ctx - maxOut - 12000);
    $("cfgBudgetHint").textContent =
      `历史发送预算：约 ${Math.max(40, Math.min(300, Math.floor(avail / 1000)))} 条 / ${Math.floor(avail * 2.5)} 字符（上下文窗口 − 系统提示 − 最大输出后自动推算，越大记得越久）`;
  };
  refreshBudgetHint();
  $("cfgContextWindow").oninput = refreshBudgetHint;
  $("cfgMaxTokens").oninput = refreshBudgetHint;

  // ---- 已存配置：首次用当前生效配置种子；选中即整套加载并立即生效 ----
  if (!loadCfgSlots().length) {
    const live = getApiConfig();
    if (live.baseUrl && live.apiKey) {
      saveCfgSlots([Object.assign({}, readCfgForm(), { name: cfgSlotName(readCfgForm()) })]);
    }
  }
  refreshCfgSlotSelect();
  $("cfgSavedSelect").onchange = () => {
    const i = parseInt($("cfgSavedSelect").value, 10);
    if (isNaN(i)) return;
    const c = loadCfgSlots()[i];
    if (!c) return;
    applyCfgSlot(c);
    saveLiveCfgFromForm(); // 立即调用加载：选中即生效，无需再点保存
    refreshBudgetHint();
    $("settingsMsg").textContent = "已加载配置：" + c.name;
    $("settingsMsg").style.color = "var(--c-ok)";
  };
  $("btnCfgDelete").onclick = async () => {
    const i = parseInt($("cfgSavedSelect").value, 10);
    if (isNaN(i)) { $("settingsMsg").textContent = "先在下拉框选中要删除的配置"; $("settingsMsg").style.color = "var(--c-warn)"; return; }
    const slots = loadCfgSlots();
    const name = slots[i] ? slots[i].name : "";
    // 危险操作先确认（P1-2：孤零零的「删」按钮 → 带名字的确认）
    if (!(await appConfirm("删除配置「" + name + "」？删掉后需要重新填写 API Key。", { danger: true, okText: "删除" }))) return;
    const gone = slots.splice(i, 1)[0];
    saveCfgSlots(slots);
    refreshCfgSlotSelect();
    $("settingsMsg").textContent = "已删除配置：" + (gone ? gone.name : "");
    $("settingsMsg").style.color = "var(--c-warn)";
  };
  try {
    const v = String(AndroidBridge.getAppVersion() || "");
    // PC 桥返回的是桥自己的版本（如 0.14.b17-pc），别再冒充 App 版本号（P1-2 清理）
    $("appVersion").textContent = /-pc/i.test(v)
      ? "VCI 工作台 · PC 模式（桥 " + v + "）"
      : "VCI 工作台 v" + v;
  } catch (e) {}
  // 手动检查更新（0.42.0）：自动检查 6 小时才一次，这里给个随时可点的入口
  try {
    const ub = $("btnCheckUpdate");
    if (ub) ub.onclick = () => { checkForUpdate({ manual: true }); };
  } catch (e) {}
}

// ---------- 面板拖拽 resize ----------
/**
 * 通用分隔条（轨上模块间 + 模块内部均用此工厂）
 * reverse=true 表示向左/向上拖增大尺寸（用于终端高度、输入区高度等靠下/靠右的区域）
 */
function makeSplitterRef(el, getSize, setSize, min, max, reverse = false, onDone = null) {
  let startPos = 0, startSize = 0;
  const isH = el.classList.contains("h");

  function onMove(e) {
    const pos = isH
      ? (e.touches ? e.touches[0].clientY : e.clientY)
      : (e.touches ? e.touches[0].clientX : e.clientX);
    const delta = reverse ? startPos - pos : pos - startPos;
    let size = startSize + delta;
    const maxPx = typeof max === "function" ? max() : max;
    size = Math.max(min, Math.min(size, maxPx));
    setSize(size);
  }

  function onUp() {
    document.removeEventListener("mousemove", onMove);
    document.removeEventListener("mouseup", onUp);
    document.removeEventListener("touchmove", onMove);
    document.removeEventListener("touchend", onUp);
    el.classList.remove("active");
    document.body.classList.remove("resizing");
    onDone && onDone();
  }

  function onDown(e) {
    if (e.type === "mousedown" && e.button !== 0) return;
    e.preventDefault();
    el.classList.add("active");
    document.body.classList.add("resizing");
    startPos = isH
      ? (e.touches ? e.touches[0].clientY : e.clientY)
      : (e.touches ? e.touches[0].clientX : e.clientX);
    startSize = getSize();
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
    document.addEventListener("touchmove", onMove, { passive: false });
    document.addEventListener("touchend", onUp);
  }

  el.addEventListener("mousedown", onDown);
  el.addEventListener("touchstart", onDown, { passive: false });
}

// ============================================================
// 设置页 UX（P1-2）：五分区切换 / 搜索过滤 / ?气泡（长说明收纳）/
// 温度滑条联动 / 参数预设 chip —— 全自绘，无原生控件
// ============================================================
function initSettingsUX() {
  const box = $("settingsBox");
  if (!box || box.__uxInit) return;
  box.__uxInit = true;
  const tabs = Array.from(box.querySelectorAll(".setTab"));
  const secs = Array.from(box.querySelectorAll(".setSec"));
  let curSec = "access";
  const showSec = (name) => {
    curSec = name;
    tabs.forEach(t => t.classList.toggle("on", t.dataset.sec === name));
    secs.forEach(s => {
      s.classList.toggle("hidden", s.dataset.sec !== name);
      // 恢复分区时必须把搜索藏起来的行一并放出来（否则清词后只剩上次命中的行）
      s.querySelectorAll(".setRow").forEach(r => r.classList.remove("hidden"));
    });
  };
  tabs.forEach(t => {
    t.onclick = () => { const q = $("setSearch"); if (q) q.value = ""; showSec(t.dataset.sec); };
  });

  // 搜索：输入即过滤（VS Code 设置模式）。有词时跨分区平铺只留命中行，清词恢复原分区
  const applySearch = (q) => {
    q = (q || "").toLowerCase();
    if (!q) { showSec(curSec); return; }
    secs.forEach(sec => {
      let hits = 0;
      sec.querySelectorAll(":scope > .setRow").forEach(row => {
        const hay = ((row.dataset.kw || "") + " " + (row.textContent || "")).toLowerCase();
        const hit = hay.includes(q);
        row.classList.toggle("hidden", !hit);
        if (hit) hits++;
      });
      sec.classList.toggle("hidden", hits === 0);
    });
  };
  const search = $("setSearch");
  if (search) search.oninput = () => applySearch(search.value.trim());

  // ?气泡：参数的长篇生活化例子收在这里，一点即看（红线：例子必须保留）
  const tip = $("tipBubble");
  box.addEventListener("click", (e) => {
    const q = e.target && e.target.closest ? e.target.closest(".qBtn") : null;
    if (q) {
      e.preventDefault(); e.stopPropagation();
      if (!tip) return;
      if (!tip.classList.contains("hidden") && tip.dataset.for === q.dataset.tip) {
        tip.classList.add("hidden"); return;
      }
      tip.textContent = q.dataset.tip || "";
      tip.dataset.for = q.dataset.tip || "";
      tip.classList.remove("hidden");
      const r = q.getBoundingClientRect(), br = box.getBoundingClientRect();
      tip.style.left = Math.max(8, Math.min(r.left - br.left - 8, Math.max(8, br.width - 316))) + "px";
      tip.style.top = (r.bottom - br.top + 8) + "px";
      return;
    }
    if (tip && !tip.classList.contains("hidden") && !tip.contains(e.target)) tip.classList.add("hidden");
  });

  // 温度：滑条 ↔ 数字框双向联动（粗调用滑条，精确值直接键入）
  const range = $("cfgTempRange"), num = $("cfgTemperature");
  if (range && num) {
    num.addEventListener("input", () => {
      const v = parseFloat(num.value);
      if (!isNaN(v)) range.value = Math.max(0, Math.min(2, v));
    });
    range.addEventListener("input", () => {
      num.value = range.value;
      num.dispatchEvent(new Event("input"));
    });
    const v = parseFloat(num.value);
    range.value = isNaN(v) ? 0.3 : v;
  }

  // 参数预设 chip（如上下文窗口 32k/64k/128k）：点 chip 写值，手改值回点亮 chip
  box.querySelectorAll(".chipRow").forEach(cr => {
    const input = $(cr.dataset.for);
    if (!input) return;
    const sync = () => cr.querySelectorAll(".pChip").forEach(c =>
      c.classList.toggle("on", c.dataset.v === String(input.value).trim()));
    cr.querySelectorAll(".pChip").forEach(c => {
      c.onclick = () => {
        input.value = c.dataset.v;
        input.dispatchEvent(new Event("input"));
        input.dispatchEvent(new Event("change"));
        sync();
      };
    });
    input.addEventListener("input", sync);
    sync();
  });
}

/** ai-account 的「AI 接入方式」按契约注入在 h3 后；打开设置时搬进「接入与模型」分区 */
function relocateAcctSection() {
  try {
    const sec = document.querySelector('#settingsBox .setSec[data-sec="access"]');
    if (!sec) return;
    const acct = $("acctSettingsSection");
    if (acct && acct.parentNode !== sec) sec.insertBefore(acct, sec.firstChild);
    const hr = document.querySelector("#settingsBox hr.acctSep");
    if (hr && hr.parentNode !== sec) sec.insertBefore(hr, acct && acct.parentNode === sec ? acct.nextSibling : sec.firstChild);
  } catch (e) {}
}

function initSplitters() {
  // 终端高度（编辑区模块内部）
  makeSplitterRef($("divCenter"),
    () => $("terminalPanel").offsetHeight,
    (h) => { $("terminalPanel").style.height = h + "px"; if (cm) cm.refresh(); scheduleDockSync(); },
    60, () => $("rail").offsetHeight - 100, true,
    () => ModuleBus.save());

  // AI 输入区高度（对话模块内部）
  makeSplitterRef($("divChat"),
    () => $("chatInputRow").offsetHeight,
    (h) => { $("chatInputRow").style.height = h + "px"; },
    96, () => $("chatPanel").offsetHeight - 120, true,
    () => ModuleBus.save());

  // 轨上模块间的分隔条由 ModuleBus.rebuildSplitters() 动态生成
}

// ---------- 模块注册（滑轨上的标准模块；扩展新模块在此追加 register 即可） ----------
function registerModules() {
  ModuleBus.register({ id: "chat", title: "AI 助手", core: true, defaultW: 300, minW: 170 });
  ModuleBus.register({ id: "editor", title: "编辑区", core: true, defaultW: 560, minW: 260 });
  ModuleBus.register({ id: "files", title: "文件", defaultW: 260, minW: 170 });
  ModuleBus.register({
    id: "browser", title: "浏览器", defaultW: 420, minW: 240,
    onClose: () => { if (State.webOpen) { State.webOpen = false; AndroidBridge.webClose(); } },
  });
}

// ============================================================
// 插件系统（VCI Plugin Protocol v1）
//
// .vcip 单文件插件包（JSON）：{ vciPlugin:1, id, name, version,
//   permissions:["fs","shell","notify"], defaultW, html:"完整HTML文档" }
// 放入 <工作区>/_plugins/ 即被自动扫描装载，默认追加到滑轨最右端。
// 插件界面运行在 iframe(srcdoc) 沙箱，通过注入的 VCI.call(method, params)
// 与宿主通信；宿主按清单 permissions 鉴权（声明式权限，未声明一律拒绝）。
// ============================================================
function pluginsDir() { return State.rootWorkspace + "/_plugins"; }

// ---------- W4 插件两层四状态：系统层（装载/卸载）× 激活层（激活/休息） ----------
// 卸载=软卸载：.vcip 文件保留在 _plugins/，但不注册模块、不可激活，胶囊变灰；
// 点绿色「装载」才重新注册。卸载名单持久化 localStorage，重启后仍保持卸载态。
function unloadedIds() {
  try { return new Set(JSON.parse(localStorage.getItem("vci.unloadedPlugins") || "[]")); } catch (e) { return new Set(); }
}
function saveUnloadedIds(set) { localStorage.setItem("vci.unloadedPlugins", JSON.stringify([...set])); }

/** 注入插件 iframe 的通信垫片（协议客户端） */
const VCI_SHIM = `<script>
window.VCI = {
  _seq: 0, _pending: {}, onEvent: null,
  call: function(method, params) {
    return new Promise(function(resolve, reject) {
      var id = "c" + (++VCI._seq) + "_" + Date.now();
      VCI._pending[id] = { resolve: resolve, reject: reject };
      parent.postMessage({ vci: 1, type: "call", id: id, method: method, params: params || {} }, "*");
    });
  }
};
window.addEventListener("message", function(e) {
  var m = e.data;
  if (!m || m.vci !== 1) return;
  if (m.type === "result") {
    var p = VCI._pending[m.id];
    if (p) { delete VCI._pending[m.id]; m.ok ? p.resolve(m.data) : p.reject(new Error(m.error)); }
  } else if (m.type === "event" && VCI.onEvent) { VCI.onEvent(m.name, m.data); }
});
</script>`;

/**
 * 插件 iframe 主题引导。
 * iframe 是独立文档，既拿不到宿主的 CSS 变量也不继承 data-theme，所以必须在 srcdoc 里
 * 注入初始主题，并监听宿主 applyTheme() 广播的 vci-theme 消息。插件只需按
 * :root[data-theme="..."] 定义自己的令牌即可跟随宿主换肤。
 */
function themeBootScript() {
  const t0 = getTheme();
  // 插件只认三套预设名：自定义主题按明暗映射，否则插件会退回它自己的深色默认
  const t = (t0 === "custom") ? (themeSpec("custom").colorScheme === "dark" ? "hc-light" : "white") : t0;
  return `<script>(function(){var t=${JSON.stringify(t)};` +
    `document.documentElement.setAttribute("data-theme",t);` +
    `window.addEventListener("message",function(e){var d=e.data;` +
    `if(d&&d.type==="vci-theme"&&d.theme){document.documentElement.setAttribute("data-theme",d.theme);}});` +
    `})();<\/script>`;
}

/** 宿主能力调度表：method → { perm(所需权限, null=无需), fn } */
const PluginAPI = {
  "app.info":  { perm: null,     fn: () => ({ ok: true, workspace: State.workspace, project: State.currentProject }) },
  "fs.list":   { perm: "fs",     fn: (p) => Bridge.fsList(p.path) },
  "fs.read":   { perm: "fs",     fn: (p) => Bridge.fsRead(p.path) },
  "fs.write":  { perm: "fs",     fn: (p) => Bridge.fsWrite(p.path, p.content) },
  "fs.mkdir":  { perm: "fs",     fn: (p) => Bridge.fsMkdir(p.path) },
  "fs.delete": { perm: "fs",     fn: (p) => Bridge.fsDelete(p.path) },
  "fs.rename": { perm: "fs",     fn: (p) => Bridge.fsRename(p.from, p.to) },
  "shell.run": { perm: "shell",  fn: (p) => Bridge.shellRun(p.workdir || State.workspace, p.command, p.timeout_sec || 120) },
  "notify":    { perm: "notify", fn: (p) => { toast(String(p.text || "")); return { ok: true }; } },
  // 插件后台任务上岛（超级岛/进度通知）：运行中 → focus.done 结束
  "focus.start": { perm: "notify", fn: (p) => Bridge.focusStart(String(p.title || "插件任务"), String(p.content || "")) },
  "focus.done":  { perm: "notify", fn: (p) => Bridge.focusDone(String(p.title || "任务完成"), String(p.content || "")) },
  "focus.cancel": { perm: "notify", fn: () => Bridge.focusCancel() },
  // 通用联网（perm "net"）：插件自组协议（如各节点自带凭据调 LLM），宿主只做转发管道，不碰内容
  "http.request": { perm: "net", fn: async (p) => {
    const url = String(p.url || "");
    if (!/^https?:\/\//i.test(url)) throw new Error("url 须为 http(s) 绝对地址");
    const r = await Bridge.httpPost(url, p.headers || {}, typeof p.body === "string" ? p.body : JSON.stringify(p.body || ""), p.timeout_sec || 120);
    if (r.status === -1) throw new Error("网络错误: " + (r.error || "未知"));
    return { status: r.status, body: r.body };
  } },
  // 现场表达式（Live Expressions，需 usb 权限）：常驻 SWD 会话读写目标 SRAM，不停机。
  // 插件只按地址读写；符号表由 AI 侧工具脚本从 ELF 生成，宿主不解析 ELF/DWARF。
  "stlink.read":  { perm: "usb", fn: (p) => Bridge.stlinkMem(JSON.stringify({ op: "read",  addr: p.addr, len: p.len || 4 })) },
  "stlink.write": { perm: "usb", fn: (p) => Bridge.stlinkMem(JSON.stringify({ op: "write", addr: p.addr, hex: p.hex })) },
  "stlink.watch.open":   { perm: "usb", fn: (p) => Bridge.stlinkMem(JSON.stringify({ op: "open", swdKhz: p.swdKhz })) },
  "stlink.watch.close":  { perm: "usb", fn: () => Bridge.stlinkMem(JSON.stringify({ op: "close" })) },
  "stlink.watch.status": { perm: "usb", fn: () => Bridge.stlinkMem(JSON.stringify({ op: "status" })) },
  // 相机（v0.31，perm "camera" 需插件清单声明）：走系统相机 App，不走 getUserMedia
  // （插件 iframe 是 opaque origin，getUserMedia 实测报 Invalid security origin，无解）
  "camera.status": { perm: "camera", fn: () => JSON.parse(AndroidBridge.cameraStatus()) },
  "camera.takePhoto": { perm: "camera", fn: async (p) => {
    const r = await Bridge.cameraTakePhoto((p && p.destPath) || "");
    if (!r || !r.ok) return { ok: false, error: (r && r.error) || "拍照失败" };
    // 顺带给一份缩略 dataUrl：插件 iframe 读不了本地文件（fs.read 是文本读，二进制会坏），
    // 直接返回预览图最省事。原生侧已做 EXIF 旋转 + 采样缩放 + JPEG 压缩，不会把几 MB 塞进桥。
    let dataUrl = null;
    try {
      const d = Bridge.imageToDataUrl(r.path, 1024, 80);
      if (d && d.ok && d.dataUrl) dataUrl = d.dataUrl;
    } catch (e) {}
    return { ok: true, path: r.path, name: r.name, size: r.size, dataUrl: dataUrl };
  } },
  // 把文件加进聊天待发附件（发消息时随消息带给 AI）——拍照交给 AI 分析的出口
  "chat.attach": { perm: null, fn: (p) => {
    if (!p || !p.path) return { ok: false, error: "缺少 path" };
    if (typeof window.__attachImage !== "function") return { ok: false, error: "宿主未就绪" };
    return window.__attachImage(String(p.path), String(p.name || ""), String(p.mime || ""));
  } },
  // 插件生成自身新实例模块（如点 agent 节点弹子对话框）：会话级、可关、可插到轨道最左、标题栏可定制颜色
  "plugin.spawn": { perm: null, fn: (p, plug) => Plugins.spawn(plug, p) },
  "plugin.close": { perm: null, fn: (p, plug) => {
    const id = String(p.id || "");
    if (!Plugins.spawned[id] || Plugins.spawned[id] !== plug.id) return { ok: false, error: "实例不存在或不属于本插件" };
    ModuleBus.unregister(id);
    delete Plugins.spawned[id];
    return { ok: true };
  } },
  // PipelineHub：流水线（Agent 集群）与宿主的交换站——状态上报/事件推送/命令与用户指令收件
  "pipeline.sync": { perm: null, fn: (p) => { // 图运行时 1s 轮询：上报节点状态全表，取回未读命令与子对话框用户输入
    PipelineHub.status = p.status || {};
    const commands = PipelineHub.inbox.filter(x => !x.read);
    commands.forEach(x => { x.read = true; });
    const user = PipelineHub.userInbox.filter(x => !x.read);
    user.forEach(x => { x.read = true; });
    return { ok: true, commands, user };
  } },
  "pipeline.emit": { perm: null, fn: (p) => { // 推送运行事件/日志（环形 200 条）
    PipelineHub.pushEvent({ ts: Date.now(), node: String(p.node || ""), kind: String(p.kind || "log"), text: String(p.text || "").slice(0, 800) });
    return { ok: true };
  } },
  "pipeline.pull": { perm: null, fn: () => ({ ok: true, status: PipelineHub.status, events: PipelineHub.events.slice(-100) }) }, // 子对话框轮询
  "pipeline.user_send": { perm: null, fn: (p) => { // 子对话框用户 → 流水线
    PipelineHub.userInbox.push({ id: "u" + Date.now(), ts: Date.now(), node: String(p.node || ""), text: String(p.text || "").slice(0, 4000), read: false });
    return { ok: true };
  } },
};

/** Agent 集群交换站：主对话 AI（主 agent）经 pipeline_* 工具写命令；流水线插件经 pipeline.sync 取走 */
const PipelineHub = {
  inbox: [],      // 主agent → 流水线 命令 {id, ts, target, action?, text, read}
  userInbox: [],  // 子对话框用户 → 流水线 {id, ts, node, text, read}
  events: [],     // 流水线 → 监控 事件/日志（环形 200）
  status: {},     // 流水线最近上报的节点状态全表
  pushEvent(ev) { this.events.push(ev); if (this.events.length > 200) this.events.shift(); },
  sendCommand(target, text, action) {
    this.inbox.push({ id: "c" + Date.now() + Math.floor(Math.random() * 1000), ts: Date.now(), target: String(target || "*"), action: action || "", text: String(text || "").slice(0, 4000), read: false });
  },
};

const Plugins = {
  loaded: {}, // id → { manifest, html }
  spawned: {}, // 实例模块 id → 父插件 id（plugin.spawn 生成的会话级实例）
  unloaded: {}, // id → manifest（W4 卸载态：文件仍在 _plugins/，不注册不激活，胶囊变灰）

  /** W4 软卸载：模块从滑轨移除、spawn 实例全关、胶囊变灰；文件保留，随时可重新装载 */
  softUnload(id) {
    for (const instId of Object.keys(this.spawned)) {
      if (this.spawned[instId] === id) { ModuleBus.unregister(instId); delete this.spawned[instId]; }
    }
    const rec = this.loaded[id];
    if (rec) this.unloaded[id] = rec.manifest;
    if (ModuleBus.defs[id]) ModuleBus.unregister(id);
    delete this.loaded[id];
    const s = unloadedIds(); s.add(id); saveUnloadedIds(s);
    toast("插件已设为不激活（文件保留，可随时激活）");
  },

  /** 重新激活：从卸载名单移除并重扫 _plugins/（文件还在，重新注册上轨） */
  reload(id) {
    const s = unloadedIds(); s.delete(id); saveUnloadedIds(s);
    delete this.unloaded[id];
    this.scan();
    ModuleBus.afterLayout();
    toast("插件已激活");
  },

  /** 按消息来源窗口反查插件（鉴权上下文）；spawn 实例归属其父插件清单 */
  byWindow(win) {
    for (const id of Object.keys(this.loaded)) {
      const f = ModuleBus.el(id)?.querySelector("iframe");
      if (f && f.contentWindow === win) return { id, manifest: this.loaded[id].manifest };
    }
    for (const instId of Object.keys(this.spawned)) {
      const f = ModuleBus.el(instId)?.querySelector("iframe");
      if (f && f.contentWindow === win) {
        const parent = this.spawned[instId];
        return { id: parent, instanceId: instId, manifest: this.loaded[parent]?.manifest || { permissions: [] } };
      }
    }
    return null;
  },

  /** plugin.spawn：生成父插件的新实例模块（同一 HTML，注入 window.__spawnParams 区分视图） */
  spawn(plug, p) {
    const parent = this.loaded[plug.id];
    if (!parent) return { ok: false, error: "插件未加载" };
    const inst = String(p.inst || "i" + Date.now().toString(36)).replace(/[^a-z0-9-]/gi, "-").slice(0, 20);
    const id = plug.id + "--" + inst;
    const title = String(p.title || inst);
    if (ModuleBus.defs[id]) { ModuleBus.open(id); return { ok: true, id }; } // 已存在 → 聚焦复用
    const paramsJson = JSON.stringify(p.params || {}).replace(/</g, "\\u003c");
    const doc = VCI_SHIM + themeBootScript() + `<script>window.__spawnParams=${paramsJson};</script>` + parent.html;
    const sec = document.createElement("section");
    sec.className = "mod";
    sec.dataset.mod = id;
    sec.innerHTML =
      `<div class="pane-head modHead" data-title="${esc(title)}">` +
      `<span class="modTitle">${esc(title)}</span>` +
      `<button class="modClose" title="关闭">×</button>` +
      `</div><div class="modBody"><iframe class="modFrame" sandbox="allow-scripts allow-popups allow-forms" allow="camera microphone"></iframe></div>`;
    if (p.headBg) sec.querySelector(".modHead").style.background = String(p.headBg); // 标题栏定制（agent 色/渐变）
    $("rail").appendChild(sec);
    ModuleBus.register({ id, title, defaultW: p.defaultW || 380, minW: 280 });
    sec.querySelector("iframe").srcdoc = doc;
    this.spawned[id] = plug.id;
    sec.querySelector(".modClose").onclick = () => { ModuleBus.unregister(id); delete this.spawned[id]; };
    ModuleBus.open(id);
    if ((p.at ?? null) === 0) ModuleBus.move(id, 0); // 插入轨道最左（子对话框场景：主对话框不被挤走）
    return { ok: true, id };
  },

  /** 注册插件为滑轨模块（默认落在轨道最右端）；baseHref 用于目录/zip 包的相对资源解析 */
  register(manifest, html, baseHref) {
    const id = manifest.id;
    if (!id) return;
    const doc = VCI_SHIM + themeBootScript() + (baseHref ? `<base href="${baseHref}/">` : "") + html;
    if (ModuleBus.defs[id]) { // 已存在 → 仅更新界面
      const f = ModuleBus.el(id)?.querySelector("iframe");
      if (f) f.srcdoc = doc;
      this.loaded[id] = { manifest, html };
      return;
    }
    const sec = document.createElement("section");
    sec.className = "mod";
    sec.dataset.mod = id;
    sec.innerHTML =
      `<div class="pane-head modHead" data-title="${esc(manifest.name)}">` +
      `<span class="modTitle">${esc(manifest.name)}</span>` +
      `<button class="modClose" title="关闭模块">×</button></div>` +
      `<div class="modBody"><iframe class="modFrame" sandbox="allow-scripts allow-popups allow-forms" allow="camera microphone"></iframe></div>`;
    $("rail").appendChild(sec);
    sec.querySelector("iframe").srcdoc = doc;
    sec.querySelector(".modClose").onclick = () => ModuleBus.close(id);
    sec.style.width = (manifest.defaultW || 360) + "px";
    ModuleBus.register({
      id, title: manifest.name, dynamic: true, isPlugin: true,
      defaultW: manifest.defaultW || 360, minW: manifest.minW || 220,
    });
    ModDrag.bind(sec.querySelector(".modHead"), id);
    injectWidthSliders();
    this.loaded[id] = { manifest, html };
  },

  /** 扫描 _plugins/：.vcip 单文件包、.zip 压缩包（自动解压）、目录包、dsh 协议包 */
  scan() {
    Bridge.fsMkdir(pluginsDir());
    Bridge.fsMkdir(pluginsDir() + "/history"); // 卸载历史目录：卸载的插件移入此处，永不真删
    const r = Bridge.fsList(pluginsDir());
    if (!r.ok) return;
    for (const item of r.items) {
      if (item.isDir) {
        if (item.name === "history") continue; // 历史目录不参与加载
        this.loadDir(item.path, item.name); continue;
      }
      if (item.name.endsWith(".vcip")) {
        const fr = Bridge.fsRead(item.path);
        if (!fr.ok) continue;
        try {
          const pkg = JSON.parse(fr.content);
          if (pkg.vciPlugin === 1 && /^[a-z][a-z0-9-]{1,30}$/.test(pkg.id || "") && pkg.name && pkg.html) {
            if (!Array.isArray(pkg.permissions)) pkg.permissions = ["fs"];
            if (unloadedIds().has(pkg.id)) { this.unloaded[pkg.id] = pkg; continue; } // W4 卸载态：不注册，仅留灰胶囊元信息
            this.register(pkg, pkg.html);
          }
        } catch (e) {}
      } else if (item.name.endsWith(".zip")) {
        // zip 承接：解压为目录包（已解压过则直接用）
        const dest = pluginsDir() + "/" + item.name.replace(/\.zip$/i, "");
        const hasManifest = Bridge.fsRead(dest + "/plugin.json").ok ||
                            Bridge.fsRead(dest + "/cordis.yml").ok ||
                            Bridge.fsRead(dest + "/package.json").ok;
        if (!hasManifest) {
          const uz = JSON.parse(AndroidBridge.unzip(item.path, dest));
          if (!uz.ok) continue;
        }
        this.loadDir(dest, item.name.replace(/\.zip$/i, ""));
      }
    }
  },

  /** 目录包装载：优先 plugin.json（vci 目录包），否则尝试 dsh/Cordis 协议适配 */
  loadDir(dir, fallbackName) {
    const pj = Bridge.fsRead(dir + "/plugin.json");
    if (pj.ok) {
      try {
        const pkg = JSON.parse(pj.content);
        const eh = Bridge.fsRead(dir + "/" + (pkg.entry || "index.html"));
        if (pkg.vciPlugin === 1 && eh.ok) {
          if (!Array.isArray(pkg.permissions)) pkg.permissions = ["fs"];
          if (unloadedIds().has(pkg.id)) { this.unloaded[pkg.id] = pkg; return; } // W4 卸载态
          this.register(pkg, eh.content, "file://" + dir);
          return;
        }
      } catch (e) {}
    }
    const cy = Bridge.fsRead(dir + "/cordis.yml");
    const pk = Bridge.fsRead(dir + "/package.json");
    if (cy.ok || pk.ok) this.adaptDsh(dir, fallbackName, cy.ok ? cy.content : "", pk.ok ? pk.content : "");
  },

  /** dsh/Cordis 协议适配：识别清单 + 承接静态界面（宿主侧 Node 逻辑无运行时，明确标注） */
  adaptDsh(dir, fallbackName, cordisYml, pkgJson) {
    let name = fallbackName, version = "";
    try { const j = JSON.parse(pkgJson); name = j.name || name; version = j.version || ""; } catch (e) {}
    const ym = cordisYml.match(/name:\s*(.+)/); if (ym) name = ym[1].trim();
    let id = ("dsh-" + name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")).slice(0, 30);
    if (!/^[a-z]/.test(id)) id = "dsh-pkg";
    let entryHtml = "";
    for (const en of ["web/index.html", "dist/index.html", "client/index.html", "index.html"]) {
      const r = Bridge.fsRead(dir + "/" + en);
      if (r.ok) { entryHtml = r.content; break; }
    }
    const notice = '<div style="padding:8px 10px;background:var(--c-warn-dim);color:var(--c-warn);font:12px/1.6 sans-serif;border-bottom:1px solid var(--c-border-strong)">' +
      '已识别 DeepSeek-Harness / Cordis 协议包 <b>' + name + '</b>' + (version ? ' v' + version : '') +
      '（其宿主侧 Node 逻辑需 Cordis 运行时，本机不承接；以下为' + (entryHtml ? '其静态界面部分' : '清单信息') + '）</div>';
    const body = entryHtml || '<div style="padding:20px;color:var(--c-text-dim);font:13px sans-serif">未找到可承接的界面入口（web/dist/client/index.html）。</div>';
    this.register(
      { vciPlugin: 1, id, name: "DSH·" + name, version: version || "0", permissions: ["fs"], defaultW: 420 },
      notice + body, "file://" + dir);
  },

  /** 出厂插件：APK assets 内的 .vcip 首次运行复制到 _plugins/（用户可改）。
   *  版本升级时自动替换并备份旧文件（同版本则尊重用户修改，不动）。
   *  注意：WebView 的 fetch 不支持 file://，必须用 XHR 读 assets */
  async installBundled() {
    const readAsset = (url) => new Promise((resolve, reject) => {
      const x = new XMLHttpRequest();
      x.onload = () => (x.status === 200 || x.status === 0) && x.responseText ? resolve(x.responseText) : reject(new Error("HTTP " + x.status));
      x.onerror = () => reject(new Error("assets 读取失败"));
      x.open("GET", url, true);
      x.send();
    });
    try {
      const names = (await readAsset("plugins/manifest.txt")).split("\n").map(s => s.trim()).filter(Boolean);
      for (const name of names) {
        const target = pluginsDir() + "/" + name;
        let fresh = "";
        try { fresh = await readAsset("plugins/" + name); } catch (e) { continue; }
        const old = Bridge.fsRead(target);
        if (old.ok) {
          let oldVer = "", newVer = "";
          try { oldVer = JSON.parse(old.content).version || ""; } catch (e) {}
          try { newVer = JSON.parse(fresh).version || ""; } catch (e) {}
          if (oldVer === newVer) continue; // 同版本：尊重用户修改
          // 版本升级：备份旧文件（便于回滚/比对），再写入新版
          if (old.content !== fresh) Bridge.fsWrite(target + ".bak" + (oldVer ? "-v" + oldVer : ""), old.content);
        }
        try { Bridge.fsWrite(target, fresh); } catch (e) {}
      }
    } catch (e) {}
  },
};

/** 旧版 _modules/ 目录模块 → 自动迁移为 .vcip 插件（迁移完删除旧目录） */
function migrateLegacyModules() {
  const dir = State.rootWorkspace + "/_modules";
  const r = Bridge.fsList(dir);
  if (!r.ok) return;
  let migrated = 0;
  for (const item of r.items) {
    if (!item.isDir) continue;
    const mj = Bridge.fsRead(item.path + "/module.json");
    const vh = Bridge.fsRead(item.path + "/view.html");
    if (mj.ok && vh.ok) {
      try {
        const m = JSON.parse(mj.content);
        const pkg = {
          vciPlugin: 1, id: m.id, name: m.title || m.id, version: "1.0.0",
          permissions: ["fs"], defaultW: m.defaultW || 360, html: vh.content,
        };
        if (Bridge.fsWrite(pluginsDir() + "/" + m.id + ".vcip", JSON.stringify(pkg)).ok) migrated++;
      } catch (e) {}
    }
  }
  if (migrated > 0) Bridge.fsDelete(dir);
}

/** 宿主消息泵：接收插件调用 → 鉴权 → 执行 → 回包 */
window.addEventListener("message", async (e) => {
  const m = e.data;
  if (!m || m.vci !== 1 || m.type !== "call") return;
  const plug = Plugins.byWindow(e.source);
  if (!plug) return;
  const reply = (payload) => {
    // spawn 实例调用时回包必须路由回实例自己的 iframe，而非父插件
    const f = ModuleBus.el(plug.instanceId || plug.id)?.querySelector("iframe");
    f?.contentWindow?.postMessage(Object.assign({ vci: 1, type: "result", id: m.id }, payload), "*");
  };
  const api = PluginAPI[m.method];
  if (!api) return reply({ ok: false, error: "未知方法: " + m.method });
  if (api.perm && !(plug.manifest.permissions || []).includes(api.perm)) {
    return reply({ ok: false, error: "插件未声明权限: " + api.perm });
  }
  // 敏感调用分级审批（v0.32.2 · P2-⑧）：见 PLUGIN_SENSITIVE 注释。
  // 原来 stlink.write 也是"批一次永久放行"，现在硬级永远问、软级 24h 过期。
  const approval = pluginApproved(plug.id, m.method);
  if (approval === false) {
    const meta = PLUGIN_SENSITIVE[m.method] || {};
    const note = meta.tier === "hard"
      ? `\n\n⚠️ ${meta.why} —— 此操作每次都会询问，不会被记住。`
      : `\n\n${meta.why || ""} —— 允许后 24 小时内不再询问。`;
    const ok = await appConfirm(
      `插件「${plug.manifest.name}」请求敏感操作：\n${m.method}\n参数：${JSON.stringify(m.params || {}).slice(0, 120)}${note}`,
      { okText: "允许", danger: true });
    if (!ok) return reply({ ok: false, error: "用户拒绝了该操作" });
    if (meta.tier !== "hard") approvePlugin(plug.id, m.method);
  }
  try {
    const data = await api.fn(m.params || {}, plug); // 第二参传调用方上下文（spawn/实例路由用）
    reply({ ok: true, data });
  } catch (err) {
    warnCtx("plugin:" + plug.id + ":" + m.method, err); // 回包里有 error，但日志必须留，否则排查只能靠猜
    reply({ ok: false, error: String(err.message || err) });
  }
});

/** 顶栏下方插件条：常驻「安装插件」最左 + 已装载插件胶囊（顺序=轨道顺序；点名开关，× 关闭，长按拖动换位） */
const PluginBar = {
  render() {
    const bar = $("pluginBar");
    if (!bar) return;
    const plugs = ModuleBus.order.filter(id => ModuleBus.defs[id]?.isPlugin);
    bar.classList.remove("hidden"); // 常驻：无插件时也要露出安装入口
    bar.innerHTML = "";
    // 常驻安装入口（固定最左）
    const add = document.createElement("div");
    add.className = "plugChip plugAdd";
    add.innerHTML = `<span class="plugName">＋ 安装插件</span>`;
    add.onclick = openPluginInstall;
    bar.appendChild(add);
    for (const id of plugs) {
      const def = ModuleBus.defs[id];
      const on = ModuleBus.isOpen(id);
      const chip = document.createElement("div");
      chip.className = "plugChip" + (on ? " on" : "");
      chip.dataset.plugId = id;
      chip.innerHTML = `<span class="plugName">🧩 ${esc(def.title)}</span><button class="plugX" title="关闭该插件面板（休息态，可随时点回）">×</button><button class="plugTrash" title="卸载该插件（胶囊变灰不可激活，可再装载）">🗑</button>`;
      chip.querySelector(".plugName").onclick = () => { if (!chip.__lpSuppress) ModuleBus.toggle(id); };
      chip.querySelector(".plugX").onclick = (ev) => { ev.stopPropagation(); if (!chip.__lpSuppress) ModuleBus.close(id); };
      chip.querySelector(".plugTrash").onclick = (ev) => { ev.stopPropagation(); if (!chip.__lpSuppress) Plugins.softUnload(id); };
      bar.appendChild(chip);
      // 长按拖动换位：调换该插件在轨道上的位置
      let line = null;
      longPressDrag(chip,
        (e) => {
          if (e.target.closest(".plugX") || e.target.closest(".plugTrash")) return null; // 按钮上不启动拖拽
          const g = makeDragGhost(chip, e);
          line = document.createElement("div");
          line.className = "chipDropLine";
          return g;
        },
        (e, g) => {
          if (!g) return;
          g.move(e.clientX, e.clientY);
          const chips = [...bar.querySelectorAll(".plugChip:not(.plugAdd):not(.off)")].filter(c => c !== chip);
          let before = null;
          for (const c of chips) {
            const r = c.getBoundingClientRect();
            if (e.clientX < r.left + r.width / 2) { before = c; break; }
          }
          if (before) bar.insertBefore(line, before);
          else bar.appendChild(line);
        },
        (e, g) => {
          if (!g) return;
          g.ghost.remove();
          if (!line.parentNode) { line = null; return; } // 长按未移动：不重排
          // 落点序号 = 线之前的其他插件胶囊数（安装入口与源胶囊不计）
          let dropIdx = 0;
          for (const n of [...bar.querySelectorAll(".plugChip:not(.plugAdd):not(.off), .chipDropLine")]) {
            if (n === line) break;
            if (n.classList.contains("plugChip") && n.dataset.plugId !== id) dropIdx++;
          }
          line.remove(); line = null;
          // 重排：非插件模块位置不动，只在插件子序列内换位
          const targetPlugs = plugs.filter(x => x !== id);
          const newOrder = ModuleBus.order.filter(x => x !== id);
          let absIdx;
          if (!targetPlugs.length) absIdx = newOrder.length;
          else if (dropIdx >= targetPlugs.length) absIdx = newOrder.indexOf(targetPlugs[targetPlugs.length - 1]) + 1;
          else absIdx = newOrder.indexOf(targetPlugs[dropIdx]);
          newOrder.splice(absIdx, 0, id);
          ModuleBus.order = newOrder;
          ModuleBus.applyOrder();
          ModuleBus.afterLayout(); // 内部会重绘插件条
        });
    }
    // W4 卸载态胶囊：灰色、不可点不可拖，红色垃圾桶原位变绿色「装载」钮
    for (const uid of Object.keys(Plugins.unloaded)) {
      const mani = Plugins.unloaded[uid] || {};
      const chip = document.createElement("div");
      chip.className = "plugChip off";
      chip.innerHTML = `<span class="plugName">🧩 ${esc(mani.name || uid)}（已卸载）</span><button class="plugLoad" title="重新装载该插件">⬆ 装载</button>`;
      chip.querySelector(".plugLoad").onclick = (ev) => { ev.stopPropagation(); Plugins.reload(uid); };
      bar.appendChild(chip);
    }
  },
};

// ---------- 插件安装面板（SAF 选择器为主，路径输入兜底） ----------
function openPluginInstall() {
  const m = $("pluginInstallModal");
  m.classList.remove("hidden");
  $("piPath").value = "";
  $("piMsg").textContent = "";
}
function closePluginInstall() { $("pluginInstallModal").classList.add("hidden"); }

/** SAF 选择器安装插件包 */
async function installPluginByPicker() {
  $("piMsg").textContent = "等待选择文件…";
  const r = await Bridge.pickPluginFile();
  if (r.error) { $("piMsg").textContent = r.error; return; }
  Plugins.scan();
  ModuleBus.afterLayout();
  $("piMsg").textContent = "已安装: " + r.name;
  setTimeout(closePluginInstall, 600);
}

/** 路径安装：把任意允许路径下的 .vcip/.zip 复制进 _plugins/ 并装载 */
function installPluginByPath() {
  const p = $("piPath").value.trim();
  if (!p) return;
  if (!/\.(vcip|zip)$/i.test(p)) { $("piMsg").textContent = "只支持 .vcip 或 .zip 文件"; return; }
  const r = Bridge.fsRead(p);
  if (!r.ok) { $("piMsg").textContent = "读取失败: " + r.error; return; }
  const name = p.substring(p.lastIndexOf("/") + 1);
  const w = Bridge.fsWrite(pluginsDir() + "/" + name, r.content);
  if (!w.ok) { $("piMsg").textContent = "写入失败: " + w.error; return; }
  Plugins.scan();
  ModuleBus.afterLayout();
  $("piMsg").textContent = "已安装: " + name;
  setTimeout(closePluginInstall, 600);
}

// ============================================================
// Skill 承接：<工作区>/_skills/<名>/SKILL.md（frontmatter: name/description）
// 启用的技能摘要注入 AI 系统提示；任务匹配时 AI 用 fs_read 读全文执行
// ============================================================
const Skills = {
  list: [], // { id, name, desc, path }

  scan() {
    this.list = [];
    const dir = State.rootWorkspace + "/_skills";
    Bridge.fsMkdir(dir);
    const r = Bridge.fsList(dir);
    if (!r.ok) return;
    for (const item of r.items) {
      if (!item.isDir || item.name.startsWith(".")) continue;
      const f = Bridge.fsRead(item.path + "/SKILL.md");
      if (!f.ok) continue;
      let name = item.name, desc = "";
      const m = f.content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
      if (m) {
        const nm = m[1].match(/name:\s*(.+)/); if (nm) name = nm[1].trim();
        const dm = m[1].match(/description:\s*(.+)/); if (dm) desc = dm[1].trim();
      }
      this.list.push({ id: item.name, name, desc, path: item.path + "/SKILL.md" });
    }
  },

  _store() { try { return JSON.parse(localStorage.getItem("vci.skills.on") || "{}"); } catch (e) { return {}; } },
  isOn(id) { return this._store()[id] !== false; }, // 默认启用
  setOn(id, on) { const s = this._store(); s[id] = on; localStorage.setItem("vci.skills.on", JSON.stringify(s)); },
  enabledList() { return this.list.filter(s => this.isOn(s.id)); },
};

/** 设置弹窗中的技能管理列表 */
function renderSkillList() {
  const box = $("skillList");
  if (!box) return;
  box.innerHTML = "";
  if (!Skills.list.length) {
    box.innerHTML = "<div class='hint'>暂无技能。把 SKILL.md 放进 工作区/_skills/&lt;名称&gt;/ 目录即可，也可让 AI 创建。</div>";
    return;
  }
  for (const s of Skills.list) {
    const row = document.createElement("div");
    row.className = "skillRow";
    row.innerHTML = `<span class="skillName">${esc(s.name)}</span><span class="skillDesc">${esc(s.desc)}</span>`;
    const t = document.createElement("button");
    const on = Skills.isOn(s.id);
    t.textContent = on ? "已启用" : "已停用";
    t.className = "skillToggle" + (on ? " on" : "");
    t.onclick = () => { Skills.setOn(s.id, !Skills.isOn(s.id)); renderSkillList(); };
    row.appendChild(t);
    box.appendChild(row);
  }
}

// ============================================================
// 统一能力注册表（dsh 思想）：内置工具/技能/插件/MCP 全部可查
// ============================================================
const Registry = {
  listCapabilities() {
    return {
      tools: AGENT_TOOLS.map(t => t.function.name),
      skills: Skills.enabledList().map(s => ({ name: s.name, desc: s.desc, path: s.path })),
      plugins: Object.values(Plugins.loaded).map(p => ({ id: p.manifest.id, name: p.manifest.name, version: p.manifest.version })),
      mcp: [], // 预留：MCP 承接（远程+本地）落地后工具注册到这里
    };
  },
};

/**
 * 插件敏感操作分级（v0.32.2 · P2-⑧）
 *
 * 原实现是「每插件每权限记住一次，永久生效」——包括 `stlink.write`。
 * 也就是说：第一次点允许，之后烧录就再也不问了。这与「审批必须是强制策略、
 * 不能靠一次性提示词放行」的结论相悖（事故实证：agent 无视审批 force-push、10 秒抹库）。
 *
 * 分级：
 *   hard —— 永远询问，不落任何记住（不可逆破坏：烧录会覆盖芯片 Flash）
 *   soft —— 可记住，但 24 小时过期（一次点击不该换来永久放行）
 *
 * 兼容：旧版本存的是字面量 `true`（无时间戳），一律视为已过期 → 用户会多被问一次，
 * 这是有意的收紧，不是 bug。
 */
const PLUGIN_SENSITIVE = {
  "stlink.write": { tier: "hard", why: "烧录会覆盖芯片 Flash，不可撤销" },
  "shell.run": { tier: "soft", why: "可在设备上执行任意命令" },
  "fs.delete": { tier: "soft", why: "删除不可撤销" },
};
const PLUGIN_APPROVAL_TTL = 24 * 3600 * 1000; // soft 级记住 24 小时

/** 插件敏感调用审批：返回 null=该操作无需审批；true=已授权；false=需要弹窗 */
function pluginApproved(id, key) {
  const meta = PLUGIN_SENSITIVE[key];
  if (!meta) return null;                       // 不在敏感清单里 → 无需审批
  if (meta.tier === "hard") return false;       // 硬级：永远问
  try {
    const v = JSON.parse(localStorage.getItem("vci.plug.approvals") || "{}")[id + "|" + key];
    if (!v) return false;
    if (v === true) return false;               // 旧版无时间戳 → 视为过期
    return typeof v === "object" && (Date.now() - (v.t || 0)) < PLUGIN_APPROVAL_TTL;
  } catch (e) { return false; }                 // 读不出来就问，宁可多问不可漏问
}
function approvePlugin(id, key) {
  try {
    const s = JSON.parse(localStorage.getItem("vci.plug.approvals") || "{}");
    s[id + "|" + key] = { t: Date.now() };
    localStorage.setItem("vci.plug.approvals", JSON.stringify(s));
  } catch (e) { warnCtx("approvePlugin:" + id + ":" + key, e); }
}
/** 撤销某个插件的某项授权（设置页「已授权插件操作」用） */
function revokePluginApprovals(id, key) {
  try {
    const raw = JSON.parse(localStorage.getItem("vci.plug.approvals") || "{}");
    const prefix = key ? id + "|" + key : id + "|";
    for (const k of Object.keys(raw)) if (k === (key ? id + "|" + key : k) && k.startsWith(prefix)) delete raw[k];
    localStorage.setItem("vci.plug.approvals", JSON.stringify(raw));
  } catch (e) { warnCtx("revokePluginApprovals:" + id, e); }
}

// ---------- 模块标题条调宽摇杆（左右拖动调速，松手弹簧回中） ----------

/** 给每个模块标题条注入调宽摇杆（新模块的 section 加入 DOM 后再调一次即可） */
function injectWidthSliders() {
  document.querySelectorAll(".mod").forEach(mod => {
    const head = mod.querySelector(".modHead");
    const id = mod.dataset.mod;
    if (!head || !id || head.querySelector(".modWidthJoy")) return;
    const def = ModuleBus.defs[id];

    const joy = document.createElement("div");
    joy.className = "modWidthJoy";
    joy.title = "调宽摇杆：右拖拓宽 / 左拖收窄，拖得越远变化越快，松手回中";
    const knob = document.createElement("div");
    knob.className = "joyKnob";
    joy.appendChild(knob);
    head.insertBefore(joy, head.querySelector(".modClose") || null);

    const R = 26;    // 摇杆最大位移 px
    const DEAD = 4;  // 中心死区
    let dx = 0, startX = 0, raf = 0, active = false;

    const tick = () => {
      if (Math.abs(dx) > DEAD) {
        // 速度随位移线性增加（px/帧）
        const speed = (dx - Math.sign(dx) * DEAD) / (R - DEAD) * 9;
        const cur = mod.offsetWidth;
        const w = Math.max(def?.minW || 170, Math.min(cur + speed, 1400));
        const delta = w - cur;
        if (delta) {
          const view = $("viewport");
          const rr = mod.getBoundingClientRect();
          // 拓宽且模块右缘贴近视口右缘：滚动同步补偿 → 视觉上向左延展（浏览器全屏化）
          const nearRight = Math.abs(rr.right - view.getBoundingClientRect().right) < 60;
          mod.style.width = w + "px";
          if (delta > 0 && nearRight) view.scrollLeft += delta;
          if (id === "editor" && cm) cm.refresh();
          scheduleDockSync();
          RailMap.sync();
        }
      }
      raf = requestAnimationFrame(tick);
    };

    const onDown = (e) => {
      e.stopPropagation();
      e.preventDefault();
      active = true;
      startX = (e.touches ? e.touches[0] : e).clientX;
      knob.style.transition = "none"; // 拖动中跟手，无回弹
      joy.classList.add("active");
      if (!raf) raf = requestAnimationFrame(tick);
    };
    const onMove = (e) => {
      if (!active) return;
      const x = (e.touches ? e.touches[0] : e).clientX;
      dx = Math.max(-R, Math.min(x - startX, R));
      knob.style.transform = `translateX(${dx}px)`;
      e.preventDefault();
    };
    const onUp = () => {
      if (!active) return;
      active = false;
      dx = 0;
      cancelAnimationFrame(raf); raf = 0;
      knob.style.transition = "";   // 恢复弹簧过渡 → 回中
      knob.style.transform = "";
      joy.classList.remove("active");
      ModuleBus.save();
      RailMap.render();
    };

    joy.addEventListener("mousedown", onDown);
    joy.addEventListener("touchstart", onDown, { passive: false });
    document.addEventListener("mousemove", onMove);
    document.addEventListener("touchmove", onMove, { passive: false });
    document.addEventListener("mouseup", onUp);
    document.addEventListener("touchend", onUp);
    document.addEventListener("touchcancel", onUp);
  });
}

// ---------- 长按拖拽通用助手（450ms 启动；模块菜单行 / 插件胶囊共用） ----------
/**
 * 触摸+鼠标双通道（沿用预览条/标题条的实证方案，规避 pointer 事件被 contextmenu/pointercancel 打断的坑）：
 * - touchstart 不 preventDefault → 保留滚动与 click；armed 后 touchmove 才锁滚动
 * - armed 瞬间抑制 contextmenu（长按菜单不发 pointercancel，触摸跟踪不断）
 * - 回调收到统一坐标点 {clientX, clientY, target}；拖拽松手后 350ms 内抑制 click 误触发
 */
function longPressDrag(el, onStart, onMove, onEnd) {
  let timer = null, armed = false, started = false, sx = 0, sy = 0, ctx = null, downTarget = null;
  const norm = (e) => {
    const t = (e.touches && e.touches[0]) || (e.changedTouches && e.changedTouches[0]);
    return t ? { clientX: t.clientX, clientY: t.clientY, target: downTarget || el }
             : { clientX: e.clientX, clientY: e.clientY, target: downTarget || el };
  };
  const suppressClick = () => {
    el.__lpSuppress = true;
    setTimeout(() => { el.__lpSuppress = false; }, 350);
  };
  const onDown = (e) => {
    if (!e.touches && e.button !== 0) return;
    downTarget = e.target;
    const p = norm(e);
    sx = p.clientX; sy = p.clientY; armed = false; started = false;
    el.__menuOpen = false; // 新一轮按压：清掉上轮长按菜单标记
    clearTimeout(timer);
    // UX 改造 P1-3（修 H8 手势冲突）：450ms 只进入「可拖拽等待」，
    // 真正起拖必须位移 >10px；原实现 450ms 直接出拖拽 ghost、500ms 长按菜单又叠上来。
    timer = setTimeout(() => { armed = true; }, 450);
  };
  const onMoveEv = (e) => {
    const p = norm(e);
    if (!armed) {
      if (timer && Math.hypot(p.clientX - sx, p.clientY - sy) > 10) { clearTimeout(timer); timer = null; }
      return;
    }
    if (!started) {
      if (el.__menuOpen) return; // 长按菜单已弹出：手指再滑也不起拖（菜单优先）
      if (Math.hypot(p.clientX - sx, p.clientY - sy) <= 10) return; // 位移阈值
      started = true;
      el.classList.add("menuDragSrc");
      ctx = onStart({ clientX: sx, clientY: sy, target: downTarget });
      onMove(p, ctx);
      if (e.cancelable) e.preventDefault();
      return;
    }
    onMove(p, ctx);
    if (e.cancelable) e.preventDefault(); // 拖拽中锁定滚动
  };
  const onUp = (e) => {
    clearTimeout(timer); timer = null;
    if (!armed) return;
    armed = false;
    if (!started) {
      // 长按够了但没位移：不是拖拽。若菜单没弹，抑制这次误 click（点了=打开文件）
      if (!el.__menuOpen) suppressClick();
      return;
    }
    started = false;
    el.classList.remove("menuDragSrc");
    onEnd(norm(e), ctx); ctx = null;
    suppressClick(); // 抑制拖拽松手后的 click 误触发
  };
  el.addEventListener("mousedown", onDown);
  el.addEventListener("touchstart", onDown, { passive: true });
  document.addEventListener("mousemove", onMoveEv);
  el.addEventListener("touchmove", onMoveEv, { passive: false });
  document.addEventListener("mouseup", onUp);
  el.addEventListener("touchend", onUp);
  el.addEventListener("touchcancel", onUp);
  el.addEventListener("contextmenu", (e) => { if (armed || el.__lpSuppress) e.preventDefault(); });
}

/** 创建跟随手指的克隆 ghost，返回 {ghost, move(x, y)} */
function makeDragGhost(el, e) {
  const r = el.getBoundingClientRect();
  const ghost = el.cloneNode(true);
  ghost.classList.add("menuDragGhost");
  ghost.style.width = r.width + "px";
  ghost.style.margin = "0";
  document.body.appendChild(ghost);
  const offX = e.clientX - r.left, offY = e.clientY - r.top;
  const move = (x, y) => { ghost.style.left = (x - offX) + "px"; ghost.style.top = (y - offY) + "px"; };
  move(e.clientX, e.clientY);
  return { ghost, move };
}

// ---------- 模块管理菜单（顶栏 🧩 插件）：点按开关 + 长按拖动编排顺序 ----------
// ---------- 插件管理面板：列出全部插件（激活/不激活），支持安装/卸载/刷新 ----------
function renderModMenu() {
  const list = $("pmList");
  if (!list) return;
  list.innerHTML = "";

  // 已激活（在滑轨上的插件模块）
  const activeIds = ModuleBus.order.filter(id => ModuleBus.defs[id]?.isPlugin);
  // 不激活（软卸载态，文件仍在）
  const inactiveIds = Object.keys(Plugins.unloaded);

  if (!activeIds.length && !inactiveIds.length) {
    const empty = document.createElement("div");
    empty.className = "pmEmpty";
    empty.textContent = "尚未安装任何插件，点右上角「＋ 安装插件」开始。";
    list.appendChild(empty);
    return;
  }

  for (const id of activeIds) {
    list.appendChild(makePluginRow(id, ModuleBus.defs[id].title, true));
  }
  for (const id of inactiveIds) {
    const mani = Plugins.unloaded[id] || {};
    list.appendChild(makePluginRow(id, mani.name || id, false));
  }
}

function makePluginRow(id, title, active) {
  const row = document.createElement("div");
  row.className = "pmRow" + (active ? "" : " off");

  const name = document.createElement("div");
  name.className = "pmName";
  name.innerHTML = `<span class="pmDot ${active ? "on" : ""}"></span>🧩 ${esc(title)}`;
  name.title = active ? "已激活（在滑轨中）" : "未激活（文件保留，可激活）";
  row.appendChild(name);

  const ops = document.createElement("div");
  ops.className = "pmOps";

  const tgl = document.createElement("button");
  tgl.className = "pmBtn " + (active ? "pmDeactivate" : "pmActivate");
  tgl.textContent = active ? "不激活" : "激活";
  tgl.onclick = (ev) => {
    ev.stopPropagation();
    if (active) Plugins.softUnload(id); else Plugins.reload(id);
    renderModMenu();
  };
  ops.appendChild(tgl);

  const del = document.createElement("button");
  del.className = "pmBtn pmDelete";
  del.textContent = "卸载";
  del.title = "卸载插件：.vcip 移入 _plugins/history/（不真删，可找回重装）";
  del.onclick = (ev) => {
    ev.stopPropagation();
    Plugins.hardDelete(id);
    renderModMenu();
  };
  ops.appendChild(del);

  row.appendChild(ops);
  return row;
}

/** 卸载插件文件（四状态之「卸载」）：把 .vcip 移入 _plugins/history/，永不真删，可找回重装 */
Plugins.hardDelete = function(id) {
  // 若在激活态，先软卸载
  if (ModuleBus.defs[id]) this.softUnload(id);
  delete this.unloaded[id];
  const s = unloadedIds(); s.delete(id); saveUnloadedIds(s);
  const moved = movePluginToHistory(id);
  this.scan();
  ModuleBus.afterLayout();
  toast(moved ? "插件已卸载（文件已移入 _plugins/history/，可找回重装）" : "插件已卸载（移入 history 失败，文件仍在 _plugins/）");
};

/** 把插件 .vcip 移入 _plugins/history/（重名自动加时间戳后缀，永不覆盖、永不真删）。返回是否移动成功 */
function movePluginToHistory(id) {
  const dir = pluginsDir();
  const src = dir + "/" + id + ".vcip";
  const hdir = dir + "/history";
  Bridge.fsMkdir(hdir);
  let dest = hdir + "/" + id + ".vcip";
  if (Bridge.fsRead(dest).ok) { // history 已有同名：加时间戳后缀，两份都留
    const t = new Date();
    const pad = n => String(n).padStart(2, "0");
    const stamp = `${t.getFullYear()}${pad(t.getMonth() + 1)}${pad(t.getDate())}-${pad(t.getHours())}${pad(t.getMinutes())}${pad(t.getSeconds())}`;
    dest = hdir + "/" + id + "." + stamp + ".vcip";
  }
  const r = Bridge.fsRename(src, dest);
  return !!r.ok;
}

/** 重新扫描 _plugins 目录（刷新按钮） */
function rescanPlugins() {
  Plugins.scan();
  ModuleBus.afterLayout();
  renderModMenu();
  toast("已重新扫描插件目录");
}

function toggleModMenu() {
  const menu = $("modMenu");
  if (!menu.classList.contains("hidden")) { menu.classList.add("hidden"); return; }
  $("fileMenu").classList.add("hidden");
  closeSkillsMcpPanels();
  renderModMenu();
  menu.classList.remove("hidden");
  setTimeout(() => document.addEventListener("click", function h(ev) {
    if (!menu.contains(ev.target) && ev.target !== $("btnModMenu")) {
      menu.classList.add("hidden");
      document.removeEventListener("click", h);
    }
  }), 0);
}

// ---------- 技能 / MCP 面板（顶栏 ☰ 菜单里的两项；v0.20 起从 ⚙ 设置弹窗移到这里） ----------
function closeSkillsMcpPanels() {
  const a = $("skillsPanel"), b = $("mcpPanel");
  if (a) a.classList.add("hidden");
  if (b) b.classList.add("hidden");
}

/** 重扫 _skills 目录并刷新技能面板（开关列表 + 详情/安装区） */
function refreshSkillsPanel() {
  try { Skills.scan(); renderSkillList(); } catch (e) { console.warn("skills", e); }
  try { if (window.VCI_SKILLS) { window.VCI_SKILLS.scan(); window.VCI_SKILLS.refreshUI(); } } catch (e) { console.warn("skills-rich", e); }
}

function toggleSkillsPanel() {
  const panel = $("skillsPanel");
  if (!panel) return;
  const willOpen = panel.classList.contains("hidden");
  $("fileMenu").classList.add("hidden");
  $("modMenu").classList.add("hidden");
  closeSkillsMcpPanels();
  if (!willOpen) return;                       // 原本开着 → 收起即可
  refreshSkillsPanel();
  panel.classList.remove("hidden");
}

function toggleMcpPanel() {
  const panel = $("mcpPanel");
  if (!panel) return;
  const willOpen = panel.classList.contains("hidden");
  $("fileMenu").classList.add("hidden");
  $("modMenu").classList.add("hidden");
  closeSkillsMcpPanels();
  if (!willOpen) return;
  try { if (window.VCI_MCP) window.VCI_MCP.refreshUI(); } catch (e) { console.warn("mcp", e); }
  panel.classList.remove("hidden");
}

// ---------- 文件菜单（顶栏 ☰，仿 VSCode 文件菜单） ----------
function toggleFileMenu() {
  const menu = $("fileMenu");
  if (!menu.classList.contains("hidden")) { menu.classList.add("hidden"); return; }
  $("modMenu").classList.add("hidden");
  closeSkillsMcpPanels();
  menu.innerHTML = "";
  // UX 改造 P1-3：三段分组（文件 / 界面 / 扩展），不再是一锅烩的杂货铺。
  // 每组第三项 true = 弹独立面板需阻止冒泡（否则被全局「点面板外关闭」立刻收掉）
  const groups = [
    ["文件", [
      ["📄 新建文件", () => $("btnNewFile").click()],
      ["📁 新建文件夹", () => $("btnNewDir").click()],
      ["💾 保存当前文件", () => saveCurrentFile()],
      ["🔄 刷新目录", () => refreshTree()],
      ["🗂 新建 / 打开项目", () => $("btnNewProject").click()],
    ]],
    ["界面", [
      ["👁 显示 / 隐藏文件模块", () => ModuleBus.toggle("files")],
      ["💬 打开 AI 助手", () => ModuleBus.open("chat")],
    ]],
    ["扩展", [
      ["🧠 技能（Skills）", () => toggleSkillsPanel(), true],
      ["🔌 MCP 服务器", () => toggleMcpPanel(), true],
    ]],
  ];
  for (const [title, items] of groups) {
    const h = document.createElement("div");
    h.className = "fmGroup";
    h.textContent = title;
    menu.appendChild(h);
    for (const [label, fn, stopProp] of items) {
      const b = document.createElement("button");
      b.textContent = label;
      b.onclick = (ev) => { if (stopProp) ev.stopPropagation(); menu.classList.add("hidden"); fn(); };
      menu.appendChild(b);
    }
  }
  menu.classList.remove("hidden");
  setTimeout(() => document.addEventListener("click", function h(ev) {
    if (!menu.contains(ev.target) && ev.target !== $("btnFiles")) {
      menu.classList.add("hidden");
      document.removeEventListener("click", h);
    }
  }), 0);
}

// ---------- 事件绑定 ----------
function bindEvents() {
  $("btnFiles").onclick = toggleFileMenu;
  $("btnModMenu").onclick = toggleModMenu;
  // 技能 / MCP 面板（☰ 菜单弹出）：刷新与关闭
  const skR = $("btnSkillsRefresh"); if (skR) skR.onclick = (e) => { e.stopPropagation(); refreshSkillsPanel(); toast("已重新扫描技能目录"); };
  const skC = $("btnSkillsPanelClose"); if (skC) skC.onclick = (e) => { e.stopPropagation(); $("skillsPanel").classList.add("hidden"); };
  const mcC = $("btnMcpPanelClose"); if (mcC) mcC.onclick = (e) => { e.stopPropagation(); $("mcpPanel").classList.add("hidden"); };
  // 插件管理面板：刷新 / 安装
  const pmR = $("btnPmRefresh"); if (pmR) pmR.onclick = (e) => { e.stopPropagation(); rescanPlugins(); };
  const pmI = $("btnPmInstall"); if (pmI) pmI.onclick = (e) => { e.stopPropagation(); $("modMenu").classList.add("hidden"); openPluginInstall(); };
  // 插件安装面板
  $("btnPiPick").onclick = installPluginByPicker;
  $("btnPiPathInstall").onclick = installPluginByPath;
  $("btnPiCancel").onclick = closePluginInstall;
  // 模块标题条上的关闭按钮
  document.querySelectorAll("[data-mod-close]").forEach(b => {
    b.onclick = () => ModuleBus.close(b.dataset.modClose);
  });
  $("btnRefresh").onclick = refreshTree;
  // 「⋯」更多操作入口（P2-2）：重命名/删除等不再只藏在长按手势里。
  // 有当前文件就对它出菜单，否则对工作区根目录出菜单
  $("btnFileMore").onclick = (e) => {
    e.stopPropagation();
    const r = e.currentTarget.getBoundingClientRect();
    const cur = State.currentFile;
    if (cur) showFileMenu(r.left, r.bottom + 6, cur, false);
    else showFileMenu(r.left, r.bottom + 6, State.rootWorkspace, true);
  };
  // 「免存」开关（文件浏览器顶部）：打开=切换文件不保存修改；关闭=默认切换自动保存
  const syncNoSaveBtn = () => {
    const off = localStorage.getItem("vci.noSaveOnSwitch") === "1";
    $("btnNoSave").classList.toggle("on", off);
    $("btnNoSave").title = off
      ? "切换文件不保存修改：开（未保存的修改会被丢弃）"
      : "切换文件不保存修改：关（当前默认切换自动保存）";
  };
  $("btnNoSave").onclick = () => {
    const off = localStorage.getItem("vci.noSaveOnSwitch") === "1";
    localStorage.setItem("vci.noSaveOnSwitch", off ? "0" : "1");
    syncNoSaveBtn();
    toast(!off ? "已打开「免存」：切换文件不保存修改" : "已关闭「免存」：切换文件自动保存");
  };
  syncNoSaveBtn();
  $("btnSave").onclick = saveCurrentFile;
  $("btnRun").onclick = runCurrentFile;

  $("btnNewFile").onclick = async () => {
    // 落点写进标题 + 空值拦截（UX 改造 P1-1/P1-3）
    const name = await appPrompt("新建文件 · 将创建到 工作区根目录/", "", "文件名，如 index.html（可带子目录 a/b.txt）", {
      validate: (v) => String(v || "").trim() ? "" : "文件名不能为空——请输入名字，或点「取消」",
    });
    if (!name) return;
    const r = Bridge.fsWrite(State.workspace + "/" + name, "");
    if (r.ok) { refreshTree(); openFile(State.workspace + "/" + name); toast("已创建 " + name); }
    else toast(r.error);
  };
  $("btnNewDir").onclick = async () => {
    const name = await appPrompt("新建文件夹 · 将创建到 工作区根目录/", "", "文件夹名（可带路径 a/b）", {
      validate: (v) => String(v || "").trim() ? "" : "文件夹名不能为空——请输入名字，或点「取消」",
    });
    if (!name) return;
    const r = Bridge.fsMkdir(State.workspace + "/" + name);
    if (r.ok) { refreshTree(); toast("已创建文件夹 " + name); } else toast(r.error);
  };

  // 项目切换 / 新建项目（可视化目录选择器，彻底替代系统 SAF 选择器）
  $("projectSelect").onchange = () => {
    const v = $("projectSelect").value;
    if (v === "__newProject__") { DirPicker.open(); refreshProjectList(); return; } // 哨兵项：直达新建/打开项目（P2-2）
    switchProject(v);
  };
  $("btnNewProject").onclick = () => DirPicker.open();

  const DirPicker = {
    path: "/sdcard",
    open() {
      $("newProjModal").classList.remove("hidden");
      // 「工作区」快捷入口指向真实工作区根
      document.querySelectorAll('.dpChip[data-path="__WORKSPACE__"]')
        .forEach(c => { c.dataset.path = State.rootWorkspace; });
      if (!Bridge.hasAllFilesAccess()) {
        $("dpList").innerHTML = "";
        $("dpHint").innerHTML = '需先授予「所有文件访问」权限才能自由浏览目录。<button id="dpGrant">去授权</button>';
        $("dpGrant").onclick = () => AndroidBridge.requestAllFilesAccess();
        return;
      }
      $("dpHint").textContent = "";
      this.go(State.rootWorkspace || "/sdcard");
    },
    go(path) {
      this.path = path;
      $("dpPath").textContent = path;
      const list = $("dpList");
      const r = Bridge.fsList(path);
      if (!r.ok) {
        list.innerHTML = `<div class="dpEmpty">无法读取：${esc(r.error || path)}<br>点 ⬆ 返回上一级</div>`;
        return;
      }
      const dirs = (r.items || []).filter(x => x.isDir);
      if (!dirs.length) {
        list.innerHTML = `<div class="dpEmpty">（空文件夹：可直接「选择当前文件夹」，或在下方新建子文件夹）</div>`;
        return;
      }
      list.innerHTML = "";
      dirs.forEach(d => {
        const row = document.createElement("div");
        row.className = "dpRow" + (d.name.startsWith(".") ? " hiddenDir" : "");
        row.innerHTML = `<span class="dpIcon">📁</span><span class="dpName">${esc(d.name)}</span>`;
        row.onclick = () => this.go(d.path);
        list.appendChild(row);
      });
    },
    select(path) {
      const name = path.substring(path.lastIndexOf("/") + 1) || path;
      if (!State.projects.some(x => x.path === path)) {
        State.projects.push({ name, path });
        saveProjects();
      }
      AndroidBridge.addAllowedRoot(path);
      $("newProjModal").classList.add("hidden");
      switchProject(path);
    }
  };

  $("dpUp").onclick = () => {
    if (!DirPicker.path || DirPicker.path === "/") return;
    const parent = DirPicker.path.substring(0, DirPicker.path.lastIndexOf("/")) || "/";
    DirPicker.go(parent);
  };
  document.querySelectorAll(".dpChip").forEach(c => {
    c.onclick = () => { if (Bridge.hasAllFilesAccess()) DirPicker.go(c.dataset.path); };
  });
  $("dpSelect").onclick = () => DirPicker.select(DirPicker.path);
  $("dpCancel").onclick = () => $("newProjModal").classList.add("hidden");
  $("dpMkdir").onclick = () => {
    const name = $("dpNewName").value.trim().replace(/[\/\\]/g, "");
    if (!name) { toast("请输入文件夹名称"); return; }
    const target = (DirPicker.path === "/" ? "" : DirPicker.path) + "/" + name;
    const r = Bridge.fsMkdir(target);
    if (!r.ok) { toast("创建失败: " + (r.error || target)); return; }
    ensureProjectHandoff(target, name);   // 新建工程自动生成交接文档
    $("dpNewName").value = "";
    DirPicker.select(target);   // 创建即选中 = 新建项目完成
  };

  // ---------- 聊天附件（＋号：相册/文件 两入口，复制进项目 inbox/ 随消息带给 AI） ----------
  State.attachments = [];   // 待发送附件 [{name,path,mime,size}]

  function renderAttachBar() {
    const bar = $("attachBar");
    if (!State.attachments.length) { bar.classList.add("hidden"); bar.innerHTML = ""; return; }
    bar.classList.remove("hidden");
    bar.innerHTML = "";
    State.attachments.forEach((a, i) => {
      const chip = document.createElement("span");
      chip.className = "attachChip";
      const icon = (a.mime || "").startsWith("image/") ? "🖼" : "📄";
      chip.innerHTML = `${icon}<span class="attachName" title="${esc(a.path)}">${esc(a.name)}</span><button class="attachX" title="移除">✕</button>`;
      chip.querySelector(".attachX").onclick = () => { State.attachments.splice(i, 1); renderAttachBar(); };
      bar.appendChild(chip);
    });
  }

  // 插件通道：把文件加进聊天待发附件（renderAttachBar 在 bindEvents 作用域内，从这里暴露出去）
  window.__attachImage = (path, name, mime) => {
    if (!path) return { ok: false, error: "缺少 path" };
    State.attachments.push({
      ok: true, path,
      name: name || path.split("/").pop(),
      mime: mime || "image/jpeg",
    });
    renderAttachBar();
    return { ok: true, count: State.attachments.length };
  };

  async function pickAttach(kind) {
    $("attachModal").classList.add("hidden");
    const r = await Bridge.pickAttachment(kind, State.workspace + "/inbox");
    if (r && r.ok) {
      State.attachments.push(r);
      renderAttachBar();
      toast("已添加: " + r.name);
    } else if (r && r.error && r.error !== "已取消") {
      toast("添加失败: " + r.error);
    }
  }

  $("btnAttach").onclick = () => $("attachModal").classList.remove("hidden");
  $("btnAttachCancel").onclick = () => $("attachModal").classList.add("hidden");
  $("btnAttachImage").onclick = () => pickAttach("image");
  $("btnAttachFile").onclick = () => pickAttach("file");
  // 拍照：调起系统相机，拍完自动进待发附件（与相册选图同一条出口）
  $("btnAttachCamera").onclick = async () => {
    $("attachModal").classList.add("hidden");
    toast("正在调起相机…");
    const r = await Bridge.cameraTakePhoto("");
    if (r && r.ok) {
      State.attachments.push({ ok: true, path: r.path, name: r.name, mime: "image/jpeg", size: r.size });
      renderAttachBar();
      toast("已拍照: " + r.name);
    } else if (r && r.error && r.error !== "已取消") {
      toast("拍照失败: " + r.error);
    }
  };

  // ---------- 图片 → 视觉模型：统一收集 + 原生压缩 ----------
  // 旧路径靠 fsReadBase64 整读 + JS canvas 压缩，超 4MB 才压、压缩失败就静默丢弃整张图，
  // 结果退化成"只发路径文本"，模型自然看不见。现改为原生解码压缩，失败必须显式告知用户。

  const IMG_EXTS = { png: 1, jpg: 1, jpeg: 1, webp: 1, gif: 1, bmp: 1, heic: 1, heif: 1, avif: 1 };
  const IMG_TOTAL_BUDGET = 6 * 1024 * 1024; // 多图 base64 总预算，超了统一再降一档

  /** 是否图片（mime 优先，扩展名兜底；相册内容源常不返回 mime） */
  function isImageName(name, mime) {
    if ((mime || "").toLowerCase().startsWith("image/")) return true;
    return !!IMG_EXTS[((name || "").split(".").pop() || "").toLowerCase()];
  }

  /** 从输入文本里识别图片引用（用户常直接贴地址）：工作区/共享存储绝对路径 + http(s) 图片链接 */
  function extractImageRefs(text) {
    const out = [];
    const ws = State.workspace || "";
    const re = /(https?:\/\/[^\s"'）)】\]]+|\/[^\s"'）)】\]]+)/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      const raw = m[1].replace(/[，。、；,.;：:]+$/, "");
      if (/^https?:\/\//i.test(raw)) {
        if (/\.(png|jpe?g|webp|gif|bmp|heic|heif|avif)(\?|#|$)/i.test(raw)) {
          out.push({ kind: "url", url: raw, name: raw.split("/").pop().split("?")[0] });
        }
        continue;
      }
      if (!/\.(png|jpe?g|webp|gif|bmp|heic|heif|avif)$/i.test(raw)) continue;
      // 只认明确的绝对路径，避免把正文里随手写的相对文件名误当附件
      const abs = /^\/(sdcard|storage)\//.test(raw) || (ws && raw.startsWith(ws));
      if (!abs) continue;
      out.push({ kind: "path", path: raw, name: raw.split("/").pop() });
    }
    return out;
  }

  /** 单个本地图片 → dataUrl（原生解码 + EXIF 旋转 + 缩放到长边 maxEdge + JPEG 压缩） */
  function fileToDataUrl(path, maxEdge, quality) {
    try {
      const r = Bridge.imageToDataUrl(path, maxEdge, quality);
      if (!r || !r.ok || !r.dataUrl) return { ok: false, error: (r && r.error) || "解码失败" };
      return { ok: true, dataUrl: r.dataUrl, bytes: r.bytes || 0, width: r.width, height: r.height };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }

  /** 收集本轮要发给模型的图片：待发附件 + 文本里贴的路径/链接，去重 */
  async function collectImages(text) {
    const cands = [], seen = new Set();
    for (const a of State.attachments) {
      if (!isImageName(a.name, a.mime)) continue;
      const k = "p:" + a.path;
      if (seen.has(k)) continue;
      seen.add(k);
      cands.push({ kind: "path", path: a.path, name: a.name });
    }
    for (const r of extractImageRefs(text)) {
      const k = (r.kind === "url" ? "u:" : "p:") + (r.url || r.path);
      if (seen.has(k)) continue;
      seen.add(k);
      cands.push(r);
    }
    const images = [], errors = [];
    for (const c of cands) {
      if (c.kind === "url") { images.push({ name: c.name, dataUrl: c.url }); continue; } // 远程图直接用 URL，不下载
      let r = fileToDataUrl(c.path, 1568, 82);
      if (r.ok && r.bytes > 900 * 1024) r = fileToDataUrl(c.path, 1024, 72); // 单图偏大再降一档
      if (!r.ok) { errors.push(c.name + "：" + r.error); continue; }
      images.push({ name: c.name, path: c.path, bytes: r.bytes, dataUrl: r.dataUrl });
    }
    // 多图总量保护
    if (images.reduce((s, im) => s + im.dataUrl.length, 0) > IMG_TOTAL_BUDGET) {
      for (const im of images) {
        if (!im.path) continue;
        const r = fileToDataUrl(im.path, 1024, 68);
        if (r.ok) { im.dataUrl = r.dataUrl; im.bytes = r.bytes; }
      }
    }
    return { images, errors };
  }

  /**
   * 组装一条待发消息：收集附件/图片、把附件路径写进正文、补上挂起的圈选截图。
   * 抽出来是因为「正常发送」和「运行中排队」必须走同一套规则——
   * 少抽一处就会留下"排队的消息没有附件"这种只在一半路径上出现的 bug。
   * 返回 {text, images}；没有内容返回 null（由调用方决定抖动还是提示）。
   */
  async function buildOutgoingMessage() {
    let text = $("chatInput").value.trim();
    if (!text && !State.attachments.length) return null;
    let images = null;
    const mayHaveImage = State.attachments.length ||
      /\.(png|jpe?g|webp|gif|bmp|heic|heif|avif)(\?|#|\s|$)/i.test(text);
    if (mayHaveImage) {
      const { images: imgs, errors } = await collectImages(text);
      // 附件路径始终留在文本里：模型即使无视觉能力，也能用 fs_read/shell 自己再读
      const list = State.attachments.map(a => `[附件] ${a.name} → ${a.path}`).join("\n");
      if (list) text = (text ? text + "\n" : "用户添加了附件：\n") + list;
      State.attachments = [];
      renderAttachBar();
      if (imgs.length) {
        images = imgs;
        const kb = Math.round(imgs.reduce((s, im) => s + im.dataUrl.length, 0) / 1024);
        text += `\n[本次已随消息直传 ${imgs.length} 张图片（压缩后约 ${kb} KB）：${imgs.map(im => im.name).join("、")}]`;
        if (!getApiConfig().vision) {
          addMsg("assistant", "⚠️ 当前模型未标记为「支持图片输入」。图片已按多模态格式发送，但纯文本模型看不到它。若该模型其实有视觉能力，请到设置页勾选并点「测试视觉能力」。", "error");
        }
      }
      // 失败绝不静默：明确告诉用户哪张没发出去、为什么
      if (errors.length) {
        addMsg("assistant", "⚠️ 以下图片未能作为图片直传，仅以路径文本给出：\n" + errors.map(e => "- " + e).join("\n"), "error");
      }
    }
    // 圈选截图挂起区：任务运行中收到的圈选截图，在这里补上（否则那条截图就丢了）
    if (pendingSpecImages && pendingSpecImages.length) {
      images = (images || []).concat(pendingSpecImages);
      pendingSpecImages = null;
    }
    if (!text) return null;
    return { text, images };
  }

  /** 运行中按 ⏎：排队而不是中断（0.42.0）。空输入给引导，不默默停任务 */
  async function queueCurrentMessage() {
    const msg = await buildOutgoingMessage();
    if (!msg) {
      const row = $("chatInputRow");
      row.classList.remove("shake"); void row.offsetWidth; row.classList.add("shake");
      toast("任务运行中 · 输入内容按 ⏎ 排队发送；点「停止」才会中断任务");
      return;
    }
    if (State.sendQueue.length >= SEND_QUEUE_MAX) {
      toast(`队列已满（${SEND_QUEUE_MAX} 条），先移除几条再排`);
      return;
    }
    State.sendQueue.push({ text: msg.text, images: msg.images || null, at: Date.now() });
    $("chatInput").value = "";
    renderSendQueue();
    saveChat();
    toast(`已排队（第 ${State.sendQueue.length} 条）· 本轮结束后自动发送`);
  }

  /**
   * 引导开 + 运行中按 ⏎：中断当前任务，立刻把这条发出去（0.45.0）。
   *
   * 不能在这里直接 `agentLoop()`——此刻上一轮还在收尾（写回执、存档），
   * 两边会抢同一个会话。所以先把消息挂到 `State.guidePending`，
   * 由 agentLoop 的 `finally` 接手起跑；那一轮的 finally 里会优先它、其次才轮到排队的。
   */
  async function immediateGuide() {
    const msg = await buildOutgoingMessage();
    if (!msg) {
      const row = $("chatInputRow");
      row.classList.remove("shake"); void row.offsetWidth; row.classList.add("shake");
      toast("引导开：输入内容按 ⏎ 立即发送；点「停止」才中断任务");
      return;
    }
    $("chatInput").value = "";
    if (!State.agentRunning) { agentLoop(msg.text, msg.images); return; }
    State.guidePending = { text: msg.text, images: msg.images || null };
    saveChat();
    toast("⚡ 已打断当前任务，改发你这条");
    abortAgent();
  }

  // 聊天发送（优先级：待回答的计划审批 > 待回答的 AI 提问 > 新任务）
  $("btnSend").onclick = async () => {
    // 运行中该键已切成「停止」：点它 = 中断任务（UX 改造 P1-1）。
    // 排队走的是 ⏎ 键路径（见下面的 keydown），按钮语义保持"所见即所得"。
    if ($("btnSend").classList.contains("asStop")) { abortAgent(); return; }
    const msg = await buildOutgoingMessage();
    if (!msg) {
      const row = $("chatInputRow");
      row.classList.remove("shake"); void row.offsetWidth; row.classList.add("shake");
      toast("先输入点内容（或添加附件）再发送");
      return;
    }
    const { text, images } = msg;
    if (pendingPlan) {
      $("chatInput").value = "";
      pendingPlan.resolve("用户对计划提出修改意见：" + text + "。请修订后再次 present_plan。");
      return;
    }
    if (pendingAsk) {
      $("chatInput").value = "";
      pendingAsk.resolve("用户回答：" + text);
      return;
    }
    if (State.agentRunning) return;
    $("chatInput").value = "";
    agentLoop(text, images);
  };
  $("btnStopAgent").onclick = abortAgent;

  // Plan / Act 模式切换条
  initPlanModeBar();

  // 多会话
  $("btnNewChat").onclick = newChat;
  $("btnChatList").onclick = openChatList;
  $("btnCloseChatList").onclick = () => $("chatListModal").classList.add("hidden");

  // 终端
  $("btnAddTerm").onclick = () => addTerminal(true);
  $("termInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      const cmd = $("termInput").value.trim();
      if (!cmd) return;
      $("termInput").value = "";
      const t = activeTerm();
      if (!t) return;
      if (cmd.startsWith("cd ")) {
        const target = cmd.slice(3).trim();
        const newCwd = target.startsWith("/") ? target : t.cwd + "/" + target;
        const r = Bridge.fsList(newCwd);
        if (r.ok) { t.cwd = newCwd; termPrint("$ " + cmd, "cmd", t); }
        else termPrint("目录不存在: " + newCwd, "err", t);
      } else {
        runInTerminal(cmd, t);
      }
    }
  });

  // 预览：开关浏览器模块（有当前 html 文件则直接加载）
  $("btnPreview").onclick = () => {
    if (ModuleBus.isOpen("browser")) {
      ModuleBus.close("browser");
      return;
    }
    const p = State.currentFile;
    const ext = p ? p.split(".").pop().toLowerCase() : "";
    if (p && (ext === "html" || ext === "htm")) openInWebPanel("file://" + p);
    else { ModuleBus.open("browser"); State.webOpen = true; AndroidBridge.webOpen("about:blank"); scheduleDockSync(); }
  };

  // 指点修改开关（🎯 点选）：武装后原生向预览页注入 picker（焦点球+输入卡），翻页自动重注
  $("btnPointPick").onclick = () => {
    if (!State.webOpen) { toast("先打开浏览器预览一个页面，再开启指点修改"); return; }
    if (State.regionArmed) { toast("圈选模式已开启，请先关闭圈选"); return; }
    State.pickArmed = !State.pickArmed;
    try { AndroidBridge.webPickArm(String(State.pickArmed)); } catch (e) {}
    syncPickBtn();
    toast(State.pickArmed ? "点选模式已开启：点页面任意元素，描述你想要的修改" : "点选模式已关闭");
  };

  // 圈选修改开关（⬜ 圈选）：武装后原生向预览页注入 region-picker，翻页自动重注
  $("btnRegionPick").onclick = () => {
    if (!State.webOpen) { toast("先打开浏览器预览一个页面，再开启圈选修改"); return; }
    if (State.pickArmed) { toast("点选模式已开启，请先关闭点选"); return; }
    State.regionArmed = !State.regionArmed;
    try { AndroidBridge.webRegionArm(String(State.regionArmed)); } catch (e) {}
    syncPickBtn();
    toast(State.regionArmed ? "圈选模式已开启：框选页面任意区域，选择修改或添加" : "圈选模式已关闭");
  };

  // 设置
  $("btnSettings").onclick = () => {
    // 每个分区独立容错：任何一块读取失败都不影响设置弹窗打开
    // （技能 / MCP 管理区已移到 ☰ 菜单里，不在这里渲染）
    try { refreshPkgStatus(); } catch (e) { console.warn("pkg", e); }
    try { refreshAllFilesBtn(); } catch (e) { console.warn("allfiles", e); }
    try { renderHwPerms(); } catch (e) { console.warn("hwperm", e); }
    try { renderUsbDevices(); } catch (e) { console.warn("usb", e); }
    try { renderStlinkBox(); } catch (e) { console.warn("stlink", e); }
    try { relocateAcctSection(); } catch (e) {} // 接入方式区搬进「接入与模型」分区
    $("settingsModal").classList.remove("hidden");
  };

  // 硬件权限列表：摄像头/麦克风/定位/蓝牙/身体传感器按需申请；NFC/振动/防休眠为普通权限恒可用
  function renderHwPerms() {
    const box = $("hwPermList");
    if (!box) return;
    const groups = [
      ["camera", "📷 摄像头"], ["mic", "🎤 麦克风"], ["location", "📍 定位"],
      ["bluetooth", "📶 蓝牙"], ["body", "🏃 身体传感器"], ["nfc", "💳 NFC / 振动 / 防休眠"],
    ];
    let st = {};
    try { st = JSON.parse(AndroidBridge.hardwarePermStatus()); } catch (e) {}
    box.innerHTML = "";
    groups.forEach(([key, label]) => {
      const granted = st[key] !== false;   // nfc 等桥接恒 true；读取失败时按已授权显示避免误导
      const row = document.createElement("div");
      row.style.cssText = "display:flex;justify-content:space-between;align-items:center;margin:4px 0;";
      const name = document.createElement("span");
      name.textContent = label;
      let right;
      if (granted) {
        right = document.createElement("span");
        right.textContent = "✓ 已授权";
        right.style.color = "var(--c-ok)";
      } else {
        right = document.createElement("button");
        right.textContent = "开启";
        right.onclick = () => {
          try { AndroidBridge.requestHardwarePerm(key); } catch (e) {}
          setTimeout(renderHwPerms, 1500);   // 系统授权弹窗关闭后刷新状态
        };
      }
      row.appendChild(name);
      row.appendChild(right);
      box.appendChild(row);
    });
  }

  // USB 烧录器列表：枚举已连接设备 → 授权（系统弹框）→ 打开（fd 注入终端环境变量）
  // 打开后 shell 内经 $VCI_USB_DEV（/proc/self/fd/<fd>）访问设备，openocd/stm32flash 直接用
  let usbOpenedFd = -1;        // 当前已打开的设备 fd（-1 = 无）
  let usbOpenedDevice = "";    // 已打开设备的系统名（用于掉电检测）
  async function renderUsbDevices() {
    const box = $("usbDevList");
    if (!box) return;
    box.innerHTML = "";
    let res;
    try { res = Bridge.usbList(); } catch (e) { res = { ok: false, error: String(e) }; }
    if (!res.ok) {
      box.innerHTML = `<div style="font-size:12px;color:var(--c-danger);">USB 枚举失败：${res.error || "未知错误"}</div>`;
      return;
    }
    const devs = res.devices || [];
    // 已打开的设备被拔掉 → fd 已失效，本地状态复位（内核侧连接已随断开销毁）
    if (usbOpenedFd >= 0 && !devs.some((d) => d.name === usbOpenedDevice)) {
      usbOpenedFd = -1;
      usbOpenedDevice = "";
    }
    if (devs.length === 0) {
      box.innerHTML = `<div style="font-size:12px;color:var(--c-text-dim);">未检测到 USB 设备（插上 ST-Link / USB-TTL 后重开设置页）</div>`;
      return;
    }
    devs.forEach((d) => {
      const row = document.createElement("div");
      row.style.cssText = "display:flex;justify-content:space-between;align-items:center;margin:4px 0;gap:8px;";
      const name = document.createElement("span");
      name.style.cssText = "font-size:12px;flex:1;overflow:hidden;text-overflow:ellipsis;";
      const label = d.product || d.name;
      name.textContent = `${label}（${d.vid}:${d.pid}）`;
      name.title = `${d.name} vid=${d.vid} pid=${d.pid} ${d.manufacturer || ""}`;
      const right = document.createElement("span");
      right.style.cssText = "display:flex;gap:6px;align-items:center;flex-shrink:0;";
      if (usbOpenedFd >= 0 && d.name === usbOpenedDevice) {
        // 当前已打开的设备：显示状态 + 断开按钮（同一时刻只暴露一个 fd 给终端）
        right.innerHTML = `<span style="color:var(--c-ok);font-size:12px;">✓ 已打开 fd=${usbOpenedFd}</span>`;
        const btnClose = document.createElement("button");
        btnClose.textContent = "断开";
        btnClose.onclick = () => {
          try { Bridge.usbClose(usbOpenedFd); } catch (e) {}
          usbOpenedFd = -1;
          usbOpenedDevice = "";
          toast("已断开，终端新会话将不再携带 VCI_USB_DEV");
          renderUsbDevices();
        };
        right.appendChild(btnClose);
      } else if (!d.permitted) {
        const btnPerm = document.createElement("button");
        btnPerm.textContent = "授权";
        btnPerm.onclick = async () => {
          const r = await Bridge.usbRequestPerm(d.name);
          if (r && r.granted) {
            toast("USB 授权成功 ✓");
          } else {
            toast("授权失败：" + ((r && r.error) || "用户拒绝"));
          }
          renderUsbDevices();
        };
        right.appendChild(btnPerm);
      } else if (usbOpenedFd < 0) {
        right.innerHTML = `<span style="color:var(--c-ok);font-size:12px;">✓ 已授权</span>`;
        const btnOpen = document.createElement("button");
        btnOpen.textContent = "打开";
        btnOpen.onclick = () => {
          const r = Bridge.usbOpen(d.name);
          if (r.ok) {
            usbOpenedFd = r.fd;
            usbOpenedDevice = d.name;
            toast(`已打开 fd=${r.fd}，终端新会话可用 $VCI_USB_DEV`);
          } else {
            toast("打开失败：" + (r.error || ""));
          }
          renderUsbDevices();
        };
        right.appendChild(btnOpen);
      } else {
        // 另一台设备已打开：提示先断开
        right.innerHTML = `<span style="color:var(--c-text-dim);font-size:12px;">先断开已打开的设备</span>`;
      }
      row.appendChild(name);
      row.appendChild(right);
      box.appendChild(row);
    });
  }

  // 「所有文件访问」按钮状态刷新 + 点击跳系统授权页
  function refreshAllFilesBtn() {
    const btn = $("btnAllFilesAccess");
    if (!btn) return;
    if (Bridge.hasAllFilesAccess()) {
      btn.textContent = "📂 所有文件访问：✓ 已授权";
      btn.style.color = "var(--c-ok)";
    } else {
      btn.textContent = "📂 所有文件访问：✗ 未授权（点击去开启）";
      btn.style.color = "var(--c-danger)";
    }
  }
  $("btnAllFilesAccess").onclick = () => {
    if (Bridge.hasAllFilesAccess()) {
      toast("已拥有所有文件访问权限 ✓");
      return;
    }
    AndroidBridge.requestAllFilesAccess();
    toast("在系统页面为 VCI 工作台打开「所有文件访问」开关，然后返回");
    // 用户从系统页返回后，visibilitychange/focus 会触发 checkEnvironment；这里延时再刷按钮
    setTimeout(refreshAllFilesBtn, 3000);
  };

  // 包管理状态卡 + proot 开关状态刷新
  async function refreshPkgStatus() {
    try {
      const s = JSON.parse(AndroidBridge.pkgManagerStatus());
      $("toggleProot").checked = !!s.proot_mode;
      try { $("toggleProotFakeRoot").checked = AndroidBridge.getProotFakeRoot() === "true"; } catch (e) {}
      const rows = [];
      rows.push(`包管理器：<b style="color:var(--c-ok)">vci-pkg</b>（apt 替代，默认走它）`);
      rows.push(`索引：${s.index_ready ? "✓ 已就绪" : "✗ 未下载（首次装包前在终端跑 pkg update）"}`);
      rows.push(`已装包：${s.installed_count} 个`);
      rows.push(`proot：${s.proot_mode ? `<b style="color:var(--c-warn)">已开启（实验）</b>` : "关闭"}${s.proot_installed ? "" : "（二进制未安装，开启时自动装）"}`);
      $("pkgStatusCard").innerHTML = rows.join("<br>");
    } catch (e) {
      $("pkgStatusCard").textContent = "状态读取失败: " + e.message;
    }
  }

  // proot 伪装 root：默认关（apt/dpkg 拒绝以 root 运行，开着就没法用 apt 生态）
  $("toggleProotFakeRoot").onchange = (ev) => {
    try { AndroidBridge.setProotFakeRoot(ev.target.checked ? "true" : "false"); } catch (e) {}
    toast(ev.target.checked
      ? "已开启 proot 伪装 root：apt/dpkg 将不可用（下一条命令生效）"
      : "已关闭伪装 root：apt/dpkg 恢复正常（下一条命令生效）");
    refreshPkgStatus();
  };

  // proot 实验开关：开启时若 proot 未安装，先通过 vci-pkg 安装（自动带依赖 libtalloc）
  $("toggleProot").onchange = async (ev) => {
    const wantOn = ev.target.checked;
    if (!wantOn) {
      AndroidBridge.setProotMode("false");
      toast("已关闭 proot 实验模式，回到 vci-pkg 直连");
      refreshPkgStatus();
      return;
    }
    // 开启前检查终端环境
    let ts;
    try { ts = JSON.parse(AndroidBridge.terminalStatus()); } catch (e) { ts = { installed: false }; }
    if (!ts.installed) {
      ev.target.checked = false;
      toast("终端环境未安装，请先点「安装终端环境」");
      return;
    }
    $("settingsMsg").textContent = "正在安装 proot（vci-pkg，含依赖）…";
    $("settingsMsg").style.color = "var(--c-warn)";
    try {
      const cmd = "command -v proot >/dev/null 2>&1 && echo PROOT_OK || { " +
        "[ -s \"$PREFIX/var/vci-pkg/Packages\" ] || vci-pkg update; " +
        "vci-pkg install proot && command -v proot >/dev/null 2>&1 && echo PROOT_OK; }";
      const r = await Bridge.shellRun(State.workspace, cmd, 300);
      if (r.exit === 0 && (r.stdout || "").includes("PROOT_OK")) {
        AndroidBridge.setProotMode("true");
        // 实跑探针验证：proot 若在本机启动即崩溃，原生会自动把开关关回去；
        // 这里立刻复测并回读真实状态，保证滑块显示 = 实际生效状态（不再出现"开了又像没开"）
        $("settingsMsg").textContent = "正在实测 proot 可用性…";
        await Bridge.shellRun(State.workspace, "echo proot_probe", 30);
        const realOn = AndroidBridge.getProotMode() === "true";
        ev.target.checked = realOn;
        if (realOn) {
          $("settingsMsg").textContent = "✓ proot 模式已开启并实测可用：apt/dpkg 可用（实验性，异常请随时关闭）";
          $("settingsMsg").style.color = "var(--c-ok)";
        } else {
          $("settingsMsg").textContent = "✗ proot 在本机启动即崩溃，已自动保持关闭（仍走 vci-pkg 直连，不受影响）";
          $("settingsMsg").style.color = "var(--c-danger)";
        }
      } else {
        ev.target.checked = false;
        AndroidBridge.setProotMode("false");
        $("settingsMsg").textContent = "✗ proot 安装失败，已保持关闭。输出: " + ((r.stdout || r.stderr || "").slice(-200));
        $("settingsMsg").style.color = "var(--c-danger)";
      }
    } catch (e) {
      ev.target.checked = false;
      AndroidBridge.setProotMode("false");
      $("settingsMsg").textContent = "✗ 安装异常: " + e.message;
      $("settingsMsg").style.color = "var(--c-danger)";
    }
    refreshPkgStatus();
  };
  $("btnCloseSettings").onclick = () => $("settingsModal").classList.add("hidden");
  // 点背板关闭（P1-2 补齐关闭手势；配置改动经 saveLiveCfgFromForm 实时生效，关闭不丢）
  $("settingsModal").onclick = (e) => {
    if (e.target === $("settingsModal")) $("btnCloseSettings").click();
  };
  $("btnSaveSettings").onclick = () => {
    saveLiveCfgFromForm();
    // 存档：同名覆盖，新名追加
    const cur = readCfgForm();
    const name = cfgSlotName(cur);
    const slots = loadCfgSlots();
    const idx = slots.findIndex(s => s.name === name);
    const slot = Object.assign({ name }, cur);
    if (idx >= 0) slots[idx] = slot; else slots.push(slot);
    saveCfgSlots(slots);
    refreshCfgSlotSelect();
    $("settingsMsg").textContent = "已保存 ✓（配置已存档：" + name + "）";
    $("settingsMsg").style.color = "var(--c-ok)";
  };
  // 顶栏 🎨 色盘：点按钮开合；点面板外或按 Esc 关闭（面板内操作、取色器进行中都不关）
  $("btnTheme").onclick = (e) => { e.stopPropagation(); toggleThemePalette(); };
  document.addEventListener("click", (e) => {
    const box = $("themePalette");
    if (!box || box.classList.contains("hidden")) return;
    if (box.contains(e.target) || e.target === $("btnTheme")) return;
    if (box.contains(document.activeElement)) return; // 正在用取色器/输入：别把面板关掉
    closeThemePalette();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    closeThemePalette();
    closeCachePanel();
    closeSendModeMenu();
    closeColorWheel();
    closeAppSelect();
    // 设置页与 ?气泡也吃 Esc（P1-2：补齐最常用的关闭手势）
    const tipEl = $("tipBubble");
    if (tipEl && !tipEl.classList.contains("hidden")) { tipEl.classList.add("hidden"); return; }
    const sm = $("settingsModal");
    if (sm && !sm.classList.contains("hidden")) $("btnCloseSettings").click();
  });

  // 缓存命中率：📊 展开整体明细
  $("btnCacheInfo").onclick = (e) => {
    e.stopPropagation();
    if ($("cachePanel").classList.contains("hidden")) openCachePanel(); else closeCachePanel();
  };
  // 发送方式：⏎ 菜单
  $("btnSendMode").onclick = (e) => { e.stopPropagation(); toggleSendModeMenu(); };
  // 输入框按键发送（方式由上面的菜单决定；无按键模式则不会命中这里）
  $("chatInput").addEventListener("keydown", (e) => {
    if (!shouldSendOnKey(e)) return;
    e.preventDefault();
    // 任务运行中：⏎ 走哪条路由**引导开关**决定（0.45.0）——
    //   亮 = 立即发（打断当前任务）；灭 = 排队等本轮结束（0.42.0 起的行为，默认）。
    // 计划审批 / AI 提问挂起时仍走原路——那时 ⏎ 是「回答」，不是「新任务」。
    if (State.agentRunning && !pendingAsk && !pendingPlan) {
      if (sendRoute(true, State.guideNow) === "guide") immediateGuide();
      else queueCurrentMessage();
      return;
    }
    $("btnSend").click();
  });
  // 回到底部按钮（P2-1）：贴底自动隐藏，翻历史时浮出
  const jumpBtn = $("chatJump");
  if (jumpBtn) {
    $("chatLog").addEventListener("scroll", syncChatJump, { passive: true });
    jumpBtn.onclick = () => {
      const log = $("chatLog");
      log.scrollTop = log.scrollHeight;
      syncChatJump();
    };
  }
  // 计划挂起 chip：点击跳到计划卡（P2-1）
  const planChip = $("planChip");
  if (planChip) {
    planChip.onclick = () => {
      const cards = document.querySelectorAll("#chatLog .planCard");
      const last = cards[cards.length - 1];
      if (last) last.scrollIntoView({ block: "center", behavior: "smooth" });
    };
  }
  // 点面板外关闭（面板内操作 / 取色器进行中不关，重复上面色盘的处理）
  document.addEventListener("click", (e) => {
    [["cachePanel", "btnCacheInfo"], ["sendModeMenu", "btnSendMode"], ["skillsPanel", null], ["mcpPanel", null]].forEach(([pid, bid]) => {
      const box = $(pid);
      if (!box || box.classList.contains("hidden")) return;
      if (box.contains(e.target) || e.target === $(bid)) return;
      if (box.contains(document.activeElement)) return;
      box.classList.add("hidden");
    });
    // 取色圆盘：点圆盘/滑条/色块/输入框都算"盘内"，只有点外面才关
    const cw = $("colorWheel");
    if (cw && !cw.classList.contains("hidden") && !cw.contains(e.target)) {
      const onChip = e.target && e.target.classList && e.target.classList.contains("cwChip");
      if (!onChip) closeColorWheel();
    }
    // 自绘下拉：点菜单外关闭（点触发按钮由它自己的 stopPropagation 处理）
    const sm = $("appSelectMenu");
    if (sm && !sm.classList.contains("hidden") && !sm.contains(e.target)) closeAppSelect();
  });
  // ---- 自绘取色圆盘 ----
  const cwCv = $("cwCanvas");
  if (cwCv) {
    const fromEvent = (e) => {
      const r = cwCv.getBoundingClientRect();
      const x = (e.clientX - r.left) * (cwCv.width / r.width);
      const y = (e.clientY - r.top) * (cwCv.height / r.height);
      const c = cwCv.width / 2, R = cwCv.width / 2 - 2;
      const dx = x - c, dy = y - c;
      let h = Math.atan2(dy, dx) * 180 / Math.PI;
      if (h < 0) h += 360;
      cwH = h;
      cwS = Math.min(1, Math.hypot(dx, dy) / R);
      cwRender();
      cwSyncUI();
    };
    cwCv.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      cwDragging = true;
      try { cwCv.setPointerCapture(e.pointerId); } catch (err) {}
      fromEvent(e);
    });
    cwCv.addEventListener("pointermove", (e) => { if (cwDragging) fromEvent(e); });
    cwCv.addEventListener("pointerup", () => { cwDragging = false; });
    cwCv.addEventListener("pointercancel", () => { cwDragging = false; });
  }
  $("cwVal").addEventListener("input", () => {
    cwV = Math.max(0, Math.min(1, parseInt($("cwVal").value, 10) / 100));
    cwRender();
    cwSyncUI();
  });
  $("cwHex").addEventListener("input", () => {
    const h = normalizeHex($("cwHex").value);
    if (!h) return;
    cwSetFromHex(h);
    cwRender();
    $("cwPreview").style.background = h;
    $("cwVal").style.background = `linear-gradient(90deg,#000,${hsvToHex(cwH, cwS, 1)})`;
  });
  $("cwCancel").onclick = (e) => { e.stopPropagation(); closeColorWheel(); };
  $("cwOk").onclick = (e) => {
    e.stopPropagation();
    const hex = cwColor();
    const cb = cwOnPick;
    closeColorWheel();
    if (cb) cb(hex);
  };

  // ---- 三个原生 select 换成自绘下拉（原生 select 仅作数据源，视觉隐藏） ----
  ["projectSelect", "cfgSavedSelect", "presetSelect", "cfgToolApproval", "cfgThinkMode"].forEach(id => {
    try { enhanceSelect($(id)); } catch (e) {}
  });

  $("btnVisionTest").onclick = () => visionSelfTest();
  $("btnTestConn").onclick = async () => {
    $("btnSaveSettings").click();
    $("settingsMsg").textContent = "测试中…";
    $("settingsMsg").style.color = "var(--c-warn)";
    try {
      const msg = await callLLM([{ role: "user", content: "回复「连接成功」四个字即可" }]);
      $("settingsMsg").textContent = "✓ " + (msg.content || "连接成功");
      $("settingsMsg").style.color = "var(--c-ok)";
    } catch (e) {
      $("settingsMsg").textContent = "✗ " + e.message;
      $("settingsMsg").style.color = "var(--c-danger)";
    }
  };

  // 终端环境诊断：检查安装状态并实跑一条命令
  $("btnDiag").onclick = async () => {
    $("settingsModal").classList.add("hidden");
    addMsg("assistant", "🔍 开始诊断终端环境…");
    let ts;
    try { ts = JSON.parse(AndroidBridge.terminalStatus()); } catch (e) {
      addMsg("assistant", "❌ 状态读取失败: " + e.message, "error");
      return;
    }
    if (!ts.installed) {
      addMsg("assistant", "❌ 终端环境未安装。点顶部黄色提示条中的「立即安装」（内置离线包，无需联网）。", "error");
      return;
    }
    addMsg("assistant", `✓ 环境已安装（${ts.prefix}）\n→ 执行测试命令（15 秒）…`);
    try {
      const r = await Bridge.shellRun(State.workspace, "echo __vci_diag_ok__ && uname -a && which python node git 2>/dev/null; echo done", 15);
      if (r.exit === 0 && (r.stdout || "").includes("__vci_diag_ok__")) {
        addMsg("assistant", "✅ 终端环境完全正常！\n" + r.stdout + "\n提示：python/node/git 若未列出，在终端执行 pkg install python nodejs git 即可。");
      } else {
        addMsg("assistant", `❌ 命令执行失败，退出码 ${r.exit}\n${r.stderr || ""}${r.stdout ? "\n输出:\n" + r.stdout : ""}`, "error");
      }
    } catch (e) {
      addMsg("assistant", "❌ 诊断异常: " + e.message, "error");
    }
  };
  $("btnTermuxSettings").onclick = () => {
    AndroidBridge.openAppSettings("self");
    toast("在打开的页面中检查：存储权限 / 电池策略-无限制");
  };

  // 垃圾文件清理：扫描 → 确认卡片 → 执行
  $("btnCleanJunk").onclick = async () => {
    $("settingsModal").classList.add("hidden");
    addMsg("assistant", "🧹 正在扫描垃圾文件…");
    try {
      // 扫描：.vci-jobs 老目录、build/ 中间产物、项目内大下载物、根目录松散文件（toybox 兼容写法）
      const r = await Bridge.shellRun(State.rootWorkspace,
        "# 1) .vci-jobs 老目录（保留最近 30 个，其余算垃圾）\n" +
        "OLD_JOBS=$(ls -1dt .vci-jobs/*/ 2>/dev/null | tail -n +31 | wc -l)\n" +
        "# 2) build/ 中间产物（.class/.o 文件 + classes/dex 目录）\n" +
        "BUILD_TRASH=$(( $(find ./*/build -maxdepth 3 \\( -name '*.class' -o -name '*.o' \\) 2>/dev/null | wc -l) + $(find ./*/build -maxdepth 2 -type d \\( -name classes -o -name dex \\) 2>/dev/null | wc -l) ))\n" +
        "# 3) 项目内 >1MB 非源码文件（按规则视为垃圾）\n" +
        "LARGE_FILES=$(find . -maxdepth 3 -type f -size +1M \\( -name '*.deb' -o -name 'data.tar*' -o -name 'packages.txt' -o -name 'sdkindex.xml' -o -name '*.idsig' \\) 2>/dev/null | wc -l)\n" +
        "# 4) 根目录松散文件\n" +
        "ROOT_LOOSE=$(find . -maxdepth 1 -type f \\( -name 'index.html' -o -name 'serve.sh' -o -name 'server.log' \\) 2>/dev/null | wc -l)\n" +
        "echo OLD_JOBS=${OLD_JOBS:-0}\n" +
        "echo BUILD_TRASH=${BUILD_TRASH:-0}\n" +
        "echo LARGE_FILES=${LARGE_FILES:-0}\n" +
        "echo ROOT_LOOSE=${ROOT_LOOSE:-0}", 15);
      const lines = (r.stdout || "").split("\n").filter(Boolean);
      const pick = (k) => {
        const l = lines.find(x => x.startsWith(k + "="));
        return l ? parseInt(l.split("=")[1] || "0") : 0;
      };
      const jobs = pick("OLD_JOBS"), build = pick("BUILD_TRASH"), large = pick("LARGE_FILES"), loose = pick("ROOT_LOOSE");
      const total = jobs + build + large + loose;
      if (total === 0) {
        addMsg("assistant", "✅ 工作区很干净，没有找到需要清理的垃圾文件。");
        return;
      }

      // 展示确认卡片（Markdown 渲染）
      const plan =
        `## 🧹 垃圾文件扫描结果\n\n` +
        `共发现 **${total}** 处垃圾：\n\n` +
        `- .vci-jobs 老目录（>30 个）：${jobs} 个\n` +
        `- build/ 中间产物（.class/.o 等）：${build} 个\n` +
        `- 项目内 >1MB 下载物（.deb/data.tar 等）：${large} 个\n` +
        `- 根目录松散文件（index.html/serve.sh 等）：${loose} 个\n\n` +
        `> ⚠️ 此操作不可撤销。只清理非源码/非必要产物。\n\n` +
        `点下方按钮确认执行清理：`;
      const card = addPlanCard(plan,
        async () => { // 确认清理
          addMsg("assistant", "🧹 开始清理…");
          try {
            const cr = await Bridge.shellRun(State.rootWorkspace,
              "# 1) 删 .vci-jobs 老目录（保留最近 30 个）\n" +
              "ls -1dt .vci-jobs/*/ 2>/dev/null | tail -n +31 | while read d; do rm -rf \"$d\"; done\n" +
              "# 2) 删 build/ 中间产物\n" +
              "find ./*/build -maxdepth 3 \\( -name '*.class' -o -name '*.o' \\) 2>/dev/null | while read f; do rm -f \"$f\"; done\n" +
              "find ./*/build -maxdepth 2 -type d \\( -name classes -o -name dex \\) 2>/dev/null | while read d; do rm -rf \"$d\"; done\n" +
              "# 3) 移动 >1MB 下载物到 _shared/dl/\n" +
              "mkdir -p _shared/dl\n" +
              "find . -maxdepth 3 -type f -size +1M \\( -name '*.deb' -o -name 'data.tar*' -o -name 'packages.txt' -o -name 'sdkindex.xml' -o -name '*.idsig' \\) 2>/dev/null | while read f; do mv -f \"$f\" _shared/dl/ 2>/dev/null; done\n" +
              "# 4) 移走根目录松散文件\n" +
              "mkdir -p _shared/loose\n" +
              "find . -maxdepth 1 -type f \\( -name 'index.html' -o -name 'serve.sh' -o -name 'server.log' \\) 2>/dev/null -exec mv -f {} _shared/loose/ \\;\n" +
              "echo 清理完成", 30);
            addMsg("assistant", "✅ **清理完成！**\n\n" + (cr.stdout || ""));
            refreshTreeSoon();
          } catch (e) {
            addMsg("assistant", "❌ 清理失败: " + e.message, "error");
          }
        },
        () => { // 取消
          addMsg("assistant", "🚫 已取消清理。");
        });
    } catch (e) {
      addMsg("assistant", "❌ 扫描失败: " + e.message, "error");
    }
  };

  // 超级岛诊断：逐项报告设备/协议/权限，并实发一条运行中→结束的通知验证全链路
  $("btnFocusDiag").onclick = () => {
    $("settingsModal").classList.add("hidden");
    let d;
    try { d = Bridge.focusDiagnose(); } catch (e) {
      addMsg("assistant", "❌ 诊断失败: " + e.message, "error");
      return;
    }
    if (!d.ok) { addMsg("assistant", "❌ 诊断失败: " + (d.error || "未知"), "error"); return; }
    addMsg("assistant",
      `🏝 **超级岛诊断报告**\n\n` +
      `- 设备：${d.manufacturer} ${d.model}${d.isXiaomi ? "（小米系）" : "（非小米）"}\n` +
      `- 焦点通知协议版本：**${d.protocolVersion}**（0=不支持，1-2=OS2，≥3=OS3 超级岛）\n` +
      `- 系统岛开关 persist.sys.feature.island：${d.islandFeatureProp ? "开" : "关/未知"}\n` +
      `- 焦点通知权限（canShowFocus）：${d.focusPermission ? "✅ 已授权" : "❌ 未授权"}\n` +
      `- 基础通知权限：${d.notifyPermission ? "✅ 已开启" : "❌ 未开启"}\n\n` +
      `**结论**：${d.verdict}`);
    // 实发一条测试通知：运行中 3 秒 → 自动变结束态，验证上岛全链路
    try {
      Bridge.focusStart("⚙️ VCI 测试任务", "超级岛链路验证中…");
      toast("已发出「运行中」测试通知，3 秒后变「结束」态，请观察顶部是否上岛");
      setTimeout(() => { try { Bridge.focusDone("✅ 测试完成", "若你看到了岛，说明链路通畅"); } catch (e) {} }, 3000);
    } catch (e) {}
  };

  // 通知权限设置页（安卓 13+ 若被拒可在此手动开启；含小米焦点通知入口）
  $("btnNotifSettings").onclick = () => {
    try {
      const intent = AndroidBridge.openAppSettings("self");
      toast("在打开的页面中点「通知管理/通知」→ 允许通知；小米设备再找「焦点通知/实时活动」开关");
    } catch (e) {}
  };

  $("btnInstallEnv2").onclick = () => {
    $("settingsModal").classList.add("hidden");
    installTerminalEnv();
  };
}

// ---------- 启动 ----------
window.addEventListener("load", async () => {
  State.rootWorkspace = Bridge.getWorkspaceRoot(); // 插件扫描依赖它，须最先确定
  applyTheme(getTheme());  // 主题先落地，避免启动瞬间闪一下默认深蓝
  initEditor();
  initSettings();
  initSettingsUX();
  syncSendModeBtn();       // 恢复上次的发送方式图标
  updateCacheMeter();      // 恢复累计的缓存命中率
  registerModules();       // 注册滑轨上的内置模块
  migrateLegacyModules();  // 旧 _modules/ → .vcip 自动迁移
  await Plugins.installBundled(); // 出厂插件（首次运行复制到 _plugins/）
  Plugins.scan();          // 扫描 _plugins/ 装载插件（须在 restore 之前）
  Skills.scan();           // 扫描 _skills/ 承接技能
  ModuleBus.restore();  // 恢复模块顺序/宽度/开关（含终端、输入区高度）
  initSplitters();     // 模块内部分隔条（轨上分隔条由总线生成）
  RailMap.init();      // 顶栏预览条交互
  ModDrag.init();      // 标题条长按拖拽换位
  injectWidthSliders(); // 标题条调宽摇杆
  bindEvents();

  // 恢复上次项目（根目录）
  State.rootWorkspace = Bridge.getWorkspaceRoot();
  // 旧版本迁移：vci.project（项目名）→ vci.projectPath（绝对路径）
  const legacy = localStorage.getItem("vci.project");
  if (legacy && !localStorage.getItem("vci.projectPath")) {
    localStorage.setItem("vci.projectPath", State.rootWorkspace + "/" + legacy);
    localStorage.removeItem("vci.project");
  }
  State.workspace = localStorage.getItem("vci.projectPath") || State.rootWorkspace;

  loadProjects();
  registerRoots(); // 先注册外部根（extraRoots 内存态），否则校验会把外部项目误判为无效
  // 项目可能已被外部删除，回退到根目录
  if (State.workspace !== State.rootWorkspace && !Bridge.fsList(State.workspace).ok) {
    State.workspace = State.rootWorkspace;
    localStorage.removeItem("vci.projectPath");
  }
  State.currentProject = (State.workspace === State.rootWorkspace) ? "" : State.workspace.substring(State.workspace.lastIndexOf("/") + 1);

  checkEnvironment();
  // 冷启动被 ST-Link 插入事件拉起：消费缓存的插入事件（JS 回调注册前错过的事件）
  try {
    const a = Bridge.popUsbAttached();
    if (a && a.name) onUsbAttached(a);
  } catch (e) { console.warn("popUsbAttached", e); }
  refreshProjectList();
  refreshTree();
  addTerminal(false); // 默认一个终端
  restoreSession(); // 恢复上次的会话
  loadChat(); // 载入会话；无历史则显示欢迎
  loadProjectContext(); // 加载项目背景（.vci/context.md / README.md 等）
  deliverTaskInbox(); // 收件箱式交付：告诉用户上次任务是中断了还是已完成（P4-⑫）
  // 更新检查延后几秒：别和冷启动的存档恢复/环境自检抢 IO 与网络（0.42.0）
  setTimeout(() => { checkForUpdate(); }, 5000);
});
