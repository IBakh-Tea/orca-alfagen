import { test, assert } from 'orca/testing'
import { request } from 'node:http'
import { DshRelay } from '../src/dsh-relay.ts'
import type { Forward } from '../src/dsh-relay.ts'
import { ClientError } from '../src/api.ts'

const token = 'a'.repeat(64)
const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }
const task = { model: 'one', messages: [{ role: 'user', content: 'hi' }], stream: true }
const url = '/v1/chat/completions'
function stream(pieces: (string | Uint8Array)[], type = 'text/event-stream') {
  return {
    headers: { 'content-type': type, 'set-cookie': ['must-not-leak'], 'x-trace-id': 'private' },
    async *[Symbol.asyncIterator]() {
      yield* pieces
    }
  }
}
async function fixture(send: Forward, fn: (base: string, relay: DshRelay) => Promise<void>) {
  const relay = new DshRelay(token, send)
  try {
    const port = await relay.start(0)
    relay.allow(['one', 'org/two'])
    await fn('http://127.0.0.1:' + port, relay)
  } finally {
    relay.close()
  }
}
const post = (base: string, body: unknown, extra: Record<string, string> = {}) =>
  fetch(base + url, {
    method: 'POST',
    headers: { ...headers, ...extra },
    body: typeof body === 'string' ? body : JSON.stringify(body)
  })

test('DSH accepts only authenticated local clients, exact paths, valid models and bounded JSON', async () => {
  let sends = 0
  await fixture(
    async () => {
      sends++
      throw Error()
    },
    async (base, relay) => {
      const get = (path: string, extra?: Record<string, string>) =>
        fetch(base + path, { headers: extra })
      assert.equal((await get('/v1/models')).status, 401)
      assert.equal(
        (await get('/v1/models', { ...headers, Authorization: 'Bearer ' + 'b'.repeat(64) })).status,
        401
      )
      assert.equal(
        (await get('/v1/models', { ...headers, Origin: 'https://example.test' })).status,
        401
      )
      const foreign = await new Promise<number | undefined>((resolve, reject) => {
        request(base + '/v1/models', { headers: { ...headers, Host: 'example.test' } }, (res) => {
          res.resume()
          resolve(res.statusCode)
        })
          .on('error', reject)
          .end()
      })
      assert.equal(foreign, 401)
      assert.equal((await get('/v1/models?key=other', headers)).status, 404)
      assert.equal((await get('/v1/other', headers)).status, 404)
      const models = await get('/v1/models', headers)
      assert.equal(models.headers.get('access-control-allow-origin'), null)
      assert.equal(models.headers.get('cache-control'), 'no-store')
      assert.deepEqual(
        ((await models.json()) as { data: { id: string }[] }).data.map((m) => m.id),
        ['one', 'org/two']
      )
      assert.equal((await post(base, task, { 'Content-Type': 'text/plain' })).status, 415)
      assert.equal((await post(base, 'bad')).status, 400)
      assert.equal((await post(base, { ...task, stream: 'wrong' })).status, 400)
      assert.equal((await post(base, { ...task, messages: [] })).status, 400)
      assert.equal((await post(base, { ...task, model: 'third' })).status, 404)
      assert.equal((await post(base, 'x'.repeat(8 * 1024 * 1024 + 1))).status, 413)
      relay.allow(['next'])
      assert.equal((await post(base, task)).status, 404)
      assert.equal(sends, 0)
    }
  )
})

test('split EVC events normalize to SSE with tool calls, no request overrides or upstream headers', async () => {
  const tools = [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }]
  const tool_calls = [
    { index: 0, id: 'id1', type: 'function', function: { name: 'lookup', arguments: '{}' } }
  ]
  const packet = {
    choices: [{ index: 0, delta: { content: 'Ответ', tool_calls }, finish_reason: 'tool_calls' }]
  }
  const raw = Buffer.from('data: ' + JSON.stringify(packet) + '\r\n\r\n')
  const cut = raw.indexOf('О') + 1
  let body = ''
  await fixture(
    async (value) => {
      body = value
      return stream([raw.subarray(0, cut), raw.subarray(cut)])
    },
    async (base) => {
      const response = await post(
        base,
        {
          ...task,
          tools,
          apiKey: 'other',
          baseURL: 'https://example.test',
          headers: { secret: 'x' }
        },
        { 'X-Other': 'private' }
      )
      assert.equal(response.status, 200)
      assert.equal(response.headers.get('set-cookie'), null)
      assert.equal(response.headers.get('x-trace-id'), null)
      assert.deepEqual(JSON.parse(body), { ...task, tools })
      assert.equal(
        await response.text(),
        'data: ' + JSON.stringify(packet) + '\n\ndata: [DONE]\n\n'
      )
    }
  )
})

test('DSH supports non-streaming providers and tool indices without echoing private server errors', async () => {
  const tool = { id: 'a', type: 'function', function: { name: 'list', arguments: '{}' } }
  const packet = {
    choices: [{ message: { role: 'assistant', tool_calls: [tool] }, finish_reason: 'tool_calls' }]
  }
  let n = 0
  await fixture(
    async () => {
      n++
      if (n === 3) throw new ClientError('Ключ отклонён', true)
      if (n === 4) throw Error('sensitive')
      if (n === 5) return stream(['data: {"error":"sensitive"}\n\n'])
      return stream([JSON.stringify(packet)], 'application/json')
    },
    async (base) => {
      assert.deepEqual(await (await post(base, { ...task, stream: false })).json(), packet)
      const converted = await (await post(base, task)).text()
      assert.deepEqual(JSON.parse(converted.split('\n')[0].slice(6)).choices[0].delta.tool_calls, [
        { ...tool, index: 0 }
      ])
      assert.equal((await post(base, task)).status, 401)
      for (let i = 0; i < 2; i++) {
        const res = await post(base, task)
        assert.equal(res.status, 502)
        assert(!(await res.text()).includes('sensitive'))
      }
    }
  )
})

test('a provider may finish with an explicit DONE event instead of finish_reason', async () => {
  const delta = 'data: {"choices":[{"index":0,"delta":{"content":"ok"}}]}\n\n'
  await fixture(
    async () => stream([delta, 'data: [DONE]\n\n']),
    async (base) => {
      assert.equal(await (await post(base, task)).text(), delta + 'data: [DONE]\n\n')
    }
  )
})

test('disconnecting the relay aborts an in-flight model request and closes its socket', async () => {
  let started!: () => void
  const ready = new Promise<void>((resolve) => {
    started = resolve
  })
  let aborted = false
  await fixture(
    async (_, signal) =>
      new Promise((_, reject) => {
        signal.addEventListener(
          'abort',
          () => {
            aborted = true
            reject(Error())
          },
          { once: true }
        )
        started()
      }),
    async (base, relay) => {
      const pending = post(base, task).then(
        () => false,
        () => true
      )
      await ready
      relay.close()
      assert(await pending)
      assert(aborted)
      await assert.rejects(post(base, task))
    }
  )
})
