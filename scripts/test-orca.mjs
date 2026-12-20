// Optional integration test. Only run this explicitly, with a local Orca workspace open.
// The test has its own synthetic project and scripted model. No real credentials,
// workspace files, existing tabs or terminal commands are used.
import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { createRequire } from 'node:module'
import { createServer } from 'node:http'
import { writeFileSync, readFileSync } from 'node:fs'
import { join, basename, delimiter } from 'node:path'
import { fileURLToPath } from 'node:url'
import { browserCommand } from '../src/web-orca.ts'
import { desktop, tool, done } from '../test/desktop.js'

const { build } = createRequire(import.meta.url)('esbuild')
const component =
  'import React,{useState} from "react";import {createRoot} from "react-dom/client";import {ButtonDesktop as Button} from "@alfalab/core-components/button/desktop";import {InputDesktop as Input} from "@alfalab/core-components/input/desktop";import {Typography} from "@alfalab/core-components/typography";import "@alfalab/core-components/vars/colors-bluetint.css"; import "@alfalab/core-components/vars/gaps.css"; import "@alfalab/core-components/vars/border-radius.css"; import "@alfalab/core-components/vars/typography-vars.css";function Screen(){const [value,setValue]=useState("");const [out,setOut]=useState("");return <section style={{maxWidth:420,padding:"30px 16px",margin:"auto",display:"grid",gap:16}}><Typography.Title tag="h1" view="small" font="system">Приветствие</Typography.Title><Input id="name" label="Имя" placeholder="Имя" value={value} onChange={e=>setValue(e.target.value)}/><Button size={48} view="accent" onClick={()=>setOut(window.greeting+value)}>Показать</Button><Typography.Text>{out}</Typography.Text></section>}createRoot(document.getElementById("app")).render(<Screen />)'
const html =
  '<!doctype html><html lang="ru"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Компоненты Core DS</title><link rel="stylesheet" href="/app.css"></head><body style="margin:0"><div id="app"></div><script type="module">import { greeting } from "./greeting.js"; window.greeting=greeting; await import("./app.js")</script></body></html>'

test('Core DS panel → Orca browser → failing interaction → automatic repair → two passing viewports → undo', async (t) => {
  const { worktree } = await browserCommand(['worktree', 'current'])
  assert(
    worktree?.id && (!worktree.hostId || worktree.hostId === 'local'),
    'Open a local workspace in Orca'
  )
  const bundle = await build({
    stdin: {
      contents: component,
      resolveDir: fileURLToPath(new URL('../', import.meta.url)),
      loader: 'tsx'
    },
    tsconfigRaw: { compilerOptions: { jsx: 'react-jsx' } },
    bundle: true,
    minify: true,
    write: false,
    platform: 'browser',
    outfile: 'app.js',
    jsx: 'automatic',
    nodePaths: (process.env.NODE_PATH || '').split(delimiter).filter(Boolean),
    define: { 'process.env.NODE_ENV': '"production"' }
  })
  const { page, project, queue, code, click, type, text, by, idle, calls, launched } = await desktop(t, {
    orcaBrowserWorkspace: worktree.id
  })
  const file = join(project, 'greeting.js')
  const before = 'export const greeting = "Ошибка, "\n'
  writeFileSync(file, before)
  const server = createServer((req, res) => {
    const code = bundle.outputFiles.find((f) => req.url === '/' + basename(f.path))
    if (req.url === '/')
      return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html)
    if (req.url === '/greeting.js')
      return res
        .writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' })
        .end(readFileSync(file))
    if (code)
      return res
        .writeHead(200, { 'Content-Type': req.url.endsWith('.css') ? 'text/css' : 'text/javascript' })
        .end(code.contents)
    res.writeHead(404).end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  await code()
  await click('configure-browser')
  await type('browser-target', 'http://127.0.0.1:' + server.address().port + '/')
  await type('browser-scenario', 'Введи «Тест» в поле «Имя», нажми «Показать» и проверь приветствие')
  await type('browser-expected', 'Привет, Тест')
  await text('Автоправки до успеха').click()
  await click('enable-browser')
  await by('run-check').waitFor()
  queue.push(
    tool('plan_ui', {
      steps: [
        { action: 'fill', target: 'Имя', value: 'Тест' },
        { action: 'click', target: 'Показать' },
        { action: 'text', target: 'Привет, Тест' }
      ]
    }),
    tool('read_file', { path: 'greeting.js' }),
    tool('edit_file', { path: 'greeting.js', old_text: 'Ошибка, ', new_text: 'Привет, ' }),
    done('Исправил приветствие')
  )
  page.setDefaultTimeout(210000)
  await click('run-check')
  await idle()
  page.setDefaultTimeout(4500)
  const cards = page.locator('.browser-result')
  const statuses = await cards.evaluateAll((items) => items.map((i) => i.dataset.status))
  assert.deepEqual(
    statuses,
    ['failed', 'passed'],
    await cards.allTextContents().then((s) => s.join(' ').slice(0, 600))
  )
  assert.equal(await page.getByText('ПК и Телефон · 2 сним.', { exact: true }).count(), 2)
  assert.equal(calls.filter((r) => r.tools[0].function.name === 'plan_ui').length, 1)
  assert.equal(queue.length, 0)
  assert(!JSON.stringify(calls).includes('data:image/'))
  assert(JSON.stringify(calls).includes('Ошибка, Тест'))
  assert.equal(launched.length, 0)
  assert.equal(readFileSync(file, 'utf8'), before.replace('Ошибка', 'Привет'))
  await cards.last().getByText('Браузер · пройдено', { exact: true }).click()
  await cards.last().locator('.open-photo').last().click()
  const img = page.locator('#web-photo img')
  await img.evaluate((i) => i.decode())
  assert.deepEqual(await img.evaluate((i) => [i.naturalWidth, i.naturalHeight]), [390, 844])
  await click('close-photo')
  await page.locator('.undo-task').click()
  await page.getByRole('button', { name: 'Отменить все', exact: true }).click()
  await idle()
  assert.equal(readFileSync(file, 'utf8'), before)
})
