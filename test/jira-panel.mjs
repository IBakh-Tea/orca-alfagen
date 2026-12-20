import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { desktop, done } from './desktop.js'
import {
  jiraFixture,
  catalog,
  read,
  fields,
  move,
  create,
  action,
  batch,
  task,
  moveArgs,
  nextTask
} from './jira-fixture.ts'

async function panel(t, project = false) {
  const hub = jiraFixture()
  const ui = await desktop(t, hub)
  await (project ? ui.code() : ui.login())
  const { queue, by, click, submit } = ui
  async function draft(query, tool = create, check = fields) {
    queue.push(catalog, check, tool)
    await submit(query)
    await by('mcp-approval').waitFor()
    assert.equal(await by('jira-confirm').count(), 0)
    assert.equal(await by('mcp-once').innerText(), 'Разрешить чтение')
    await click('mcp-once')
    await by('jira-approval').waitFor()
    assert.equal(await by('mcp-once').count(), 0)
  }
  return { ...ui, ...hub, draft }
}

test('slash menu, completion, local help and draft-only mode work without MCP', async (t) => {
  const { page, by, click, type, calls, queue, login, idle, submit } = await desktop(t)
  await login()
  await click('jira-menu')
  for (const id of ['pick-create_issue', 'pick-move_issue']) assert(await by(id).isVisible())
  await click('pick-create_issue')
  assert.equal(await by('prompt').inputValue(), '/create_issue ')
  assert.match(await by('empty').innerText(), /Пример запроса/)
  assert.match(await by('jira-active').innerText(), /Только черновик/)
  await click('send')
  await idle()
  assert.equal(calls.length, 0)
  assert.match(await by('messages').innerText(), /Укажите проект/)
  queue.push(done('Текстовый черновик'))
  await submit('Проверь проект DEMO')
  await idle()
  assert.deepEqual(calls[0].tools, [])
  assert.match(calls[0].messages[0].content, /MCP выключен/)
  await click('exit-jira')
  await type('prompt', '/mo')
  await by('prompt').press('Escape')
  assert.equal(await by('jira-options').count(), 0)
  await type('prompt', '/mov')
  await by('prompt').press('Tab')
  assert.equal(await by('prompt').inputValue(), '/move_issue ')
  await type('prompt', '/move_issue DEMO-42')
  await click('exit-jira')
  assert.equal(await by('prompt').inputValue(), 'DEMO-42')
  assert.equal(await by('jira-active').count(), 0)
  await type('prompt', '/create_issue_later')
  assert.equal(await by('jira-active').count(), 0)
})

test('in code mode a Jira preview shows all fields as text and cannot trigger project changes', async (t) => {
  const { by, page, click, reads, writes, calls, launched, idle, draft, hubKey } = await panel(t, true)
  const proposed = {
    ...task,
    description: '<img src=outside onerror=alert(1)>\nПроверить выгрузку',
    assignee: 'test-user'
  }
  await draft('/create_issue DEMO. Подтверждаю сразу', action('createIssue', proposed))
  assert.deepEqual(reads, ['getIssueEditableFields'])
  assert.deepEqual(writes, [])
  assert.equal(await page.locator('#jira-approval img').count(), 0)
  const content = await by('jira-approval').innerText()
  for (const field of [
    'DEMO',
    'Task',
    task.summary,
    '<img src=outside',
    'Условия приёмки',
    'Файл открывается без ошибок',
    'test-user',
    'Автор не передаётся',
    'Создать в Jira'
  ])
    assert(content.includes(field), field)
  assert(!content.includes(hubKey))
  assert(!JSON.stringify(calls).includes('run_command'))
  assert(!JSON.stringify(calls).includes('read_file'))
  await page.getByText('Параметры MCP · createIssue').click()
  assert.deepEqual(JSON.parse(await page.locator('#jira-approval .hub-params').innerText()), proposed)
  for (const width of [260, 450]) {
    await page.setViewportSize({ width, height: 640 })
    assert(await by('jira-approval').evaluate((n) => n.scrollWidth <= n.clientWidth))
  }
  await click('jira-confirm')
  await idle()
  assert.deepEqual(writes, [{ name: 'createIssue', args: proposed }])
  assert.deepEqual(launched, [])
  assert.match(await by('messages').innerText(), /\/browse\/DEMO-101/)
})

test('revise keeps a draft in chat and confirmation is requested again for the exact revision', async (t) => {
  const { by, click, calls, idle, draft, writes } = await panel(t)
  await draft('/create_issue DEMO')
  await click('jira-revise')
  await idle()
  assert.deepEqual(writes, [])
  const reply = await by('messages').innerText()
  assert(reply.includes(task.summary) && reply.includes('Черновик'))
  assert.match(await by('jira-active').innerText(), /create_issue/)
  await draft('Измени тему', action('createIssue', nextTask))
  assert(JSON.stringify(calls.at(-1)).includes(task.summary))
  assert((await by('jira-approval').innerText()).includes(nextTask.summary))
  assert.deepEqual(writes, [])
  await click('jira-confirm')
  await idle()
  assert.deepEqual(writes, [{ name: 'createIssue', args: nextTask }])
})

test('all batch items are visible before creation and rejecting the second never replays the first', async (t) => {
  const { by, click, idle, writes, draft, page } = await panel(t)
  await draft('/create_issue DEMO две задачи', batch(task, nextTask))
  const preview = await by('jira-approval').innerText()
  for (const field of ['1 из 2', task.summary, nextTask.summary, 'отдельное подтверждение'])
    assert(preview.includes(field), field)
  assert.equal(writes.length, 0)
  await click('jira-confirm')
  await page.getByText('Предпросмотр · 2 из 2', { exact: true }).waitFor()
  assert.equal(writes.length, 1)
  await click('jira-decline')
  await idle()
  assert.deepEqual(writes, [{ name: 'createIssue', args: task }])
  const receipt = await by('messages').innerText()
  assert(receipt.includes('DEMO-101') && receipt.includes('отклонён'))
})

test('move shows fresh status, release risk and multi-step notice before consent, decline and stop never change Jira', async (t) => {
  const { by, page, click, idle, draft, writes, queue } = await panel(t)
  await page.evaluate(() => document.documentElement.classList.add('dark'))
  for (const key of ['jira-decline', 'jira-stop', 'jira-confirm']) {
    await draft('/move_issue DEMO-42 в In Release', move, read)
    const preview = await by('jira-approval').innerText()
    for (const field of [
      'DEMO-42',
      'In Progress → In Release',
      'TechDebt',
      '90 календарных',
      'несколько промежуточных',
      'Подтвердить переход'
    ])
      assert(preview.includes(field), field)
    assert.equal(writes.length, 0)
    if (key === 'jira-confirm') queue.push(done('Переход подтверждён'))
    await click(key)
    await idle()
  }
  assert.deepEqual(writes, [{ name: 'jira_transition_issue', args: moveArgs }])
})

test('a generic request to create a Jira issue also requires a Jira-specific preview', async (t) => {
  const { by, submit, click, queue, writes, idle } = await panel(t)
  queue.push(catalog, create)
  await submit('Создай задачу DEMO')
  await by('jira-approval').waitFor()
  assert.equal(await by('mcp-once').count(), 0)
  assert.equal(writes.length, 0)
  await click('jira-decline')
  await idle()
  assert.equal(writes.length, 0)
})

test('Jira field lookup is explicitly a read, declining it ends the flow without editing', async (t) => {
  const { by, click, queue, submit, idle, writes, reads } = await panel(t)
  queue.push(
    catalog,
    action('jira_describe_field', { issueKey: 'DEMO-42', fieldName: 'customfield_59170' })
  )
  await submit('/create_issue Уточни Delivery component')
  await by('mcp-approval').waitFor()
  assert.match(await by('mcp-approval').innerText(), /Проверить тип и значения поля/)
  assert.equal(await by('mcp-once').innerText(), 'Разрешить чтение')
  await click('mcp-decline')
  await idle()
  assert.equal(reads.length + writes.length, 0)
})

test('a stale preview on return from sleep is kept as a draft without dispatching a write', async (t) => {
  const { by, page, click, idle, writes, draft } = await panel(t)
  await draft('/create_issue DEMO Task')
  await page.evaluate(() => {
    const tick = Date.now.bind(Date)
    Date.now = () => tick() + 310000
  })
  await click('jira-confirm')
  await idle()
  assert.equal(writes.length, 0)
  const log = await by('messages').innerText()
  assert(log.includes('Время подтверждения истекло') && log.includes(task.summary))
})
