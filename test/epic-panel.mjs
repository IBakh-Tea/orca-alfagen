import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { desktop } from './desktop.js'
import { treeFixture, planSteps, epic, story, work } from './epic-fixture.ts'

async function open(t) {
  const mock = treeFixture()
  const ui = await desktop(t, mock)
  await ui.login()
  const { by, page, queue, submit, click } = ui
  queue.push(...planSteps())
  await submit('/create_issue Epic DEMO. Разложи на истории и работы, покажи весь план.')
  for (const kind of ['Epic', 'User Story', 'Change task']) {
    await page.locator('#mcp-approval .hub-params').filter({ hasText: kind }).waitFor()
    await click('mcp-once')
  }
  await by('jira-approval').waitFor()
  return { ...ui, ...mock }
}
test('an epic shows every dependency and reuses no consent as parent keys arrive', async (t) => {
  const { by, page, click, checked, writes, idle, calls } = await open(t)
  assert.equal(writes.length, 0)
  const initial = await by('jira-approval').innerText()
  for (const phrase of [
    'Эпик и задачи',
    '1 из 3',
    epic.args.epicName,
    story.args.summary,
    work.args.summary,
    'Эпик · карточка №1',
    'Родитель · карточка №2'
  ])
    assert(initial.includes(phrase), phrase)
  assert(!initial.includes('Уже созданы'))
  assert(!initial.includes('DEMO-'))
  for (const width of [260, 450]) {
    await page.setViewportSize({ width, height: 640 })
    assert(await by('jira-approval').evaluate((n) => n.scrollWidth <= n.clientWidth))
  }
  const turns = calls.length
  await click('jira-confirm')
  await page.getByText('Предпросмотр · 2 из 3', { exact: true }).waitFor()
  assert.equal(writes.length, 1)
  await page
    .locator('#jira-approval .jira-card')
    .first()
    .getByText('DEMO-101', { exact: true })
    .waitFor()
  await click('jira-confirm')
  await by('mcp-approval').waitFor()
  assert.equal(writes[1].args.epicKey, 'DEMO-101')
  assert.equal(checked.length, 0)
  assert.match(await by('mcp-approval').innerText(), /Проверить родителя/)
  assert.equal(await by('jira-confirm').count(), 0)
  await click('mcp-once')
  await page.getByText('Предпросмотр · 3 из 3', { exact: true }).waitFor()
  assert.equal(checked.length, 1)
  assert.equal(writes.length, 2)
  assert.match(await by('jira-approval').innerText(), /Родитель · DEMO-102 · User Story/)
  await click('jira-confirm')
  await idle()
  assert.equal(writes[2].args.customFields.customfield_55976, 'DEMO-102')
  assert.equal(calls.length, turns)
  assert.match(await by('messages').innerText(), /DEMO-103/)
})

test('declining a child leaves only the parent, and revise retains the unsent work plan', async (t) => {
  const { by, click, writes, idle, page } = await open(t)
  await click('jira-confirm')
  await page.getByText('Предпросмотр · 2 из 3', { exact: true }).waitFor()
  await click('jira-revise')
  await idle()
  const text = await by('messages').innerText()
  assert(
    text.includes('DEMO-101') && text.includes(work.args.summary) && text.includes('родитель №2')
  )
  assert.equal(writes.length, 1)
})
