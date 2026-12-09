# VCI 工作台

运行在安卓平板 / 手机 / MuMu 模拟器上的移动 IDE：AI 编程助手、文件管理、代码编辑器、内置 Linux 终端、内置浏览器、插件与技能系统、Agent 集群、USB 硬件操作（ST-Link 烧录 STM32、逻辑分析仪）。

- 包名：`com.vci.mobileide`
- 当前版本：**0.43.0**（versionCode 103）
- 版本号规则：**A.B.C** —— A = 大版本发布的第几次，B = 对功能的完善，C = 对同一个功能的第几次打磨。详见 [VCI工作台-功能记录.md](VCI工作台-功能记录.md)。

## 仓库内容

| 路径 | 说明 |
|---|---|
| `proj/` | Android 主工程（Kotlin 壳 + `app/src/main/assets/www` 前端） |
| `tools/` | 构建辅助脚本（前端混淆 `obfuscate-www.js`、mock 中转后端等，`node_modules` 需 `npm install` 自行生成） |
| `构建APK.bat` | 自包含构建脚本（依赖本机的 jdk-17 / .build-env / gradle-home，这些不入库） |
| `VCI工作台-公共记录.md` | 公共事件流水（版本变更、发布、重要决定） |
| `VCI工作台-功能记录.md` | 功能演进记录 + 版本号规则 |

## 构建

依赖（不入库，放在工程同级目录）：`jdk-17/`、`.build-env/`（SDK + keystore，**签名私钥严禁外传**）、`gradle-home/`。

```bat
构建APK.bat          :: Release
构建APK.bat debug    :: Debug
```

**改了 `src/main` 的 JS 后，出包前必须跑 `node tools/obfuscate-www.js`** 同步到 `src/release/assets/www`，否则 release 包会带旧前端且构建仍显示成功。

## 协议

本项目采用 **[GPL-3.0](LICENSE)** 开源协议 —— 你可以自由使用、修改、分发（含商用），
但衍生作品必须以 GPL-3.0 同样开源发布，并保留署名。

第三方组件（CodeMirror、Mermaid、pdf.js、SheetJS、内置 Linux 用户态等）各自遵循其原始协议，
汇总见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。

## 文档

构建与产品说明、ST-Link 烧录回归清单、账号中转接口文档等见工作区 `VCI工作台-*.md` 系列。
