import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import {
  existsSync,
  renameSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import { desktop, done, tool } from './desktop.js'
const saved = 'saved-ui-fixture'
const ordinary = { saved, complete: async () => ({ text: 'Содержимое ответа', truncated: false }) }
async function restart(ui) {
  await ui.page.reload()
  await ui.by('chat').waitFor()
  await ui.idle()
}
async function blank(ui) {
  await ui.click('reset')
  await ui.click('do-reset')
  await ui.by('empty').waitFor()
}
async function say(ui, text) {
  await ui.submit(text)
  await ui.idle()
}
test('a fresh worker and browser restore the selected model, draft and only that conversation as context', async (t) => {
  const first = await desktop(t, ordinary)
  await say(first, 'Только первая модель')
  await first.model('slow')
  await say(first, 'Обсудим макет')
  await first.type('prompt', 'Завершить завтра')
  await restart(first)
  assert.equal(await first.by('prompt').inputValue(), 'Завершить завтра')
  const seen = []
  const ui = await desktop(t, {
    saved,
    historyKey: first.state.historyKey,
    historyRoot: join(first.root, '.history'),
    complete: async (_, input) => {
      seen.push(input.messages)
      return { text: 'Продолжаем', truncated: false }
    }
  })
  await ui.by('chat').waitFor()
  assert.equal(await ui.page.locator('.model-select').innerText(), 'slow')
  assert.match(await ui.by('messages').textContent(), /Обсудим макет/)
  assert.equal(await ui.by('prompt').inputValue(), 'Завершить завтра')
  assert.deepEqual(seen, [])
  await ui.click('send')
  await ui.idle()
  assert.deepEqual(seen, [
    [
      { role: 'user', content: 'Обсудим макет' },
      { role: 'assistant', content: 'Содержимое ответа' },
      { role: 'user', content: 'Завершить завтра' }
    ]
  ])
  await restart(ui)
  assert.equal(await ui.by('messages').locator('.user').count(), 2)
  assert.equal(await ui.by('prompt').inputValue(), '')
  await ui.model('fast')
  assert.match(await ui.by('messages').innerText(), /Только первая модель/)
  assert.equal(seen.length, 1)
})

test('new chat keeps the previous thread, search includes answers, opening a result restores its own context', async (t) => {
  const seen = []
  const ui = await desktop(t, {
    saved,
    complete: async (_, input) => {
      seen.push(input.messages.map((m) => m.content))
      return { text: seen.length === 1 ? 'Северное сияние' : 'Солнечный свет', truncated: false }
    }
  })
  const { page, by, type, click } = ui
  await say(ui, 'Какое явление?')
  await type('prompt', 'Мой черновик')
  await blank(ui)
  await restart(ui)
  assert.equal(await by('prompt').inputValue(), '')
  assert.equal(await by('messages').innerText(), '')
  await say(ui, 'Совсем другой чат')
  assert.deepEqual(seen[1], ['Совсем другой чат'])
  await click('history')
  const items = page.locator('.history-item')
  assert.equal(await items.count(), 2)
  assert.match(await items.first().innerText(), /другой чат/)
  await type('history-filter', 'несуществующее слово')
  assert.match(await by('history-list').innerText(), /Ничего не найдено/)
  await type('history-filter', 'СИЯНие')
  assert.equal(await items.count(), 1)
  await items.first().click()
  assert.equal(await by('prompt').inputValue(), 'Мой черновик')
  await ui.click('send')
  await ui.idle()
  assert.deepEqual(seen[2], ['Какое явление?', 'Северное сияние', 'Мой черновик'])
  await restart(ui)
  assert.doesNotMatch(await by('messages').innerText(), /другой чат/)
})

test('delete and clear require confirmation and remove active chats and drafts across reloads', async (t) => {
  const ui = await desktop(t, ordinary)
  const { page, by, type, click } = ui
  await say(ui, 'Предыдущий диалог')
  await blank(ui)
  await say(ui, 'Удалить меня')
  await type('prompt', 'Личный черновик')
  await click('history')
  const del = page.getByRole('button', { name: /Удалить чат «Удалить меня/ })
  await del.click()
  await click('cancel-delete')
  assert.equal(await page.locator('.history-item').count(), 2)
  await del.click()
  await click('confirm-delete')
  await del.waitFor({ state: 'detached' })
  await click('leave-history')
  assert.equal(await by('prompt').inputValue(), '')
  assert.equal(await by('messages').innerText(), '')
  await restart(ui)
  await click('history')
  assert.equal(await page.locator('.history-item').count(), 1)
  assert.doesNotMatch(await by('history-list').innerText(), /Удалить меня/)
  await click('clear-history')
  await click('cancel-delete')
  await click('clear-history')
  await click('confirm-delete')
  await page.locator('.history-empty').waitFor()
  await restart(ui)
  await click('history')
  assert.equal(await page.locator('.history-item').count(), 0)
  assert.equal(await by('clear-history').count(), 0)
  await click('leave-history')
  await say(ui, 'После очистки')
  await restart(ui)
  assert.match(await by('messages').innerText(), /После очистки/)
})
test('temporary key stays in memory only, different credentials see no history, explicit logout clears it', async (t) => {
  const ui = await desktop(t)
  const { page, by, state, login, type, click } = ui
  await login()
  await say(ui, 'Личная информация temporary-key')
  assert.equal(state.saved, null)
  await page.reload()
  await by('signin').waitFor()
  await type('key', 'another-fixture')
  await click('connect')
  await by('chat').waitFor()
  assert.equal(await by('messages').innerText(), '')
  await page.reload()
  await login()
  assert.match(await by('messages').textContent(), /Личная информация \[скрыто\]/)
  assert.doesNotMatch(await by('messages').textContent(), /temporary-key/)
  await type('prompt', 'Перед выходом')
  await click('settings')
  await click('forget')
  await click('do-forget')
  await by('signin').waitFor()
  await login()
  assert.equal(await by('prompt').inputValue(), '')
  assert.equal(await by('messages').innerText(), '')
  assert.equal(state.saved, null)
})
test('Code checks the workspace and directory again and restores only text without patches, grants or scripts', async (t) => {
  const ui = await desktop(t, { saved })
  const { page, project, queue, calls, by, text, click, type, folder, launched } = ui
  await text('Код').click()
  await folder()
  queue.push(
    tool('create_file', { path: 'planned.js', content: '// file body' }),
    done('Предложил изменение')
  )
  await say(ui, 'Создай новый файл')
  await page.locator('.patch').waitFor()
  await click('configure-check')
  await type('check-command', 'node --test')
  await text('Автоправки до успеха').click()
  await click('check-allow')
  await by('run-check').waitFor()
  await restart(ui)
  await by('checks').waitFor()
  assert.equal(await by('choose-folder').getAttribute('title'), project)
  assert.equal(await by('run-check').count(), 0)
  assert.equal(await page.locator('.patch').count(), 0)
  assert.match(await by('messages').innerText(), /Предложил изменение/)
  assert.doesNotMatch(await by('messages').innerText(), /file body|planned.js/)
  assert(!existsSync(join(project, 'planned.js')))
  assert.equal(calls.length, 2)
  assert.deepEqual(launched, [])
  renameSync(project, project + '-old')
  mkdirSync(project)
  await restart(ui)
  assert.equal(await by('checks').count(), 0)
  assert.match(await by('chat-error').innerText(), /недоступна или изменилась/)
  await click('history')
  await page.locator('.history-item').click()
  await by('history-preview').waitFor()
  assert.match(await by('history-preview').innerText(), /Предложил изменение/)
  assert.match(await by('history-error').innerText(), /для чтения/)
  assert.equal(await by('send').count(), 0)
  assert.equal(calls.length, 2)
  assert.deepEqual(launched, [])
})
test('unavailable model is read-only and cannot silently move previous questions to a new model', async (t) => {
  const ui = await desktop(t, ordinary)
  await say(ui, 'Старая модель')
  ui.state.models = ['slow']
  await restart(ui)
  assert.equal(await ui.by('messages').innerText(), '')
  await ui.click('history')
  await ui.page.locator('.history-item').click()
  await ui.by('history-preview').waitFor()
  assert.match(await ui.by('history-preview').innerText(), /Старая модель/)
  assert.match(await ui.by('history-error').innerText(), /Модель недоступна/)
  await ui.click('leave-history')
  await ui.click('leave-history')
  assert.equal(await ui.by('messages').innerText(), '')
})
test('no secure storage keeps the panel usable with an explicit warning and no on-disk files', async (t) => {
  const ui = await desktop(t, { protection: 'unavailable' })
  await ui.login()
  await say(ui, 'Без связки ключей')
  assert.match(await ui.by('history-warning').innerText(), /только в памяти/)
  assert(!existsSync(join(ui.root, '.history')))
  assert.equal(ui.state.historyKey, null)
  await ui.page.reload()
  await ui.login()
  assert.equal(await ui.by('messages').innerText(), '')
})
test('tampering does not erase the archive, and explicit clear starts a fresh encrypted history', async (t) => {
  const ui = await desktop(t, ordinary)
  await say(ui, 'Защищённый чат')
  const dir = join(ui.root, '.history')
  const file = join(dir, readdirSync(dir)[0])
  const damaged = readFileSync(file).subarray(0, 39)
  writeFileSync(file, damaged)
  await restart(ui)
  assert.match(await ui.by('history-warning').innerText(), /оставлен без изменений/)
  await say(ui, 'Только в памяти')
  assert.deepEqual(readFileSync(file), damaged)
  await ui.click('history')
  await ui.click('clear-history')
  await ui.click('confirm-delete')
  await ui.page.locator('.history-empty').waitFor()
  await ui.click('leave-history')
  await say(ui, 'Новая история')
  await restart(ui)
  assert.match(await ui.by('messages').innerText(), /Новая история/)
  assert.equal(await ui.by('history-warning').count(), 0)
})

test('rapid typing survives an immediate reload and a cancelled stream restores just the draft', async (t) => {
  const ui = await desktop(t, {
    saved,
    complete: async (_, __, signal, delta) => {
      delta('Незавершённый ответ')
      return new Promise((_, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      )
    }
  })
  await ui.by('chat').waitFor()
  const draft = 'Перенести изменения в новую ветку'
  await ui.by('prompt').pressSequentially(draft, { delay: 5 })
  await restart(ui)
  assert.equal(await ui.by('prompt').inputValue(), draft)
  await ui.click('send')
  await ui.text('Незавершённый ответ').waitFor()
  await ui.click('send')
  await ui.idle()
  await restart(ui)
  assert.equal(await ui.by('messages').innerText(), '')
  assert.equal(await ui.by('prompt').inputValue(), draft)
})

test('a different panel cannot resurrect a cleared conversation or overwrite a newer draft', async (t) => {
  const first = await desktop(t, ordinary)
  await say(first, 'Первый сеанс')
  const other = await desktop(t, {
    ...ordinary,
    historyRoot: join(first.root, '.history'),
    historyKey: first.state.historyKey
  })
  await other.by('chat').waitFor()
  assert.match(await other.by('messages').textContent(), /Первый сеанс/)
  await first.click('history')
  await first.click('clear-history')
  await first.click('confirm-delete')
  await first.page.locator('.history-empty').waitFor()
  await first.click('leave-history')
  await say(first, 'Видимый текст')
  await other.type('prompt', 'Запоздавший черновик')
  await other.by('history-warning').waitFor()
  assert.match(await other.by('history-warning').innerText(), /другой панели/)
  await restart(other)
  assert.doesNotMatch(await other.by('messages').textContent(), /Первый сеанс/)
  assert.match(await other.by('messages').textContent(), /Видимый текст/)
  assert.equal(await other.by('prompt').inputValue(), '')
})

test('history stores a long Markdown answer as inert text and excludes separate search views', async (t) => {
  const answer = 'Результат 🔎'.repeat(6500) + '\n<img src=outside>\nКонец'
  const ui = await desktop(t, { saved, complete: async () => ({ text: answer, truncated: false }) })
  await say(ui, 'Покажи длинный ответ')
  await restart(ui)
  assert.match(await ui.by('messages').textContent(), /Конец/)
  assert.equal(await ui.by('messages').locator('img').count(), 0)
  assert.equal(await ui.by('history-warning').count(), 0)
  await ui.type('prompt', '/web_search недавние запросы')
  await restart(ui)
  assert.equal(await ui.by('prompt').inputValue(), '')
  await ui.type('prompt', '/my_issues DEMO')
  await restart(ui)
  assert.equal(await ui.by('prompt').inputValue(), '')
})
