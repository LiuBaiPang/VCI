/**
 * 模型请求失败分类与退避（P1-⑤）。
 *
 * 核心不变量：**4xx（除 408/429）绝不重试**——配置错、Key 失效、请求体非法，
 * 重试只会白烧额度；而 429/5xx/网络必须重试，否则一次抖动就把整轮任务打断。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { extractFunction, loadSource } from "./load-app-fns.mjs";

const src = loadSource();
const classifyLlmFailure = eval(`(${extractFunction(src, "classifyLlmFailure")})`);
const llmRetryDelay = eval(`(${extractFunction(src, "llmRetryDelay")})`);
// 0.46.1：callLLM 里新引用了 isReasoningModel（推理模型不发温度），
// 不抠进来的话 eval 出的 callLLM 调用时会 ReferenceError，错误信息对不上断言。
const isReasoningModel = eval(`(${extractFunction(src, "isReasoningModel")})`);
// 0.46.2：callLLM 还引用了思考模式解析与出站整形，同样要抠进来（调用时按词法作用域解析）
const stripSpecialTokens = eval(`(${extractFunction(src, "stripSpecialTokens")})`);
const supportsThinkingToggle = eval(`(${extractFunction(src, "supportsThinkingToggle")})`);
const needsReasoningEcho = eval(`(${extractFunction(src, "needsReasoningEcho")})`);
const resolveThinking = eval(`(${extractFunction(src, "resolveThinking")})`);
const saladCore = eval(`(${extractFunction(src, "saladCore")})`);
const reasoningSalad = eval(`(${extractFunction(src, "reasoningSalad")})`);
const toWireMessages = eval(`(${extractFunction(src, "toWireMessages")})`);
// 「停止后不许重试」这条不变量长在 callLLM 里，得把它整只抠出来才能测。
// extractFunction 从 `function callLLM(` 开始切，**会把 async 关键字切掉**，
// 不补回去的话函数体里的 await 直接 SyntaxError。
const callLLM = eval(`(async ${extractFunction(src, "callLLM")})`);

const retryable = (res) => classifyLlmFailure(res).retryable;

test("瞬时失败必须可重试", () => {
  assert.equal(retryable({ status: -1, error: "timeout" }), true, "网络/超时");
  assert.equal(retryable({ status: 429 }), true, "限流");
  assert.equal(retryable({ status: 408 }), true, "请求超时");
  assert.equal(retryable({ status: 500 }), true, "服务端错误");
  assert.equal(retryable({ status: 502 }), true, "网关错误");
  assert.equal(retryable({ status: 503 }), true, "过载");
});

test("配置/请求类错误绝不重试", () => {
  assert.equal(retryable({ status: 400 }), false, "请求体非法");
  assert.equal(retryable({ status: 401 }), false, "Key 无效");
  assert.equal(retryable({ status: 403 }), false, "无权限");
  assert.equal(retryable({ status: 404 }), false, "路径错");
  assert.equal(retryable({ status: 422 }), false, "参数错");
});

test("分类名可用于日志与错误归因", () => {
  assert.equal(classifyLlmFailure({ status: -1 }).kind, "network");
  assert.equal(classifyLlmFailure({ status: 429 }).kind, "rate_limited");
  assert.equal(classifyLlmFailure({ status: 503 }).kind, "overloaded");
  assert.equal(classifyLlmFailure({ status: 500 }).kind, "server_error");
  assert.equal(classifyLlmFailure({ status: 401 }).kind, "client_error");
  assert.equal(classifyLlmFailure({ status: -1 }).detail, undefined, "没带 detail 也不该炸");
});

test("退避是指数的，且带随机抖动（防同时醒来再撞限流）", () => {
  const d0 = llmRetryDelay(0), d1 = llmRetryDelay(1);
  // 基数 500 / 1000，抖动 [0,500)
  assert.ok(d0 >= 500 && d0 < 1000, `第 1 次重试应落在 [500,1000)，实际 ${d0}`);
  assert.ok(d1 >= 1000 && d1 < 1500, `第 2 次重试应落在 [1000,1500)，实际 ${d1}`);
  // 抖动确实存在：连抽 20 次不能全是同一个值
  const seen = new Set();
  for (let i = 0; i < 20; i++) seen.add(llmRetryDelay(0));
  assert.ok(seen.size > 1, "20 次抽样应出现不同延迟（否则抖动没生效）");
});

/**
 * 停止 / 立即引导 之后**绝不许再重试**。
 *
 * 背景：点「停止」会 cancelInflight 掐掉在途请求 → 返回 status -1 →
 * 被 classifyLlmFailure 判成「网络错误·可重试」→ 于是又发一次。
 * 结果是打断要等重试耗尽才生效，观感正是「点了没反应」
 * （0.40.0 加重试时把停止的响应性弄丢了）。这条测试盯着那个回归。
 */
test("agentAbort 后 callLLM 不再发第二次请求", async () => {
  const real = {
    getApiConfig: globalThis.getApiConfig, AGENT_TOOLS: globalThis.AGENT_TOOLS,
    Bridge: globalThis.Bridge, State: globalThis.State, warnCtx: globalThis.warnCtx,
    recordCacheUsage: globalThis.recordCacheUsage, normalizeLlmMessage: globalThis.normalizeLlmMessage,
  };
  let calls = 0;
  globalThis.getApiConfig = () => ({ baseUrl: "http://x/v1", apiKey: "k", model: "m",
    temperature: 0.3, contextWindow: 64000, maxTokens: 0, maxRounds: 40, reqTimeout: 30, vision: false });
  globalThis.AGENT_TOOLS = [];
  globalThis.State = { agentAbort: false };
  globalThis.warnCtx = () => {};
  globalThis.recordCacheUsage = () => {};
  globalThis.normalizeLlmMessage = (d) => d;
  globalThis.Bridge = {
    // 模拟「在途请求被 cancelInflight 掐掉」：返回可重试的 status -1，并置起中止标志
    httpPost: async () => { calls++; globalThis.State.agentAbort = true; return { status: -1, error: "Canceled" }; },
  };
  try {
    await assert.rejects(() => callLLM([{ role: "user", content: "hi" }]), /已被用户中断/,
      "应以「已被用户中断」结束，而不是走完重试");
    assert.equal(calls, 1, "★ 只许发 1 次——再发一次就是「点了停止还在跑」");
  } finally {
    Object.assign(globalThis, real);
  }
});

test("对照组：没有中止标志时，可重试失败仍然重试满 3 次", async () => {
  const real = {
    getApiConfig: globalThis.getApiConfig, AGENT_TOOLS: globalThis.AGENT_TOOLS,
    Bridge: globalThis.Bridge, State: globalThis.State, warnCtx: globalThis.warnCtx,
    recordCacheUsage: globalThis.recordCacheUsage, normalizeLlmMessage: globalThis.normalizeLlmMessage,
  };
  let calls = 0;
  globalThis.getApiConfig = () => ({ baseUrl: "http://x/v1", apiKey: "k", model: "m",
    temperature: 0.3, contextWindow: 64000, maxTokens: 0, maxRounds: 40, reqTimeout: 30, vision: false });
  globalThis.AGENT_TOOLS = [];
  globalThis.State = { agentAbort: false };
  globalThis.warnCtx = () => {};
  globalThis.recordCacheUsage = () => {};
  globalThis.normalizeLlmMessage = (d) => d;
  globalThis.Bridge = { httpPost: async () => { calls++; return { status: -1, error: "boom" }; } };
  try {
    await assert.rejects(() => callLLM([{ role: "user", content: "hi" }]), /网络错误/);
    assert.equal(calls, 3, "没中止就该重试满 3 次（否则一次抖动就断整轮任务）");
  } finally {
    Object.assign(globalThis, real);
  }
});
