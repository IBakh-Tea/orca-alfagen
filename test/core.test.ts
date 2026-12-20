import { test, assert } from 'orca/testing'
import {
  writeFileSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  readFileSync,
  readdirSync,
  symlinkSync
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { inspectReact, auditProject } from '../src/core-ds.ts'
import { Draft, applyChange } from '../src/changes.ts'
import { identity } from '../src/projects.ts'
import { Agents } from '../src/agent.ts'
import type { Project } from '../src/protocol.ts'
import type { FunctionCall } from '../src/api.ts'

const key = 'a-fixture-only'
const signal = new AbortController().signal
async function fixture(fn: (p: Project) => unknown) {
  const path = mkdtempSync(join(realpathSync(tmpdir()), 'alfagen-core-'))
  try {
    await fn({ path, identity: identity(path), workspace: 'ui' })
  } finally {
    rmSync(path, { recursive: true, force: true })
  }
}
const core =
  'import { Button as Action } from "@alfalab/core-components/button"\nexport const Save=()=><Action>Сохранить</Action>'
const raw =
  'import { Button } from "@alfalab/core-components/button"\nexport const Save=()=><button>Сохранить</button>'
function tool(name: string, args: object): FunctionCall {
  return { id: 't' + name, type: 'function', function: { name, arguments: JSON.stringify(args) } }
}
test('panel uses original Core DS imports for every rendered React surface; shell has no homegrown controls', () => {
  const base = fileURLToPath(new URL('../ui/', import.meta.url))
  const files = readdirSync(base).filter((n) => n.endsWith('.tsx'))
  assert(files.length >= 5)
  for (const name of files) {
    const data = inspectReact(name, readFileSync(join(base, name), 'utf8'))
    assert(data.react && data.core)
    assert.deepEqual(data.findings, [])
  }
  const html = readFileSync(new URL('../src/panel.html', import.meta.url), 'utf8')
  assert(!/<(?:button|textarea|svg|input|select|a|link[^>]+https:)\b/i.test(html))
  const css = readFileSync(new URL('../src/panel.css', import.meta.url), 'utf8')
  assert(css.includes(':root.dark'))
  for (const name of [
    'button',
    'checkbox',
    'accordion',
    'textarea',
    'select',
    'status',
    'switch',
    'segmented-control'
  ])
    assert(css.includes(name + '__'))
  assert(!/url\(\s*['"]?https?:/i.test(css))
})

test('Core checker uses syntax nodes, import aliases, member expressions and JSX factories', () => {
  assert.deepEqual(inspectReact('Save.tsx', core), { react: true, core: true, findings: [] })
  const violation = inspectReact('Bad.tsx', raw)
  assert(!violation.core)
  assert.equal(violation.findings[0].line, 2)
  assert.match(violation.findings[0].message, /Button/)
  for (const source of [
    'import * as C from "@alfalab/core-components"; const v=<C.Input />',
    'import { Button as B } from "@alfalab/core-components-button"; const v=React.createElement(B)',
    'import { Typography } from "@alfalab/core-components/typography"; const v=<Typography.Text>ok</Typography.Text>',
    'const {Button:B}=require("@alfalab/core-components/button"); const v=<B/>'
  ]) {
    const r = inspectReact('A.jsx', source)
    assert(r.core)
    assert.deepEqual(r.findings, [])
  }
  assert(!inspectReact('note.md', '<button/>').react)
  assert(!inspectReact('page.tsx', 'const x="<button/>"; // <input/>').react)
  assert(!inspectReact('utils.ts', 'function id<T>(v:T){return v}').react)
  for (const sample of [
    'const Code=()=><pre>npm run test</pre>',
    'const Wrap=({children})=><section>{children}</section>',
    'const App=()=><><Page/></>'
  ]) {
    assert.deepEqual(inspectReact('A.tsx', sample).findings, [])
  }
})
test('raw controls, handwritten actions, other UI kits and unparseable JSX fail validation', () => {
  for (const source of [
    'const x=<input/>',
    'const x=<div role="button"/>',
    'const x=<div onClick={()=>0}>x</div>',
    'const x=<div dangerouslySetInnerHTML={{__html:v}}/>',
    'const x=<h2>Title</h2>',
    'const x=<a href="#">x</a>',
    'const x=<div>Hi</div>',
    'const x=React.createElement("select")',
    'import {createElement as el} from "react";const x=el("button")',
    'import {Button as Other} from "antd"; const x=<Other />',
    'import { TextField } from "@mui/material";const x=<TextField/>',
    'const x=<broken>',
    'const {createElement:el}=require("react"); const x=el("button")',
    'const R=require("react");const node=R.createElement("button")',
    'import { Button as button } from "@alfalab/core-components/button";const el=<button/>',
    'const Text=({text})=><div>{text}</div>',
    'const App=()=><>Hello</>',
    'const Tag="input" as const;const value=<Tag />',
    'const x=React.createElement("div",null,"plain text")',
    'import s from "@emotion/styled";const Click=s("button")({})'
  ])
    assert(inspectReact('A.tsx', source).findings.length > 0)
})

test('audit is local and ignores excluded paths, symlinks and credentials, and supports cancellation', () =>
  fixture(async (p) => {
    writeFileSync(join(p.path, 'A.tsx'), raw)
    writeFileSync(join(p.path, 'B.jsx'), core)
    writeFileSync(join(p.path, 'C.tsx'), raw + key)
    writeFileSync(join(p.path, 'Other.tsx'), raw)
    writeFileSync(join(p.path, '.alfagenignore'), 'Other.tsx')
    symlinkSync(join(p.path, 'A.tsx'), join(p.path, 'Link.tsx'))
    const r = await auditProject(p, key, signal)
    assert.deepEqual(
      [r.scanned, r.react, r.core, r.affected, r.skipped, r.findings[0].path],
      [2, 2, 1, 1, 1, 'A.tsx']
    )
    assert(!JSON.stringify(r).includes(p.path))
    assert(!JSON.stringify(r).includes(key))
    await assert.rejects(auditProject(p, key, AbortSignal.abort()))
  }))

test('direct IPC edits cannot bypass Core check, but undo restores the exact original', () =>
  fixture((p) => {
    const file = join(p.path, 'A.tsx')
    const bad = new Draft('A.tsx', null)
    bad.create(raw, key)
    assert.throws(() => applyChange(p, bad.review().change, false))
    writeFileSync(file, raw)
    const fixed = new Draft('A.tsx', raw)
    fixed.read(1)
    fixed.replace(raw, core, key)
    applyChange(p, fixed.review().change, false)
    assert.equal(readFileSync(file, 'utf8'), core)
    applyChange(p, fixed.review().change, true)
    assert.equal(readFileSync(file, 'utf8'), raw)
  }))
test('model gets actionable diagnostics and can repair its staged component before disk write', () =>
  fixture(async (p) => {
    const path = 'Save.tsx'
    const queue = [
      { text: '', calls: [tool('create_file', { path, content: raw })] },
      { text: 'готово', calls: [] },
      { text: '', calls: [tool('edit_file', { path, old_text: raw, new_text: core })] },
      { text: 'исправлено', calls: [] }
    ]
    const agent = new Agents(
      async (x) => x,
      async (_, input) => {
        if (queue.length === 2) assert(JSON.stringify(input.messages).includes('Замените <button>'))
        return queue.shift()!
      }
    )
    let reply = await agent.step(
      'p',
      { id: 'x', project: p, model: 'fixture', messages: [{ role: 'user', content: 'new button' }] },
      key,
      signal
    )
    while (reply.more) reply = await agent.step('p', { run: reply.run }, key, signal)
    assert(!reply.issues)
    assert.equal(reply.reviews.length, 1)
    assert.deepEqual(readdirSync(p.path), [])
    applyChange(p, reply.reviews[0].change, false)
    assert.equal(readFileSync(join(p.path, path), 'utf8'), core)
  }))
