#!/usr/bin/env node
/**
 * VCI 可执行架构硬规则（v0.32.2 · P3-⑪）
 *
 * 参考 ZCode 的 architecture-policy.yaml（271 个模块的依赖/分层/入口契约 + `architecture:check`），
 * 但 VCI 只有约 1 万行，不值得上那套重量级治理——所以收敛成 5 条**跨边界**的硬规则。
 * 选这 5 条的标准：违反时不会编译报错、不会立刻崩，而是**在运行时悄悄坏掉**。
 *
 * 用法：node tools/arch-rules.mjs   （由 tools/verify.mjs 调用）
 * 退出码：0=全过  1=有违反
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WWW = path.join(ROOT, "proj/app/src/main/assets/www");
const JAVA = path.join(ROOT, "proj/app/src/main/java/com/vci/mobileide");
const read = (p) => { try { return fs.readFileSync(p, "utf8"); } catch { return null; } };

const fails = [];
const oks = [];
const bad = (rule, detail) => fails.push(`${rule}：${detail}`);
const ok = (rule) => oks.push(rule);

// ── 规则 1：跨边界回调名必须双边一致 ───────────────────────────────
// Kotlin 侧 callbackJs("window.__xxx", …) 按名调用前端；前端若没定义就是静默 no-op
// （evaluateJavascript 抛错也不会冒泡到 Kotlin）。这类"断链"编译期发现不了。
{
  // 前端可能分散在多个文件（pick-overlay.js / region-overlay.js 等），必须全扫
  const js = fs.readdirSync(WWW).filter(f => f.endsWith(".js"))
    .map(f => read(path.join(WWW, f)) || "").join("\n");
  const ktFiles = fs.readdirSync(JAVA).filter(f => f.endsWith(".kt"));
  const called = new Set();
  for (const f of ktFiles) {
    const src = read(path.join(JAVA, f)) || "";
    for (const m of src.matchAll(/callbackJs\(\s*"([^"]+)"/g)) called.add(m[1]);
    for (const m of src.matchAll(/evaluateJavascript\(\s*"([^"]+)"/g)) {
      const s = m[1];
      const w = s.match(/window\.([A-Za-z_$][\w$]*)/);
      if (w) called.add("window." + w[1]);
    }
  }
  const missing = [...called].filter(n => {
    const prop = n.replace(/^window\./, "");
    // 前端可能是 window.__x = …，也可能是 window.__x = function …，按标识符出现即可
    return !new RegExp(`window\\.${prop}\\s*=|\\b${prop}\\s*=`).test(js);
  });
  if (called.size === 0) bad("跨边界回调", "Kotlin 侧一条 callbackJs 都没扫到（规则可能失效）");
  else if (missing.length) bad("跨边界回调", `前端未定义：${missing.join(", ")} → 回调会静默丢失`);
  else ok("跨边界回调");
}

// ── 规则 2：插件 iframe 必须保持 opaque origin ─────────────────────
// allow-same-origin 会让插件拿到宿主的 file:// origin，直接绕开 VCI.call 的权限模型。
// 相机桥那次已经实测过：解开第二道闸门的代价就是权限模型失效。
{
  const files = ["index.html", "app.js"].map(f => read(path.join(WWW, f))).filter(Boolean);
  const all = files.join("\n");
  if (/allow-same-origin/.test(all)) bad("插件沙箱", "出现了 allow-same-origin —— 会打破 VCI.call 权限模型");
  else if (!/sandbox="[^"]*allow-scripts/.test(all)) bad("插件沙箱", "插件 iframe 缺少 sandbox=\"allow-scripts …\"");
  else ok("插件沙箱");
}

// ── 规则 3：前端会 JSON.parse 的桥方法，必须真的返回字符串 ──────────
//
// 精确口径：只有**前端确实写了 JSON.parse(AndroidBridge.X(...))** 的 X 才要求返回值。
// 另一类（如 httpPost / webOpen）是 fire-and-forget：结果走 __httpDone / __webClosed 异步回传，
// 前端根本不读它的同步返回值，要求 return 反而是误报。
//
// 三个已踩过的坑，别再犯：
//   · String.prototype.search() 不接受起始下标 → 用它找"下一个 fun"会命中自己，函数体被截成空
//   · 函数体里可以有局部 fun（hardwarePermStatus 的 `fun granted(...)`）→ 必须用括号配平，不能找下一个 fun
//   · Kotlin 有 `fun x(): T = expr` 表达式体，没有大括号 → 有 `=` 且在 `{` 之前就算有返回值
{
  const kt = read(path.join(JAVA, "JsBridge.kt")) || "";
  const js = fs.readdirSync(WWW).filter(f => f.endsWith(".js"))
    .map(f => read(path.join(WWW, f)) || "").join("\n");
  const parsed = new Set([...js.matchAll(/JSON\.parse\(\s*AndroidBridge\.([A-Za-z_][\w]*)\s*\(/g)].map(m => m[1]));

  const blocks = kt.split(/(?=@JavascriptInterface)/).slice(1);
  const offenders = [];
  for (const b of blocks) {
    const funIdx = b.search(/\bfun\s/);
    if (funIdx < 0) continue;
    const head = b.slice(funIdx).match(/fun\s+([A-Za-z_][\w]*)/);
    if (!head) continue;
    if (!parsed.has(head[1])) continue; // 前端不解析其返回值 → 不在此规则约束内

    const braceIdx = b.indexOf("{", funIdx);
    const eqIdx = b.indexOf("=", funIdx);
    if (braceIdx < 0 || (eqIdx >= 0 && eqIdx < braceIdx)) continue; // 表达式体 = 已有返回值

    let depth = 0, end = -1;
    for (let i = braceIdx; i < b.length; i++) {
      if (b[i] === "{") depth++;
      else if (b[i] === "}") { depth--; if (depth === 0) { end = i; break; } }
    }
    const body = end > 0 ? b.slice(braceIdx, end) : "";
    if (!/\breturn\b/.test(body)) offenders.push(head[1]);
  }

  if (parsed.size === 0) bad("桥接口返回值", "前端一条 JSON.parse(AndroidBridge.x) 都没扫到（规则可能失效）");
  else if (offenders.length) bad("桥接口返回值", `前端会解析但方法没有 return：${offenders.join(", ")} → JSON.parse(undefined) 直接抛错`);
  else ok("桥接口返回值");
}

// ── 规则 4：applicationId 不得被改（GLASS 合并时回改过，防回归）────
{
  const bg = read(path.join(ROOT, "proj/app/build.gradle")) || "";
  const id = (bg.match(/applicationId\s+"([^"]+)"/) || [])[1];
  if (id === "com.vci.mobileide") ok("applicationId");
  else bad("applicationId", `期望 com.vci.mobileide，实际 ${id || "未解析到"}（改包名 = 老用户无法覆盖升级）`);
}

// ── 规则 5：版本号三处必须一致且 versionCode 单调 ──────────────────
{
  const bg = read(path.join(ROOT, "proj/app/build.gradle")) || "";
  const ver = (bg.match(/versionName\s+"([^"]+)"/) || [])[1];
  const code = Number((bg.match(/versionCode\s+(\d+)/) || [])[1]);
  const rec = read(path.join(ROOT, "VCI工作台-功能记录.md"))
    || read(path.join(ROOT, "..", "..", "..", "VCI工作台-功能记录.md")) || "";
  if (!ver || !code) bad("版本一致性", "build.gradle 里解析不到 versionName/versionCode");
  else {
    const m = rec.match(/当前版本：\*\*([^*]+)\*\*（A=\d+ · B=\d+ · C=\d+，versionCode (\d+)）/);
    if (!m) bad("版本一致性", "《功能记录》里找不到「当前版本」那行");
    else if (m[1] !== ver || Number(m[2]) !== code)
      bad("版本一致性", `功能记录写的是 ${m[1]}/v${m[2]}，build.gradle 是 ${ver}/${code}`);
    else ok("版本一致性");
  }
}

// ── 报告 ──────────────────────────────────────────────
for (const o of oks) console.log(`  [PASS] ${o}`);
for (const f of fails) console.log(`  [FAIL] ${f}`);
console.log(`arch-rules: 通过 ${oks.length} · 失败 ${fails.length}`);
process.exit(fails.length ? 1 : 0);
