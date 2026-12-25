/**
 * mimo 乱码修复（0.46.1）：入站清污 + 出站断雪球 + 推理模型不发温度。
 *
 * 核心不变量：
 *   1) 「🧠 思维链输出」伪正文**永远不出现在出站消息里**——历史回传会把模型
 *      带崩，越聊越乱（mimo 实测现象）；
 *   2) 网关漏出的特殊 token（<|...|>、<thinking>）入站即剥，不进气泡不进历史；
 *   3) 推理模型的请求体里**没有 temperature**（被拒 400 或干扰思考链）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { extractFunction, loadSource } from "./load-app-fns.mjs";

const src = loadSource();
// 注意定义顺序：normalizeLlmMessage 的函数体在**调用时**按词法作用域
// 解析 stripSpecialTokens，必须先有模块级绑定。
const stripSpecialTokens = eval(`(${extractFunction(src, "stripSpecialTokens")})`);
const looksTokenSalad = eval(`(${extractFunction(src, "looksTokenSalad")})`);
const isReasoningModel = eval(`(${extractFunction(src, "isReasoningModel")})`);
const cleanOutboundMsg = eval(`(${extractFunction(src, "cleanOutboundMsg")})`);
const normalizeLlmMessage = eval(`(${extractFunction(src, "normalizeLlmMessage")})`);

// ---------- 入站清污 ----------

test("特殊 token 被剥掉，普通文本不动", () => {
  assert.equal(stripSpecialTokens("你好<|end|>世界"), "你好世界");
  assert.equal(stripSpecialTokens("<think>想一想</think>答案"), "想一想答案");
  assert.equal(stripSpecialTokens("<thinking>在分析</thinking> done"), "在分析 done");
  // 普通比较式/代码不能误伤（不含 | 或 think 关键词）
  assert.equal(stripSpecialTokens("if (a < b && c > d) return;"), "if (a < b && c > d) return;");
  assert.equal(stripSpecialTokens("普通中文，normal text 123"), "普通中文，normal text 123");
});

test("乱码哨兵能认出 token 沙拉", () => {
  assert.equal(looksTokenSalad("android-h</></>/></ --100;;</"), true);
  assert.equal(looksTokenSalad("正常回答，带 <b>标签</b> 也没事"), false);
});

test("normalize：思维链模型正文为空时仍走 🧠 展示路径（本地显示不回传）", () => {
  const out = normalizeLlmMessage({
    choices: [{ message: { role: "assistant", content: "", reasoning_content: "先想步骤<|end|>再作答" } }],
  });
  assert.match(out.content, /^🧠 思维链输出：/);
  assert.ok(!out.content.includes("<|"), "展示文本里不能有特殊 token");
});

test("normalize：普通正文原样保留，只剥 token", () => {
  const out = normalizeLlmMessage({
    choices: [{ message: { role: "assistant", content: "完成 <|end|> 了" } }],
  });
  assert.equal(out.content, "完成  了");
});

test("normalize：数组 content 与 delta 形态也过清污", () => {
  const arr = normalizeLlmMessage({
    choices: [{ message: { role: "assistant", content: [{ type: "text", text: "块<|x|>内容" }] } }],
  });
  assert.equal(arr.content, "块内容");
  const delta = normalizeLlmMessage({
    choices: [{ delta: { content: "流式<|y|>文本" } }],
  });
  assert.equal(delta.content, "流式文本");
});

// ---------- 出站断雪球 ----------

test("🧠 伪正文出站前被中性化（断雪球主防线）", () => {
  const m = cleanOutboundMsg({
    role: "assistant",
    content: "🧠 思维链输出：\n:/log/S/ap/null/..../ 乱码沙拉",
  });
  assert.equal(m.content, "（上一轮模型只输出了思考，没有正文）");
  assert.ok(!m.content.includes("乱码"), "脏文本绝不允许回传");
});

test("reasoning_content 字段不回传，普通正文原样", () => {
  const m = cleanOutboundMsg({ role: "assistant", content: "正常答案", reasoning_content: "内部思考" });
  assert.equal(m.content, "正常答案");
  assert.equal("reasoning_content" in m, false);
  // 非 assistant 消息不碰
  const u = cleanOutboundMsg({ role: "user", content: "用户消息" });
  assert.equal(u.content, "用户消息");
});

// ---------- 推理模型判定 ----------

test("推理模型名单：命中不发 temperature，对话变体放行", () => {
  // 命中
  for (const m of ["mimo-v2.5-pro", "MiMo-V2-Flash-Thinking", "deepseek-reasoner",
                   "deepseek-r1", "r1", "qwen3-235b-thinking", "o4-mini", "gpt-5", "gpt-5-mini"]) {
    assert.equal(isReasoningModel(m), true, m + " 应判为推理模型");
  }
  // 不命中（普通/对话变体照发温度）
  for (const m of ["deepseek-chat", "gpt-5-chat-latest", "qwen-max", "glm-4-flash", "", null]) {
    assert.equal(isReasoningModel(m), false, String(m) + " 不应判为推理模型");
  }
});

// ---------- 端到端：乱码响应经 normalize + clean 后不再回传 ----------

test("端到端：mimo 式乱码响应经一轮清洗后出站为中性占位", () => {
  // 模拟实测截图里的响应形状：正文为空、思维链是 token 沙拉
  const raw = {
    choices: [{
      message: {
        role: "assistant",
        content: "",
        reasoning_content: ":/log/S/ap/null/..../ android-h</></>/></ --100;;</去禁/ap</<|end|>",
      },
    }],
  };
  const shown = normalizeLlmMessage(raw);           // 本地展示（可含沙拉，便于归因）
  assert.match(shown.content, /^🧠 思维链输出：/);
  const sent = cleanOutboundMsg({ ...shown });      // 出站副本
  assert.equal(sent.content, "（上一轮模型只输出了思考，没有正文）");
  assert.ok(!/log\/S\/ap/.test(sent.content), "沙拉文本不许回传");
});
