/* release 前端资产混淆（P1）：把 proj/app/src/main/assets/www 下的核心 JS
 * 混淆后输出到 proj/app/src/release/assets/www/（Gradle 资产覆盖机制：
 * release 构建时同路径文件以本目录为准，debug 构建仍用原始可读源码）。
 *
 * 安全前提（混淆选项的边界，乱开会直接崩）：
 * - renameGlobals / renameProperties 必须 false：
 *   window.__pickDone / window.__usbDone 等是 Kotlin evaluateJavascript 按名回调的；
 *   AndroidBridge.xxx 是原生 @JavascriptInterface 按名暴露的；VCI_CAPABILITIES_DOC 跨文件引用。
 * - 不用 selfDefending / debugProtection：在 WebView 里会误伤且性能差。
 *
 * 用法：node tools/obfuscate-www.js（在 assembleRelease 前跑）
 *
 * 注：路径曾是 ../app/app/...（工程重构前的布局）。工程挪到 proj/ 后本脚本没跟着改，
 * 导致源目录不存在 → 逐个报「缺失」并 exit 1 → 构建脚本退回"随包自带 release 资源"，
 * 于是 release APK 里发的一直是明文 JS。这里一并修正。
 */
"use strict";

const fs = require("fs");
const path = require("path");
const JavaScriptObfuscator = require("javascript-obfuscator");

const SRC = path.join(__dirname, "../proj/app/src/main/assets/www");
const OUT = path.join(__dirname, "../proj/app/src/release/assets/www");

// 只混淆自研核心 JS；index.html / css / 第三方库不值得也不动
// 0.46.0：+glass.js（LBX 液态玻璃标准核心）、+vcix-glass-scene.js（极光场景）
const TARGETS = ["app.js", "pick-overlay.js", "capabilities-doc.js", "pc-shim.js", "ai-mcp.js", "ai-skills.js", "ai-account.js", "ai-models.js", "vcix-skin.js", "env-guard.js", "glass.js", "vcix-glass-scene.js"];

const OPTIONS = {
  compact: true,
  identifierNamesGenerator: "hexadecimal",
  renameGlobals: false,        // 全局名保持：跨文件/跨原生边界按名引用
  renameProperties: false,     // 属性名保持：window.__xxx / AndroidBridge.xxx / VCI.call
  stringArray: true,
  stringArrayEncoding: ["base64"],
  stringArrayThreshold: 0.75,
  splitStrings: true,
  splitStringsChunkLength: 8,
  simplify: true,
  unicodeEscapeSequence: false,
  sourceMap: false,
};

let fail = 0;

// ---- 预检 1：全部目标必须语法正确 ----
// 为什么要有这一步：本脚本是"先清空输出目录再逐个写"。如果某个文件语法出错，
// 脚本会在写前几个文件后崩掉，release 源集就停在残缺状态，而 AGP 依然 BUILD SUCCESSFUL，
// 于是发出去的包少了 JS 资源（app.js/ai-*.js/env-guard.js 全丢），非常难发现。
// 所以先把所有源文件解析一遍（vm.Script 只编译不执行），任何一个不合格就直接退出、不碰输出目录。
const vm = require("vm");
const sources = {};
for (const name of TARGETS) {
  const src = path.join(SRC, name);
  if (!fs.existsSync(src)) { console.error("缺失: " + name); fail = 1; continue; }
  const code = fs.readFileSync(src, "utf8");
  try {
    new vm.Script(code, { filename: src });     // 只编译，不执行
  } catch (e) {
    console.error("语法错误，已中止（输出目录未改动）: " + name + "\n  " + e.message);
    fail = 1;
  }
  sources[name] = code;
}

// ---- 预检 2：capabilities-doc.js 整篇包在一个模板字符串里，里面不能出现反引号 ----
// （踩过两次：写 Markdown 时顺手用反引号包工具名，模板串被提前结束 → 整个文件语法错误）
if (sources["capabilities-doc.js"]) {
  const n = (sources["capabilities-doc.js"].match(/`/g) || []).length;
  if (n !== 2) {
    console.error("capabilities-doc.js 里有 " + n + " 个反引号（应为 2：模板串起止）——模板串内请用「」代替反引号");
    fail = 1;
  }
}

if (fail) {
  console.error("预检未通过，已中止：未删除也未写入 " + OUT);
  process.exit(1);
}

// 预检通过后才清空输出目录
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

for (const name of TARGETS) {
  const code = sources[name];
  const t0 = Date.now();
  try {
    const result = JavaScriptObfuscator.obfuscate(code, OPTIONS);
    const outCode = result.getObfuscatedCode();
    fs.writeFileSync(path.join(OUT, name), outCode, "utf8");
    console.log(
      name + ": " + (code.length / 1024).toFixed(1) + "KB -> " +
      (outCode.length / 1024).toFixed(1) + "KB (" + (Date.now() - t0) + "ms)");
  } catch (e) {
    console.error("混淆失败: " + name + "\n  " + e.message);
    fail = 1;
  }
}

// ---- 收尾校验：输出目录必须正好是 TARGETS 全部文件 ----
// 少一个就说明中途出过问题，这时宁可报错也不要让残缺目录进入构建。
const written = fs.readdirSync(OUT);
const missing = TARGETS.filter(n => !written.includes(n));
if (missing.length) { console.error("输出目录缺少: " + missing.join(", ")); fail = 1; }
else console.log("已写出 " + written.length + "/" + TARGETS.length + " 个文件 → " + path.relative(process.cwd(), OUT));

process.exit(fail);
