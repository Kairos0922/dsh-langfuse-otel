/**
 * dsh-langfuse — export DSH agent turns to Langfuse as OpenTelemetry traces.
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
 * @module @kairos0922/dsh-langfuse
 */

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'

const PKG_NAME = '@kairos0922/dsh-langfuse'
const PKG_VERSION = '0.1.0'

const DEFAULT_BASE_URL = 'http://localhost:3000'
const DEFAULT_ENV_FILE = join(homedir(), '.dsh', 'langfuse.env')
const DEFAULT_MAX_FIELD_CHARS = 20_000
const DEFAULT_MAX_INPUT_CHARS = 120_000
const DEFAULT_TIMEOUT_MS = 10_000
const MAX_QUEUE_BATCHES = 200
const MAX_HISTORY_MESSAGES = 400
const MAX_TRACE_NAME_CHARS = 120
const MAX_TOOL_ARGUMENT_CHARS = 4_000

const RETRY_DELAYS_MS = [400, 1_200]

/** Span status codes from the OTLP protocol. */
const STATUS_OK = 1
const STATUS_ERROR = 2

/** ------------------------------------------------------------------ *
 * Small helpers
 * ------------------------------------------------------------------ */

/** Collapse whitespace and bound a label. */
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
  return digest(['dsh-langfuse', 'trace', String(sessionId), String(turn)], 32)
}

function spanIdFor(sessionId, turn, kind, index) {
  return digest(['dsh-langfuse', 'span', String(sessionId), String(turn), kind, String(index)], 16)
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
  const entry = { role, content: clipText(content, options.maxChars ?? DEFAULT_MAX_FIELD_CHARS) }
  if (options.toolCalls?.length) entry.toolCalls = options.toolCalls
  if (options.toolCallId !== undefined) entry.toolCallId = String(options.toolCallId)
  return entry
}

/** Convert rolling-history entries to the OpenAI-style messages Langfuse renders. */
function toConversation(entries, cfg) {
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
  while (serialized.length > cfg.maxInputChars && messages.length > 1) {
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
    stringAttr('langfuse.user.id', ctx.userId),
    stringAttr('langfuse.trace.name', ctx.traceName),
    stringArrayAttr('langfuse.trace.tags', ctx.tags),
    stringAttr('langfuse.release', ctx.release),
    stringAttr('langfuse.environment', ctx.environment),
    stringAttr('langfuse.version', ctx.version),
  ])
}

/** Build every OTLP span for one completed turn. */
function buildTurnSpans(turn, meta, cfg) {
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
  const rootInput = turn.userMessages.length > 0
    ? turn.userMessages.map(item => ({
      role: 'user',
      content: item.text,
      ...(item.sourceKind === undefined || item.sourceKind === 'user' ? {} : { source: item.sourceKind }),
    }))
    : undefined

  spans.push({
    traceId: turn.traceId,
    spanId: turn.rootSpanId,
    name: 'agent-turn',
    kind: 1,
    startTimeUnixNano: toNanos(turn.startTime),
    endTimeUnixNano: toNanos(Math.max(rootEnd, turn.startTime)),
    status: rootStatus,
    attributes: attributes([
      ...common,
      stringAttr('langfuse.observation.type', 'agent'),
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

    spans.push({
      traceId: turn.traceId,
      spanId: step.generationSpanId,
      parentSpanId: turn.rootSpanId,
      name: 'generate-response',
      kind: 1,
      startTimeUnixNano: toNanos(start),
      endTimeUnixNano: toNanos(Math.max(end, start)),
      status: statusMessage !== undefined ? { code: STATUS_ERROR, message: statusMessage } : { code: STATUS_OK },
      attributes: attributes([
        ...common,
        stringAttr('langfuse.observation.type', 'generation'),
        stringAttr('langfuse.observation.model.name', model),
        stringAttr('gen_ai.system', provider),
        stringAttr('gen_ai.request.model', model),
        ...(model === undefined ? [] : [{ key: 'gen_ai.response.model', value: { stringValue: String(model) } }]),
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

  void cfg
  return spans
}

/** ------------------------------------------------------------------ *
 * OTLP transport
 * ------------------------------------------------------------------ */

function createExporter(cfg, logger) {
  const queue = []
  let pumping = false
  let stopped = false

  const endpoint = cfg.otlpUrl ?? `${cfg.baseUrl.replace(/\/+$/, '')}/api/public/otel/v1/traces`
  const authorization = `Basic ${Buffer.from(`${cfg.publicKey}:${cfg.secretKey}`).toString('base64')}`

  async function sendOnce(body) {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization,
        'x-langfuse-ingestion-version': '4',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(cfg.timeoutMs),
    })
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      const error = new Error(`Langfuse OTLP rejected the batch: HTTP ${response.status} ${text.slice(0, 400)}`)
      error.retryable = response.status === 429 || response.status >= 500
      throw error
    }
    return response
  }

  async function send(spans, attempt = 0) {
    const body = {
      resourceSpans: [
        {
          resource: {
            attributes: attributes([
              stringAttr('service.name', 'deepseek-harness'),
              stringAttr('service.version', cfg.serviceVersion),
              stringAttr('telemetry.sdk.name', PKG_NAME),
              stringAttr('telemetry.sdk.version', PKG_VERSION),
              stringAttr('deployment.environment.name', cfg.environment),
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
      await sendOnce(body)
      if (cfg.debug) logger.info(`langfuse: exported ${spans.length} spans (${spans[0]?.traceId ?? ''})`)
    } catch (error) {
      if (attempt < RETRY_DELAYS_MS.length && error.retryable !== false) {
        await new Promise(resolve => setTimeout(resolve, RETRY_DELAYS_MS[attempt]))
        return send(spans, attempt + 1)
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
        try {
          await send(spans)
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
 * @param cfg - resolved plugin configuration.
 * @param sink - receives finished span batches.
 * @param logger - diagnostic sink.
 */
export function createCapture(cfg, sink, logger) {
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
    const human = turn.userMessages.find(item => item.sourceKind === 'user')
    const traceName = human === undefined ? `DSH turn ${turn.turn}` : clipLabel(human.text)
    const stepList = [...turn.steps.values()]
    if (stepList.length === 0 && turn.userMessages.length === 0) return
    const origin = state.header.origin
    const tags = [...cfg.tags]
    if (origin === 'subagent' && !tags.includes('subagent')) tags.push('subagent')
    const meta = {
      sessionId: sessionAttribute(state.sessionId),
      userId: cfg.userId,
      traceName,
      tags,
      release: cfg.release,
      environment: cfg.environment,
      version: cfg.version,
      cwd: state.header.cwd,
      agentPreset: state.header.agentPreset,
      parentSession: state.header.parentSession,
      delegationDepth: state.header.delegationDepth,
      dshVersion: cfg.serviceVersion,
    }
    let spans
    try {
      spans = buildTurnSpans(turn, meta, cfg)
    } catch (error) {
      logger.warn(`langfuse: cannot build spans for session ${state.sessionId}: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    sink(spans)
  }

  function onEvent(session, event) {
    if (disposed) return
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
          const text = blocksToText(data.content, cfg.maxFieldChars)
          turn.userMessages.push({
            role: 'user',
            text,
            sourceKind: data.source?.kind,
            time: event.time,
          })
          appendHistory(state, historyEntry('user', text, { maxChars: cfg.maxFieldChars }))
          break
        }

        case 'system/message': {
          const turn = ensureTurn(state, event)
          if (turn === undefined) break
          const text = blocksToText(data.message?.content, cfg.maxFieldChars)
          appendHistory(state, historyEntry('system', text, { maxChars: cfg.maxFieldChars }))
          break
        }

        case 'developer/message': {
          const turn = ensureTurn(state, event)
          if (turn === undefined) break
          const text = blocksToText(data.message?.content, cfg.maxFieldChars)
          appendHistory(state, historyEntry('developer', text, { maxChars: cfg.maxFieldChars }))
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
          const text = blocksToText(message.content, cfg.maxFieldChars, ['text'])
          const reasoning = blocksToText(message.content, cfg.maxFieldChars, ['reasoning'])
          const calls = toolCallsOf(message.content, cfg.maxFieldChars)
          const conversation = toConversation(state.log, cfg)
          const firstChunk = completionStartTime(data.stream)
          const usage = data.usage
          step.generation = {
            startTime: step.startTime,
            endTime: event.time,
            input: conversation.messages,
            output: {
              role: 'assistant',
              content: text,
              ...(reasoning === '' ? {} : { reasoning }),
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
            providerTotalTokens: usage?.totalTokens,
            completionStartTime: firstChunk === undefined ? undefined : toIso(firstChunk),
            interrupted: data.interrupted === true,
            statusMessage: undefined,
            historyMessages: conversation.messages.length,
            inputTruncated: conversation.dropped > 0,
            reasoningTokens: usage?.reasoningTokens,
          }
          appendHistory(state, historyEntry('assistant', text, {
            maxChars: cfg.maxFieldChars,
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
            input: boundedValue(input, cfg.maxFieldChars),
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
          const output = blocksToText(message.content, cfg.maxFieldChars)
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
          appendHistory(state, historyEntry('tool', output, {
            maxChars: cfg.maxFieldChars,
            toolCallId: callId,
          }))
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

/** ------------------------------------------------------------------ *
 * Configuration and plugin entry
 * ------------------------------------------------------------------ */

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

/** Parse a KEY=VALUE env file, ignoring blank lines and comments. */
function readEnvFile(path) {
  const values = {}
  try {
    const text = readFileSync(path, 'utf8')
    for (const line of text.split('\n')) {
      const trimmed = line.trim()
      if (trimmed === '' || trimmed.startsWith('#')) continue
      const equals = trimmed.indexOf('=')
      if (equals <= 0) continue
      const key = trimmed.slice(0, equals).trim()
      let value = trimmed.slice(equals + 1).trim()
      if (value.length >= 2
        && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
        value = value.slice(1, -1)
      }
      values[key] = value
    }
  } catch {
    // A missing or unreadable env file is not an error; env vars may supply the keys.
  }
  return values
}

/** Merge plugin config with env vars, an env file, and LANGFUSE_* fallbacks. */
export function resolveConfig(raw) {
  const config = raw ?? {}
  const env = process.env
  const envFile = config.envFile ?? DEFAULT_ENV_FILE
  const fileEnv = readEnvFile(envFile)
  const envNames = {
    baseUrl: 'LANGFUSE_BASE_URL',
    publicKey: 'LANGFUSE_PUBLIC_KEY',
    secretKey: 'LANGFUSE_SECRET_KEY',
  }
  const read = (key) => {
    if (config[key] !== undefined) return config[key]
    const fromProcess = env[envNames[key]]
    if (fromProcess !== undefined && fromProcess !== '') return fromProcess
    return fileEnv[envNames[key]]
  }
  const enabled = config.enabled !== false
  const baseUrl = String(read('baseUrl') ?? DEFAULT_BASE_URL).replace(/\/+$/, '')
  const publicKey = read('publicKey')
  const secretKey = read('secretKey')
  const maxFieldChars = Number(config.maxFieldChars ?? DEFAULT_MAX_FIELD_CHARS)
  const maxInputChars = Number(config.maxInputChars ?? DEFAULT_MAX_INPUT_CHARS)
  const timeoutMs = Number(config.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  const tags = Array.isArray(config.tags) ? config.tags.map(String) : ['dsh']
  const serviceVersion = typeof config.serviceVersion === 'string' && config.serviceVersion !== ''
    ? config.serviceVersion
    : readDshVersion()
  let userId = config.userId
  if (userId === undefined) {
    try {
      userId = userInfo().username
    } catch {
      userId = undefined
    }
  }
  const environment = config.environment ?? 'development'
  const problems = []
  if (enabled) {
    if (typeof publicKey !== 'string' || publicKey.length === 0) problems.push('publicKey is required')
    if (typeof secretKey !== 'string' || secretKey.length === 0) problems.push('secretKey is required')
    try {
      const parsed = new URL(config.otlpUrl ?? `${baseUrl}/api/public/otel/v1/traces`)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') problems.push('baseUrl must be http(s)')
    } catch {
      problems.push(`baseUrl is not a valid URL: ${baseUrl}`)
    }
    if (!/^(?!langfuse)[a-z0-9-_]{1,40}$/.test(String(environment))) {
      problems.push(`environment must match ^(?!langfuse)[a-z0-9-_]+$ and be at most 40 characters, got ${JSON.stringify(environment)}`)
    }
  }
  return {
    enabled: enabled && problems.length === 0,
    problems,
    baseUrl,
    otlpUrl: config.otlpUrl,
    publicKey,
    secretKey,
    envFile,
    userId,
    tags,
    environment: String(environment),
    release: config.release ?? serviceVersion,
    version: config.version ?? serviceVersion,
    serviceVersion,
    maxFieldChars: Number.isFinite(maxFieldChars) ? Math.min(Math.max(maxFieldChars, 500), 200_000) : DEFAULT_MAX_FIELD_CHARS,
    maxInputChars: Number.isFinite(maxInputChars) ? Math.min(Math.max(maxInputChars, 2_000), 2_000_000) : DEFAULT_MAX_INPUT_CHARS,
    timeoutMs: Number.isFinite(timeoutMs) ? Math.min(Math.max(timeoutMs, 1_000), 60_000) : DEFAULT_TIMEOUT_MS,
    debug: config.debug === true,
  }
}

/**
 * Mount the exporter.
 * @param ctx - Cordis context.
 * @param config - bundle row config (see README for fields).
 */
export function apply(ctx, config) {
  const cfg = resolveConfig(config)
  const logger = ctx.logger
  if (!cfg.enabled) {
    const reason = cfg.problems.length > 0 ? cfg.problems.join(', ') : 'disabled by configuration'
    logger.warn(`langfuse: trace export is off (${reason})`)
    return
  }
  const exporter = createExporter(cfg, logger)
  const capture = createCapture(cfg, spans => exporter.enqueue(spans), logger)
  ctx.on('session/event', (session, event) => capture.onEvent(session, event))
  ctx.on('session/disposed', session => capture.onDispose(session))
  ctx.effect(() => () => {
    capture.dispose()
    void exporter.drain()
    exporter.stop()
  }, 'langfuse-trace.exporter')
  logger.info(`langfuse: exporting DSH traces to ${cfg.baseUrl} (env=${cfg.environment}, user=${cfg.userId ?? 'unknown'})`)
}

/** Internal shapes used by the test harness. */
export const __internals = {
  buildTurnSpans,
  createTurn,
  stepOf,
  usageDetails,
  blocksToText,
  toNanos,
  createExporter,
}
