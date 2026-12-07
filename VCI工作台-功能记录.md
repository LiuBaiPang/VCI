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
3. Android `versionCode` 必须始终严格递增（当前 96），保证新包永远能覆盖安装旧包。
4. 当前版本：**0.31.0**（A=0 · B=31 · C=0，versionCode 96）。
5. **A 段口径（2026-12-08 定）**：原表述「每完成一次正式发布，A 加 1」作废 ——
   那会让 0.31.0 这种常规功能发布被迫跳成 1.31.0。改为**只有大版本/里程碑发布才进 A**，
   常规功能发布只动 B、打磨只动 C，A 保持 0。本次 0.31.0 发布即按此执行（A 未进位）。

---

## 二、功能记录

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
