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
2. 动了哪一段，就按那段的含义记进本文件的"功能记录"，说明这次改的是发布、完善还是打磨。
3. Android `versionCode` 必须始终严格递增（当前 98），保证新包永远能覆盖安装旧包。
4. 当前版本：**0.32.1**（A=0 · B=32 · C=1，versionCode 98）。
5. **A 段口径（2026-12-08 定）**：原表述「每完成一次正式发布，A 加 1」作废 ——
   那会让 0.31.0 这种常规功能发布被迫跳成 1.31.0。改为**只有大版本/里程碑发布才进 A**，
   常规功能发布只动 B、打磨只动 C，A 保持 0。本次 0.31.0 发布即按此执行（A 未进位）。

---

## 二、功能记录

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
