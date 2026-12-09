#!/usr/bin/env node
/**
 * 出包防呆（v0.32.2 · P0-②）
 *
 * 背景：发布 0.32.1 前后连着踩了两次人工环节的坑——
 *   ① 用户手机上装的是 debug 包，去装 release 报「签名不一致」，而 apk产出/ 里当时没有 0.32.0 的 debug 包；
 *   ② README 的「当前版本」在 0.32.0 发布时漏改，一直停在 0.31.0。
 * 两个都是"人靠眼睛核对"漏掉的，所以改成脚本核对。
 *
 * 用法：
 *   node tools/verify-apk.js <apk路径> [--expect-version 0.32.2] [--expect-code 99] [--expect-variant debug|release]
 *
 * 检查项分两类：
 *   必过（纯 Node，无外部依赖）：zip 完整性、关键条目存在、前端 JS 可编译、
 *                                Manifest 含包名/服务、版本串与文件名一致、变体与签名方一致
 *   工具辅助（找到 apksigner 才做）：签名证书 CN 必须与 debug/release 变体匹配
 *
 * 退出码：0=通过  1=有失败项
 */
"use strict";
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const vm = require("vm");
const { execFileSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const results = [];
function ok(name, detail) { results.push({ s: "PASS", name, detail }); }
function bad(name, detail) { results.push({ s: "FAIL", name, detail }); }
function skip(name, detail) { results.push({ s: "SKIP", name, detail }); }

// ---------- 参数 ----------
const argv = process.argv.slice(2);
const apkPath = argv.find(a => !a.startsWith("--"));
if (!apkPath) {
  console.error("用法: node tools/verify-apk.js <apk路径> [--expect-version x.y.z] [--expect-code N] [--expect-variant debug|release]");
  process.exit(1);
}
function opt(name, def) {
  const i = argv.indexOf("--" + name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
}
const expectVersion = opt("expect-version", null);
const expectCode = opt("expect-code", null);
const expectVariant = opt("expect-variant", null);

// ---------- 工具：读 APK（zip central directory 解析，够用即可） ----------
function readZipEntries(buf) {
  // 找 EOCD
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("不是合法 zip（找不到 EOCD）");
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const entries = [];
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) break;
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.toString("utf8", off + 46, off + 46 + nameLen);
    entries.push({ name, method, compSize, localOff });
    off += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function extractEntry(buf, entries, name) {
  const e = entries.find(x => x.name === name);
  if (!e) return null;
  const nameLen = buf.readUInt16LE(e.localOff + 26);
  const extraLen = buf.readUInt16LE(e.localOff + 28);
  const start = e.localOff + 30 + nameLen + extraLen;
  const raw = buf.subarray(start, start + e.compSize);
  if (e.method === 0) return raw;
  // method 8 = deflate，用 zlib
  const zlib = require("zlib");
  return zlib.inflateRawSync(raw);
}

// ---------- 开始 ----------
if (!fs.existsSync(apkPath)) { bad("APK 存在", "找不到文件: " + apkPath); report(); }
const buf = fs.readFileSync(apkPath);
const base = path.basename(apkPath);
const sha = crypto.createHash("sha256").update(buf).digest("hex");

// 1) 体积与哈希
if (buf.length > 5 * 1024 * 1024) ok("APK 体积", (buf.length / 1024 / 1024).toFixed(1) + " MB");
else bad("APK 体积", "仅 " + buf.length + " 字节，疑似构建不完整");
ok("SHA-256", sha.slice(0, 16) + "…（完整值见下）");
console.log("  sha256 = " + sha);

// 2) 文件名里的版本 / 变体 与内容一致性
//    注意：构建产物叫 app-release.apk，本身不带 vX.Y.Z；带版本的是归档名。
//    所以"文件名没版本"只在**归档名**场景下才算问题，build 输出交给 aapt2/Manifest 断言。
const mVer = base.match(/v(\d+\.\d+\.\d+)/);
const fileVer = mVer ? mVer[1] : null;
const isArchiveName = /VCI/i.test(base) || /工作台/.test(base);
const fileVariant = /-debug\.apk$/i.test(base) ? "debug" : (/release\.apk$/i.test(base) ? "release" : null);
if (fileVer) ok("文件名版本", fileVer);
else if (isArchiveName) bad("文件名版本", "归档名里没解析到 vX.Y.Z");
else skip("文件名版本", "构建产物名（app-release.apk）不带版本，改由 Manifest/aapt2 断言");
if (fileVariant) ok("文件名变体", fileVariant); else bad("文件名变体", "文件名应以 -debug.apk / -release.apk 结尾");
if (expectVariant && fileVariant && expectVariant !== fileVariant)
  bad("变体匹配", `期望 ${expectVariant}，文件名是 ${fileVariant}`);

// 3) zip 结构与关键条目
let entries = [];
try { entries = readZipEntries(buf); ok("ZIP 结构", entries.length + " 个条目"); }
catch (e) { bad("ZIP 结构", e.message); report(); }

const must = ["AndroidManifest.xml", "classes.dex", "assets/www/app.js", "assets/www/index.html"];
for (const m of must) {
  if (entries.some(e => e.name === m)) ok("条目存在", m);
  else bad("条目存在", "缺 " + m);
}

// 4) 前端 JS 必须能编译（混淆产物坏掉时这条能拦住）
try {
  const js = extractEntry(buf, entries, "assets/www/app.js").toString("utf8");
  new vm.Script(js, { filename: "app.js" });
  ok("前端 app.js 可编译", (js.length / 1024).toFixed(0) + " KB");
} catch (e) { bad("前端 app.js 可编译", e.message); }

// 5) Manifest（二进制 AXML）：包名 / 关键服务 / 版本串
//    注意 AXML 是 UTF-16 字符串池，必须按 UTF-16LE 搜；资源引用（@style/…）会编译成资源 ID，搜不到属正常。
try {
  const mf = extractEntry(buf, entries, "AndroidManifest.xml");
  const has = (s) => mf.includes(Buffer.from(s, "utf16le")) || mf.includes(Buffer.from(s, "utf8"));
  if (has("com.vci.mobileide")) ok("Manifest 包名", "com.vci.mobileide");
  else bad("Manifest 包名", "未找到 com.vci.mobileide");
  if (has("VciKeepAliveService")) ok("Manifest 保活服务", "已注册 VciKeepAliveService");
  else bad("Manifest 保活服务", "未注册（0.32.1+ 必须有，否则退后台会被杀）");
  if (has("FOREGROUND_SERVICE")) ok("Manifest 前台服务权限", "已声明");
  else bad("Manifest 前台服务权限", "缺 android.permission.FOREGROUND_SERVICE → startForeground 会抛 SecurityException");
  if (fileVer) {
    if (has(fileVer)) ok("Manifest 版本串", fileVer);
    else bad("Manifest 版本串", `包内找不到 ${fileVer}，可能是旧包改了名`);
  }
} catch (e) { bad("Manifest 解析", e.message); }

// 6) 变体 ↔ 签名方必须一致（这条就是"签名不一致装不上"的根）
function findApksigner() {
  const cands = [];
  const roots = [process.env.ANDROID_SDK_ROOT, process.env.ANDROID_HOME,
    path.join(ROOT, ".build-env", "sdk"), path.join(ROOT, "AAAbuildspace", "vci-build", "sdk")].filter(Boolean);
  for (const r of roots) {
    try {
      const bt = path.join(r, "build-tools");
      for (const d of fs.readdirSync(bt).sort().reverse()) {
        for (const f of ["apksigner.bat", "apksigner"]) {
          const p = path.join(bt, d, f);
          if (fs.existsSync(p)) cands.push(p);
        }
      }
    } catch (_) {}
  }
  return cands[0] || null;
}
/** Windows 上 Node 不能直接 spawn .bat/.cmd（EINVAL），交给 shell 跑即可 */
function runTool(tool, args) {
  const isBatch = /\.(bat|cmd)$/i.test(tool);
  return execFileSync(tool, args, { encoding: "utf8", timeout: 180000, shell: isBatch });
}

const apksigner = findApksigner();
if (!apksigner) {
  skip("签名证书", "未找到 apksigner（设 ANDROID_SDK_ROOT 后重跑）——此项是必查项，别跳过就发货");
} else {
  try {
    const out = runTool(apksigner, ["verify", "--print-certs", apkPath]);
    // DN 形如 `C=US, O=Android, CN=Android Debug`——CN 值里可能带空格，不能用 \s 截断
    const dnLine = (out.match(/Signer #1 certificate DN:\s*(.+)/) || [])[1] || "";
    const cn = (dnLine.match(/(?:^|,\s*)CN=(.*?)(?:,\s*[A-Z][A-Za-z]*=|$)/) || [])[1] || "?";
    const digest = (out.match(/SHA-256 digest: ([0-9a-f]+)/) || [])[1] || "?";
    ok("签名证书", `CN=${cn} sha256=${digest.slice(0, 16)}…`);
    const expectCN = fileVariant === "debug" ? "Android Debug" : "VCI Workbench";
    if (cn === expectCN) ok("签名方与变体匹配", `${fileVariant} → ${cn}`);
    else bad("签名方与变体匹配", `${fileVariant} 包却是 ${cn}（期望 ${expectCN}）→ 覆盖安装会报「签名不一致」`);
  } catch (e) {
    bad("签名证书", String(e.message || e).slice(0, 300));
  }
}

// 7) 版本断言：文件名（若有）与 aapt2 双向核对
//    versionCode 是 AXML 里的 int 属性，grep 不到，必须走 aapt2。
if (expectVersion || expectCode) {
  const aapt = apksigner && apksigner.replace(/apksigner\.(bat|exe)?$/, "").replace(/[\\/]+$/, "");
  const aapt2 = aapt ? (["aapt2.exe", "aapt2"].map(f => path.join(aapt, f)).find(fs.existsSync)) : null;
  let aaptVer = null, aaptCode = null;
  if (!aapt2) skip("aapt2 版本读取", "缺 aapt2（文件名版本已覆盖时可接受）");
  else {
    try {
      const out = runTool(aapt2, ["dump", "badging", apkPath]);
      aaptCode = (out.match(/versionCode='(\d+)'/) || [])[1] || null;
      aaptVer = (out.match(/versionName='([^']+)'/) || [])[1] || null;
    } catch (e) { bad("aapt2 版本读取", String(e.message || e).slice(0, 200)); }
  }

  const actualVer = fileVer || aaptVer;
  if (expectVersion) {
    if (actualVer === expectVersion) ok("versionName", `${actualVer}${fileVer && aaptVer && fileVer !== aaptVer ? "（文件名与 aapt2 一致）" : ""}`);
    else bad("versionName", `期望 ${expectVersion}，实际 ${actualVer}（文件名=${fileVer} aapt2=${aaptVer}）`);
    if (fileVer && aaptVer && fileVer !== aaptVer) bad("文件名与包内版本一致", `文件名 ${fileVer} vs 包内 ${aaptVer} → 改名发错包`);
  }
  if (expectCode) {
    if (aaptCode === expectCode) ok("versionCode", aaptCode);
    else if (aaptCode == null) skip("versionCode", "aapt2 不可用");
    else bad("versionCode", `期望 ${expectCode}，实际 ${aaptCode}`);
  }
}

report();

function report() {
  const pad = (s) => (s + "    ").slice(0, 5);
  console.log("\n──── verify-apk ────");
  for (const r of results) console.log(`  [${pad(r.s)}] ${r.name}  —  ${r.detail}`);
  const fails = results.filter(r => r.s === "FAIL");
  const skips = results.filter(r => r.s === "SKIP");
  console.log(`\n  通过 ${results.filter(r => r.s === "PASS").length} · 失败 ${fails.length} · 跳过 ${skips.length}`);
  process.exit(fails.length ? 1 : 0);
}
