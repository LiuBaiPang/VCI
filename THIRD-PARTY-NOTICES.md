# 第三方组件声明（THIRD-PARTY NOTICES）

本仓库及发布的 APK 内含以下第三方开源组件。**本项目整体以 [GPL-3.0](LICENSE) 发布**；
下列组件各自遵循其原始协议，协议文本与版权头保留在各源文件内，本文件汇总备查。

## 内置前端组件（`proj/app/src/main/assets/www/vendor/`）

| 组件 | 用途 | 协议 | 来源 |
|---|---|---|---|
| CodeMirror 5 | 代码编辑器（含各语言模式与主题） | MIT | https://codemirror.net |
| Mermaid | 图表 / 流程图渲染 | MIT | https://mermaid.js.org |
| mammoth.browser | Word(.docx) 转 HTML 预览 | BSD-2-Clause | https://github.com/mwilliamson/python-mammoth.js |
| pdf.js（pdf.min.js / pdf.worker.min.js） | PDF 预览 | Apache-2.0 | https://mozilla.github.io/pdf.js |
| SheetJS（xlsx.full.min.js） | Excel(.xlsx) 读写 | Apache-2.0 | https://sheetjs.com |

## 内置 Linux 运行环境（`proj/app/src/main/assets/bootstrap-aarch64.zip`）

- 供 proot 在安卓上启动的 aarch64 用户态环境（含 apt 包管理能力）。
- 其中包含 **GPL 系列许可的自由软件**（如 BusyBox、Debian 用户态组件等），
  各组件以其自身上游协议为准（GPL-2.0 / GPL-3.0 / LGPL / MIT / BSD 等）。
- 对应源码可从各上游发行版项目获取（如 https://www.debian.org ）；
  如需与包内版本完全对应的特定源码副本，可通过仓库 Issues 联系索取。

## 合规说明

- MIT / BSD-2-Clause / Apache-2.0 组件：保留其版权声明与协议文本义务，已列于本文件；
  Apache-2.0 组件的修改情况见各文件内标注（本项目未修改其内核逻辑，仅打包调用）。
- GPL 用户态二进制：本项目自身源码完整公开于本仓库，满足 GPL 对"对应源码"的要求；
  上游组件源码按上一节方式提供。
- 若对第三方组件的使用范围有疑问，请开 Issue 说明。
