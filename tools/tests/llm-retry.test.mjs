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
