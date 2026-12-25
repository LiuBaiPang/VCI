#!/usr/bin/env node
/**
 * VCI 一键验证门禁（v0.32.2 · P0-③）
 *
 * 背景：此前这些检查全是手工跑的——混淆预检、双变体构建、APK 内容断言、前端语法、
 * 单测、文档版本是否跟上……漏一项就可能发出去一个坏包（0.32.0 发布时 README 版本就漏改了）。
 * 现在收敛成一条命令，等价于 ZCode 的 `verify:pre-push`（那条串了 lint/schema/架构/受影响测试）。
 *
 * 用法：
 *   node tools/verify.mjs              # 快检（不构建）：语法 + 单测 + 文档版本 + 已有 APK 断言
 *   node tools/verify.mjs --build      # 全量：先混淆 + 双变体构建，再做上面全部
 *   node tools/verify.mjs --no-apk     # 跳过 APK 断言（还没出包时）
 *
 * 退出码：0=通过  1=有失败项
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WWW = path.join(ROOT, "proj/app/src/main/assets/www");
const OUT = path.join(ROOT, "proj/app/build/outputs/apk");
const argv = process.argv.slice(2);
const DO_BUILD = argv.includes("--build");
const SKIP_APK = argv.includes("--no-apk");

const rows = [];
const pass = (n, d = "") => rows.push(["PASS", n, d]);
const fail = (n, d = "") => rows.push(["FAIL", n, d]);
const skip = (n, d = "") => rows.push(["SKIP", n, d]);
const step = (n) => console.log(`\n▶ ${n}`);

// ───────────────────────── 0. 先混淆（--build 时）─────────────────────────
// 必须排在"产物新鲜度"检查之前，否则刚改完源码必然是 stale，误报。
if (DO_BUILD) {
  step("前端混淆（obfuscate-www）");
  const obf0 = spawnSync(process.execPath, [path.join(ROOT, "tools/obfuscate-www.js")], { encoding: "utf8", cwd: ROOT });
  if (obf0.status === 0) pass("obfuscate-www", ((obf0.stdout || "").trim().split("\n").slice(-1)[0]) || "ok");
  else fail("obfuscate-www", ((obf0.stdout || "") + (obf0.stderr || "")).split("\n").slice(-3).join(" | "));
}

// ───────────────────────── 1. 前端语法 ─────────────────────────
step("前端 JS 语法（vm.Script 编译，混淆产物坏掉能拦住）");
for (const f of fs.readdirSync(WWW).filter(x => x.endsWith(".js"))) {
  try {
    new vm.Script(fs.readFileSync(path.join(WWW, f), "utf8"), { filename: f });
    pass(f);
  } catch (e) { fail(f, e.message.split("\n")[0]); }
}
for (const f of fs.readdirSync(path.join(ROOT, "proj/app/src/release/assets/www")).filter(x => x.endsWith(".js"))) {
  try {
    new vm.Script(fs.readFileSync(path.join(ROOT, "proj/app/src/release/assets/www", f), "utf8"), { filename: "release/" + f });
    pass("release/" + f);
  } catch (e) { fail("release/" + f, e.message.split("\n")[0]); }
}

// ───────────────────────── 2. 单测 ─────────────────────────
step("单元测试（node --test，零依赖）");
{
  const r = spawnSync(process.execPath, ["--test", ...fs.readdirSync(path.join(ROOT, "tools/tests"))
    .filter(f => f.endsWith(".test.mjs")).map(f => path.join(ROOT, "tools/tests", f))],
    { encoding: "utf8", cwd: ROOT });
  const out = (r.stdout || "") + (r.stderr || "");
  const m = out.match(/ℹ pass (\d+)/), f = out.match(/ℹ fail (\d+)/);
  if (r.status === 0 && m && f && Number(f[1]) === 0) pass("单元测试", `${m[1]} 通过`);
  else fail("单元测试", (out.split("\n").filter(l => l.includes("✖") || l.includes("fail")).slice(0, 3).join(" | ") || "退出码 " + r.status));
}

// ───────────────────────── 3. 混淆产物新鲜度 ─────────────────────────
step("混淆产物与源码一致（改了 src/main 没重跑 obfuscate 会发旧前端）");
{
  const SRC = path.join(WWW), REL = path.join(ROOT, "proj/app/src/release/assets/www");
  let stale = [];
  for (const f of fs.readdirSync(REL).filter(x => x.endsWith(".js"))) {
    const s = path.join(SRC, f), r = path.join(REL, f);
    if (fs.existsSync(s) && fs.statSync(s).mtimeMs > fs.statSync(r).mtimeMs + 1000) stale.push(f);
  }
  if (stale.length) fail("混淆产物过期", stale.join(", ") + " → 跑 node tools/obfuscate-www.js");
  else pass("混淆产物新鲜", "release/assets/www 无落后于源码的文件");
}

// ───────────────────────── 4. 文档版本一致 ─────────────────────────
step("文档版本与 build.gradle 一致（0.32.0 发布时这里漏过）");
{
  const bg = fs.readFileSync(path.join(ROOT, "proj/app/build.gradle"), "utf8");
  const ver = (bg.match(/versionName\s+"([^"]+)"/) || [])[1];
  const code = (bg.match(/versionCode\s+(\d+)/) || [])[1];
  if (!ver) fail("读取 versionName", "build.gradle 里没解析到");
  else {
    pass("build.gradle", `${ver} (versionCode ${code})`);
    const firstExisting = (cands) => cands.find(p => fs.existsSync(p)) || cands[0];
    const docs = [
      ["README.md", firstExisting([
        path.join(ROOT, "README.md"),
        path.join(ROOT, "..", "..", "..", "VCI-GLASS", "README.md"), // 活跃工作克隆优先（VCI 克隆可能落后于远端）
        path.join(ROOT, "..", "..", "..", "VCI", "README.md"),
      ])],
      ["功能记录", firstExisting([
        path.join(ROOT, "VCI工作台-功能记录.md"),
        path.join(ROOT, "..", "..", "..", "VCI工作台-功能记录.md"),
      ])],
    ];
    // README 在公开仓库里；找不到就跳过（不同检出布局）
    for (const [name, p] of docs) {
      if (!fs.existsSync(p)) { skip(name, "文件不存在（可能不在该布局下）"); continue; }
      const t = fs.readFileSync(p, "utf8");
      if (t.includes(ver)) pass(name + " 含当前版本", ver);
      else fail(name + " 含当前版本", `没找到 ${ver} —— 版本改了但文档没跟上`);
    }
  }
}

// ───────────────────────── 5. 架构硬规则 ─────────────────────────
step("架构硬规则");
{
  const ruleFile = path.join(ROOT, "tools/arch-rules.mjs");
  if (!fs.existsSync(ruleFile)) skip("arch-rules", "tools/arch-rules.mjs 不存在");
  else {
    const r = spawnSync(process.execPath, [ruleFile], { encoding: "utf8", cwd: ROOT });
    const out = ((r.stdout || "") + (r.stderr || "")).trim();
    if (r.status === 0) pass("arch-rules", out.split("\n").slice(-1)[0] || "ok");
    else fail("arch-rules", out.split("\n").slice(0, 3).join(" | ") || "退出码 " + r.status);
  }
}

// ───────────────────────── 6. 构建（可选）─────────────────────────
if (DO_BUILD) {
  step("前端混淆 + 双变体构建（离线 Gradle）");
  const env = { ...process.env, JAVA_HOME: path.join(ROOT, "jdk-17"), ANDROID_SDK_ROOT: path.join(ROOT, ".build-env", "sdk") };
  env.ANDROID_HOME = env.ANDROID_SDK_ROOT;
  const localGradleHome = path.join(ROOT, "gradle-home");
  if (fs.existsSync(localGradleHome)) env.GRADLE_USER_HOME = localGradleHome;
  else delete env.GRADLE_USER_HOME;

  const gradleBin = path.join(ROOT, ".build-env/gradle/gradle-8.7/bin/gradle");
  // Windows 上 spawnSync 无法直接执行 shebang 脚本（会得到 status=null）→ 必须经 shell
  const g = spawnSync(gradleBin, ["assembleRelease", "assembleDebug", "--offline", "--console=plain"],
    { encoding: "utf8", cwd: path.join(ROOT, "proj"), env, timeout: 900000, shell: true });
  const gout = ((g.stdout || "") + (g.stderr || ""));
  if (g.status === 0 && /BUILD SUCCESSFUL/.test(gout)) pass("gradle assembleRelease+Debug", "BUILD SUCCESSFUL");
  else fail("gradle assembleRelease+Debug",
    (g.error ? String(g.error.message) : "") + " " +
    (gout.split("\n").filter(l => /error:|FAILURE|What went wrong|Exception/.test(l)).slice(0, 4).join(" | ") || "退出码 " + g.status));
}

// ───────────────────────── 7. APK 断言 ─────────────────────────
if (!SKIP_APK) {
  step("APK 断言（verify-apk.js）");
  const ver = (() => { try { return (fs.readFileSync(path.join(ROOT, "proj/app/build.gradle"), "utf8").match(/versionName\s+"([^"]+)"/) || [])[1]; } catch { return null; } })();
  const verify = path.join(ROOT, "tools/verify-apk.js");
  const code = (() => { try { return (fs.readFileSync(path.join(ROOT, "proj/app/build.gradle"), "utf8").match(/versionCode\s+(\d+)/) || [])[1]; } catch { return null; } })();
  if (!fs.existsSync(verify)) { skip("verify-apk", "脚本不存在"); }
  else {
    for (const variant of ["release", "debug"]) {
      const apk = path.join(OUT, variant, `app-${variant}.apk`);
      if (!fs.existsSync(apk)) { skip(variant + " APK", "未构建（加 --build）"); continue; }
      const args = [verify, apk, "--expect-variant", variant];
      if (ver) args.push("--expect-version", ver);
      if (code) args.push("--expect-code", code);
      const r = spawnSync(process.execPath, args, { encoding: "utf8", cwd: ROOT });
      const out = ((r.stdout || "") + (r.stderr || ""));
      const last = out.trim().split("\n").slice(-1)[0];
      if (r.status === 0) pass(variant + " APK", last);
      else {
        fail(variant + " APK", out.split("\n").filter(l => l.includes("[FAIL")).slice(0, 4).join(" | ") || last);
        console.log(out);
      }
    }
  }
}

// ───────────────────────── 报告 ─────────────────────────
const pad = s => (s + "    ").slice(0, 5);
console.log("\n════════ verify ════════");
for (const [s, n, d] of rows) console.log(`  [${pad(s)}] ${n}${d ? "  —  " + d : ""}`);
const F = rows.filter(r => r[0] === "FAIL").length, S = rows.filter(r => r[0] === "SKIP").length;
console.log(`\n  通过 ${rows.filter(r => r[0] === "PASS").length} · 失败 ${F} · 跳过 ${S}`);
process.exit(F ? 1 : 0);
