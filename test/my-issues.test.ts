import { test, assert } from 'orca/testing'
import { readFileSync } from 'node:fs'
import { McpHub } from '../src/mcp-hub.ts'
import { MyIssues } from '../src/my-issues.ts'
import { jiraCommand, mineQuery } from '../src/protocol.ts'
import { JiraRules } from '../src/jira.ts'
import { HubChats } from '../src/mcp-dialog.ts'
import type { MyIssuesInput, MyIssuesPage, MyIssue } from '../src/protocol.ts'
import { mineFixture, dto, metadata, response, row } from './my-issues-fixture.ts'

const query =
  'assignee = currentUser() AND statusCategory != Done ORDER BY priority DESC, updated DESC, key ASC'
const signal = new AbortController().signal
const begin = (project = ''): MyIssuesInput => ({ approved: true, project })
function fixture(count = 2, cap = 25) {
  const fake = mineFixture(count, cap)
  let secret = fake.hubKey
  const hub = new McpHub(
    { get: async () => secret, set: async () => {}, forget: async () => {} },
    fake.hub
  )
  const mine = new MyIssues(hub)
  const step = (input: MyIssuesInput, panel = 'mine', stop = signal) => mine.step(panel, input, stop)
  const first = async (project = '') => {
    const checked = await step(begin(project))
    assert(checked.next && !checked.items.length)
    return step({ next: checked.next })
  }
  async function all(project = '') {
    const rows: MyIssue[] = []
    let page: MyIssuesPage = await first(project)
    for (;;) {
      rows.push(...page.items)
      assert(!page.warning)
      if (!page.next) break
      page = await step({ next: page.next })
    }
    assert.equal(page.total, rows.length)
    return rows
  }
  return {
    ...fake,
    hubClient: hub,
    mine,
    step,
    first,
    all,
    rotate() {
      secret = 'rotated-only-for-this-test'
    }
  }
}

test('the slash command and the bundled skill define the same active assignee query', () => {
  assert.equal(jiraCommand('  /MY_ISSUES \n'), 'my_issues')
  assert.equal(jiraCommand('/my_issues DEMO'), 'my_issues')
  for (const near of ['/my_issues_all', '/my-issues', 'before /my_issues', '/constructor', '/__proto__'])
    assert.equal(jiraCommand(near), undefined)
  const skill = readFileSync(new URL('../skills/my-issues/SKILL.md', import.meta.url), 'utf8')
  assert.equal(skill.split('\x60\x60\x60jql\n')[1].split('\n')[0], mineQuery(''))
  assert.equal(mineQuery(''), query)
})

test('personal list is never a model tool and cannot inherit edit or move privileges', async () => {
  const f = fixture()
  const rules = new JiraRules('my_issues')
  for (const name of [
    'createIssue',
    'updateIssues',
    'jira_transition_issue',
    'jira_add_comment',
    'jira_search'
  ])
    assert(!rules.allows('jira', name))
  assert(!rules.allows('exchange'))
  let calls = 0
  const chat = new HubChats(f.hubClient, async () => {
    calls++
    return { text: 'test', calls: [] }
  })
  await assert.rejects(
    chat.step(
      'mine',
      { id: 'demo', hubChat: true, model: 'fake', messages: [{ role: 'user', content: '/my_issues' }] },
      'fixture-no-model',
      signal
    )
  )
  assert.equal(f.events.length + calls, 0)
})

test('one approved search normalizes once, follows every real page and has no six-tool or first-page cutoff', async () => {
  const f = fixture(184, 13)
  const all = await f.all()
  assert.equal(all.length, 184)
  assert.equal(new Set(all.map((v) => v.key)).size, 184)
  assert.equal(all.at(-1)?.key, 'DEMO-184')
  assert.equal(f.events[0].name, 'normalizeJqlFields')
  assert.equal(f.events.length, 16)
  for (const [index, event] of f.events.slice(1).entries()) {
    assert.equal(event.name, 'jira_search')
    assert.deepEqual(event.args, {
      jql: query,
      fields: ['key', 'summary', 'issuetype', 'status', 'priority', 'duedate'],
      start: index * 13,
      limit: 25,
      expand: '',
      projects_filter: ''
    })
  }
  assert(!JSON.stringify(all).includes('HIDDEN'))
  assert(!JSON.stringify(all).includes('not-for-panel'))
})

test('only normalized project keys narrow the search and no argument can replace the user filter', async () => {
  const f = fixture()
  for (const input of [
    {},
    { approved: false, project: '' },
    { approved: true, project: null },
    { ...begin(), jql: 'assignee is EMPTY' },
    { ...begin(), start: 20 },
    { ...begin(), tool: 'createIssue' }
  ])
    await assert.rejects(f.step(input as MyIssuesInput))
  for (const project of [
    'DEMO" OR status=Open',
    'DEMO DEV',
    '../DEMO',
    'A\\B',
    'ABC-1',
    '123',
    'demo',
    'X'.repeat(65)
  ]) {
    assert.throws(() => mineQuery(project))
    await assert.rejects(f.step(begin(project)))
  }
  assert.equal(f.events.length, 0)
  assert.equal((await f.all('DEMO')).length, 2)
  assert.equal(f.events[1].args.projects_filter, 'DEMO')
  assert.equal(f.events[1].args.jql, query.replace(' ORDER', ' AND project = "DEMO" ORDER'))
  await assert.rejects(f.first('OTHER'))
})

test('the Jira facade DTO preserves punctuation, a date and priority and keeps unneeded fields out', async () => {
  const f = fixture()
  const title = "Отчёт О'Брайен, status='текст', issueType='текст', project='текст'"
  f.records[0] = dto(7, title)
  f.records[1] = JSON.stringify(row(9))
  const items = await f.all()
  assert.deepEqual(items[0], {
    key: 'DEMO-7',
    summary: title,
    type: 'Change task',
    status: 'In Progress',
    priority: 'High',
    due: '2027-01-03'
  })
  assert.deepEqual(items[1], {
    key: 'DEMO-9',
    summary: 'Проверить расчёт 9',
    type: 'Task',
    status: 'Team Backlog',
    priority: 'Medium'
  })
})

test('no results is distinct from a failed, partial, off-scope, misaligned or malformed response', async () => {
  assert.deepEqual(await fixture(0).all(), [])
  const page = { startAt: 0, maxResults: 25, total: 1, issues: [row(4)] }
  for (const bad of [
    { ...response(page), failed: true },
    response('not json'),
    response({}),
    response({ ...page, startAt: 1 }),
    response({ ...page, total: -1 }),
    response({ ...page, issues: [] }),
    response({ ...page, issues: ['missing metadata'] }),
    response({ ...page, maxResults: 0 }),
    response({ ...page, issues: [{ ...row(4), key: 'https://invalid/DEMO-4' }] }),
    response({
      ...page,
      issues: [
        {
          ...row(4),
          fields: { ...row(4).fields, status: { name: 'Archived', statusCategory: { key: 'done' } } }
        }
      ]
    })
  ]) {
    const f = fixture()
    const { next } = await f.step(begin())
    assert(next)
    f.hub.call = async () => bad
    await assert.rejects(f.step({ next }))
    await assert.rejects(f.step({ next }))
  }
})

test('normalization must match built-in names and operators before any search, even on malicious labels', async () => {
  for (const type of ['spoofed', 'custom', 'not-found', 'operator', 'truncated', 'no-data']) {
    const f = fixture()
    const invoke = f.hub.call
    f.hub.call = async (...args) => {
      if (args[2] !== 'normalizeJqlFields') return invoke(...args)
      const rows = metadata(args[3])
      const [match] = rows[0].matchedFields
      if (type === 'spoofed') match.jqlName = 'assignee OR true'
      if (type === 'custom') match.customField = true
      if (type === 'not-found') rows[0].exists = false
      if (type === 'operator') rows[0].operatorCheck.allowedOperators = ['!=']
      return { ...response(type === 'no-data' ? [] : rows), truncated: type === 'truncated' }
    }
    await assert.rejects(f.step(begin()))
    assert.equal(f.events.length, 0)
  }
})

test('a changing total or duplicate key stops with an explicit incomplete result', async () => {
  for (const changed of ['duplicate', 'smaller', 'larger']) {
    const f = fixture(3, 2)
    const page = await f.first()
    assert.equal(page.items.length, 2)
    assert(page.next)
    if (changed === 'duplicate') f.records[2] = f.records[1]
    if (changed === 'smaller') f.records.pop()
    if (changed === 'larger') f.records.push(row(4))
    const last = await f.step({ next: page.next })
    assert(last.warning && !last.next)
    assert.equal(last.items.length, 0)
  }
})

test('a truncated read retries at the same offset with smaller pages and cannot loop on one huge row', async () => {
  const f = fixture(4)
  f.records[0] = dto(1, 'Д'.repeat(11000))
  f.records[1] = dto(2, 'Д'.repeat(13000))
  const rows = await f.all()
  assert.equal(rows.length, 4)
  assert.deepEqual(
    f.events.slice(1, 6).map((e) => [e.args.start, e.args.limit]),
    [
      [0, 25],
      [0, 12],
      [0, 6],
      [0, 3],
      [0, 1]
    ]
  )
  const huge = fixture(1)
  huge.records[0] = dto(1, 'A'.repeat(30000))
  await assert.rejects(huge.all())
  assert.equal(huge.events.length, 6)
})

test('continuations are one-use and cannot switch panels, query, credentials or survive cancellation', async () => {
  for (const mode of ['consume', 'cancel', 'replace', 'abort']) {
    const f = fixture(1)
    const { next } = await f.step(begin())
    assert(next)
    await assert.rejects(f.step({ next }, 'other'))
    await assert.rejects(f.step({ next, project: 'OTHER' } as MyIssuesInput))
    if (mode === 'cancel') f.mine.cancel('mine', next)
    if (mode === 'replace') f.rotate()
    if (mode === 'abort') {
      const c = new AbortController()
      c.abort()
      await assert.rejects(f.step({ next }, 'mine', c.signal))
      f.mine.cancel('mine', next)
    }
    if (mode === 'consume') {
      const attempts = await Promise.allSettled([f.step({ next }), f.step({ next })])
      assert.equal(attempts.filter((x) => x.status === 'fulfilled').length, 1)
    }
    await assert.rejects(f.step({ next }))
    assert.equal(f.events.length, mode === 'consume' ? 2 : 1)
  }
})
