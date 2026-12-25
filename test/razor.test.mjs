import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const plugin = require('../src/index.js')
const { countTokens, entryText, groupRuns, projectContext, sessionBusy, deleteEntries, usageMemo } = plugin.__internals

// ── 纯函数 ───────────────────────────────────────────────────────────────

test('countTokens golden values on the cl100k_base ranks', () => {
  assert.deepEqual(countTokens('hello world'), { tokens: 2, mode: 'cl100k' })
  assert.deepEqual(countTokens('自动续跑：会话结束后自动继续执行'), { tokens: 18, mode: 'cl100k' })
  assert.deepEqual(countTokens(''), { tokens: 0, mode: 'cl100k' })
  assert.deepEqual(countTokens(undefined), { tokens: 0, mode: 'cl100k' })
})

test('countTokens memoizes repeated text', () => {
  const text = 'memo probe for the razor token counter'
  usageMemo.delete(text)
  const before = usageMemo.size
  countTokens(text)
  assert.equal(usageMemo.size, before + 1)
  countTokens(text)
  assert.equal(usageMemo.size, before + 1)
})

test('entryText extracts model-facing text from the three surface types', () => {
  assert.equal(entryText({ type: 'user/message', data: { content: [{ type: 'text', text: 'hello' }, { type: 'text', text: 'world' }] } }), 'hello\nworld')
  assert.equal(entryText({ type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: 'think' }, { type: 'text', text: 'answer' }] } } }), 'think\nanswer')
  assert.equal(entryText({
    type: 'tool/result',
    data: { message: { content: [{ type: 'tool-result', toolCallId: 'c1', content: [{ type: 'text', text: 'tool output' }] }] } },
  }), 'tool output')
  // 未知块保守跳过、缺字段不炸
  assert.equal(entryText({ type: 'user/message', data: { content: [{ type: 'image', url: 'x' }] } }), '')
  assert.equal(entryText({ type: 'tool/call', data: { name: 'x' } }), '')
})

test('groupRuns groups by surface adjacency and rejects unknown seqs', () => {
  const nodes = [10, 11, 12, 20, 25, 30, 31]
  assert.deepEqual(groupRuns(nodes, [10, 12, 11]), [[10, 11, 12]])
  assert.deepEqual(groupRuns(nodes, [20, 10, 31, 30]), [[10], [20], [30, 31]])
  assert.deepEqual(groupRuns(nodes, [12]), [[12]])
  assert.throws(() => groupRuns(nodes, [99]), /not on current surface/)
})

test('sessionBusy detects an open turn bracket', () => {
  const idle = { events: [{ type: 'turn/start', seq: 0 }, { type: 'turn/end', seq: 5 }] }
  const busy = { events: [{ type: 'turn/start', seq: 0 }, { type: 'turn/end', seq: 5 }, { type: 'turn/start', seq: 9 }] }
  assert.equal(sessionBusy(idle), false)
  assert.equal(sessionBusy(busy), true)
})

// ── fake session / HTTP harness ─────────────────────────────────────────

let uid = 0
const userMessage = (text) => ({ id: 'm' + (++uid), role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const toolResult = (callId, text) => ({
  id: 'm' + (++uid), role: 'user',
  content: [{ type: 'tool-result', toolCallId: callId, content: [{ type: 'text', text }] }],
  source: { kind: 'tool', callId },
})

/** 内存版 Session：append 复刻 surface fold 的最小语义（replace 影子化 + 追加）。
 *  hostShape: 'events'（旧宿主，events 数组属性）| 'snapshot'（0.1.5+，snapshotEvents() 且无 events 属性）。 */
function fakeSession({ id = 's-1', cwd = '/tmp/demo', events = [], nodes = null, hostShape = 'events' } = {}) {
  const log = events.map((e, i) => ({ seq: i, time: '2026-09-02T00:00:0' + (i % 10) + 'Z', ...e }))
  const surface = { nodes: nodes ?? log.filter((e) => ['user/message', 'assistant/message', 'tool/result'].includes(e.type)).map((e) => e.seq) }
  const session = {
    id,
    header: { id, createdAt: 1700000000000, cwd },
    surface,
    append(type, data, opts = {}) {
      const seq = log.length
      const eligible = type === 'user/message' || type === 'assistant/message' || type === 'tool/result'
      const op = opts.surfaceOp
      if (eligible && op === undefined) throw new Error(`session event "${type}" is surface-eligible and requires a surfaceOp marker`)
      if (eligible && op && op.op === 'replace') {
        // 复刻宿主 isReplaceOp 的严格键名校验（issue #6）：恰好三键 op/startSeq/endSeq
        if (Object.keys(op).length !== 3 || !Object.hasOwn(op, 'op') || !Object.hasOwn(op, 'startSeq') || !Object.hasOwn(op, 'endSeq')) {
          throw new Error(`session event "${type}" carries an invalid replace surfaceOp`)
        }
        const idxStart = surface.nodes.indexOf(op.startSeq)
        const idxEnd = surface.nodes.indexOf(op.endSeq)
        if (idxStart === -1 || idxEnd === -1 || idxStart > idxEnd) throw new Error('surface replace: invalid range')
        const shadowed = surface.nodes.slice(idxStart, idxEnd + 1)
        for (const need of shadowed) if (!opts.sourceEventSeqs.includes(need)) throw new Error('sourceEventSeqs must include every shadowed surface node')
        surface.nodes = [...surface.nodes.slice(0, idxStart), seq, ...surface.nodes.slice(idxEnd + 1)]
      } else if (eligible) {
        surface.nodes = [...surface.nodes, seq]
      }
      log.push({ type, data, seq, time: '2026-09-02T00:09:59Z', ...(op === 'append' ? { surfaceOp: 'append' } : {}), ...(op && op.op === 'replace' ? { surfaceOp: op, sourceEventSeqs: opts.sourceEventSeqs } : {}) })
      return { seq }
    },
  }
  if (hostShape === 'snapshot') session.snapshotEvents = () => log
  else session.events = log
  return session
}

function setupPlugin({ sessions = new Map(), rejection, mode = 'legacy', peer, connection } = {}) {
  let handler
  let route
  const authCalls = { requestRejection: 0, admit: 0 }
  const defaultConnection = mode === 'new'
    ? {
        requestRejection: () => { authCalls.requestRejection += 1; return 403 },
        admit: () => { authCalls.admit += 1; return { rejection: 403 } },
      }
    : {
        requestRejection: () => { authCalls.requestRejection += 1; return rejection },
      }
  const ctx = {
    sessions: {
      get: (id) => sessions.get(id),
      list: () => [...sessions.values()],
    },
    webServer: { register: (r) => { route = r; handler = r.handler } },
    connection: connection !== undefined ? connection : defaultConnection,
    effect: (fn) => fn(),
    logger: { warn: () => {} },
  }
  plugin.apply(ctx, {})
  const call = async (method, url, body, options = {}) => {
    const req = new EventEmitter()
    req.method = method
    req.url = url
    const chunks = []
    const res = {
      writeHead(status, headers) {
        chunks.status = status
        chunks.headers = {}
        for (const [k, v] of Object.entries(headers || {})) chunks.headers[k.toLowerCase()] = v
      },
      end(chunk) { chunks.body = chunk === undefined ? '' : String(chunk) },
    }
    setTimeout(() => {
      if (body !== undefined) req.emit('data', Buffer.from(JSON.stringify(body)))
      req.emit('end')
    }, 5)
    if (mode === 'new' || options.mode === 'new') {
      const targetPeer = Object.prototype.hasOwnProperty.call(options, 'peer') ? options.peer : peer
      await handler(req, res, targetPeer)
    } else {
      await handler(req, res)
    }
    let payload
    if (chunks.body) {
      try { payload = JSON.parse(chunks.body) } catch { /* 非 JSON 响应由原始体断言负责 */ }
    }
    return { status: chunks.status, headers: chunks.headers || {}, body: chunks.body, payload }
  }
  return { call, route, authCalls, ctx }
}

const demoEvents = () => [
  { type: 'turn/start', data: { turn: 0 } },
  { type: 'user/message', data: userMessage('please help me refactor the parser module') },
  { type: 'assistant/message', data: { turn: 0, step: 0, message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'I will read the parser sources first.' }], source: { kind: 'model', provider: 'deepseek', model: 'v4' } }, usage: { inputTokens: 1200, outputTokens: 40 } } },
  { type: 'tool/result', data: { turn: 0, step: 1, message: toolResult('c1', 'search results: parser.ts line 12 referenced everywhere') } },
  { type: 'turn/end', data: { turn: 0 } },
]

test('GET /sessions lists sessions with light metadata', async () => {
  const s = fakeSession({ id: 's-abc', events: demoEvents() })
  const { call } = setupPlugin({ sessions: new Map([[s.id, s]]) })
  const res = await call('GET', '/context-razor/api/sessions')
  assert.equal(res.status, 200)
  assert.equal(res.payload.sessions.length, 1)
  const row = res.payload.sessions[0]
  assert.equal(row.id, 's-abc')
  assert.equal(row.cwd, '/tmp/demo')
  assert.equal(row.nodes, 3)
  assert.equal(row.busy, false)
})

test('GET /context projects every surface entry with tokens, tool name and source', async () => {
  // tool/call 不占 surface，但按 callId 关联出工具名；末尾追加避免影响删除类用例的 seq
  const events = demoEvents().concat([
    { type: 'tool/call', data: { turn: 0, step: 1, callId: 'c1', name: 'Read', arguments: '{"path":"parser.ts"}' } },
    { type: 'user/message', data: { id: 'inj', role: 'user', content: [{ type: 'text', text: 'injected context' }], source: { kind: 'plugin', plugin: '@weibaohui/dsh-continue', form: 'notice' } } },
  ])
  const s = fakeSession({ id: 's-ctx', events })
  const { call } = setupPlugin({ sessions: new Map([[s.id, s]]) })
  const res = await call('GET', '/context-razor/api/context?session=s-ctx')
  assert.equal(res.status, 200)
  assert.equal(res.payload.entries.length, 4)
  assert.equal(res.payload.encoder, 'cl100k')
  assert.ok(res.payload.totalTokens > 0)
  const [user, assistant, tool] = res.payload.entries
  assert.deepEqual([user.kind, assistant.kind, tool.kind], ['user', 'assistant', 'tool'])
  assert.equal(user.preview, 'please help me refactor the parser module')
  assert.equal(assistant.usage.input, 1200)
  assert.equal(assistant.usage.output, 40)
  assert.equal(tool.tool, 'Read') // tool/result ← tool/call 按 callId 关联
  assert.equal(user.sourceKind, 'user')
  const injected = res.payload.entries.find((e) => e.sourceKind === 'plugin')
  assert.equal(injected.sourcePlugin, '@weibaohui/dsh-continue')
  assert.equal(injected.sourceForm, 'notice')
  assert.ok(assistant.tokens > 0 && tool.tokens > 0)
  const unknown = await call('GET', '/context-razor/api/context?session=nope')
  assert.equal(unknown.status, 404)
})

test('GET /context normalizes format v4 producer-owned source kind (dsh-kb#1 write shape)', async () => {
  // v4 宿主上插件新写入是 kind:'plugin:<名>'（裸包装已退役）——投影必须归一化出
  // sourceKind 'plugin' + sourcePlugin '<名>'，而不是把整串当 kind、plugin 丢成 undefined
  const events = demoEvents().concat([
    { type: 'user/message', data: { id: 'inj4', role: 'user', content: [{ type: 'text', text: 'notice marker' }], source: { kind: 'plugin:@weibaohui/context-razor', form: 'notice', summary: '已删除 1 条历史' } } },
  ])
  const s = fakeSession({ id: 's-v4', events })
  const { call } = setupPlugin({ sessions: new Map([[s.id, s]]) })
  const res = await call('GET', '/context-razor/api/context?session=s-v4')
  assert.equal(res.status, 200)
  const injected = res.payload.entries.find((e) => e.sourceKind === 'plugin')
  assert.ok(injected, 'producer-owned row must project sourceKind plugin')
  assert.equal(injected.sourcePlugin, '@weibaohui/context-razor')
  assert.equal(injected.sourceForm, 'notice')
  // 详情端点同款投影（/api/entry?session=&seq=）
  const seq = injected.seq
  const detail = await call('GET', `/context-razor/api/entry?session=s-v4&seq=${seq}`)
  assert.equal(detail.status, 200)
  assert.equal(detail.payload.sourceKind, 'plugin')
  assert.equal(detail.payload.sourcePlugin, '@weibaohui/context-razor')
})

test('POST /delete shadows one contiguous run via prune + replace', async () => {
  const s = fakeSession({ id: 's-del', events: demoEvents() })
  const { call } = setupPlugin({ sessions: new Map([[s.id, s]]) })
  const res = await call('POST', '/context-razor/api/delete', { session: 's-del', seqs: [2, 3] })
  assert.equal(res.status, 200)
  assert.equal(res.payload.removed, 2)
  assert.equal(res.payload.runs.length, 1)
  const run = res.payload.runs[0]
  assert.deepEqual([run.start, run.end, run.count], [2, 3, 2])
  assert.ok(run.tokens > 0)
  // 日志：prune 先行，replace 随后且 sourceEventSeqs 覆盖被影子节点
  const prune = s.events[5]
  const replace = s.events[6]
  assert.equal(prune.type, 'compaction/prune')
  assert.deepEqual(prune.data.shadowedSeqs, [2, 3])
  assert.deepEqual(prune.data.shadowedRange, { start: 2, end: 3 })
  assert.equal(prune.data.shadowedTokenCount, run.tokens)
  assert.equal(replace.type, 'user/message')
  // issue #6：宿主 isReplaceOp 只接受恰好三键 op/startSeq/endSeq（start/end 键名直接抛
  // invalid replace surfaceOp），且两个 seq 必须过 isEventSeq 校验
  assert.deepEqual(replace.surfaceOp, { op: 'replace', startSeq: 2, endSeq: 3 })
  assert.deepEqual(Object.keys(replace.surfaceOp).sort(), ['endSeq', 'op', 'startSeq'])
  assert.ok(Number.isSafeInteger(replace.surfaceOp.startSeq) && Number.isSafeInteger(replace.surfaceOp.endSeq))
  assert.deepEqual(replace.sourceEventSeqs, [2, 3])
  // dsh-kb#1：v4 宿主写路径必须是 producer-owned kind:'plugin:<名>'，裸包装会抛 SessionFormatError
  assert.equal(replace.data.source.kind, 'plugin:@weibaohui/context-razor')
  assert.equal(replace.data.source.form, 'notice')
  assert.match(replace.data.source.summary, /已删除 2 条/)
  assert.match(replace.data.content[0].text, /已被用户删除/)
  // surface：被影子节点移除，标记节点补位（turn/end 本就不在 surface 上）
  assert.deepEqual(s.surface.nodes, [1, 6])
})

test('POST /delete splits non-contiguous selection into one replace per run', async () => {
  const events = demoEvents().concat([
    { type: 'user/message', data: userMessage('second prompt') },
  ])
  const s = fakeSession({ id: 's-multi', events })
  const { call } = setupPlugin({ sessions: new Map([[s.id, s]]) })
  const res = await call('POST', '/context-razor/api/delete', { session: 's-multi', seqs: [1, 2, 5] })
  assert.equal(res.status, 200)
  assert.equal(res.payload.runs.length, 2)
  assert.equal(res.payload.removed, 3)
  // prune/replace 交替出现，共 4 个新事件
  assert.deepEqual(s.events.slice(6).map((e) => e.type), ['compaction/prune', 'user/message', 'compaction/prune', 'user/message'])
})

test('POST /delete refuses busy sessions and unknown seqs', async () => {
  const busy = fakeSession({ id: 's-busy', events: demoEvents().concat([{ type: 'turn/start', data: { turn: 1 } }]) })
  const ok = fakeSession({ id: 's-ok', events: demoEvents() })
  const { call } = setupPlugin({ sessions: new Map([[busy.id, busy], [ok.id, ok]]) })
  const busyRes = await call('POST', '/context-razor/api/delete', { session: 's-busy', seqs: [1] })
  assert.equal(busyRes.status, 409)
  assert.match(busyRes.payload.error, /busy/)
  const badSeq = await call('POST', '/context-razor/api/delete', { session: 's-ok', seqs: [999] })
  assert.equal(badSeq.status, 409)
  assert.match(badSeq.payload.error, /not on current surface/)
  const badBody = await call('POST', '/context-razor/api/delete', { session: 's-ok', seqs: [] })
  assert.equal(badBody.status, 400)
})

test('deleteEntries through the exported helper matches the route behavior', () => {
  const s = fakeSession({ id: 's-helper', events: demoEvents() })
  const result = deleteEntries(s, [1])
  assert.equal(result.removed, 1)
  assert.deepEqual(s.surface.nodes, [6, 2, 3])
})

test('host 0.1.5 shape (snapshotEvents, no events property) drives the full flow', async () => {
  const s = fakeSession({ id: 's-new', events: demoEvents(), hostShape: 'snapshot' })
  assert.equal(s.events, undefined) // 新宿主已移除该属性，插件不得依赖
  const { call } = setupPlugin({ sessions: new Map([[s.id, s]]) })
  const listed = await call('GET', '/context-razor/api/sessions')
  assert.equal(listed.payload.sessions[0].nodes, 3)
  assert.equal(listed.payload.sessions[0].busy, false)
  const projected = await call('GET', '/context-razor/api/context?session=s-new')
  assert.equal(projected.status, 200)
  assert.equal(projected.payload.entries.length, 3)
  const deleted = await call('POST', '/context-razor/api/delete', { session: 's-new', seqs: [1, 2] })
  assert.equal(deleted.status, 200)
  assert.equal(deleted.payload.removed, 2)
  const after = await call('GET', '/context-razor/api/context?session=s-new')
  assert.equal(after.payload.entries.length, 2) // 剩 tool/result + 替换 marker
  const marker = after.payload.entries.find((e) => e.sourcePlugin === '@weibaohui/context-razor')
  assert.ok(marker, 'replacement marker visible on the surface')
})

test('every route sits behind the connection trust fence', async () => {
  const env = setupPlugin({ rejection: 401 })
  const res = await env.call('GET', '/context-razor/api/sessions')
  assert.equal(res.status, 401, 'unauthenticated listing is refused before any work')
})

// ── DSH 0.3 宿主鉴权契约（issue #7）──────────────────────────────────────

const ownerPeer = () => ({ principal: { kind: 'owner' }, signal: new AbortController().signal })

function assertJsonError(res, status, pattern) {
  assert.equal(res.status, status)
  assert.match(res.headers['content-type'] || '', /^application\/json/)
  assert.match(res.headers['cache-control'] || '', /no-store/)
  assert.notEqual(res.body, '', '拒绝响应必须是非空 JSON')
  assert.ok(res.payload && typeof res.payload === 'object', '拒绝响应必须是 JSON 对象')
  assert.equal(typeof res.payload.error, 'string')
  assert.ok(res.payload.error.length > 0)
  if (pattern) assert.match(res.payload.error, pattern)
}

test('新宿主：路由声明 auth required，owner peer 放行且不调用旧 connection API', async () => {
  const env = setupPlugin({ mode: 'new', peer: ownerPeer() })
  assert.equal(env.route.auth, 'required')
  assert.equal(env.route.path, '/context-razor/api')
  const res = await env.call('GET', '/context-razor/api/sessions')
  assert.equal(res.status, 200)
  assert.match(res.headers['content-type'] || '', /^application\/json/)
  assert.deepEqual(res.payload.sessions, [])
  assert.deepEqual(env.authCalls, { requestRejection: 0, admit: 0 })
})

test('新宿主：无 peer / 非 owner / 已中止 peer 返回非空 JSON 403/401', async () => {
  const env = setupPlugin({ mode: 'new' })
  const cases = [
    { peer: undefined, status: 403, pattern: /peer/i },
    { peer: null, status: 403, pattern: /peer/i },
    { peer: {}, status: 403, pattern: /owner/i },
    { peer: { principal: { kind: 'user' } }, status: 403, pattern: /owner/i },
    { peer: { principal: { kind: 'owner' }, signal: AbortSignal.abort() }, status: 401, pattern: /unauthorized/i },
  ]
  for (const item of cases) {
    const res = await env.call('GET', '/context-razor/api/sessions', undefined, { peer: item.peer })
    assertJsonError(res, item.status, item.pattern)
  }
  assert.deepEqual(env.authCalls, { requestRejection: 0, admit: 0 })
})

test('新宿主：connection getter 抛错也不影响 owner peer 放行', async () => {
  const env = setupPlugin({ mode: 'new', peer: ownerPeer() })
  Object.defineProperty(env.ctx, 'connection', {
    configurable: true,
    get() { throw new Error('connection getter exploded') },
  })
  const res = await env.call('GET', '/context-razor/api/sessions')
  assert.equal(res.status, 200)
  assert.deepEqual(res.payload.sessions, [])
})

test('旧宿主：requestRejection 状态码保留且拒绝返回非空 JSON', async () => {
  for (const status of [401, 403, 503]) {
    const env = setupPlugin({ rejection: status })
    const res = await env.call('GET', '/context-razor/api/sessions')
    assertJsonError(res, status, status === 401 ? /unauthorized/i : status === 503 ? /unavailable/i : /forbidden/i)
    assert.deepEqual(env.authCalls, { requestRejection: 1, admit: 0 })
  }
  const allowed = setupPlugin({ rejection: undefined })
  const ok = await allowed.call('GET', '/context-razor/api/sessions')
  assert.equal(ok.status, 200)
  assert.deepEqual(allowed.authCalls, { requestRejection: 1, admit: 0 })
})

test('旧宿主：非法状态码回落 403 而非透传', async () => {
  for (const rejection of [null, true, 302, 600, 'denied', 0, NaN]) {
    const env = setupPlugin({ rejection })
    const res = await env.call('GET', '/context-razor/api/sessions')
    assertJsonError(res, 403, /forbidden/i)
  }
})

test('旧宿主：仅有 admit() 无 requestRejection 时 fail-closed 403', async () => {
  const env = setupPlugin({
    connection: { admit: () => ({}) },
  })
  const res = await env.call('GET', '/context-razor/api/sessions')
  assertJsonError(res, 403, /peer/i)
})

test('旧宿主：connection 缺失或无鉴权 API 时放行', async () => {
  for (const connection of [undefined, null, {}, { requestRejection: 'not-a-function' }]) {
    const env = setupPlugin({ connection })
    const res = await env.call('GET', '/context-razor/api/sessions')
    assert.equal(res.status, 200)
    assert.deepEqual(res.payload.sessions, [])
  }
})

test('旧宿主：connection 访问抛错或 requestRejection 抛错时 fail-closed 403 JSON', async () => {
  const throwingCall = setupPlugin({
    connection: { requestRejection: () => { throw new Error('trust service exploded') } },
  })
  assertJsonError(await throwingCall.call('GET', '/context-razor/api/sessions'), 403, /trust check failed/i)

  const throwingGetter = setupPlugin({})
  Object.defineProperty(throwingGetter.ctx, 'connection', {
    configurable: true,
    get() { throw new Error('connection getter exploded') },
  })
  assertJsonError(await throwingGetter.call('GET', '/context-razor/api/sessions'), 403, /trust check failed/i)
})

test('旧宿主：requestRejection / admit getter 抛错时 fail-closed 403 JSON', async () => {
  const throwingRequestRejection = setupPlugin({
    connection: {
      get requestRejection() { throw new Error('requestRejection getter exploded') },
    },
  })
  assertJsonError(
    await throwingRequestRejection.call('GET', '/context-razor/api/sessions'),
    403,
    /trust check failed/i,
  )

  const throwingAdmit = setupPlugin({
    connection: {
      requestRejection: undefined,
      get admit() { throw new Error('admit getter exploded') },
    },
  })
  assertJsonError(
    await throwingAdmit.call('GET', '/context-razor/api/sessions'),
    403,
    /trust check failed/i,
  )
})

test('旧宿主：requestRejection 可用时不读取 admit getter', async () => {
  const env = setupPlugin({
    connection: {
      requestRejection: () => undefined,
      get admit() { throw new Error('admit getter exploded') },
    },
  })
  const res = await env.call('GET', '/context-razor/api/sessions')
  assert.equal(res.status, 200)
  assert.deepEqual(res.payload.sessions, [])
})
