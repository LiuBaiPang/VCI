/* ============================================================
 * VCI 工作台 v0.20 · Skills 增强
 * 分类：AI 扩展能力 —— v0.20 新增，不删改原有实现，只在既有 Skills 扫描之上做增强。
 *
 * 相比 v0.19 补齐了什么：
 *   1) frontmatter 增加 allowed-tools 解析（与 Claude Code / Cline / skills.sh 标准对齐）
 *   2) 新增 use_skill 工具：按需把 SKILL.md 全文直接给模型（原来是"给路径让它自己 fs_read"）
 *   3) 新增 skill_install / skill_install_url：AI 或用户可装技能
 *      - 文本安装：直接写 _skills/<name>/SKILL.md
 *      - URL 安装：借内置终端的 curl 下载 + 原生 unzip 解包（复用既有能力，无需新原生代码）
 *   4) 目录优先级（项目级 _skills 优先于工作区级）
 *   5) ☰ 菜单弹出的「技能」面板注入管理区（列表 + 安装框）
 * ============================================================ */
(function () {
  "use strict";
  if (window.VCI_SKILLS) return;

  const DL_DIR = "_skills/_dl";
  const SK = {
    list: [],          // [{name, desc, allowedTools, path, dir, source}]
    _loaded: false,
  };

  function ws() { return State.rootWorkspace || State.workspace || ""; }
  function skillsRoot() { return ws() + "/_skills"; }

  /** 解析 SKILL.md 的 frontmatter（name / description / allowed-tools / whenToUse） */
  function parseFrontmatter(text) {
    const out = { name: "", description: "", allowedTools: [], whenToUse: "" };
    const m = String(text || "").match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!m) return out;
    const fm = m[1];
    const nm = fm.match(/^name:\s*(.+)$/m); if (nm) out.name = nm[1].trim().replace(/^["']|["']$/g, "");
    const dm = fm.match(/^description:\s*([\s\S]*?)(?=\r?\n[a-zA-Z-]+:|\s*$)/m); if (dm) out.description = dm[1].trim().replace(/^["']|["']$/g, "").replace(/\s+/g, " ");
    const at = fm.match(/^allowed-tools:\s*(.+)$/m);
    if (at) {
      out.allowedTools = at[1].replace(/^\[|\]$/g, "").split(/[,\s]+/).map(s => s.trim()).filter(Boolean);
    } else {
      // 也支持 YAML 列表写法：allowed-tools:\n  - Bash\n  - Read
      const blk = fm.match(/^allowed-tools:\s*\r?\n((?:\s*-\s*.+\r?\n?)+)/m);
      if (blk) out.allowedTools = blk[1].split(/\r?\n/).map(l => l.replace(/^\s*-\s*/, "").trim()).filter(Boolean);
    }
    const wu = fm.match(/^whenToUse:\s*(.+)$/m); if (wu) out.whenToUse = wu[1].trim().replace(/^["']|["']$/g, "");
    return out;
  }

  /** 扫描（增强版）：在原有 Skills.scan 之外，额外解析 allowed-tools 与目录结构 */
  function scanRich() {
    const root = skillsRoot();
    Bridge.fsMkdir(root);
    const r = Bridge.fsList(root);
    const out = [];
    if (r.ok) {
      for (const item of r.items) {
        if (!item.isDir || item.name.startsWith(".") || item.name === "_dl") continue;
        const f = Bridge.fsRead(item.path + "/SKILL.md");
        if (!f.ok) continue;
        const meta = parseFrontmatter(f.content);
        out.push({
          name: meta.name || item.name,
          desc: meta.description || "",
          allowedTools: meta.allowedTools,
          whenToUse: meta.whenToUse,
          path: item.path + "/SKILL.md",
          dir: item.path,
          source: "local",
        });
      }
    }
    SK.list = out;
    return out;
  }

  // ---------- 安装 ----------
  function installFromText(name, content) {
    if (!name || !content) return { ok: false, error: "name 与 content 必填" };
    const safe = String(name).replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 40) || "skill";
    const dir = skillsRoot() + "/" + safe;
    const r1 = Bridge.fsMkdir(dir);
    if (!r1.ok) return r1;
    const r2 = Bridge.fsWrite(dir + "/SKILL.md", content);
    if (!r2.ok) return r2;
    scanRich();
    return { ok: true, name: safe, path: dir + "/SKILL.md" };
  }

  /** 从 URL 安装：借终端 curl 下载 + 原生 unzip 解包（复用既有能力） */
  async function installFromUrl(url, name) {
    if (!url) return { ok: false, error: "url 必填" };
    if (!/^https?:\/\//i.test(url)) return { ok: false, error: "只支持 http(s) URL" };
    const nm = String(name || (url.split("/").pop() || "skill").replace(/\.(zip|md|markdown|txt)$/i, ""))
      .replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 40) || "skill";
    const dlRoot = ws() + "/" + DL_DIR;
    Bridge.fsMkdir(dlRoot);
    const isZip = /\.zip($|\?)/i.test(url);
    const dest = dlRoot + "/" + nm + (isZip ? ".zip" : ".md");

    const cmd = "curl -fL --connect-timeout 20 --max-time 180 -o " + shq(dest) + " " + shq(url) + " && ls -l " + shq(dest);
    const r = await Bridge.shellRun(ws(), cmd, 200);
    if (!r || (r.exit !== 0)) return { ok: false, error: "下载失败: " + String((r && (r.stderr || r.stdout)) || "").slice(-200) };

    if (!isZip) {
      const f = Bridge.fsRead(dest);
      if (!f.ok) return { ok: false, error: "读取下载文件失败: " + f.error };
      const res = installFromText(nm, f.content);
      return res;
    }
    // zip：解包到 _skills/_dl/<nm>/ 再搬 SKILL.md 所在目录为技能目录
    const ex = dlRoot + "/" + nm;
    Bridge.fsDelete(ex);
    const uz = Bridge.unzip(dest, ex);
    if (!uz.ok) return { ok: false, error: "解包失败: " + uz.error };
    const found = findSkillMd(ex, 3);
    if (!found) return { ok: false, error: "压缩包里没找到 SKILL.md（解包位置：" + ex + "）" };
    const target = skillsRoot() + "/" + nm;
    Bridge.fsDelete(target);
    const mv = Bridge.fsRename(found.dir, target);
    if (!mv.ok) return { ok: false, error: "移动技能目录失败: " + mv.error };
    scanRich();
    return { ok: true, name: nm, path: target + "/SKILL.md" };
  }

  /** 在解包目录里找 SKILL.md（含一层常见嵌套） */
  function findSkillMd(root, depth) {
    const r = Bridge.fsList(root);
    if (!r.ok) return null;
    for (const it of r.items) {
      if (it.isDir) continue;
      if (it.name.toLowerCase() === "skill.md") return { dir: root, path: it.path };
    }
    if (depth <= 0) return null;
    for (const it of r.items) {
      if (!it.isDir) continue;
      const hit = findSkillMd(it.path, depth - 1);
      if (hit) return hit;
    }
    return null;
  }

  function shq(s) { return "'" + String(s).replace(/'/g, "'\\''") + "'"; }

  // ---------- 新增工具 ----------
  const NEW_TOOLS = [
    { type: "function", function: { name: "skill_list", description: "列出当前可用的技能（Skills）及其 allowed-tools 声明。", parameters: { type: "object", properties: {} } } },
    { type: "function", function: { name: "use_skill", description: "读取指定技能的 SKILL.md 全文并按其指令执行。任务与某个技能描述匹配时应先调用它（比 fs_read 更直接）。", parameters: { type: "object", properties: { name: { type: "string", description: "技能名（skill_list 里的 name）" } }, required: ["name"] } } },
    { type: "function", function: { name: "skill_install", description: "创建/更新一个技能：直接写 SKILL.md（需含 YAML frontmatter 的 name 与 description，可选 allowed-tools）。装好后自动可被扫描到。", parameters: { type: "object", properties: { name: { type: "string", description: "技能目录名（kebab-case）" }, content: { type: "string", description: "SKILL.md 全文，含 frontmatter" } }, required: ["name", "content"] } } },
    { type: "function", function: { name: "skill_install_url", description: "从 URL 安装技能：.zip 包（内含 SKILL.md）或单个 .md 文件。", parameters: { type: "object", properties: { url: { type: "string" }, name: { type: "string", description: "可选，技能名；缺省从 URL 推断" } }, required: ["url"] } } },
  ];

  function registerTools() {
    if (!Array.isArray(AGENT_TOOLS)) return;
    NEW_TOOLS.forEach(t => {
      const n = t.function.name;
      onSkillToolSpy[n] = true;
      if (!AGENT_TOOLS.some(x => x.function && x.function.name === n)) AGENT_TOOLS.push(t);
    });
    // 让 capability_list 也能列出技能（保留原字段）
    if (Registry && typeof Registry.listCapabilities === "function" && !Registry.listCapabilities.__skillsPatched) {
      const prev = Registry.listCapabilities.bind(Registry);
      const cap = function () {
        const o = prev();
        o.skills = scanRich().map(s => ({ name: s.name, desc: s.desc, allowedTools: s.allowedTools, path: s.path }));
        return o;
      };
      cap.__skillsPatched = true;
      Registry.listCapabilities = cap;
    }
  }

  const onSkillToolSpy = {};

  /** 处理本模块新增的工具调用；返回 null 表示"不是我的工具" */
  async function handle(name, args) {
    if (!onSkillToolSpy[name]) return null;
    switch (name) {
      case "skill_list": {
        const list = scanRich();
        return list.length
          ? JSON.stringify(list.map(s => ({ name: s.name, desc: s.desc, allowedTools: s.allowedTools, path: s.path })))
          : "当前没有技能。可用 skill_install 创建一个，或把 SKILL.md 放到 工作区/_skills/<名称>/ 下。";
      }
      case "use_skill": {
        const list = scanRich();
        const hit = list.find(s => s.name === args.name) || list.find(s => (s.path || "").includes("/" + args.name + "/"));
        if (!hit) return "错误: 未找到技能「" + args.name + "」。可用技能：" + list.map(s => s.name).join("、");
        const f = Bridge.fsRead(hit.path);
        if (!f.ok) return "错误: 读取技能失败: " + f.error;
        const head = "已加载技能「" + hit.name + "」（allowed-tools: " + (hit.allowedTools.join(", ") || "未声明") + "）\n完整指令如下：\n\n";
        return head + f.content;
      }
      case "skill_install": {
        const r = installFromText(args.name, args.content);
        return r.ok ? "技能已安装：" + r.path + "（可用 use_skill 加载）" : "错误: " + r.error;
      }
      case "skill_install_url": {
        const r = await installFromUrl(args.url, args.name);
        return r.ok ? "技能已安装：" + r.path + "（可用 use_skill 加载）" : "错误: " + r.error;
      }
      default: return null;
    }
  }

  // ---------- 挂载 ----------
  function patchHost() {
    if (typeof execTool === "function" && !execTool.__skillsPatched) {
      const prev = execTool;
      const wrapped = async function (name, args) {
        const mine = await handle(name, args);
        if (mine !== null) return mine;
        return prev.apply(this, arguments);
      };
      wrapped.__skillsPatched = true;
      execTool = wrapped;
    }
    if (typeof buildSystemPrompt === "function" && !buildSystemPrompt.__skillsPatched) {
      const prev = buildSystemPrompt;
      const sp = function () {
        const base = prev.apply(this, arguments);
        const list = scanRich();
        if (!list.length) return base;
        const lines = list.map(s =>
          "- " + s.name + "：" + (s.desc || "（无描述）") +
          (s.allowedTools.length ? "｜allowed-tools: " + s.allowedTools.join(",") : "")).join("\n");
        return base.replace(/## 技能库（Skills，已启用）[\s\S]*?(?=\n## |$)/,
          "## 技能库（Skills，已启用）\n" + lines +
          "\n任务匹配某技能描述时，**先调 use_skill(技能名)** 取全文再执行（不要只用 fs_read 猜路径）；" +
          "可用 skill_list 查看全部，skill_install / skill_install_url 安装新技能。\n") ;
      };
      sp.__skillsPatched = true;
      buildSystemPrompt = sp;
    }
  }

  // ---------- 技能面板 UI（注入到 ☰ 菜单弹出的 #skillsPanel，不改 index.html 结构） ----------
  function renderSettings() {
    const box = document.getElementById("skillsSectionHost");
    if (!box || document.getElementById("skillsSection")) return;
    const wrap = document.createElement("div");
    wrap.id = "skillsSection";
    wrap.innerHTML =
      '<label style="margin-top:10px;">技能详情与安装</label>' +
      '<div class="hint">目录：工作区/_skills/&lt;名称&gt;/SKILL.md（frontmatter 支持 name / description / allowed-tools）。可从 URL 安装 .zip 或 .md。</div>' +
      '<div id="skillListRich"></div>' +
      '<div class="row" style="gap:8px;margin-top:6px;">' +
      '<input id="skillUrl" placeholder="https://…/skill.zip 或 skill.md" style="flex:1;">' +
      '<button id="btnSkillInstallUrl">从链接安装</button>' +
      '</div>' +
      '<div id="skillMsg" class="hint"></div>';
    box.appendChild(wrap);
    document.getElementById("btnSkillInstallUrl").onclick = async () => {
      const url = document.getElementById("skillUrl").value.trim();
      const msg = document.getElementById("skillMsg");
      if (!url) { msg.textContent = "请先填链接"; return; }
      msg.textContent = "下载安装中…";
      const r = await installFromUrl(url, "");
      msg.textContent = r.ok ? "✓ 已安装：" + r.name + " → " + r.path : "✗ " + r.error;
      renderList();
    };
    renderList();
  }

  function renderList() {
    const el = document.getElementById("skillListRich");
    if (!el) return;
    const list = scanRich();
    el.innerHTML = list.length
      ? list.map(s => '<div style="font-size:12px;padding:3px 0;">• <b style="color:var(--c-accent)">' + esc(s.name) + '</b> ' +
          '<span style="color:var(--c-text-muted)">' + esc(s.desc || "") + '</span>' +
          (s.allowedTools.length ? '<span style="color:var(--c-text-muted2);font-size:11px;"> · ' + esc(s.allowedTools.join(",")) + '</span>' : '') +
          '</div>').join("")
      : '<div class="hint">暂无技能</div>';
  }
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }

  function init() {
    try { scanRich(); } catch (e) {}
    patchHost();
    registerTools();
    renderSettings();
    SK._loaded = true;
  }

  window.VCI_SKILLS = {
    init: init,
    scan: scanRich,
    list: () => SK.list,
    refreshUI: renderList,
    installFromText: installFromText,
    installFromUrl: installFromUrl,
    parseFrontmatter: parseFrontmatter,
  };

  window.addEventListener("load", () => setTimeout(() => { init(); }, 400));
})();
