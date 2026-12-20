import { test, assert, mockHost, mountWorker } from 'orca/testing'
import type { TestWorker, MockHost } from 'orca/testing'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createServer } from 'node:http'
import { once } from 'node:events'
import {
  mkdtempSync,
  realpathSync,
  readFileSync,
  rmSync,
  existsSync,
  mkdirSync,
  writeFileSync
} from 'node:fs'
import { DshProvider, apiSecret } from '../src/dsh.ts'
import { register } from '../src/worker.ts'
import { ClientError } from '../src/api.ts'

const key = 'alfagen-private-fixture'
const mcp = 'independent-hub-key'
const stored = 'alfagen-dsh-v1'
const current = { panel: 'alfagen' }
const text = (path: string) => readFileSync(path, 'utf8')
function route(host: MockHost) {
  const { token, port } = JSON.parse(String(host.data().secrets[stored]))
  assert.match(token, /^[a-f0-9]{64}$/)
  assert(port >= 1024 && port < 65536)
  return {
    token,
    port,
    url: 'http://127.0.0.1:' + port + '/v1',
    headers: { Authorization: 'Bearer ' + token }
  }
}
const enable = (worker: TestWorker, enabled: boolean) =>
  worker.request('dsh.set', { enabled, confirmed: true }, current)
async function fixture(
  fn: (s: {
    worker: TestWorker
    host: MockHost
    file: string
    cred: string
    root: string
    changes: { ids: string[]; calls: number; requests: number; fail: boolean }
    restart: () => Promise<TestWorker>
  }) => Promise<void>,
  login = true
) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'alfagen-host-'))
  const root = join(dir, 'dsh')
  const file = join(root, 'profiles', 'acp', 'cordis.patch.yml')
  const cred = join(root, '.credentials.yaml')
  const host = mockHost({
    secrets: { ...(login ? { [apiSecret]: key } : {}), 'alfagen-mcp-key': mcp },
    results: { 'secrets.protection': { status: 'os-keyring' }, 'statusBar.update': { ok: true } }
  })
  const changes = { ids: ['one', 'org/two'], calls: 0, requests: 0, fail: false }
  const list = async (saved: string) => {
    changes.calls++
    if (saved === 'rejected') throw new ClientError('Ключ отклонён', true)
    if (changes.fail) throw new Error('private-error ' + key)
    return changes.ids
  }
  async function mount() {
    let provider: DshProvider
    const worker = await mountWorker(
      {
        default: (orca) => {
          provider = new DshProvider(orca, {
            root,
            available: true,
            list,
            send: async (secret, body, signal) => {
              assert.equal(secret, key)
              assert(!signal.aborted)
              assert(!body.includes(key) && !body.includes(mcp))
              changes.requests++
              return {
                headers: { 'content-type': 'application/json' },
                async *[Symbol.asyncIterator]() {
                  yield JSON.stringify({ choices: [{ message: { content: 'test' } }] })
                }
              }
            }
          })
          register(orca, {
            dsh: provider,
            listModels: list,
            complete: async () => {
              throw Error()
            }
          })
          void provider.sync()
        },
        deactivate: () => provider.dispose()
      },
      { host }
    )
    await worker.request('dsh.status')
    return worker
  }
  let worker = await mount()
  try {
    await fn({
      host,
      worker,
      root,
      file,
      cred,
      changes,
      restart: async () => {
        await worker.deactivate()
        worker = await mount()
        return worker
      }
    })
    assert.deepEqual(worker.logs, [])
    assert.deepEqual(worker.refusals, [])
    assert.deepEqual(host.data().storage, {})
    assert.equal(host.data().secrets['alfagen-mcp-key'], mcp)
    assert(!JSON.stringify(host.callsOf('statusBar.update')).includes(key))
    assert(!JSON.stringify(host.callsOf('statusBar.update')).includes(mcp))
  } finally {
    await worker.deactivate()
    rmSync(dir, { recursive: true, force: true })
  }
}

test('saved login registers DSH without opening a panel and refreshes the same bridge', async () => {
  await fixture(async ({ worker, host, changes, file, cred, restart }) => {
    const first = route(host)
    assert.deepEqual(await worker.request('dsh.status'), { state: 'ready', count: 2 })
    assert.equal(changes.calls, 1)
    assert.equal(changes.requests, 0)
    for (const path of [file, cred]) assert(!text(path).includes(key) && !text(path).includes(mcp))
    assert(text(cred).includes(first.token) && !text(file).includes(first.token))
    assert(!JSON.stringify(await worker.request('dsh.status')).includes(first.token))
    const { url, headers } = first
    const ask = (model: string) =>
      fetch(url + '/chat/completions', {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: 'isolated test' }] })
      })
    assert.equal((await ask('one')).status, 200)
    changes.ids = ['next']
    assert((await worker.request('models', {})).ok)
    assert.equal(changes.calls, 2)
    assert.deepEqual(route(host), first)
    assert.equal((await ask('one')).status, 404)
    assert.equal((await ask('next')).status, 200)
    assert.equal(changes.requests, 2)
    const w = await restart()
    assert.deepEqual(await w.request('dsh.status'), { state: 'ready', count: 1 })
    assert.deepEqual(route(host), first)
    assert(text(file).includes('next') && !text(file).includes('org/two'))
    assert.equal((await ask('next')).status, 200)
    assert((await w.request('account.forget')).ok)
    assert(!host.data().secrets[apiSecret] && !host.data().secrets[stored])
    assert(!text(cred).includes(first.token) && !text(file).includes('alfagen'))
    await assert.rejects(ask('next'))
  })
})

test('temporary, rejected, or non-keyring credentials cannot provision DSH', async () => {
  await fixture(async ({ worker, host, root }) => {
    assert((await worker.request('models', { key: 'temporary' })).ok)
    assert(!(await worker.request('models', { key: 'rejected', remember: true })).ok)
    assert.equal((await enable(worker, true)).state, 'login')
    host.respond('secrets.protection', { status: 'unavailable' })
    assert(!(await worker.request('models', { key, remember: true })).ok)
    assert(!existsSync(root))
    assert(!host.data().secrets[stored] && !host.data().secrets[apiSecret])
    host.respond('secrets.protection', { status: 'os-keyring' })
    assert((await worker.request('models', { key, remember: true })).ok)
    assert.equal((await worker.request('dsh.status')).state, 'ready')
  }, false)
})

test('only an explicit panel choice disables DSH, persists across restarts and rotates the token', async () => {
  await fixture(async ({ worker, host, changes, restart, cred }) => {
    const before = route(host)
    const invalid = await worker.request(
      'dsh.set',
      { enabled: false, confirmed: true },
      { panel: 'other' }
    )
    assert.equal(invalid.state, 'error')
    const unconfirmed = await worker.request(
      'dsh.set',
      { enabled: false, confirmed: false as true },
      current
    )
    assert.equal(unconfirmed.state, 'error')
    assert((await fetch(before.url + '/models', before)).ok)
    assert.equal((await enable(worker, false)).state, 'off')
    assert(!text(cred).includes(before.token))
    assert.equal(host.data().secrets[apiSecret], key)
    const w = await restart()
    assert.equal(changes.calls, 1)
    assert((await w.request('models', {})).ok)
    assert.equal((await w.request('dsh.status')).state, 'off')
    assert.equal((await enable(w, true)).state, 'ready')
    const after = route(host)
    assert.notEqual(after.token, before.token)
    assert.equal((await fetch(after.url + '/models', { headers: before.headers })).status, 401)
  })
})

test('an interrupted profile is cleaned when offline and reconnects on a verified refresh', async () => {
  await fixture(async ({ worker, host, changes, restart, file, cred }) => {
    const active = route(host)
    const config = text(file),
      tokenFile = text(cred)
    await worker.deactivate()
    writeFileSync(file, config)
    writeFileSync(cred, tokenFile, { mode: 0o600 })
    changes.fail = true
    const w = await restart()
    assert.equal((await w.request('dsh.status')).state, 'error')
    assert(!text(file).includes(active.url) && !text(cred).includes(active.token))
    changes.fail = false
    assert((await w.request('models', {})).ok)
    assert.equal((await w.request('dsh.status')).state, 'ready')
    assert(text(file).includes(active.url) && text(cred).includes(active.token))
  })
})

test('a busy port gets a new endpoint and token without taking over another server', async () => {
  await fixture(async ({ worker, host, file, restart }) => {
    const before = route(host)
    await worker.deactivate()
    const busy = createServer()
    busy.listen(before.port, '127.0.0.1')
    await once(busy, 'listening')
    try {
      const w = await restart()
      assert.equal((await w.request('dsh.status')).state, 'ready')
      const after = route(host)
      assert.notEqual(before.port, after.port)
      assert.notEqual(before.token, after.token)
      assert(text(file).includes(after.url))
      assert(busy.listening)
    } finally {
      busy.close()
    }
  })
})

test('failure to sync an existing DSH profile is isolated from chat and never exposes a secret', async () => {
  await fixture(async ({ worker, host, changes, file, cred }) => {
    mkdirSync(join(file, '..'), { recursive: true })
    const original =
      '- id: llm-pi-ai\n  config:\n    providers: {alfagen: {displayName: "Existing"}}\n'
    writeFileSync(file, original)
    assert((await worker.request('models', { key, remember: true })).ok)
    assert.equal((await worker.request('dsh.status')).state, 'error')
    assert(!host.data().secrets[stored])
    assert(!existsSync(cred))
    assert.equal(text(file), original)
    changes.fail = true
    const error = await enable(worker, true)
    assert.equal(error.state, 'error')
    assert(!JSON.stringify(error).includes('private-error'))
    assert(!JSON.stringify(error).includes(key))
    assert((await worker.request('account.forget')).ok)
    assert.equal(text(file), original)
  }, false)
})
