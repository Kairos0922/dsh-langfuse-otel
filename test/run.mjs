/**
 * Offline contract test + optional live ingestion check for dsh-langfuse.
 *
 * Run with the DSH runtime:
 *   ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" test/run.mjs [--live]
 */

import { createCapture, resolveConfig, __internals } from '../index.js'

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

const cfg = resolveConfig({
  userId: 'tester',
  tags: ['dsh', 'test'],
  environment: 'test',
  release: 'test-release',
  version: 'test-version',
})
cfg.enabled = true
cfg.problems = []

const batches = []
const capture = createCapture(
  cfg,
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
check('root carries the user prompt', JSON.parse(value(root, 'langfuse.observation.input'))[0].content === 'Fix the flaky login test')
check('root carries the final answer', value(root, 'langfuse.observation.output') === 'The test was missing an await.')
check('root has metadata', value(root, 'langfuse.trace.metadata.cwd') === '/tmp/work')
check('root has stop reason', value(root, 'langfuse.trace.metadata.stop_reason') === 'completed')

for (const span of spans) {
  check(`session propagated on ${span.name}`, value(span, 'langfuse.session.id') === sessionId)
  check(`user propagated on ${span.name}`, value(span, 'langfuse.user.id') === 'tester')
  check(`trace name propagated on ${span.name}`, value(span, 'langfuse.trace.name') === 'Fix the flaky login test')
  check(`tags propagated on ${span.name}`, attr(span, 'langfuse.trace.tags') !== undefined)
  check(`release propagated on ${span.name}`, value(span, 'langfuse.release') === 'test-release')
  check(`environment propagated on ${span.name}`, value(span, 'langfuse.environment') === 'test')
  check(`version propagated on ${span.name}`, value(span, 'langfuse.version') === 'test-version')
  check(`timestamps on ${span.name}`, /^\d+$/.test(span.startTimeUnixNano) && BigInt(span.endTimeUnixNano) >= BigInt(span.startTimeUnixNano))
}

check('generation typed', value(generation1, 'langfuse.observation.type') === 'generation')
check('model recorded', value(generation1, 'langfuse.observation.model.name') === 'deepseek-chat')
check('provider recorded', value(generation1, 'gen_ai.system') === 'deepseek')
check('parameters recorded', JSON.parse(value(generation1, 'langfuse.observation.model.parameters')).temperature === 0.2)
check('generation parented by root', generation1.parentSpanId === root.spanId)
check('step 2 inherits the header model', value(generation2, 'langfuse.observation.model.name') === 'deepseek-chat')

const usage1 = JSON.parse(value(generation1, 'langfuse.observation.usage_details'))
check('usage buckets are exclusive', usage1.input === 1_200 && usage1.output === 42 && usage1.cache_read_input_tokens === 800)
check('usage total is the sum of buckets', usage1.total === 2_042, JSON.stringify(usage1))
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
check('generation output has assistant content', output1.role === 'assistant' && output1.content === 'Let me look at the test file.')
check('generation output has reasoning', output1.reasoning === 'Need to inspect the test.')
check('generation output has tool_calls', output1.tool_calls?.[0]?.function?.name === 'read')

check('two tool spans', tools.length === 2, String(tools.length))
check('tool input parsed', JSON.parse(value(tools[0], 'langfuse.observation.input')).file_path === 'test/login.test.ts')
check('tool result recorded', value(tools[0], 'langfuse.observation.output') === 'it("logs in") { ... }')
check('failed tool is an error', tools[1].status.code === 2 && value(tools[1], 'langfuse.observation.level') === 'ERROR')
check('failed tool keeps reason', tools[1].status.message === 'file unchanged')
check('tool is a sibling of its generation', tools[0].parentSpanId === root.spanId && tools[0].parentSpanId !== generation1.spanId)
check('tool records its step', value(tools[0], 'langfuse.observation.metadata.step') === '1')

const cfgFromFile = resolveConfig({ envFile: '/nonexistent/lf.env', publicKey: 'pk', secretKey: 'sk' })
check('env file option resolved', cfgFromFile.envFile === '/nonexistent/lf.env')
check('explicit keys win', cfgFromFile.publicKey === 'pk' && cfgFromFile.secretKey === 'sk')

if (live) {
  const liveCfg = resolveConfig({
    publicKey: 'pk-lf-811f08c9-f308-4340-9426-326ac47795d7',
    secretKey: 'sk-lf-cc64044b-66f0-4488-985a-ba309a5c25b3',
    environment: 'test',
    pricingMode: 'offPeak',
  })
  const exporter = __internals.createExporter(
    { ...liveCfg, debug: true },
    { info: message => console.log('[info]', message), warn: message => console.warn('[warn]', message) },
  )
  exporter.enqueue(spans)
  await exporter.drain()
  console.log('live trace id:', root.traceId)
  const auth = Buffer.from(`${liveCfg.publicKey}:${liveCfg.secretKey}`).toString('base64')
  for (let attempt = 0; attempt < 8; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 1_500))
    const url = new URL(`${liveCfg.baseUrl}/api/public/v2/observations`)
    url.searchParams.set('fields', 'core,basic,usage,io,model,metadata,metrics')
    url.searchParams.set('fromStartTime', new Date(base - 3_600_000).toISOString())
    url.searchParams.set('toStartTime', new Date(base + 3_600_000).toISOString())
    url.searchParams.set('traceId', root.traceId)
    const response = await fetch(url, { headers: { authorization: `Basic ${auth}` } })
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
        release: row.release,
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
