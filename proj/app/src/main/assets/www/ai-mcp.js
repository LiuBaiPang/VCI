/* ============================================================
 * VCI 工作台 v0.20 · MCP 客户端（Model Context Protocol）
 * 分类：AI 扩展能力 —— 本文件是 v0.20 全新增加的能力，不改动 app.js 既有逻辑。
 *
 * 支持的 transport：
 *   1) streamable-http —— POST JSON-RPC 到 server URL，复用原生 Bridge.httpPost 代理（免 CORS）
 *   2) stdio           —— 通过内置终端把 JSON-RPC 批量喂给子进程的 stdin，读 stdout
 *                        （一次性管道：每次调用重新 initialize；对无状态 server 完全够用）
 *
 * 接入方式（全部靠"挂载"，不侵入 app.js）：
 *   - 把发现的工具注册进 AGENT_TOOLS（命名 mcp__<server>__<tool>），模型即可直接调用
 *   - 包装 execTool，拦截 mcp__ 前缀的调用
 *   - 包装 Registry.listCapabilities，让 capability_list 能报告真实 MCP 状态
 *   - 包装 buildSystemPrompt，向模型说明 MCP 用法
 *   - 向 ☰ 菜单弹出的「MCP 服务器」面板注入配置区
 * ============================================================ */
(function () {
  "use strict";
  if (window.VCI_MCP) return;

  const CFG_KEY = "vci.mcpServers";
  const PROTOCOL = "2024-11-05";
  const CLIENT_INFO = { name: "vci-mobileide", version: "0.21.0" };

  const MCP = {
    servers: [],      // [{id,name,transport,url,headers,command,enabled}]
    tools: {},        // toolName -> {sid, serverName, rawName, schema}
    status: {},       // sid -> {ok, error, toolCount, at}
    _loaded: false,
  };

  // ---------- 配置读写 ----------
  /** 配置来源优先级：工作区文件 <workspace>/.vci/mcp.json > localStorage（文件便于随项目走、可用终端/PC 编辑） */
  function loadCfg() {
    let fromLs = [];
    try {
      const raw = localStorage.getItem(CFG_KEY);
      fromLs = raw ? JSON.parse(raw) : [];
    } catch (e) { fromLs = []; }
    if (!Array.isArray(fromLs)) fromLs = [];

    let fromFile = null;
    try {
      const root = (typeof State !== "undefined" && (State.rootWorkspace || State.workspace)) ? (State.rootWorkspace || State.workspace) : "";
      if (root && Bridge && Bridge.fsRead) {
        const f = Bridge.fsRead(root + "/.vci/mcp.json");
        if (f && f.ok && f.content) {
          const j = JSON.parse(f.content);
          const arr = Array.isArray(j) ? j : (Array.isArray(j.servers) ? j.servers : null);
          if (arr) fromFile = arr;
        }
      }
    } catch (e) { fromFile = null; }

    MCP.servers = (fromFile && fromFile.length) ? fromFile : fromLs;
    MCP.cfgSource = (fromFile && fromFile.length) ? "file" : (fromLs.length ? "localStorage" : "none");
  }
  function saveCfg() {
    try { localStorage.setItem(CFG_KEY, JSON.stringify(MCP.servers)); } catch (e) {}
  }

  // ---------- 工具名归一（符合 function calling 的命名约束） ----------
  function safeName(s) {
    return String(s || "").toLowerCase().replace(/[^a-z0-9_-]/g, "_").slice(0, 40);
  }
  function toolKey(sid, rawName) {
    return "mcp__" + safeName(sid) + "__" + safeName(rawName);
  }

  // ---------- JSON-RPC 传输层 ----------
  /** streamable-http：POST 一条 JSON-RPC；响应可能是 application/json，也可能是 SSE（data: 行） */
  async function httpRpc(server, msg, timeoutSec) {
    const headers = Object.assign({ "Content-Type": "application/json", "Accept": "application/json, text/event-stream" }, server.headers || {});
    const res = await Bridge.httpPost(server.url, headers, JSON.stringify(msg), timeoutSec || 60);
    if (res.status === -1) throw new Error("网络错误: " + (res.error || "未知"));
    if (res.status < 200 || res.status >= 300) throw new Error("HTTP " + res.status + ": " + String(res.body || "").slice(0, 200));
    const body = String(res.body || "").trim();
    if (!body) return null;                       // 通知类请求：响应体可为空
    if (body.startsWith("event:") || body.includes("\ndata:") || body.startsWith("data:")) {
      const datas = body.split(/\r?\n/).filter(l => l.startsWith("data:")).map(l => l.slice(5).trim()).filter(Boolean);
      for (const d of datas) { try { const j = JSON.parse(d); if (j && (j.id === msg.id || j.result || j.error)) return j; } catch (e) {} }
      throw new Error("SSE 响应无法解析: " + body.slice(0, 160));
    }
    return JSON.parse(body);
  }

  /** 把一条 shell 命令里的字符串安全地单引号包起来 */
  function shq(s) { return "'" + String(s).replace(/'/g, "'\\''") + "'"; }

  /** stdio：把若干 JSON-RPC 行喂给子进程 stdin，读回 stdout 的全部行 */
  async function stdioRpc(server, msgs, timeoutSec) {
    const payload = msgs.map(m => JSON.stringify(m)).join("\n") + "\n";
    const cmd = server.command + " " + (server.args || []).map(a => shq(a)).join(" ");
    const full = "printf %s " + shq(payload) + " | " + cmd + " 2>/dev/null";
    const r = await Bridge.shellRun(State.workspace, full, timeoutSec || 60);
    const out = String(r.stdout || "");
    return out.split(/\r?\n/).filter(l => l.trim().startsWith("{")).map(l => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean);
  }

  function nextId() { return ++MCP._seq; }

  /** 对一个 server 做 initialize + tools/list，返回工具数组 */
  async function fetchTools(server) {
    if (server.transport === "stdio") {
      const id1 = nextId(), id2 = nextId();
      const rs = await stdioRpc(server, [
        { jsonrpc: "2.0", id: id1, method: "initialize", params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: CLIENT_INFO } },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: id2, method: "tools/list", params: {} },
      ]);
      const listMsg = rs.find(m => m.id === id2) || rs.find(m => m.result && m.result.tools);
      if (!listMsg) throw new Error("stdio 无有效响应（检查命令是否正确、是否往 stdout 输出 JSON-RPC）");
      if (listMsg.error) throw new Error("server 返回错误: " + (listMsg.error.message || JSON.stringify(listMsg.error)));
      return (listMsg.result && listMsg.result.tools) || [];
    }
    // http
    const initRes = await httpRpc(server, { jsonrpc: "2.0", id: nextId(), method: "initialize", params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: CLIENT_INFO } });
    if (initRes && initRes.error) throw new Error("initialize 失败: " + (initRes.error.message || JSON.stringify(initRes.error)));
    try { await httpRpc(server, { jsonrpc: "2.0", method: "notifications/initialized" }); } catch (e) {}
    const listRes = await httpRpc(server, { jsonrpc: "2.0", id: nextId(), method: "tools/list", params: {} });
    if (listRes && listRes.error) throw new Error("tools/list 失败: " + (listRes.error.message || JSON.stringify(listRes.error)));
    return (listRes && listRes.result && listRes.result.tools) || [];
  }

  /** 调用一个 MCP 工具，返回文本结果 */
  async function callTool(sid, rawName, args) {
    const server = MCP.servers.find(s => s.id === sid);
    if (!server) throw new Error("未找到 MCP 服务器: " + sid);
    const params = { name: rawName, arguments: args || {} };
    if (server.transport === "stdio") {
      const id1 = nextId(), id2 = nextId();
      const rs = await stdioRpc(server, [
        { jsonrpc: "2.0", id: id1, method: "initialize", params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: CLIENT_INFO } },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: id2, method: "tools/call", params: params },
      ], 120);
      const m = rs.find(x => x.id === id2) || rs[rs.length - 1];
      if (!m) throw new Error("stdio 调用无响应");
      if (m.error) throw new Error(m.error.message || JSON.stringify(m.error));
      return flattenResult(m.result);
    }
    const res = await httpRpc(server, { jsonrpc: "2.0", id: nextId(), method: "tools/call", params: params }, 120);
    if (res && res.error) throw new Error(res.error.message || JSON.stringify(res.error));
    return flattenResult(res && res.result);
  }

  /** MCP 结果 → 纯文本（给模型看） */
  function flattenResult(result) {
    if (!result) return "(无返回)";
    if (Array.isArray(result.content)) {
      return result.content.map(c => {
        if (c.type === "text") return c.text;
        if (c.type === "image") return "[图片内容 " + (c.mimeType || "") + "，已省略]";
        if (c.type === "resource") return "[资源 " + ((c.resource && c.resource.uri) || "") + "]";
        return JSON.stringify(c).slice(0, 500);
      }).join("\n");
    }
    return typeof result === "string" ? result : JSON.stringify(result).slice(0, 4000);
  }

  // ---------- 注册进 AI 工具表 ----------
  function unregisterAll() {
    MCP.tools = {};
    if (typeof AGENT_TOOLS !== "undefined" && Array.isArray(AGENT_TOOLS)) {
      for (let i = AGENT_TOOLS.length - 1; i >= 0; i--) {
        if (String(AGENT_TOOLS[i] && AGENT_TOOLS[i].function && AGENT_TOOLS[i].function.name).startsWith("mcp__")) AGENT_TOOLS.splice(i, 1);
      }
    }
  }

  function registerTools(sid, serverName, tools) {
    tools.forEach(t => {
      const key = toolKey(sid, t.name);
      MCP.tools[key] = { sid: sid, serverName: serverName, rawName: t.name, schema: t.inputSchema };
      AGENT_TOOLS.push({
        type: "function",
        function: {
          name: key,
          description: "【MCP:" + serverName + "】" + (t.description || t.name || "").slice(0, 900),
          parameters: t.inputSchema && typeof t.inputSchema === "object" ? t.inputSchema : { type: "object", properties: {} },
        },
      });
    });
  }

  /** 连接（或重连）一个 server 并注册其工具 */
  async function connect(sid) {
    const s = MCP.servers.find(x => x.id === sid);
    if (!s) return { ok: false, error: "未找到 server" };
    try {
      if (s.transport === "http" && !s.url) throw new Error("缺少 url");
      if (s.transport === "stdio" && !s.command) throw new Error("缺少 command");
      const tools = await fetchTools(s);
      // 先清掉该 server 的旧工具，再注册新的
      Object.keys(MCP.tools).forEach(k => { if (MCP.tools[k].sid === sid) delete MCP.tools[k]; });
      if (typeof AGENT_TOOLS !== "undefined" && Array.isArray(AGENT_TOOLS)) {
        for (let i = AGENT_TOOLS.length - 1; i >= 0; i--) {
          const n = String(AGENT_TOOLS[i] && AGENT_TOOLS[i].function && AGENT_TOOLS[i].function.name);
          if (n.startsWith("mcp__" + safeName(sid) + "__")) AGENT_TOOLS.splice(i, 1);
        }
      }
      registerTools(sid, s.name || sid, tools);
      MCP.status[sid] = { ok: true, toolCount: tools.length, at: Date.now() };
      return { ok: true, toolCount: tools.length };
    } catch (e) {
      MCP.status[sid] = { ok: false, error: String(e.message || e), at: Date.now() };
      return { ok: false, error: String(e.message || e) };
    }
  }

  async function connectAll() {
    unregisterAll();
    const out = [];
    for (const s of MCP.servers) {
      if (s.enabled === false) { MCP.status[s.id] = { ok: false, error: "已禁用", at: Date.now() }; continue; }
      out.push(Object.assign({ id: s.id, name: s.name }, await connect(s.id)));
    }
    return out;
  }

  /** 默认 id：由名称生成，保证唯一 */
  function makeId(name) {
    let base = safeName(name) || "server";
    let id = base, n = 1;
    while (MCP.servers.some(s => s.id === id)) id = base + "-" + (++n);
    return id;
  }

  // ---------- 挂载进宿主（全部靠包装，不改 app.js 源码） ----------
  function patchHost() {
    if (typeof execTool === "function" && !execTool.__mcpPatched) {
      const orig = execTool;
      const wrapped = async function (name, args) {
        if (typeof name === "string" && name.startsWith("mcp__")) {
          const t = MCP.tools[name];
          if (!t) return "错误: 未知 MCP 工具（可能 server 未连接）: " + name;
          try { return await callTool(t.sid, t.rawName, args); }
          catch (e) { return "MCP 调用失败: " + String(e.message || e); }
        }
        return orig.apply(this, arguments);
      };
      wrapped.__mcpPatched = true;
      execTool = wrapped;
    }
    // capability_list 报告真实 MCP 状态
    if (typeof Registry === "object" && Registry && typeof Registry.listCapabilities === "function" && !Registry.listCapabilities.__mcpPatched) {
      const origCap = Registry.listCapabilities.bind(Registry);
      const cap = function () {
        const o = origCap();
        o.mcp = MCP.servers.map(s => ({
          id: s.id, name: s.name, transport: s.transport, enabled: s.enabled !== false,
          connected: !!(MCP.status[s.id] && MCP.status[s.id].ok),
          toolCount: (MCP.status[s.id] && MCP.status[s.id].toolCount) || 0,
          error: (MCP.status[s.id] && MCP.status[s.id].error) || "",
        }));
        return o;
      };
      cap.__mcpPatched = true;
      Registry.listCapabilities = cap;
    }
    // 系统提示补充 MCP 用法
    if (typeof buildSystemPrompt === "function" && !buildSystemPrompt.__mcpPatched) {
      const origSp = buildSystemPrompt;
      const sp = function () {
        const base = origSp.apply(this, arguments);
        const connected = MCP.servers.filter(s => MCP.status[s.id] && MCP.status[s.id].ok);
        if (!connected.length) return base;
        const lines = connected.map(s =>
          "- " + (s.name || s.id) + "：" + ((MCP.status[s.id].toolCount) || 0) + " 个工具（前缀 mcp__" + safeName(s.id) + "__）").join("\n");
        return base + "\n\n## MCP 外部工具（已连接）\n" + lines +
          "\n这些工具的命名规则是 mcp__<服务器>__<工具名>，可直接像内置工具一样调用；" +
          "需要某个外部平台/服务的能力时优先看这里，不要臆造不存在的工具名。";
      };
      sp.__mcpPatched = true;
      buildSystemPrompt = sp;
    }
  }

  // ---------- 状态文案 ----------
  function fmtResults(rs) {
    return "连接结果：" + rs.map(r => `${r.name || r.id}: ${r.ok ? "✓ " + r.toolCount + " 工具" : "✗ " + r.error}`).join("；");
  }
  /** 打开面板时把已存配置与上次连接结果回填（避免看不到当前状态） */
  function refreshUI() {
    const ta = document.getElementById("mcpCfg");
    if (ta) ta.value = JSON.stringify(MCP.servers, null, 2);
    const st = document.getElementById("mcpStatus");
    if (!st || !MCP.servers.length) return;
    const known = MCP.servers.filter(s => MCP.status[s.id]);
    st.textContent = known.length
      ? fmtResults(known.map(s => Object.assign({ id: s.id, name: s.name }, MCP.status[s.id])))
      : "已配置 " + MCP.servers.length + " 个服务器，尚未连接（点「测试全部」或「保存并连接」）。";
  }

  // ---------- MCP 面板 UI（注入到 ☰ 菜单弹出的 #mcpPanel，不改 index.html 结构） ----------
  function renderSettings() {
    const box = document.getElementById("mcpSectionHost");
    if (!box || document.getElementById("mcpSection")) return;
    const wrap = document.createElement("div");
    wrap.id = "mcpSection";
    wrap.innerHTML =
      '<label style="margin-top:10px;">服务器配置（JSON 数组）</label>' +
      '<div class="hint">支持两种接入：<b>streamable-http</b>（填 url，走原生代理免 CORS）与 <b>stdio</b>（填命令，用内置终端跑）。' +
      '保存后会连接并把工具注册给 AI（工具名前缀 mcp__服务器__工具）。也可把配置写到 <b>&lt;工作区&gt;/.vci/mcp.json</b>，该文件优先于这里的设置（便于随项目走）。</div>' +
      '<textarea id="mcpCfg" spellcheck="false" rows="7" style="width:100%;box-sizing:border-box;font:12px/1.5 monospace;' +
      'background:var(--c-panel);color:var(--c-text);border:1px solid var(--c-border);border-radius:var(--c-radius,8px);padding:8px;"></textarea>' +
      '<div class="row" style="gap:8px;margin-top:6px;">' +
      '<button id="btnMcpSave">保存并连接</button>' +
      '<button id="btnMcpTest">测试全部</button>' +
      '<button id="btnMcpSample">填入示例</button>' +
      '</div>' +
      '<div id="mcpStatus" class="hint"></div>';
    box.appendChild(wrap);
    document.getElementById("mcpCfg").value = JSON.stringify(MCP.servers, null, 2);
    document.getElementById("btnMcpSave").onclick = async () => {
      try {
        const arr = JSON.parse(document.getElementById("mcpCfg").value || "[]");
        if (!Array.isArray(arr)) throw new Error("必须是 JSON 数组");
        MCP.servers = arr.map(s => Object.assign({}, s, { id: s.id || makeId(s.name || "server") }));
        saveCfg();
        document.getElementById("mcpStatus").textContent = "已保存，正在连接…";
        const rs = await connectAll();
        document.getElementById("mcpStatus").textContent = fmtResults(rs);
      } catch (e) {
        document.getElementById("mcpStatus").textContent = "配置无效: " + String(e.message || e);
      }
    };
    document.getElementById("btnMcpTest").onclick = async () => {
      document.getElementById("mcpStatus").textContent = "测试中…";
      const rs = await connectAll();
      document.getElementById("mcpStatus").textContent = fmtResults(rs);
    };
    document.getElementById("btnMcpSample").onclick = () => {
      document.getElementById("mcpCfg").value = JSON.stringify([
        { id: "deepwiki", name: "DeepWiki(示例·http)", transport: "http", url: "https://mcp.deepwiki.com/mcp", enabled: true },
        { id: "localfs", name: "本地文件服务(示例·stdio)", transport: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "/sdcard/VCodingProjects"], enabled: false },
      ], null, 2);
      document.getElementById("mcpStatus").textContent = "示例已填入（stdio 那条默认禁用，需要 Node 环境）";
    };
  }

  // ---------- 启动 ----------
  async function init() {
    loadCfg();
    patchHost();
    renderSettings();
    if (MCP.servers.length) {
      const rs = await connectAll();
      if (window.console) console.log("[MCP] 自动连接:", rs);
    }
    MCP._loaded = true;
  }

  window.VCI_MCP = {
    init: init,
    connectAll: connectAll,
    callTool: callTool,
    refreshUI: refreshUI,
    servers: () => MCP.servers,
    tools: () => MCP.tools,
    status: () => MCP.status,
    add: (s) => { MCP.servers.push(Object.assign({}, s, { id: s.id || makeId(s.name || "server") })); saveCfg(); },
    save: saveCfg,
  };

  // app.js 先执行完自己的 load 逻辑，再挂载（避免碰到尚未初始化的顶层 const）
  window.addEventListener("load", () => setTimeout(() => { init(); }, 300));
})();
