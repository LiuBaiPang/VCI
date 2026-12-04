/* 系统构建图插件打包：tools/sysflow-src/view.html → 单文件 .vcip
 * 1) 提取 <script> 内容做 node 语法校验（vm.compile，不执行）
 * 2) 产出 proj/app/src/main/assets/www/plugins/sysflow.vcip（APK 出厂插件）
 * 3) 同步一份到 workspace/_plugins/sysflow.vcip（PC 服务器调试即时生效）
 * 用法：node tools/build-sysflow.js
 * 注：路径原为 app/app/...（工程重构前的布局），与 obfuscate-www.js 同样未跟着更新，已修正。 */
"use strict";
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.join(__dirname, "..");
const SRC = path.join(ROOT, "tools", "sysflow-src", "view.html");
const OUT_APK = path.join(ROOT, "proj", "app", "src", "main", "assets", "www", "plugins", "sysflow.vcip");
const OUT_WS = path.join(ROOT, "workspace", "_plugins", "sysflow.vcip");

const html = fs.readFileSync(SRC, "utf8");

// 语法校验：抽出全部 <script> 块逐一编译（插件脚本随 iframe 加载，语法错会整页静默死）
const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
if (!scripts.length) { console.error("未找到 <script> 块"); process.exit(1); }
for (const [i, code] of scripts.entries()) {
  try {
    new vm.Script(code, { filename: `view.html#script${i + 1}.js` });
  } catch (e) {
    console.error(`脚本块 ${i + 1} 语法错误: ${e.message}`);
    process.exit(1);
  }
}

const pkg = {
  vciPlugin: 1,
  id: "sysflow",
  name: "系统构建图·Agent集群",
  version: "2.0.0",
  permissions: ["fs", "notify", "net"],
  defaultW: 560,
  html,
};

const out = JSON.stringify(pkg);
fs.writeFileSync(OUT_APK, out);
try { fs.mkdirSync(path.dirname(OUT_WS), { recursive: true }); fs.writeFileSync(OUT_WS, out); } catch (e) {}
console.log(`语法校验通过（${scripts.length} 个脚本块）`);
console.log(`已写出 ${OUT_APK}（${(out.length / 1024).toFixed(1)}KB）`);
console.log(`已同步 ${OUT_WS}`);
