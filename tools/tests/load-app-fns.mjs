/**
 * 从 app.js 里按名字抽取真实源码并在沙箱中执行。
 *
 * 为什么这么做：VCI 的 app.js 不是 ES module，也没有构建期的可注入点。
 * 直接把**线上真正跑的那段源码**抠出来测，比抄一份副本去测更有意义——
 * 副本会漂移，抠出来的不会。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const APP_JS = path.join(ROOT, "proj/app/src/main/assets/www/app.js");

/** 抽取 `function name(...) { ... }`，用大括号配平找结束（不依赖格式化） */
export function extractFunction(src, name) {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`找不到 function ${name}`);
  let i = src.indexOf("{", start), depth = 0, end = -1;
  for (; i < src.length; i++) {
    const c = src[i];
    if (c === "{") depth++;
    else if (c === "}") { depth--; if (depth === 0) { end = i; break; } }
  }
  if (end < 0) throw new Error(`function ${name} 括号不配平`);
  return src.slice(start, end + 1);
}

/** 抽取顶层 const NAME = ... ; （用于常量/配置） */
export function extractConst(src, name) {
  const m = src.match(new RegExp(`const ${name}\\s*=\\s*[^;]+;`));
  if (!m) throw new Error(`找不到 const ${name}`);
  return m[0];
}

export function loadSource() {
  return fs.readFileSync(APP_JS, "utf8");
}

/** 最小 DOM 桩：够 clampLongBubble 这类函数跑 */
export function makeBubbleDom(scrollHeight) {
  const cls = new Set();
  const bubble = {
    scrollHeight,
    style: {},
    scrollIntoView() {},
    classList: {
      add: c => cls.add(c),
      toggle: c => { cls.has(c) ? cls.delete(c) : cls.add(c); return cls.has(c); },
      contains: c => cls.has(c),
    },
  };
  let btn = null;
  const div = {
    dataset: {},
    appendChild: b => { btn = b; },
    querySelector: sel => {
      if (sel.includes("expandBtn")) return btn;
      if (sel.includes(".bubble")) return bubble;
      return null;
    },
  };
  return { div, bubble, btn: () => btn };
}

export const stubDocument = {
  createElement: () => ({ className: "", textContent: "", onclick: null }),
};
