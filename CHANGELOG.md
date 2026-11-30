# Changelog

## 0.4.0 — 2026-11-30

Choose each field's shape from its actual consumer.

- Trace name is a human-facing title from the turn question (whitespace
  collapsed, 100 characters, fallback `dsh-turn`) instead of a constant.
  Observation names stay stable for evaluators and dashboards.
- The root `invoke-agent` input is the turn question as a string: human user
  messages joined with blank lines, falling back to the first `goal`,
  `schedule`, or `agent-message` message. Injected context never becomes the
  question. `user_message_count`, `user_question_source`, and
  `user_question_truncated` record provenance; root output stays the final
  visible answer.
- Generation reasoning is a typed `reasoning` content part rendered by
  Langfuse as a thinking block (`reasoning` part plus `text` part), replacing
  the ad-hoc `reasoning_content` field. Text-only outputs remain plain
  assistant messages.


## 0.3.0 — 2026-11-30

Standardize every reported field against Langfuse's OTLP contract, the
OpenTelemetry GenAI semantic conventions, and the OpenAI Chat Completions
message schema.

- Names are stable and low-cardinality: trace `dsh-turn`, root `invoke-agent`,
  generation `generate-response`, tool observation = tool name. The user prompt
  moves to the root input instead of the trace name.
- Root input carries only human user messages as `{role, content}`; injected
  context is summarized in `langfuse.trace.metadata.input_sources`.
- Generation output uses the OpenAI assistant message plus the DeepSeek
  `reasoning_content` field instead of a custom `reasoning` key.
- Add OTel GenAI attributes: `gen_ai.operation.name`, `gen_ai.agent.name`,
  `gen_ai.provider.name`, request parameters, total/cache token counts,
  `gen_ai.conversation.id`, and the `gen_ai.tool.*` family, plus `user.id`.
- Generation spans use the OTel `CLIENT` kind; failed tool spans set
  `error.type`.


## 0.2.1 — 2026-11-30

- Add a headless/SDK path: `dsh plugin --profile headless add dsh-langfuse-otel`
  selects the bundle, and the connection comes from `LANGFUSE_PUBLIC_KEY`,
  `LANGFUSE_SECRET_KEY`, and `LANGFUSE_BASE_URL` / `LANGFUSE_HOST` in the launch
  environment, or from a profile patch overlay
  (`examples/headless.patch.yml`).
- Honor `LANGFUSE_TRACING_ENVIRONMENT` and print environment-specific startup
  hints, so a process without a settings UI is told to export variables instead
  of opening a page that does not exist.


## 0.2.0 — 2026-11-30

- Configure Langfuse from the bundle's page in **Plugins**: base URL, public
  key, write-only secret key, environment, and the export switch are edited
  through DSH's configuration editor and apply without a restart.
- Remove the environment-file convention and every local default: the package
  no longer assumes `localhost:3000`, a home-directory credential file, or a
  personal npm scope. Langfuse Cloud is the fallback base URL; headless
  deployments can use the standard `LANGFUSE_*` environment variables.
- Rename the package to `dsh-langfuse-otel` and split the DSH-independent
  mapping/transport code into `core.js` so the contract test runs on plain
  Node.js and CI.

## 0.1.0 — 2026-11-29

Initial public release.

- Report each DSH turn as one Langfuse trace: `agent-turn` root, one
  `generate-response` generation per model call, and one `tool` observation per
  tool call, as siblings of the generation that requested them.
- Propagate `langfuse.session.id`, `langfuse.user.id`, trace name, tags,
  release, environment, and version to every span.
- Report mutually exclusive token buckets in
  `langfuse.observation.usage_details` with a summed total, plus time to first
  token through `langfuse.observation.completion_start_time`. No price or cost
  is calculated.
- Send OpenAI-format conversation input (system/user/developer/assistant with
  `tool_calls`/tool results) and assistant output with reasoning and tool calls.
