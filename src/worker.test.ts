import { test, assert, mockHost, mountWorker } from 'orca/testing'
import { ClientError } from './api.ts'
import { register } from './worker.ts'
import type { ChatInput } from './protocol.ts'
import * as actual from './worker.ts'

const example: ChatInput = { model: 'a', id: 'turn1', messages: [{ role: 'user', content: 'Hello' }] }
const fixture = {
  async listModels(key: string) {
    if (key === 'expired') throw new ClientError('Expired', true)
    if (key === 'broken') throw new Error('Private server details')
    return ['a', 'b']
  },
  async complete(key: string, input: ChatInput, signal: AbortSignal, onText: (s: string) => void) {
    signal.throwIfAborted()
    assert.equal(key, 'test-key')
    assert.equal(input.model, 'a')
    onText('One')
    onText(' two')
    return { text: 'One two', truncated: false }
  }
}

async function setup() {
  const host = mockHost({ results: { 'secrets.protection': { status: 'os-keyring' } } })
  return mountWorker({ default: (orca) => register(orca, fixture) }, { host })
}

test('no account means no request or fallback to unrelated credentials', async () => {
  const worker = await mountWorker(actual, { host: mockHost() })
  const result = await worker.request('models', {})
  assert(!result.ok && result.auth)
  assert.deepEqual(worker.logs, [])
  await worker.deactivate()
})

test('temporary key never reaches plugin storage, logs or output', async () => {
  const worker = await setup()
  const response = await worker.request('models', { key: 'test-key' })
  assert.deepEqual(response, { ok: true, data: ['a', 'b'] })
  assert.deepEqual(worker.host.data().secrets, {})
  assert.deepEqual(worker.host.data().storage, {})
  assert.deepEqual(worker.logs, [])
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('saves only after verification, reuses, scopes stream posts, forgets', async () => {
  const worker = await setup()
  const account = () => worker.request('account.status')
  assert.deepEqual(await account(), { ok: true, data: { saved: false, canSave: true } })
  await worker.request('models', { key: 'test-key', remember: true })
  assert.deepEqual(worker.host.data().secrets, { 'alfagen-api-key': 'test-key' })
  assert.deepEqual(await account(), { ok: true, data: { saved: true, canSave: true } })
  const bad = await worker.request('models', { key: 'expired', remember: true })
  assert(!bad.ok && bad.auth)
  assert.deepEqual(worker.host.data().secrets, { 'alfagen-api-key': 'test-key' })
  const reply = await worker.request('chat', example, { panel: 'alfagen' })
  assert.deepEqual(reply, { ok: true, data: { text: 'One two', truncated: false } })
  assert.equal(worker.posts[0].event, 'chat.delta')
  assert.deepEqual(worker.posts[0].payload, { id: 'turn1', text: 'One' })
  assert.ok(worker.posts[0].panel)
  assert.deepEqual(worker.logs, [])
  assert.deepEqual(await worker.request('account.forget'), { ok: true, data: null })
  assert.deepEqual(worker.host.data().secrets, {})
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('keyring unavailable leaves temporary mode usable', async () => {
  const worker = await setup()
  worker.host.respond('secrets.protection', { status: 'unavailable' })
  assert.deepEqual(await worker.request('account.status'), {
    ok: true,
    data: { saved: false, canSave: false }
  })
  assert.ok((await worker.request('models', { key: 'test-key' })).ok)
  assert.deepEqual(worker.host.callsOf('secrets.set'), [])
  await worker.deactivate()
})

test('unexpected errors never echo raw server details or the supplied key', async () => {
  const worker = await setup()
  const response = await worker.request('models', { key: 'broken', remember: true })
  assert(!response.ok && !/private|broken/i.test(response.error))
  assert.deepEqual(worker.host.data().secrets, {})
  assert.deepEqual(worker.logs, [])
  await worker.deactivate()
})
