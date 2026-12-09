/**
 * GitHub 新版提醒的版本解析与比较。
 *
 * 要守住的不变量：
 *   1. 认不出的标签一律判「不是新版」——宁可漏报，也不误报。
 *      （否则 VCI-GLASS-2 这种分支标签会把用户吓一跳，或者 0.9 → 0.10 被字典序判成"没更新"）
 *   2. 逐段数值比较，不是字符串比较。
 *   3. 相等不算新版，否则同版本会一直弹横幅。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { extractFunction, loadSource } from "./load-app-fns.mjs";

const src = loadSource();
const parseVersionTag = eval(`(${extractFunction(src, "parseVersionTag")})`);
const isNewerVersion = eval(`(${extractFunction(src, "isNewerVersion")})`);

test("parseVersionTag：认得带 v 与不带 v 的三段版本", () => {
  assert.deepEqual(parseVersionTag("v0.42.0"), [0, 42, 0]);
  assert.deepEqual(parseVersionTag("0.42.0"), [0, 42, 0]);
  assert.deepEqual(parseVersionTag("  v1.2.3  "), [1, 2, 3]);
});

test("parseVersionTag：两段版本补零成三段", () => {
  assert.deepEqual(parseVersionTag("v1.2"), [1, 2, 0]);
  assert.deepEqual(parseVersionTag("7"), [7, 0, 0]);
});

test("parseVersionTag：认不出的返回 null（分支标签 / 预发布后缀 / 空）", () => {
  assert.equal(parseVersionTag("VCI-GLASS-2"), null);
  assert.equal(parseVersionTag("v0.41.0-rc1"), null);
  assert.equal(parseVersionTag("v0.41.0-beta.2"), null);
  assert.equal(parseVersionTag(""), null);
  assert.equal(parseVersionTag(null), null);
  assert.equal(parseVersionTag(undefined), null);
  assert.equal(parseVersionTag("latest"), null);
});

test("isNewerVersion：正常的新版判定", () => {
  assert.equal(isNewerVersion("0.42.0", "0.41.0"), true);
  assert.equal(isNewerVersion("v0.42.0", "0.41.0"), true, "tag 带 v 前缀要能比");
  assert.equal(isNewerVersion("0.41.1", "0.41.0"), true, "只动 C 段也算新版");
  assert.equal(isNewerVersion("1.0.0", "0.99.0"), true, "A 段进位");
});

test("isNewerVersion：更旧 / 相等 都不算新版", () => {
  assert.equal(isNewerVersion("0.41.0", "0.42.0"), false);
  assert.equal(isNewerVersion("0.41.0", "0.41.0"), false, "相等必须 false，否则横幅永远挂着");
});

test("isNewerVersion：必须按数值比，不能按字典序", () => {
  assert.equal(isNewerVersion("0.10.0", "0.9.0"), true, "字符串比会把 0.10 判成比 0.9 小");
  assert.equal(isNewerVersion("0.9.0", "0.10.0"), false);
});

test("isNewerVersion：任一端认不出 → false（不误报）", () => {
  assert.equal(isNewerVersion("VCI-GLASS-2", "0.41.0"), false);
  assert.equal(isNewerVersion("0.42.0", "unknown"), false);
  assert.equal(isNewerVersion("", "0.41.0"), false);
  assert.equal(isNewerVersion("0.42.0", ""), false);
  assert.equal(isNewerVersion(null, null), false);
});

test("isNewerVersion：两段与三段混比要能对齐", () => {
  assert.equal(isNewerVersion("0.42", "0.41.0"), true);
  assert.equal(isNewerVersion("0.41.0", "0.42"), false);
  assert.equal(isNewerVersion("0.41", "0.41.0"), false, "补零后相等");
});
