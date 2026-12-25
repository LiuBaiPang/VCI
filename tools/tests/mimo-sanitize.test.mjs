/**
 * mimo 乱码处置（0.46.2）。
 *
 * 实测结论（真实 mimo-v2.6-flash + 18 个真实工具，线上真实 callLLM 代码，多轮 agent 循环，每组 16 次）：
 *   · mimo 每个回合约一成几的概率间歇性输出乱码（思维链沙拉 / 正文乱码 / 工具调用格式漏进正文 / 空回复），
 *     与历史回传方式无关 —— 上游不稳；
 *   · 关思考更糟（3/16 跑完）；开思考 + 「检测→丢弃→重试」自愈 16/16 跑完、历史零乱码。
 *
 * 核心不变量：
 *   1) 思维链**绝不**被改写成正文（旧版 🧠 伪正文是历史污染源）；
 *   2) 乱码/空回合能被检测出来（坏回合不进历史、触发自愈重试），且不误伤表格/路径/代码块；
 *   3) 出站消息不回传乱码思维链，旧脏数据被清空；
 *   4) 思考模式 auto 不带 thinking 字段（沿用服务端默认），只有用户显式选择或自愈末次重试才带。
 */import test from "node:test";
import assert from "node:assert/strict";
import { extractFunction, loadSource } from "./load-app-fns.mjs";

const src = loadSource();
const F = (n) => eval(`(${extractFunction(src, n)})`);
// 注意定义顺序：后面的函数体在**调用时**按词法作用域解析前面的，必须先有模块级绑定。
const stripSpecialTokens = F("stripSpecialTokens");
const looksTokenSalad = F("looksTokenSalad");
const isReasoningModel = F("isReasoningModel");
const supportsThinkingToggle = F("supportsThinkingToggle");
const needsReasoningEcho = F("needsReasoningEcho");
const resolveThinking = F("resolveThinking");
const saladCore = F("saladCore");
const reasoningSalad = F("reasoningSalad");
const contentSalad = F("contentSalad");
const badLlmTurnReason = F("badLlmTurnReason");
const toWireMessages = F("toWireMessages");
const normalizeLlmMessage = F("normalizeLlmMessage");

// ---------- 真实乱码样本（用户截图 + 真接口复现采集）----------
const REAL_SALAD_REASONING = [
  // 用户手机截图（mimo 实机）
  "Model — needs — static... model might must needs — static config → needs needs — (... — — static —... model model需要 — static static/ ( needs has... — needs needs would must... names staticstatic — static static static —/ model — must hardcoded hardcoded ( → will needs ( statically...... —. → needs only needs checks would statically a that-...:\n\n... a, :///: check no, —>,",
  // 真接口复现：.js 沙拉
  "/src  ;.json....js`; ';  **_path  ﻿ (</ .js.json**    .json`'; \">< .js,.js/index.js<//index.js](.js.js</</.js.js.js  .js  .js.js.js.js</.js.js.js.js     .js.js.js.js.js.js.js.js.js</](</.js.js.js.js/static/static.js.js.js.js.js .js</.js.js (</ (.js.js.js</.",
  // 真接口复现：标点 + 中英混杂沙拉
  ", read,...**..... read:   here.'s,... and...: the,.:,,:.先读 read, 要，,,没有未执行查询,>  :   NOT查询,, actual 未没没没没未未执行,,，不符合没 query query,,未未执行查询，，执行**执行,,**没没有没有查询query,没有查询执行, actual执行没未执行**没执行没有询问的,,未没没没有 not未未。  ... output.<<function=fs_read><parameter=wsT%5M(Z!/*&@",
];
const REAL_SALAD_CONTENT = ".js.js.js.js\n\n2.js.js.js.js...\n\n:,.js.....,....\n\n.js.的 and：看里两个里强强。\n\n。是强的的。的的。\n<问题。\n\nlet me read the src directory.</think>\n";
const NORMAL_REASONING = [
  "用户要求列出 /sdcard 目录。这是一个简单的文件系统操作，我可以直接调用 fs_list 函数来完成这个任务。接下来我会先看看目录结构，再决定要不要继续读取其中的配置文件，最后把结果整理成清单告诉用户。",
  "The user wants me to review the project for hardcoded model names. I should first list the directory, then read each source file that might reference a model, and finally summarize which files need to become configurable. Let me start with the root directory listing and look at app.js and config.json.",
];
const TABLE_CONTENT = "## 检查结果\n\n| 文件 | 内容 |\n|---|---|\n| `app.js` | 含写死的 `MODELS` |\n| `config.json` | 含写死的 `MODELS` |\n| `README.md` | 含写死的 `MODELS` |\n| `src/models.js` | 含写死的 `MODELS` |\n| `src/router.js` | 含写死的 `MODELS` |\n\n结论：5 个文件内容完全相同，需要统一抽到配置里。";

// ---------- 入站清污（不变）----------
test("特殊 token 被剥掉，普通文本不动", () => {
  assert.equal(stripSpecialTokens("你好<|end|>世界"), "你好世界");
  assert.equal(stripSpecialTokens("<think>想一想</think>答案"), "想一想答案");
  assert.equal(stripSpecialTokens("if (a < b && c > d) return;"), "if (a < b && c > d) return;");
});

test("token 哨兵能认出 token 沙拉", () => {
  assert.equal(looksTokenSalad("android-h</></>/></ --100;;</"), true);
  assert.equal(looksTokenSalad("正常回答，带 <b>标签</b> 也没事"), false);
});

// ---------- 乱码检测（真实样本校准）----------
test("真实思维链乱码样本全部命中", () => {
  REAL_SALAD_REASONING.forEach((t, i) => assert.equal(reasoningSalad(t), true, "样本 " + i + " 漏报"));
});

test("正常思维链不误报", () => {
  NORMAL_REASONING.forEach((t, i) => assert.equal(reasoningSalad(t), false, "正常样本 " + i + " 被误报"));
  assert.equal(reasoningSalad(""), false);
  assert.equal(reasoningSalad("短"), false);
});

test("正文：真乱码命中，Markdown 表格 / 代码块 / 分隔线不误报", () => {
  assert.equal(contentSalad(REAL_SALAD_CONTENT), true);
  assert.equal(contentSalad(TABLE_CONTENT), false, "表格行合法地重复，不能当乱码");
  // 真接口复现过的误报：最终总结里列了一串同前缀的文件路径
  assert.equal(contentSalad("已检查完毕。项目里所有文件内容如下（每个文件都只有两行）：\n\n## 发现的写死配置\n\n**涉及文件（4 个，内容完全相同）：**\n- `/sdcard/VCodingProjects/demo/app.js`\n- `/sdcard/VCodingProjects/demo/config.json`\n- `/sdcard/VCodingProjects/demo/src/models.js`\n- `/sdcard/VCodingProjects/demo/src/router.js`\n\n这些文件里都写死了 MODELS 与 STATIC_DIR，建议抽到统一配置。"), false, "路径前缀重复不是乱码");
  // 真接口复现过的非思考模式乱码：工具调用格式漏进正文
  const LEAK = ("<tool_call>>/echo/;/echoecho;;;//;;;;;;;;;;;;;;:;/src;;;;.js.js.js:.js;;////>\n;:;/\n</</></></></</</></></></> shell/ shell &&;><>></</: the the/ the the/ have>");
  assert.equal(looksTokenSalad(LEAK), true, "工具调用格式漏进正文 → 坏回合（走 badLlmTurnReason 的 token 哨兵）");
  assert.equal(badLlmTurnReason({ role: "assistant", content: LEAK }), "正文乱码");
  assert.equal(looksTokenSalad("我来解释 <tool_call> 标签的用法"), true, "宁可多重试一次，也不让格式残片进历史");
  assert.equal(contentSalad("说明：\n```js\nconst a = 1;\nconst a = 1;\nconst a = 1;\nconst a = 1;\nconst a = 1;\n```\n--------------------\n完成。"), false);
});

// ---------- 坏回合判定 ----------
test("坏回合：没有正文且没有工具 / 正文乱码 / 思维链乱码；正常回合与工具回合放行", () => {
  assert.equal(badLlmTurnReason({ role: "assistant", content: "", reasoning_content: "只有思考" }), "没有正文");
  assert.equal(badLlmTurnReason({ role: "assistant", content: "  " }), "没有正文");
  assert.equal(badLlmTurnReason(null), "空响应");
  assert.equal(badLlmTurnReason({ role: "assistant", content: REAL_SALAD_CONTENT }), "正文乱码");
  assert.equal(badLlmTurnReason({ role: "assistant", content: "ok", reasoning_content: REAL_SALAD_REASONING[0] }), "思维链乱码");
  // 放行
  assert.equal(badLlmTurnReason({ role: "assistant", content: "完成了。", reasoning_content: NORMAL_REASONING[0] }), "");
  assert.equal(badLlmTurnReason({ role: "assistant", content: "", tool_calls: [{ id: "c1", function: { name: "fs_list", arguments: "{}" } }] }), "");
  assert.equal(badLlmTurnReason({ role: "assistant", content: TABLE_CONTENT }), "");
});

// ---------- normalize：不再把思维链改写成正文 ----------
test("normalize：正文为空时 content 保持为空，思维链留在 reasoning_content", () => {
  const out = normalizeLlmMessage({
    choices: [{ message: { role: "assistant", content: "", reasoning_content: "先想步骤<|end|>再作答" } }],
  });
  assert.equal(out.content, "", "★ 思维链不许冒充正文");
  assert.equal(out.reasoning_content, "先想步骤再作答", "思维链只剥特殊 token，不改写");
});

test("normalize：null content → 空串；普通正文只剥 token；数组 content 与 delta 也过清污", () => {
  assert.equal(normalizeLlmMessage({ choices: [{ message: { role: "assistant", content: null, tool_calls: [] } }] }).content, "");
  assert.equal(normalizeLlmMessage({ choices: [{ message: { role: "assistant", content: "完成 <|end|> 了" } }] }).content, "完成  了");
  assert.equal(normalizeLlmMessage({ choices: [{ message: { role: "assistant", content: [{ type: "text", text: "块<|x|>内容" }] } }] }).content, "块内容");
  const d = normalizeLlmMessage({ choices: [{ delta: { content: "流式<|y|>文本", reasoning_content: "想" } }] });
  assert.equal(d.content, "流式文本");
  assert.equal(d.reasoning_content, "想");
});

// ---------- 思考模式 ----------
test("resolveThinking：auto 沿用服务端默认（不带字段）；on/off 显式；自愈末次重试强制关；其它模型不带字段", () => {
  assert.equal(resolveThinking({ model: "mimo-v2.6-flash" }), "default", "★ 默认不碰开关（关思考实测更糟）");
  assert.equal(resolveThinking({ model: "mimo-v2.6-flash", thinkMode: "auto" }), "default");
  assert.equal(resolveThinking({ model: "mimo-v2.6-flash", thinkMode: "off" }), "off");
  assert.equal(resolveThinking({ model: "mimo-v2.6-flash", thinkMode: "on" }), "on");
  assert.equal(resolveThinking({ model: "mimo-v2.6-flash", thinkMode: "on" }, { noThink: true }), "off", "自愈末次重试覆盖设置");
  for (const m of ["gpt-4o", "deepseek-chat", "qwen-max", "deepseek-reasoner", ""]) {
    assert.equal(resolveThinking({ model: m, thinkMode: "off" }), "default", m + " 不支持开关，不该带 thinking 字段");
  }
  assert.equal(supportsThinkingToggle("MiMo-V2.5-Pro"), true);
  assert.equal(needsReasoningEcho("mimo-v2.6-flash"), true);
  assert.equal(needsReasoningEcho("gpt-4o"), false);
});
test("推理模型名单：命中不发 temperature，对话变体放行", () => {
  for (const m of ["mimo-v2.5-pro", "MiMo-V2-Flash-Thinking", "deepseek-reasoner", "deepseek-r1", "r1", "qwen3-235b-thinking", "o4-mini", "gpt-5", "gpt-5-mini"]) {
    assert.equal(isReasoningModel(m), true, m + " 应判为推理模型");
  }
  for (const m of ["deepseek-chat", "gpt-5-chat-latest", "qwen-max", "glm-4-flash", "", null]) {
    assert.equal(isReasoningModel(m), false, String(m) + " 不应判为推理模型");
  }
});

// ---------- 出站整形（只读，不改存档）----------
test("toWireMessages：旧 🧠 伪正文清空并补中性占位；不改原数组", () => {
  const hist = [{ role: "assistant", content: "🧠 思维链输出：\n:/log/S/ap/null/..../ 乱码沙拉" }];
  const wire = toWireMessages(hist, { echo: false });
  assert.equal(wire[0].content, "（上一轮模型只输出了思考，没有正文）");
  assert.ok(!JSON.stringify(wire).includes("乱码沙拉"), "脏文本绝不回传");
  assert.match(hist[0].content, /^🧠/, "存档对象不被改动（纯函数）");
});

test("toWireMessages：echo 关 → 去掉 reasoning_content；echo 开 → 原样回传（乱码思维链除外）", () => {
  const good = { role: "assistant", content: "", reasoning_content: NORMAL_REASONING[0], tool_calls: [{ id: "c1", function: { name: "fs_list", arguments: "{}" } }] };
  assert.equal("reasoning_content" in toWireMessages([good], { echo: false })[0], false);
  const echoed = toWireMessages([good], { echo: true })[0];
  assert.equal(echoed.reasoning_content, NORMAL_REASONING[0]);
  assert.equal(echoed.content, "", "带工具调用的空 content 保持原样（不加占位）");
  const bad = { ...good, reasoning_content: REAL_SALAD_REASONING[0] };
  assert.equal("reasoning_content" in toWireMessages([bad], { echo: true })[0], false, "★ 乱码思维链即使 echo 也不回传");
});

test("toWireMessages：user/tool/system 消息原样；正常 assistant 正文不动", () => {
  const u = { role: "user", content: "你好" }, t = { role: "tool", tool_call_id: "c1", content: "{}" };
  const a = { role: "assistant", content: "正常答案", reasoning_content: "内部思考" };
  const w = toWireMessages([u, a, t], { echo: false });
  assert.equal(w[0], u); assert.equal(w[2], t);
  assert.equal(w[1].content, "正常答案");
  assert.equal("reasoning_content" in w[1], false);
});
