import { test, assert, mockHost, mountWorker } from 'orca/testing'
import type { TestWorker, MockHost } from 'orca/testing'
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  rmSync,
  writeFileSync,
  symlinkSync,
  renameSync,
  mkdirSync,
  existsSync
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { register } from '../src/worker.ts'
import { HISTORY_PART, HISTORY_LIMIT, HISTORY_PAIRS, bytes } from '../src/protocol.ts'
import type { ChatEdit, ChatSaved, Result } from '../src/protocol.ts'
const api = 'history-fixture-key'
const hub = 'history-hub-fixture'
const project = { path: '/example/work', workspace: 'local', identity: 'device-inode' }
const chat = { id: 'a'.repeat(32), model: 'fast', draft: '', project }
const pair = { query: 'Как открыть чат?', answer: 'Выберите значок часов.' }
const edit: ChatEdit = { type: 'save', chat, pair }

function ok<T>(value: Result<T>) {
  assert(value.ok, value.ok ? undefined : value.error)
  return value.data
}
async function fixture(
  fn: (
    worker: TestWorker,
    dir: string,
    host: MockHost,
    restart: () => Promise<TestWorker>
  ) => Promise<void>,
  protect = true
) {
  const folder = mkdtempSync(join(tmpdir(), 'alfagen-vault-'))
  const dir = join(folder, 'history')
  const host = mockHost({
    secrets: { 'alfagen-api-key': api, 'alfagen-mcp-key': hub },
    results: { 'secrets.protection': { status: protect ? 'os-keyring' : 'unavailable' } }
  })
  const mount = () =>
    mountWorker(
      {
        default: (orca) =>
          register(orca, {
            listModels: async () => ['fast'],
            complete: async () => {
              throw new Error('unexpected network request')
            },
            historyRoot: dir
          })
      },
      { host }
    )
  let worker = await mount()
  try {
    await fn(worker, dir, host, async () => {
      await worker.deactivate()
      worker = await mount()
      return worker
    })
    assert.deepEqual(worker.logs, [])
    assert.deepEqual(host.data().storage, {})
  } finally {
    await worker.deactivate()
    rmSync(folder, { recursive: true, force: true })
  }
}
const read = async (w: TestWorker, key?: string) =>
  ok(await w.request('history.read', key ? { key } : {}))
async function save(w: TestWorker, revision: string, update: ChatEdit = edit, key?: string) {
  const raw = JSON.stringify(update)
  let result: ChatSaved | null = null
  for (let offset = 0; offset < raw.length; offset += HISTORY_PART) {
    const data = raw.slice(offset, offset + HISTORY_PART)
    const more = offset + data.length < raw.length
    const block = { ...(key ? { key } : {}), revision, offset, more, data }
    assert(bytes(block) < 64 * 1024)
    result = ok(await w.request('history.write', block))
    if (more) assert.equal(result, null)
  }
  assert(result)
  return result
}
function onlyFile(dir: string) {
  const files = readdirSync(dir)
  assert.equal(files.length, 1)
  assert.match(files[0], /^[a-f0-9]{64}\.bin$/)
  return join(dir, files[0])
}

test('encrypted history restores text and draft in a fresh worker without keys, logs or executable state', () =>
  fixture(async (w, dir, host, restart) => {
    const first = await read(w)
    assert.deepEqual(first.chats, [])
    const data = {
      type: 'save' as const,
      chat: {
        ...chat,
        draft: 'Черновик ' + api,
        auto: true,
        permission: 'grant',
        browser: 'browser-url'
      },
      pair: {
        query: 'Вопрос ' + hub,
        answer: 'Готово ' + api + ' ' + hub,
        tool: 'terminal-result',
        file: 'private-file'
      }
    }
    const saved = await save(w, first.revision, data)
    const file = onlyFile(dir)
    assert.equal(statSync(dir).mode & 0o777, 0o700)
    assert.equal(statSync(file).mode & 0o777, 0o600)
    const raw = readFileSync(file)
    for (const s of [api, hub, chat.id, project.path, 'Черновик', 'Вопрос', 'Готово'])
      assert(!raw.includes(s))
    const secrets = host.data().secrets
    assert.equal(secrets['alfagen-api-key'], api)
    assert.equal(secrets['alfagen-mcp-key'], hub)
    assert.equal(Buffer.from(String(secrets['alfagen-history-v1']), 'base64').length, 32)
    const again = await restart()
    const restored = await read(again)
    assert.equal(restored.revision, saved.revision)
    assert.deepEqual(restored.chats, [
      {
        ...chat,
        draft: 'Черновик [скрыто]',
        updated: restored.chats[0].updated,
        turns: [{ query: 'Вопрос [скрыто]', answer: 'Готово [скрыто] [скрыто]' }]
      }
    ])
    await save(again, saved.revision, { type: 'save', chat })
    assert.deepEqual((await read(again)).chats[0].turns, restored.chats[0].turns)
    assert.notDeepEqual(readFileSync(file), raw)
  }))

test('temporary keys select separate histories, clearing one does not modify another or remember the credential', () =>
  fixture(async (w, dir, host) => {
    const other = 'second-fixture'
    const original = await read(w)
    await save(w, original.revision)
    const clean = await read(w, other)
    assert.deepEqual(clean.chats, [])
    assert.notEqual(clean.revision, original.revision)
    await save(
      w,
      clean.revision,
      { type: 'save', chat: { ...chat, draft: 'Только второй ключ' } },
      other
    )
    assert.equal(readdirSync(dir).length, 2)
    assert.equal((await read(w, other)).chats[0].draft, 'Только второй ключ')
    assert(!JSON.stringify(host.data()).includes(other))
    ok(await w.request('history.clear', { key: other, confirmed: true }))
    assert.equal((await read(w, other)).chats.length, 0)
    assert.deepEqual((await read(w)).chats[0].turns, [pair])
  }))

test('other panels, interrupted chunks and stale writes cannot replace a changed or deleted conversation', () =>
  fixture(async (w) => {
    const { revision } = await read(w)
    const raw = JSON.stringify(edit)
    const first = { revision, offset: 0, data: raw.slice(0, 20), more: true }
    assert.equal(ok(await w.request('history.write', first)), null)
    assert(
      !(
        await w.request('history.write', { ...first, more: false, offset: 21, data: raw.slice(20) })
      ).ok
    )
    assert.deepEqual((await read(w)).chats, [])
    const changed = await save(w, revision)
    const stale = { ...first, data: raw, more: false }
    assert(!(await w.request('history.clear', { confirmed: true, revision })).ok)
    assert(!(await w.request('history.write', stale)).ok)
    assert(
      !(
        await w.request('history.write', {
          ...stale,
          revision: changed.revision,
          data: JSON.stringify({ ...edit, chat: { ...chat, model: 'other' } })
        })
      ).ok
    )
    assert(!(await w.request('history.clear', { confirmed: false as true })).ok)
    assert.equal((await read(w)).chats.length, 1)
    const deletion = await save(w, changed.revision, { type: 'delete', id: chat.id })
    assert.deepEqual(deletion.removed, [chat.id])
    assert(!(await w.request('history.write', { ...stale, revision: changed.revision })).ok)
    ok(await w.request('history.clear', { confirmed: true }))
    assert(!(await w.request('history.write', { ...stale, revision: deletion.revision })).ok)
    assert.deepEqual((await read(w)).chats, [])
  }))

test('damaged or substituted history cannot be read or silently overwritten', () =>
  fixture(async (w, dir) => {
    const result = await save(w, (await read(w)).revision)
    const file = onlyFile(dir)
    const intact = readFileSync(file)
    const broken = Buffer.from(intact)
    broken[33] ^= 1
    writeFileSync(file, broken)
    const badRead = await w.request('history.read', {})
    assert(!badRead.ok && !JSON.stringify(badRead).includes(dir))
    assert(
      !(
        await w.request('history.write', {
          revision: result.revision,
          offset: 0,
          more: false,
          data: JSON.stringify(edit)
        })
      ).ok
    )
    assert.deepEqual(readFileSync(file), broken)
    writeFileSync(file, intact)
    renameSync(file, file + '.copy')
    symlinkSync(file + '.copy', file)
    assert(!(await w.request('history.read', {})).ok)
    ok(await w.request('history.clear', { confirmed: true }))
    assert.deepEqual(readFileSync(file + '.copy'), intact)
    assert.deepEqual((await read(w)).chats, [])
  }))

test('unsafe history locations and missing OS protection never cause a plaintext fallback', async () => {
  await fixture(async (w, dir, host) => {
    assert(!(await w.request('history.read', {})).ok)
    assert(!(await w.request('history.clear', { confirmed: true })).ok)
    assert(!existsSync(dir))
    assert(!host.data().secrets['alfagen-history-v1'])
  }, false)
  await fixture(async (w, dir) => {
    const target = dir + '-outside'
    mkdirSync(target, { mode: 0o700 })
    symlinkSync(target, dir)
    assert(!(await w.request('history.read', {})).ok)
    assert(!(await w.request('history.clear', { confirmed: true })).ok)
    assert.deepEqual(readdirSync(target), [])
  })
})

test('large Unicode answers cross IPC in bounded fragments and older messages roll off first', () =>
  fixture(async (w) => {
    const answer = 'Результат 🔎'.repeat(6000)
    const one = await save(w, (await read(w)).revision, {
      type: 'save',
      chat,
      pair: { ...pair, answer }
    })
    assert.equal((await read(w)).chats[0].turns[0].answer, answer)
    let revision = one.revision
    for (let i = 0; i < HISTORY_PAIRS; i++) {
      revision = (
        await save(w, revision, { type: 'save', chat, pair: { query: 'Q' + i, answer: 'A' + i } })
      ).revision
    }
    const last = (await read(w)).chats[0]
    assert(last.shortened)
    assert.equal(last.turns.length, HISTORY_PAIRS)
    assert.equal(last.turns[0].query, 'Q0')
    assert.equal(last.turns.at(-1)?.query, 'Q' + (HISTORY_PAIRS - 1))
  }))

test('history pages are consistent, newest first and bounded by the number of conversations', () =>
  fixture(async (w) => {
    let revision = (await read(w)).revision
    for (let i = 0; i <= HISTORY_LIMIT; i++) {
      revision = (
        await save(w, revision, {
          type: 'save',
          chat: { ...chat, id: i.toString(16).padStart(32, '0'), draft: 'D' + i }
        })
      ).revision
    }
    const drafts: string[] = []
    let offset = 0
    do {
      const page = ok(await w.request('history.read', { revision, offset }))
      assert(page.chats.length && bytes(page) < 1024 * 1024)
      drafts.push(...page.chats.map((c) => c.draft))
      offset = page.next ?? 0
    } while (offset)
    assert.equal(drafts.length, HISTORY_LIMIT)
    assert.equal(drafts[0], 'D' + HISTORY_LIMIT)
    assert.equal(drafts.at(-1), 'D1')
    await save(w, revision)
    assert(!(await w.request('history.read', { revision, offset: 24 })).ok)
  }))
