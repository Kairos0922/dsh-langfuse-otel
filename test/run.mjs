/**
 * Offline contract test + optional live ingestion check for dsh-langfuse.
 *
 * Run with the DSH runtime:
 *   ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" test/run.mjs [--live]
 */

import { readFileSync } from 'node:fs'
import { createCapture, __internals } from '../core.js'

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

const live = process.argv.includes('--live')
const base = Date.now() - 60_000
const sessionId = `test-session-${Date.now()}`
const session = { header: { id: sessionId, cwd: '/tmp/work', agentPreset: 'standard' } }

const events = [
  { type: 'turn/start', seq: 0, time: base, data: { turn: 1 } },
  { type: 'system/message', seq: 1, time: base + 5, data: { turn: 1, step: 1, message: { role: 'system', content: [{ type: 'text', text: 'You are a coding agent.' }], source: { kind: 'system-prompt' } } } },
  { type: 'user/message', seq: 2, time: base + 10, data: { role: 'user', content: [{ type: 'text', text: 'Fix the flaky login test' }], source: { kind: 'user' } } },
  { type: 'step/start', seq: 3, time: base + 20, data: { turn: 1, step: 1 } },
  { type: 'request/header', seq: 4, time: base + 25, data: { header: { config: { provider: 'deepseek', model: 'deepseek-chat', temperature: 0.2, reasoningEffort: 'max' } }, reason: 'initial' } },
  {
    type: 'assistant/message',
    seq: 5,
    time: base + 2_000,
    data: {
      turn: 1,
      step: 1,
      message: {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'Need to inspect the test.' },
          { type: 'text', text: 'Let me look at the test file.' },
          { type: 'tool-call', id: 'call-1', name: 'read', arguments: '{"file_path":"test/login.test.ts"}' },
        ],
        source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
      },
      stream: [{ type: 'text-chunks', time0: base + 900, index: 0, dt: [10], texts: ['Let me look at the test file.'] }],
      usage: { inputTokens: 1_200, outputTokens: 42, totalTokens: 2_042, cacheReadTokens: 800, reasoningTokens: 7 },
    },
  },
  { type: 'tool/call', seq: 6, time: base + 2_100, data: { turn: 1, step: 1, callId: 'call-1', name: 'read', arguments: '{"file_path":"test/login.test.ts"}' } },
  { type: 'tool/result', seq: 7, time: base + 2_400, data: { turn: 1, step: 1, message: { role: 'tool', content: [{ type: 'text', text: 'it("logs in") { ... }' }], toolCallId: 'call-1', source: { kind: 'tool', callId: 'call-1' } } } },
  { type: 'step/end', seq: 8, time: base + 2_500, data: { turn: 1, step: 1 } },
  { type: 'step/start', seq: 9, time: base + 2_600, data: { turn: 1, step: 2 } },
  {
    type: 'assistant/message',
    seq: 10,
    time: base + 4_000,
    data: {
      turn: 1,
      step: 2,
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'The test was missing an await.' }],
        source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
      },
      stream: [{ type: 'chunk', time: base + 3_100, chunk: { type: 'text-delta', text: 'The test' } }],
      usage: { inputTokens: 1_500, outputTokens: 30, totalTokens: 2_300 },
    },
  },
  { type: 'step/end', seq: 11, time: base + 4_100, data: { turn: 1, step: 2 } },
  { type: 'tool/call', seq: 12, time: base + 4_200, data: { turn: 1, step: 2, callId: 'call-2', name: 'edit', arguments: '{"file_path":"test/login.test.ts"}' } },
  { type: 'tool/result', seq: 13, time: base + 4_500, data: { turn: 1, step: 2, message: { role: 'tool', content: [{ type: 'text', text: 'ok' }], toolCallId: 'call-2', isError: true, source: { kind: 'tool', callId: 'call-2' } }, error: { name: 'EditError', code: 'E_NOOP', reason: 'file unchanged' } } },
  { type: 'turn/end', seq: 14, time: base + 4_700, data: { turn: 1, reason: { kind: 'completed' } } },
]

const runtime = {
  enabled: true,
  userId: 'tester',
  environment: 'test',
  release: 'test-release',
  version: 'test-version',
  serviceVersion: 'test-version',
  connection: () => ({
    ok: true,
    baseUrl: 'http://langfuse.test',
    endpoint: 'http://langfuse.test/api/public/otel/v1/traces',
    authorization: 'Basic dGVzdDp0ZXN0',
  }),
}

const batches = []
check('scope version matches the package', __internals.PKG_VERSION === manifest.version, `${__internals.PKG_VERSION} != ${manifest.version}`)
const capture = createCapture(
  runtime,
  spans => batches.push(spans),
  { warn: message => console.warn('[warn]', message), info: () => {} },
)
for (const event of events) capture.onEvent(session, event)

const spans = batches.flat()
console.log(`batches=${batches.length} spans=${spans.length}`)

let failures = 0
function check(name, condition, detail) {
  if (!condition) {
    failures += 1
    console.error(`FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`)
  } else {
    console.log(`ok   ${name}`)
  }
}
function attr(span, key) {
  return span.attributes.find(entry => entry.key === key)
}
function value(span, key) {
  const entry = attr(span, key)
  if (entry === undefined) return undefined
  return entry.value.stringValue ?? entry.value.intValue ?? entry.value.doubleValue ?? entry.value.boolValue
}
function json(span, key) {
  const raw = value(span, key)
  return raw === undefined ? undefined : JSON.parse(raw)
}
function close(a, b, epsilon = 1e-12) {
  return typeof a === 'number' && Math.abs(a - b) < epsilon
}

const root = spans.find(span => value(span, 'langfuse.observation.type') === 'agent')
const generation1 = spans.filter(span => value(span, 'langfuse.observation.type') === 'generation')[0]
const generation2 = spans.filter(span => value(span, 'langfuse.observation.type') === 'generation')[1]
const tools = spans.filter(span => value(span, 'langfuse.observation.type') === 'tool')

check('one batch per turn', batches.length === 1, String(batches.length))
check('five spans', spans.length === 5, String(spans.length))
check('trace id is 32 hex', /^[0-9a-f]{32}$/.test(root.traceId), root.traceId)
check('root span has no parent', root.parentSpanId === undefined)
check('root is agent observation', value(root, 'langfuse.observation.type') === 'agent')
check('root is an invoke_agent span', value(root, 'gen_ai.operation.name') === 'invoke_agent' && value(root, 'gen_ai.agent.name') === 'deepseek-harness')
check('root input is the turn question', JSON.parse(value(root, 'langfuse.observation.input')) === 'Fix the flaky login test')
check('root records question provenance', value(root, 'langfuse.observation.metadata.user_message_count') === '1' && value(root, 'langfuse.observation.metadata.user_question_source') === 'user')
check('root carries the final answer', value(root, 'langfuse.observation.output') === 'The test was missing an await.')
check('root has metadata', value(root, 'langfuse.trace.metadata.cwd') === '/tmp/work')
check('root has stop reason', value(root, 'langfuse.trace.metadata.stop_reason') === 'completed')

for (const span of spans) {
  check(`session propagated on ${span.name}`, value(span, 'langfuse.session.id') === sessionId && value(span, 'gen_ai.conversation.id') === sessionId)
  check(`user propagated on ${span.name}`, value(span, 'langfuse.user.id') === 'tester' && value(span, 'user.id') === 'tester')
  check(`trace name propagated on ${span.name}`, value(span, 'langfuse.trace.name') === 'Fix the flaky login test')
  check(`tags propagated on ${span.name}`, attr(span, 'langfuse.trace.tags') !== undefined)
  check(`release propagated on ${span.name}`, value(span, 'langfuse.release') === 'test-release')
  check(`environment propagated on ${span.name}`, value(span, 'langfuse.environment') === 'test')
  check(`version propagated on ${span.name}`, value(span, 'langfuse.version') === 'test-version')
  check(`timestamps on ${span.name}`, /^\d+$/.test(span.startTimeUnixNano) && BigInt(span.endTimeUnixNano) >= BigInt(span.startTimeUnixNano))
}

check('generation typed', value(generation1, 'langfuse.observation.type') === 'generation')
check('generation uses chat semantics', value(generation1, 'gen_ai.operation.name') === 'chat' && value(generation1, 'gen_ai.provider.name') === 'deepseek')
check('model recorded', value(generation1, 'langfuse.observation.model.name') === 'deepseek-chat')
check('provider recorded', value(generation1, 'gen_ai.system') === 'deepseek')
check('parameters recorded', JSON.parse(value(generation1, 'langfuse.observation.model.parameters')).temperature === 0.2)
check('generation parented by root', generation1.parentSpanId === root.spanId)
check('step 2 inherits the header model', value(generation2, 'langfuse.observation.model.name') === 'deepseek-chat')

const usage1 = JSON.parse(value(generation1, 'langfuse.observation.usage_details'))
check('usage buckets are exclusive', usage1.input === 1_200 && usage1.output === 42 && usage1.cache_read_input_tokens === 800)
check('usage total is the sum of buckets', usage1.total === 2_042, JSON.stringify(usage1))
check('semconv usage is total input', Number(value(generation1, 'gen_ai.usage.input_tokens')) === 2_000 && Number(value(generation1, 'gen_ai.usage.output_tokens')) === 42)
check('no reasoning bucket duplicates output', usage1.reasoning_tokens === undefined)
check('reasoning kept in metadata', value(generation1, 'langfuse.observation.metadata.reasoning_tokens') === '7')

check('no price is reported', attr(generation1, 'langfuse.observation.cost_details') === undefined)
check('no gen_ai cost is reported', attr(generation1, 'gen_ai.usage.cost') === undefined)

const input1 = JSON.parse(value(generation1, 'langfuse.observation.input'))
check('generation input is the conversation', input1.some(m => m.role === 'system') && input1.some(m => m.role === 'user' && m.content === 'Fix the flaky login test'))
const input2 = JSON.parse(value(generation2, 'langfuse.observation.input'))
check('later input repeats earlier turns', input2.length > input1.length && input2.some(m => m.role === 'assistant' && m.tool_calls?.[0]?.id === 'call-1'))
check('tool results use tool_call_id', input2.some(m => m.role === 'tool' && m.tool_call_id === 'call-1'))

const output1 = JSON.parse(value(generation1, 'langfuse.observation.output'))
const parts1 = Array.isArray(output1.content) ? output1.content : []
check('generation output has typed parts', output1.role === 'assistant' && Array.isArray(output1.content))
check('generation output carries reasoning part', parts1.some(part => part.type === 'reasoning' && part.content === 'Need to inspect the test.'))
check('generation output carries text part', parts1.some(part => part.type === 'text' && part.content === 'Let me look at the test file.'))
check('generation output rejects ad-hoc reasoning field', output1.reasoning_content === undefined && output1.reasoning === undefined)
check('generation output has tool_calls', output1.tool_calls?.[0]?.function?.name === 'read')
const output2 = JSON.parse(value(generation2, 'langfuse.observation.output'))
check('text-only output stays a plain assistant message', output2.role === 'assistant' && output2.content === 'The test was missing an await.')

check('two tool spans', tools.length === 2, String(tools.length))
check('tool input parsed', JSON.parse(value(tools[0], 'langfuse.observation.input')).file_path === 'test/login.test.ts')
check('tool result recorded', value(tools[0], 'langfuse.observation.output') === 'it("logs in") { ... }')
check('failed tool is an error', tools[1].status.code === 2 && value(tools[1], 'langfuse.observation.level') === 'ERROR')
check('failed tool keeps reason', tools[1].status.message === 'file unchanged')
check('tool is a sibling of its generation', tools[0].parentSpanId === root.spanId && tools[0].parentSpanId !== generation1.spanId)
check('tool uses execute_tool semantics', value(tools[0], 'gen_ai.operation.name') === 'execute_tool' && value(tools[0], 'gen_ai.tool.name') === 'read' && value(tools[0], 'gen_ai.tool.call.id') === 'call-1')
check('tool records its step', value(tools[0], 'langfuse.observation.metadata.step') === '1')

const configured = __internals.resolveConnection({
  enabled: { get: () => true },
  baseUrl: { get: () => 'http://localhost:3000' },
  publicKey: { get: () => 'pk-lf-test' },
  secretKey: { get: () => 'sk-lf-test' },
})
check('volatile config resolves a connection', configured.ok === true && configured.endpoint === 'http://localhost:3000/api/public/otel/v1/traces')
const savedKeys = { publicKey: process.env.LANGFUSE_PUBLIC_KEY, secretKey: process.env.LANGFUSE_SECRET_KEY }
delete process.env.LANGFUSE_PUBLIC_KEY
delete process.env.LANGFUSE_SECRET_KEY
const missing = __internals.resolveConnection({ enabled: { get: () => true } })
check('missing keys are reported', missing.ok === false && missing.reason === 'missing-keys')
if (savedKeys.publicKey !== undefined) process.env.LANGFUSE_PUBLIC_KEY = savedKeys.publicKey
if (savedKeys.secretKey !== undefined) process.env.LANGFUSE_SECRET_KEY = savedKeys.secretKey
const disabled = __internals.resolveConnection({ enabled: { get: () => false } })
check('disabled export is reported', disabled.ok === false && disabled.reason === 'disabled')

if (live) {
  const baseRuntime = __internals.createRuntime({})
  if (!baseRuntime.connection().ok) {
    console.log('live check skipped: set LANGFUSE_PUBLIC_KEY / LANGFUSE_SECRET_KEY (and optionally LANGFUSE_BASE_URL)')
    process.exit(failures > 0 ? 1 : 0)
  }
  const liveRuntime = { ...baseRuntime, environment: 'test', serviceVersion: 'test-version' }
  const connection = liveRuntime.connection()
  const exporter = __internals.createExporter(
    liveRuntime,
    { info: message => console.log('[info]', message), warn: message => console.warn('[warn]', message) },
  )
  exporter.enqueue(spans)
  await exporter.drain()
  console.log('live trace id:', root.traceId)
  for (let attempt = 0; attempt < 8; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 1_500))
    const url = new URL(`${connection.baseUrl}/api/public/v2/observations`)
    url.searchParams.set('fields', 'core,basic,usage,io,model,metadata,metrics')
    url.searchParams.set('fromStartTime', new Date(base - 3_600_000).toISOString())
    url.searchParams.set('toStartTime', new Date(base + 3_600_000).toISOString())
    url.searchParams.set('traceId', root.traceId)
    const response = await fetch(url, { headers: { authorization: connection.authorization } })
    const payload = await response.json()
    const rows = payload.data ?? []
    if (rows.length > 0) {
      const generation = rows.find(row => row.type === 'GENERATION' && row.usageDetails?.total === 2_042)
        ?? rows.find(row => row.type === 'GENERATION')
      console.log('READBACK', JSON.stringify(rows.map(row => ({
        type: row.type,
        name: row.name,
        parent: row.parentObservationId,
        model: row.model,
        usage: row.usageDetails,
        ttft: row.timeToFirstToken,
        latency: row.latency,
        sessionId: row.sessionId,
        userId: row.userId,
        environment: row.environment,
      })), null, 1))
      check('live usage ingested', generation?.usageDetails?.total === 2_042, JSON.stringify(generation?.usageDetails))
      check('live ttft ingested', typeof generation?.timeToFirstToken === 'number')
      check('live session ingested', generation?.sessionId === sessionId)
      check('live user ingested', generation?.userId === 'tester')
      break
    }
    console.log(`readback attempt ${attempt + 1}: no rows yet`)
  }
}

if (failures > 0) {
  console.error(`\n${failures} check(s) failed`)
  process.exit(1)
}
console.log('\nall contract checks passed')
