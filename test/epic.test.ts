import { test, assert } from 'orca/testing'
import { HubChats } from '../src/mcp-dialog.ts'
import { McpHub } from '../src/mcp-hub.ts'
import { draftsFrom, resolveDraft } from '../src/jira.ts'
import type { DraftRow } from '../src/jira.ts'
import type { AgentNext, AgentReply, HubChatStart, HubDecision } from '../src/protocol.ts'
import {
  tree,
  epic,
  story,
  work,
  processWork,
  treeFixture,
  planSteps,
  plan
} from './epic-fixture.ts'
import { task, catalog, finish } from './jira-fixture.ts'

const start: HubChatStart = {
  hubChat: true,
  id: 'tree',
  model: 'fixture',
  messages: [{ role: 'user', content: '/create_issue Epic DEMO, разложи на истории и работы' }]
}
const signal = new AbortController().signal
function preview(items: DraftRow[] = tree, init = planSteps(items)) {
  const mock = treeFixture()
  let key = mock.hubKey
  let turns = 0
  const hub = new McpHub(
    { get: async () => key, set: async () => {}, forget: async () => {} },
    mock.hub
  )
  const chats = new HubChats(hub, async () => {
    const result = init[turns++]
    if (!result) throw new Error('No extra model calls permitted')
    return result
  })
  const step = (input: HubChatStart | AgentNext, panel = 'tree') =>
    chats.step(panel, input, 'account', signal)
  const permit = (reply: AgentReply, update: Partial<HubDecision> = {}) => {
    if (!reply.more || !reply.hubPrompt) throw new Error('Missing prompt')
    const p = reply.hubPrompt
    return {
      run: reply.run,
      hubDecision: { id: p.id, approved: true, jiraConsent: p.jira?.consent, ...update }
    }
  }
  const ok = (reply: AgentReply) => step(permit(reply))
  async function first() {
    let reply = await step(start)
    while (reply.more && !reply.hubPrompt?.jira) {
      if (reply.hubPrompt) assert.equal(reply.hubPrompt.name, 'getIssueEditableFields')
      reply = reply.hubPrompt ? await ok(reply) : await step({ run: reply.run })
    }
    return reply
  }
  return {
    ...mock,
    chats,
    first,
    step,
    permit,
    ok,
    turns: () => turns,
    rotate: () => {
      key = 'other-account'
    }
  }
}
function prompt(reply: AgentReply) {
  if (!reply.more || !reply.hubPrompt) throw new Error('Missing preview')
  return reply.hubPrompt
}

test('epic plan shows full tree before first mutation, resolves only real keys and rechecks parents', async () => {
  for (const dto of [false, true]) {
    const f = preview([...tree, processWork])
    f.state.dto = dto
    const a = await f.first()
    const before = f.turns()
    const p = prompt(a)
    assert.equal(f.writes.length, 0)
    assert.equal(p.jira?.batch?.hierarchy, true)
    assert.equal(p.jira?.batch?.total, 4)
    assert.deepEqual(
      p.jira?.batch?.next.map((n) => n.parent),
      [1, 2, 2]
    )
    assert(!JSON.stringify(p).includes('DEMO-'))
    const b = await f.ok(a)
    assert.equal(f.writes.length, 1)
    assert.deepEqual(f.writes[0], { name: epic.tool, args: epic.args })
    assert.deepEqual(JSON.parse(prompt(b).parameters), { ...story.args, epicKey: 'DEMO-101' })
    assert(prompt(b).jira?.consent !== p.jira?.consent)
    const check = await f.ok(b)
    assert.equal(prompt(check).name, 'jira_get_issues')
    assert(!prompt(check).jira)
    assert.deepEqual(prompt(check).planRead?.created, ['DEMO-101', 'DEMO-102'])
    assert.equal(f.checked.length, 0)
    const c = await f.ok(check)
    assert.deepEqual(f.checked, [{ issueKeys: ['DEMO-102'] }])
    assert.equal(prompt(c).jira?.source?.key, 'DEMO-102')
    assert.equal(f.writes.length, 2)
    const args = JSON.parse(prompt(c).parameters)
    assert.equal(args.customFields.customfield_55976, 'DEMO-102')
    assert(!args.epicKey)
    const d = await f.ok(c)
    assert.deepEqual(f.writes[2].args, args)
    assert.equal(JSON.parse(prompt(d).parameters).customFields.customfield_55976, 'DEMO-102')
    const result = await f.ok(d)
    assert.equal(f.checked.length, 1)
    assert.equal(f.writes.length, 4)
    assert(!result.more && result.text.includes('DEMO-104'))
    assert.equal(f.turns(), before)
  }
})
test('siblings can attach to different branches and share no invented keys', async () => {
  const second = { ...story, args: { ...task, issueType: 'Task' } }
  const items = [epic, story, second, { ...work, parent: 3 }, work]
  const f = preview(items)
  let current = await f.first()
  while (current.more) current = await f.ok(current)
  assert.equal(f.writes.length, 5)
  assert.equal(f.writes[1].args.epicKey, 'DEMO-101')
  assert.equal(f.writes[2].args.epicKey, 'DEMO-101')
  assert.deepEqual(f.checked, [{ issueKeys: ['DEMO-103'] }, { issueKeys: ['DEMO-102'] }])
  assert.deepEqual(
    f.writes[3].args,
    resolveDraft(items[3], ['DEMO-101', 'DEMO-102', 'DEMO-103']).args
  )
  assert.deepEqual(f.writes[4].args, resolveDraft(items[4], ['DEMO-101', 'DEMO-102']).args)
})
test('mandatory fields, metadata and hierarchy are checked before any epic is offered', async () => {
  const bad = { ...work, args: { ...work.args, customFields: {} } }
  for (const init of [
    planSteps([epic, story, bad]),
    [catalog, plan()],
    planSteps([...tree, work])
  ]) {
    const f = preview(tree, [...init, finish])
    const result = await f.first()
    assert(!result.more)
    assert.equal(f.writes.length, 0)
  }
})
test('links cannot target a future node, other project, external key or forbidden level', () => {
  const parse = (items: unknown[]) => draftsFrom(JSON.stringify({ items }))
  for (const items of [
    [epic, { ...story, parent: 2 }],
    [epic, { ...story, parent: 0 }],
    [epic, { ...story, parent: 1.5 }],
    [epic, { ...story, parent: '1' }],
    [epic, { ...story, args: { ...story.args, projectKey: 'AB' } }],
    [epic, { ...story, args: { ...story.args, epicKey: 'DEMO-99' } }],
    [
      epic,
      story,
      { ...work, args: { ...work.args, customFields: { customfield_55976: 'DEMO-99' } } }
    ],
    [epic, story, { ...work, parent: 1 }],
    [epic, story, { ...work, tool: 'createSubtask' }],
    [story, work],
    [epic, story, { ...story, parent: 2 }],
    [...tree, { ...work, parent: 3 }],
    [epic, story, { tool: 'createIssue', args: task }],
    [epic, ...Array(12).fill(story)]
  ])
    assert.throws(() => parse(items))
  assert.deepEqual(parse(tree), tree)
})
test('rejection, wrong token, expired connection and ambiguous keys leave remaining cards untouched', async () => {
  for (const mode of ['reject', 'revise', 'bad-consent', 'other-panel', 'rotate', 'ambiguous']) {
    const f = preview()
    const a = await f.first()
    if (mode === 'ambiguous') f.replies.push('Created DEMO-12 and DEMO-13')
    const b = await f.ok(a)
    assert.equal(f.writes.length, 1)
    if (mode === 'ambiguous') {
      assert(!b.more)
      continue
    }
    if (mode === 'bad-consent' || mode === 'other-panel') {
      const input = f.permit(
        b,
        mode === 'bad-consent' ? { jiraConsent: prompt(a).jira?.consent } : {}
      )
      await assert.rejects(f.step(input, mode === 'other-panel' ? 'other' : 'tree'))
      if (b.more) f.chats.cancel('tree', b.run)
    } else {
      if (mode === 'rotate') f.rotate()
      const reply = await f.step(
        f.permit(b, { approved: mode === 'rotate', revise: mode === 'revise' })
      )
      assert(!reply.more && reply.text.includes('DEMO-101'))
      if (mode === 'revise') assert(!reply.more && reply.text.includes(work.args.summary))
    }
    assert.equal(f.writes.length, 1)
  }
})
test('denied, closed, missing or different parent prevents creation of a work item', async () => {
  for (const mode of ['deny', 'closed', 'error', 'type']) {
    const f = preview()
    const read = await f.ok(await f.ok(await f.first()))
    if (mode === 'closed') f.state.status = 'Closed'
    if (mode === 'error') f.state.fail = true
    if (mode === 'type') f.state.type = 'Task'
    const result = await f.step(f.permit(read, { approved: mode !== 'deny' }))
    assert(!result.more && result.text.includes('DEMO-102'))
    assert.equal(f.writes.length, 2)
    assert.equal(f.checked.length, mode === 'deny' ? 0 : 1)
  }
})
