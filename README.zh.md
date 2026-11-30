# dsh-langfuse-otel

为 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）接入 Langfuse：每个 Agent 回合一条 trace，覆盖 session、user、性能与 token 用量，按 Langfuse 4.x 的 OTLP 上报规范发送。

[English](README.md)

## 为什么需要它

Langfuse 4.x 只通过 OTLP（`POST /api/public/otel/v1/traces`）接收 trace，没有 OTLP logs 端点；DSH 内置的 session telemetry 输出 OTLP **logs**，且需先提交反馈才发送，无法直接接入。本插件订阅 DSH 的 `session/event`，把回合、步骤、工具调用映射成 Langfuse 的 trace 模型。

## 上报内容

| Langfuse 概念 | DSH 来源 | 上报字段 |
|---|---|---|
| **Trace** | 一个回合（`turn/start` … `turn/end`） | 根 observation 类型 `agent`（`invoke-agent`），input=本轮问题、output=最终回答，tag 含 `dsh`（子代理再加 `subagent`） |
| **Session** | DSH Session id | 每个 span 都带 `langfuse.session.id`，Sessions 视图按会话归组 |
| **User** | OS 用户名 | 每个 span 都带 `langfuse.user.id` |
| **性能** | 事件时间戳 | span 起止时间（延迟）+ `langfuse.observation.completion_start_time`（首 token 耗时） |
| **Token** | 模型返回的 `TokenUsage` | `langfuse.observation.usage_details`，互斥桶 + 求和后的 `total` |

trace 级属性（session、user、trace name、tags、release、environment、version）会写到每个 span 上。

## Trace 结构

```
invoke-agent          (agent)      一个回合
├── generate-response (generation) 一次模型调用：模型、参数、token 用量、TTFT
├── read              (tool)       工具调用，与发起它的 generation 同级
├── generate-response (generation)
└── edit              (tool)
```

trace 名是面向人的标题，取本轮用户问题（无用户输入时回退 `dsh-turn`）；observation 名保持稳定、低基数（`invoke-agent`、`generate-response`、工具名），回合/步骤编号放在 metadata 中。

## 标准与映射

上报同时遵循三层规范，各取其所长：

1. **Langfuse OTLP 规范**（原生字段，Langfuse 摄入时优先）：`langfuse.trace.name`、`langfuse.trace.tags`、`langfuse.trace.metadata.*`、`langfuse.session.id`、`langfuse.user.id`、`langfuse.observation.type`、`langfuse.observation.input`、`langfuse.observation.output`、`langfuse.observation.usage_details`、`langfuse.observation.completion_start_time`、`langfuse.observation.level`、`langfuse.environment`、`langfuse.release`、`langfuse.version`。
2. **OpenTelemetry GenAI 语义约定**（可移植语义）：`gen_ai.operation.name`（`invoke_agent`/`chat`/`execute_tool`）、`gen_ai.agent.name`、`gen_ai.provider.name`、`gen_ai.request.model`、`gen_ai.response.model`、`gen_ai.request.temperature`、`gen_ai.request.max_tokens`、`gen_ai.request.reasoning_effort`、`gen_ai.request.stop_sequences`、`gen_ai.usage.input_tokens`、`gen_ai.usage.output_tokens`、`gen_ai.usage.cache_read.input_tokens`、`gen_ai.usage.cache_write.input_tokens`、`gen_ai.conversation.id`，以及 `gen_ai.tool.name`、`gen_ai.tool.type`、`gen_ai.tool.call.id`、`gen_ai.tool.call.arguments`、`gen_ai.tool.call.result`。
3. **OpenAI Chat Completions 消息格式**（`langfuse.observation.input/output` 的 JSON 内容）：`{ role, content }`、assistant 的 `tool_calls`（`arguments` 为 JSON 字符串）、tool 的 `tool_call_id`。这是 Langfuse 文档推荐的对话渲染格式。

**消费者契约。** 字段形状由“谁读、怎么读”决定：

| 消费者 | 读取内容 | 设计结论 |
|---|---|---|
| 人在 Tracing 列表 / Sessions 中浏览 | trace 名、根 input/output | trace 名取本轮问题；根 input/output 用可读字符串 |
| LLM-as-a-judge / 数据集实验 | 根 observation 的 input/output/metadata | 不需要解析消息数组；来源信息放 metadata |
| 调试 | generation input/output | 完整 OpenAI 对话 + typed reasoning part |
| 仪表盘 / 筛选 / API | observation 名/类型、usage、metadata | 名称稳定、用量机器可读 |

刻意选择：

- **trace 名是给人看的标题**：取本轮用户问题，折叠空白、截断 100 字符，无用户输入时回退 `dsh-turn`。Langfuse 的低基数命名建议用在 observation 名（机器聚合的维度）上，而不是 trace 标题。
- **根 input 是本轮问题**：真人 user 消息按空行拼接；没有真人消息时，按 `goal → schedule → agent-message` 取首条。注入上下文永不作为问题，只汇总到 `langfuse.trace.metadata.input_sources`；`user_message_count` / `user_question_source` 记录来源。根 output 是最终可见回答。
- **generation input 是完整对话**：每次模型调用重复模型实际看到的 OpenAI 历史，这是 Session 视图和步骤级调试需要的。
- **reasoning 用 typed part**：有思考时 output 为 `content: [{type:"reasoning", content:"…"}, {type:"text", content:"…"}]`；Langfuse 展示解析器会把它渲染成 thinking 块，也对应 OpenTelemetry GenAI 的 ReasoningPart；不再发送自定义 `reasoning_content`。metadata 仍记录 `reasoning_tokens`。
- **对话只存一份权威副本**：消息放在 `langfuse.observation.input/output`，不重复发送 opt-in 的 `gen_ai.input.messages/output.messages`，避免长会话 payload 翻倍；其余 GenAI 语义使用标准属性。
- **usage 只有一份互斥口径**：`langfuse.observation.usage_details` 为权威且各桶互斥；同时发送语义约定 usage 属性用于可移植性，Langfuse 在存在原生字段时会忽略它们。
- **状态遵循 OTel**：失败 span 设置 `status.code = ERROR` 与 `error.type`；generation 的 span kind 为 `CLIENT`，根节点和工具节点为 `INTERNAL`。

## Token 用量，不计算价格

插件只上报 **token 数量**，不计算、不发送美元成本。`usage_details` 使用 Langfuse 要求的互斥桶：`input`（未缓存）、`output`（已含 reasoning）、可选的 `cache_read_input_tokens` / `cache_creation_input_tokens`，`total` 为各桶之和。reasoning token 不单独成桶，记录在 `langfuse.observation.metadata.reasoning_tokens`。

如果希望 Langfuse 显示成本，请在 Langfuse 的 **Project Settings → Models** 中配置模型价格，Langfuse 会用品显的 token 用量推算；插件不会编造价格。

## 模型输入输出

- generation 的 input 是截至该次调用的完整对话（OpenAI 消息格式）：`system`/`user`/`developer`、带 `tool_calls` 的 assistant、带 `tool_call_id` 的 tool 消息。
- 根 observation 的 **input** 是本轮问题字符串，**output** 是最终可见回答，单轮评估可直接映射。
- generation 的 **output** 是 assistant 消息：无思考时 `content` 为字符串；有思考时 `content` 为 `reasoning`/`text` 的 typed parts；`tool_calls` 照常携带 JSON 参数。
- 超长对话按 120k 字符截断（优先丢弃最旧消息、保留 system），并标记 `input_truncated: true`。

## 环境要求

- DeepSeek Harness `0.2.x`
- Langfuse `>= 3.22`（已在 `4.88.0` 验证）

## 安装与配置

1. 在 DSH 中打开 **Plugins → Add plugin**，安装 `dsh-langfuse-otel`；bundle 会自动启用。
2. 在 **Plugins** 中打开该 bundle 的页面，填写：
   - **服务地址**：Langfuse Cloud 填 `https://cloud.langfuse.com`；自部署填你的地址，例如 `http://localhost:3000`。留空则使用 Langfuse Cloud。
   - **Public key / Secret key**：在 Langfuse 的 **Settings → API Keys** 创建；secret key 为只写字段，保存后不会回传到浏览器。
   - **环境**：例如 `development`。
   - **启用轨迹上报**：总开关。
3. 保存即可。新回合会出现在 Langfuse 的 **Tracing** 中，无需重启，也无需编辑环境变量文件。

配置通过 DSH 的配置编辑器写入当前 profile，保存后即时生效。

### 无头 / SDK / CI（没有界面）

没有设置界面时同样可用。先用 `dsh` CLI 安装并选中插件，再通过环境变量提供连接信息：

```sh
dsh plugin --profile headless add dsh-langfuse-otel

export LANGFUSE_BASE_URL=http://localhost:3000   # 或 LANGFUSE_HOST；Langfuse Cloud 可不填
export LANGFUSE_PUBLIC_KEY=pk-lf-...
export LANGFUSE_SECRET_KEY=sk-lf-...
export LANGFUSE_TRACING_ENVIRONMENT=development  # 可选，默认 development

dsh --profile headless "run the tests"
```

变量由运行中的进程读取，Docker、CI、systemd、SDK 宿主都按同一方式工作：

```sh
docker run --rm \
  -e LANGFUSE_BASE_URL=http://langfuse:3000 \
  -e LANGFUSE_PUBLIC_KEY=pk-lf-... \
  -e LANGFUSE_SECRET_KEY=sk-lf-... \
  your-dsh-image --profile headless "run the tests"
```

如果不想用环境变量，可以把 [`examples/headless.patch.yml`](examples/headless.patch.yml) 里的覆盖项合并到 `$DSH_HOME/profiles/headless/cordis.patch.yml`，或在单次运行时用 `--patch` 传入：

```sh
dsh --profile headless --patch ./examples/headless.patch.yml "run the tests"
```

优先级：profile 配置（设置页或 patch） > `LANGFUSE_*` 环境变量 > 默认值。插件不会自行读取 `.env` 文件；请通过 shell 导出变量，或把值写进 profile patch。

## 验证

打开 Langfuse → **Tracing**：每个 DSH 回合是一条带 `dsh` 标签的 trace，按 DSH session 归组，根节点为 `invoke-agent`。打开 generation 可查看模型、参数、token 用量和首 token 耗时。

本地契约测试：

```sh
node test/run.mjs            # 离线映射断言
node test/run.mjs --live     # 额外向 Langfuse 发送一条合成 trace
```

`--live` 从 `LANGFUSE_*` 环境变量读取凭据，缺失时自动跳过。

## 已知限制

- 回合未结束（例如中途退出应用）时，只在 session 销毁或插件卸载时补发。
- 只采集实时回合：插件挂载前的历史不会回填，reload 前已开始的回合不会记录。
- 超长会话的 generation input 会丢弃最旧消息。
- 子代理会话单独成 trace，父会话与委托深度写入 trace metadata。
- 内容会发送到配置的 Langfuse 服务；关闭“启用轨迹上报”即可停止。

## 许可证

[MIT](LICENSE)
