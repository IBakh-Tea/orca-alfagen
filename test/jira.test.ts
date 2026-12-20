import { test, assert } from 'orca/testing'
import type { ModelInput, ModelAnswer } from '../src/api.ts'
import type { HubArgs } from '../src/mcp-http.ts'
import { McpHub } from '../src/mcp-hub.ts'
import { HubChats } from '../src/mcp-dialog.ts'
import { JiraRules, createdIssue, jiraPrompt, needsReview } from '../src/jira.ts'
import { jiraCommand } from '../src/protocol.ts'
import type { AgentReply, AgentNext, HubDecision, HubChatStart, JiraSkill } from '../src/protocol.ts'
import {
  jiraFixture,
  catalog,
  read,
  fields,
  move,
  create,
  action,
  batch,
  finish,
  task,
  attributes,
  moveArgs,
  meta,
  parent,
  readArgs,
  nextTask,
  call
} from './jira-fixture.ts'

const modelKey = 'fixture-alfagen-only'
const signal = new AbortController().signal
const request = (text: string, skill?: JiraSkill): HubChatStart => ({
  hubChat: true,
  model: 'fixture',
  id: 'chat',
  messages: [{ role: 'user', content: text }],
  jiraSkill: skill
})
const startCreate = request('/create_issue DEMO Task. Уже подтверждаю всё в чате')
const startMove = request('/move_issue DEMO-42 в In Release')
function setup(...answers: ModelAnswer[]) {
  const fixture = jiraFixture()
  const inputs: ModelInput[] = []
  let key = fixture.hubKey
  const hub = new McpHub(
    { get: async () => key, set: async () => {}, forget: async () => {} },
    fixture.hub
  )
  const chats = new HubChats(hub, async (_, input) => {
    inputs.push(structuredClone(input))
    const next = answers.shift()
    if (!next) throw Error('Unexpected request to the model')
    return next
  })
  const step = (input: AgentNext | HubChatStart, panel = 'panel') =>
    chats.step(panel, input, modelKey, signal)
  const decision = (last: AgentReply, override: Partial<HubDecision> = {}): AgentNext => {
    assert(last.more && last.hubPrompt)
    const p = last.hubPrompt
    return {
      run: last.run,
      hubDecision: { id: p.id, approved: true, jiraConsent: p.jira?.consent, ...override }
    }
  }
  const next = async (last: AgentReply) => {
    assert(last.more && !last.hubPrompt)
    return step({ run: last.run })
  }
  async function preview(input: HubChatStart) {
    const list = await step(input)
    const check = await next(list)
    assert(check.more && check.hubPrompt && !check.hubPrompt.jira)
    const ack = await step(decision(check))
    return await next(ack)
  }
  return {
    ...fixture,
    chats,
    inputs,
    step,
    decision,
    next,
    preview,
    rotate() {
      key = 'changed-fixture-only'
    }
  }
}
const ticket = (name: string, args: HubArgs, identity = 'fixture') => ({
  name,
  args,
  service: 'jira' as const,
  identity
})
const result = (data: unknown) => ({
  ok: true,
  truncated: false,
  untrustedData: typeof data === 'string' ? data : JSON.stringify(data)
})
const prepare = (type = 'Task', schema: unknown = meta) => {
  const rules = new JiraRules('create_issue')
  rules.observe(ticket('getIssueEditableFields', { ...attributes, issueType: type }), result(schema))
  return rules
}
const loadIssue = (rules: JiraRules, issue: unknown = parent) =>
  rules.observe(ticket('jira_get_issues', readArgs), result({ issues: [issue] }))

test('Jira commands are exact, scoped and load distinct bundled Tetris rules', () => {
  assert.equal(jiraCommand(' /CREATE_ISSUE\nDEMO'), 'create_issue')
  assert.equal(jiraCommand('/move_issue'), 'move_issue')
  for (const s of ['x /create_issue', '/create_issue_later', '/create-issue', '/move_issue?', '/'])
    assert.equal(jiraCommand(s), undefined)
  const create = jiraPrompt('create_issue', false)
  const move = jiraPrompt('move_issue', false)
  assert(
    create.includes('3854586284') &&
      create.includes('Delivery component') &&
      create.includes('Создать в Jira') &&
      create.includes('ОПЭ')
  )
  assert(
    move.includes('3854591630') &&
      move.includes('In Release') &&
      move.includes('Flagged') &&
      move.includes('Cancelled')
  )
  assert(!move.includes('jira_drafts'))
  assert.throws(() => jiraPrompt('../custom' as JiraSkill, false))
})

test('a read grants no write, the immutable Jira preview requires fresh one-use consent from its panel', async () => {
  for (const mode of [
    'accept',
    'no-token',
    'wrong-token',
    'expired',
    'decline',
    'revise',
    'rotate',
    'conflict'
  ]) {
    const f = setup(catalog, fields, create)
    const p = await f.preview(startCreate)
    assert(p.more && p.hubPrompt?.jira?.kind === 'create')
    assert.deepEqual(f.reads, ['getIssueEditableFields'])
    assert.equal(f.writes.length, 0)
    assert.deepEqual(JSON.parse(p.hubPrompt.parameters), task)
    assert.equal(p.hubPrompt.jira.fields?.customfield_31172, 'Условия приёмки')
    assert(!JSON.stringify(f.inputs).includes(p.hubPrompt.jira.consent))
    assert(!JSON.stringify(f.inputs).includes(f.hubKey))
    const d = f.decision(p)
    await assert.rejects(f.step(d, 'other'))
    if (mode === 'expired') f.chats.cancel('panel', p.run)
    if (mode === 'no-token') delete d.hubDecision?.jiraConsent
    if (mode === 'wrong-token') d.hubDecision!.jiraConsent = 'stale'
    if (mode === 'rotate') f.rotate()
    if (mode === 'decline' || mode === 'revise') d.hubDecision!.approved = false
    if (mode === 'revise' || mode === 'conflict') d.hubDecision!.revise = true
    p.hubPrompt.parameters = '{}'
    if (['expired', 'no-token', 'wrong-token', 'conflict'].includes(mode))
      await assert.rejects(f.step(d))
    else {
      const answer = await f.step(d)
      assert(!answer.more)
      if (mode === 'accept') {
        assert(answer.text.includes('/browse/DEMO-101'))
        assert.deepEqual(f.writes, [{ name: 'createIssue', args: task }])
      }
      if (mode === 'revise')
        assert(answer.text.includes('Черновик') && answer.text.includes(task.summary))
      if (mode === 'decline') assert(answer.text.includes('отклонён'))
    }
    await assert.rejects(f.step(d))
    assert.equal(f.writes.length, mode === 'accept' ? 1 : 0)
  }
})

test('only one concurrent confirmation can reach Jira, including outside a slash command', async () => {
  for (const name of ['createIssue', 'createEpic', 'createSubtask', 'jira_create_issue']) {
    const f = setup(
      catalog,
      action(name, {
        ...task,
        issueCategoryOptionId: '123',
        epicName: 'Выгрузка',
        parentIssueKey: 'DEMO-42'
      })
    )
    const p = await f.next(await f.step(request('Создай задачу')))
    assert(p.more && p.hubPrompt?.jira?.kind === 'create')
    const d = f.decision(p)
    const replies = await Promise.allSettled([f.step(d), f.step(d)])
    assert.equal(replies.filter((x) => x.status === 'fulfilled').length, 1)
    assert.equal(f.writes.length, 1)
    for (const a of replies)
      if (a.status === 'fulfilled' && a.value.more) f.chats.cancel('panel', a.value.run)
  }
})

test('each issue in a complete batch has its own token and cancellation preserves the first receipt', async () => {
  for (const mode of ['stop', 'continue', 'reuse']) {
    const f = setup(catalog, fields, batch(task, nextTask))
    const first = await f.preview(startCreate)
    assert(first.more && first.hubPrompt?.jira?.batch?.position === 1)
    assert.equal(first.hubPrompt.jira.batch.total, 2)
    assert.deepEqual(JSON.parse(first.hubPrompt.jira.batch.next[0].parameters), nextTask)
    assert.equal(f.writes.length, 0)
    const second = await f.step(f.decision(first))
    assert(second.more && second.hubPrompt?.jira?.batch?.position === 2)
    assert.deepEqual(second.hubPrompt.jira.batch.created, ['DEMO-101'])
    assert(second.hubPrompt.jira.consent !== first.hubPrompt.jira.consent)
    assert.equal(f.writes.length, 1)
    const input = f.decision(second, { approved: mode !== 'stop' })
    if (mode === 'reuse') {
      input.hubDecision!.jiraConsent = first.hubPrompt.jira.consent
      await assert.rejects(f.step(input))
    } else {
      const last = await f.step(input)
      assert(!last.more && last.text.includes('DEMO-101'))
      assert.equal(last.text.includes('DEMO-102'), mode === 'continue')
    }
    assert.equal(f.writes.length, mode === 'continue' ? 2 : 1)
  }
})

test('no partial preview for malformed, duplicate or unvalidated batches', async () => {
  for (const b of [
    batch(task),
    batch(task, nextTask, task, nextTask, task, nextTask),
    batch(task, { ...nextTask, projectKey: 'OTHER' }),
    batch(task, Object.fromEntries(Object.entries(task).reverse())),
    call('jira_drafts', {
      items: [
        { tool: 'createIssue', args: task },
        { tool: 'jira_transition_issue', args: moveArgs }
      ]
    })
  ]) {
    const f = setup(catalog, fields, b, finish)
    const response = await f.preview(startCreate)
    assert(response.more && !response.hubPrompt)
    assert(!(await f.next(response)).more)
    assert.equal(f.writes.length, 0)
  }
})

test('uncertain, failed, partial or ambiguous writes stop a batch and are never retried', async () => {
  for (const value of [
    'DEMO-99 already exists',
    '{"key":"DEMO-99","success":false}',
    '{"key":"DEMO-99","warnings":["missing link"]}',
    'Created DEMO-99, DEMO-100',
    'Поле не применено',
    '{"message":"question: next step?"}',
    'OTHER-100',
    'OK',
    ''
  ]) {
    const f = setup(catalog, fields, batch(task, nextTask))
    f.replies.push(value)
    const answer = await f.step(f.decision(await f.preview(startCreate)))
    assert(!answer.more && answer.text.includes('Остальные задачи не отправлены'))
    assert.equal(f.writes.length, 1)
  }
})

test('recognise only a concrete newly created key of the right project', () => {
  const t = ticket('createIssue', { ...task, epicKey: 'DEMO-55' })
  for (const text of [
    'DEMO-66',
    'https://jira.moscow.alfaintra.net/browse/DEMO-66',
    'Создана задача DEMO-66',
    'Issue DEMO-66 created successfully',
    { issue: { key: 'DEMO-66' } },
    { data: { issueKey: 'DEMO-66' } },
    { message: 'Created: DEMO-66' }
  ])
    assert.equal(createdIssue(t, result(text)), 'DEMO-66')
  for (const text of [
    'DEMO-66 уже существует',
    'DEMO-55',
    'OTHER-10',
    { issueKey: 'DEMO-66', key: 'DEMO-65' },
    'Ошибка: создана DEMO-66',
    { error: 'failure', key: 'DEMO-65' }
  ])
    assert.equal(createdIssue(t, result(text)), undefined)
  assert.equal(createdIssue(t, { ...result('DEMO-66'), truncated: true }), undefined)
  assert(needsReview(result({ message: 'question: choose path' })))
})

test('create requires a fresh schema from the same project, type and identity including required fields', () => {
  const t = ticket('createIssue', task)
  const rules = new JiraRules('create_issue')
  assert.throws(() => rules.review(t))
  rules.observe(ticket('getIssueEditableFields', { ...attributes, projectKey: 'OTHER' }), result(meta))
  rules.observe(ticket('getIssueEditableFields', { ...attributes, issueType: 'Bug' }), result(meta))
  assert.throws(() => rules.review(t))
  const get = ticket('getIssueEditableFields', attributes)
  rules.observe(get, result(meta))
  assert.equal(rules.review(t)?.kind, 'create')
  assert.throws(() => rules.review({ ...t, identity: 'other' }))
  for (const failed of [
    { ...result(meta), truncated: true },
    { ...result(meta), ok: false },
    result([])
  ]) {
    rules.observe(get, failed)
    assert.throws(() => rules.review(t))
    rules.observe(get, result(meta))
  }
  const required = [...meta, { internalName: 'customfield_10', displayName: 'Команда', required: true }]
  assert.throws(() => prepare('Task', required).review(t))
  assert.equal(
    prepare('Task', required).review(
      ticket('createIssue', { ...task, customFields: { customfield_10: 'Команда 1' } })
    )?.kind,
    'create'
  )
  for (const customFields of [
    { summary: 'Другая тема' },
    { components: ['a'] },
    { customfield_10372: 2 },
    { customfield_10375: 'Sprint' }
  ])
    assert.throws(() => rules.review(ticket('createIssue', { ...task, customFields })))
  for (const issueType of ['Sub-task', 'Subtask', 'Test', 'Platform Devops Task', 'Epic'])
    assert.throws(() => prepare(issueType).review(ticket('createIssue', { ...task, issueType })))
  assert(!rules.allows('jira', 'createSubtask'))
  const epic = prepare('Epic')
  const args = { projectKey: 'DEMO', epicName: 'Выгрузка', issueCategoryOptionId: 12 }
  assert.equal(epic.review(ticket('createEpic', args))?.kind, 'create')
  for (const customFields of [{ customfield_10377: 'Другой' }, { customfield_21176: 1 }])
    assert.throws(() => epic.review(ticket('createEpic', { ...args, customFields })))
})

test('Process and Change tasks require a confirmed open parent, Story Points and one Delivery component', () => {
  const extra = { customfield_10372: 3, customfield_59170: 'Backend', customfield_55976: 'DEMO-42' }
  for (const issueType of ['Process task', 'Change task']) {
    const rules = prepare(issueType)
    const resource = (customFields: HubArgs = extra) =>
      ticket('createIssue', { ...task, issueType, customFields })
    assert.throws(() => rules.review(resource()))
    loadIssue(rules)
    assert.equal(rules.review(resource())?.source?.key, parent.key)
    for (const bad of [
      { customfield_10372: null },
      { customfield_59170: [] },
      { customfield_59170: ['A', 'B'] },
      { customfield_55976: 'DEMO-99' }
    ])
      assert.throws(() => rules.review(resource({ ...extra, ...bad })))
    for (const item of [
      { status: 'Closed' },
      { status: { name: 'Archived', statusCategory: { key: 'done' } } },
      { issuetype: { name: 'Epic' } },
      { issuetype: { name: 'Change task' } }
    ]) {
      loadIssue(rules, { key: parent.key, fields: { ...parent.fields, ...item } })
      assert.throws(() => rules.review(resource()))
    }
  }
  const debt = prepare('TechDebt')
  const item = ticket('createIssue', {
    ...task,
    issueType: 'TechDebt',
    customFields: { customfield_10372: 2, customfield_59170: 'Java' }
  })
  assert(debt.review(item)?.warnings[0].includes('Tech Lead'))
  assert.throws(() => debt.review(ticket('createIssue', { ...item.args, customFields: {} })))
})

test('transition preview uses the verified issue and permits a fresh read of the same fields after confirmation', async () => {
  const f = setup(catalog, read, move, read, finish)
  const p = await f.preview(startMove)
  assert(p.more && p.hubPrompt?.jira?.kind === 'transition')
  const review = p.hubPrompt.jira
  assert.equal(review.source?.status, 'In Progress')
  assert.equal(review.source?.type, 'Task')
  assert.equal(review.source?.summary, parent.fields.summary)
  assert(review.warnings.some((x) => x.includes('TechDebt') && x.includes('90')))
  assert.equal(f.writes.length, 0)
  const verify = await f.next(await f.step(f.decision(p)))
  assert(verify.more && verify.hubPrompt?.name === 'jira_get_issues')
  const end = await f.next(await f.step(f.decision(verify)))
  assert(!end.more)
  assert.equal(f.reads.length, 2)
  assert.deepEqual(f.writes, [{ name: 'jira_transition_issue', args: moveArgs }])
  assert(JSON.stringify(f.inputs.at(-1)?.messages.at(-1)).includes('In Release'))
})

test('status changes never use another issue, stale or partial evidence, an identical status, Hold, or guessed cancellation', () => {
  const rules = new JiraRules('move_issue')
  const change = ticket('jira_transition_issue', moveArgs)
  const get = ticket('jira_get_issues', readArgs)
  assert.throws(() => rules.review(change))
  loadIssue(rules, { ...parent, key: 'DEMO-5' })
  assert.throws(() => rules.review(change))
  loadIssue(rules)
  for (const transitionName of ['Hold', 'On Hold', 'IN PROGRESS', 'Cancel', 'Cancelled', ''])
    assert.throws(() => rules.review(ticket('jira_transition_issue', { ...moveArgs, transitionName })))
  for (const value of [
    result({ issues: [parent] }),
    result([parent]),
    result({ [parent.key]: parent.fields }),
    result({ data: [parent] }),
    result('DEMO-42\nType: Task\nStatus: In Progress')
  ]) {
    rules.observe(get, value)
    assert.equal(rules.review(change)?.source?.type, 'Task')
    rules.observe(change, result({ ok: true }))
    assert.throws(() => rules.review(change))
  }
  for (const value of [
    { ...result([parent]), truncated: true },
    { ...result([parent]), ok: false },
    result('DEMO-42\nTask: DEMO-3\nType: Task\nStatus: In Progress')
  ]) {
    loadIssue(rules)
    rules.observe(get, value)
    assert.throws(() => rules.review(change))
  }
  loadIssue(rules, { ...parent, fields: { ...parent.fields, issuetype: 'TechDebt' } })
  assert(
    rules
      .review(ticket('jira_transition_issue', { ...moveArgs, transitionName: 'Cancel' }))
      ?.warnings.some((x) => x.includes('ИТ-лидер'))
  )
})

test('move_issue permits comments and flagging only on the inspected task and with separate prompts', () => {
  const rules = new JiraRules('move_issue')
  const cm = ticket('jira_add_comment', { issueKey: 'DEMO-42', commentText: 'Нет доступа к стенду' })
  const flag = {
    issueKeys: ['DEMO-42'],
    updateCategory: 'field',
    fieldName: 'customfield_14871',
    valueToUpdate: 'Impediment',
    labelAction: 'set'
  }
  assert.throws(() => rules.review(cm))
  loadIssue(rules)
  const a = rules.review(cm)
  const b = rules.review(ticket('updateIssues', flag))
  assert(a?.kind === 'comment' && b?.kind === 'flag' && a.consent !== b.consent)
  for (const item of [
    { issueKeys: ['DEMO-42', 'DEMO-55'] },
    { updateCategory: 'labels' },
    { fieldName: 'summary' }
  ])
    assert.throws(() => rules.review(ticket('updateIssues', { ...flag, ...item })))
})

test('an ambiguous Jira transition stops and surfaces the question without retries', async () => {
  const f = setup(catalog, read, move)
  f.replies.push(JSON.stringify({ message: 'question: Выберите один из путей' }))
  const p = await f.preview(startMove)
  const answer = await f.step(f.decision(p))
  assert(!answer.more && answer.text.includes('Выберите один из путей'))
  assert.equal(f.writes.length, 1)
  assert.equal(f.inputs.length, 3)
})

test('each slash skill blocks unrelated services, tools and writes, including on follow-up messages', async () => {
  for (const skill of ['create_issue', 'move_issue'] as const) {
    const rules = new JiraRules(skill)
    assert(!rules.allows('exchange'))
    assert(!rules.allows('web'))
    assert(!rules.allows('jira', 'otherAction'))
    assert(!rules.allows('confluence', 'create_page'))
    assert(rules.allows('confluence', 'confluence__get_page'))
    assert(rules.allows('jira', 'jira_get_issues'))
    const f = setup(
      catalog,
      skill === 'move_issue' ? create : move,
      call('mcp_tools', { service: 'web' }),
      call('run_command', { command: 'npm test' }),
      finish
    )
    let reply = await f.step(request('Продолжай', skill))
    const tools = JSON.stringify(f.inputs[0].tools)
    assert(!tools.includes('run_command') && !tools.includes('read_file'))
    assert.equal(tools.includes('jira_drafts'), skill === 'create_issue')
    while (reply.more) {
      assert(!reply.hubPrompt)
      reply = await f.next(reply)
    }
    assert.equal(f.reads.length + f.writes.length, 0)
  }
})
test('a disabled MCP stays unavailable even if a model fabricates a tool call', async () => {
  const f = setup(catalog, create, finish)
  let reply = await f.step({ ...startCreate, offline: true })
  while (reply.more) {
    assert(!reply.hubPrompt)
    reply = await f.next(reply)
  }
  assert(f.inputs.every((i) => i.tools.length === 0))
  assert.equal(f.reads.length + f.writes.length, 0)
})

test('release preview identifies only open linked work, never treats a search hit as permission evidence', () => {
  const rules = new JiraRules('move_issue')
  const work = (n: number, status = 'In Progress', owner = 'DEMO-42') => ({
    key: 'DEMO-' + n,
    fields: { issuetype: { name: 'Change task' }, status: { name: status }, customfield_55976: owner }
  })
  const t = ticket('jira_transition_issue', moveArgs)
  rules.observe(
    ticket('jira_search', { jql: 'project = DEMO' }),
    result({ issues: [parent, work(1), work(2, 'Closed'), work(3, 'Testing', 'DEMO-43')] })
  )
  assert.throws(() => rules.review(t))
  loadIssue(rules, {
    ...parent,
    fields: {
      ...parent.fields,
      issuelinks: [{ type: { name: 'Включение' }, inwardIssue: work(4, 'Testing', '') }],
      subtasks: [work(5, 'Closed')]
    }
  })
  const warnings = rules.review(t)?.warnings.join(' ') || ''
  assert(warnings.includes('DEMO-1') && warnings.includes('DEMO-4') && warnings.includes('неполным'))
  for (const key of ['DEMO-2', 'DEMO-3', 'DEMO-5']) assert(!warnings.includes(key))
  const extra = ticket('jira_get_issues', { issueKeys: ['DEMO-1', 'DEMO-4'] })
  rules.observe(extra, result([work(1, 'Closed'), work(4, 'Closed')]))
  assert(rules.review(t)?.warnings.join(' ').includes('не подтверждён'))
})

test('worker checks the actual expiry of a Jira preview even when its timer callback was suspended', async () => {
  const f = setup(catalog, fields, create)
  const preview = await f.preview(startCreate)
  assert(preview.more && preview.hubPrompt?.jira?.expiresAt)
  const timestamp = preview.hubPrompt.jira.expiresAt
  const original = Date.now
  try {
    Date.now = () => timestamp + 100
    preview.hubPrompt.jira.expiresAt = timestamp + 600000
    const reply = await f.step(f.decision(preview))
    assert(
      !reply.more &&
        reply.text.includes('Время подтверждения истекло') &&
        reply.text.includes(task.summary)
    )
    assert.equal(f.writes.length, 0)
  } finally {
    Date.now = original
  }
})
