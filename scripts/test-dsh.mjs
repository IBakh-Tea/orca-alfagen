// Real DSH ACP and bridge, synthetic subscription, empty project, isolated home.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { existsSync, mkdtempSync, realpathSync, rmSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DshProvider, apiSecret } from '../src/dsh.ts'

const cli =
  process.env.DSH_CLI || '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
function client(t, work, home, profile) {
  const dsh = spawn(cli, ['acp'], {
    cwd: work,
    env: {
      HOME: home,
      DSH_HOME: profile,
      PATH: '/usr/bin:/bin:/usr/sbin:/opt/homebrew/bin',
      LANG: 'en_US.UTF-8'
    },
    stdio: ['pipe', 'pipe', 'ignore']
  })
  let seq = 0,
    answer = ''
  const calls = new Map()
  const lines = createInterface({ input: dsh.stdout })
  function write(payload) {
    dsh.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...payload }) + '\n')
  }
  lines.on('line', (line) => {
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      return
    }
    if (msg.method) {
      // Never grant DSH an action from a test message.
      if (msg.id !== undefined)
        write({ id: msg.id, error: { code: -32601, message: 'disabled in fixture' } })
      const update = msg.params?.update
      if (update?.sessionUpdate === 'agent_message_chunk') answer += update.content?.text || ''
      return
    }
    const call = calls.get(msg.id)
    if (!call) return
    calls.delete(msg.id)
    clearTimeout(call.timer)
    if (msg.error) call.reject(new Error('ACP failed at ' + call.method))
    else call.resolve(msg.result)
  })
  const close = () => {
    for (const { timer, reject } of calls.values()) {
      clearTimeout(timer)
      reject(Error('DSH exited'))
    }
    calls.clear()
  }
  dsh.once('exit', close)
  dsh.once('error', close)
  t.after(() => {
    lines.close()
    dsh.stdin.end()
    dsh.kill()
  })
  function request(method, params) {
    return new Promise((resolve, reject) => {
      const id = ++seq
      const timer = setTimeout(() => reject(Error('timeout ' + method)), 18000)
      timer.unref()
      calls.set(id, { method, timer, resolve, reject })
      write({ id, method, params })
    })
  }
  return { request, answer: () => answer }
}

test('DeepSeek Harness ACP selects an AlfaGen model alongside the default and streams via the worker', async (t) => {
  assert(existsSync(cli), 'Install DeepSeek Harness or set DSH_CLI to the executable')
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'alfagen-acp-'))
  const home = join(dir, 'home'),
    work = join(dir, 'empty'),
    root = join(dir, 'dsh')
  mkdirSync(work)
  mkdirSync(home)
  const key = 'isolated-fixture'
  const store = new Map([[apiSecret, key]])
  const bridge = {
    host: {
      call: async (name) =>
        name === 'secrets.protection' ? { status: 'os-keyring' } : { ok: true }
    },
    secrets: {
      get: async (k) => store.get(k) ?? null,
      set: async (k, v) => {
        store.set(k, v)
      },
      delete: async (k) => {
        store.delete(k)
      }
    }
  }
  const ids = ['fixture-llm', 'org/fixture-2']
  const requests = []
  const provider = new DshProvider(bridge, {
    root,
    available: true,
    list: async () => ids,
    send: async (k, body) => {
      assert.equal(k, key)
      const parsed = JSON.parse(body)
      requests.push(parsed)
      const chunks = [{ role: 'assistant' }, { content: 'local-works' }, {}].map(
        (delta, i) =>
          'data: ' +
          JSON.stringify({
            id: 'msg-1',
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: parsed.model,
            choices: [{ index: 0, delta, finish_reason: i === 2 ? 'stop' : null }]
          }) +
          '\n\n'
      )
      return {
        headers: { 'content-type': 'text/event-stream' },
        async *[Symbol.asyncIterator]() {
          yield* chunks
        }
      }
    }
  })
  t.after(() => {
    provider.dispose()
    rmSync(dir, { recursive: true, force: true })
  })
  assert.deepEqual(await provider.sync(), { state: 'ready', count: ids.length })
  const acp = client(t, work, home, root)
  const init = await acp.request('initialize', {
    protocolVersion: 1,
    clientCapabilities: {},
    clientInfo: { name: 'alfagen-fixture', version: '1' }
  })
  t.diagnostic('DSH ' + init.agentInfo?.version + ' · ACP ' + init.protocolVersion)
  const session = await acp.request('session/new', { cwd: work, mcpServers: [] })
  const options = session.configOptions.find((c) => c.id === 'model' || c.category === 'model')
  const pick = options.options.find((group) => group.group === 'alfagen')
  assert.equal(pick?.name, 'AlfaGen')
  assert.deepEqual(
    pick.options.map((x) => x.name),
    ids.map((id) => 'AlfaGen · ' + id)
  )
  assert.deepEqual(
    pick.options.map((x) => JSON.parse(x.value)),
    ids.map((id) => ['alfagen', id])
  )
  assert(options.options.some((group) => group.group === 'deepseek-official'))
  assert.equal(JSON.parse(options.currentValue)[0], 'deepseek-official')
  const sessionId = session.sessionId
  await acp.request('session/set_config_option', {
    sessionId,
    configId: options.id,
    value: pick.options[1].value
  })
  const result = await acp.request('session/prompt', {
    sessionId,
    prompt: [{ type: 'text', text: 'hello fixture' }]
  })
  assert.equal(result.stopReason, 'end_turn')
  assert(acp.answer().includes('local-works'))
  assert.equal(requests.length, 1)
  assert.equal(requests[0].model, ids[1])
  assert.equal(requests[0].stream, true)
  assert(requests[0].tools.length > 0)
  assert(!JSON.stringify(requests).includes(key))
})
