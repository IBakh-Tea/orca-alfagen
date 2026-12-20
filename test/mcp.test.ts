import { test, assert, mockHost, mountWorker } from 'orca/testing'
import { Readable } from 'node:stream'
import type { IncomingMessage } from 'node:http'
import { register } from '../src/worker.ts'
import { mcpTransport, readResult, readRpc, hubKey } from '../src/mcp-http.ts'
import type { HubTransport, HubTool } from '../src/mcp-http.ts'
import { McpHub } from '../src/mcp-hub.ts'
import { HubChats } from '../src/mcp-dialog.ts'
import type { ModelAnswer } from '../src/api.ts'
import { ClientError } from '../src/api.ts'
import type { HubChatStart, AgentReply, Service } from '../src/protocol.ts'
import { services } from '../src/protocol.ts'

const key = 'hub-credential-only-for-tests'
const api = 'model-key-only-for-tests'
const demo: HubTool = {
  name: 'jira_search',
  description: 'Поиск',
  schema: {
    type: 'object',
    properties: { jql: { type: 'string' } },
    required: ['jql'],
    additionalProperties: false
  },
  readOnly: true
}
const args = { jql: 'project = DEMO' }
const signal = new AbortController().signal
const input: HubChatStart = {
  hubChat: true,
  id: 'demo',
  messages: [{ role: 'user', content: 'Найди задачу DEMO' }],
  model: 'demo'
}
const call = (name: string, args: unknown): ModelAnswer => ({
  text: '',
  calls: [{ type: 'function', id: name, function: { name, arguments: JSON.stringify(args) } }]
})
const catalog = call('mcp_tools', { service: 'jira' })
const search = call('mcp_call', { service: 'jira', tool: demo.name, args })
const done = { text: 'Готово', calls: [] }
const initResult = { protocolVersion: '2025-06-18', capabilities: { tools: {} } }
const tool = {
  name: demo.name,
  inputSchema: demo.schema,
  description: 'Поиск',
  annotations: { readOnlyHint: true }
}
const envelope = (id: number, result: unknown) => JSON.stringify({ jsonrpc: '2.0', id, result })
function response(status: number, body: string, header: Record<string, string> = {}) {
  return Object.assign(Readable.from([body]), {
    statusCode: status,
    headers: { 'content-type': 'application/json', ...header }
  }) as unknown as IncomingMessage
}

test('streamable HTTP parses matching JSON and split SSE replies without processing server requests', async () => {
  const payload = envelope(5, { tools: [] })
  async function* events() {
    yield ': keepalive\r\n\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\r\n\r\n'
    yield 'data: ' + envelope(4, { other: true }) + '\n\n'
    yield 'event: message\r\ndata: ' + payload.slice(0, 8)
    yield payload.slice(8) + '\r\n\r\n'
  }
  assert.deepEqual(await readRpc(events(), 'text/event-stream; charset=utf-8', 5), JSON.parse(payload))
  async function* body(s: string) {
    yield s
  }
  await assert.rejects(readRpc(body(payload), 'text/html', 5))
  await assert.rejects(readRpc(body(payload), 'application/json', 4))
  await assert.rejects(readRpc(body('not json'), 'application/json', 4))
  await assert.rejects(readRpc(body('a'.repeat(2 * 1024 * 1024 + 1)), 'application/json', 4))
  for (const v of ['', '\n', 'bad key', 'more\nheaders', 'a'.repeat(1025), undefined])
    assert.throws(() => hubKey(v))
})
test('MCP negotiates its session, paginates tools and closes each isolated session', async () => {
  const steps: string[] = []
  const client = mcpTransport(async (ch, msg) => {
    assert.equal(ch.key, key)
    assert.equal(ch.service, 'jira')
    steps.push(msg ? String(msg.method) : 'close')
    if (msg?.method === 'initialize') {
      assert(!ch.session && !ch.version)
      return response(200, envelope(1, initResult), { 'mcp-session-id': 'private-session' })
    }
    assert.equal(ch.session, 'private-session')
    assert.equal(ch.version, '2025-06-18')
    if (msg === null) return response(204, '')
    if (msg.method === 'notifications/initialized') return response(202, '')
    if (msg.method === 'tools/list') {
      return msg.id === 2
        ? response(200, envelope(2, { tools: [tool], nextCursor: 'page2' }))
        : response(200, envelope(3, { tools: [{ ...tool, name: 'get_task' }] }))
    }
    assert.equal(msg.method, 'tools/call')
    assert.deepEqual(msg.params, { name: demo.name, arguments: args })
    return response(200, envelope(2, { content: [{ type: 'text', text: 'DEMO-1' }] }))
  })
  const tools = await client.list('jira', key, signal)
  assert.deepEqual(
    tools.map((t) => t.name),
    ['jira_search', 'get_task']
  )
  assert(tools[0].readOnly)
  const result = await client.call('jira', key, demo.name, args, signal)
  assert.equal(result.text, 'DEMO-1')
  assert.deepEqual(steps, [
    'initialize',
    'notifications/initialized',
    'tools/list',
    'tools/list',
    'close',
    'initialize',
    'notifications/initialized',
    'tools/call',
    'close'
  ])
})
test('MCP rejects redirects, unknown origins, bad session IDs, oversized responses and retries no external calls', async () => {
  for (const item of [
    response(302, '', { location: 'https://example.invalid' }),
    response(401, key),
    response(200, envelope(1, initResult), { 'mcp-session-id': 'bad\nheader' }),
    response(200, envelope(1, { capabilities: {}, protocolVersion: 'bad' }))
  ]) {
    let hits = 0
    const client = mcpTransport(async () => {
      hits++
      return item
    })
    await assert.rejects(client.list('__proto__' as Service, key, signal))
    assert.equal(hits, 0)
    await assert.rejects(client.list('jira', key, signal), (e) => !String(e).includes(key))
    assert.equal(hits, 1)
  }
  let calls = 0
  const client = mcpTransport(async (_, msg) => {
    if (msg?.method === 'initialize') return response(200, envelope(1, initResult))
    if (msg?.method === 'notifications/initialized') return response(202, '')
    calls++
    throw new Error('redacted ' + key)
  })
  await assert.rejects(
    client.call('jira', key, demo.name, args, signal),
    (e) => !String(e).includes(key)
  )
  assert.equal(calls, 1)
})
test('results are text only, bounded, and keep error status', () => {
  const r = readResult({
    isError: true,
    content: [
      { type: 'image', data: 'private-binary' },
      { type: 'resource_link', uri: 'file://secret' },
      { type: 'text', text: 'OK' }
    ]
  })
  assert(
    r.failed &&
      r.truncated &&
      r.text.includes('OK') &&
      !r.text.includes('private-binary') &&
      !r.text.includes('file://')
  )
  assert.equal(readResult({ structuredContent: { amount: 4 } }).text, '{"amount":4}')
  assert.equal(readResult({ content: [{ type: 'text', text: 'a'.repeat(51000) }] }).text.length, 51000)
})
function fixture() {
  let value: string | null = key
  const reads: Service[] = []
  const actions: string[] = []
  const transport: HubTransport = {
    list: async (service, provided) => {
      reads.push(service)
      if (provided === 'invalid-key') throw Error('private ' + provided)
      if (provided === 'partial-key' && service !== 'jira') throw new ClientError('Нет доступа')
      return [{ ...demo, description: 'test ' + provided }]
    },
    call: async (service, provided, name, params, s) => {
      s.throwIfAborted()
      assert.equal(provided, key)
      assert.equal(name, demo.name)
      assert.deepEqual(params, args)
      actions.push(service)
      return {
        failed: false,
        truncated: false,
        text: 'DEMO-1 ' + provided + ' ' + api + '\nAuthorization: Bearer abcsecret'
      }
    }
  }
  const hub = new McpHub(
    {
      get: async () => value,
      set: async (k) => {
        value = k
      },
      forget: async () => {
        value = null
      }
    },
    transport
  )
  return {
    hub,
    reads,
    actions,
    transport,
    rotate: () => {
      value = 'new-value-never-approved'
    }
  }
}

test('verified platform key is stored independently from the model secret and bad credentials do not replace it', async () => {
  const { transport } = fixture()
  const host = mockHost({ results: { 'secrets.protection': { status: 'os-keyring' } } })
  const worker = await mountWorker(
    {
      default: (orca) =>
        register(orca, {
          listModels: async () => ['test'],
          complete: async () => ({ text: '', truncated: false }),
          hub: transport
        })
    },
    { host }
  )
  try {
    assert((await worker.request('models', { key: api, remember: true })).ok)
    const status = await worker.request('mcp.connect', { key })
    assert(status.ok && status.data.connected)
    assert.deepEqual(
      status.data.servers.map((t) => t.id),
      Object.keys(services)
    )
    assert(!JSON.stringify(status).includes(key))
    const failed = await worker.request('mcp.connect', { key: 'invalid-key' })
    assert(!failed.ok && !JSON.stringify(failed).includes('invalid-key'))
    assert.deepEqual(host.data().secrets, { 'alfagen-api-key': api, 'alfagen-mcp-key': key })
    assert((await worker.request('mcp.forget')).ok)
    assert.deepEqual(host.data().secrets, { 'alfagen-api-key': api })
    assert.deepEqual(host.data().storage, {})
    assert.deepEqual(worker.logs, [])
  } finally {
    await worker.deactivate()
  }
})
test('one inaccessible service cannot prevent an accessible MCP connection and no stored key is returned', async () => {
  const { hub } = fixture()
  const status = await hub.connect('partial-key', signal)
  assert(status.connected)
  assert.equal(status.servers.filter((s) => s.names).length, 1)
  assert.equal(status.servers.filter((s) => s.error).length, 5)
  assert(!JSON.stringify(status).includes('partial-key'))
  await hub.forget()
  assert(!(await hub.status()).connected)
  await assert.rejects(hub.list('jira', signal))
})
test('tool and argument validation never accepts unknown services, unlisted tools, unsafe keys or changed credentials', async () => {
  const { hub, actions, rotate } = fixture()
  for (const unsafe of [
    {},
    { jql: false },
    { jql: api },
    { jql: key },
    { jql: 'a', token: 'abc' },
    { jql: 'a', authorization: 'test' },
    JSON.parse('{"jql":"project = X","__proto__":{}}')
  ]) {
    await assert.rejects(hub.prepare('jira', demo.name, unsafe, api, signal))
  }
  await assert.rejects(hub.prepare('jira', 'unlisted', args, api, signal))
  await assert.rejects(hub.prepare('other' as Service, demo.name, args, api, signal))
  const { ticket, tool } = await hub.prepare('jira', demo.name, args, api, signal)
  assert(!tool.description.includes(key))
  rotate()
  await assert.rejects(hub.execute(ticket, api, signal))
  assert.equal(actions.length, 0)
})
test('model approvals are single use, bound to the exact panel and request and never grant other calls', async () => {
  for (const mode of ['yes', 'no', 'wrong', 'terminal', 'cancel', 'changed']) {
    const { hub, actions, rotate } = fixture()
    const turns = [catalog, search, done]
    const chat = new HubChats(hub, async (_, request) => {
      assert(!JSON.stringify(request).includes(key))
      assert(!JSON.stringify(request).includes(api))
      assert(!JSON.stringify(request).includes('abcsecret'))
      assert(!JSON.stringify(request).includes('read_file'))
      if (turns.length === 1) assert(JSON.stringify(request).includes('DEMO-1'))
      return turns.shift()!
    })
    const first = await chat.step('panel', input, api, signal)
    assert(first.more && !first.hubPrompt)
    const ask = await chat.step('panel', { run: first.run }, api, signal)
    assert(ask.more && ask.hubPrompt)
    assert.equal(actions.length, 0)
    assert.deepEqual(JSON.parse(ask.hubPrompt.parameters), args)
    const decision = {
      run: ask.run,
      hubDecision: { id: mode === 'wrong' ? 'other' : ask.hubPrompt.id, approved: mode !== 'no' }
    }
    await assert.rejects(chat.step('wrong-panel', decision, api, signal))
    if (mode === 'cancel') chat.cancel('panel', ask.run)
    if (mode === 'changed') rotate()
    if (mode === 'wrong' || mode === 'cancel')
      await assert.rejects(chat.step('panel', decision, api, signal))
    else if (mode === 'terminal')
      await assert.rejects(
        chat.step(
          'panel',
          { run: ask.run, decision: { command: 'npm test', approved: true } },
          api,
          signal
        )
      )
    else {
      const reply: AgentReply = await chat.step('panel', decision, api, signal)
      if (mode === 'yes') {
        assert(reply.more && !reply.hubPrompt)
        const end = await chat.step('panel', { run: reply.run }, api, signal)
        assert(!end.more && end.text === 'Готово')
      } else if (mode === 'no') assert(!reply.more && reply.text.includes('отклонён'))
      else
        assert(
          !reply.more &&
            reply.text.includes('проверьте результат') &&
            reply.actions.join('').includes('не подтверждён')
        )
    }
    await assert.rejects(chat.step('panel', decision, api, signal))
    assert.equal(actions.length, mode === 'yes' ? 1 : 0)
  }
})

test('hub filters credentials before shortening long replies and descriptions', async () => {
  const { hub, transport } = fixture()
  transport.list = async () => [{ ...demo, description: 'x'.repeat(1195) + key }]
  transport.call = async () => ({
    text: 'a'.repeat(23994) + api + ' ' + key,
    truncated: false,
    failed: false
  })
  const { ticket, tool } = await hub.prepare('jira', demo.name, args, api, signal)
  assert(!tool.description.includes(key.slice(0, 4)))
  const r = await hub.execute(ticket, api, signal)
  assert(r.ok && r.truncated && r.untrustedData.length === 24000)
  assert(!r.untrustedData.includes(api.slice(0, 5)))
})
test('unconfirmed external actions end a chat without a further model request or replay', async () => {
  const { hub, transport } = fixture()
  let calls = 0
  transport.call = async () => {
    calls++
    throw Error('interrupted')
  }
  const turns = [catalog, search, done]
  const chats = new HubChats(hub, async () => turns.shift()!)
  const first = await chats.step('panel', input, api, signal)
  assert(first.more)
  const next = await chats.step('panel', { run: first.run }, api, signal)
  assert(next.more && next.hubPrompt)
  const last = await chats.step(
    'panel',
    { run: next.run, hubDecision: { id: next.hubPrompt.id, approved: true } },
    api,
    signal
  )
  assert(!last.more && last.text.includes('не подтверждён'))
  assert.equal(calls, 1)
  assert.equal(turns.length, 1)
})
