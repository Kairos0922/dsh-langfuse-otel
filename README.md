# dsh-langfuse-otel

[![CI](https://github.com/Kairos0922/dsh-langfuse-otel/actions/workflows/ci.yml/badge.svg)](https://github.com/Kairos0922/dsh-langfuse-otel/actions/workflows/ci.yml)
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
| **User** | OS user name | `langfuse.user.id` on every span |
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
- Long conversations are capped at 120k characters (oldest messages dropped, system prompt kept); the generation then records `input_truncated: true`.

## Requirements

- DeepSeek Harness `0.2.x` (desktop, web, or headless profile with the Plugins page).
- Langfuse `>= 3.22` with an OTLP endpoint; verified against `4.88.0`.

## Install and configure

1. In DSH, open **Plugins → Add plugin** and install `dsh-langfuse-otel`. The bundle is enabled automatically.
2. Open the bundle's page in **Plugins** and fill in the connection:
   - **Base URL** — `https://cloud.langfuse.com` for Langfuse Cloud, or your self-hosted origin such as `http://localhost:3000`. Leave empty to use Langfuse Cloud.
   - **Public key** / **Secret key** — create them in Langfuse under **Settings → API Keys**. The secret key is write-only and is redacted from the browser after saving.
   - **Environment** — a Langfuse environment name such as `development`.
   - **Export traces** — turn reporting on or off.
3. Save. New turns appear in Langfuse under **Tracing**; no restart or environment file is needed.

The page writes through DSH's configuration editor, so values live in the current profile and apply without reloading the plugin.

### Headless, SDK, and CI (no browser)

The plugin works without a settings UI. Install and select it once with the `dsh` CLI, then supply the connection through the environment:

```sh
dsh plugin --profile headless add dsh-langfuse-otel

export LANGFUSE_BASE_URL=http://localhost:3000   # or LANGFUSE_HOST; omit for Langfuse Cloud
export LANGFUSE_PUBLIC_KEY=pk-lf-...
export LANGFUSE_SECRET_KEY=sk-lf-...
export LANGFUSE_TRACING_ENVIRONMENT=development  # optional, defaults to development

dsh --profile headless "run the tests"
```

The variables are read from the running process, so Docker, CI, systemd, and SDK hosts use the same contract:

```sh
docker run --rm \
  -e LANGFUSE_BASE_URL=http://langfuse:3000 \
  -e LANGFUSE_PUBLIC_KEY=pk-lf-... \
  -e LANGFUSE_SECRET_KEY=sk-lf-... \
  your-dsh-image --profile headless "run the tests"
```

For a persistent configuration instead of environment variables, append the override in [`examples/headless.patch.yml`](examples/headless.patch.yml) to `$DSH_HOME/profiles/headless/cordis.patch.yml`, or apply it to a single run with `--patch`:

```sh
dsh --profile headless --patch ./examples/headless.patch.yml "run the tests"
```

Precedence: profile configuration (settings page or patch) > `LANGFUSE_*` environment > defaults. The plugin does not read `.env` files of its own; export the variables or put the values in the profile patch.

## Verify

Open Langfuse → **Tracing**. A DSH turn appears as a trace tagged `dsh`, grouped under its DSH session, with `agent-turn` as the root. Open a generation to see the model, parameters, token usage, and time to first token.

To run the contract test locally:

```sh
node test/run.mjs            # offline mapping assertions
node test/run.mjs --live     # also posts a synthetic trace to Langfuse
```

`--live` reads `LANGFUSE_*` from the environment and skips when they are absent.

## Limitations

- A turn that never ends (for example the app quits mid-turn) exports only when the session is disposed or the plugin unloads.
- Only live turns are exported: history written before the plugin was mounted is not backfilled, and a turn opened before a reload finishes untraced.
- Generation input is capped; very long sessions drop the oldest messages.
- Subagent sessions are exported as their own traces; `parent_session` and `delegation_depth` are recorded in trace metadata.
- Content is sent to the configured Langfuse server; turn off **Export traces** to stop it.

## Development

The Host half (`index.js`) declares the editable connection fields and imports the pure mapping/transport code in `core.js`, which has no DSH dependencies and is exercised by the contract test. The browser half (`client.js`) registers the Plugins page and needs no build step. During development, install the checkout as a linked bundle and reload it after edits.

## License

[MIT](LICENSE)
