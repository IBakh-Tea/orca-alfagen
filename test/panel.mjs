import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { ClientError } from '../src/api.ts'
import { desktop } from './desktop.js'

test('Core DS desktop sign in, isolated chats, formatting, cancellation, recovery, storage and sign out', async (t) => {
  const calls = []
  let mode = 'ok'
  const { page, by, click, type, submit, idle, model, state } = await desktop(t, {
    complete: async (key, request, signal, delta) => {
      assert.equal(key, 'temporary-key')
      calls.push(request)
      if (mode === 'denied') throw new ClientError('Истёк ключ', true)
      delta('часть')
      if (mode === 'wait')
        return new Promise((_, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        )
      return {
        text: '**Готово**\n\n\x60\x60\x60js\nalert(1)\n\x60\x60\x60\n<img src=x onerror=alert(2)>',
        truncated: false
      }
    }
  })
  await by('signin').waitFor()
  assert(!(await by('remember').isChecked()))
  assert(await by('connect').isDisabled())
  await type('key', 'bad')
  await click('connect')
  await by('account-error').waitFor()
  assert.match(await by('account-error').innerText(), /недействителен/)
  assert(!(await by('chat').count()))
  await type('key', ' temporary-key ')
  await click('connect')
  await by('chat').waitFor()
  assert(!(await by('key').count()))
  assert.equal(state.saved, null)
  assert.equal(await page.locator('.model-select').innerText(), 'fast')
  await by('starters').locator('button').first().click()
  assert.equal(await by('prompt').inputValue(), '/create_issue ')
  assert.equal(calls.length, 0)
  await submit('Первая задача')
  await idle()
  assert.match(await by('messages').textContent(), /Готово/)
  assert.equal(await by('messages').locator('pre').textContent(), 'alert(1)')
  assert.equal(await by('messages').locator('img').count(), 0)
  assert.equal(await by('messages').locator('button').count(), 2)
  await type('prompt', 'Черновик')
  await model('slow')
  assert.equal(await by('messages').locator('article').count(), 0)
  assert.equal(await by('prompt').inputValue(), '')
  await submit('Вторая модель')
  await idle()
  assert.equal(calls[1].messages.length, 1)
  await model('fast')
  assert.equal(await by('prompt').inputValue(), 'Черновик')
  assert.equal(await by('messages').locator('article').count(), 2)
  mode = 'wait'
  await click('send')
  await page.getByText('часть', { exact: true }).waitFor()
  assert(await by('settings').isDisabled())
  await click('send')
  await idle()
  assert.match(await by('chat-error').innerText(), /остановлено/)
  assert.equal(await by('prompt').inputValue(), 'Черновик')
  mode = 'ok'
  await click('send')
  await idle()
  assert.equal(calls[3].messages.length, 3)
  assert.equal(calls[3].messages[0].content, 'Первая задача')
  await click('reset')
  await click('do-reset')
  assert.equal(await by('messages').locator('article').count(), 0)
  await model('slow')
  assert.equal(await by('messages').locator('article').count(), 2)
  mode = 'denied'
  await submit('Текст')
  await by('account').waitFor()
  assert.match(await by('account-error').innerText(), /Истёк/)
  await click('forget')
  await click('do-forget')
  await type('key', 'temporary-key')
  await page.getByText('Запомнить ключ в Orca', { exact: true }).click()
  await click('connect')
  await by('chat').waitFor()
  assert.equal(state.saved, 'temporary-key')
  assert.equal(await by('messages').locator('article').count(), 0)
  mode = 'ok'
  await submit('Контроль')
  await idle()
  assert.equal(calls.at(-1).key, undefined)
  await click('settings')
  await click('refresh')
  await by('chat').waitFor()
  assert.equal(await by('messages').locator('article').count(), 2)
  await click('settings')
  await click('forget')
  await click('do-forget')
  await by('signin').waitFor()
  assert.equal(state.saved, null)
  assert.equal(await by('messages').count(), 0)
})
