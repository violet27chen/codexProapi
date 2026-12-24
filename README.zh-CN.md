# Codex Pro API

将账号可用的 Codex 模型动态获取并以 OpenAI 兼容 API 形式暴露，可在 Cline、Cursor 等支持 OpenAI 接口的客户端中使用。支持 Chat Completions（/v1/chat/completions）、Responses API（/v1/responses）；存在可用图片模型时也支持图像生成（/v1/images/generations）。

英文说明请参阅 README.md。

---

## 核心功能

- 多账号轮询与故障切换：请求在您配置的多个账号间自动轮询。若某一账号请求失败，代理将自动尝试使用下一个可用账号重试。
- 屏蔽账号：可在账号列表中屏蔽账号；屏蔽状态会持久保存，且聊天、生图、模型探测、用量查询和自动 Token 刷新都会跳过该账号。
- 独立账号代理配置：支持为每个账号绑定单独的代理服务器（支持 HTTP、HTTPS、SOCKS 协议）。该账号的所有后端请求与 Token 刷新操作都将通过所绑定的代理进行路由。
- Token 自动刷新与健康恢复：后台自动定时刷新 OAuth access_token（最小时间间隔可配置为 5 分钟）。当刷新成功时，系统将自动清除该账号的“不可用”标记，使其重新参与轮询。
- 账号批量导入：支持通过粘贴或上传文本文件（.txt）方式批量导入 Refresh Token（一行一个），系统将自动换取 access_token 并保存账号。
- WorkBuddy / CodeBuddy 账号：支持浏览器授权接入 WorkBuddy 国内版与国际版账号，模型以 `cn:` / `global:` 前缀区分。
- 上游提供商聚合：接入 OpenAI / Anthropic / Google 兼容的第三方提供商，通过 `提供商名/模型ID` 前缀路由，支持多 Key 轮询。
- 优雅的交互式看板：集成账户管理、代理配置、实时请求监测、详细日志查看、模型可用性探测以及用量统计等功能。
- 中英双语支持：系统界面和请求日志均提供完整的英文与简体中文支持。

---

## 架构示意

![Codex Pro API 架构图](architecture-zh.png)

客户端（Cline、Cursor 等）通过 OpenAI 兼容接口访问本服务；服务使用已配置的 Codex 账号轮询请求并转发至 Codex 后端（chatgpt.com），并可根据账号单独的代理配置进行网络路由。

---

## 演示说明

**账号页 — 通过 OAuth 登录、手动填写 JSON 或批量导入添加账号，并可对每个账号绑定独立代理：**

![账号页](accounts.png)

**模型页 — 查看可用模型状态、延迟和配额：**

![模型页](models.png)

---

## 如何开始使用

### 方式一：本地 CLI

需要 Node.js ≥ 18。克隆、安装、启动：

```bash
git clone https://github.com/violettoolssite/codexProapi.git
cd codexProapi
npm install
npm start
```

访问 `http://localhost:1455` 添加账号。账号和配置保存在本地 `data/` 目录。

### 方式二：Docker Compose

需要 Docker Engine 和 Docker Compose。克隆项目后，在项目根目录执行：

```bash
docker compose up -d --build
```

访问 `http://localhost:1455` 添加账号。账号、配置和用量数据保存在 `codex-data` 命名卷中；查看运行状态和日志：

```bash
docker compose ps
docker compose logs -f
```

更新版本：`git pull && docker compose up -d --build`。停止服务但保留数据：`docker compose down`。删除命名卷会永久删除账号及相关数据。

若通过域名或反向代理提供服务，请在启动前设置 `PUBLIC_URL` 为外部可访问的完整 URL（例如 `https://api.example.com`），确保 OAuth 登录回调使用正确地址。账号 Token 保存在持久卷中，请保护 Docker 主机和该卷的访问权限。

生产环境强烈建议配置 `ADMIN_PASSWORD`（≥16 位）保护管理后台；本地开发不配置时自动跳过认证。

### 方式三：桌面应用（Electron）

仓库内置 Electron 桌面打包，管理界面随安装包分发：

```bash
npm install
npm run dist:win   # 或 dist:mac / dist:linux
```

electron-builder 会在 `release/` 目录生成安装包（Windows 为 NSIS，macOS 为 DMG，Linux 为 AppImage）。

### 方式四：EdgeOne Makers（Serverless）

可部署到腾讯 EdgeOne Makers：`edgeone.json` 配置 Node.js 云函数（`cloud-functions/[[default]].js`），静态管理页面由 `public/` 提供。Serverless 文件系统是临时的，请配置 `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY`（可选 `SUPABASE_TABLE`），将账号、配置与用量镜像到 PostgREST 表持久化；不配置也能运行，但实例间状态会重置。

### 环境变量

| 变量 | 说明 |
|------|------|
| `PORT` | 监听端口（默认 `1455`） |
| `ADMIN_PASSWORD` | 管理后台密码（≥8 位生效，建议 ≥16 位） |
| `PUBLIC_URL` | 域名/反向代理下的外部基础 URL，用于 OAuth 回调 |
| `OAUTH_REDIRECT_URI` | 显式指定 OAuth 回调地址（优先级高于 PUBLIC_URL） |
| `CODEX_DATA_DIR` | 数据目录（默认 `./data`；Serverless 下为 `/tmp/codex-proapi-data`） |
| `CODEX_ACCOUNTS_FILE` | 覆盖账号 JSON 文件路径 |
| `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY` / `SUPABASE_TABLE` | 云端状态持久化（PostgREST），表名默认 `codex_app_state` |
| `EMAIL_SERVICE_URL` | 一键注册流程使用的邮箱服务地址（默认 `https://free.violetteam.cloud`） |

---

## 在客户端中使用（Cline、Cursor 等）

| 配置项 | 填写内容 |
|--------|----------|
| Base URL | http://localhost:1455/v1（必须包含 /v1；若使用自定义主机或端口，请改为对应地址 + /v1） |
| 模型 | 使用 `GET /v1/models` 返回的模型；可在系统设置选择默认模型，也可在每次请求中传入模型 ID |
| API Key | 鉴权启用后，填写在后台「API 密钥」页面创建的 Key |

### OpenAI 两种请求格式

Chat Completions 使用 `messages` 和 `/v1/chat/completions`；Responses API 使用文本/图片 `input` 和 `/v1/responses`，支持 function tools、工具调用结果续轮；非流式响应为标准 `response` 对象，`stream: true` 时返回 Responses 事件流。当前不支持内置工具（如 web search）和并行工具调用。

```bash
# Chat Completions
curl http://localhost:1455/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"自动获取的模型 ID","messages":[{"role":"user","content":"你好"}],"stream":false}'

# Responses API
curl http://localhost:1455/v1/responses \
  -H "Content-Type: application/json" \
  -d '{"model":"自动获取的模型 ID","input":"你好","stream":false}'
```

### 操作步骤：

1. 在 http://localhost:1455/ 的“账号”页选择网页登录、手动粘贴 auth.json、批量导入，或点击“本机 Codex 登录并添加”启动 `codex login`。登录成功后会自动添加本机 Codex 账号；如果 Codex 已登录，本机登录流程会直接复用并导入已有会话。
2. 如需为账号绑定专用代理，点击账号列表中“代理”列的“修改”按钮，输入代理 URL（如 http://127.0.0.1:7890）。
3. 配置 `ADMIN_PASSWORD` 后登录后台，打开「API 密钥」，为客户端创建一把 Key。完整密钥仅在创建时显示，请复制并与上表的 Base URL 一起填入客户端。也可以通过请求头 `Authorization: Bearer <API_KEY>` 传递。
4. 发起对话即可，代理会自动处理轮询、异常重试以及 Token 刷新。

创建第一把 Key 后，网关要求客户端提供有效密钥。如果从旧版共享 Key 升级，请创建新 Key 并更新各客户端。如果全部 Key 过期或撤销，请在后台创建新 Key 恢复调用。

在「用量与日志 → 用量与配额」可按北京时间的日期或月份，以及客户端 API Key 查看网关统计。历史上游账号累计用量和额度在同一页面显示。

---

## 代理与 Token 刷新管理

### 网络代理与独立代理

若在登录时遇到地区限制或 access_denied：
1. 全局代理：确保系统代理或全局代理已开启，且浏览器访问 OpenAI 登录页也通过代理进行。
2. 独立代理：在账号列表的“代理”列为账号绑定单独的代理 URL。后续该账号的数据请求和 Token 刷新请求将直接通过该独立代理转发，无需开启系统全局代理。

### Token 自动刷新

可在系统设置页进行配置，后台刷新调度器定时运行（最小间隔为 5 分钟）。
- 成功刷新的账号将自动解除“不可用”状态，恢复使用。
- 设置页提供“立即刷新”按钮，可手动触发一次所有账号的 Token 刷新。

### 批量导入

在账号管理页点击“批量导入”按钮：
- 支持粘贴或上传含有多行 Refresh Token 的文本文件（一行一个）。
- 服务器会串行请求 OAuth 接口将每个 Refresh Token 换取为 access_token，并自动拉取账号 ID 后录入系统。

---

## WorkBuddy 账号接入

除 Codex 账号外，本服务也支持接入 WorkBuddy / CodeBuddy 账号，使用 WorkBuddy 的模型额度进行对话：

- **浏览器授权**：在「接入管理 → WorkBuddy 账号」点击「+ 添加 WorkBuddy 账号」，选择国内版（codebuddy.cn）或国际版（workbuddy.ai）并点击「开始 WorkBuddy 授权」后在新标签页完成登录，页面会自动轮询并在授权成功后添加账号。国际版首次登录如提示需要注册地区，按页面提示选择地区即可自动完成激活与一次性试用额度领取。
- **模型路由**：模型名以 `cn:` / `global:` 前缀区分地区，例如 `cn:glm-5.4`、`global:gpt-5.6-sol`。模型目录会从 WorkBuddy 上游动态获取并显示在模型页与 `/v1/models` 中；其余模型继续走 Codex 账号或上游提供商。
- **接口兼容**：`/v1/chat/completions`、`/chat/completions`、`/v1/responses`、`/responses`、`/v1/messages` 均支持 WorkBuddy 模型，支持流式、工具调用、reasoning 内容与用量统计。
- **账号管理**：WorkBuddy 账号在独立的「接入管理 → WorkBuddy 账号」页面管理，与 Codex 账号完全分开，可单独屏蔽、删除、修改名称、绑定独立代理；Token 自动刷新会按地区调用对应的刷新接口；上游返回 14003（模型繁忙）时仅冷却该账号的该模型并返回 `429` + `Retry-After`。

> WorkBuddy 账号的 Refresh Token 与 OpenAI 不通用，不会出现在 Codex 账号的批量导出中。

---

## 上游提供商

除 Codex 与 WorkBuddy 账号外，网关还可以聚合第三方提供商，所有模型统一走一个 OpenAI 兼容入口：

- **内置预设**：一键选择 OpenAI、DeepSeek、Moonshot Kimi、智谱 GLM、阿里云百炼、硅基流动、OpenRouter、Groq、Mistral、xAI、Together AI、Anthropic Claude、Google Gemini，也支持完全自定义提供商。
- **模型路由**：使用 `提供商名/模型ID` 调用（如 `deepseek/deepseek-chat`），请求按 `base_url` 转发，Anthropic 与 Google 类型自动做协议翻译。
- **多 API Key**：每个提供商可绑定多个上游 Key，自动轮询分摊，并在 401/403/429 时自动重试切换。
- **模型别名**：模型列表支持 `别名=上游模型ID` 写法，客户端用短名调用，上游使用真实 ID。
- **动态目录**：「获取模型」可拉取提供商的模型列表到模型页和 `/v1/models`，模型可单独启停与测试。

在「接入管理 → 上游提供商」中管理。

---

## 常见问题排查

### 登录时提示「地区限制」或 access_denied

- 确保登录页也走代理：点击“使用 Codex 登录”后跳转的 OpenAI 页面也必须走代理。如果仅有终端走代理而浏览器直连，依然会提示限制。
- 更换代理节点或 VPN 服务：部分节点可能存在 IP 泄漏或已被标记。建议尝试更换其他地区的可用节点。
- 改用粘贴 auth.json：在能正常登录的设备上提取 auth.json 文件（Windows 路径：%USERPROFILE%\.codex\auth.json），复制内容并通过“添加账号” -> “粘贴 JSON”添加。

### 后端报 400 "Missing required parameter: tool..."

当使用包含工具调用或函数调用的客户端时，如果后端由于格式不兼容返回 400，可尝试在客户端侧关闭工具/函数调用，或切换为纯文本对话模式。服务在无工具时会自动注入 tool_choice: none，但部分客户端发送的特殊 tools 字段仍可能被后端拦截。

### 请求接口返回 "fetch failed" / proxy_error

- 检查账号：确认已至少添加了一个有效的 Codex 账号。
- 检查网络连通性：在服务器环境运行 `curl -I https://chatgpt.com`。如果超时或连接失败，需要为账号配置独立代理或在服务器上开启全局代理。

---

## Claude Messages 兼容接口

`POST /v1/messages` 接收 Claude Messages 格式，请求可使用 `Authorization: Bearer <API_KEY>` 或 `x-api-key: <API_KEY>` 鉴权。响应保持 OpenAI `chat.completion` 或 `chat.completion.chunk` 格式。

```bash
curl -X POST http://localhost:1455/v1/messages \
  -H "Content-Type: application/json" \
  -H "x-api-key: <API_KEY>" \
  -d '{"model":"自动获取的模型 ID","max_tokens":1024,"system":"You are a helpful assistant.","messages":[{"role":"user","content":"你好"}],"stream":false}'
```

---

## 图像生成

仅当上游模型目录中存在可用图片模型时，支持通过 POST /v1/images/generations（OpenAI 兼容格式）调用图像生成服务，由 picture_v2 协议支持。
- 图片模型由上游模型目录和账号能力动态发现；目录中没有图片模型时，接口不自动猜测模型，并返回 503。
- 返回值：返回一个本地代理 URL，浏览器可直接打开，缓存有效期为 30 分钟。

调用示例：
```bash
curl -X POST http://localhost:1455/v1/images/generations \
  -H "Content-Type: application/json" \
  -d '{"prompt":"一只猫","n":1,"size":"1024x1024"}'
```

---

## 开源协议

MIT。
