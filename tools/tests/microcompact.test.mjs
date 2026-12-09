/**
 * microcompact（P1-④）。
 *
 * 两条最容易写错、且错了会直接炸的不变量：
 *   1. **绝不能改到 State.chatHistory** —— 那份同时是本地存档，改了等于把用户历史永久清掉
 *   2. **tool_call_id 必须原样保留** —— 丢了服务端直接 400，表现为"整个请求发不出去"
 */
import test from "node:test";
import assert from "node:assert/strict";
import { extractConst, extractFunction, loadSource } from "./load-app-fns.mjs";

const src = loadSource();
const KEEP = Number(extractConst(src, "MICROCOMPACT_KEEP_TOOL_RESULTS")
  .replace(/^const MICROCOMPACT_KEEP_TOOL_RESULTS\s*=\s*/, "").replace(/;$/, ""));
// app.js 是经典脚本，顶层 const **不会**挂到 window；eval 出来的函数在本模块作用域里
// 解析不到那些标识符 → 必须先逐个放进全局，函数调用时才能命中。
const PLACEHOLDER = extractConst(src, "MICROCOMPACT_PLACEHOLDER")
  .replace(/^const MICROCOMPACT_PLACEHOLDER\s*=\s*/, "").replace(/;$/, "").replace(/^"|"$/g, "");
globalThis.MICROCOMPACT_KEEP_TOOL_RESULTS = KEEP;
globalThis.MICROCOMPACT_PLACEHOLDER = PLACEHOLDER;
const microcompactGroups = eval(`(${extractFunction(src, "microcompactGroups")})`);

// 测试用的 msgChars：真实实现按内容估字数，这里用长度即可（本测关心的是"清没清、动没动"）
globalThis.msgChars = (m) => (typeof m.content === "string" ? m.content.length : JSON.stringify(m.content || "").length);

function makeHistory(toolCount) {
  const toolMsgs = [];
  for (let i = 0; i < toolCount; i++) {
    toolMsgs.push({ role: "tool", tool_call_id: "tc" + i, content: "X".repeat(500) });
  }
  const assistant = { role: "assistant", content: "结论A", tool_calls: toolMsgs.map(t => ({ id: t.tool_call_id })) };
  // 真实结构：assistant 带 tool_calls，随后是它的 tool 响应
  return [[assistant, ...toolMsgs]];
}

test("只清较老的工具结果，最近 KEEP 条保留原文", () => {
  const groups = makeHistory(12);
  const r = microcompactGroups(groups);
  const tools = r.list.filter(m => m.role === "tool");
  assert.equal(tools.length, 12);
  const kept = tools.filter(m => m.content.startsWith("X"));
  const blanked = tools.filter(m => m.content.includes("旧工具结果已清理"));
  assert.equal(kept.length, KEEP, `最近 ${KEEP} 条应保留原文`);
  assert.equal(blanked.length, 12 - KEEP, `应清掉 ${12 - KEEP} 条`);
  // 保留的必须是**最后** KEEP 条
  assert.equal(tools[11].content.startsWith("X"), true, "最后一条必须是原文");
  assert.equal(tools[0].content.includes("旧工具结果已清理"), true, "最老一条必须被清");
});

test("绝不修改入参（State.chatHistory = 存档，改了就真丢了）", () => {
  const groups = makeHistory(12);
  const before = JSON.stringify(groups);
  microcompactGroups(groups);
  assert.equal(JSON.stringify(groups), before, "入参被改动了 —— 会连带清掉本地存档");
});

test("tool_call_id 必须原样保留（丢了服务端 400）", () => {
  const groups = makeHistory(8);
  const r = microcompactGroups(groups);
  const tools = r.list.filter(m => m.role === "tool");
  tools.forEach((t, idx) => {
    assert.equal(t.tool_call_id, "tc" + idx, `第 ${idx} 条的 tool_call_id 被改/丢了`);
    assert.equal(t.role, "tool");
  });
});

test("assistant 结论与 tool_calls 不被动（对话骨架完整）", () => {
  const groups = makeHistory(8);
  const r = microcompactGroups(groups);
  const a = r.list.find(m => m.role === "assistant");
  assert.equal(a.content, "结论A", "assistant 正文不能被清");
  assert.equal(a.tool_calls.length, 8, "tool_calls 数组不能被裁");
});

test("工具结果不足 KEEP 条时一条都不清", () => {
  const groups = makeHistory(3);
  const r = microcompactGroups(groups);
  const tools = r.list.filter(m => m.role === "tool");
  assert.equal(tools.every(t => t.content.startsWith("X")), true, "3 < 5，全部保留");
});

test("清完确实省下体积（chars 显著下降）", () => {
  const groups = makeHistory(12);
  const before = groups.flat().reduce((s, m) => s + msgChars(m), 0);
  const r = microcompactGroups(groups);
  assert.ok(r.chars < before, `清前 ${before} 应大于 清后 ${r.chars}`);
  assert.ok(before - r.chars > 500 * (12 - KEEP) * 0.9, "省下的体积应接近被清条数 × 原文长度");
});

test("KEEP 常量是 5（与 ZCode 默认一致，防随手改大改小）", () => {
  assert.equal(KEEP, 5);
});
