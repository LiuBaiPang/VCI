# VCI 工作台 · 账号中转「模拟后端」

> ⚠️ **仅供联调，不是生产后端。** 账号存在一个 JSON 文件里、密码散列是简易 SHA256，
> 没有限流、没有并发控制。它的唯一用途是：在你的真实后端做好之前，
> 让 App 的登录 / 模型列表 / 对话 / 计费全流程能端到端跑通。

严格实现了 [`VCI工作台-账号中转接口文档-v1.md`](../../../../VCI工作台-账号中转接口文档-v1.md)
（文档在 `AAA-VCIappBUILD/` 根目录）。所以它也是那份文档的**可执行版本** —— 后端同学可以对着它看字段。

## 启动

```bash
node server.js                     # 默认 0.0.0.0:8400
VCI_RELAY_PORT=9000 node server.js # 换端口
```

要求 Node 18+（用到 `crypto.randomUUID` 风格的随机数、可选链）。

## 在 App 里怎么用

1. 右上角 **👤** 打开账号面板
2. 展开底部「**服务器地址（高级）**」
3. 填 `http://127.0.0.1:8400` —— **不要带 `/v1`**
4. 用 `demo / demo123` 登录，或点「注册」自己建一个（送 1 元试用额度）
5. 登录后即可在面板里选「内置模型」，然后回聊天框正常发消息

> 手机真机联调时 `127.0.0.1` 指向手机自己，要填**电脑的局域网 IP**（如 `http://192.168.1.5:8400`），
> 并确保防火墙放行 8400。

## 预置数据

| 项目 | 值 |
|---|---|
| 测试账号 | `demo` / `demo123`（余额 10 元） |
| 兑换码 | `VCI-TEST-10`（+10 元）、`VCI-TEST-100`（+100 元） |
| 数据文件 | `./db.json`（删掉即重置） |

## 内置模型（故意设计成三个，用来分别验证不同链路）

| 模型 id | 行为 | 验证什么 |
|---|---|---|
| `mock-chat` | 原样回显你发的内容 | 基础链路：鉴权 → 转发 → 扣费 |
| `mock-agent` | 先发一次 `capability_list` 工具调用，拿到结果后再总结 | **function calling / Agent 循环仍通**（这是 App 的核心能力） |
| `mock-vision` | 声明 `vision:true` | 客户端能自动识别视觉能力、自动开图片通道 |

## 接口清单

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/vci/auth/register` | 注册（可用 `email` / `inviteCode`，可选） |
| POST | `/vci/auth/login` | 登录换 token |
| POST | `/vci/auth/logout` | 吊销 token |
| POST | `/vci/account/profile` | 账号信息 + 余额 |
| POST | `/vci/account/models` | 本账号可用模型 |
| POST | `/vci/account/redeem` | 兑换码充值 |
| POST | `/vci/account/usage` | 用量（预留给后续版本） |
| POST | `/v1/chat/completions` | 对话（OpenAI 兼容，强制非流式） |
| POST | `/v1/models` | OpenAI 风格模型列表（可选接口） |

全部只接受 POST —— 因为 App 的原生桥只实现了 POST，详见接口文档 §1.1。

## 故意保留的几个「教具」行为

为了方便验证客户端的容错路径，这个模拟后端会**故意**做几件事：

1. **`stream:true` 直接报 400 `STREAM_NOT_SUPPORTED`**
   提醒你别实现流式 —— 客户端原生桥收不了 SSE。
2. **余额耗尽返回 402（不是 401）**
   演示「不能用 401 表示余额不足」，否则用户会被踢下线。
3. **扣费是真扣的**
   每次对话按估算 token 扣余额，余额为 0 后开始返回 402。可以在账号面板里看余额变化。
4. **token 传字面量 `expired` 会返回 401 `TOKEN_EXPIRED`**
   用来验证客户端的「401 自动登出」路径。

## 快速自测（不启 App）

```bash
# 登录拿 token
curl -s -X POST http://127.0.0.1:8400/vci/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"username":"demo","password":"demo123"}'

# 模型列表（把 <TOKEN> 换成上面的 token）
curl -s -X POST http://127.0.0.1:8400/vci/account/models \
  -H 'Authorization: Bearer <TOKEN>' -d '{}'

# 对话
curl -s -X POST http://127.0.0.1:8400/v1/chat/completions \
  -H 'Authorization: Bearer <TOKEN>' -H 'Content-Type: application/json' \
  -d '{"model":"mock-chat","messages":[{"role":"user","content":"hi"}],"stream":false}'
```

> Windows 的 Git Bash / cmd 控制台默认不是 UTF-8，用 curl 发中文可能显示乱码 —— 那是终端的问题，
> 服务端本身按 UTF-8 处理（用 Node 或 App 发就正常）。

## 换成真实后端时要改什么

App 侧**什么都不用改**。只要真实后端按接口文档实现，用户在「服务器地址」里把
`http://127.0.0.1:8400` 换成你的正式域名（如 `https://api.yourdomain.com`）即可。
