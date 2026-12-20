import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { writeFileSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { desktop, fn, tool, done } from './desktop.js'
test('folder picker to per-file approval, conflict, undo and workspace change', async (t) => {
  const { page, project, queue, calls, by, click, text, login, folder, submit, idle, changeWorkspace } =
    await desktop(t)
  const file = join(project, 'calc.js')
  const newFile = join(project, 'demo.js')
  const original = 'function answer() { return 41 }\n'
  writeFileSync(file, original)
  queue.push(
    tool('read_file', { path: 'calc.js' }),
    {
      text: '',
      calls: [
        fn('edit_file', { path: 'calc.js', old_text: 'return 41', new_text: 'return 42' }),
        fn('create_file', { path: 'demo.js', content: '// <img src=outside>\n' })
      ]
    },
    done('Две правки')
  )
  await click('start-project')
  await folder()
  assert.match(await by('start-project').innerText(), /sample/)
  await login()
  await by('checks').waitFor()
  assert.equal(calls.length, 0)
  await submit('Исправь ответ')
  await idle()
  assert.equal(calls.length, 3)
  assert.equal(readFileSync(file, 'utf8'), original)
  assert(!existsSync(newFile))
  assert.equal(await by('messages').locator('img').count(), 0)
  const patches = page.locator('.patch')
  assert.equal(await patches.count(), 2)
  assert.match(await patches.nth(0).locator('.ins').innerText(), /return 42/)
  const perform = (n, label) => patches.nth(n).getByRole('button', { name: label, exact: true }).click()
  await perform(0, 'Применить')
  await idle()
  assert.equal(readFileSync(file, 'utf8'), original.replace('41', '42'))
  await perform(0, 'Отменить правку')
  await perform(0, 'Вернуть исходный код')
  await idle()
  assert.equal(readFileSync(file, 'utf8'), original)
  await text('demo.js').click()
  await perform(1, 'Применить')
  await idle()
  assert.equal(readFileSync(newFile, 'utf8'), '// <img src=outside>\n')
  writeFileSync(newFile, 'user update')
  await perform(1, 'Отменить правку')
  await perform(1, 'Удалить новый файл')
  await idle()
  assert.match(await patches.nth(1).locator('.notice').innerText(), /изменился/)
  assert.equal(readFileSync(newFile, 'utf8'), 'user update')
  await text('Чат').click()
  assert.equal(await by('messages').locator('article').count(), 0)
  await submit('Hello')
  await idle()
  assert.match(await by('messages').innerText(), /chat/)
  await text('Код').click()
  assert.equal(await patches.count(), 2)
  await changeWorkspace()
  assert.match(await by('chat-error').innerText(), /Рабочая область/)
  assert.equal(await page.locator('.review').count(), 0)
})

test('local Core DS audit reports issues without a model call and prepares an unsent prompt', async (t) => {
  const { page, project, calls, click, code, by } = await desktop(t)
  writeFileSync(join(project, 'Home.tsx'), 'export const Home=()=><button>OK</button>')
  await code()
  await click('scan-core')
  await by('audit').waitFor()
  assert.match(await by('audit').innerText(), /Home\.tsx · 1/)
  assert.match(await by('audit').innerText(), /Button/)
  assert.equal(calls.length, 0)
  await click('fix-core')
  assert.match(await by('prompt').inputValue(), /audit_core_ds/)
  assert.equal(calls.length, 0)
  assert(!(await page.locator('.review').count()))
})
