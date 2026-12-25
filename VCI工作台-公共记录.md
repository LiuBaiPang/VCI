# VCI 工作台 · 公共记录

> 面向所有人可见的公共流水记录：版本变更、发布动作、重要决定都记在这里。
> 与《VCI工作台-功能记录》配套：那边记功能与版本规则，这边记公共事件。
> 本文件同步收录进公开仓库 `https://github.com/LiuBaiPang/VCI.git`。

---

## 2026-12-26 · 0.46.3 正式发布（恢复老版 Agent 对话回复状态）

- Release：[VCI 工作台 v0.46.3 · 恢复老版 Agent 对话回复状态](https://github.com/LiuBaiPang/VCI/releases/tag/v0.46.3)
- 附件：`VCI-Workbench-v0.46.3-release.apk`（33,205,238 字节，SHA-256 `ea025094ab202987d4d787637cd0b777769104460546601d894bb799d1ddf997`，即 `apk产出\VCI工作台-v0.46.3-恢复老版对话回复-release.apk`，versionCode 110）。
- 配套 Debug 归档：`apk产出\VCI工作台-v0.46.3-恢复老版对话回复-debug.apk`（36,540,461 字节，SHA-256 `f7712bfecd26a3949485295a5a939a2cb32d59c4107df13de7c0ff8cf216132d`）。
- tag `v0.46.3` 指向 main `7e4b38d`；资产名沿用英文约定（GitHub 会洗掉中文文件名）。
- 内容：将 Agent 对话与模型调用/回复链路完整恢复至 `v0.46.0`（`b4b459a`）老版基线，其余功能保持不动，详见下条与《功能记录》0.46.3。

---

## 2026-12-26 · 0.46.3：恢复至 v0.46.0 老版 Agent 对话与回复状态（versionCode 110）

- **来源**：用户实测 0.46.2 仍输出乱码，指示对照老版本无乱码代码，先将 Agent 对话与模型回复链路恢复至老版本状态，其余功能保持不动。
- **版本**：`versionName 0.46.2 → 0.46.3`、`versionCode 109 → 110`（C 段 +1，支持覆盖安装 0.46.2）。
- **改动**：将 `app.js`、`index.html`、`JsBridge.kt`、`llm-retry.test.mjs` 精确恢复至 `v0.46.0`（`b4b459a`，该版本的 `normalizeLlmMessage`、`callLLM` 请求体、`sanitizeHistory` 与 `v0.45.1` 及 `v0.19.9` 一致），移除 `0.46.1`/`0.46.2` 新增的 mimo 清洗/自愈/思考模式代码与 `mimo-sanitize.test.mjs`；0.46.0 液态玻璃、0.45.x 引导开关与更新等其余改动完全保留。
- **状态**：已提交推送（`7e4b38d`，tag `v0.46.3`）并发布 GitHub Release（见上条）。

---

## 2026-12-25 · 0.46.2 正式发布（修 mimo 乱码自愈）

- Release：[VCI 工作台 v0.46.2 · 修 mimo 乱码自愈](https://github.com/LiuBaiPang/VCI/releases/tag/v0.46.2)
- 附件：`VCI-Workbench-v0.46.2-release.apk`（33,208,690 字节，SHA-256 `170aff6de17f1c34ed46044ae8a810280df726700493a46f57280739fbb65603`，即 `apk产出\VCI工作台-v0.46.2-mimo乱码自愈-release.apk`，versionCode 109）。
- 配套 Debug 归档：`apk产出\VCI工作台-v0.46.2-mimo乱码自愈-debug.apk`（36,545,289 字节，SHA-256 `daac738a1b1fb3e32d1e03a829795be70add66602e33765129594e9c7180f08e`）。
- tag `v0.46.2` 指向 main `17f47ab`；资产名沿用英文约定（GitHub 会洗掉中文文件名）。
- 内容：乱码/空回合检测→丢弃→自愈重试、思维链不再冒充正文、设置页新增思考模式，详见下条与《功能记录》0.46.2。

---

## 2026-12-25 · 0.46.2：修——mimo 乱码根治（versionCode 109）

- **来源**：用户反馈 0.46.1 在 mimo 上仍然输出乱码，并提供了真实 key 供测试。
- **版本**：`versionName 0.46.1 → 0.46.2`、`versionCode 108 → 109`（A.B.C 规则 **C 段 +1**，只修同一个问题）。
- **结论**：0.46.1 的修法（剥思维链、不发温度）**不是根治**。真接口 + 线上真实 `callLLM` 的多轮对照实测显示：
  mimo 在多轮工具调用里每回合约一成几的概率**间歇性**吐乱码/空回复，与历史回传方式无关；
  关思考反而更糟（16 次仅 3 次跑完）。
- **改法**：乱码/空回合检测 → 坏回合不进历史不展示 → 自动丢弃重试（第 2 次换思考模式）；
  思维链不再被改写成正文；设置页新增「思考模式」。详见《功能记录》0.46.2。
- **验证**：单测 100/100；真接口端到端 20/20 跑完、历史零乱码；MuMu 实机 App 内 3 项对话与工具调用任务通过；双包各 18/18 校验通过。
- **状态**：已提交推送（`17f47ab`，tag `v0.46.2`）并发布 GitHub Release（见上条）。

---
## 2026-12-25 · 0.46.1 正式发布（修 mimo 乱码）

- Release：[VCI 工作台 v0.46.1 · 修 mimo 乱码](https://github.com/LiuBaiPang/VCI/releases/tag/v0.46.1)
- 附件：`VCI-Workbench-v0.46.1-release.apk`（33,206,098 字节，即
  `apk产出\VCI工作台-v0.46.1-修mimo乱码-release.apk`，versionCode 108）。
- tag `v0.46.1` 指向 main `c62e004`；资产名沿用英文约定（GitHub 会洗掉中文文件名）。
- 内容：mimo 乱码四层根因修复，详见同日「0.46.1：修——mimo 模型乱码」条目与《功能记录》。

---

## 2026-12-25 · 0.46.1：修——mimo 模型乱码、无法正常对话（versionCode 108）

- **来源**：实测反馈——连 mimo 模型一直蹦乱码、无法正常对话，发送后任务立刻显示"已发送完"。
- **根因四层**（详见《功能记录》0.46.1）：思维链被改写成「🧠 思维链输出」伪正文**回传形成雪球**（主犯）、
  网关漏特殊 token 残片、推理模型误发 temperature、原生层潜在 charset 错标乱码。
- **修复**：入站清污（剥 `<|…|>` 等残片 + 乱码哨兵留痕）→ 出站中性化断雪球 →
  推理模型（mimo/reasoner/gpt-5…）不发 temperature（400 自动降级重试）→ 原生 HTTP 强制 UTF-8 解码。
- 版本：`0.46.0 → 0.46.1`、`versionCode 107 → 108`（C 段 +1，属"打磨"）。
- 验证：新增 9 测试、全量 **96/96**、浏览器冒烟通过、`BUILD SUCCESSFUL` + aapt 核验 `108/0.46.1`。
- **边界**：本修复保证乱码不再自我放大；若首条仍沙拉，说明上游端点本身在吐乱码
  （凭 `llm.token_salad` 留痕定位），可换官方端点排除中转问题。

---

## 2026-12-25 · 0.46.0：液态玻璃按 lbx-liquid-glass 标准重做与实机调优（versionCode 107）

- **决定：界面液态玻璃效果整体接入 `lbx-liquid-glass` skill 标准并完成 Android 15 实机光效调优**（B 段 +1，属"完善"）。
- 内容：
  - 顶栏升级 **Ultra 档 WebGL2 真折射**（极光改为 canvas 采样源，补顶部中段极光冠 + 清透薄雾层消除中段暗区）；
  - 面板/弹窗统一标准材质（毛玻璃 + 深色去粉白化 1px 锐利镜面边 + 主操作染色内环 + `#updateBanner` 悬浮胶囊 + 可滚动框免伪元素断层）；
  - 按钮弹簧按压 + **局部像素定半径（`72px`）随动光斑**（`--lg-px`/`--lg-py`，同选择器闭合包含块，支持动态后注入的 `👤 登录` 按钮 `refresh()` 补绑，触屏 `@media(hover:hover)` 抬手零残留）；
  - 渲染档位 Ultra→Standard→Lite 自动降级并在 🎨 面板显示；修复 `setTheme` 切经典未调 `stopGlass()` 的残留及「项目文件」面板头窄宽叠字。
- 版本：`versionName 0.45.1 → 0.46.0`、`versionCode 106 → 107`（同步补齐 `README.md` 版本号与门禁多布局兼容）。
- 验证：MuMu Android 15（API 35 · Adreno 640 WebGL2）+ `android` CLI + CDP 全链路实测通过（Ultra 真折射 / 13 钮悬停光斑裁剪 / Standard & Lite 降级 / `prefers-reduced-motion` / 经典↔玻璃零残留往返）；
  `node tools/verify.mjs --build` 全量 **35/35 通过**（混淆 12/12、单测 83 → **87 通过**、release/debug 双包归档各 **18/18** 断言通过）。
- **产物归档**：
  - `apk产出/VCI工作台-v0.46.0-液态玻璃标准-release.apk`（33,205,742 字节，SHA-256 `33a971088ea230596813cc644e6e425632e8a87f039d7fbcf4a8690198bf555c`）
  - `apk产出/VCI工作台-v0.46.0-液态玻璃标准-debug.apk`（36,549,592 字节，SHA-256 `bc92cf04c452be4a58846e9cbcde42303ee5c3ecb29cbee271aa4df4f1c062c3`）
- **已提交并发布**：
  - 提交 `b4b459a`（补齐 `README.md` 版本号、实机光效调优、12 个混淆资产、新增液态玻璃单测与门禁脚本多布局支持），已推送 `origin/main`。
  - Release：[VCI 工作台 v0.46.0 · 液态玻璃标准与光效调优](https://github.com/LiuBaiPang/VCI/releases/tag/v0.46.0)
  - 附件：`VCI-Workbench-v0.46.0-release.apk`（33,205,742 字节，versionCode 107）。
  - tag `v0.46.0` 指向 `b4b459a`。
- 备注：本条目此前误写过"9 个未推送版本一并补齐"——实际 0.32.1–0.45.1 当时已由另一克隆推到远端，
  只是本机 `VCI-GLASS` 克隆停在 12-08 造成“未推送”错觉；拉取远端后按净差异提交，本轮一并同步本机 `VCI` 与 `VCI-GLASS` 双克隆。

---

## 2026-12-09 · 0.45.1：修——更新包下到当前项目根目录了（versionCode 106）

- **来源**：实测反馈——点「下载更新」后安装包被下到**当前打开的项目根目录**，
  而不是约定的 `VCodingProjects/VCI更新/`，在文件树的工作区根上根本找不到。
- **版本**：`versionName 0.45.0 → 0.45.1`、`versionCode 105 → 106`（A.B.C 规则 **C 段 +1**，只修不加功能）。
- **根因**：`updateDir()` 写的是 `State.workspace`，而它**跟着所选项目变**
  （`switchProject` 会改它，也可能是用户在外面注册的项目根）。
  实现时把它当成了「工作区根目录」，其实是「当前项目根目录」——**两者不是一回事**。
- **改法**：改用 `State.rootWorkspace`（启动时 `Bridge.getWorkspaceRoot()` 定死，不随切项目变化）；
  根还没初始化时才兜底用 `State.workspace`。
- **测试**：`update-download.test.mjs` 新增 `updateDir` 回归，**五种情况**都必须落在工作区根——
  开着子项目 / 外部项目根 / 没选项目 / 根未初始化 / 全空。
- **真机复现原 bug 场景验证**（MuMu · 开着子项目点下载）：
  `dest = /storage/emulated/0/VCodingProjects/VCI更新/VCI-Workbench-v0.45.0-release.apk`，
  **SHA-256 与本地归档完全一致**（`67def8a1…3cb9`）；
  全工作区 **无散落 APK、无 `.part` 残留**。
- **验证**：`node tools/verify.mjs --build` 全量 **31/31 通过**；单测 82 → **83 个用例**；
  两份归档 APK 各 **18/18** 断言通过。
- **⚠️ 升级提示**：用户手上跑的还是有 bug 的下载代码，**这一包仍会下到当前项目根目录**，
  装完 0.45.1 之后才恢复正常。已写进 Release 正文。
- **已提交并发布**：
  - 提交 `3f13ac8`（14 个文件：app.js + build.gradle + 1 个测试 + 10 个混淆资产 + 文档），已推送 `origin/main`。
  - Release：[VCI 工作台 v0.45.1 · 下载路径修复](https://github.com/LiuBaiPang/VCI/releases/tag/v0.45.1)
  - 附件：`VCI-Workbench-v0.45.1-release.apk`（33,186,127 字节，versionCode 106）。
  - tag `v0.45.1` 指向 `3f13ac8`。

---

## 2026-12-09 · 0.45.0：引导开关 + 排队消息三个处理按钮（versionCode 105）

- **来源**：装完 0.44.0 后的反馈——**「我没找到对话的引导/排队按钮」**。
  0.42.0 的排队只藏在「运行中按 ⏎」里，**界面上没有任何入口**。
- **版本**：`versionName 0.44.0 → 0.45.0`、`versionCode 104 → 105`（A.B.C 规则 **B 段 +1**，新增能力）。
- **① 引导开关（`#btnGuide`，紧挨 ACT）**
  | 状态 | 按 ⏎ |
  |---|---|
  | **亮起** | **立即发送**——有任务在跑就打断它，这条马上发 |
  | **熄灭**（默认） | **排队**——等当前这轮跑完再发 |
  - 空闲时两种状态都直接发（`sendRoute()` 就是这张规格表，有单测盯着）。
  - 默认**熄灭**：与 0.42~0.44 行为一致，也更安全（不会一回车就把任务杀了）。
    持久化在 `localStorage["vci.guideNow"]`。
  - 圆点是「亮/熄」的视觉本体——用户原话就是「亮起/熄灭」，只靠底色不够直白。
- **② 排队消息的三个处理按钮（等待期间可改主意）**
  每条从「胶囊 + ✕」改成卡片，带 `立即引导` / `修改编辑` / `取消发送`：
  - **立即引导** → 出队 + 打断当前 + 立刻发（与引导开按 ⏎ 同一条路）
  - **修改编辑** → 取回到输入框、聚焦，**不自动发**（避免改一半被送出去）
  - **取消发送** → 直接丢掉
- **③ 顺带修掉一个真 bug（这轮最值钱的发现）**
  `callLLM` 的重试循环**没检查 `agentAbort`**：点停止 → `cancelInflight` 掐掉在途请求 →
  返回 `status -1` → 被 `classifyLlmFailure` 判成「网络错误·可重试」→ **又发一次**。
  于是打断要等重试耗尽才生效，观感正是「点了没反应」——**这是 0.40.0 加重试时把停止的响应性弄丢的**。
  实测：打断后消息被接手的耗时 **2.5 秒以上 → 200 毫秒以内**。
  已补两条单测：中止后只许发 1 次；对照组没中止仍重试满 3 次。
- **实现要点**：引导打断**不能在调用处直接 `agentLoop()`**——上一轮还在收尾（写回执、存档），
  两边会抢同一个会话。先挂 `State.guidePending`，由 `agentLoop` 的 `finally` 接手；
  `finally` 里**引导打断优先、其次才轮到排队的**，引导那条跑完后它自己的 `finally`
  会回来 `drainSendQueue()`，队列不会丢。
- **验证**：`node tools/verify.mjs --build` 全量 **31/31 通过**；单测 73 → **82 个用例**；
  两份归档 APK 各 **18/18** 断言通过。
- **真机回归（MuMu · CDP）**：引导按钮紧挨 ACT 且点亮生效、跨刷新记住状态；
  引导灭按 ⏎ 排队且任务不中断、卡片三个按钮齐备；
  「修改编辑」取回到输入框且**不自动发**、「取消发送」出队；
  引导开按 ⏎ → 打断 + 挂 `guidePending` → **<200ms** 被接手起跑。
- **已知取舍**：`#planModeBar` 上 `planHint`（「计划/执行」两个字）被新增按钮挤到 0 宽。
  **信息没丢**——PLAN/ACT 按钮本身就是高亮的状态显示，那行字是重复的；其余项均为 `flex:none`。
- **已提交并发布**：
  - 提交 `72d35a8`（18 个文件：3 个前端 + build.gradle + 2 个测试 + 10 个混淆资产 + 文档），已推送 `origin/main`。
  - Release：[VCI 工作台 v0.45.0 · 引导开关](https://github.com/LiuBaiPang/VCI/releases/tag/v0.45.0)
  - 附件：`VCI-Workbench-v0.45.0-release.apk`（33,185,895 字节，versionCode 105）。
  - tag `v0.45.0` 指向 `72d35a8`。

---

## 2026-12-09 · 0.44.0：应用内更新——下载到 VCI更新/ + 一键安装（versionCode 104）

- **来源**：0.43.0 发出后实测反馈——更新横幅的「查看 / 下载」按钮**点了没反应**。
  原因是它跳**内置浏览器面板**，面板没起来时就什么都没发生。
- **版本**：`versionName 0.43.0 → 0.44.0`、`versionCode 103 → 104`（A.B.C 规则 **B 段 +1**，新增能力）。
- **改法**：主路径改成**直接把 APK 下到文件里**，下完给「立即安装」；
  浏览器降级入口挪到失败态（「改用浏览器」），不再当主按钮。
- **落盘**：`<工作区根目录>/VCI更新/`（用户选定），目录不存在就 `fsMkdir` 建。
- **Kotlin 新增**：
  - `httpDownload(reqId, url, destPath, expectBytes)` —— **流式**写盘。
    不能复用 `httpGet`：它把整个 body 读成**字符串**，33MB 的 APK 会被 UTF-8 解码搅烂。
    先写 `.part`，**字节数校验通过才改名**；进度节流 200ms；`downloadCancel` 可立即取消。
  - `installApk(path)` —— 目标过 `resolveSafe`，走 FileProvider 授权 URI；
    没开「安装未知应用」时**直接把开关页拉起来**，而不是弹个没下文的错误。
  - Manifest 新增 `REQUEST_INSTALL_PACKAGES`（普通权限、装机即授予；用户仍需在系统里开一次开关）。
- **网络**：直连 + 与终端环境同一套国内镜像（ghfast.top / gh-proxy.com / ghproxy.net）依次试。
- **横幅状态机**：`ready → downloading（进度条 + 取消）→ done（立即安装）/ error（重试 · 改用浏览器）`。
  进度**就地改文本与条宽**——重画整条横幅会把「取消」按钮换掉，正点的时候会点空。
- **真机回归抓到并修掉一个真 bug**：重写横幅时丢了 `classList.remove("hidden")`，
  按钮**在 DOM 里查得到**（只查按钮的单测会全绿）但用户什么都看不见，症状和「点了没反应」一模一样。
  已补一条正对着它的回归测试（`update-download.test.mjs`）。
- **验证（MuMu · CDP 驱动）**：
  - 真下 **33,179,999 字节**，**SHA-256 与本地基线完全一致**（`4bdccadd…f056`），`.part` 已改名无残留；
  - `installApk` 四条路径：越界 `/data/local/tmp` 拦截、文件不存在报错、
    未授权 → **拉起「安装未知应用」开关页**、已授权 → **系统安装器弹出「要更新此应用吗？」**；
  - 取消下载：状态回 `ready`、无 `.part` 残留、已下好的文件不受影响。
- **验证**：`node tools/verify.mjs --build` 全量 **31/31 通过**；单测 64 → **73 个用例**；
  两份归档 APK 各 **18/18** 断言通过。
- **已提交并发布**：
  - 提交 `6c23705`（18 个文件：Manifest + JsBridge + 2 个前端 + 1 个测试 + 10 个混淆资产 + 文档），已推送 `origin/main`。
  - Release：[VCI 工作台 v0.44.0 · 应用内更新](https://github.com/LiuBaiPang/VCI/releases/tag/v0.44.0)
  - 附件：`VCI-Workbench-v0.44.0-release.apk`（33,184,747 字节，versionCode 104）。
  - tag `v0.44.0` 指向 `6c23705`。

---

## 2026-12-09 · 0.43.0：发版验证包——只改编号（versionCode 103）

- **性质**：**只改编号，无代码改动**。`proj/` 下只有 `build.gradle` 的 `versionCode`/`versionName`
  两行变了，README 与《功能记录》的版本行跟着改（门禁要求三处一致）。
- **为什么要单独出一版**：0.42.0 新增的「GitHub 新版提醒」**没法在 0.42.0 自己身上验证**——
  自己查自己永远是「已是最新」。必须有一个**比已装版本更新**的 Release 挂到 GitHub，
  才能端到端跑通「已装 0.42.0 → 检测到 0.43.0 → 弹横幅」。
- **口径**：按 A.B.C 规则 B 段本应是「新增功能」，本次两者都不是，属**为验证既有能力而发的包**；
  与 0.40.0 的起点调整一样，是**已声明的一次性用法**，不构成先例。
- **验证（MuMu · 装 0.42.0 debug · 真机直连 GitHub）**：
  - 清掉 6 小时节流标记后**冷启动，5 秒内自动弹出**「⬆️ 发现新版本 v0.43.0（当前 v0.42.0）」，三个按钮齐全；
  - 点「忽略此版本」→ 写入 `vci.update.dismissed=0.43.0`，**之后自动检查不再弹**；
  - **手动「检查更新」仍会弹**（忽略只压制自动提醒，不拦用户主动查询）；
  - 与黄色环境提示条**并存**，互不覆盖。
- **验证**：`node tools/verify.mjs --build` 全量 **31/31 通过**；两份归档 APK 各 **18/18** 断言通过。
- **已提交并发布**：
  - 提交 `d3d1783`（3 个文件：build.gradle + README + 功能记录），已推送 `origin/main`。
  - Release：[VCI 工作台 v0.43.0 · 发版验证包](https://github.com/LiuBaiPang/VCI/releases/tag/v0.43.0)
  - 附件：`VCI-Workbench-v0.43.0-release.apk`（33,179,999 字节，versionCode 103）。
  - tag `v0.43.0` 指向 `d3d1783`。

---

## 2026-12-09 · 0.42.0：运行中排队发送 + GitHub 新版提醒（versionCode 102）

- **来源**：两个用户直接提出的能力点，动手前先全量搜过代码——**原来都不存在**，
  不是"有没有做好"，是"有没有"。
- **版本**：`versionName 0.41.0 → 0.42.0`、`versionCode 101 → 102`（A.B.C 规则 **B 段 +1**，新增功能）。
- **① 运行中排队发送（`sendQueue`）**
  - **原问题**：任务运行中发送键已切成「停止」，此时按 ⏎ 会走 `abortAgent()` ——
    用户打完一段话按回车 = **误杀任务**，而那句话还留在输入框里，观感是「我发了但它没反应」。
  - **现行为**：运行中 ⏎ 改为**排队**（计划审批 / AI 提问挂起时仍走原路，那时 ⏎ 是「回答」）；
    空输入改为轻晃 + 引导，**不再静默停任务**；按钮保持「停止」，点它才停。
  - 队列随会话存盘（进程被杀回来还在），图片 dataURL 不落盘；`#sendQueue` 虚线胶囊条可单条移出，上限 20。
  - `drainSendQueue()` 在 `agentLoop` 的 `finally` 里调，**先等到真正要发的那一刻才出队**——
    否则延迟窗口内用户手动开新任务，那条消息会凭空消失（有专门单测盯着）。
- **② GitHub 新版提醒（`checkForUpdate`）**
  - 入口：启动 5 秒后自动查一次 + 设置页「版本」行「检查更新」按钮。
  - 三条硬约束：**静默失败**（断网/被墙/限流不打扰）、**6 小时最多查一次**
    （未认证 API 每 IP 每小时 60 次）、**忽略过的版本不再提醒**。
  - 版本逐段数值比较，**任一端认不出就不提醒**（宁可漏报不误报）；
    直连 `api.github.com` 失败后走与终端环境同一套国内镜像。
  - 独立 `#updateBanner`，不与 `#envBanner` 抢节点，两者可并存；三个自绘按钮。
- **测试**：`tools/tests/` 49 → **64 个用例**（新增版本比较 8 条 + 队列 7 条）。
- **真机回归（MuMu · CDP 驱动 · mock LLM 端到端）**：
  运行中 ⏎ 入队且任务未断、空输入只引导、drain 窗口内不丢消息、刷新后队列恢复；
  端到端抓到 4 个请求，第 3 个请求的用户消息就是**排队的那条**；
  横幅与黄色环境条并存、真机直连 GitHub 拿到 `v0.40.0` 时正确**不弹**、伪造 `v0.99.0` 时弹且忽略后不再弹。
- **验证**：`node tools/verify.mjs --build` 全量 **31/31 通过**；两份归档 APK 各 **18/18** 断言通过。
- **产出**：`apk产出/VCI工作台-v0.42.0-排队与更新提醒-{release,debug}.apk`；
  报告 `apk产出/探索汇报/VCI改造进展报告-0.42.0.html`。
- **已提交并发布**：
  - 提交 `5f2d0d1`（22 个文件：14 个 proj + 4 个测试 + 4 份文档与 README），已推送 `origin/main`。
  - Release：[VCI 工作台 v0.42.0 · 排队发送与新版提醒](https://github.com/LiuBaiPang/VCI/releases/tag/v0.42.0)
  - 附件：`VCI-Workbench-v0.42.0-release.apk`（33,179,607 字节，versionCode 102）；
    资产名沿用英文，避开 GitHub 洗掉中文文件名的问题。
  - tag `v0.42.0` 指向 `5f2d0d1`。

---

## 2026-12-09 · 0.41.0：任务收件箱——可恢复 + 结果交付（versionCode 101）

- **来源**：P4-⑫。0.32.1 加了前台保活，但保活不是万能的——进程仍可能被回收，
  回来后用户不知道刚才那个任务是死是活。本次补齐「另一半」。
- **版本**：`versionName 0.40.0 → 0.41.0`、`versionCode 100 → 101`（A.B.C 规则 **B 段 +1**，新增能力）。
- **实现**：新增 `TaskInbox`（`<工作区>/.vci/tasks/` 下的 `_active.json` + `receipts.json`）——
  进程被杀留下的 `_active` 用于判定「中断」并报出断点轮数；回执最多留 20 条；
  已读状态按工作区隔离。启动时 `deliverTaskInbox()` 把结果递进聊天。
- **分工**：`saveChat` 存对话内容（防丢），`TaskInbox` 存任务生命周期（防不知道）。
- **测试**：`tools/tests/` 39 → **49 个用例**。
- **真机回归（2026-12-09 补做）**：MuMu + CDP 驱动 8 项全过——干净启动不误报、
  植入 `_active.json` 报「第 7 轮」、回执播报且刷新不重播、真机走 `begin→progress→finish` 写入路径、
  microcompact 真集成（清 5 留 5、存档不动）、重试 `httpCalls=3`、只读放行不弹框 / 破坏性命令弹框。
- **发布**：与 0.42.0 一并发布为 Release `v0.42.0`（0.41.0 单独未发过版）。

---

## 2026-12-09 · 0.40.0：版本号新起点 + 工程门禁与 agent 硬化（versionCode 100）

- **来源**：解析 ZCode 开源源码 + 横向调研 13 个 agent harness 后的整改。
- **版本**：`versionName 0.32.1 → 0.40.0`、`versionCode 98 → 100`。
  **自本版起版本号以 0.40 起算**——原计划的 0.32.2 尚未提交、未发布，直接改为 0.40.0
  （B 段 32 → 40、C 归 0）；`versionCode` 仍严格递增，老用户可正常覆盖升级。
- **四类改动**：
  - P0 止血：`warnCtx` 错误留痕（app.js 77/122、Kotlin 54/106 个空 catch 的关键路径先堵住）、
    `tools/verify-apk.js` 出包防呆、`tools/verify.mjs` 一键门禁；
  - P1 硬化：microcompact（清老工具结果而非整组丢）、模型请求重试分类 + 退避抖动、
    shell 超时夹取 [1,600]s、只读命令免审批；
  - P2 强制分级：插件 `stlink.write` 改为**永远询问**（原为批一次永久放行），
    `shell.run`/`fs.delete` 授权 24 小时过期；
  - P3：《VCI工作台-行为Spec.md》三篇 + `tools/arch-rules.mjs` 五条可执行硬规则。
- **测试**：`tools/tests/` 从 0 → **39 个用例**，零依赖 `node --test`，直接测线上 app.js 源码。
- **产出**：`apk产出/VCI工作台-v0.40.0-工程门禁与硬化-{release,debug}.apk`
  （另有同内容的 `v0.32.2-*` 中间产物，未提交未发布，仅留档）；
  报告 `apk产出/探索汇报/`。
- **已提交并发布**：
  - 提交 `57e6dec`（27 个文件：12 个 proj + 4 个门禁脚本与 8 个测试 + 4 份文档 + README），已推送 `origin/main`。
  - Release：[VCI 工作台 v0.40.0 · 工程门禁与 agent 硬化](https://github.com/LiuBaiPang/VCI/releases/tag/v0.40.0)
  - 附件：`VCI-Workbench-v0.40.0-release.apk`（33,174,115 字节，versionCode 100）；
    资产名沿用英文，避开 GitHub 洗掉中文文件名的问题。
  - tag `v0.40.0` 指向 `57e6dec`。
- **验证**：`node tools/verify.mjs --build` 全量 **31/31 通过**；归档包单独复核 **18/18**。
- **未做**：P4-⑫（任务可恢复 + 结果交付）留待单独一轮，先按《行为Spec》出规格再实现；
  0.40.0 的改动**未在真机跑过完整任务**，需装 debug 包跑 2–3 个真实任务回归。

---

## 2026-12-09 · 0.32.1：状态栏常驻 + 任务保活 + 存档与折叠（versionCode 98）

- **来源**：澎湃OS4 实机反馈三条 —— ① 退后台被莫名打断、输出可能不保存；
  ② 思考内容长篇大段一次铺满；③ 顶部状态栏时间/电量会缩回去。
- **版本**：`versionName 0.32.0 → 0.32.1`、`versionCode 97 → 98`（按 A.B.C 规则本次动的是 **C 段**，
  四项均为对既有行为的修复/打磨，未新增功能入口，A、B 不动）。
- **改动**：
  - 状态栏：弃用 `Theme.Material.NoActionBar.Fullscreen`（`windowFullscreen` 隐藏状态栏），
    新建 `@style/Theme.VCI` 非全屏主题，状态栏底色对齐前端顶栏 `#11111b`。
  - 保活：新增 `VciKeepAliveService` 前台服务，复用原通知通道与 `NOTIF_ID=4201`，不新增通知。
  - 存档：`saveChat()` 原本只在任务收尾调一次 → 改为每轮/每个工具结果节流落盘（2s）。
  - 折叠：`clampLongBubble` 加阈值参数，过程轮 150px 默认收起、最终正文保持 560px。
- **一个值得记住的坑**：前台服务漏声明 `android.permission.FOREGROUND_SERVICE`（API 28 起硬性前提），
  缺失时 `startForeground()` 抛 `SecurityException`、服务立刻 `stopSelf()`，
  且原实现 catch 全静默 —— `dumpsys` 与通知都查不到，只能靠补日志才定位到。
- **产物**：`apk产出\VCI工作台-v0.32.1-状态保活与折叠-{release,debug}.apk`
  （release 33,170,623 字节 / debug 36,606,646 字节，签名未变）。
- **已提交并发布**：
  - 提交 `14756b5`（16 个 proj 文件 + 2 份记录 + README 版本），已推送 `origin/main`。
  - Release：[VCI 工作台 v0.32.1 · 状态栏常驻 + 任务保活](https://github.com/LiuBaiPang/VCI/releases/tag/v0.32.1)
  - 附件：`VCI-Workbench-v0.32.1-release.apk`（33,170,623 字节，versionCode 98）；
    资产名沿用英文，避开 GitHub 洗掉中文文件名的问题。
  - tag `v0.32.1` 指向 `14756b5`。
- **README 同步**：当前版本一并从 0.31.0 更正为 **0.32.1（versionCode 98）**
  （0.32.0 那次漏改了 README）。

---

## 2026-12-08 · 0.32.0 正式发布（versionCode 97）

- Release：[VCI 工作台 v0.32.0 · 界面体验升级](https://github.com/LiuBaiPang/VCI/releases/tag/v0.32.0)
- 附件：`VCI-Workbench-v0.32.0-release.apk`（33,169,463 字节，即
  `apk产出\VCI工作台-v0.32.0-界面体验升级-release.apk`，versionCode 97）。
- tag `v0.32.0` 指向 main `09b434a`（VCI-GLASS 合并 + applicationId 回改 + 升版 0.32.0）。
- 内容：iOS 27 玻璃重做 + UX 全面改造（设置五分区 / 浮动反馈 / 菜单分组 / 聊天流 / 文件操作），
  详见同日「VCI-GLASS 合并主线」条目与《功能记录》0.32.0 条目。
- 主包口径：`com.vci.mobileide` + 主签名（b24fb8fb…），可直接覆盖 0.31.0 升级；
  已在模拟器实测与玻璃包（`.glass`）同机共存。
- 玻璃实验线的独立预发布不受影响：`v0.31.0-glass`（-1）、`v0.31.0-glass-2`（-2）。

---

## 2026-12-08 · VCI-GLASS 合并主线，0.32.0 版本就位（versionCode 97）

- **决定**：`VCI-GLASS` 分支（iOS 27 玻璃重做 + UX 全面改造）合并回 main，主线升
  **0.32.0 / versionCode 97**（按 A.B.C 规则 B 段 +1，属"完善"）。
- **关键回改**：合并时把 `applicationId` 从 `com.vci.mobileide.glass` 改回 `com.vci.mobileide`
  —— GLASS 的独立签名与 `.glass` 包名只属于实验分支，主线必须保持原包名，老用户覆盖升级不受影响。
- **GLASS 分支保留**作 UI 实验场地；其预发布产物（UI/UX 自然数编号）：
  `v0.31.0-glass`（资产 `-1`，iOS27 玻璃重做）、`v0.31.0-glass-2`（资产 `-2`，UX 全面改造）。
- 主线工程 `260914_V0.20` 同步本次前端改动（www + 混淆资产 + 版本号）并构建 0.32.0 主包。

---

## 2026-12-08 · 0.31.0 正式发布（versionCode 96）

- Release：[VCI 工作台 v0.31.0 · 插件相机原生桥](https://github.com/LiuBaiPang/VCI/releases/tag/v0.31.0)
- 附件：`VCI-Workbench-v0.31.0-release.apk`（33,154,431 字节，即
  `apk产出\VCI工作台-v0.31.0-相机原生桥-release.apk`，versionCode 96）
- **资产名为什么是英文**：沿用 2026-12-06 的结论，GitHub 会把 Release 资产文件名里的中文洗掉；
  本地中文名产物不受影响。
- tag `v0.31.0` 指向提交 `452dfc6`（相机原生桥 + 版本 0.31.0）。
- **版本口径**：本次发 `0.31.0`，**A 段未进位**。规则口径同日修订为
  「只有大版本/里程碑发布才进 A，常规功能发布只动 B、打磨只动 C」，
  原表述「每完成一次正式发布 A 加 1」作废（否则 0.31.0 会被迫跳成 1.31.0）。详见《功能记录》一、节要点 5。
- 内容：插件相机原生桥，见同日「0.31.0：插件相机原生桥」条目。

---

## 2026-12-08 · 0.31.0：插件相机原生桥（versionCode 96）

- **决定：插件拍照不再走 `getUserMedia`，改走宿主原生桥 → 系统相机 App。**
- 依据：实测确认插件的 `sandbox` iframe 是 opaque origin，`getUserMedia` 被 Permissions Policy 与
  `SecurityError: Invalid security origin` 两道闸门挡住，且都无法靠 `allow` 属性安全绕过。
- 交付：`JsBridge.cameraTakePhoto/cameraStatus` + `MainActivity` 调起系统相机（FileProvider 落盘到 `inbox/`）、
  `window.__photoDone` 异步回传、插件 API `camera.status`/`camera.takePhoto`/`chat.attach`、
  聊天附件栏 📷 拍照按钮、能力文档 11.5 节、测试插件 `tools/camera-test.vcip`。
- 版本：`versionName 0.30.0 → 0.31.0`、`versionCode 95 → 96`（按 A.B.C 规则，B 段 +1，属"新增功能"）。
- 验证：MuMu + ZCode 内置 Android 模拟器双环境实测通过；release 包（R8 + 前端混淆）在 MuMu 上跑通同一链路。
- 测试设施：为用 ZCode 内置 Android 模拟器插件，配置了 `plugins.options.android-emulator...sdk_path`
  （原文件已备份为 `config.json.bak-*`），并把 emulator / 系统镜像装到 `~/Android/Sdk`，AVD 名 `vci_test`。

---

## 2026-12-06 · 仓库转为 Public，正式开源

- **决定：仓库可见性 private → public，项目正式开源。**
- 转公开前完成敏感信息扫描：无高危密钥模式、无硬编码密码/令牌、无 keystore/私钥文件，仅 3 个提交全部人工核查，干净。
- 已知公开信息：提交者邮箱 `wo12138@outlook.com` 会随提交历史显示（如介意可改用 GitHub noreply 邮箱并重写历史）。
- 开源三件套就位：`LICENSE`（GPL-3.0）+ `THIRD-PARTY-NOTICES.md` + README 协议段。
- 仓库地址：https://github.com/LiuBaiPang/VCI

---

## 2026-12-06 · 采用 GPL-3.0 开源协议

- **决定：项目以 GPL-3.0 开源**（仓库新增 `LICENSE` 官方全文 + README 协议段）。
- 选型理由：核心诉求是"**保护**"—— 挡住别人闭源商用；AGPL 对纯安卓 App 无意义；Apache-2.0/MIT 保护不足（允许闭源商用）；GPL-3.0 衍生必须同样开源，且本仓库源码公开天然满足其"对应源码"义务。
- 配套新增 `THIRD-PARTY-NOTICES.md`：汇总内置第三方组件协议（CodeMirror/MIT、Mermaid/MIT、mammoth/BSD-2、pdf.js/Apache-2.0、SheetJS/Apache-2.0、内置 Linux 用户态含 GPL 系组件及源码获取方式）。
- 保留后续双授权空间：版权仍归本人，将来可对商业方另开授权（MySQL/Qt 模式）。

---

## 2026-12-06 · 首个公开 Release 发布（v0.24.0）

- Release：[VCI 工作台 v0.24.0 · 界面风格并入](https://github.com/LiuBaiPang/VCI/releases/tag/v0.24.0)
- 附件：`VCI-Workbench-v0.24.0-release.apk`（33,147,635 字节，即 `apk产出\VCI工作台-v0.24.0-界面风格并入-release.apk`，versionCode 94）
- **附件名为什么是英文**：GitHub 会把 Release 资产文件名里的中文洗掉（实测 `VCI工作台-…-release.apk` 会被替换成 `VCI.-…-release.apk`），所以资产名统一用 `VCI-Workbench-vX.Y.Z-release.apk`；本地中文名产物不受影响。
- 版本口径：本次发的是 0.24.0 构建包；仓库源码已统一至 0.30.0（versionCode 95），**下一版 Release 起按 A.B.C 规则出包**（见《VCI工作台-功能记录》）。

---

## 2026-12-04 · 版本号全量统一为 0.30.0

**决定：当前新版标号统一改为 `0.30.0`，全部位置一致。**

- 主线工程 `AAAbuildspace\Aandroid_area_main\260914_V0.20`：
  - `versionName`：`0.24.0` → **`0.30.0`**
  - `versionCode`：`94` → **`95`**（必须递增，保证可覆盖安装）
- 本次同步修改的"当前版本"引用（全部统一为 0.30.0）：

| 位置 | 内容 |
|---|---|
| `260914_V0.20\proj\app\build.gradle` | versionName / versionCode |
| `VCI工作台-构建与产品说明.md`（根目录 + AAAbuildspace 两份） | 当前版本块、构建参数块 |
| `VCI工作台-账号中转接口文档-v1.md`（根目录 + 发送材料两份） | "当前发布版"标注 |
| `演示材料\VCI工作台-使用逻辑思维导图.html` | 页面版本角标 |

- **保留不改**的历史性注释（它们记录的是史实，不是当前版本）：
  - `vcix-skin.js`："0.24.0 起并入主线"
  - `ai-models.js` / `index.html`："v0.23.5 新增"
  - 各历史 APK 产物名、构建日志、回归清单中的旧版本号
- VCIX 分支工程 `260918_VCIX`（0.23.3-VCIX）作为已完成使命的历史分支，本次不动。

**下一步**：主线源码上传公开仓库，之后按新版本规则继续开发（见《VCI工作台-功能记录》）。
