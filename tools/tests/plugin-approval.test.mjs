/**
 * 插件敏感操作分级审批（P2-⑧）。
 *
 * 要守住的不变量：
 *   1. stlink.write（烧录）永远询问，任何存储状态都不能让它静默通过
 *   2. soft 级记住必须有过期时间——"点一次永久放行"是事故来源
 *   3. 旧版存的无时间戳 `true` 必须视为过期（有意收紧）
 *   4. 读存储失败要 fail-closed（宁可多问，不可漏问）
 */
import test from "node:test";
import assert from "node:assert/strict";
import { extractConst, extractFunction, loadSource } from "./load-app-fns.mjs";

const src = loadSource();

// 这几个符号是脚本顶层的，抠出来后在干净的全局里求值
const PLUGIN_SENSITIVE = eval(`(${extractConst(src, "PLUGIN_SENSITIVE").replace(/^const PLUGIN_SENSITIVE\s*=\s*/, "").replace(/;$/, "")})`);
// TTL 是个算术表达式（24 * 3600 * 1000），必须求值，Number() 只会得到 NaN
const PLUGIN_APPROVAL_TTL = eval(extractConst(src, "PLUGIN_APPROVAL_TTL").replace(/^const PLUGIN_APPROVAL_TTL\s*=\s*/, "").replace(/;$/, ""));
const pluginApproved = eval(`(${extractFunction(src, "pluginApproved")})`);

// localStorage 桩：可注入损坏数据来测 fail-closed
let store = {};
globalThis.localStorage = {
  getItem: k => (k in store ? store[k] : null),
  setItem: (k, v) => { store[k] = String(v); },
};
const KEY = "vci.plug.approvals";

function seed(entry) { store = { [KEY]: JSON.stringify(entry) }; }

test("stlink.write 是 hard 级：存储里有授权也照样要求确认", () => {
  seed({ "plugA|stlink.write": { t: Date.now() } });
  assert.equal(pluginApproved("plugA", "stlink.write"), false,
    "烧录不可撤销，绝不能被 localStorage 里的一条记录放行");
  // 甚至伪造旧格式 true 也不行
  seed({ "plugA|stlink.write": true });
  assert.equal(pluginApproved("plugA", "stlink.write"), false);
});

test("不在敏感清单的操作返回 null（调用方据此跳过审批）", () => {
  seed({});
  assert.equal(pluginApproved("plugA", "fs.read"), null);
  assert.equal(pluginApproved("plugA", "camera.takePhoto"), null);
});

test("soft 级：24 小时内有效，过期后重新询问", () => {
  seed({ "plugA|shell.run": { t: Date.now() - 1000 } });
  assert.equal(pluginApproved("plugA", "shell.run"), true, "刚授权应通过");

  seed({ "plugA|shell.run": { t: Date.now() - PLUGIN_APPROVAL_TTL - 1000 } });
  assert.equal(pluginApproved("plugA", "shell.run"), false, "超 24h 应重新询问");
});

test("旧版无时间戳的 true 视为过期（有意收紧）", () => {
  seed({ "plugA|fs.delete": true });
  assert.equal(pluginApproved("plugA", "fs.delete"), false,
    "永久放行被有意废除，用户会多被问一次");
});

test("授权是按插件隔离的：A 授权不代表 B 也授权", () => {
  seed({ "plugA|shell.run": { t: Date.now() } });
  assert.equal(pluginApproved("plugA", "shell.run"), true);
  assert.equal(pluginApproved("plugB", "shell.run"), false, "另一个插件仍需单独确认");
});

test("存储损坏时 fail-closed：读不出来就问", () => {
  store = { [KEY]: "{这不是合法 JSON" };
  assert.equal(pluginApproved("plugA", "shell.run"), false, "解析失败必须当未授权");
  store = {};
  assert.equal(pluginApproved("plugA", "shell.run"), false, "空存储也当未授权");
});

test("TTL 常量是 24 小时（防有人随手改成超长）", () => {
  assert.equal(PLUGIN_APPROVAL_TTL, 24 * 3600 * 1000);
});
