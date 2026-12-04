/* ============================================================
 * VCI 工作台 · 账号中转接口「模拟后端」（仅用于联调，不是生产后端）
 *
 * 作用：在你的真实后端做好之前，让 App 的登录 / 模型列表 / 对话 / 计费全流程
 *       可以端到端跑通。它严格按《VCI工作台-账号中转接口文档-v1.md》实现，
 *       所以它同时也是那份文档的可执行版本 —— 后端同学可以照着它抄。
 *
 * 零依赖，只用 Node 内置模块。要求 Node 18+（用到 crypto.randomUUID / structuredClone）。
 *
 * 启动：
 *   node server.js                 # 默认 0.0.0.0:8400
 *   VCI_RELAY_PORT=9000 node server.js
 *
 * 然后在 App 里：右上角 👤 → 「服务器地址（高级）」填 http://127.0.0.1:8400（不要带 /v1）
 *
 * 预置测试账号：demo / demo123        （余额 10 元）
 * 预置兑换码：  VCI-TEST-10（+10 元）、VCI-TEST-100（+100 元）
 *
 * 内置模型（用来验证不同链路）：
 *   mock-chat    普通对话：原样回显你发的内容（验证基础链路）
 *   mock-agent   支持工具调用：会先调一次 capability_list，再给总结（验证 Agent 循环仍通）
 *   mock-vision  声明支持图片（验证视觉能力自动识别）
 *
 * 数据落盘在 ./db.json，删掉即可重置。
 * ============================================================ */
"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = parseInt(process.env.VCI_RELAY_PORT || "8400", 10);
const DB_FILE = path.join(__dirname, "db.json");

// 计费口径（仅示例）：每 1000 输入 token / 1000 输出 token 各多少钱（单位：元）
const PRICE_IN_PER_1K = 0.002;
const PRICE_OUT_PER_1K = 0.006;
const NEW_USER_BONUS = 1.0;     // 注册赠送
const REDEEM_CODES = { "VCI-TEST-10": 10, "VCI-TEST-100": 100 };

const MODELS = [
  { id: "mock-chat", name: "Mock 对话（回显）", vision: false, contextWindow: 32000, maxOutput: 4096, description: "联调用：原样回显" },
  { id: "mock-agent", name: "Mock Agent（会调工具）", vision: false, contextWindow: 64000, maxOutput: 8192, description: "联调用：验证 function calling" },
  { id: "mock-vision", name: "Mock 视觉模型", vision: true, contextWindow: 128000, maxOutput: 8192, description: "联调用：声明支持图片" },
];
const DEFAULT_MODEL = "mock-chat";

// ============================================================
// 存储（JSON 文件，够联调用）
// ============================================================
let db = { users: {}, tokens: {} };

function loadDb() {
  try {
    if (fs.existsSync(DB_FILE)) db = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
  } catch (e) { console.warn("[mock] db.json 读取失败，用空库启动：", e.message); }
  if (!db.users) db.users = {};
  if (!db.tokens) db.tokens = {};
}
function saveDb() {
  try { fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2)); } catch (e) {}
}
function seedDemo() {
  if (db.users["demo"]) return;
  const salt = crypto.randomBytes(8).toString("hex");
  db.users["demo"] = {
    id: "u_demo", username: "demo", displayName: "演示账号",
    salt: salt, hash: hashPwd("demo123", salt),
    balance: 10, currency: "元", createdAt: Date.now(), totalUsed: 0,
  };
  saveDb();
}

// 口令散列：真实后端请用 bcrypt/argon2；这里只是让模拟后端不至于存裸密码
function hashPwd(pwd, salt) {
  return crypto.createHash("sha256").update(salt + "|" + pwd).digest("hex");
}

// ============================================================
// HTTP 小工具
// ============================================================
function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "*",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
  });
  res.end(body);
}
const okTo = (res, data) => send(res, 200, { ok: true, data: data === undefined ? {} : data });
const failTo = (res, status, code, message) => send(res, status, { ok: false, error: { code, message } });

/**
 * /v1/* 走裸 OpenAI 协议：成功直接是 OpenAI 响应体，不套 {ok,data} 信封；
 * 失败也按 OpenAI 的 {error:{message,type,code}} 返回。
 * —— App 的 callLLM 只认顶层 choices，套信封会让它把整包 JSON 当正文显示。
 */
const sendOpenAIError = (res, status, code, message, type) =>
  send(res, status, { error: { message: message, type: type || "invalid_request_error", code: code } });

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (e) { resolve(null); }   // null = 非法 JSON
    });
    req.on("error", () => resolve(null));
  });
}

/** 从 Authorization: Bearer xxx 取 token 并解析出用户 */
function authUser(req) {
  const h = String(req.headers["authorization"] || "");
  const m = h.match(/^Bearer\s+(.+)$/i);
  if (!m) return { error: ["NO_TOKEN", "缺少 Authorization: Bearer <token>"] };
  const token = m[1].trim();
  if (token === "expired") return { error: ["TOKEN_EXPIRED", "登录已失效（这是模拟后端用来测 401 的假 token）"] };
  const username = db.tokens[token];
  if (!username) return { error: ["TOKEN_INVALID", "token 无效"] };
  const user = db.users[username];
  if (!user) return { error: ["TOKEN_INVALID", "token 对应的账号不存在"] };
  return { user };
}

const est = (s) => Math.max(1, Math.ceil(String(s || "").length / 2.2));   // 粗略估 token

// ============================================================
// 账号接口
// ============================================================
async function hRegister(req, res) {
  const b = await readBody(req);
  if (!b) return failTo(res, 400, "BAD_JSON", "请求体不是合法 JSON");
  const username = String(b.username || "").trim();
  const password = String(b.password || "");
  if (!username || !password) return failTo(res, 400, "MISSING_FIELD", "username 与 password 必填");
  if (username.length < 3) return failTo(res, 400, "WEAK_USERNAME", "账号至少 3 个字符");
  if (password.length < 6) return failTo(res, 400, "WEAK_PASSWORD", "密码至少 6 位");
  if (db.users[username]) return failTo(res, 409, "USER_EXISTS", "该账号已被注册");
  const salt = crypto.randomBytes(8).toString("hex");
  const user = {
    id: "u_" + crypto.randomBytes(6).toString("hex"),
    username: username,
    displayName: username,
    salt: salt, hash: hashPwd(password, salt),
    balance: NEW_USER_BONUS, currency: "元", createdAt: Date.now(), totalUsed: 0,
    email: b.email ? String(b.email) : "", inviteCode: b.inviteCode ? String(b.inviteCode) : "",
  };
  db.users[username] = user;
  const token = issueToken(username);
  saveDb();
  console.log("[mock] 注册：" + username + "（赠送 " + NEW_USER_BONUS + " 元）");
  return okTo(res, { token: token, user: publicUser(user) });
}

async function hLogin(req, res) {
  const b = await readBody(req);
  if (!b) return failTo(res, 400, "BAD_JSON", "请求体不是合法 JSON");
  const username = String(b.username || "").trim();
  const password = String(b.password || "");
  const user = db.users[username];
  if (!user || user.hash !== hashPwd(password, user.salt)) {
    return failTo(res, 401, "INVALID_CREDENTIALS", "账号或密码错误");
  }
  const token = issueToken(username);
  saveDb();
  console.log("[mock] 登录：" + username);
  return okTo(res, { token: token, user: publicUser(user) });
}

async function hLogout(req, res) {
  const h = String(req.headers["authorization"] || "");
  const m = h.match(/^Bearer\s+(.+)$/i);
  if (m) { delete db.tokens[m[1].trim()]; saveDb(); }
  return okTo(res, {});
}

function issueToken(username) {
  const token = "sk-vci-" + crypto.randomBytes(24).toString("hex");
  db.tokens[token] = username;
  return token;
}

function publicUser(u) {
  return {
    id: u.id, username: u.username, displayName: u.displayName,
    balance: round6(u.balance), currency: u.currency,
    redeemEnabled: true, createdAt: u.createdAt,
  };
}
const round6 = (n) => Math.round(Number(n) * 1e6) / 1e6;

async function hProfile(req, res) {
  const a = authUser(req);
  if (a.error) return failTo(res, 401, a.error[0], a.error[1]);
  return okTo(res, publicUser(a.user));
}

async function hModels(req, res) {
  const a = authUser(req);
  if (a.error) return failTo(res, 401, a.error[0], a.error[1]);
  return okTo(res, { defaultModel: DEFAULT_MODEL, models: MODELS });
}

async function hRedeem(req, res) {
  const a = authUser(req);
  if (a.error) return failTo(res, 401, a.error[0], a.error[1]);
  const b = await readBody(req);
  const code = String((b && b.code) || "").trim().toUpperCase();
  const add = REDEEM_CODES[code];
  if (!add) return failTo(res, 400, "INVALID_CODE", "兑换码无效或已被使用");
  a.user.balance = round6(a.user.balance + add);
  saveDb();
  console.log("[mock] 兑换：" + a.user.username + " +" + add + " 元");
  return okTo(res, { balance: a.user.balance, added: add });
}

async function hUsage(req, res) {
  const a = authUser(req);
  if (a.error) return failTo(res, 401, a.error[0], a.error[1]);
  return okTo(res, { totalUsed: round6(a.user.totalUsed), balance: round6(a.user.balance) });
}

// ============================================================
// 对话接口（OpenAI 兼容 · 必须非流式）
// ============================================================
async function hChatCompletions(req, res) {
  const a = authUser(req);
  if (a.error) return sendOpenAIError(res, 401, a.error[0], a.error[1], "authentication_error");
  const body = await readBody(req);
  if (!body) return sendOpenAIError(res, 400, "BAD_JSON", "请求体不是合法 JSON");

  if (body.stream === true) {
    // 故意显式报错：App 的原生桥拿不到 SSE，流式请求是接不通的
    return sendOpenAIError(res, 400, "STREAM_NOT_SUPPORTED",
      "本服务只支持非流式（stream:false）：客户端原生桥无法接收 SSE");
  }
  const model = String(body.model || "");
  if (!MODELS.some(m => m.id === model)) {
    return sendOpenAIError(res, 404, "MODEL_NOT_FOUND", "模型不存在或你的账号无权使用：" + model, "invalid_request_error");
  }
  if (a.user.balance <= 0) {
    return sendOpenAIError(res, 402, "INSUFFICIENT_BALANCE", "余额不足，请先充值（模拟后端可用兑换码 VCI-TEST-10）", "insufficient_quota");
  }

  const messages = Array.isArray(body.messages) ? body.messages : [];
  const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
  const isToolResultTurn = messages.some(m => m && m.role === "tool");
  const lastUser = [...messages].reverse().find(m => m && m.role === "user");
  const userText = typeof lastUser?.content === "string"
    ? lastUser.content
    : JSON.stringify(lastUser?.content || "");

  // 计费：按估算 token 扣费
  const inTokens = messages.reduce((n, m) => n + est(typeof m.content === "string" ? m.content : JSON.stringify(m.content || "")), 0);
  let outText = "";
  let toolCalls = null;

  if (model === "mock-agent" && hasTools && !isToolResultTurn) {
    // 模拟一次工具调用，用来验证 Agent 循环经中转站后仍然可用
    toolCalls = [{
      id: "call_" + crypto.randomBytes(4).toString("hex"),
      type: "function",
      function: { name: "capability_list", arguments: "{}" },
    }];
    outText = "";
  } else if (model === "mock-agent" && isToolResultTurn) {
    outText = "工具已执行完毕（这是模拟后端 mock-agent 的总结回合）。\n\n"
      + "说明：本次对话经过了「App → 中转站 → 模型」全链路，function calling 正常。";
  } else {
    outText = "【模拟后端回显】收到 " + messages.length + " 条消息，模型 " + model + "。\n\n"
      + "你最后说的是：\n" + String(userText).slice(0, 500) + "\n\n"
      + "（这条回复来自本地 mock-relay，用来验证登录、鉴权、模型选择与计费链路。"
      + (hasTools ? "本次请求带了 " + body.tools.length + " 个工具定义。" : "") + "）";
  }

  const outTokens = est(outText);
  const cost = round6((inTokens / 1000) * PRICE_IN_PER_1K + (outTokens / 1000) * PRICE_OUT_PER_1K);
  a.user.balance = round6(a.user.balance - cost);
  a.user.totalUsed = round6((a.user.totalUsed || 0) + cost);
  saveDb();

  const message = toolCalls
    ? { role: "assistant", content: null, tool_calls: toolCalls }
    : { role: "assistant", content: outText };

  console.log("[mock] chat " + model + " ← " + a.user.username +
    "｜in=" + inTokens + " out=" + outTokens + " 扣费=" + cost + " 余额=" + a.user.balance);

  return send(res, 200, {
    id: "chatcmpl-" + crypto.randomBytes(6).toString("hex"),
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: model,
    choices: [{ index: 0, message: message, finish_reason: toolCalls ? "tool_calls" : "stop" }],
    usage: { prompt_tokens: inTokens, completion_tokens: outTokens, total_tokens: inTokens + outTokens },
    // 本服务自定义的扩展字段（App 不依赖，仅方便你排查）
    vci: { cost: cost, balance: a.user.balance },
  });
}

async function hModelsOpenAI(req, res) {
  const a = authUser(req);
  if (a.error) return sendOpenAIError(res, 401, a.error[0], a.error[1], "authentication_error");
  return send(res, 200, {
    object: "list",
    data: MODELS.map(m => ({ id: m.id, object: "model", owned_by: "vci-mock" })),
  });
}

// ============================================================
// 路由
// ============================================================
const ROUTES = {
  "/vci/auth/register": hRegister,
  "/vci/auth/login": hLogin,
  "/vci/auth/logout": hLogout,
  "/vci/account/profile": hProfile,
  "/vci/account/models": hModels,
  "/vci/account/redeem": hRedeem,
  "/vci/account/usage": hUsage,
  "/v1/chat/completions": hChatCompletions,
  "/v1/models": hModelsOpenAI,
};

const server = http.createServer(async (req, res) => {
  const u = (req.url || "").split("?")[0];
  if (req.method === "OPTIONS") return send(res, 204, {});
  if (req.method !== "POST") {
    return failTo(res, 405, "METHOD_NOT_ALLOWED",
      "本服务只接受 POST（客户端原生桥只能发 POST）");
  }
  const h = ROUTES[u];
  if (!h) return failTo(res, 404, "NOT_FOUND", "没有这个接口：" + u);
  try { await h(req, res); }
  catch (e) {
    console.error("[mock] 处理 " + u + " 出错:", e);
    failTo(res, 500, "INTERNAL", String(e.message || e));
  }
});

loadDb();
seedDemo();
server.listen(PORT, "0.0.0.0", () => {
  console.log("============================================================");
  console.log("  VCI 工作台 · 账号中转【模拟后端】（仅供联调，勿用于生产）");
  console.log("  监听端口 : " + PORT);
  console.log("  App 里填 : http://127.0.0.1:" + PORT + "   （不要带 /v1）");
  console.log("  测试账号 : demo / demo123（余额 10 元）");
  console.log("  兑换码   : VCI-TEST-10 / VCI-TEST-100");
  console.log("  数据文件 : " + DB_FILE);
  console.log("============================================================");
});
