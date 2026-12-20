import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { desktop, tool, done } from './desktop.js'
const image =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P4//8/AwAI/AL+Xwq/6wAAAABJRU5ErkJggg=='
function report(status = 'passed', target = 'index.html') {
  return {
    status,
    target,
    durationMs: 1200,
    summary: status === 'passed' ? 'Сценарий выполнен.' : 'Проверка не прошла.',
    views: [
      {
        device: 'mobile',
        title: 'Приветствие',
        width: 390,
        height: 844,
        steps: ['Открыть страницу', 'Показать'],
        issues: status === 'passed' ? [] : ['Не найден текст «Готово»'],
        screenshot: image
      }
    ]
  }
}
async function configure(ui, auto = false) {
  await ui.click('configure-browser')
  await ui.by('browser-form').waitFor()
  await ui.text('Телефон').click()
  await ui.type('browser-scenario', 'Нажми «Показать»')
  await ui.type('browser-expected', 'Готово')
  if (auto) await ui.text('Автоправки до успеха').click()
  await ui.click('enable-browser')
  await ui.by('run-check').waitFor()
}

test('Core DS browser settings support one-off checks, reject non-local addresses and reset the grant on a model change', async (t) => {
  const probes = []
  const ui = await desktop(t, {
    browser: async (req) => {
      probes.push(req.config)
      return report('passed', req.config.target)
    }
  })
  const { page, by, click, code, idle, type, text, model, launched, calls } = ui
  await code()
  await click('configure-browser')
  assert.equal(await by('browser-target').inputValue(), 'index.html')
  await type('browser-target', 'http://example.invalid:8000')
  await click('enable-browser')
  await by('browser-error').waitFor()
  assert.equal(probes.length, 0)
  await type('browser-target', 'index.html')
  await text('Действия на странице').click()
  assert(!(await by('browser-scenario').count()))
  await click('once-browser')
  await idle()
  assert.equal(probes.length, 1)
  assert.equal(probes[0].interactive, false)
  assert(!(await by('run-check').count()))
  await page.locator('.browser-result').getByText('Браузер · пройдено').click()
  await page.locator('.open-photo').click()
  assert.equal(await page.locator('#web-photo img').getAttribute('src'), image)
  await text('100 %').click()
  assert.equal(await page.locator('#web-photo img').getAttribute('class'), 'zoom')
  await click('close-photo')
  await configure(ui)
  await click('run-check')
  await idle()
  assert.equal(probes[1].viewport, 'mobile')
  assert.equal(probes[1].expected, 'Готово')
  assert.equal(launched.length, 0)
  assert.equal(calls.length, 0)
  await model('slow')
  assert(!(await by('run-check').count()))
  assert(!(await page.locator('.browser-result').count()))
})

test('browser-only automatic repair checks on-disk files after every batch, keeps screenshots out of model history and allows undo', async (t) => {
  const probes = []
  const ui = await desktop(t, {
    browser: async (req) => {
      probes.push(req.config)
      return report(
        readFileSync(join(req.project.path, 'index.html'), 'utf8').includes('Готово')
          ? 'passed'
          : 'failed'
      )
    }
  })
  const { project, page, queue, by, click, code, idle, launched, calls } = ui
  const path = 'index.html'
  const original = '<h1>Сбой</h1>'
  writeFileSync(join(project, path), original)
  await code()
  await configure(ui, true)
  assert(await by('auto-fix').isChecked())
  queue.push(
    tool('read_file', { path }),
    tool('edit_file', { path, old_text: 'Сбой', new_text: 'Готово' }),
    done('Исправил')
  )
  await click('run-check')
  await idle()
  assert.deepEqual(
    await page.locator('.browser-result').evaluateAll((items) => items.map((i) => i.dataset.status)),
    ['failed', 'passed']
  )
  assert.equal(probes.length, 2)
  assert.deepEqual(probes[0], probes[1])
  assert.equal(readFileSync(join(project, path), 'utf8'), '<h1>Готово</h1>')
  assert(!JSON.stringify(calls).includes('data:image'))
  assert.equal(launched.length, 0)
  await page.locator('.undo-task').click()
  await page.getByRole('button', { name: 'Отменить все', exact: true }).click()
  await idle()
  assert.equal(readFileSync(join(project, path), 'utf8'), original)
  await click('configure-browser')
  await click('off-browser')
  assert(!(await by('run-check').count()))
})

test('manual browser verification waits for the file decision and can be stopped while preserving the original session', async (t) => {
  let run = 0
  const ui = await desktop(t, {
    browser: async (req) => {
      run++
      if (run === 1) return report()
      await new Promise((resolve, reject) => {
        req.signal.addEventListener('abort', () => reject(req.signal.reason), { once: true })
      })
    }
  })
  const { page, queue, by, click, code, submit, idle, type, changeWorkspace } = ui
  await code()
  await configure(ui)
  queue.push(
    tool('create_file', { path: 'index.html', content: '<h1>Готово</h1>' }),
    done('На проверку')
  )
  await submit('Напиши страницу')
  await idle()
  assert.equal(run, 0)
  assert.match(await page.locator('.check-schedule').innerText(), /Браузер/)
  await page.locator('.patch .primary').click()
  await idle()
  assert.equal(run, 1)
  await type('prompt', 'черновик')
  await click('run-check')
  await page.getByText('Проверяю интерфейс в Orca…').waitFor()
  await click('send')
  await idle()
  assert.match(await by('chat-error').innerText(), /остановлено/)
  assert.equal(await by('prompt').inputValue(), 'черновик')
  await by('run-check').waitFor()
  await changeWorkspace()
  assert(!(await by('run-check').count()))
})

test('a configured browser server is always a separate single-use confirmation', async (t) => {
  let accepted = 0
  const ui = await desktop(t, {
    browser: async (req) => {
      assert(req.serverApproved)
      accepted++
      return report('passed', req.config.target)
    }
  })
  const { project, page, by, click, code, idle, type } = ui
  writeFileSync(join(project, 'package.json'), JSON.stringify({ scripts: { dev: 'vite' } }))
  await code()
  await click('configure-browser')
  assert(await by('browser-auto-port').isChecked())
  await page.getByText('Определять порт автоматически', { exact: true }).click()
  assert.equal(await by('browser-target').inputValue(), 'http://localhost:5173/')
  const holder = createServer()
  await new Promise((resolve) => holder.listen(0, '127.0.0.1', resolve))
  const { port } = holder.address()
  await new Promise((resolve) => holder.close(resolve))
  await type('browser-target', 'http://127.0.0.1:' + port + '/')
  await page.getByText('Не запускать', { exact: true }).first().click()
  await page.getByText('npm run dev', { exact: true }).last().click()
  await click('enable-browser')
  for (const decision of ['decline', 'once', 'decline']) {
    await click('run-check')
    const popup = page.locator('.terminal-approval')
    await popup.waitFor()
    assert.equal(await popup.locator('.session').count(), 0)
    assert.equal(await popup.locator('.command-line').innerText(), 'npm run dev')
    await popup.locator('.' + decision).click()
    await idle()
  }
  assert.equal(accepted, 1)
})

test('a coding prompt triggers the browser on the saved implementation and supplies its original intent', async (t) => {
  const probes = []
  const ui = await desktop(t, {
    browser: async (req) => {
      probes.push({
        intent: req.intent,
        file: readFileSync(join(req.project.path, 'index.html'), 'utf8')
      })
      return report('passed', req.config.target)
    }
  })
  const { code, click, text, queue, submit, idle, page, launched } = ui
  await code()
  await click('configure-browser')
  await text('Автоправки до успеха').click()
  await click('enable-browser')
  const content = '<main>Тестовая страница</main>'
  const prompt = 'Создай тестовую страницу и проверь её в браузере.'
  queue.push(tool('create_file', { path: 'index.html', content }), done('Подготовил страницу.'))
  await submit(prompt)
  await idle()
  assert.deepEqual(probes, [{ intent: prompt, file: content }])
  assert.equal(launched.length, 0)
  assert.equal(await page.locator('.browser-result').getAttribute('data-status'), 'passed')
})

test('server permission is explicit, scoped to the selected script and invalidated by manifest edits', async (t) => {
  const probes = []
  const ui = await desktop(t, {
    browser: async (req) => {
      assert(req.serverApproved && req.config.autoPort && req.config.serverProof)
      probes.push(req.config)
      return {
        ...report('passed', req.config.target),
        resolvedTarget: 'http://localhost:49989/cart',
        serverStopped: true,
        autoPort: true,
        serverMode: 'started'
      }
    }
  })
  const { project, page, by, click, code, idle, type, text, model } = ui
  const manifest = join(project, 'package.json')
  writeFileSync(manifest, JSON.stringify({ scripts: { dev: 'vite', start: 'node server.js' } }))
  await code()
  await click('configure-browser')
  assert(await by('browser-auto-port').isChecked())
  assert(!(await by('server-session').isChecked()))
  await type('browser-route', '/cart')
  await text('Разрешить автозапуск на сеанс').click()
  await click('enable-browser')
  await by('run-check').waitFor()
  for (let i = 0; i < 2; i++) {
    await click('run-check')
    await idle()
  }
  assert.equal(probes.length, 2)
  assert.equal(probes[0].target, 'http://localhost:5173/cart')
  assert.equal(probes[0].server, 'npm run dev')
  assert.match(await by('messages').innerText(), /Временный сервер остановлен/)
  assert.match(await by('messages').innerText(), /49989\/cart/)
  await click('configure-browser')
  assert(await by('server-session').isChecked())
  await page.getByText('npm run dev', { exact: true }).first().click()
  await page.getByText('npm run start', { exact: true }).last().click()
  await page.waitForFunction(() => document.querySelector('#server-session')?.checked === false)
  assert(!(await by('server-session').isChecked()))
  await click('back-browser')
  writeFileSync(manifest, JSON.stringify({ scripts: { dev: 'other' } }))
  await click('run-check')
  await idle()
  assert.match(await by('chat-error').innerText(), /изменились/)
  assert.equal(probes.length, 2)
  await click('configure-browser')
  assert(!(await by('server-session').isChecked()))
  assert.match(await by('browser-error').innerText(), /изменились/)
  await click('back-browser')
  await model('slow')
  assert(!(await by('run-check').count()))
})

test('a failed automatic server launch cannot display the suggested port as the active address', async (t) => {
  const ui = await desktop(t, {
    browser: async (req) => ({ ...report('blocked', req.config.target), views: [], autoPort: true })
  })
  const { project, page, click, code, idle, text } = ui
  writeFileSync(join(project, 'package.json'), JSON.stringify({ scripts: { dev: 'vite' } }))
  await code()
  await click('configure-browser')
  await text('Разрешить автозапуск на сеанс').click()
  await click('enable-browser')
  await click('run-check')
  await idle()
  const card = await page.locator('.browser-result').innerText()
  assert.match(card, /Порт не определён/)
  assert(!card.includes('5173'))
})
