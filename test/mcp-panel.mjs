import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { desktop, tool, done } from './desktop.js'
import { ClientError } from '../src/api.ts'

const key = 'a-synthetic-mcp-input'
const query = { jql: 'project = DEMO' }
const list = tool('mcp_tools', { service: 'jira' })
const invoke = tool('mcp_call', { service: 'jira', tool: 'jira_search', args: query })
function fakeHub() {
  const actions = []
  const hub = {
    async list(id, k) {
      if (k !== key) throw new ClientError('Не удалось подключиться')
      return [
        {
          name: id + '_search',
          description: 'Найти запись в демонстрационной базе',
          schema: { properties: { jql: { type: 'string' } }, required: ['jql'] },
          readOnly: true
        }
      ]
    },
    async call(id, k, name, args) {
      assert.equal(k, key)
      assert.equal(name, 'jira_search')
      assert.deepEqual(args, query)
      actions.push(id)
      return { text: 'DEMO-1 ' + k, truncated: false, failed: false }
    }
  }
  return { actions, hub }
}
test('MCP settings store a verified secret separately, show all catalogs and can disable or forget only MCP', async (t) => {
  const { hub, actions } = fakeHub()
  const { by, page, click, login, type, state, submit, idle } = await desktop(t, { hub })
  await click('mcp-account')
  await type('mcp-key', 'wrong-key')
  await click('mcp-connect')
  await by('mcp-error').waitFor()
  assert(!state.hubKey)
  assert.equal(await by('mcp-key').inputValue(), '')
  await type('mcp-key', key)
  await click('mcp-connect')
  await by('mcp-enabled').waitFor()
  assert.equal(await page.locator('.hub-row').count(), 6)
  assert.equal(state.hubKey, key)
  assert.equal(state.saved, null)
  assert(!(await by('mcp-settings').innerText()).includes(key))
  assert.match(await by('mcp-settings').innerText(), /6 из 6/)
  await page.getByText('Jira', { exact: true }).click()
  await page.getByText('jira_search', { exact: true }).waitFor()
  await click('mcp-back')
  await login()
  await click('mcp')
  await by('mcp-enabled').waitFor()
  await page.getByText('MCP в чате и коде', { exact: true }).click()
  await click('mcp-back')
  await submit('Проверь обычный чат')
  await idle()
  assert.match(await by('messages').textContent(), /chat/)
  await click('mcp')
  await click('mcp-forget')
  await click('mcp-forget-yes')
  await by('mcp-key').waitFor()
  assert.equal(state.hubKey, null)
  await click('mcp-back')
  assert.equal(await page.locator('.hub-light').count(), 0)
  assert.equal(actions.length, 0)
})
test('chat requests per-call approval with the exact parameters and no project or terminal tools', async (t) => {
  const { hub, actions } = fakeHub()
  const { page, by, click, login, queue, submit, idle, calls, launched } = await desktop(t, {
    hub,
    hubKey: key
  })
  await login()
  await page.locator('.hub-light').waitFor()
  queue.push(list, invoke, done('Найдена задача DEMO-1'))
  await submit('Найди задачу в Jira')
  await by('mcp-approval').waitFor()
  assert.deepEqual(JSON.parse(await page.locator('.hub-params').innerText()), query)
  assert.equal(actions.length, 0)
  await click('mcp-once')
  await idle()
  assert.deepEqual(actions, ['jira'])
  assert(!JSON.stringify(calls).includes(key))
  assert(JSON.stringify(calls).includes('DEMO-1'))
  assert(!JSON.stringify(calls).includes('run_command'))
  assert.equal(launched.length, 0)
  assert.match(await by('messages').innerText(), /Найдена задача DEMO-1/)
  for (const id of ['mcp-decline', 'mcp-stop']) {
    queue.push(list, invoke)
    await submit('Ещё один запрос')
    await by('mcp-approval').waitFor()
    await click(id)
    await idle()
    assert(!(await by('mcp-approval').count()))
    assert.equal(queue.length, 0)
    assert.equal(actions.length, 1)
  }
})
test('code mode accepts an approved MCP response and can use it in a file review without remote auto-approval', async (t) => {
  const { hub, actions } = fakeHub()
  const { page, by, click, code, queue, submit, idle, calls, launched } = await desktop(t, {
    hub,
    hubKey: key
  })
  await code()
  queue.push(
    list,
    invoke,
    tool('create_file', { path: 'notes.md', content: 'DEMO-1' }),
    done('Подготовил заметку')
  )
  await submit('Найди задачу в Jira и запиши её номер в файл.')
  await by('mcp-approval').waitFor()
  assert.equal(actions.length, 0)
  await click('mcp-once')
  await idle()
  assert.equal(actions.length, 1)
  assert.equal(launched.length, 0)
  assert.equal(await page.locator('.patch').count(), 1)
  assert(!JSON.stringify(calls).includes(key))
  assert(JSON.stringify(calls).includes('DEMO-1'))
  queue.push(list, invoke)
  await submit('Найди следующую задачу в Jira')
  await by('mcp-approval').waitFor()
  await click('mcp-decline')
  await idle()
  assert.equal(actions.length, 1)
  assert.match(await by('messages').innerText(), /Запрос MCP отклонён/)
})

test('interrupting an approved MCP request warns about the uncertain outcome and does not prefill a retry', async (t) => {
  const { hub, actions } = fakeHub()
  let started
  const sent = new Promise((resolve) => (started = resolve))
  hub.call = async (id, _key, _name, _args, signal) => {
    actions.push(id)
    started()
    await new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
  }
  const { by, click, login, queue, submit, idle } = await desktop(t, { hub, hubKey: key })
  await login()
  queue.push(list, invoke)
  await submit('Проверь задачу в Jira')
  await by('mcp-approval').waitFor()
  await click('mcp-once')
  await sent
  await click('send')
  await idle()
  assert.match(await by('chat-error').innerText(), /Действие могло выполниться/)
  assert.equal(await by('prompt').inputValue(), '')
  assert.deepEqual(actions, ['jira'])
})
