# NekoAI

一个部署在 Cloudflare 上的极简网页聊天工具：

- OpenAI 兼容接口
- 单访问密钥鉴权
- 动态读取 `/v1/models`
- 本地浏览器保存聊天记录
- 不依赖数据库
- 前后端分离：**Pages 前端 + Workers API**
- 通过 MCP 按需联网搜索，并展示「思考与工具调用」过程
- 支持远程 MCP 服务（工具自动发现，模型按需调用）

## 项目结构

- `src/index.js`：Cloudflare Worker API
- `public/`：Cloudflare Pages 前端静态文件
- `public/chat-stream.js`：浏览器端 SSE 解析
- `public/config.js`：前端 API 地址配置（本地文件，已 gitignore，参考 `public/config.example.js`）
- `wrangler.jsonc`：Workers API 配置（本地文件，已 gitignore，参考 `wrangler.jsonc.example`）
- `.dev.vars.example`：本地开发环境变量示例

## 需要的环境变量

Workers API 需要：

- `OPENAI_BASE_URL`：你的 OpenAI 兼容接口地址（不要带 `/v1/models`，请使用不会再重定向的最终地址）
- `OPENAI_API_KEY`：上游 API Key
- `ACCESS_KEY`：给朋友使用的共享访问密钥
- `ALLOWED_ORIGIN`：允许的浏览器来源（可选，例如 `https://nekoai.pages.dev`，不要带路径或末尾 `/`）。未设置或设为 `*` 时允许所有来源；API 访问密钥仍然必需。本地联调时使用实际的前端地址（包括端口）。
- `MAX_TOKENS`：单次回复的输出 token 上限（可选，默认 8192），客户端只能请求更低的值。
- `MCP_SERVERS`：远程 MCP 服务地址（Streamable HTTP，JSON 数组；也兼容逗号/换行分隔）。地址含 token 等凭据时用 Worker secret 配置。

例如：

```env
OPENAI_BASE_URL="https://api.example.com"
OPENAI_API_KEY="sk-xxxx"
ACCESS_KEY="YOUR_LONG_RANDOM_ACCESS_KEY"
ALLOWED_ORIGIN="https://nekoai.pages.dev"
MAX_TOKENS="8192"
MCP_SERVERS='["https://your-mcp.example.com/mcp","https://your-exa-mcp.example.com/mcp?token=xxxx"]'
```

## 本地运行 API

先安装依赖：

```bash
npm install
cp .dev.vars.example .dev.vars
```

然后启动 Worker API：

```bash
npm run dev
```

运行回归测试（Node.js 22+）：`npm test`。测试使用模拟接口，不需要 API 密钥。

## 部署方式

### 1. 部署 Workers API

先登录 Wrangler：

```bash
npx wrangler login
cp wrangler.jsonc.example wrangler.jsonc
```

设置线上 secrets：

```bash
npx wrangler secret put OPENAI_BASE_URL
npx wrangler secret put OPENAI_API_KEY
npx wrangler secret put ACCESS_KEY
npx wrangler secret put ALLOWED_ORIGIN
```

非敏感变量（如 `MAX_TOKENS`、不含凭据的 `MCP_SERVERS`）可以写在 `wrangler.jsonc` 的 `vars` 字段里：
```jsonc
{
  "vars": {
    "MAX_TOKENS": "8192",
    "MCP_SERVERS": [
      "https://your-mcp.example.com/mcp"
    ]
  }
}
```

> 升级现有部署时，请确认 `ALLOWED_ORIGIN` 与实际 Pages 来源一致。若 Worker 的 `compatibility_date` 早于 `2026-11-17`，把 `enable_request_signal` 加到现有 `compatibility_flags` 中，让浏览器点击「停止」时 Worker 能同时取消上游请求。新配置模板已包含该标志。

部署：

```bash
npm run deploy
```

默认 Worker 名称：
- `nekoai-api`

默认地址类似：
- `https://nekoai-api.your-subdomain.workers.dev`

### 2. 部署 Pages 前端

把 `public/` 目录作为静态站点部署到 Cloudflare Pages。

在正式部署前，复制并修改：

```bash
cp public/config.example.js public/config.js
```

或者直接创建 `public/config.js`。

把里面的：

```js
window.NEKOAI_CONFIG = {
  API_BASE_URL: "https://nekoai-api.your-subdomain.workers.dev"
};
```

改成你自己的 Workers API 地址。

## 当前接口

### `GET /api/models`
- 需要 `Authorization: Bearer <ACCESS_KEY>`
- Worker 代理上游 `/v1/models`
- 返回前按模型 ID 做自然排序，因此每次打开顺序固定
- 不做 fallback

### `POST /api/chat`
- 需要 `Authorization: Bearer <ACCESS_KEY>`
- 代理上游 `/v1/chat/completions`
- 支持流式返回；停止后保留已收到的正文
- `max_tokens` / `max_completion_tokens` 不得超过 `MAX_TOKENS`；每次请求只生成一条回复
- JSON 请求体最大 32 MiB（含编码后的图片）

### `GET /api/mcp/tools`
- 需要 `Authorization: Bearer <ACCESS_KEY>`
- 并行调用所有已配置 MCP 服务的 `tools/list`，返回 `{ enabled, tools: [{ server, name, description, inputSchema }] }`
- 未配置 `MCP_SERVERS` 时返回 `{ enabled: false, tools: [] }`

### `POST /api/mcp/call`
- 需要 `Authorization: Bearer <ACCESS_KEY>`
- 请求体：`{ "server": "exa", "name": "web_search_exa", "arguments": { ... } }`
- 调用对应 MCP 服务的 `tools/call`，返回 `{ server, name, isError, text }`

### `POST /api/convert`
- 需要 `Authorization: Bearer <ACCESS_KEY>`
- `multipart/form-data`，字段名 `files`（可多个）
- 每次最多 5 个文件，单个文件最大 15 MiB，请求体合计最大 16 MiB
- 调用 Cloudflare Workers AI 的 `env.AI.toMarkdown` 把文档转成 Markdown
- 支持：PDF、docx、xlsx/xls/xlsm/xlsb、csv、ods、odt、numbers、html、xml
- 返回：`{ "results": [{ "name", "format", "tokens", "data", "error" }] }`
- 需要在 Wrangler 配置里绑定 Workers AI（见下）

## 附件处理

不同类型的附件走不同链路，尽量把内容转成文本喂给模型。PDF、Office 和压缩包的浏览器解析库仅在首次上传相应文件时加载，普通聊天不需要下载这些库。

| 类型 | 文字 | 图片 |
| --- | --- | --- |
| 图片 | — | 直接以 base64 data URL 传给视觉模型 |
| PDF | pdf.js 抽文字层 | 前 10 页渲染成 JPEG 一起发送 |
| docx | mammoth 抽正文 | 抽取 `word/media/` 内嵌图片 |
| xlsx / xls | SheetJS 转 CSV | 抽取 `xl/media/` 内嵌图片 |
| pptx | JSZip 按页抽文本 | 按幻灯片顺序抽取 `ppt/media/` 图片 |
| ods / odt / numbers 等 | Workers AI `toMarkdown` | — |
| zip / apk / epub 等 | JSZip 展开其中文本文件 | — |
| 纯文本 / 代码 | 直接读文本注入 | — |

图片会以 `image_url`（base64）跟随文字一起发送，因此模型能「看到」文档里的截图、
图表与流程图，而不只是文字。限制：

- 每个文档最多 12 张图、单张不超过 3MB
- PDF 最多渲染前 10 页
- 需要模型支持视觉输入（vision）

若某文件既无法云端转换、也无法本地解析，会在附件卡片上标记「解析失败」，
并把原因一并告诉模型，而不是静默丢弃。附件卡片会显示提取到的图片数量。
聊天历史只保存附件名称等信息，不保存原文件或提取内容。后续提问或重新生成需要再次用到附件时，请重新上传。

Workers AI 绑定（`wrangler.jsonc`）：

```jsonc
{
  "ai": { "binding": "AI" }
}
```

> `wrangler.jsonc` 已加入 `.gitignore`，仓库里只保留 `wrangler.jsonc.example`，
> 避免把自己的账号名 / 自定义域名提交上去。

## 工具调用（全部走 MCP，按需触发）

所有工具都来自远程 MCP 服务，不再内置 Exa 搜索接口。配置 `MCP_SERVERS` 后，Worker 会作为
MCP 客户端接入，前端自动把各服务暴露的工具合并进 function calling 列表：

1. 配置 MCP 后，登录时前端预加载 `GET /api/mcp/tools`（每次打开页面只加载一次）。各服务的工具发现最多等待 5 秒，超时不影响普通聊天；
2. 工具名按 `mcp__<server>__<tool>` 命名（例如 `mcp__exa__web_search_exa`），避免多个服务之间重名；
3. 模型判断需要时才调用，前端通过 `POST /api/mcp/call` 转发给对应 MCP 服务；
4. 单条消息最多 6 次 MCP 调用，完全相同的工具 + 参数会自动去重；
5. 有预算保护：最多 4 轮、每轮 2 个调用，达到轮次上限会用 `tool_choice: "none"` 强制模型收尾。

工具调用过程与结果会展示在「思考过程」折叠块里。MCP 地址只保存在 Worker 端，前端不接触。个别模型会把
`<tool_call>{...}</tool_call>` 写进正文，前端会自动剥离并归类到折叠块里。

当前接入两个服务：

- **exa**：`web_search_exa`（网页搜索）、`web_fetch_exa`（网页正文）、`agent_run`（多步研究）
- **grok**（xsearch）：`x_search`（搜 X 推文）、`x_user`（账号时间线）、`x_thread`（推文讨论）

仅当地址不含 token 等凭据时，可在 `wrangler.jsonc` 的 `vars` 中直接写 JSON 数组：

```jsonc
{
  "vars": {
    "MCP_SERVERS": [
      "https://your-mcp.example.com/mcp"
    ]
  }
}
```

地址含凭据时，请不要写在 `vars`，改用 `npx wrangler secret put MCP_SERVERS`，按提示输入 JSON 数组。本地开发可写在 `.dev.vars`（用 JSON 字符串）：

```env
MCP_SERVERS='["https://your-mcp.example.com/mcp","https://your-exa-mcp.example.com/mcp?token=xxxx"]'
```

### 思考过程折叠块

搜索、网页抓取、MCP 工具调用、模型思考会合并成一个「Chain of Thought」折叠块（参考 rikkahub）：

- 默认折叠、点击展开；折叠行有 ✦ 图标、流式时轻微旋转 + 文字微光动画
- 展开后按步骤展示：MCP 工具（服务 / 工具 / 参数 / 结果摘要）、模型思考（Markdown）
- 流式思考时左侧步骤逐条追加，支持 `reasoning_content` / `reasoning` / 思考标签三种来源

## 当前实现说明

这是一个极简但可用的版本，特点是：

- 不接数据库
- 不做用户系统
- 不做聊天记录云端同步
- 模型列表不写死
- 前端和 API 分离部署
- 支持 Markdown 渲染、代码复制、停止生成、重新生成、导出会话
- 支持图片 / PDF / Office / 压缩包 / 代码等附件（云端 + 本地双链路解析）
- 支持远程 MCP 工具（Exa 网页搜索 / 抓取 + X 推文搜索），地址由 Worker 配置
- 「思考与工具调用」折叠块展示工具调用与思考过程

## 后续可以继续加的东西

- 代码高亮
- IP 限流
- 模型过滤
- 自定义系统提示词
- 自定义域名
