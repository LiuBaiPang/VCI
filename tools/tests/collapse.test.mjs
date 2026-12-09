/**
 * 长气泡折叠（P1-④ 的一半：先保证"能收起"这条已有的行为不被改坏）。
 * 覆盖 0.32.1 引入的 threshold 参数：过程轮 150px、最终正文 560px。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { extractFunction, loadSource, makeBubbleDom, stubDocument } from "./load-app-fns.mjs";

const src = loadSource();
const clampLongBubble = eval(`(${extractFunction(src, "clampLongBubble")})`);
globalThis.document = stubDocument;

test("过程轮阈值 150：超过即收起，且收起高度就是 150px", () => {
  const { div, bubble, btn } = makeBubbleDom(300);
  clampLongBubble(div, 150);
  assert.equal(bubble.classList.contains("clamped"), true, "应收起");
  assert.equal(bubble.style.maxHeight, "150px", "内联 max-height 必须覆盖 CSS 写死的 560px");
  assert.ok(btn(), "必须有展开按钮");
  assert.equal(btn().textContent, "展开全文 ▾");
});

test("最终正文阈值 560：300px 不收起、不出按钮", () => {
  const { div, bubble, btn } = makeBubbleDom(300);
  clampLongBubble(div, 560);
  assert.equal(bubble.classList.contains("clamped"), false);
  assert.equal(btn(), null, "短内容不该有多余按钮");
});

test("最终正文 700px：按 560px 收起", () => {
  const { div, bubble } = makeBubbleDom(700);
  clampLongBubble(div, 560);
  assert.equal(bubble.classList.contains("clamped"), true);
  assert.equal(bubble.style.maxHeight, "560px");
});

test("按钮三态往返：收起 → 展开 → 再收起，文案与高度都跟着走", () => {
  const { div, bubble, btn } = makeBubbleDom(300);
  clampLongBubble(div, 150);
  const b = btn();
  b.onclick(); // 展开
  assert.equal(bubble.classList.contains("clamped"), false);
  assert.equal(bubble.style.maxHeight, "", "展开后要清掉内联高度，否则还是被 CSS 兜住");
  assert.equal(b.textContent, "收起 ▴");
  b.onclick(); // 再收起
  assert.equal(bubble.classList.contains("clamped"), true);
  assert.equal(bubble.style.maxHeight, "150px");
  assert.equal(b.textContent, "展开全文 ▾");
});

test("幂等：同一气泡重复调用不会重复挂按钮", () => {
  const { div, btn } = makeBubbleDom(300);
  clampLongBubble(div, 150);
  const first = btn();
  clampLongBubble(div, 150);
  assert.equal(btn(), first, "必须还是同一个按钮节点");
});

test("缺 .bubble 时不抛异常（气泡结构可能被别的改动破坏）", () => {
  const div = { dataset: {}, appendChild() {}, querySelector: () => null };
  assert.doesNotThrow(() => clampLongBubble(div, 150));
});

test("阈值参数是可选的：不传时退回 560（老调用点兼容）", () => {
  const { div, bubble } = makeBubbleDom(700);
  clampLongBubble(div);
  assert.equal(bubble.classList.contains("clamped"), true);
  assert.equal(bubble.style.maxHeight, "560px");
});
