# VCI 工作台 · 行为 Spec

> 《功能记录》记「改了什么版本」，《公共记录》记「发生了什么事件」，本文件记**「某个功能应该怎么表现」**——
> 状态归谁、事件按什么顺序走、边界在哪、怎么算验收通过。
>
> 写作依据：ZCode 的 spec-first 实践（2253 篇 docs，AGENTS.md 开篇即「新增行为前先更新 spec」）。
> VCI 体量小，先给**四个最容易悄悄坏掉**的模块写；改这四个模块的行为前，先改这里再改代码。
>
> 配套可执行检查：`tools/verify.mjs`（含 `tools/arch-rules.mjs` 跨边界硬规则）、`tools/tests/*.test.mjs`。

---

## Spec 1 · 相机原生桥（0.31.0 起）

### 1.1 为什么存在

插件跑在 `sandbox="allow-scripts allow-popups allow-forms"`（**无 allow-same-origin**）的 iframe 里，
`getUserMedia` 被两道闸门挡住，且**都无法靠 `allow` 属性安全绕过**：

1. Permissions Policy 缺 `camera` → 加 `allow="camera"` 可解；
2. opaque origin → `SecurityError: Invalid security origin` → **只有 allow-same-origin 能解，
   而那会让插件拿到宿主 `file://` origin，直接绕开 `VCI.call` 的权限模型。**

因此**唯一正确路径**是：宿主原生桥 → 系统相机 App。主页面自身的 getUserMedia 是可用的（不受此限）。

### 1.2 状态与所有者

| 状态 | 唯一所有者 | 说明 |
|---|---|---|
| 待拍照 reqId / 目标路径 | `MainActivity.pendingPhotoReqId/pendingPhotoFile` | 调起相机期间的唯一真相源 |
| 相机权限请求中 | `MainActivity`（`REQ_CAMERA_PHOTO_PERM`） | 与拍照互斥 |
| 照片文件 | 工作区 `inbox/*.jpg` | **文件是否存在 = 成功与否的唯一判据** |
| JS 侧挂起的 Promise | `Bridge._pending.photo[reqId]` | 前端侧唯一真相源 |

### 1.3 事件顺序

```
插件 VCI.call("camera.takePhoto")
  → JsBridge.cameraTakePhoto  立即返回 {ok:true, reqId}（不阻塞）
  → MainActivity.takePhotoFromBridge
       ├ 无 CAMERA 权限 → requestPermissions(REQ_CAMERA_PHOTO_PERM) → 回到本函数继续
       └ 已授权 → launchCameraIntent
            ├ resolveActivity 为 null → onPhotoTaken(err) → __photoDone
            ├ grantUriPermission(目标包, uri)   ← 显式授权，不依赖 intent flags
            └ startActivityForResult(REQ_CAMERA_PHOTO)
  ← onActivityResult(REQ_CAMERA_PHOTO)
       → onPhotoTaken(reqId, destPath, resultCode)   // resultCode 仅作参考
            → executor 轮询文件存在且 size>0，最多 1500ms
            → callbackJs("window.__photoDone", reqId, {ok,path,name,size|error})
  → Bridge._pending.photo[reqId](data)  → 插件 Promise resolve
```

### 1.4 硬性约束（违反即 bug）

1. **成功与否只看文件落盘**，不看 `resultCode` —— 部分 OEM 写成功却回 `CANCELED`。
2. **必须显式 `grantUriPermission`** —— 部分 OEM（小米部分版本）不继承 intent 上的授权 flags。
3. 返回文件后**轮询最多 1.5s** 等 flush —— 相机返回时文件可能还没写完。
4. CAMERA 权限必须在 `ACTION_IMAGE_CAPTURE` **之前**已持有（Android 硬性要求）。
5. `FileProvider` 的 authority 必须是 `${applicationId}.fileprovider`，paths 覆盖工作区与 cache。
6. 插件侧**不得**获得 `allow-same-origin`（见 1.1）。

### 1.5 验收场景

| # | 场景 | 期望 |
|---|---|---|
| A1 | 首次拍照（未授权） | 弹系统授权 → 授权后相机打开 → 照片落 `inbox/` → 插件预览出图 |
| A2 | 拒绝相机权限 | `__photoDone` 返回 error「相机权限被拒绝」，**不静默挂起** |
| A3 | 无相机 App | 返回「没有可用的相机应用」 |
| A4 | 用户在相机里按返回（未拍） | 文件不存在 → 返回 error，**不谎报成功** |
| A5 | OEM 返回 CANCELED 但文件已写 | **判定为成功**（约束 1） |
| A6 | 「加入待发附件」 | 主框架 `#attachBar` 出现 chip，`State.attachments.length` +1 |
| A7 | 插件自检 | `iframe getUserMedia` 报 `Invalid security origin` —— 这是**预期结果**，不是故障 |

### 1.6 相关

代码：`JsBridge.cameraTakePhoto/cameraStatus`、`MainActivity.takePhotoFromBridge/launchCameraIntent`；
测试插件：`tools/camera-test.vcip`；回归用例见《功能记录》0.31.0 条目。

---

## Spec 2 · 任务保活前台服务（0.32.1 起）

### 2.1 为什么存在

AI 任务跑在 WebView 里，进程退后台后**没有前台身份就会被系统回收**
（澎湃OS4 一类激进后台管控尤其明显），表现为「莫名其妙被打断」。
代码里并**没有**「退后台就中止」的逻辑——`visibilitychange` 只做环境检查，是 OS 杀的进程。

### 2.2 状态与所有者

| 状态 | 唯一所有者 |
|---|---|
| 是否保活 | `VciKeepAliveService` 是否在跑（`dumpsys activity services` 可查） |
| 通知 | `FocusNotify.NOTIF_ID = 4201`，通道 `vci_focus_v2`（**与超级岛共用，不新增通知**） |
| 任务运行态 | 前端 `State.agentRunning` + `Bridge.focusStart/focusDone` |

### 2.3 事件顺序

```
agentLoop 开始
  → Bridge.focusStart(title, brief)
      → JsBridge.focusStart → FocusNotify.notifyRunning
           → VciKeepAliveService.start(context, title, content)   ← startService
                成功 → return（不再发普通通知）
                失败 → 回落 nm.notify(NOTIF_ID, …)  ← 保证岛上始终有东西
      → [Service] onStartCommand → startForeground(NOTIF_ID, runningNotification(...))
                                        ↑ 必须持有 FOREGROUND_SERVICE 权限，否则 SecurityException
任务结束 / 用户停止 / 提问
  → FocusNotify.notifyTerminal / cancel
       → VciKeepAliveService.stop()           ← 先退保活
       → nm.notify(NOTIF_ID, 终态通知)        ← 再贴终态
  → [Service] onDestroy → stopForeground(false)  ← false：不删通知，避免抹掉刚贴的终态
```

### 2.4 硬性约束

1. **必须声明** `android.permission.FOREGROUND_SERVICE`（API 28 起 `startForeground()` 的硬性前提）。
   缺失时抛 `SecurityException` → 服务立刻 `stopSelf()`，且**若 catch 静默则完全无迹可查**
   ——0.32.1 开发时真实踩过，故三处已加日志（`VCIKeepAlive` / `VCIFocus` tag）。
2. **必须复用** `NOTIF_ID=4201` 与通道 `vci_focus_v2`：否则用户会看到两条通知。
3. `onDestroy` 用 `stopForeground(**false**)`，不能用 true。
4. targetSdk 28 → **不需要** `foregroundServiceType` 与 `FOREGROUND_SERVICE_<TYPE>` 权限（那是 targetSdk 34+ 的要求）。
5. `startService` 失败必须**回退到普通通知**，不能既没服务也没通知。

### 2.2.x 分级审批（0.32.2 起，与本 spec 同源）

插件敏感操作分 `hard` / `soft`：`stlink.write` 永远询问（烧录不可撤销），
`shell.run`/`fs.delete` 记住但 **24 小时过期**；旧版无时间戳的 `true` 一律视为过期。
存储读取失败 → **fail-closed**（当未授权，宁可多问）。

### 2.5 验收场景

| # | 场景 | 期望 |
|---|---|---|
| B1 | 触发 `focusStart` | `dumpsys` 见 `isForeground=true foregroundId=4201`；通知 `flags` 含 `FOREGROUND_SERVICE` |
| B2 | `focusDone` 3s 后 | 服务记录数归 0；**终态通知仍在** |
| B3 | 缺 FOREGROUND_SERVICE 权限 | 启动失败且**日志可见**（不静默） |
| B4 | 回落路径 | `startService` 失败时仍有普通通知 `id=4201` |
| B5 | 插件请求 `stlink.write` | **每次**都弹确认，localStorage 里存什么都没用 |
| B6 | 插件 24h 前授权过 `shell.run` | 24h 内不问，超时重新问 |

---

## Spec 3 · 内置 Linux 终端（proot 环境）

### 3.1 背景与硬约束

内置终端从 App 私有目录执行文件，因此 **`targetSdk` 必须保持 28**：
Android 10+ 禁止 `targetSdk ≥ 29` 的 App 执行应用数据目录下的文件（SELinux `execmod` 限制），
Termux 官方同样因此保持 28。**不要为了消除 lint 告警升级 targetSdk**（`lint { disable 'ExpiredTargetSdkVersion' }` 是有意为之）。

### 3.2 状态与所有者

| 状态 | 唯一所有者 |
|---|---|
| `$PREFIX` 环境本体 | `TerminalEnv`（`files/usr`） |
| 已装包记录 | `$PREFIX/var/vci-pkg/installed.db` |
| **清空前的备份** | 工作区 `_shared/vci-pkg-backup/`（放 `_shared` 是因为它能扛过 `deleteRecursively`） |
| 执行中的命令 | `JsBridge.shellRun` + jobId；前端 `Bridge._pending.shell[id]` |

### 3.3 事件顺序（安装终端环境 —— 最危险的路径）

```
用户点「安装终端环境」（设置页 / 黄条）
  → 三道确认（env-guard.js 用 MutationObserver 补挂在黄条按钮上，因该节点每次 checkEnvironment 重建）
       且 Bridge.installTerminal 收口处还有一道兜底确认，由 installConfirmToken 一次性消费
  → 清空前自动快照已装包记录 → _shared/vci-pkg-backup/
  → prefixDir.deleteRecursively() + 重装
  → 成功后提示可一键恢复
```

### 3.4 命令执行与超时（0.32.2 起）

- **唯一收口点** `Bridge.shellRun(workdir, command, timeoutSec)`
  → `clampShellTimeout()` 把请求夹进 **[1, 600] 秒**，缺省 120 秒。
  agent 的 `shell_run`、插件的 `shell.run`、终端手动执行三条路径都自动受控。
- 超过 600 秒的长任务 → 用 `nohup … &` 后台跑（系统提示里已有此指引），或拆成多步。

### 3.5 只读判定（0.32.2 起）

审批档 `danger`/`each` 下，**只读命令自动放行**，否则 AI 光是 `ls`/`cat` 就要打断十几次，
安全档形同虚设。判定原则 **宁可漏放（多问一次），不可误放**：

- 按 `&& || ; |` 切段，**每段首词**都必须在只读白名单；
- 出现输出重定向、`sudo/rm/mv/cp/dd/chmod/...`、`pip/apt/npm install`、
  `git push|commit|checkout|...`、`find -delete|-exec`、`xargs`、`sort -o` → 一律判非只读；
- `git` 只放读子命令（status/log/diff/show/blame/branch 列出/remote -v/config --get/stash list…）；
- 空输入、`null` → fail-closed 判非只读。

### 3.5 验收场景

| # | 场景 | 期望 |
|---|---|---|
| C1 | `danger` 档下 AI 执行 `ls -la` | **不弹窗**，直接执行 |
| C2 | `danger` 档下 AI 执行 `rm -rf build/` | **弹窗**，拒绝则返回「用户拒绝」且不执行 |
| C3 | `danger` 档下 `cat a.txt \| tee b.txt` | **弹窗**（tee 会写文件） |
| C4 | `timeout_sec: 999999` | 实际按 600s 执行，不会挂死 |
| C5 | 安装终端环境误点 | 三道确认齐全；取消后环境**不被清空** |
| C6 | 清空前 | `_shared/vci-pkg-backup/` 出现快照 |

---

## Spec 4 · 任务生命周期：保活 / 中断 / 结果交付（0.32.1 起，0.41.0 补齐）

### 4.1 问题的两半

| 半边 | 症状 | 解法 | 版本 |
|---|---|---|---|
| **被打断** | 退后台后任务莫名停止 | `VciKeepAliveService` 前台服务保活 | 0.32.1 |
| **不知道结果** | 回来后对话"看起来还在"，但不知任务死活 | `TaskInbox` 收件箱式交付 | 0.41.0 |

**保活不是万能的**——系统仍可能回收进程，所以两半都必须有：打断可接受，**不知道结果不可接受**。

### 4.2 状态与唯一所有者

| 状态 | 唯一所有者 | 位置 |
|---|---|---|
| 对话内容 | `State.chatHistory` → `saveChat()` | `<工作区>/.vci/chats/<sessionId>.json` |
| 任务「在跑」标记 | `TaskInbox._active.json` | `<工作区>/.vci/tasks/` |
| 任务回执 | `TaskInbox.receipts.json`（≤20 条） | 同上 |
| 「已看过」游标 | `localStorage["vci.taskInbox.seen:<ws>"]` | 按工作区隔离 |
| 进程保活 | `VciKeepAliveService` | 系统服务 |

### 4.3 事件顺序

```
agentLoop 启动
  ├─ saveChat()                 ← 用户提问立刻落盘（被杀也不丢提问）
  ├─ TaskInbox.begin(brief)     ← 写 _active.json
  └─ focusStart → 前台服务
每轮结束
  ├─ saveChatThrottled()        ← 2s 节流，对话内容落盘
  └─ TaskInbox.progress(round)  ← 更新 _active.rounds（断点轮数）
任务终态（完成 / 出错 / 手动停止）
  ├─ focusDone → 退保活 + 贴终态通知
  ├─ sanitizeHistory()
  ├─ TaskInbox.finish(ok, detail)  ← 写回执 **并删除** _active   ★必须在 saveChat 之前
  └─ saveChat()
────────────── 进程在此被杀（保活失效时）──────────────
下次启动
  ├─ restoreSession() / loadChat()     ← 对话恢复
  └─ deliverTaskInbox()
       ├─ scan(): _active 还在 → interrupted → 播报「上次任务没能跑完 · 第 N 轮 · 发继续接着跑」
       └─ scan(): receipts 中未读的 → 播报「✅/❌ 上次任务已完成」（最多 3 条）
```

### 4.4 硬性约束

1. **`finish` 必须同时写回执并删 `_active`**——少任何一步都会导致每次启动误报「中断」。
2. **`finish` 必须在 `saveChat()` 之前**——`finish` 要从 `_active` 读轮数，而它会删掉 `_active`。
3. **回执上限 20 条**，展示时最多 3 条——不能把工作区或聊天刷屏。
4. **已读游标按工作区隔离**（`seen:<ws>`），切项目后不能互相吞掉播报。
5. **任何文件读写异常都不能冒泡到启动流程**——`scan`/`finish` 内部必须吞掉并 `warnCtx`。
6. 保活服务的约束见 Spec 2（复用通知 ID、`stopForeground(false)`、`FOREGROUND_SERVICE` 权限）。

### 4.5 验收场景

| # | 场景 | 期望 |
|---|---|---|
| D1 | 任务跑到第 5 轮时强杀进程 | 重启后聊天出现「上次任务没能跑完 · 已进行到第 5 轮」，且对话历史完整 |
| D2 | 任务正常完成 | 重启后出现「✅ 上次任务已完成 · 共 N 轮」，**只出现一次** |
| D3 | 连续两次启动（无新任务） | 第二次**不再播报**（已读游标生效） |
| D4 | 切到另一个项目启动 | 各自的已读状态互不影响 |
| D5 | `.vci/tasks/` 文件损坏 | 启动不报错、不白屏（fail-safe） |
| D6 | 任务出错终止 | 回执 `ok=false` 且带错误摘要，播报为 ❌ |

---

## 附：本文件的维护约定

- **改这三个模块的行为前，先改这里**；改完在《功能记录》里记一条，说明改的是哪一段（A/B/C）。
- 1.4 / 2.4 / 3.5 / 4.4 里的「硬性约束」每条都对应一次真实事故或真实坑，
  **不要为了让代码更简洁而删掉**——删之前先回答：出问题时怎么发现？
- 验收场景是回归清单的种子；能自动化的已进 `tools/tests/`，剩下的手工执行并把结果记进《功能记录》。
