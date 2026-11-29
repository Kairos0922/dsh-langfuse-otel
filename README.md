# dsh-langfuse

[![CI](https://github.com/Kairos0922/dsh-langfuse/actions/workflows/ci.yml/badge.svg)](https://github.com/Kairos0922/dsh-langfuse/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Langfuse traces for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) — one trace per agent turn, with sessions, users, latency, and token usage, reported over Langfuse's OTLP endpoint with its documented attributes.

[中文说明](README.zh.md)

## Why this plugin exists

Langfuse 4.x ingests traces over OTLP (`POST /api/public/otel/v1/traces`) and has no OTLP logs endpoint. DSH's built-in session telemetry exports OTLP **logs** and only after explicit feedback, so it cannot feed Langfuse directly. This plugin subscribes to DSH's `session/event` feed and maps the durable turn, step, and tool-call records onto Langfuse's trace model.

## What you get

| Langfuse concept | DSH source | Reported as |
|---|---|---|
| **Trace** | one turn (`turn/start` … `turn/end`) | root observation of type `agent` (`agent-turn`), input = user messages, output = final answer, tagged `dsh` (plus `subagent`) |
| **Session** | DSH Session id | `langfuse.session.id` on every span, so the Sessions view groups a conversation's turns |
| **User** | OS user name by default (`userId` config) | `langfuse.user.id` on every span |
| **Performance** | durable event timestamps | span start/end (latency) and `langfuse.observation.completion_start_time` (time to first token) |
| **Tokens** | provider `TokenUsage` | `langfuse.observation.usage_details` with mutually exclusive buckets and a summed `total` |

Every span repeats the trace-level attributes Langfuse aggregates on: session id, user id, trace name, tags, release, environment, and version.

## Trace shape

```
agent-turn            (agent)      one turn
├── generate-response (generation) one model call: model, parameters, token usage, TTFT
├── read              (tool)       a tool call, sibling of the generation that requested it
├── generate-response (generation)
└── edit              (tool)
```

Observation names are stable and low-cardinality (`agent-turn`, `generate-response`, and the tool name), so dashboards and evaluators keep matching across turns; turn and step numbers live in observation metadata.

## Token usage, not price

This plugin reports **token counts only**. It does not compute or send USD cost. On each generation:

- `usage_details` uses Langfuse's mutually exclusive buckets: `input` (uncached), `output` (already includes reasoning tokens), optional `cache_read_input_tokens` and `cache_creation_input_tokens`, and `total` as the sum of the buckets.
- Reasoning tokens are not sent as a separate bucket (that would double-count output); they are recorded in `langfuse.observation.metadata.reasoning_tokens`.
- If you want cost in Langfuse, add a model price definition under **Project Settings → Models**; Langfuse then prices the reported usage. This plugin never invents a price.

## Model input and output

- A generation's **input** is the model-visible conversation up to that call in OpenAI message format: `system`/`user`/`developer` messages, assistant messages with `tool_calls`, and `tool` messages with `tool_call_id`. Repeating history across generations is what makes Langfuse's session view connect turns.
- A generation's **output** is an assistant message with the visible text, reasoning under `reasoning`, and `tool_calls` with JSON-encoded arguments.
- Long conversations are capped by `maxInputChars` (oldest messages dropped, system prompt kept); the generation then records `input_truncated: true`.

## Requirements

- DeepSeek Harness `0.2.x` (desktop, web, or headless profile with HMR/profile support).
- Langfuse `>= 3.22` with an OTLP endpoint; verified against `4.88.0`.

## Install

In DSH, open **Plugins → Add plugin** and install `@kairos0922/dsh-langfuse` (or point it at a local checkout during development). The bundle inserts the `langfuse-trace` host row and enables itself. Changes apply immediately with HMR, otherwise after a restart.

## Credentials

The package never contains keys. Provide a Langfuse project's public and secret key in one of these ways, in order of precedence:

1. The row's `publicKey` / `secretKey` config (for example in your profile patch).
2. `LANGFUSE_PUBLIC_KEY` / `LANGFUSE_SECRET_KEY` environment variables (plus `LANGFUSE_BASE_URL`).
3. A local env file, by default `~/.dsh/langfuse.env` (override with `envFile`):

```sh
LANGFUSE_BASE_URL=http://localhost:3000
LANGFUSE_PUBLIC_KEY=pk-lf-...
LANGFUSE_SECRET_KEY=sk-lf-...
```

`chmod 600 ~/.dsh/langfuse.env` keeps the file private. Missing keys disable export with one warning; nothing is sent and the rest of DSH keeps running.

## Configuration

Defaults live in the bundle's `cordis.patch.yml`; user overrides belong in the profile patch.

| Field | Default | Meaning |
|---|---|---|
| `enabled` | `true` | `false` mounts no transport and sends nothing |
| `baseUrl` | `LANGFUSE_BASE_URL` or `http://localhost:3000` | Langfuse origin, without `/api/public` |
| `otlpUrl` | derived | Full OTLP traces URL override |
| `publicKey` / `secretKey` | env vars / env file | Project keys, sent as HTTP basic auth |
| `envFile` | `~/.dsh/langfuse.env` | Local `KEY=VALUE` credential file |
| `userId` | OS user name | `langfuse.user.id` on every span |
| `tags` | `[dsh]` | Trace tags; `subagent` is added for subagent sessions |
| `environment` | `development` | `langfuse.environment`; must match `^(?!langfuse)[a-z0-9-_]+$` (≤ 40 chars) |
| `release` | running DSH version | `langfuse.release` |
| `version` | running DSH version | `langfuse.version` |
| `maxFieldChars` | `20000` | Per-field cap for captured prompts, arguments, and results |
| `maxInputChars` | `120000` | Cap on one generation's serialized conversation input |
| `timeoutMs` | `10000` | Per-request timeout |
| `debug` | `false` | Log each exported batch |

Each turn is buffered in memory and sent when the turn ends, with up to two retries on network errors and 5xx responses.

## Verify

Open Langfuse → **Tracing**. A DSH turn appears as a trace tagged `dsh`, grouped under its DSH session, with `agent-turn` as the root. Open a generation to see the model, parameters, token usage, and time to first token.

To run the contract test locally:

```sh
node test/run.mjs            # offline mapping assertions
node test/run.mjs --live     # also posts a synthetic trace to Langfuse
```

`--live` uses the same credential sources as the plugin.

## Limitations

- A turn that never ends (for example the app quits mid-turn) exports only when the session is disposed or the plugin unloads.
- Only live turns are exported: history written before the plugin was mounted is not backfilled, and a turn opened before a reload finishes untraced.
- Generation input is capped; very long sessions drop the oldest messages.
- Subagent sessions are exported as their own traces; `parent_session` and `delegation_depth` are recorded in trace metadata.
- Content is sent to the configured Langfuse server; set `enabled: false` to stop it, and use `maxFieldChars` to bound captured text.

## Development

The package is a plain ESM Host plugin with no runtime dependencies. Run the mapping test with any Node.js 20+ (or the DSH runtime). During development, install the checkout as a linked bundle in a DSH profile and reload the bundle after edits.

## License

[MIT](LICENSE)
