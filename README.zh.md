# dsh-langfuse

为 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）接入 Langfuse：每个 Agent 回合一条 trace，覆盖 session、user、性能与 token 用量，全部按 Langfuse 4.x 的 OTLP 上报规范发送。

[English](README.md)

## 为什么需要它

Langfuse 4.x 只通过 OTLP（`POST /api/public/otel/v1/traces`）接收 trace，没有 OTLP logs 端点；DSH 内置的 session telemetry 输出的是 OTLP **logs**，且需要先提交反馈才会发送，因此无法直接接入。这个插件订阅 DSH 的 `session/event`，把回合、步骤、工具调用映射成 Langfuse 的 trace 模型。

## 上报内容

| Langfuse 概念 | DSH 来源 | 上报字段 |
|---|---|---|
| **Trace** | 一个回合（`turn/start` … `turn/end`） | 根 observation 类型 `agent`（`agent-turn`），input=用户消息、output=最终回答，tag 含 `dsh`（子代理再加 `subagent`） |
| **Session** | DSH Session id | 每个 span 都带 `langfuse.session.id`，Sessions 视图按会话归组 |
| **User** | 默认 OS 用户名（可配 `userId`） | 每个 span 都带 `langfuse.user.id` |
| **性能** | 事件时间戳 | span 起止时间（延迟）+ `langfuse.observation.completion_start_time`（首 token 耗时） |
| **Token** | 模型返回的 `TokenUsage` | `langfuse.observation.usage_details`，互斥桶 + 求和后的 `total` |

trace 级属性（session、user、trace name、tags、release、environment、version）会写到每个 span 上，保证 Langfuse 的过滤与聚合不丢数据。

## Trace 结构

```
agent-turn            (agent)      一个回合
├── generate-response (generation) 一次模型调用：模型、参数、token 用量、TTFT
├── read              (tool)       工具调用，与发起它的 generation 同级
├── generate-response (generation)
└── edit              (tool)
```

observation 名称保持稳定、低基数（`agent-turn`、`generate-response`、工具名），回合/步骤编号放在 metadata 中，便于仪表盘和评估器长期匹配。

## Token 用量，不计算价格

插件只上报 **token 数量**，不计算、不发送美元成本。每个 generation 的 `usage_details` 使用 Langfuse 要求的互斥桶：`input`（未缓存）、`output`（已含 reasoning）、可选的 `cache_read_input_tokens` / `cache_creation_input_tokens`，`total` 为各桶之和。reasoning token 不单独成桶（避免重复计入 output），记录在 `langfuse.observation.metadata.reasoning_tokens`。

如果希望 Langfuse 显示成本，请在 Langfuse 的 **Project Settings → Models** 中配置模型价格，Langfuse 会用品显的 token 用量推算；插件不会编造价格。

## 模型输入输出

- generation 的 input 是截至该次调用的完整对话（OpenAI 消息格式）：`system`/`user`/`developer`、带 `tool_calls` 的 assistant、带 `tool_call_id` 的 tool 消息。跨 generation 重复历史是 Langfuse Session 视图串联多轮对话的关键。
- generation 的 output 是 assistant 消息：可见文本在 `content`，思考内容在 `reasoning`，工具调用在 `tool_calls`（arguments 为 JSON 字符串）。
- 超长对话按 `maxInputChars` 截断（优先丢弃最旧消息、保留 system），并标记 `input_truncated: true`。

## 环境要求

- DeepSeek Harness `0.2.x`
- Langfuse `>= 3.22`（已在 `4.88.0` 验证）

## 安装

在 DSH 中打开 **Plugins → Add plugin**，安装 `@kairos0922/dsh-langfuse`；开发时也可以指向本地目录。bundle 会插入 `langfuse-trace` 行并自动启用；开启 HMR 时立即生效，否则重启后生效。

## 凭据

仓库中不含任何密钥。按以下优先级提供 Langfuse 项目的 public/secret key：

1. 该行的 `publicKey` / `secretKey` 配置；
2. `LANGFUSE_PUBLIC_KEY` / `LANGFUSE_SECRET_KEY` 环境变量（以及 `LANGFUSE_BASE_URL`）；
3. 本地 env 文件，默认 `~/.dsh/langfuse.env`（可用 `envFile` 改路径）。

```sh
LANGFUSE_BASE_URL=http://localhost:3000
LANGFUSE_PUBLIC_KEY=pk-lf-...
LANGFUSE_SECRET_KEY=sk-lf-...
```

建议 `chmod 600 ~/.dsh/langfuse.env`。缺少密钥时插件只打印一条 warning，不发送任何数据，不影响 DSH 其他功能。

## 配置

| 字段 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | `false` 时不建立传输、不发送 |
| `baseUrl` | `LANGFUSE_BASE_URL` 或 `http://localhost:3000` | Langfuse 地址（不含 `/api/public`） |
| `otlpUrl` | 自动推导 | 完整的 OTLP traces 地址覆盖 |
| `publicKey` / `secretKey` | 环境变量 / env 文件 | HTTP Basic 认证用的项目密钥 |
| `envFile` | `~/.dsh/langfuse.env` | 本地 `KEY=VALUE` 凭据文件 |
| `userId` | OS 用户名 | 每个 span 的 `langfuse.user.id` |
| `tags` | `[dsh]` | trace 标签；子代理会话自动加 `subagent` |
| `environment` | `development` | `langfuse.environment`，需匹配 `^(?!langfuse)[a-z0-9-_]+$`（≤40 字符） |
| `release` / `version` | 当前 DSH 版本 | `langfuse.release` / `langfuse.version` |
| `maxFieldChars` | `20000` | 单字段截断上限 |
| `maxInputChars` | `120000` | 单次 generation 对话 input 上限 |
| `timeoutMs` | `10000` | 单次请求超时 |
| `debug` | `false` | 打印每次导出的批次 |

每个回合在内存中缓冲，回合结束时发送；网络错误和 5xx 最多重试两次。

## 验证

打开 Langfuse → **Tracing**：每个 DSH 回合是一条带 `dsh` 标签的 trace，按 DSH session 归组，根节点为 `agent-turn`。打开 generation 可查看模型、参数、token 用量和首 token 耗时。

本地契约测试：

```sh
node test/run.mjs            # 离线映射断言
node test/run.mjs --live     # 额外向 Langfuse 发送一条合成 trace
```

## 已知限制

- 回合未结束（例如中途退出应用）时，只在 session 销毁或插件卸载时补发。
- 只采集实时回合：插件挂载前的历史不会回填，reload 前已开始的回合不会记录。
- 超长会话的 generation input 会丢弃最旧消息。
- 子代理会话单独成 trace，父会话与委托深度写入 trace metadata。
- 内容会发送到配置的 Langfuse 服务；可用 `enabled: false` 关闭，或用 `maxFieldChars` 限制文本长度。

## 许可证

[MIT](LICENSE)
