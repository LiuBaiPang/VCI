/**
 * 任务收件箱（P4-⑫）。
 *
 * 要守住的不变量：
 *   1. 进程被杀（没走到 finish）时 _active 必须留下来 → 下次启动能判定"中断"
 *   2. finish 必须同时写回执 **并** 删掉 _active，否则每次启动都会误报中断
 *   3. 回执数量有上限，不能把工作区塞满
 *   4. "已看过"按工作区隔离，且只播报新的，不重复刷屏
 *   5. 任何文件读写异常都不能把启动流程带崩
 */
import test from "node:test";
import assert from "node:assert/strict";
import { extractAssignment, extractFunction, loadSource } from "./load-app-fns.mjs";

const src = loadSource();

// ---- 桩：内存文件系统 + State + localStorage ----
let fsStore = {};
let lsStore = {};
globalThis.Bridge = {
  fsRead: p => (p in fsStore ? { ok: true, content: fsStore[p] } : { ok: false, error: "ENOENT" }),
  fsWrite: (p, c) => { fsStore[p] = String(c); return { ok: true }; },
  fsDelete: p => { delete fsStore[p]; return { ok: true }; },
};
globalThis.State = { workspace: "/sdcard/VCodingProjects", sessionId: "s1" };
globalThis.localStorage = {
  getItem: k => (k in lsStore ? lsStore[k] : null),
  setItem: (k, v) => { lsStore[k] = String(v); },
};
globalThis.warnCtx = () => {};

const objSrc = extractAssignment(src, "TaskInbox").replace(/^(?:const|let|var)\s+TaskInbox\s*=\s*/, "");
const TaskInbox = eval(`(${objSrc})`);
const deliverTaskInbox = eval(`(${extractFunction(src, "deliverTaskInbox")})`);

const ACTIVE = "/sdcard/VCodingProjects/.vci/tasks/_active.json";
const RECEIPTS = "/sdcard/VCodingProjects/.vci/tasks/receipts.json";
const reset = () => { fsStore = {}; lsStore = {}; };

test("begin 会留下「在跑」标记——这是进程被杀后判定中断的唯一依据", () => {
  reset();
  TaskInbox.begin("重构登录页");
  assert.ok(fsStore[ACTIVE], "_active.json 必须存在");
  const a = JSON.parse(fsStore[ACTIVE]);
  assert.equal(a.brief, "重构登录页");
  assert.equal(a.rounds, 0);
  assert.equal(a.sessionId, "s1");
});

test("progress 更新轮数（断在第几轮要有据可查）", () => {
  reset();
  TaskInbox.begin("t");
  TaskInbox.progress(3);
  assert.equal(JSON.parse(fsStore[ACTIVE]).rounds, 3);
  TaskInbox.progress(7);
  assert.equal(JSON.parse(fsStore[ACTIVE]).rounds, 7);
});

test("finish 写回执 + 删 _active（少一个都会出问题）", () => {
  reset();
  TaskInbox.begin("跑测试");
  TaskInbox.progress(5);
  const r = TaskInbox.finish(true, "任务完成");
  assert.equal(fsStore[ACTIVE], undefined, "finish 后 _active 必须删掉，否则下次启动会误报中断");
  assert.ok(fsStore[RECEIPTS], "回执必须写盘");
  const list = JSON.parse(fsStore[RECEIPTS]);
  assert.equal(list.length, 1);
  assert.equal(list[0].rounds, 5, "回执要带上断点轮数");
  assert.equal(list[0].ok, true);
  assert.equal(r.brief, "跑测试");
});

test("回执数量有上限（20 条），不会把工作区塞满", () => {
  reset();
  for (let i = 0; i < 30; i++) { TaskInbox.begin("t" + i); TaskInbox.finish(true, "d" + i); }
  assert.equal(JSON.parse(fsStore[RECEIPTS]).length, 20);
  assert.equal(JSON.parse(fsStore[RECEIPTS])[0].brief, "t10", "淘汰的是最老的");
});

test("scan：_active 还在 = 中断；finish 后 = 不再报中断", () => {
  reset();
  TaskInbox.begin("被打断的任务");
  TaskInbox.progress(4);
  let s = TaskInbox.scan();
  assert.ok(s.interrupted, "进程没走到 finish，scan 必须报中断");
  assert.equal(s.interrupted.rounds, 4);

  TaskInbox.finish(true, "完成");
  s = TaskInbox.scan();
  assert.equal(s.interrupted, null, "finish 之后不能再报中断");
});

test("scan：只播报「新完成」的回执，且看过之后不再重复", () => {
  reset();
  TaskInbox.begin("a"); TaskInbox.finish(true, "done-a");
  let s = TaskInbox.scan();
  assert.equal(s.receipts.length, 1, "第一次要播报");

  s = TaskInbox.scan();
  assert.equal(s.receipts.length, 0, "已经看过，不能再播报第二次");
});

test("scan：按工作区隔离，A 的已读状态不影响 B", () => {
  reset();
  TaskInbox.begin("a"); TaskInbox.finish(true, "x");
  TaskInbox.scan(); // 在工作区 A 看过
  State.workspace = "/sdcard/Other";
  const s = TaskInbox.scan();
  assert.equal(s.receipts.length, 0, "B 工作区没有回执");
  State.workspace = "/sdcard/VCodingProjects";
});

test("文件损坏 / 读失败时不抛异常（启动流程不能被带崩）", () => {
  reset();
  fsStore[ACTIVE] = "{这不是 JSON";
  fsStore[RECEIPTS] = "[broken";
  let threw = false;
  try { TaskInbox.scan(); TaskInbox.finish(true, "x"); } catch (e) { threw = true; }
  assert.equal(threw, false, "坏文件必须被吞掉并留痕，不能冒泡到启动流程");
});

test("没有工作区时 scan 返回空（不猜路径）", () => {
  reset();
  State.workspace = "";
  const s = TaskInbox.scan();
  assert.deepEqual(s, { interrupted: null, receipts: [] });
  State.workspace = "/sdcard/VCodingProjects";
});

test("deliverTaskInbox 把中断与完成都递到聊天里", () => {
  reset();
  const shown = [];
  globalThis.addMsg = (role, text) => { shown.push(text); return null; };

  TaskInbox.begin("写一份报告"); TaskInbox.progress(6);
  deliverTaskInbox();
  assert.equal(shown.length, 1, "中断要播报");
  assert.match(shown[0], /上次任务没能跑完/);
  assert.match(shown[0], /第 6 轮/, "要说明断在第几轮");

  shown.length = 0;
  TaskInbox.finish(true, "任务完成");
  deliverTaskInbox();
  assert.equal(shown.length, 1, "完成也要播报");
  assert.match(shown[0], /上次任务已完成/);

  shown.length = 0;
  deliverTaskInbox();
  assert.equal(shown.length, 0, "看过了就不能再刷一遍");

  delete globalThis.addMsg;
});
