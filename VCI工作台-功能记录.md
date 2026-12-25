# VCI 工作台 · 功能记录

> 记录功能的演进与版本号规则。每次对功能的完善、对同一功能的打磨，都在这里留痕。
> 配套文件：《VCI工作台-公共记录》（公共事件流水）。
> 本文件同步收录进公开仓库 `https://github.com/LiuBaiPang/VCI.git`。

---

## 一、版本号规则（2026-12-04 起执行）

版本号格式：**A.B.C**

| 段 | 含义 | 什么时候动它 |
|---|---|---|
| **A** | 大版本发布的第几次 | 只在出大版本（里程碑版）时 A 加 1；常规功能发布不动 A |
| **B** | 对功能的完善 | 新增功能、补齐能力时，B 加 1 |
| **C** | 对同一个功能的第几次打磨 | 不加新功能，只反复修/优化同一功能时，C 加 1 |

要点：

1. **只增不减**，三段都是非负整数；不回退、不复用旧号。
   （唯一例外是第 5 条的 0.40.0 起点调整——那是一次**已声明的一次性改号**，不构成先例。）
2. 动了哪一段，就按那段的含义记进本文件的"功能记录"，说明这次改的是发布、完善还是打磨。
3. Android `versionCode` 必须始终严格递增（当前 110），保证新包永远能覆盖安装旧包。
4. 当前版本：**0.46.3**（A=0 · B=46 · C=3，versionCode 110）。
5. **版本号起点（2026-12-09 定）**：自本版起**以 0.40 起算**——
   原计划的 0.32.2 尚未提交、未发布，直接改为 **0.40.0（versionCode 100）**，B 段从 32 跳到 40、C 归 0。
   此前 0.24.0 → 0.32.1 的演进照旧有效，只是「下一段从 40 开始」。
   `versionCode` 仍严格递增（99 → 100），老用户可正常覆盖升级。
6. **A 段口径（2026-12-08 定）**：原表述「每完成一次正式发布，A 加 1」作废 ——
   那会让 0.31.0 这种常规功能发布被迫跳成 1.31.0。改为**只有大版本/里程碑发布才进 A**，
   常规功能发布只动 B、打磨只动 C，A 保持 0。本次 0.31.0 发布即按此执行（A 未进位）。

---

## 二、功能记录

### 0.46.3（versionCode 110）· 2026-12-26 · 恢复至 v0.46.0 老版 Agent 对话与回复状态

- **类型**：打磨（C 段 +1）—— 按用户要求，将 Agent 对话与模型请求/回复链路完整回退至 `v0.46.0`（`b4b459a`，与 `v0.45.1` 及更早版本一致的基线），其余功能（0.46.0 液态玻璃、0.45.x 引导开关与更新等）全部保持不动。
- **回退范围（精准对应 0.46.1 + 0.46.2 改动，不动其他模块）**：
  - `proj/app/src/main/assets/www/app.js`：完整恢复至 `b4b459a`（移除 `0.46.1`/`0.46.2` 新增的 `stripSpecialTokens`、`looksTokenSalad`、`isReasoningModel`、`resolveThinking`、`saladCore`/`reasoningSalad`/`contentSalad`、`badLlmTurnReason`、`toWireMessages`、`agentLoop` 乱码丢弃重试环、`sanitizeHistory` 伪正文清空、`cfgThinkMode` 设置项；恢复老版 `normalizeLlmMessage`、`callLLM` 默认携带 `temperature`、老版 `agentLoop` 与 `sanitizeHistory`）。
  - `proj/app/src/main/assets/www/index.html`：移除 `0.46.2` 新增的 `#cfgThinkMode` 下拉项，恢复至 `b4b459a`。
  - `proj/app/src/main/java/com/vci/mobileide/JsBridge.kt`：`doHttp` 响应读取恢复为老版 `resp.body?.string() ?: ""`（`b4b459a`）。
  - `tools/tests/`：恢复 `llm-retry.test.mjs` 至 `b4b459a`，移除 `mimo-sanitize.test.mjs`（单测回到 87 项）。
- **版本**：`versionName 0.46.2 → 0.46.3`、`versionCode 109 → 110`（保证可直接覆盖安装 0.46.2）。

### 0.46.2（versionCode 109）· 2026-12-25 · 修：mimo 乱码根治（检测 → 丢弃 → 重试）

- **类型**：打磨（C 段 +1）—— 只修同一个问题（mimo 乱码），不加功能入口；**取代 0.46.1 的修法**。
- **现象**：用 mimo 时 AI 气泡里出现 `🧠 思维链输出：Model — needs — static…` 这类词沙拉，正文为空。
- **这次怎么查的**：拿用户提供的真实 key（`mimo-v2.6-flash`），用线上**真实的 `callLLM` 代码** + 18 个真实工具，
  跑多轮 agent 循环做对照（每组 16~20 次），而不是凭推测改：
  | 配置 | 结果 |
  |---|---|
  | 单轮简单问答 / 单轮带工具 | 全部正常 —— 乱码只出在**多轮工具调用**里 |
  | 回传思维链：原样 / 剥掉（0.46.1）/ 改写进正文（0.46.0） | **三种都复现过乱码** → 与回传方式无关，是上游间歇性不稳 |
  | 关思考（`thinking:disabled`） | **更糟**：16 次只有 3 次跑完，14 个回合被判坏（12 次正文乱码，含工具调用格式 `<tool_call>…` 漏进正文） |
  | 开思考（默认）+ 自愈 | **20/20 跑完、历史零乱码**（13 次回合被丢弃重试，约占回合数的一成） |
  | 开思考、无自愈（对照） | 约 1/4~1/3 的任务会撞上至少一次乱码或空回复 |
  结论：**0.46.1 的「剥掉思维链 + 推理模型不发温度」不是根治**；我自己中途也走过弯路（一度以为关思考更稳，
  那是统计口径只数了乱码、没数「是否跑完」造成的错觉），已用端到端数据纠正。
- **改法**：
  - **乱码/空回合检测**（`reasoningSalad` / `contentSalad` / `looksTokenSalad` / `badLlmTurnReason`）：
    按 token 统计连续重复、单 token 占比、40-token 滑窗去重率；用 5 条真实乱码 + 92 条真实正常输出校准
    （真乱码全中、正常思维链 0 误报；正文先摘掉表格/代码块/行内代码/路径再算，避免把合法重复当乱码；
    工具调用格式漏进正文（`<tool_call>`、`<function=`）也算坏回合）。
  - **agentLoop 自愈**：坏回合**不进历史、不展示**，丢弃后重试（第 1 次原设置重新采样，第 2 次对 MiMo 换思考模式）；
    连续 3 次都坏才给出明确提示，历史依然干净。被 `max_tokens` 截断（`finish_reason=length`）不重试，单独提示。
  - **不再把思维链改写成正文**：`normalizeLlmMessage` 保持 `content` 为空、思维链留在 `reasoning_content`
    （旧的 `🧠 思维链输出` 伪正文是历史污染源）；旧存档里遗留的伪正文在 `sanitizeHistory` 里清空。
  - **出站整形** `toWireMessages`（纯函数，不改存档）：思考开着时按 MiMo 官方要求回传 `reasoning_content`
    （乱码的不回传）；没有正文又没有工具调用的 assistant 消息补中性占位。
  - **设置页新增「思考模式」**（参数与审批）：自动（沿用模型默认，推荐）/ 关闭 / 开启；
    网关不认 `thinking` 字段时（400）自动去掉重试。
- **测试**：`tools/tests/mimo-sanitize.test.mjs` 重写（真实乱码样本进了用例，含「文件路径列表不误报」「工具调用格式漏进正文」两条真接口复现的回归），
  `llm-retry.test.mjs` 补抠新依赖；全量 **100/100**。
- **验证**：真接口端到端（线上 `callLLM` + 18 个真实工具）：默认配置 **20/20 跑完、坏回合被丢弃 0 次进入历史**；
  详见本条「这次怎么查的」。**未验证**：用户手机上的真实长对话（需装 0.46.2 后观察）。
- **仍然存在的边界**：上游乱码是间歇性的，自愈只能保证「不进历史、自动重试」，每次重试会多耗一次请求；
  若某个中转站/模型的乱码率远高于一成，重试 2 次后仍会提示失败（此时换端点/模型更有效）。
### 0.46.1（versionCode 108）· 2026-12-25 · 修：mimo 模型乱码、无法正常对话

- **类型**：打磨（C 段 +1）—— 只修对话质量，不加功能。
- **现象**：连 mimo 模型持续蹦乱码（token 沙拉 + 路径/HTML 残片），无法正常对话；
  发送后任务立刻显示"已发送完"——乱码回复不带工具调用 → `isFinal` → 循环结束、按钮复位（是症状不是独立 bug）。
- **根因（四层，全部修掉）**：
  1. **雪球主犯**：旧版把空正文的思维链改写成「🧠 思维链输出：…」伪正文存进历史**原样回传**，
     模型被自己的脏文本带崩 → 越聊越乱（截图里的乱码正是它自己上一轮的输出）；
  2. 网关没做 `skip_special_tokens` → `<|...|>`、`<thinking>` 类残片直接进正文与历史；
  3. 推理模型吃 `temperature`（被拒 400，或干扰思考链采样——官方锁死温度为 1 的原因）；
  4. 潜在：OkHttp `string()` 按**错标的 charset** 解码 → 中文整体乱码、而 ASCII 工具参数幸存（现象极具迷惑性）。
- **改法**：
  - 新增四个顶层可测函数：`stripSpecialTokens`（剥特殊 token）、`looksTokenSalad`（乱码哨兵）、
    `isReasoningModel`（mimo/reasoner/qwq/thinking/r1/o1–o4/gpt-5 命中；`*-chat` 对话变体除外）、`cleanOutboundMsg`（出站清污）；
  - `normalizeLlmMessage` 入站清污 + 哨兵留痕 `warnCtx("llm.token_salad")`（为下次归因存证）；
  - `sanitizeHistory` 每轮发送前出站：🧠 伪正文 → 中性占位「（上一轮模型只输出了思考，没有正文）」、
    剥 token、删 `reasoning_content` 字段 —— **断雪球主防线**；
  - `callLLM`：推理模型不发 `temperature`；400 报 `temperature/top_p` → `{noTemp:true}` 自动降级重试一次；
  - `JsBridge.doHttp`：强制 UTF-8 解码（RFC 8259 只允许 UTF-8，不信 charset 头）。
- **验证**：
  - 新增 `tools/tests/mimo-sanitize.test.mjs` **9 例**（含照抄实测截图乱码形状的端到端断言）；
  - 全量回归 **96/96 通过**（`llm-retry.test` 同步补抠 `isReasoningModel` 依赖）；
  - 浏览器实测：四函数行为全符合预期、液态玻璃皮肤无回归（tier=ultra）；
  - Gradle `BUILD SUCCESSFUL`，aapt 核验 `versionCode 108 / 0.46.1`。
- **若修后仍乱**：本修复保证"不再自我放大"——若首条仍沙拉，说明上游端点（官方/中转）本身在吐乱码，
  凭 `llm.token_salad` 留痕或抓原始响应定位上游；另可试换官方端点排除中转问题。

### 0.46.0（versionCode 107）· 2026-12-25 · 液态玻璃按 lbx-liquid-glass 标准接入与实机光效调优

- **类型**：完善（B 段 +1）—— 引入 `lbx-liquid-glass` 标准改造界面能力，并完成 Android 15 实机审查与光效调优。
- **来源**：`lbx-liquid-glass` skill（WebGL2 真折射 + CSS 降级的液态玻璃标准），按「改造已有网页」路径接入，并对齐项目全局「UI 指针跟随光效与伪元素容器边界强约束」。
- **交付**：
  | 文件 | 角色 |
  |---|---|
  | `glass.css` / `glass.js` | 标准核心 + 调优：材质令牌、深色镜面内环去粉白化、弹簧按压、局部像素定半径光斑（`--lg-px`/`--lg-py` + `72px`）、`refresh()` 动态按钮补绑、触屏 `@media(hover:hover)` 隔离、Ultra→Standard→Lite 降级 |
  | `vcix-glass-scene.js`（新） | 极光 canvas 场景（15fps 漂移 + 顶部中段极光冠补光 + 光带），**Ultra 档采样源**；`destroy()` 完整解绑 `resize` |
  | `vcix-skins.css` | 删 CSS 极光；「一·五 桥接层」抬特异度；顶栏 Ultra 清透薄雾（`--lg-fill: rgba(255,255,255,.04)`）；主按钮染色内环；`#updateBanner` 悬浮圆角胶囊；可滚动玻璃框（`#appSelectMenu` 等）免伪元素断层；开关弹簧化 |
  | `vcix-skin.js` | 配色 → `--lg-*` 映射、挂载/销毁生命周期（`patchSetTheme` 补调 `stopGlass()` 防切经典泄漏）、动态面补标同步 `lgUI.refresh()`、🎨 面板显示渲染档位 |
  | `style.css` | `#drawer`（项目文件）面板头改为流式行首标题 + 紧凑间距，修复 260px 宽下标题叠压 `⟳` 与 `×` 右侧越界 |
  | `tools/tests/liquid-glass.test.mjs` | 新增 4 条单测锁定同选择器闭合包含块、局部像素定半径光斑、`refresh()` 动态绑定与 `setTheme` 清场 |
- **渲染分区**（skill 指引：大面板保阅读、能采样的面才上真折射）：
  **#topbar = Ultra**（背后恒为纯极光 + 顶部极光冠，采样连续无黑洞，`data-lens=12 strength=0.65`）；
  其余面板/弹窗 = Standard（`backdrop-filter`，`--lg-soft:16px` 保代码可读性）；
  按钮只做半透明 + 弹簧 + 局部像素定半径高光（**不加 backdrop-filter**，严守性能红线）。
- **接入与实机审查修复的坑（改这套东西前必读）**：
  1. **`--lg-*` 必须同时写到 body**：`glass.css` 把令牌定义在 `.lg-root`（=body），只写 `html` 会被 `body` 默认值遮蔽。
  2. **`:root` 是伪类不吃 id 档**：桥接层必须把表面 ID 列表写进选择器才能盖过 `style.css` 的 `#topbar` (1,0,1)。
  3. **`resize()` 误调不存在的 `redraw()`**：曾导致 `startGlass` 中断跳过挂载（已修为 `drawFrame`）。
  4. **深色模式亮色内发光造成 3px 粉白描边**：原 `#ffffff80`/`#ffffff52` + `--lg-hair:.55` 为浅色玻璃口径，深色下淹没染色主按钮；现按亮/暗拆出 `--lg-rim-hi/lo/shade`，深色收敛为 1px 锐利镜面边 + 主按钮同色染色内环。
  5. **动态后注入按钮（`#btnAccount`）与光斑边界**：`ai-account.js` 晚于 `mount()` 注入顶栏按钮，原 `MutationObserver` 只补 `data-glass` 未绑事件；现 `LBXGlass` 暴露 `refresh()` 随补标联动绑定，光斑统一走局部像素 `--lg-px`/`--lg-py` 定半径 `72px` 且同选择器闭合 `position:relative;overflow:hidden;isolation:isolate`，触屏抬手零死光斑残留。
  6. **`setTheme` 切经典漏调 `stopGlass()` 与可滚动框伪元素截断**：均已修复并由单测与 CDP 门禁盯住。
- **验证**（MuMu Android 15 · API 35 · Adreno 640 WebGL2 + `android` CLI + CDP 实测，2026-12-25）：
  - 首载：`tier=ultra`、透镜画布 1200×51、场景 1098×594（1:1 CSS 像素）、顶栏全宽极光真折射；
  - 悬停/按压门禁：全量 13 个 `[data-glass]` 按钮逐个断言 `position!=='static'` 且 `overflow==='hidden'`，局部像素 `72px` 光斑严格裁剪在单控件内（含动态 `#btnAccount` 与宽条 `#btnSend`），零跨钮串光、抬手零残留；
  - 档位降级与无障碍实测：`Standard`（销透镜、退回 `blur(16px)`）、`Lite`（`backdrop-filter:none` + 实底）、`prefers-reduced-motion: reduce`（过渡压至 `0.01ms` + 极光停帧）、`setTheme` 经典↔玻璃往返零残留全部实机通过；
  - 门禁：`node tools/verify.mjs --build` **35/35 全绿**（混淆 12/12、单测 83 → **87 通过**、双变体 APK 各 **18/18** 断言通过）。

### 0.45.1（versionCode 106）· 2026-12-09 · 修：更新包下错地方

- **类型**：打磨（C 段 +1）—— 不加功能，只修同一条下载路径。
- **问题**：点「下载更新」后，安装包被下到了**当前打开的项目根目录**，
  而不是约定的 `VCodingProjects/VCI更新/`——在文件树的工作区根上根本找不到。
- **根因**：`updateDir()` 写的是 `State.workspace`，
  而它**跟着所选项目变**（`switchProject` 会改它，也可能是用户在外面注册的项目根）。
  我当时把它当成了「工作区根目录」，其实是「当前项目根目录」——**两者不是一回事**。
- **改法**：改用 `State.rootWorkspace`（启动时 `Bridge.getWorkspaceRoot()` 定死，
  不随切项目变化）；根还没初始化时才兜底用 `State.workspace`。
- **测试**：`update-download.test.mjs` 新增 `updateDir` 回归——
  开着子项目 / 外部项目根 / 没选项目 / 根未初始化 / 全空，五种情况都必须落在工作区根。
- **遗留**：已经在错误位置下过的那个包不会被自动挪走（App 不知道它在哪），
  用户手动删掉即可。

### 0.45.0（versionCode 105）· 2026-12-09 · 引导开关 + 排队消息三个处理按钮

- **类型**：完善（B 段 +1）—— 给已有的排队能力补上**显式开关**与**等待期可改主意**。
- **问题**：0.42.0 的排队只藏在「运行中按 ⏎」里，**界面上没有任何入口**，
  用户装完找不到「引导/排队」在哪；而且排队之后只能整条删掉，不能改也不能提前发。
- **① 引导开关（`#btnGuide`，就在 ACT 旁边）**
  | 状态 | 按 ⏎ 的行为 |
  |---|---|
  | **亮起** | **立即发送**——有任务在跑就**打断它**，这条马上发 |
  | **熄灭**（默认） | **排队**——等当前这轮跑完再发（0.42.0 起的原行为） |
  - 空闲时两种状态都直接发，排队只有「有东西在跑」时才有意义（`sendRoute()` 就是这张规格表）。
  - 默认**熄灭**：和 0.42~0.44 行为一致，也更安全（不会一回车就把任务杀了）。
  - 持久化到 `localStorage["vci.guideNow"]`；圆点是「亮/熄」的视觉本体，底色只作辅助。
- **② 排队消息的三个处理按钮（等待期间可改主意）**
  每条排队消息从「胶囊 + ✕」改成**卡片**，带 `立即引导` / `修改编辑` / `取消发送`：
  - **立即引导** → 挪出队列、打断当前任务、立刻发（与引导开按 ⏎ 同一条路）
  - **修改编辑** → 取回到输入框、聚焦，**不自动发**（避免改一半被送出去）
  - **取消发送** → 直接丢掉
- **实现要点**：引导打断**不能在调用处直接 `agentLoop()`**——那一刻上一轮还在收尾
  （写回执、存档），两边会抢同一个会话。先把消息挂到 `State.guidePending`，
  由 `agentLoop` 的 `finally` 接手起跑；`finally` 里**引导打断的优先、其次才轮到排队的**，
  引导那条跑完后它自己的 `finally` 会回来 `drainSendQueue()`，队列不会丢。
- **测试**：新增 `tools/tests/guide-switch.test.mjs`——
  `sendRoute` 规格表（空闲/运行 × 开关）+ `renderSendQueue` 必须画出三个按钮。

### 0.44.0（versionCode 104）· 2026-12-09 · 应用内更新：下载到 VCI更新/ + 一键安装

- **类型**：完善（B 段 +1）—— 新增「应用内更新」能力。
- **问题**：0.42.0 的更新横幅按钮叫「查看 / 下载」，动作是跳**内置浏览器面板**；
  面板没起来时用户看到的就是**点了没反应**（0.43.0 发出去后实测反馈）。
- **改法**：主路径改成**直接把 APK 下到文件里**，下完给「立即安装」；
  浏览器降级入口挪到失败态里（「改用浏览器」），不再当主按钮。
- **落盘位置**：`<工作区根目录>/VCI更新/`（用户选定），目录不存在就 `fsMkdir` 建。
- **Kotlin 侧新增**：
  - `httpDownload(reqId, url, destPath, expectBytes)` —— **流式**写盘。
    不能复用 `httpGet`：它把整个 body 读成**字符串**，33MB 的 APK 会被 UTF-8 解码搅烂且全进内存。
    先写 `.part`，**字节数校验通过才改名**——否则半截包会留在目录里被当成完整包点开安装。
    进度节流 200ms 一次（64KB 一块读，不节流会把 WebView 刷爆）；支持 `downloadCancel` 立即取消。
  - `installApk(path)` —— 目标必须过 `resolveSafe`（只认工作区内），
    走 FileProvider 授权 URI（`file://` 在 API 24+ 被拦）；
    没开「安装未知应用」时**直接把那个开关页拉起来**，而不是弹个没下文的错误。
  - Manifest 新增 `REQUEST_INSTALL_PACKAGES`（普通权限、装机即授予；
    用户仍需在系统里给本 App 打开一次该开关）。
- **网络**：下载地址依次试直连 + 与终端环境同一套国内镜像（ghfast.top / gh-proxy.com / ghproxy.net），
  全挂了才进失败态（失败态里给「重试」和「改用浏览器」）。
- **横幅状态机**：`ready → downloading（进度条 + 取消）→ done（立即安装）/ error（重试 · 改用浏览器）`。
  进度**就地改文本与条宽**，不重画整条横幅——重画会把「取消」按钮换掉，正点的时候会点空。
- **测试**：新增 `tools/tests/update-download.test.mjs`（下载候选 URL、资产挑选、体积格式化）。

### 0.43.0（versionCode 103）· 2026-12-09 · 发版验证包（只改编号，无代码改动）

- **类型**：**B 段 +1，用户指定**——本次**没有任何代码改动**，`proj/` 下只有 `build.gradle`
  的 `versionCode`/`versionName` 两行变了，README 与本文件的版本行跟着改（门禁要求三处一致）。
- **为什么要单独出一版**：0.42.0 新增的「GitHub 新版提醒」**没法在 0.42.0 自己身上验证**——
  自己查自己永远是「已是最新」。必须有一个**比已装版本更新**的 Release 挂到 GitHub 上，
  才能端到端验证：已装 0.42.0 → 检测到 0.43.0 → 弹横幅。
- **口径说明**：按规则 B 段本应是「新增功能、补齐能力」，本次两者都不是，
  属于**为验证既有能力而发的包**；记在这里是为了不让人以为漏改了什么。
  与 0.40.0 的起点调整一样，是**已声明的一次性用法**，不构成先例。
- **验收**：装 0.43.0 之前先在 0.42.0 上清掉 6 小时节流标记，启动 5 秒内应弹
  「⬆️ 发现新版本 v0.43.0（当前 v0.42.0）」，点「忽略此版本」后不再弹。

### 0.42.0（versionCode 102）· 2026-12-09 · 运行中排队发送 + GitHub 新版提醒

- **类型**：完善（B 段 +1）—— 两个此前**完全不存在**的能力（动手前先全量搜过，不是"有没有做好"而是"有没有"）。
- **① 运行中排队发送（`sendQueue`）**
  - **问题**：任务运行中发送键已切成「停止」，此时按 ⏎ 会走 `abortAgent()` ——
    用户打完一段话按回车 = **误杀任务**，而那句话还留在输入框里，观感是「我发了但它没反应」。
  - **改法**：
    - 运行中且**没在等回答/审批**时，⏎ 改为**排队**（`queueCurrentMessage`），不再中断；
    - 计划审批 / `ask_user` 挂起时仍走原路 —— 那时 ⏎ 是「回答」，不是「新任务」；
    - **空输入不静默停任务**，改为轻晃 + 引导：「输入内容按 ⏎ 排队发送；点『停止』才会中断任务」；
    - 任务开跑时若输入框里还有字，弹一次提示说明 ⏎ 是排队。
  - **落地**：队列随会话存盘（`sendQueue` 字段），进程被杀回来还在；**图片 dataURL 不落盘**（会撑爆会话文件，正文里已有 `[附件]` 路径行）。
  - **自动续发**：`agentLoop` 的 `finally` 里调 `drainSendQueue()` ——
    **先等到真正要发的那一刻才 shift**，否则延迟启动期间用户手动开了新任务，那条消息会凭空消失。
  - **UI**：`#sendQueue` 胶囊条（虚线边框 = 还没真发出去），可单条 ✕ 移出；上限 20 条。
  - **路径复用**：抽出 `buildOutgoingMessage()` 供「正常发送」与「排队」共用 ——
    少抽一处就会留下「排队的消息没有附件」这种只在一半路径上出现的 bug。
- **② GitHub 新版提醒（`checkForUpdate`）**
  - **入口**：启动 5 秒后自动查一次；设置页「版本」行新增**检查更新**按钮可随时手动查。
  - **三条硬约束**：
    1. **静默失败** —— 断网 / 被墙 / 限流一律不打扰；更新提醒是锦上添花，不是开机自检项；
    2. **6 小时最多查一次** —— 未认证 GitHub API 每 IP 每小时只有 60 次配额；
    3. **忽略过的版本不再提醒**（`vci.update.dismissed`），否则同一条会天天弹。
  - **比较**：`parseVersionTag` / `isNewerVersion` 逐段数值比；**任一端认不出 → 不提醒**（宁可漏报也不误报，
    否则 `VCI-GLASS-2` 这类标签会把用户吓一跳）。
  - **网络**：直连 `api.github.com` 失败后依次走与终端环境同一套国内镜像前缀（ghfast.top 等）。
  - **UI**：独立 `#updateBanner`（不与 `#envBanner` 抢节点，两者可并存），三个自绘按钮：查看 / 下载、忽略此版本、仅本次隐藏。
- **测试**：新增 `tools/tests/update-check.test.mjs`（版本解析与比较）与 `tools/tests/send-queue.test.mjs`（队列规范化）。

### 0.41.0（versionCode 101）· 2026-12-09 · 任务收件箱（可恢复 + 结果交付）

- **类型**：完善（B 段 +1）—— 新增「任务生命周期」能力，补齐 0.32.1 只做了一半的问题。
- **问题**：0.32.1 加了前台保活，但**进程仍可能被系统回收**（保活不是万能的）。
  回来后用户面对的是一段「看起来还在」的对话，却**不知道刚才那个任务是死是活**——
  对话能恢复 ≠ 用户知道该接着干什么。这是「退后台被打断」的另一半。
- **实现**：新增 `TaskInbox` 模块，落盘在 `<工作区>/.vci/tasks/`
  - `_active.json`：任务进行中的标记，**进程若被杀它会留下来** → 下次启动判定为「中断」，并报出断在第几轮
  - `receipts.json`：任务回执（成功/失败 + 轮数 + 摘要），最多留 20 条
  - 「是否已看过」记在 localStorage 且**按工作区隔离**，避免每次启动重复播报
- **与 `saveChat` 的分工**（两者不可互相替代）：
  `saveChat` 存**对话内容**（防输出丢了）；`TaskInbox` 存**任务生命周期**（防不知道任务怎么了）。
- **交付方式**：启动时 `deliverTaskInbox()` 把结果递进聊天——
  中断 →「⚠️ 上次任务没能跑完（进程在半路被系统回收）· 已进行到第 N 轮 · 直接发『继续』即可接着跑」；
  完成/失败 →「✅/❌ 上次任务已完成」。
- **挂载点**：`agentLoop` 开头 `begin` → 每轮 `progress` → `finally` 里 `finish`（在 `saveChat` 之前，
  因为 `finish` 会删掉 `_active`，而回执要读它的轮数）。
- **测试**：新增 10 个用例（`tools/tests/task-inbox.test.mjs`）——
  含「finish 必须同时写回执并删 `_active`」「回执上限 20」「已读不重播」「坏文件不能带崩启动流程」。

### 0.40.0（versionCode 100）· 2026-12-09 · 版本号新起点 + 工程门禁与 agent 硬化

- **类型**：完善（B 段）—— 无新增功能入口，全部是对既有行为的加固与可观测性补齐；
  本版同时**把版本号起点调到 0.40**（原 0.32.2 未提交未发布，直接改为 0.40.0）。
- **来源**：ZCode 源码解析 + 13 个主流 agent harness 横向调研后的整改（见
  `apk产出/探索汇报/ZCode结构解析与AgentHarness对比.html` 与《VCI工作台-行为Spec.md》）。

**P0 止血**

- **错误吞噬治理**：新增 `warnCtx()` 统一留痕。VCI 原有 app.js 122 个 catch 中 **77 个为空**、
  Kotlin 106 个中 54 个为空（与 ZCode 自评的「约 720 个 catch + 80+ 兜底」同一类病）。
  本次至少堵住三处关键路径：`saveChat`（存档失败原本完全静默 → 现在记日志 + 60s 节流 toast 告警）、
  插件回包 catch、`approvePlugin` 持久化失败。
- **出包防呆** `tools/verify-apk.js`：zip 完整性、关键条目、前端 JS 可编译、
  Manifest 包名/保活服务/前台权限/版本串、**签名 CN 必须与 debug|release 变体匹配**、versionName/versionCode。
  背景是真实事故：用户手机装的是 debug 包却去装 release，报「签名不一致」；以及 0.32.0 发布时 README 版本漏改。
- **一键门禁** `tools/verify.mjs`：语法 → 单测 → 混淆产物新鲜度 → 文档版本一致 → 架构硬规则 →（可选）构建 → APK 断言。

**P1 agent 硬化**

- **上下文分层（microcompact）**：`buildSendHistory` 原本超预算就**整组丢**最老消息，
  模型连"做过什么"都忘。现改为先清**较老工具结果正文**（保留最近 5 条原文），
  角色 / `tool_calls` 配对 / assistant 结论全保留；**在副本上做**，`State.chatHistory` 存档不受影响。
  仍不够才退回整组丢（至少留 2 组）。
- **模型请求重试分类**：`classifyLlmFailure` 把 network/timeout/429/408/5xx 判为可重试，
  4xx（除 408/429）绝不重试（配置错重试只烧额度）；指数退避 + 抖动（防同时醒来再撞限流）。
  VCI 走非流式，`callLLM` 抛错时本轮尚未产出内容，故重试不会造成重复文本/重复工具调用。
- **超时夹取**：新增 `clampShellTimeout`，shell 超时夹进 **[1,600]s**（缺省 120s）——
  原先 `timeout_sec` 无上限，传 999999 就能把任务挂死。唯一收口点 `Bridge.shellRun`，
  agent 的 `shell_run`、插件 `shell.run`、终端手动执行三条路径统一受控。
- **只读命令免审批**：新增 `isReadOnlyShellCommand`（保守白名单 + 分段校验 + 破坏性词黑名单）。
  `danger`/`each` 档下只读命令自动放行——否则 AI 光是 `ls`/`cat` 就打断十几次，安全档形同虚设。
  判定原则：**宁可漏放，不可误放**。

**P2 高风险动作强制分级**

- **插件敏感审批分级** `PLUGIN_SENSITIVE`：`stlink.write` 为 **hard 级，永远询问**
  （原实现是"批一次永久放行"——烧录覆盖芯片不可撤销却被一次点击永久授权）；
  `shell.run`/`fs.delete` 为 soft 级，记住但 **24 小时过期**；
  旧版无时间戳的 `true` 一律视为过期（有意收紧）；存储读取失败 **fail-closed**。

**P3 spec 与架构**

- 新增《VCI工作台-行为Spec.md》：相机原生桥 / 任务保活前台服务 / 内置终端（proot）三篇，
  写清状态所有者、事件顺序、硬性约束、验收场景。
- 新增 `tools/arch-rules.mjs` 五条可执行硬规则：跨边界回调名一致、插件 iframe 保持 opaque origin、
  前端会 `JSON.parse` 的桥方法必须有 `return`、`applicationId` 不得改、版本三处一致。
  每条都做过**反向验证**（人为破坏 → 必须报 FAIL）。

**测试**：`tools/tests/` 从 0 起步到 **39 个用例**（折叠 / 重试分类 / microcompact /
插件审批分级 / 只读判定 / 超时夹取），零依赖（`node --test`），且**直接从线上 app.js 抠源码测**，
避免副本漂移。

### 0.32.1（versionCode 98）· 2026-12-09 · 状态栏常驻 + 任务保活 + 存档与折叠打磨

- **类型**：打磨（C 段 +1）—— 四项都是对既有行为的修复/优化，没有新增功能入口。
- **用户反馈（澎湃OS4 实机）**：① 退后台会被莫名打断、输出可能不保存；② 思考内容长篇大段一次铺满；
  ③ 顶部状态栏的时间/电量会缩回去。
- **① 状态栏常驻**
  - 根因：Manifest 用 `Theme.Material.NoActionBar.Fullscreen` → `windowFullscreen=true` 把状态栏整条隐藏，
    只能下滑临时露出、松手收回。
  - 修法：改用新建的 `@style/Theme.VCI`（父主题 `Theme.Material.NoActionBar`），
    `statusBarColor`/`windowBackground` 取前端顶栏底色 `#11111b`，状态栏与应用顶栏连成一体。
- **② 退后台被打断 → 前台服务保活**
  - 根因：进程没有前台身份，被系统回收（代码里并没有「退后台就中止」的逻辑，`visibilitychange` 只做环境检查）。
  - 修法：新增 `VciKeepAliveService`，在 `FocusNotify.notifyRunning()`（即 `Bridge.focusStart`）时启动、
    `notifyTerminal`/`cancel` 时退出。**复用原通知通道 `vci_focus_v2` 与 `NOTIF_ID=4201`**，不会多出一条通知；
    服务 `onDestroy` 用 `stopForeground(false)`，不会把刚贴的「已完成」终态抹掉。
  - **踩到的坑**：漏了 `android.permission.FOREGROUND_SERVICE`（API 28 起 `startForeground()` 的硬性前提），
    缺它会抛 `SecurityException` → `stopSelf()` → 服务瞬间消失，且原实现 catch 全静默，
    `dumpsys` 和通知都查不到，只能靠加日志定位。现已补权限 + 三处日志。
  - targetSdk 28 → 不需要 `foregroundServiceType` 与 `FOREGROUND_SERVICE_<TYPE>` 权限（那是 targetSdk 34+ 的要求）。
- **③ 输出不保存 → 每轮增量落盘**
  - 根因：`saveChat()` **只在整个 agent 循环结束时调一次**，中途被杀 = 本轮全部丢失。
  - 修法：新增 `saveChatThrottled()`（2s 节流，避免每步写盘卡主线程），三个落盘点 ——
    用户提问后**立即**存、每轮回复、每个工具结果；任务收尾仍无条件 `saveChat()`。
    丢失窗口从「整个任务」压到「最多 2 秒」。
- **④ 思考内容可收起**
  - 根因：`clampLongBubble` 阈值写死 560px（约十行），长段落照样铺满屏。
  - 修法：加 `threshold` 参数，收起高度用内联 `max-height` 覆盖 CSS 里写死的 560px；
    **过程轮次（思考/执行）150px ≈ 三行默认收起，最终正文仍 560px**（答案能多看几行）；
    按钮文案跟随真实状态。
- **验证**：
  - 折叠逻辑 Node 单测 **14/14 通过**（含三态切换、幂等、缺 `.bubble` 不抛）；
    另在真机 WebView 用 CDP 跑真实 DOM：`clamped=true/maxHeight=150px/展开全文 ▾` → 点击 → `收起 ▴` → 再点还原。
  - 保活：CDP 调 `focusStart` → `dumpsys` 见 `isForeground=true foregroundId=4201`、
    通知 `id=4201 channel=vci_focus_v2 flags=FOREGROUND_SERVICE`（复用原通知）；
    `focusDone` 后服务记录数归 0。日志链 `startService ok → keepAliveStarted=true → onStartCommand → startForeground ok`。
  - 状态栏：真机截图左上角时间、右上角 WiFi/电量常驻可见。
  - 构建：`assembleRelease assembleDebug` BUILD SUCCESSFUL，混淆 10/10，源码无晚于产物的文件。

### 0.32.0（versionCode 97）· 2026-12-08 · 界面体验升级（VCI-GLASS 合并）

- **类型**：完善（B 段 +1）
- **来源**：合并 `VCI-GLASS` 分支两阶段成果回主线。
- **本次内容**：
  - **液态玻璃按 Apple iOS 27 HIG 重做**（提交 `3287526`）：浮动玻璃条顶栏、镜面边缘高光、
    染色玻璃主按钮、极光背景提亮 + 高光带；撤掉满屏青色描边，用色收敛。
  - **UX 全面改造**（提交 `18591b8`）：设置页五分区 + 搜索过滤 + 生活化长说明收进 ? 气泡 +
    底部常驻保存条 + Esc/点背板关闭；系统提示改顶部浮动 toast、空输入轻晃提示、错误带
    「⚙ 打开设置」直达、运行中发送键原位变停止；☰ 菜单分组（文件/界面/扩展）、文件面板
    「⋯」可见入口、右键菜单分组+背板+宽度自适应、长按菜单与拖拽手势互斥（位移阈值）；
    聊天打开贴底、回到底部按钮、超长回复折叠、计划待批准常驻 chip、审批弹窗人话摘要；
    项目切换器过滤 `_` 内部目录、新建文件显示落点、空树引导、未保存 ● 脏点、触控热区加大。
  - 依据：黑盒走查 18 点 + 代码审计 30 条（14 高危）+ 网上成熟案例 15 条
    （VS Code/Linear/Cline/Roo/Acode/Carbon）+ 历史反馈 9 条硬性红线。
- **主线口径**：`applicationId` 保持 `com.vci.mobileide`——GLASS 分支的独立签名与
  `.glass` 包名**不合入**主线（合并时已回改），老用户覆盖升级不受影响。
- **配套**：`VCI-GLASS` 分支保留作 UI 实验场地；其产物按 `VCI-GLASS-{N}` 编号
  （-1 = iOS27 玻璃重做、-2 = 本次 UX 改造，均为预发布 `v0.31.0-glass*`）。

### 0.31.0（versionCode 96）· 2026-12-08 · 插件相机原生桥

- **类型**：新增功能（B 段 +1）
- **问题**：插件里做"拍照/识图"类能力打不开摄像头。
- **诊断结论（两道闸门，均实测确认）**：插件跑在 `sandbox` iframe 的 **opaque origin** 里，
  `getUserMedia` 先被 Permissions Policy 挡，再被 `SecurityError: Invalid security origin` 挡；
  两者都**不能**靠加 `allow` 属性绕过（解开第二道就必须给 `allow-same-origin`，会连带打破 VCI.call 的权限模型）。
  所以插件拍照的唯一正确路径是 **宿主原生桥 → 系统相机 App**（跨机型最稳，也复用了各家相机 HAL 的适配）。
- **本次新增**：
  - 原生桥 `JsBridge.cameraTakePhoto` / `cameraStatus`；`MainActivity` 用 `ACTION_IMAGE_CAPTURE` + `EXTRA_OUTPUT` 调起系统相机，
    经 `FileProvider` 把照片写进工作区 `inbox/`；显式 `grantUriPermission`（部分 OEM 不继承 intent 上的授权 flags）。
  - 结果异步回传 `window.__photoDone(reqId, {ok,path,name,size|error})`；
    **成功与否以"文件真的落盘"为准**，不看 `resultCode`（部分 OEM 写成功却回 `CANCELED`），返回后轮询最多 1.5s 等相机 flush 完。
  - 插件 API：`camera.status`、`camera.takePhoto`（同时返回预览 `dataUrl`，插件读不了本地二进制）、`chat.attach`（把图挂进聊天待发附件）。
  - 聊天附件栏新增 **📷 拍照** 按钮；两个插件 iframe 补 `allow="camera microphone"`。
  - 能力文档新增 **11.5 相机拍照（0.31 起，原生桥）**；测试插件 `tools/camera-test.vcip`（自检 → 拍照 → 交 AI 分析）。
- **小米优先的适配点**：显式 `grantUriPermission`、按落盘判定而非 `resultCode`、CAMERA 权限走运行时申请（可用 `pm grant` 预授权）。
- **验证**：MuMu 与 ZCode 内置 Android 模拟器（AOSP API 35，系统相机 `com.android.camera2`）双环境实测，
  照片落盘（73.8 KB）→ 插件预览 → 附件 chip 三段全通过；release 包（R8 + 前端混淆）另在 MuMu 上跑通同一链路。
- **测试环境可复用**：ZCode 内置模拟器插件已配好（SDK `~/Android/Sdk`、AVD `vci_test`）。

### 0.30.0（versionCode 95）· 2026-12-04 · 基线统一

- **类型**：发布准备（版本标号统一）
- 版本号全量统一为 `0.30.0`，详见《VCI工作台-公共记录》同日条目。
- 本版本承接 0.24.0 的全部功能基线：
  - AI 编程助手（账号登录 + 模型中转，协议 v1）
  - 项目文件管理、代码编辑器
  - 内置 Linux 终端（proot 环境）
  - 内置浏览器预览
  - 插件与技能系统、MCP、Agent 集群
  - USB 硬件能力（ST-Link 烧录 STM32、逻辑分析仪）
  - 点选/圈选、截图识图
  - 两套界面风格（经典 + 液态玻璃，各自可调色，0.24.0 起并入主线）

---

## 三、历史版本（规则执行前的留档）

规则执行前的版本沿革见 `apk产出/` 内的产物命名（v0.1 → v0.24.0），
以及《VCI工作台-构建与产品说明.md》《VCI工作台-STLink烧录回归清单.md》等文档中的版本标注。
