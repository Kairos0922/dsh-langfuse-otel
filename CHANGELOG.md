# Changelog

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
- Read credentials from config, `LANGFUSE_*` environment variables, or a local
  env file (`~/.dsh/langfuse.env` by default); the package ships no secrets.
