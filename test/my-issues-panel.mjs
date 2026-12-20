import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { desktop, done } from './desktop.js'
import { mineFixture, dto, response, row } from './my-issues-fixture.ts'

test('slash menu opens scoped read consent; cancellation performs no Jira or model call', async (t) => {
  const f = mineFixture()
  const { by, page, login, click, type, calls, submit } = await desktop(t, f)
  await login()
  await click('jira-menu')
  await click('pick-my_issues')
  assert.equal(await by('prompt').inputValue(), '/my_issues ')
  await click('send')
  assert.match(await by('my-issues').innerText(), /Все проекты/)
  await page.getByText('Фильтр JQL').click()
  assert.match(
    await page.locator('.hub-params').innerText(),
    /assignee = currentUser\(\) AND statusCategory != Done/
  )
  await click('mine-close')
  await by('chat').waitFor()
  assert.equal(await by('prompt').inputValue(), '')
  await type('prompt', '/my')
  await by('prompt').press('Tab')
  assert.equal(await by('prompt').inputValue(), '/my_issues ')
  await click('exit-jira')
  assert.equal(await by('prompt').inputValue(), '')
  for (const q of ['/my_issues DEMO OR priority = 1', '/my_issues DEMO-3', '/my_issues "AAA"']) {
    await submit(q)
    await by('chat-error').waitFor()
    assert.equal(await by('my-issues').count(), 0)
  }
  assert.equal(f.events.length + calls.length, 0)
})

test('personal list works in Code, follows every page, filters locally, escapes titles and only prefills a move', async (t) => {
  const f = mineFixture(53, 5)
  f.records[1] = dto(2, '<img src=outside> <script>alert(1)</script>')
  f.records[52] = {
    ...row(53),
    fields: { ...row(53).fields, status: { name: 'Согласование продукта и проверка исправлений' } }
  }
  const { page, by, code, click, type, submit, calls, launched } = await desktop(t, f)
  await code()
  await submit('/MY_ISSUES demo')
  await by('mine-load').waitFor()
  assert.match(await by('my-issues').innerText(), /Проект DEMO/)
  assert.equal(f.events.length, 0)
  await click('mine-load')
  await by('mine-refresh').waitFor()
  assert.equal(f.events.length, 12)
  assert(
    f.events
      .slice(1)
      .every((r) => r.args.projects_filter === 'DEMO' && r.args.jql.includes('project = "DEMO"'))
  )
  assert.match(await by('mine-count').innerText(), /Всего 53/)
  assert.equal(await page.locator('.mine-card').count(), 25)
  await click('mine-more')
  assert.equal(await page.locator('.mine-card').count(), 50)
  await click('mine-more')
  assert.equal(await page.locator('.mine-card').count(), 53)
  assert.equal(await by('mine-more').count(), 0)
  const contents = await by('my-issues').innerText()
  assert(
    contents.includes('03.01.2027') &&
      contents.includes('High') &&
      contents.includes('<img src=outside>')
  )
  assert(
    !contents.includes('HIDDEN') && !contents.includes(f.hubKey) && !contents.includes('not-for-panel')
  )
  assert.equal(await page.locator('.mine-card img, .mine-card script').count(), 0)
  await type('mine-filter', 'согласование')
  await page.setViewportSize({ width: 260, height: 640 })
  await page.evaluate(() => document.documentElement.classList.add('dark'))
  assert.match(await by('mine-count').innerText(), /Найдено 1 из 53/)
  assert.equal(await page.locator('.mine-card').count(), 1)
  assert(await by('my-issues').evaluate((n) => n.scrollWidth === n.clientWidth))
  assert(await page.locator('.mine-status > span').evaluate((n) => n.scrollHeight <= n.clientHeight + 1))
  await type('mine-filter', 'нет такого ключа')
  assert.match(await by('my-issues').innerText(), /ничего не найдено/)
  await click('mine-clear')
  await type('mine-filter', 'demo-53')
  await page.locator('.mine-move').click()
  await by('chat').waitFor()
  assert.equal(await by('prompt').inputValue(), '/move_issue DEMO-53 ')
  assert(!(await by('empty').innerText()).includes('DEMO-42'))
  assert.equal(f.events.length, 12)
  assert.equal(calls.length + launched.length, 0)
})

test('the list can be refreshed, copied and closed without sending its contents to model history', async (t) => {
  const f = mineFixture(0)
  const { page, by, login, click, submit, calls, idle, queue } = await desktop(t, f)
  await login()
  await submit('/my_issues')
  await click('mine-load')
  await by('mine-empty').waitFor()
  assert.match(await by('mine-count').innerText(), /Всего 0/)
  f.records.push(dto(348, 'Только в локальном списке'))
  await click('mine-refresh')
  await page.locator('.mine-card').waitFor()
  assert.equal(f.events.length, 4)
  assert.equal(await by('mine-empty').count(), 0)
  await page.evaluate(() =>
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: async (s) => {
          window.testCopied = s
        }
      },
      configurable: true
    })
  )
  await page.getByTitle('Скопировать ссылку на DEMO-348').click()
  assert.equal(
    await page.evaluate(() => window.testCopied),
    'https://jira.moscow.alfaintra.net/browse/DEMO-348'
  )
  await click('mine-back')
  await by('chat').waitFor()
  assert.equal(await by('jira-active').count(), 0)
  assert.equal(await by('messages').innerText(), '')
  queue.push(done('Привет'))
  await submit('Проверь обычный чат')
  await idle()
  assert.equal(calls.length, 1)
  const msgs = JSON.stringify(calls[0].messages)
  for (const forbidden of ['DEMO-348', 'Только в локальном списке', '/my_issues', 'jira.mine'])
    assert(!msgs.includes(forbidden))
})

test('MCP disabled shows a connection action and never fabricates a list or starts the model', async (t) => {
  const { login, submit, by, click, calls } = await desktop(t)
  await login()
  await submit('/my_issues')
  await by('mine-connect').waitFor()
  assert.equal(await by('mine-load').count(), 0)
  await click('mine-connect')
  await by('mcp-settings').waitFor()
  await click('mcp-back')
  await by('mine-close').waitFor()
  await click('mine-close')
  assert.equal(calls.length, 0)
})

test('stopping an in-progress search or leaving the view aborts the page request without losing context', async (t) => {
  const f = mineFixture(3, 1)
  const real = f.hub.call
  let aborted = 0
  f.hub.call = async (...args) => {
    if (args[2] === 'jira_search' && args[3].start === 1) {
      return await new Promise((resolve, reject) => {
        args[4].addEventListener(
          'abort',
          () => {
            aborted++
            reject(args[4].reason)
          },
          { once: true }
        )
      })
    }
    return real(...args)
  }
  const { by, page, login, click, submit, calls } = await desktop(t, f)
  await login()
  await submit('/my_issues')
  await click('mine-load')
  await page.locator('.mine-card').waitFor()
  await click('mine-stop')
  await by('mine-error').waitFor()
  assert.match(await by('mine-error').innerText(), /остановлена.*неполный/)
  assert.equal(await page.locator('.mine-card').count(), 1)
  await click('mine-refresh')
  await page.getByText('Загружено 1 из 3', { exact: true }).waitFor()
  await click('mine-back')
  await by('chat').waitFor()
  await by('prompt').fill('Новый черновик')
  assert.equal(aborted, 2)
  assert.equal(await by('my-issues').count(), 0)
  assert.equal(calls.length, 0)
})

test('a later failed page is not an empty or complete list, refresh starts a clean search', async (t) => {
  const f = mineFixture(3, 2)
  const original = f.hub.call
  f.hub.call = async (...args) => {
    if (args[2] === 'jira_search' && args[3].start === 2)
      return { ...response('sensitive error from server'), failed: true }
    return original(...args)
  }
  const { by, page, login, submit, click } = await desktop(t, f)
  await login()
  await submit('/my_issues')
  await click('mine-load')
  await by('mine-error').waitFor()
  assert.equal(await page.locator('.mine-card').count(), 2)
  assert.match(await by('mine-count').innerText(), /Загружено 2 из 3/)
  assert.equal(await by('mine-empty').count(), 0)
  assert(!(await by('my-issues').innerText()).includes('sensitive error'))
  f.hub.call = original
  await click('mine-refresh')
  await page.getByText(/Всего 3/).waitFor()
  assert.equal(await by('mine-error').count(), 0)
  assert.equal(await page.locator('.mine-card').count(), 3)
})
