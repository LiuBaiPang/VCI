/**
 * 命令超时夹取（P1-⑥）。
 *
 * 要守住的：默认 120s、上限 600s、非法输入回落默认值——
 * 尤其是"上限"，没有它时一个 timeout_sec:999999 就能把任务挂死。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { extractConst, extractFunction, loadSource } from "./load-app-fns.mjs";

const src = loadSource();
const num = (name) => Number(extractConst(src, name)
  .replace(new RegExp(`^const ${name}\\s*=\\s*`), "").replace(/;$/, ""));
const DEFAULT = num("SHELL_TIMEOUT_DEFAULT");
const MAX = num("SHELL_TIMEOUT_MAX");
globalThis.SHELL_TIMEOUT_DEFAULT = DEFAULT;
globalThis.SHELL_TIMEOUT_MAX = MAX;
const clampShellTimeout = eval(`(${extractFunction(src, "clampShellTimeout")})`);

test("默认值 120s、上限 600s（与 ZCode 的 default/max 一致）", () => {
  assert.equal(DEFAULT, 120);
  assert.equal(MAX, 600);
});

test("请求超过上限必须被夹住（防 timeout_sec 挂死任务）", () => {
  assert.equal(clampShellTimeout(999999), MAX, "999999 必须夹到 600");
  assert.equal(clampShellTimeout(3600), MAX);
  assert.equal(clampShellTimeout(601), MAX);
});

test("正常请求原样保留", () => {
  assert.equal(clampShellTimeout(30), 30);
  assert.equal(clampShellTimeout(120), 120);
  assert.equal(clampShellTimeout(600), 600, "正好等于上限时不夹");
});

test("非法/缺省输入回落默认值，绝不产生 NaN", () => {
  assert.equal(clampShellTimeout(undefined), DEFAULT, "不传 → 默认");
  assert.equal(clampShellTimeout(null), DEFAULT);
  assert.equal(clampShellTimeout(0), DEFAULT, "0 不是合法超时");
  assert.equal(clampShellTimeout(-5), DEFAULT, "负数不合法");
  assert.equal(clampShellTimeout("abc"), DEFAULT, "非数字");
  assert.equal(clampShellTimeout(NaN), DEFAULT);
  assert.ok(Number.isFinite(clampShellTimeout("999999")), "字符串数字也要能处理");
});

test("小数被取整（Kotlin 侧 timeoutSec 是 Int）", () => {
  assert.equal(clampShellTimeout(120.6), 121);
  assert.equal(Number.isInteger(clampShellTimeout(45.4)), true);
});
