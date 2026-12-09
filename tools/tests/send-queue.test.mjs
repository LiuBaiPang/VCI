/**
 * 运行中排队发送（0.42.0）。
 *
 * 要守住的不变量：
 *   1. 从会话文件恢复的队列必须被清洗——坏数据不能带崩启动，也不能把空消息排进去
 *   2. 队列有上限，不能把会话文件撑爆
 *   3. **drain 时先等到真正要发的那一刻才出队**——
 *      如果先 shift 再延迟启动，期间用户手动开了新任务，那条消息就凭空消失了
 */
import test from "node:test";
import assert from "node:assert/strict";
import { extractFunction, loadSource } from "./load-app-fns.mjs";

const src = loadSource();

// 上限从源码里取，避免测试里写死一个和代码不一致的数字
const SEND_QUEUE_MAX = Number((src.match(/const SEND_QUEUE_MAX\s*=\s*(\d+)/) || [])[1]);
assert.ok(Number.isFinite(SEND_QUEUE_MAX), "源码里没找到 SEND_QUEUE_MAX");

const normalizeSendQueue = eval(`(${extractFunction(src, "normalizeSendQueue")})`);
const drainSendQueue = eval(`(${extractFunction(src, "drainSendQueue")})`);

// ---- 桩 ----
let calls;
const reset = () => {
  calls = { agentLoop: [], saveChat: 0, render: 0 };
  globalThis.State = { agentRunning: false, sendQueue: [] };
  globalThis.pendingAsk = null;
  globalThis.pendingPlan = null;
  globalThis.warnCtx = () => {};
  globalThis.saveChat = () => { calls.saveChat++; };
  globalThis.renderSendQueue = () => { calls.render++; };
  globalThis.agentLoop = (text, images) => { calls.agentLoop.push({ text, images }); };
};

test("normalizeSendQueue：非数组 / 坏数据一律清空，不冒泡", () => {
  assert.deepEqual(normalizeSendQueue(null), []);
  assert.deepEqual(normalizeSendQueue(undefined), []);
  assert.deepEqual(normalizeSendQueue("nope"), []);
  assert.deepEqual(normalizeSendQueue(42), []);
  assert.deepEqual(normalizeSendQueue({ text: "x" }), []);
  assert.deepEqual(normalizeSendQueue([null, 1, "str", { nope: 1 }]), []);
  assert.deepEqual(normalizeSendQueue([""]), []);
  assert.deepEqual(normalizeSendQueue([{ text: "   " }]), [], "全空白的不要");
});

test("normalizeSendQueue：只留文本，trim 后保序", () => {
  const out = normalizeSendQueue([
    { text: "  第一条  ", at: 111 },
    { text: "第二条" },
    { text: 123 },
    { text: "第三条", at: 333 },
  ]);
  assert.deepEqual(out.map(o => o.text), ["第一条", "第二条", "第三条"]);
  assert.equal(out[0].at, 111, "合法时间戳要保留");
  assert.equal(out[2].at, 333);
});

test("normalizeSendQueue：缺时间戳时补一个正数（不能是 0/NaN）", () => {
  const out = normalizeSendQueue([{ text: "a" }, { text: "b", at: "not-a-number" }]);
  assert.ok(out.every(o => Number(o.at) > 0));
});

test("normalizeSendQueue：上限 SEND_QUEUE_MAX，且保留最前面的", () => {
  const raw = Array.from({ length: SEND_QUEUE_MAX + 10 }, (_, i) => ({ text: "msg" + i }));
  const out = normalizeSendQueue(raw);
  assert.equal(out.length, SEND_QUEUE_MAX);
  assert.equal(out[0].text, "msg0", "淘汰的是最后加进来的，不是先到的");
  assert.equal(out[out.length - 1].text, "msg" + (SEND_QUEUE_MAX - 1));
});

test("drainSendQueue：延迟期间用户又开了任务 → 那条消息不能丢", () => {
  reset();
  const timers = [];
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn) => { timers.push(fn); return 0; };
  try {
    State.sendQueue = [{ text: "排队的活儿", at: 1 }];
    drainSendQueue();
    assert.equal(timers.length, 1, "要排一个延时启动");
    assert.equal(calls.agentLoop.length, 0, "延时到之前不能发");
    assert.equal(State.sendQueue.length, 1, "也还没出队");

    State.agentRunning = true; // 延时窗口里用户手动开了新任务
    timers.forEach(fn => fn());
    assert.equal(calls.agentLoop.length, 0, "被占用时不该发");
    assert.equal(State.sendQueue.length, 1, "★ 消息必须还在队列里——先 shift 再延时就会在这一步丢掉");
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

test("drainSendQueue：空闲时正常出队并接着跑", () => {
  reset();
  const timers = [];
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn) => { timers.push(fn); return 0; };
  try {
    State.sendQueue = [{ text: "第一条", at: 1 }, { text: "第二条", at: 2 }];
    drainSendQueue();
    timers.forEach(fn => fn());
    assert.equal(calls.agentLoop.length, 1);
    assert.equal(calls.agentLoop[0].text, "第一条", "先进先出");
    assert.deepEqual(State.sendQueue.map(q => q.text), ["第二条"], "只出队一条");
    assert.ok(calls.saveChat > 0 && calls.render > 0, "出队后要刷新 UI 与存档");
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

test("drainSendQueue：队列空 / 正在等回答 → 什么都不做，不排定时器", () => {
  reset();
  const timers = [];
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn) => { timers.push(fn); return 0; };
  try {
    drainSendQueue();
    assert.equal(timers.length, 0, "队列空不该排延时");

    State.sendQueue = [{ text: "x", at: 1 }];
    State.agentRunning = true;
    drainSendQueue();
    assert.equal(timers.length, 0, "运行中不重复排");

    State.agentRunning = false;
    globalThis.pendingAsk = { resolve() {} };
    drainSendQueue();
    assert.equal(timers.length, 0, "在等用户回答时不能自动开新任务");
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});
