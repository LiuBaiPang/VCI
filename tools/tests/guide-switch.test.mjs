/**
 * 引导开关 + 排队消息的三个处理按钮（0.45.0）。
 *
 * 要守住的不变量：
 *   1. `sendRoute` 是这条功能的**规格表**——亮/灭 × 空闲/运行 四种组合各归各位，
 *      尤其是「空闲时两种状态都直接发」，别把排队做到空闲路径上
 *   2. 每条排队消息必须画出 **立即引导 / 修改编辑 / 取消发送** 三个按钮——
 *      用户装完找不到入口就是这类问题
 *   3. 立即引导在运行中走「打断 + 挂 guidePending」，**不能在调用处直接 agentLoop**
 *      （上一轮还在收尾，两边会抢同一个会话）
 */
import test from "node:test";
import assert from "node:assert/strict";
import { extractFunction, loadSource } from "./load-app-fns.mjs";

const src = loadSource();
const sendRoute = eval(`(${extractFunction(src, "sendRoute")})`);
const renderSendQueue = eval(`(${extractFunction(src, "renderSendQueue")})`);
const queueItemGuideNow = eval(`(${extractFunction(src, "queueItemGuideNow")})`);
const queueItemEdit = eval(`(${extractFunction(src, "queueItemEdit")})`);
const queueItemDrop = eval(`(${extractFunction(src, "queueItemDrop")})`);

// ---------- 桩：DOM + 全局 ----------
function makeEl(tag) {
  const cls = new Set();
  const el = {
    tag, className: "", textContent: "", title: "", children: [], _html: "",
    classList: {
      add: c => cls.add(c),
      remove: c => cls.delete(c),
      contains: c => cls.has(c),
      toggle: (c, on) => { on ? cls.add(c) : cls.delete(c); },
    },
    appendChild(c) { this.children.push(c); return c; },
  };
  Object.defineProperty(el, "innerHTML", {
    get() { return this._html; },
    set(v) { this._html = String(v); if (this._html === "") this.children = []; },
  });
  return el;
}

function walk(el, out = []) {
  out.push(el);
  for (const c of el.children || []) walk(c, out);
  return out;
}

function labels(el) {
  return walk(el).filter(e => e.textContent).map(e => e.textContent);
}

let box, input, calls;

function setup(queue) {
  box = makeEl("div");
  box.classList.add("hidden");
  input = makeEl("textarea");
  calls = { agentLoop: [], abort: 0, save: 0, toast: [] };
  globalThis.$ = id => (id === "sendQueue" ? box : id === "chatInput" ? input : null);
  globalThis.document = { createElement: t => makeEl(t) };
  globalThis.State = {
    workspace: "/sdcard/VCodingProjects",
    sendQueue: queue || [],
    agentRunning: false,
    guidePending: null,
    guideNow: false,
  };
  globalThis.saveChat = () => { calls.save++; };
  globalThis.toast = m => { calls.toast.push(m); };
  globalThis.abortAgent = () => { calls.abort++; };
  globalThis.agentLoop = (t, i) => { calls.agentLoop.push({ t, i }); };
  // 动作函数内部互相调用的是自由变量，要指到我们抽出来的这份
  globalThis.renderSendQueue = renderSendQueue;
}

test("sendRoute 规格表：空闲两种都直接发；运行中才分引导/排队", () => {
  assert.equal(sendRoute(false, false), "send", "空闲 + 引导灭 → 直接发");
  assert.equal(sendRoute(false, true), "send", "空闲 + 引导开 → 也是直接发（排队没意义）");
  assert.equal(sendRoute(true, false), "queue", "运行中 + 引导灭 → 排队");
  assert.equal(sendRoute(true, true), "guide", "运行中 + 引导开 → 立即引导");
});

test("renderSendQueue：每条排队消息画出三个处理按钮", () => {
  setup([{ text: "再加一个 SQLite 数据库", at: 1 }]);
  renderSendQueue();
  assert.equal(box.classList.contains("hidden"), false, "有排队必须显示");
  const t = labels(box);
  for (const want of ["立即引导", "修改编辑", "取消发送"]) {
    assert.ok(t.includes(want), `缺按钮「${want}」，实际：${t.join("|")}`);
  }
  assert.ok(t.some(x => x.includes("再加一个 SQLite 数据库")), "消息正文要画出来");
  assert.ok(t.some(x => x.includes("排队 1 条")), "条数标签要有");
});

test("renderSendQueue：队列为空 → 隐藏且清空", () => {
  setup([{ text: "x", at: 1 }]);
  renderSendQueue();
  assert.equal(box.classList.contains("hidden"), false);
  State.sendQueue = [];
  renderSendQueue();
  assert.equal(box.classList.contains("hidden"), true, "空了要藏起来");
  assert.equal(box.innerHTML, "", "空了要清干净");
});

test("取消发送 → 从队列移除并存档", () => {
  setup([{ text: "a", at: 1 }, { text: "b", at: 2 }]);
  renderSendQueue();
  queueItemDrop(0);
  assert.deepEqual(State.sendQueue.map(q => q.text), ["b"], "只删选中的那条");
  assert.ok(calls.save > 0, "改了队列要存档");
  assert.ok(calls.toast.some(m => m.includes("已取消发送")));
  assert.equal(labels(box).filter(x => x === "取消发送").length, 1, "重画后按钮数要跟着变");
});

test("修改编辑 → 取回到输入框，且不自动发", () => {
  setup([{ text: "原来的话", at: 1 }]);
  renderSendQueue();
  queueItemEdit(0);
  assert.equal(input.value, "原来的话", "正文要回填到输入框");
  assert.equal(State.sendQueue.length, 0, "取回即出队");
  assert.equal(calls.agentLoop.length, 0, "★ 不能自动发——改一半被送出去就糟了");
  assert.equal(box.classList.contains("hidden"), true, "队列空了要藏");
});

test("立即引导（运行中）→ 打断 + 挂 guidePending，不在这里直接 agentLoop", () => {
  setup([{ text: "先干这个", at: 1 }]);
  State.agentRunning = true;
  renderSendQueue();
  queueItemGuideNow(0);
  assert.equal(State.sendQueue.length, 0, "出队");
  assert.deepEqual(State.guidePending, { text: "先干这个", images: null }, "★ 挂到 guidePending 交给 finally");
  assert.equal(calls.abort, 1, "要打断当前任务");
  assert.equal(calls.agentLoop.length, 0,
    "★ 调用处不能直接 agentLoop——上一轮还在收尾，会抢同一个会话");
  assert.ok(calls.toast.some(m => m.includes("打断")));
});

test("立即引导（空闲）→ 直接发，不走打断", () => {
  setup([{ text: "直接发", at: 1 }]);
  State.agentRunning = false;
  renderSendQueue();
  queueItemGuideNow(0);
  assert.equal(calls.agentLoop.length, 1, "空闲就直接起跑");
  assert.equal(calls.agentLoop[0].t, "直接发");
  assert.equal(calls.abort, 0, "没东西可打断");
  assert.equal(State.guidePending, null, "不该留 guidePending");
});
