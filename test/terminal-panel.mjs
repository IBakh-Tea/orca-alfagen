import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { desktop, run, tool, done } from './desktop.js'
function prepare(project) {
  const file = join(project, 'math.cjs')
  const original = 'exports.sum = (a,b) => a - b\n'
  writeFileSync(file, original)
  writeFileSync(
    join(project, 'math.test.cjs'),
    "const test=require('node:test');test('sum',()=>require('node:assert/strict').equal(require('./math.cjs').sum(2,3),5))"
  )
  writeFileSync(join(project, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }))
  return { file, original }
}
const read = () => tool('read_file', { path: 'math.cjs' })
const edit = (old_text, new_text) => tool('edit_file', { path: 'math.cjs', old_text, new_text })
const command = 'node --test'
async function grant(ui, auto = false, name = command) {
  await ui.click('configure-check')
  await ui.type('check-command', name)
  if (auto) await ui.text('Автоправки до успеха').click()
  await ui.click('check-allow')
  await ui.by('run-check').waitFor()
}

test('Core panel enforces exact session command, one-shot decisions, decline, stop and revocation', async (t) => {
  const ui = await desktop(t)
  const {
    page,
    project,
    queue,
    calls,
    launched,
    closed,
    by,
    click,
    type,
    text,
    model,
    code,
    submit,
    idle,
    changeWorkspace,
    state
  } = ui
  const { file, original } = prepare(project)
  queue.push(
    run(command),
    read(),
    edit('a - b', 'a + b'),
    run(command),
    done('Исправление на проверку'),
    done('Тесты прошли')
  )
  await code()
  await submit('Проверь, исправь и повтори')
  const approval = page.locator('.terminal-approval')
  await approval.waitFor()
  assert.equal(launched.length, 0)
  assert.equal(await approval.locator('.command-line').innerText(), command)
  assert.equal(await approval.locator('.run-path').innerText(), project)
  assert(!(await approval.locator('img').count()))
  await approval.locator('.session').click()
  await idle()
  assert.equal(launched.length, 1)
  assert.equal(closed.length, 1)
  assert.equal(JSON.parse(calls[1].messages.at(-1).content).exitCode, 1)
  assert.equal(await page.locator('.terminal-result').getAttribute('data-status'), 'failed')
  assert.equal(readFileSync(file, 'utf8'), original)
  assert.equal(await page.locator('.check-schedule .command-line').innerText(), command)
  assert(!(await by('auto-fix').isChecked()))
  await type('prompt', 'черновик сохранится')
  await page.locator('.patch .primary').click()
  await idle()
  assert.equal(readFileSync(file, 'utf8'), original.replace('a - b', 'a + b'))
  assert.deepEqual(launched, [command, command])
  assert.equal(closed.length, 2)
  assert.equal(JSON.parse(calls.at(-1).messages.at(-1).content).exitCode, 0)
  assert.equal(await by('prompt').inputValue(), 'черновик сохранится')
  assert.equal(await page.locator('[data-status=passed] .run-status').innerText(), 'Успешно · код 0')
  assert.match(await by('messages').textContent(), /Тесты прошли/)
  queue.push(run('node --check math.cjs'), done('Пропуск'))
  await submit('Проверь отдельно файл')
  await approval.waitFor()
  assert(!(await approval.locator('.session').count()))
  await approval.locator('.decline').click()
  await idle()
  assert.equal(launched.length, 2)
  assert(JSON.parse(calls.at(-1).messages.at(-1).content).denied)
  queue.push(run('node --version'), done('Версия'), run('node --version'))
  await submit('Узнай версию')
  await approval.locator('.once').click()
  await idle()
  assert.equal(launched.at(-1), 'node --version')
  await submit('Узнай ещё раз')
  await approval.waitFor()
  await click('send')
  await idle()
  assert.equal(launched.length, 3)
  assert.equal(await by('configure-check').innerText(), command)
  await click('revoke-check')
  assert(!(await by('run-check').count()))
  await click('configure-check')
  await page.waitForFunction(() => document.querySelector('#check-command')?.value === 'npm test')
  await type('check-command', 'npm test && echo test')
  await click('check-allow')
  await by('check-error').waitFor()
  assert.equal(launched.length, 3)
  await type('check-command', 'node --check math.cjs')
  queue.push(done('Синтаксис в порядке'))
  await click('check-once')
  await idle()
  assert.equal(launched.at(-1), 'node --check math.cjs')
  assert(!(await by('run-check').count()))
  await grant(ui)
  assert.equal(launched.length, 4)
  queue.push(done('ОК'))
  await click('run-check')
  await idle()
  assert.equal(launched.length, 5)
  queue.push(
    tool('create_file', { path: 'one.js', content: '// one\n' }),
    tool('create_file', { path: 'two.js', content: '// two\n' }),
    done('Две правки')
  )
  await submit('Покажи два файла')
  await idle()
  const review = page.locator('.review').last()
  const patches = review.locator('.patch')
  assert.equal(await patches.count(), 2)
  await grant(ui, false, 'node --check math.cjs')
  assert.equal(await review.locator('.command-line').innerText(), 'node --check math.cjs')
  await patches.nth(0).locator('.primary').click()
  await idle()
  await patches.nth(1).getByText('two.js').click()
  await patches.nth(1).getByText('Пропустить').click()
  assert.equal(launched.length, 5)
  queue.push(done('Принятые файлы проверены'))
  await review.getByRole('button', { name: 'Проверить записанные файлы' }).click()
  await idle()
  assert.equal(launched.length, 6)
  assert.equal(launched.at(-1), 'node --check math.cjs')
  await text('Чат').click()
  assert(!(await by('checks').count()))
  await text('Код').click()
  assert(!(await by('run-check').count()))
  await grant(ui, true)
  await model('slow')
  assert(!(await by('run-check').count()))
  await grant(ui, true)
  state.hold = true
  await click('run-check')
  for (let i = 0; i < 60 && !state.active; i++) await delay(20)
  assert(state.active)
  await changeWorkspace()
  assert(!state.active)
  assert.equal(launched.length, closed.length)
  assert.equal(queue.length, 0)
})

test('automatic correction runs until a real green result and a single undo restores all passes', async (t) => {
  const ui = await desktop(t)
  const { page, project, queue, launched, closed, by, click, code, idle } = ui
  const { file, original } = prepare(project)
  queue.push(
    read(),
    edit('a - b', 'a * b'),
    done('Первая правка'),
    read(),
    edit('a * b', 'a + b'),
    done('Вторая правка')
  )
  await code()
  await grant(ui, true)
  assert(await by('auto-fix').isChecked())
  await click('run-check')
  await idle()
  assert.equal(queue.length, 0)
  assert.deepEqual(launched, [command, command, command])
  assert.equal(closed.length, 3)
  assert.deepEqual(
    await page
      .locator('.terminal-result')
      .evaluateAll((elements) => elements.map((node) => node.dataset.status)),
    ['failed', 'failed', 'passed']
  )
  assert.match(await by('messages').innerText(), /Проверка прошла/)
  assert.equal(await page.locator('.terminal-approval').count(), 0)
  assert.equal(await page.locator('.patch[data-state=applied]').count(), 2)
  assert.equal(readFileSync(file, 'utf8'), original.replace('a - b', 'a + b'))
  await page.locator('.undo-task').click()
  await page.getByRole('button', { name: 'Отменить все', exact: true }).click()
  await idle()
  assert.equal(readFileSync(file, 'utf8'), original)
  assert.equal(await page.locator('.patch[data-state=undone]').count(), 2)
})

test('auto mode continues after an implementation request, but cannot undo over external changes', async (t) => {
  const ui = await desktop(t)
  const { page, project, queue, launched, by, code, submit, idle } = ui
  const { file } = prepare(project)
  queue.push(read(), edit('a - b', 'a + b'), run('npm test'), done('Правка'))
  await code()
  await grant(ui, true)
  await submit('Почини сумму')
  await idle()
  assert.deepEqual(launched, [command])
  assert.equal(queue.length, 0)
  writeFileSync(file, '// independent edit\n')
  await page.locator('.undo-task').click()
  await page.getByRole('button', { name: 'Отменить все', exact: true }).click()
  await idle()
  assert.match(await by('chat-error').innerText(), /изменился/)
  assert.equal(readFileSync(file, 'utf8'), '// independent edit\n')
})

test('an empty check and a proposed edit to a test cannot produce a green auto-fix', async (t) => {
  const ui = await desktop(t)
  const { page, project, queue, calls, launched, by, click, code, idle } = ui
  await code()
  await grant(ui, true)
  await click('run-check')
  await idle()
  assert.equal(calls.length, 0)
  assert.equal(await page.locator('.terminal-result').last().getAttribute('data-status'), 'empty')
  assert.match(await by('messages').innerText(), /не нашла тестов/)
  const { file, original } = prepare(project)
  const path = 'math.test.cjs'
  const testFile = join(project, path)
  const testBefore = readFileSync(testFile, 'utf8')
  queue.push(
    read(),
    edit('a - b', 'a + b'),
    tool('read_file', { path }),
    tool('edit_file', { path, old_text: ',5))', new_text: ',-1))' }),
    done('Изменения')
  )
  await click('run-check')
  await idle()
  assert.equal(queue.length, 0)
  assert.equal(await page.locator('.patch[data-state=pending]').count(), 2)
  assert.match(await by('messages').innerText(), /требуют просмотра/)
  assert.equal(await page.locator('.patch[data-state=applied]').count(), 0)
  assert.equal(readFileSync(file, 'utf8'), original)
  assert.equal(readFileSync(testFile, 'utf8'), testBefore)
  assert.deepEqual(launched, [command, command])
})

test('Stop after automatic writes aborts the owned check, keeps the receipt and allows undo', async (t) => {
  const ui = await desktop(t)
  const { page, project, queue, launched, closed, state, by, click, code, submit, idle } = ui
  const { file, original } = prepare(project)
  await code()
  await grant(ui, true)
  queue.push(read(), edit('a - b', 'a + b'), done('Изменения'))
  state.hold = true
  await submit('Почини сумму и проверь')
  for (let i = 0; i < 100 && !state.active; i++) await delay(20)
  assert(state.active)
  assert.equal(readFileSync(file, 'utf8'), original.replace('a - b', 'a + b'))
  await click('send')
  await idle()
  assert.equal(queue.length, 0)
  assert.deepEqual(launched, [command])
  assert.equal(closed.length, 1)
  assert.equal(state.active, '')
  assert.match(await by('chat-error').innerText(), /остановлено/)
  assert.equal(await page.locator('.patch[data-state=applied]').count(), 1)
  await page.locator('.undo-task').click()
  await page.getByRole('button', { name: 'Отменить все', exact: true }).click()
  await idle()
  assert.equal(readFileSync(file, 'utf8'), original)
})

test('unresolved React diagnostics block writes and a corrected draft can pass and be removed by task undo', async (t) => {
  const ui = await desktop(t)
  const { page, project, queue, calls, launched, by, click, code, submit, idle } = ui
  const path = 'Save.tsx'
  const file = join(project, path)
  const native = 'export const Save=()=><button>OK</button>'
  const core =
    'import { Button } from "@alfalab/core-components/button"\nexport const Save=()=><Button>OK</Button>'
  const proposed = tool('create_file', { path, content: native })
  writeFileSync(
    join(project, 'check.test.cjs'),
    "require('node:test')('uses Core DS',()=>require('node:assert/strict').match(require('node:fs').readFileSync('Save.tsx','utf8'),/@alfalab\\/core-components\\/button/))"
  )
  await code()
  await grant(ui, true)
  queue.push(proposed, done('ok'), done('ok'), done('ok'), done('ok'))
  await submit('Напиши кнопку')
  await idle()
  assert.match(await by('messages').innerText(), /Запись заблокирована/)
  assert.equal(await page.locator('.patch .primary').count(), 0)
  assert.equal(launched.length, 0)
  assert.throws(() => readFileSync(file), { code: 'ENOENT' })
  queue.push(
    proposed,
    done('ok'),
    tool('edit_file', { path, old_text: native, new_text: core }),
    done('Исправлено')
  )
  await submit('Исправь компонент через Core DS')
  await idle()
  assert.equal(queue.length, 0)
  assert.equal(readFileSync(file, 'utf8'), core)
  assert.deepEqual(launched, [command])
  assert.equal(await page.locator('.terminal-result').last().getAttribute('data-status'), 'passed')
  await click('scan-core')
  await by('audit').waitFor()
  assert.match(await by('audit').innerText(), /Нет явных нарушений/)
  assert.match(await by('audit').innerText(), /прямым использованием Core DS · 1/)
  assert.equal(calls.length, 9)
  await click('back-audit')
  await page.locator('.undo-task').click()
  await page.getByRole('button', { name: 'Отменить все', exact: true }).click()
  await idle()
  assert.throws(() => readFileSync(file), { code: 'ENOENT' })
})
