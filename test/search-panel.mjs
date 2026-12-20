import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { desktop, done } from './desktop.js'
import { searchFixture, tools } from './search-fixture.ts'

async function panel(t, code = false) {
  const mock = searchFixture()
  const ui = await desktop(t, mock)
  await (code ? ui.code() : ui.login())
  return { ...ui, ...mock }
}
test('chat quick actions enter Jira, open local list or start an internal search without any call', async (t) => {
  const { by, page, type, click, network, calls } = await panel(t)
  assert.deepEqual(await by('starters').locator('button').allTextContents(), [
    'Создать задачу',
    'Мои задачи',
    'Умный поиск'
  ])
  await type('prompt', 'Мой черновик')
  await click('start-create')
  assert.equal(await by('prompt').inputValue(), '/create_issue Мой черновик')
  assert.match(await by('empty').innerText(), /разбить его/)
  await click('exit-jira')
  await click('start-mine')
  await by('mine-load').waitFor()
  await click('mine-close')
  assert.equal(await by('prompt').inputValue(), 'Мой черновик')
  await click('start-search')
  assert.equal(await by('search-query').inputValue(), '')
  assert.match(await by('search-go').innerText(), /ARAG/)
  await click('search-back')
  assert.equal(await by('prompt').inputValue(), 'Мой черновик')
  assert.equal(network.length + calls.length, 0)
  for (const width of [260, 330, 480]) {
    await page.setViewportSize({ width, height: 580 })
    assert(await by('starters').evaluate((n) => n.scrollWidth <= n.clientWidth))
  }
})
test('ARAG and Yandex have separate inputs, require explicit search, isolate sources and discard history', async (t) => {
  const { page, by, text, calls, queue, submit, click, type, network, idle } = await panel(t)
  await click('start-search')
  await type('search-query', 'Внутренний проект DEMO-42')
  await text('Интернет').click()
  assert.equal(await by('search-query').inputValue(), '')
  assert(await by('search-go').isDisabled())
  assert.match(await by('search-notice').innerText(), /Яндекс/)
  await type('search-query', 'JavaScript isArray')
  await text('База знаний').click()
  assert.equal(await by('search-query').inputValue(), 'Внутренний проект DEMO-42')
  assert.equal(network.length, 0)
  await click('search-go')
  await by('search-count').waitFor()
  assert.equal(await page.locator('.search-card').count(), 2)
  assert.match(await by('smart-search').innerText(), /Сверьте суммы/)
  assert.equal(await by('smart-search').locator('img').count(), 0)
  assert.equal(calls.length, 0)
  assert.deepEqual(network, [
    { service: 'arag', name: tools.arag, args: { query: 'Внутренний проект DEMO-42', top_k: 6 } }
  ])
  queue.push(done('Сверьте суммы [1]'))
  await click('search-summarize')
  assert.equal(await by('search-answer').innerText(), 'Сверьте суммы [1]')
  assert.deepEqual(calls[0].tools, [])
  assert.equal(network.length, 1)
  await text('Интернет').click()
  assert.equal(await by('search-query').inputValue(), 'JavaScript isArray')
  assert.equal(await by('search-count').count(), 0)
  assert.equal(await by('search-answer').count(), 0)
  await click('search-go')
  await by('search-count').waitFor()
  assert.deepEqual(network[1], {
    service: 'web',
    name: tools.web,
    args: { query: 'JavaScript isArray', requestedResults: 6 }
  })
  await page.evaluate(() =>
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: async (s) => {
          window.copied = s
        }
      },
      configurable: true
    })
  )
  await page.getByLabel('Скопировать ссылку 1').click()
  assert.equal(await page.evaluate(() => window.copied), 'https://example.org/array')
  await click('search-back')
  queue.push(done('ok'))
  await submit('Что ты умеешь?')
  await idle()
  assert.equal(calls.length, 2)
  assert.equal(calls[1].messages.length, 2)
  assert(!JSON.stringify(calls[1]).includes('Сверьте суммы'))
})
test('slash commands run in Code without project actions or accidental writes on Enter', async (t) => {
  const { by, page, launched, click, calls, type, network } = await panel(t, true)
  assert.equal(await by('starters').count(), 0)
  assert.equal(await by('code-starters').locator('button').count(), 4)
  await click('jira-menu')
  for (const name of ['create_issue', 'move_issue', 'my_issues', 'arag', 'web_search'])
    assert.equal(await by('pick-' + name).count(), 1)
  await click('pick-arag')
  assert.equal(await by('prompt').inputValue(), '/arag ')
  await type('prompt', '/web')
  await by('prompt').press('Tab')
  assert.equal(await by('prompt').inputValue(), '/web_search ')
  await type('prompt', '/WEB_SEARCH  array')
  await by('prompt').press('Enter')
  assert.equal(await by('search-query').inputValue(), 'array')
  assert.equal(network.length, 0)
  await click('search-go')
  await by('search-count').waitFor()
  for (const width of [260, 330, 520]) {
    await page.setViewportSize({ width, height: 540 })
    assert(await by('smart-search').evaluate((n) => n.scrollWidth <= n.clientWidth))
  }
  await click('search-back')
  assert.equal(network.length, 1)
  assert.equal(calls.length + launched.length, 0)
})
test('disabled MCP, an empty query and blocked external data never call any service', async (t) => {
  const cold = await desktop(t)
  await cold.login()
  await cold.submit('/arag')
  await cold.click('search-connect')
  await cold.by('mcp-settings').waitFor()
  await cold.click('mcp-back')
  await cold.by('smart-search').waitFor()
  assert.equal(cold.calls.length, 0)
  const { by, click, submit, network, calls, type } = await panel(t)
  await submit('/web_search')
  assert(await by('search-go').isDisabled())
  await type('search-query', 'https://docs.example.internal/')
  await click('search-go')
  await by('search-error').waitFor()
  assert.match(await by('search-error').innerText(), /внутренние данные/)
  assert.equal(calls.length + network.length, 0)
})
test('failed search, empty search and cancellation show different states and no automatic repeats', async (t) => {
  const { by, click, submit, searchState, network, calls } = await panel(t)
  await submit('/arag Документы')
  searchState.status = 'error'
  await click('search-go')
  await by('search-error').waitFor()
  assert.equal(await by('search-empty').count(), 0)
  searchState.status = 'empty'
  await click('search-go')
  await by('search-empty').waitFor()
  assert.equal(await by('search-error').count(), 0)
  searchState.status = 'wait'
  await click('search-go')
  const deadline = Date.now() + 2500
  while (network.length < 3 && Date.now() < deadline) await new Promise((r) => setImmediate(r))
  assert.equal(network.length, 3)
  await click('search-stop')
  await by('search-error').waitFor()
  assert(searchState.aborted)
  assert.equal(network.length, 3)
  assert.equal(calls.length, 0)
})
