import { test, assert } from 'orca/testing'
import { McpHub } from '../src/mcp-hub.ts'
import { Searches, searchItems, searchQuery } from '../src/search.ts'
import type { ModelInput } from '../src/api.ts'
import type { SearchInput, SearchSkill } from '../src/protocol.ts'
import { panelCommand, jiraCommand, bytes } from '../src/protocol.ts'
import { chunks, webLinks, tools, searchFixture } from './search-fixture.ts'
import { call } from './jira-fixture.ts'
const signal = new AbortController().signal
const key = 'fixture-api'
const query = 'Как проверить массив?'
function setup(rogue = false) {
  const mock = searchFixture()
  const calls: ModelInput[] = []
  const hub = new McpHub(
    { get: async () => mock.hubKey, set: async () => {}, forget: async () => {} },
    mock.hub
  )
  const search = new Searches(hub, async (_, input) => {
    calls.push(structuredClone(input))
    return rogue ? call('mcp_call', { service: 'web' }) : { text: 'Ответ [1]', calls: [] }
  })
  const find = (skill: SearchSkill = 'arag', raw: Partial<SearchInput> = {}) =>
    search.find('panel', { skill, query, approved: true, ...raw }, key, signal)
  const answer = (id: string, panel = 'panel', api = key) =>
    search.answer(panel, { id, model: 'fake' }, api, signal)
  return { ...mock, search, calls, find, answer }
}
test('search commands resolve exactly, including case and whitespace, separately from Jira', () => {
  assert.equal(panelCommand('   /ARAG\nвопрос'), 'arag')
  assert.equal(panelCommand('/Web_Search вопрос'), 'web_search')
  assert.equal(panelCommand('/my_issues'), 'my_issues')
  assert.equal(jiraCommand('/arag что-то'), undefined)
  for (const s of [
    '/arag_later',
    '/web_search?',
    '/ARAG!',
    '/web-search',
    'text /arag',
    '/constructor'
  ])
    assert.equal(panelCommand(s), undefined)
})
test('one approved query goes to the selected service, no model until requested and no tools during synthesis', async () => {
  for (const skill of ['arag', 'web_search'] as const) {
    const f = setup()
    const result = await f.find(skill)
    assert(result.id)
    assert.deepEqual(f.network, [
      skill === 'arag'
        ? { service: 'arag', name: tools.arag, args: { query, top_k: 6 } }
        : { service: 'web', name: tools.web, args: { query, requestedResults: 6 } }
    ])
    assert.equal(f.calls.length, 0)
    if (skill === 'arag') {
      assert.equal(result.items.length, 2)
      assert(result.items[0].text.includes('Сверьте суммы'))
      assert.equal(result.items[0].url, chunks[0].metadata.url)
    } else assert.equal(result.items[0].url, webLinks.data[0].url)
    result.items[0].title = 'mutated after reading'
    assert.equal(await f.answer(result.id), 'Ответ [1]')
    const request = f.calls[0]
    assert.equal(request.messages.length, 2)
    assert.deepEqual(request.tools, [])
    const data = JSON.stringify(request)
    for (const s of [
      'mutated after reading',
      'otherAction',
      key,
      f.hubKey,
      'sample-doc',
      'https://docs.example.test/report'
    ])
      assert(!data.includes(s))
    assert(data.includes(skill === 'arag' ? 'AdvancedRAG' : 'Яндекс'))
    assert(data.includes(query))
    f.search.close('panel', result.id)
    await assert.rejects(f.answer(result.id))
    assert.equal(f.network.length, 1)
  }
})
test('no permission, extra arguments, invalid service, hidden control characters and secrets fail before transport', async () => {
  const f = setup()
  for (const v of [
    { approved: false },
    { skill: 'jira' },
    { query: 'X' },
    { query: f.hubKey },
    { query: key },
    { tool: 'arag__enrich_prompt' },
    { query: 'fake\u200dsecret' },
    { query: 'password = 12345678901234' },
    { query: 'Bearer abcdefghijklmnopqrstuv' },
    { query: 'A'.repeat(2001) }
  ]) {
    await assert.rejects(f.find('arag', v as Partial<SearchInput>))
  }
  assert.equal(f.network.length + f.calls.length, 0)
})
test('web queries reject private addresses, Jira keys, file paths and excessive lengths without silently clipping', async () => {
  const f = setup()
  for (const q of [
    'DEMO-42 export',
    'project.alfaintra.net',
    'https://test.internal/page',
    'https://localhost:9000',
    'a@example.org',
    '192.168.3.15',
    'file:///Users/user/x',
    'private%40example.org',
    '/home/user/app',
    '\x60\x60\x60ts',
    'w '.repeat(41),
    'я'.repeat(401)
  ])
    await assert.rejects(f.find('web_search', { query: q }))
  assert.equal(f.network.length + f.calls.length, 0)
  assert.equal(searchQuery('arag', '  DEMO-42 export ', key), 'DEMO-42 export')
  assert.equal(searchQuery('web_search', 'Node.js Array.isArray', key), 'Node.js Array.isArray')
  assert.equal(searchQuery('web_search', 'UTF-8 RFC-3629', key), 'UTF-8 RFC-3629')
})
test('reported list errors are distinct from an empty answer; no untrusted error echoes or retries', async () => {
  for (const status of ['empty', 'error', 'truncated', 'large', 'auth'] as const) {
    const f = setup()
    f.searchState.status = status
    if (status === 'error' || status === 'truncated') {
      await assert.rejects(f.find(), (e) => !String(e).includes('do not echo'))
    } else {
      const data = await f.find()
      if (status === 'empty') {
        assert.equal(data.items.length, 0)
        assert(!data.id)
      }
      if (status === 'large') {
        assert(data.shortened)
        assert(bytes(data) < 48000)
      }
      if (status === 'auth') {
        assert(!JSON.stringify(data).includes(key))
        assert(!JSON.stringify(data).includes(f.hubKey))
      }
      f.search.clear()
    }
    assert.equal(f.network.length, 1)
    assert.equal(f.calls.length, 0)
  }
  for (const s of ['wrong', 'null', '{}', '[null]', '{"error":"failed","data":[]}'])
    assert.throws(() => searchItems('web_search', s))
})
test('source projection keeps only safe web addresses, groups chunks and bounds the frame size', () => {
  const repeated = 'т'.repeat(3600)
  const result = searchItems(
    'arag',
    JSON.stringify([
      ...chunks,
      ...Array.from({ length: 9 }, (_, i) => ({
        text: repeated,
        metadata: { url: 'https://example.org/' + i }
      }))
    ])
  )
  assert(result.shortened && result.items.length <= 6 && bytes(result) <= 48000)
  const bad = [
    'javascript:alert(1)',
    'file:///tmp/file',
    'https://a:b@example.org',
    'https://example.org/?token=y',
    'https://127.0.0.1/',
    'https://a.internal',
    'data:image/png,'
  ]
  const payload = { data: [...webLinks.data, ...bad.map((url) => ({ ...webLinks.data[0], url }))] }
  const clean = searchItems('web_search', JSON.stringify(payload))
  assert.equal(clean.items.length, 1)
  assert.equal(clean.items[0].url, webLinks.data[0].url)
})
test('sessions are bound to one panel and account and invalidated on replacement, clear and expiry', async () => {
  const f = setup()
  const { id } = await f.find()
  assert(id)
  await assert.rejects(f.answer(id, 'other'))
  await assert.rejects(f.answer(id, 'panel', 'other'))
  f.search.close('other', id)
  const next = await f.find('web_search')
  assert(next.id)
  await assert.rejects(f.answer(id))
  const now = Date.now
  try {
    Date.now = () => now() + 610000
    await assert.rejects(f.answer(next.id))
  } finally {
    Date.now = now
  }
  f.search.clear()
  await assert.rejects(f.answer(next.id))
  assert.equal(f.calls.length, 0)
})
test('summary cannot invoke tools, access other sources or trigger a second search', async () => {
  const f = setup(true)
  const { id } = await f.find()
  assert(id)
  await assert.rejects(f.answer(id))
  assert.equal(f.network.length, 1)
  assert.equal(f.calls.length, 1)
  f.search.clear()
})
