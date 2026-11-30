/**
 * dsh-langfuse-otel — export DSH agent turns to Langfuse as OpenTelemetry traces.
 *
 * Reporting contract (Langfuse 4.x, OTLP trace ingestion):
 *   turn        -> one trace (root observation, type "agent")
 *   step        -> one generation observation (model, parameters, token usage)
 *   tool call   -> one tool observation, a sibling of the generation that asked for it
 *
 * Every span carries the trace-level attributes Langfuse needs to aggregate
 * without loss: session id, user id, trace name, tags, release, environment,
 * and version. Generations carry `langfuse.observation.usage_details` as a JSON
 * string with mutually exclusive token buckets, plus
 * `langfuse.observation.completion_start_time` for time to first token.
 * Langfuse can price these tokens with its own model definitions; this plugin
 * reports usage only and never invents a price.
 *
 * Connection settings are volatile Config fields, edited from the bundle's page
 * in Plugins or supplied by the standard LANGFUSE_* environment variables, so a
 * headless deployment needs no file of its own.
 *
 * @module dsh-langfuse-otel/core
 */

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { userInfo } from 'node:os'

const PKG_NAME = 'dsh-langfuse-otel'
const PKG_VERSION = '0.4.0'

/** Langfuse Cloud is the default endpoint; self-hosted deployments enter their own origin. */
const CLOUD_BASE_URL = 'https://cloud.langfuse.com'
const DEFAULT_ENVIRONMENT = 'development'

const MAX_FIELD_CHARS = 20_000
const MAX_INPUT_CHARS = 120_000
const REQUEST_TIMEOUT_MS = 10_000
const MAX_QUEUE_BATCHES = 200
const MAX_HISTORY_MESSAGES = 400
const MAX_TOOL_ARGUMENT_CHARS = 4_000
const MAX_TRACE_NAME_CHARS = 100

const RETRY_DELAYS_MS = [400, 1_200]

/** Span status codes from the OTLP protocol. */
const STATUS_OK = 1
const STATUS_ERROR = 2

/** ------------------------------------------------------------------ *
 * Small helpers
 * ------------------------------------------------------------------ */

/** Collapse whitespace and bound a human-facing title. */
function clipLabel(text, limit = MAX_TRACE_NAME_CHARS) {
  const collapsed = String(text).replace(/\s+/g, ' ').trim()
  return collapsed.length <= limit ? collapsed : `${collapsed.slice(0, limit - 1)}…`
}

/** Bound a captured payload, appending a truncation notice. */
function clipText(text, limit) {
  const value = String(text)
  if (value.length <= limit) return value
  return `${value.slice(0, limit)}\n…[truncated ${value.length - limit} chars]`
}

/** Keep a JSON value when it fits the bound; otherwise fall back to clipped text. */
function boundedValue(value, limit) {
  try {
    const encoded = JSON.stringify(value)
    if (typeof encoded === 'string' && encoded.length > limit) return clipText(encoded, limit)
  } catch {
    return '[unserializable value]'
  }
  return value
}

/** Epoch milliseconds as OTLP nanoseconds (string, to stay exact). */
function toNanos(ms) {
  return (BigInt(Math.round(Number(ms))) * 1_000_000n).toString()
}

/** ISO-8601 timestamp. */
function toIso(ms) {
  return new Date(ms).toISOString()
}

/** Deterministic hexadecimal digest; Langfuse observation ids mirror span ids. */
function digest(parts, length) {
  return createHash('sha256').update(parts.join(':')).digest('hex').slice(0, length)
}

function traceIdFor(sessionId, turn) {
  return digest(['langfuse', 'trace', String(sessionId), String(turn)], 32)
}

function spanIdFor(sessionId, turn, kind, index) {
  return digest(['langfuse', 'span', String(sessionId), String(turn), kind, String(index)], 16)
}

/** Langfuse session ids must be printable ASCII under 200 characters. */
function sessionAttribute(sessionId) {
  const value = String(sessionId)
  if (value.length === 0 || value.length > 200) return undefined
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code > 0x7e) return undefined
  }
  return value
}

function stringAttr(key, value) {
  if (value === undefined || value === null || value === '') return undefined
  return { key, value: { stringValue: String(value) } }
}

function intAttr(key, value) {
  if (value === undefined || value === null) return undefined
  const number = Number(value)
  if (!Number.isFinite(number)) return undefined
  return { key, value: { intValue: String(Math.trunc(number)) } }
}

function doubleAttr(key, value) {
  if (value === undefined || value === null) return undefined
  const number = Number(value)
  if (!Number.isFinite(number)) return undefined
  return { key, value: { doubleValue: number } }
}

function jsonAttr(key, value) {
  if (value === undefined) return undefined
  let encoded
  try {
    encoded = JSON.stringify(value)
  } catch {
    return undefined
  }
  if (encoded === undefined) return undefined
  return { key, value: { stringValue: encoded } }
}

function stringArrayAttr(key, values) {
  if (!Array.isArray(values) || values.length === 0) return undefined
  return { key, value: { arrayValue: { values: values.map(item => ({ stringValue: String(item) })) } } }
}

/** Drop undefined attributes so the OTLP payload stays small. */
function attributes(entries) {
  return entries.filter(entry => entry !== undefined)
}

/** ------------------------------------------------------------------ *
 * Message projection
 * ------------------------------------------------------------------ */

/** Concatenate one content-block list to text, optionally selecting block types. */
function blocksToText(content, maxChars, types) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (types !== undefined && !types.includes(block?.type)) continue
    switch (block?.type) {
      case 'text': parts.push(block.text ?? ''); break
      case 'reasoning': parts.push(block.text ?? ''); break
      case 'image': parts.push('[image]'); break
      case 'file': parts.push('[file]'); break
      case 'tool-call': parts.push(`[tool-call ${block.name ?? ''} ${block.arguments ?? ''}]`); break
      case 'tool-addition': parts.push(`[tool-addition ${block.toolName ?? ''}]`); break
      case 'tool-removal': parts.push(`[tool-removal ${block.toolName ?? ''}]`); break
      default: parts.push(`[${block?.type ?? 'unknown'}]`)
    }
  }
  return clipText(parts.join('\n').trim(), maxChars)
}

/** OpenAI-format tool calls carried by one assistant message. */
function toolCallsOf(content, maxChars) {
  if (!Array.isArray(content)) return []
  const calls = []
  for (const block of content) {
    if (block?.type === 'tool-call') {
      calls.push({
        id: String(block.id ?? ''),
        name: String(block.name ?? 'tool'),
        arguments: clipText(block.arguments ?? '', Math.min(maxChars, MAX_TOOL_ARGUMENT_CHARS)),
      })
    }
  }
  return calls
}

/** A rolling-history entry kept for the next generation's input. */
function historyEntry(role, content, options = {}) {
  const entry = { role, content: clipText(content, options.maxChars ?? MAX_FIELD_CHARS) }
  if (options.toolCalls?.length) entry.toolCalls = options.toolCalls
  if (options.toolCallId !== undefined) entry.toolCallId = String(options.toolCallId)
  return entry
}

/** Convert rolling-history entries to the OpenAI-style messages Langfuse renders. */
function toConversation(entries) {
  const messages = entries.map((entry) => {
    if (entry.role === 'assistant') {
      const message = { role: 'assistant', content: entry.content }
      if (entry.toolCalls?.length) {
        message.tool_calls = entry.toolCalls.map(call => ({
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: call.arguments },
        }))
      }
      return message
    }
    if (entry.role === 'tool') {
      return {
        role: 'tool',
        content: entry.content,
        ...(entry.toolCallId === undefined ? {} : { tool_call_id: entry.toolCallId }),
      }
    }
    return { role: entry.role, content: entry.content }
  })

  // Cap the serialized conversation; drop the oldest turns and keep the system prompt.
  let serialized = JSON.stringify(messages)
  let dropped = 0
  while (serialized.length > MAX_INPUT_CHARS && messages.length > 1) {
    const removable = messages[0]?.role === 'system' && messages.length > 1 ? 1 : 0
    messages.splice(removable, 1)
    dropped += 1
    serialized = JSON.stringify(messages)
  }
  return { messages, dropped }
}

/** ------------------------------------------------------------------ *
 * Usage
 * ------------------------------------------------------------------ */

/**
 * Mutually exclusive usage buckets, as Langfuse requires: `input` excludes
 * cache reads/writes, `output` already contains reasoning tokens, and `total`
 * is the sum of the buckets rather than a bucket itself.
 */
function usageDetails(usage) {
  if (usage === undefined || usage === null) return undefined
  const details = {}
  const input = Number(usage.inputTokens ?? 0)
  const output = Number(usage.outputTokens ?? 0)
  const cacheRead = Number(usage.cacheReadTokens ?? 0)
  const cacheWrite = Number(usage.cacheWriteTokens ?? 0)
  if (Number.isFinite(input) && input > 0) details.input = input
  if (Number.isFinite(output) && output > 0) details.output = output
  if (Number.isFinite(cacheRead) && cacheRead > 0) details.cache_read_input_tokens = cacheRead
  if (Number.isFinite(cacheWrite) && cacheWrite > 0) details.cache_creation_input_tokens = cacheWrite
  if (Object.keys(details).length === 0) return undefined
  details.total = (details.input ?? 0) + (details.output ?? 0)
    + (details.cache_read_input_tokens ?? 0) + (details.cache_creation_input_tokens ?? 0)
  return details
}

/** Sampling parameters reported by the request header. */
function modelParameters(config) {
  if (config === undefined) return undefined
  const params = {
    temperature: config.temperature,
    maxTokens: config.maxTokens,
    reasoningEffort: config.reasoningEffort,
    stop: config.stop,
  }
  const filtered = {}
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) filtered[key] = value
  }
  return Object.keys(filtered).length > 0 ? filtered : undefined
}

/** First chunk timestamp of the durable assistant stream, when recorded. */
function completionStartTime(stream) {
  if (!Array.isArray(stream) || stream.length === 0) return undefined
  let first
  for (const record of stream) {
    const time = record?.time0 ?? record?.time
    if (typeof time === 'number' && (first === undefined || time < first)) first = time
  }
  return first
}

/** ------------------------------------------------------------------ *
 * Turn accumulation
 * ------------------------------------------------------------------ */

function createTurn(sessionId, turn, startTime) {
  const traceId = traceIdFor(sessionId, turn)
  return {
    sessionId,
    traceId,
    rootSpanId: spanIdFor(sessionId, turn, 'root', 0),
    turn,
    startTime,
    endTime: undefined,
    userMessages: [],
    steps: new Map(),
    currentStep: undefined,
    lastEventTime: startTime,
    reason: undefined,
  }
}

function stepOf(turn, index, startTime) {
  let step = turn.steps.get(index)
  if (step === undefined) {
    step = {
      index,
      startTime,
      endTime: undefined,
      header: undefined,
      generation: undefined,
      toolCalls: new Map(),
      generationSpanId: spanIdFor(turn.sessionId, turn.turn, 'step', index),
    }
    turn.steps.set(index, step)
  }
  return step
}

/** ------------------------------------------------------------------ *
 * Span construction
 * ------------------------------------------------------------------ */

/** Trace-level attributes repeated on every span, as Langfuse recommends. */
function commonAttrs(ctx) {
  return attributes([
    stringAttr('langfuse.session.id', ctx.sessionId),
    stringAttr('gen_ai.conversation.id', ctx.sessionId),
    stringAttr('langfuse.user.id', ctx.userId),
    stringAttr('user.id', ctx.userId),
    stringAttr('langfuse.trace.name', ctx.traceName),
    stringArrayAttr('langfuse.trace.tags', ctx.tags),
    stringAttr('langfuse.release', ctx.release),
    stringAttr('langfuse.environment', ctx.environment),
    stringAttr('langfuse.version', ctx.version),
  ])
}

/** Build every OTLP span for one completed turn. */
function buildTurnSpans(turn, meta) {
  const common = commonAttrs(meta)
  const spans = []
  const stepList = [...turn.steps.values()].sort((a, b) => a.index - b.index)
  const lastStep = stepList[stepList.length - 1]
  const rootOutput = lastStep?.generation?.text !== undefined && lastStep.generation.text !== ''
    ? lastStep.generation.text
    : undefined

  const reason = turn.reason
  let rootLevel
  let rootStatusMessage
  let rootStatus = { code: STATUS_OK }
  if (reason?.kind === 'error') {
    rootLevel = 'ERROR'
    rootStatusMessage = reason.error?.message ?? reason.error?.code ?? 'turn failed'
    rootStatus = { code: STATUS_ERROR, message: rootStatusMessage }
  } else if (reason?.kind === 'aborted') {
    rootLevel = 'WARNING'
    rootStatusMessage = reason.reason?.kind ?? 'aborted'
  } else if (reason?.kind === 'blocked') {
    rootLevel = 'WARNING'
    rootStatusMessage = 'blocked'
  } else if (reason?.kind === 'max-tokens') {
    rootLevel = 'WARNING'
    rootStatusMessage = 'reached max tokens'
  }

  const rootEnd = turn.endTime ?? turn.lastEventTime
  const rootInput = meta.questionText
  const inputSources = [...new Set(turn.userMessages
    .map(item => item.sourceKind)
    .filter(kind => kind !== undefined && kind !== 'user'))]

  spans.push({
    traceId: turn.traceId,
    spanId: turn.rootSpanId,
    name: 'invoke-agent',
    kind: 1,
    startTimeUnixNano: toNanos(turn.startTime),
    endTimeUnixNano: toNanos(Math.max(rootEnd, turn.startTime)),
    status: rootStatus,
    attributes: attributes([
      ...common,
      stringAttr('langfuse.observation.type', 'agent'),
      stringAttr('gen_ai.operation.name', 'invoke_agent'),
      stringAttr('gen_ai.agent.name', 'deepseek-harness'),
      jsonAttr('langfuse.observation.input', rootInput),
      ...(rootOutput === undefined
        ? []
        : [{ key: 'langfuse.observation.output', value: { stringValue: rootOutput } }]),
      stringAttr('langfuse.observation.level', rootLevel),
      stringAttr('langfuse.observation.status_message', rootStatusMessage),
      stringAttr('langfuse.trace.metadata.cwd', meta.cwd),
      stringAttr('langfuse.trace.metadata.agent_preset', meta.agentPreset),
      stringAttr('langfuse.trace.metadata.parent_session', meta.parentSession),
      intAttr('langfuse.trace.metadata.delegation_depth', meta.delegationDepth),
      stringAttr('langfuse.trace.metadata.turn', turn.turn),
      stringAttr('langfuse.trace.metadata.steps', stepList.length),
      stringAttr('langfuse.trace.metadata.stop_reason', reason?.kind),
      stringAttr('langfuse.trace.metadata.source', 'dsh'),
      ...(inputSources.length === 0
        ? []
        : [jsonAttr('langfuse.trace.metadata.input_sources', inputSources)]),
      intAttr('langfuse.observation.metadata.user_message_count', meta.questionMessageCount),
      stringAttr('langfuse.observation.metadata.user_question_source', meta.questionSource),
      ...(meta.questionTruncated === true
        ? [{ key: 'langfuse.observation.metadata.user_question_truncated', value: { boolValue: true } }]
        : []),
      ...(meta.dshVersion === undefined ? [] : [stringAttr('langfuse.trace.metadata.dsh_version', meta.dshVersion)]),
    ]),
  })

  for (const step of stepList) {
    const header = step.header
    const generation = step.generation
    const start = generation?.startTime ?? step.startTime
    const end = generation?.endTime ?? step.endTime ?? turn.endTime ?? turn.lastEventTime
    const model = header?.config?.model ?? generation?.model
    const provider = header?.config?.provider ?? generation?.provider
    const interrupted = generation?.interrupted === true
    const statusMessage = generation?.statusMessage
    const level = statusMessage !== undefined ? 'ERROR' : interrupted ? 'WARNING' : undefined
    const usage = generation?.usageDetails
    const rawUsage = generation?.rawUsage
    const inputTokens = (rawUsage?.inputTokens ?? 0) + (rawUsage?.cacheReadTokens ?? 0) + (rawUsage?.cacheWriteTokens ?? 0)
    const headerConfig = header?.config

    spans.push({
      traceId: turn.traceId,
      spanId: step.generationSpanId,
      parentSpanId: turn.rootSpanId,
      name: 'generate-response',
      kind: 2,
      startTimeUnixNano: toNanos(start),
      endTimeUnixNano: toNanos(Math.max(end, start)),
      status: statusMessage !== undefined ? { code: STATUS_ERROR, message: statusMessage } : { code: STATUS_OK },
      attributes: attributes([
        ...common,
        stringAttr('langfuse.observation.type', 'generation'),
        stringAttr('gen_ai.operation.name', 'chat'),
        stringAttr('gen_ai.provider.name', provider),
        stringAttr('gen_ai.system', provider),
        stringAttr('langfuse.observation.model.name', model),
        stringAttr('gen_ai.request.model', model),
        ...(model === undefined ? [] : [{ key: 'gen_ai.response.model', value: { stringValue: String(model) } }]),
        doubleAttr('gen_ai.request.temperature', headerConfig?.temperature),
        intAttr('gen_ai.request.max_tokens', headerConfig?.maxTokens),
        stringAttr('gen_ai.request.reasoning_effort', headerConfig?.reasoningEffort),
        stringArrayAttr('gen_ai.request.stop_sequences', headerConfig?.stop),
        intAttr('gen_ai.usage.input_tokens', inputTokens > 0 ? inputTokens : undefined),
        intAttr('gen_ai.usage.output_tokens', rawUsage?.outputTokens),
        intAttr('gen_ai.usage.cache_read.input_tokens', rawUsage?.cacheReadTokens),
        intAttr('gen_ai.usage.cache_write.input_tokens', rawUsage?.cacheWriteTokens),
        jsonAttr('langfuse.observation.model.parameters', modelParameters(header?.config)),
        jsonAttr('langfuse.observation.usage_details', usage),
        jsonAttr('langfuse.observation.input', generation?.input),
        jsonAttr('langfuse.observation.output', generation?.output),
        stringAttr('langfuse.observation.completion_start_time', generation?.completionStartTime),
        stringAttr('langfuse.observation.level', level),
        stringAttr('langfuse.observation.status_message', statusMessage ?? (interrupted ? 'interrupted' : undefined)),
        stringAttr('langfuse.observation.metadata.turn', String(turn.turn)),
        stringAttr('langfuse.observation.metadata.step', String(step.index)),
        stringAttr('langfuse.observation.metadata.provider', provider),
        stringAttr('langfuse.observation.metadata.model', model),
        stringAttr('langfuse.observation.metadata.input_mode', 'conversation'),
        intAttr('langfuse.observation.metadata.history_messages', generation?.historyMessages),
        ...(generation?.inputTruncated === true
          ? [{ key: 'langfuse.observation.metadata.input_truncated', value: { boolValue: true } }]
          : []),
        intAttr('langfuse.observation.metadata.reasoning_tokens', generation?.reasoningTokens),
        intAttr('langfuse.observation.metadata.provider_total_tokens', generation?.providerTotalTokens),
        stringAttr('langfuse.observation.metadata.reasoning_effort', header?.config?.reasoningEffort),
      ]),
    })

    for (const tool of step.toolCalls.values()) {
      const toolStart = tool.startTime
      const toolEnd = tool.endTime ?? turn.endTime ?? turn.lastEventTime
      spans.push({
        traceId: turn.traceId,
        spanId: tool.spanId,
        parentSpanId: turn.rootSpanId,
        name: tool.name,
        kind: 1,
        startTimeUnixNano: toNanos(toolStart),
        endTimeUnixNano: toNanos(Math.max(toolEnd, toolStart)),
        status: tool.errorMessage !== undefined
          ? { code: STATUS_ERROR, message: tool.errorMessage }
          : { code: STATUS_OK },
        attributes: attributes([
          ...common,
          stringAttr('langfuse.observation.type', 'tool'),
          stringAttr('gen_ai.operation.name', 'execute_tool'),
          stringAttr('gen_ai.agent.name', 'deepseek-harness'),
          stringAttr('gen_ai.tool.name', tool.name),
          stringAttr('gen_ai.tool.type', 'function'),
          stringAttr('gen_ai.tool.call.id', tool.callId),
          stringAttr('gen_ai.tool.call.arguments', tool.rawArguments),
          stringAttr('gen_ai.tool.call.result', tool.output),
          stringAttr('error.type', tool.errorMessage === undefined ? undefined : (tool.errorCode ?? 'tool_error')),
          jsonAttr('langfuse.observation.input', tool.input),
          ...(tool.output === undefined
            ? []
            : [{ key: 'langfuse.observation.output', value: { stringValue: tool.output } }]),
          stringAttr('langfuse.observation.level', tool.errorMessage !== undefined ? 'ERROR' : undefined),
          stringAttr('langfuse.observation.status_message', tool.errorMessage),
          stringAttr('langfuse.observation.metadata.tool_call_id', tool.callId),
          stringAttr('langfuse.observation.metadata.turn', String(turn.turn)),
          stringAttr('langfuse.observation.metadata.step', String(step.index)),
          stringAttr('langfuse.observation.metadata.tool_error_code', tool.errorCode),
        ]),
      })
    }
  }

  return spans
}

/** ------------------------------------------------------------------ *
 * Connection resolution
 * ------------------------------------------------------------------ */

/** Read one Config field, which may be a volatile reference. */
function field(config, key) {
  const value = config?.[key]
  if (value !== undefined && value !== null && typeof value.get === 'function') return value.get()
  return value
}

/** The non-empty trimmed string of one Config field or environment fallback. */
function setting(config, key, envNames) {
  const value = field(config, key)
  if (typeof value === 'string' && value.trim() !== '') return value.trim()
  for (const name of envNames) {
    const fromEnv = process.env[name]
    if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim()
  }
  return undefined
}

/** Resolve the current connection facts; values are read on every use so the settings page applies live. */
export function resolveConnection(config) {
  if (field(config, 'enabled') === false) return { ok: false, reason: 'disabled' }
  const publicKey = setting(config, 'publicKey', ['LANGFUSE_PUBLIC_KEY'])
  const secretKey = setting(config, 'secretKey', ['LANGFUSE_SECRET_KEY'])
  if (publicKey === undefined || secretKey === undefined) return { ok: false, reason: 'missing-keys' }
  const baseUrl = (setting(config, 'baseUrl', ['LANGFUSE_BASE_URL', 'LANGFUSE_HOST']) ?? CLOUD_BASE_URL)
    .replace(/\/+$/, '')
  let endpoint
  try {
    endpoint = new URL(`${baseUrl}/api/public/otel/v1/traces`)
  } catch {
    return { ok: false, reason: 'invalid-url' }
  }
  if (endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') return { ok: false, reason: 'invalid-url' }
  return {
    ok: true,
    baseUrl,
    endpoint: endpoint.toString(),
    authorization: `Basic ${Buffer.from(`${publicKey}:${secretKey}`).toString('base64')}`,
  }
}

/** Read the running DSH version from its installation manifest, when available. */
function readDshVersion() {
  const anchors = []
  if (typeof process.env.DSH_INSTALL_DIR === 'string' && process.env.DSH_INSTALL_DIR !== '') {
    anchors.push(process.env.DSH_INSTALL_DIR)
  }
  const packaged = ['app.asar', 'app'].map(bundle =>
    join(dirname(process.execPath), '..', 'Resources', bundle, 'dsh', 'node_modules', '@deepseek-ai', 'dsh'))
  anchors.push(...packaged)
  if (typeof process.resourcesPath === 'string' && process.resourcesPath !== '') {
    anchors.push(join(process.resourcesPath, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'))
  }
  for (const anchor of anchors) {
    try {
      const manifest = JSON.parse(readFileSync(join(anchor, 'package.json'), 'utf8'))
      if (manifest?.name === '@deepseek-ai/dsh' && typeof manifest.version === 'string') return manifest.version
    } catch {
      // Try the next anchor.
    }
  }
  return undefined
}

/** Build the live reporting settings read by capture and transport. */
export function createRuntime(config, hasSettings = false) {
  let userId
  try {
    userId = userInfo().username
  } catch {
    userId = undefined
  }
  const serviceVersion = readDshVersion()
  return {
    get enabled() {
      return field(config, 'enabled') !== false
    },
    get userId() {
      return userId
    },
    get environment() {
      return setting(config, 'environment', ['LANGFUSE_TRACING_ENVIRONMENT']) ?? DEFAULT_ENVIRONMENT
    },
    get release() {
      return serviceVersion
    },
    get version() {
      return serviceVersion
    },
    get serviceVersion() {
      return serviceVersion
    },
    get hasSettings() {
      return hasSettings
    },
    read: key => field(config, key),
    connection: () => resolveConnection(config),
  }
}

/** ------------------------------------------------------------------ *
 * OTLP transport
 * ------------------------------------------------------------------ */

export function createExporter(runtime, logger) {
  const queue = []
  let pumping = false
  let stopped = false
  let lastSkipReason

  function reportSkip(connection) {
    if (connection.reason === lastSkipReason) return
    lastSkipReason = connection.reason
    const hint = runtime.hasSettings
      ? 'set the connection in Plugins → Langfuse traces, or export LANGFUSE_PUBLIC_KEY / LANGFUSE_SECRET_KEY'
      : 'export LANGFUSE_PUBLIC_KEY / LANGFUSE_SECRET_KEY (and LANGFUSE_BASE_URL or LANGFUSE_HOST for a self-hosted Langfuse) in this process\'s environment'
    if (connection.reason === 'disabled') logger.info('langfuse: trace export is disabled')
    else if (connection.reason === 'missing-keys') logger.warn(`langfuse: trace export is waiting for API keys; ${hint}`)
    else logger.warn('langfuse: trace export is waiting for a valid Langfuse base URL (LANGFUSE_BASE_URL or LANGFUSE_HOST, or the settings page)')
  }

  async function sendOnce(connection, body) {
    const response = await fetch(connection.endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: connection.authorization,
        'x-langfuse-ingestion-version': '4',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      const error = new Error(`Langfuse OTLP rejected the batch: HTTP ${response.status} ${text.slice(0, 400)}`)
      error.retryable = response.status === 429 || response.status >= 500
      throw error
    }
    return response
  }

  async function send(connection, spans, attempt = 0) {
    const body = {
      resourceSpans: [
        {
          resource: {
            attributes: attributes([
              stringAttr('service.name', 'deepseek-harness'),
              stringAttr('service.version', runtime.serviceVersion),
              stringAttr('telemetry.sdk.name', PKG_NAME),
              stringAttr('telemetry.sdk.version', PKG_VERSION),
              stringAttr('deployment.environment.name', runtime.environment),
            ]),
          },
          scopeSpans: [
            {
              scope: { name: PKG_NAME, version: PKG_VERSION },
              spans,
            },
          ],
        },
      ],
    }
    try {
      await sendOnce(connection, body)
    } catch (error) {
      if (attempt < RETRY_DELAYS_MS.length && error.retryable !== false) {
        await new Promise(resolve => setTimeout(resolve, RETRY_DELAYS_MS[attempt]))
        return send(connection, spans, attempt + 1)
      }
      throw error
    }
  }

  async function pump() {
    if (pumping || stopped) return
    pumping = true
    try {
      while (queue.length > 0) {
        const spans = queue.shift()
        if (spans.length === 0) continue
        const connection = runtime.connection()
        if (!connection.ok) {
          reportSkip(connection)
          continue
        }
        lastSkipReason = undefined
        try {
          await send(connection, spans)
        } catch (error) {
          logger.warn(`langfuse: dropping a trace batch — ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    } finally {
      pumping = false
    }
  }

  return {
    enqueue(spans) {
      if (stopped || spans.length === 0) return
      queue.push(spans)
      if (queue.length > MAX_QUEUE_BATCHES) {
        queue.shift()
        logger.warn('langfuse: export queue full; dropping the oldest trace batch')
      }
      void pump()
    },
    drain() {
      return pump()
    },
    stop() {
      stopped = true
      queue.length = 0
    },
  }
}

/** ------------------------------------------------------------------ *
 * Capture: Session events -> turn buffers -> spans
 * ------------------------------------------------------------------ */

/**
 * Build a capture object that consumes live Session events.
 * @param runtime - live reporting settings.
 * @param sink - receives finished span batches.
 * @param logger - diagnostic sink.
 */
export function createCapture(runtime, sink, logger) {
  const sessions = new Map()
  let disposed = false

  function stateFor(session, now) {
    const header = session.header ?? {}
    const sessionId = String(header.id ?? session.id ?? 'unknown')
    let state = sessions.get(sessionId)
    if (state === undefined) {
      state = {
        sessionId,
        header,
        log: [],
        turn: undefined,
        lastEventTime: now,
        lastHeader: undefined,
      }
      sessions.set(sessionId, state)
    }
    state.lastEventTime = now
    return state
  }

  function appendHistory(state, entry) {
    state.log.push(entry)
    if (state.log.length > MAX_HISTORY_MESSAGES) {
      state.log.splice(0, state.log.length - MAX_HISTORY_MESSAGES)
    }
  }

  function startTurn(state, turnNumber, startTime) {
    if (state.turn !== undefined && state.turn.turn === turnNumber) return state.turn
    // A previous turn that never closed (crash/restart) is flushed best-effort.
    if (state.turn !== undefined) finishTurn(state, state.turn.turn, undefined)
    const turn = createTurn(state.sessionId, turnNumber, startTime)
    turn.lastEventTime = startTime
    state.turn = turn
    return turn
  }

  function ensureTurn(state, event) {
    const turnNumber = event.data?.turn
    if (typeof turnNumber !== 'number') return state.turn
    // Only capture turns whose opening event this process observed; a turn that
    // began before the plugin mounted would otherwise produce a partial trace.
    if (state.turn === undefined || state.turn.turn !== turnNumber) return undefined
    state.turn.lastEventTime = event.time
    return state.turn
  }

  function finishTurn(state, turnNumber, reason) {
    const turn = state.turn
    if (turn === undefined) return
    state.turn = undefined
    if (turnNumber !== undefined && turn.turn !== turnNumber) return
    if (turn.flushed === true) return
    turn.flushed = true
    turn.reason = reason
    turn.endTime = Math.max(turn.lastEventTime, turn.startTime)
    const humanMessages = turn.userMessages.filter(item => item.sourceKind === undefined || item.sourceKind === 'user')
    let questionMessages = humanMessages
    let questionSource = humanMessages.length > 0 ? 'user' : undefined
    if (humanMessages.length === 0) {
      for (const kind of ['goal', 'schedule', 'agent-message']) {
        const candidate = turn.userMessages.filter(item => item.sourceKind === kind)
        if (candidate.length > 0) {
          questionMessages = candidate
          questionSource = kind
          break
        }
      }
    }
    const joinedQuestion = questionMessages
      .map(item => item.text.trim())
      .filter(text => text !== '')
      .join('\n\n')
    const questionText = joinedQuestion === '' ? undefined : clipText(joinedQuestion, MAX_INPUT_CHARS)
    const questionTruncated = questionText !== undefined && questionText.length !== joinedQuestion.length
    const traceName = questionText === undefined ? 'dsh-turn' : clipLabel(questionText)
    const stepList = [...turn.steps.values()]
    if (stepList.length === 0 && turn.userMessages.length === 0) return
    const tags = ['dsh']
    if (state.header.origin === 'subagent') tags.push('subagent')
    const meta = {
      sessionId: sessionAttribute(state.sessionId),
      userId: runtime.userId,
      traceName,
      tags,
      release: runtime.release,
      environment: runtime.environment,
      version: runtime.version,
      cwd: state.header.cwd,
      agentPreset: state.header.agentPreset,
      parentSession: state.header.parentSession,
      delegationDepth: state.header.delegationDepth,
      dshVersion: runtime.serviceVersion,
      questionText,
      questionSource: questionText === undefined ? undefined : questionSource,
      questionMessageCount: questionText === undefined ? 0 : questionMessages.filter(item => item.text.trim() !== '').length,
      questionTruncated,
    }
    let spans
    try {
      spans = buildTurnSpans(turn, meta)
    } catch (error) {
      logger.warn(`langfuse: cannot build spans for session ${state.sessionId}: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    sink(spans)
  }

  function onEvent(session, event) {
    if (disposed || !runtime.enabled) return
    let state
    try {
      state = stateFor(session, typeof event?.time === 'number' ? event.time : Date.now())
      const data = event.data ?? {}
      switch (event.type) {
        case 'turn/start':
          startTurn(state, data.turn, event.time)
          break

        case 'user/message': {
          const turn = ensureTurn(state, event)
          if (turn === undefined) break
          const text = blocksToText(data.content, MAX_FIELD_CHARS)
          turn.userMessages.push({
            role: 'user',
            text,
            sourceKind: data.source?.kind,
            time: event.time,
          })
          appendHistory(state, historyEntry('user', text))
          break
        }

        case 'system/message': {
          const turn = ensureTurn(state, event)
          if (turn === undefined) break
          const text = blocksToText(data.message?.content, MAX_FIELD_CHARS)
          appendHistory(state, historyEntry('system', text))
          break
        }

        case 'developer/message': {
          const turn = ensureTurn(state, event)
          if (turn === undefined) break
          const text = blocksToText(data.message?.content, MAX_FIELD_CHARS)
          appendHistory(state, historyEntry('developer', text))
          break
        }

        case 'request/header': {
          const turn = ensureTurn(state, event)
          if (turn === undefined) break
          state.lastHeader = data.header
          const step = stepOf(turn, turn.currentStep ?? (turn.steps.size + 1), event.time)
          step.header = data.header
          break
        }

        case 'step/start': {
          const turn = ensureTurn(state, event)
          if (turn === undefined) break
          const step = stepOf(turn, data.step, event.time)
          step.startTime = event.time
          if (step.header === undefined) step.header = state.lastHeader
          turn.currentStep = data.step
          break
        }

        case 'step/end': {
          const turn = ensureTurn(state, event)
          if (turn === undefined) break
          const step = stepOf(turn, data.step, event.time)
          step.endTime = event.time
          break
        }

        case 'assistant/message': {
          const turn = ensureTurn(state, event)
          if (turn === undefined) break
          const step = stepOf(turn, data.step, event.time)
          if (step.header === undefined) step.header = state.lastHeader
          const message = data.message ?? {}
          const text = blocksToText(message.content, MAX_FIELD_CHARS, ['text'])
          const reasoning = blocksToText(message.content, MAX_FIELD_CHARS, ['reasoning'])
          const calls = toolCallsOf(message.content, MAX_FIELD_CHARS)
          const assistantContent = reasoning === ''
            ? text
            : [
              { type: 'reasoning', content: reasoning },
              ...(text === '' ? [] : [{ type: 'text', content: text }]),
            ]
          const conversation = toConversation(state.log)
          const firstChunk = completionStartTime(data.stream)
          const usage = data.usage
          step.generation = {
            startTime: step.startTime,
            endTime: event.time,
            input: conversation.messages,
            output: {
              role: 'assistant',
              content: assistantContent,
              ...(calls.length === 0
                ? {}
                : {
                  tool_calls: calls.map(call => ({
                    id: call.id,
                    type: 'function',
                    function: { name: call.name, arguments: call.arguments },
                  })),
                }),
            },
            text,
            usageDetails: usageDetails(usage),
            rawUsage: usage,
            providerTotalTokens: usage?.totalTokens,
            completionStartTime: firstChunk === undefined ? undefined : toIso(firstChunk),
            interrupted: data.interrupted === true,
            statusMessage: undefined,
            historyMessages: conversation.messages.length,
            inputTruncated: conversation.dropped > 0,
            reasoningTokens: usage?.reasoningTokens,
          }
          appendHistory(state, historyEntry('assistant', text, {
            toolCalls: calls.length > 0 ? calls : undefined,
          }))
          break
        }

        case 'tool/call': {
          const turn = ensureTurn(state, event)
          if (turn === undefined) break
          const step = stepOf(turn, data.step, event.time)
          let input = data.arguments
          try {
            input = JSON.parse(data.arguments)
          } catch {
            // Keep the raw string when the model emitted invalid JSON.
          }
          step.toolCalls.set(String(data.callId), {
            callId: String(data.callId),
            name: String(data.name ?? 'tool'),
            input: boundedValue(input, MAX_FIELD_CHARS),
            rawArguments: clipText(data.arguments, MAX_FIELD_CHARS),
            startTime: event.time,
            endTime: undefined,
            output: undefined,
            errorMessage: undefined,
            errorCode: undefined,
            spanId: spanIdFor(turn.sessionId, turn.turn, `tool:${data.callId}`, 0),
          })
          break
        }

        case 'tool/result': {
          const turn = ensureTurn(state, event)
          if (turn === undefined) break
          const step = stepOf(turn, data.step, event.time)
          const message = data.message ?? {}
          const output = blocksToText(message.content, MAX_FIELD_CHARS)
          const callId = String(message.toolCallId ?? '')
          let tool = step.toolCalls.get(callId)
          if (tool === undefined) {
            tool = {
              callId,
              name: 'tool',
              input: undefined,
              startTime: step.startTime,
              spanId: spanIdFor(turn.sessionId, turn.turn, `tool:${callId}`, 0),
            }
            step.toolCalls.set(callId, tool)
          }
          tool.endTime = event.time
          tool.output = output
          if (message.isError === true) {
            tool.errorMessage = data.error?.reason ?? data.error?.code ?? 'tool failed'
            tool.errorCode = data.error?.code
          }
          appendHistory(state, historyEntry('tool', output, { toolCallId: callId }))
          break
        }

        case 'assistant/attempt': {
          const turn = ensureTurn(state, event)
          if (turn === undefined) break
          const step = stepOf(turn, data.step, event.time)
          if (step.generation === undefined) {
            // A failed attempt that never produced a message: keep the span honest.
            step.generation = {
              startTime: step.startTime,
              endTime: event.time,
              statusMessage: 'model attempt settled without a message',
              historyMessages: state.log.length,
            }
          }
          break
        }

        case 'turn/end': {
          const turn = state.turn
          if (turn === undefined) break
          turn.lastEventTime = event.time
          finishTurn(state, data.turn, data.reason)
          break
        }

        default:
          break
      }
    } catch (error) {
      logger.warn(`langfuse: ignored a ${event?.type ?? 'session'} event — ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  function onDispose(session) {
    const header = session?.header ?? {}
    const sessionId = String(header.id ?? session?.id ?? 'unknown')
    const state = sessions.get(sessionId)
    if (state === undefined) return
    try {
      if (state.turn !== undefined) finishTurn(state, state.turn.turn, undefined)
    } finally {
      sessions.delete(sessionId)
    }
  }

  return {
    onEvent,
    onDispose,
    /** Flush every open turn; used when the plugin unloads. */
    dispose() {
      disposed = true
      for (const state of sessions.values()) {
        try {
          if (state.turn !== undefined) finishTurn(state, state.turn.turn, undefined)
        } catch (error) {
          logger.warn(`langfuse: flush on unload failed — ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      sessions.clear()
    },
  }
}


/** Internal shapes used by the test harness. */
export const __internals = {
  buildTurnSpans,
  PKG_VERSION,
  createTurn,
  stepOf,
  usageDetails,
  blocksToText,
  toNanos,
  createExporter,
  createRuntime,
  resolveConnection,
}
