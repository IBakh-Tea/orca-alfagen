import { test, assert } from 'orca/testing'
import { writeFileSync, mkdtempSync, realpathSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Automatic, emptyCheck, needsReview } from '../src/automatic.ts'
import { Draft } from '../src/changes.ts'
import { identity, verifyRoot } from '../src/projects.ts'
import { MAX_FIXES } from '../src/protocol.ts'
import type { CommandResult, Project, AgentStart, Batch } from '../src/protocol.ts'
import { Agents } from '../src/agent.ts'
import { chatBody } from '../src/api.ts'

const key = 'a-fixture-only'
const signal = new AbortController().signal
const command = 'node --test'
const result: CommandResult = {
  command,
  exitCode: 1,
  output: 'test failed',
  truncated: false,
  timedOut: false,
  durationMs: 3
}
const check = async (project: Project) => {
  verifyRoot(project)
  return project
}
function review(path: string, original: string | null, proposed: string) {
  const draft = new Draft(path, original)
  if (original === null) draft.create(proposed, key)
  else {
    draft.read(1)
    draft.replace(original, proposed, key)
  }
  return draft.review()
}
const start = (project: Project, task: string): AgentStart => ({
  auto: task,
  project,
  preferred: command,
  id: 'demo',
  model: 'test',
  messages: [{ role: 'user', content: 'Исправь' }]
})
async function fixture(fn: (p: Project, a: Automatic, task: string) => unknown) {
  const path = mkdtempSync(join(realpathSync(tmpdir()), 'alfagen-auto-'))
  const project = { path, identity: identity(path), workspace: 'local' }
  const a = new Automatic(check)
  const { task } = await a.start('panel', { project, model: 'test', command }, key)
  try {
    await fn(project, a, task)
  } finally {
    a.end('panel', task)
    rmSync(path, { recursive: true, force: true })
  }
}

test('React chat guidance is scoped to web UI questions and never serializes a credential', () => {
  const body = JSON.parse(
    chatBody({
      key,
      id: 'turn-1',
      model: 'a',
      messages: [{ role: 'user', content: 'Напиши форму на React' }]
    })
  )
  assert.equal(body.messages[0].role, 'system')
  assert.match(body.messages[0].content, /@alfalab\/core-components/)
  assert(!JSON.stringify(body).includes(key))
})

test('automatic tasks bind the command, panel, model, directory and single-use batch id', () =>
  fixture(async (p, a, id) => {
    const input = start(p, id)
    assert.equal(a.bind('panel', input, p), id)
    assert.throws(() => a.bind('other', input, p))
    assert.throws(() => a.bind('panel', { ...input, preferred: 'npm test' }, p))
    assert.throws(() => a.bind('panel', { ...input, model: 'other' }, p))
    assert.throws(() => a.bind('panel', input, { ...p, identity: 'other' }))
    assert.throws(() => a.bind('panel', { ...input, verify: 'npm test' }, p))
    const item = review('math.js', null, 'let x = 1\n')
    const { batch } = a.offer('panel', id, [item])
    assert(batch)
    item.change.edits[0].after = 'tampered'
    await assert.rejects(a.apply('panel', id, 'guessed', signal))
    await assert.rejects(a.apply('other', id, batch.id, signal))
    assert(!existsSync(join(p.path, 'math.js')))
    assert.equal((await a.apply('panel', id, batch.id, signal)).pass, 1)
    assert.equal(readFileSync(join(p.path, 'math.js'), 'utf8'), 'let x = 1\n')
    await assert.rejects(a.apply('panel', id, batch.id, signal))
    assert.throws(() => a.bind('panel', input, p))
    assert.throws(() => a.offer('panel', id, [item]))
    a.checked('panel', id, { ...result, command: 'other' }, false)
    assert.throws(() => a.offer('panel', id, [item]))
    assert.equal(a.bind('panel', { ...input, verify: command }, p), id)
    assert.match(a.checked('panel', id, { ...result, exitCode: 0 }, true)!, /прошла/)
    assert.throws(() => a.bind('panel', input, p))
  }))
test('protected tests, config and the test runner stop the whole batch for human review', () =>
  fixture((p, a, id) => {
    for (const path of [
      'test.ts',
      'math.test.js',
      'ui/src/Button.spec.tsx',
      'test/calc.js',
      'foo_test.py',
      'tests/test_math.py',
      'tools/conftest.py',
      'CalculatorTest.java',
      'A.spec.ts',
      'package.json',
      'packages/ui/package.json',
      'yarn.lock',
      'config/build.ts',
      'vitest.config.ts',
      'a/scripts/verify.cjs',
      'testdata/input.json',
      'tsconfig.json',
      'build.gradle.kts',
      'run.sh',
      'AGENTS.md'
    ]) {
      assert(needsReview(path, command))
      const answer = a.offer('panel', id, [review('value.js', null, '42'), review(path, null, 'new')])
      assert(!answer.batch && answer.paused)
    }
    assert(!existsSync(join(p.path, 'value.js')))
    assert(!needsReview('src/submit.ts', command))
    assert(!needsReview('src/latest.ts', command))
    assert(!needsReview('src/contest.js', command))
    assert(needsReview('src/__fixtures__/data.json', command))
    assert(needsReview('src/__mocks__/store.js', command))
    assert(needsReview('src/TestAccount.kt', command))
    assert(needsReview('src/account.cy.js', command))
    assert(needsReview('validate.js', 'node --test validate.js'))
    assert(!needsReview('src/validate.js', 'node --check src/validate.js'))
  }))
test('npm test scripts with nonstandard filenames need review, while unrelated implementation files remain editable', () =>
  fixture(async (p, a) => {
    const scripts = {
      test: 'node ./tools/grade.mjs',
      pretest: 'node "seed.js"',
      start: 'node src/index.js'
    }
    writeFileSync(join(p.path, 'package.json'), JSON.stringify({ scripts }))
    const { task } = await a.start('panel', { model: 'test', command: 'npm test', project: p }, key)
    try {
      for (const path of ['tools/grade.mjs', 'seed.js'])
        assert(a.offer('panel', task, [review(path, null, 'new')]).paused)
      assert(a.offer('panel', task, [review('src/index.js', null, 'new')]).batch)
    } finally {
      a.end('panel', task)
    }
  }))
test('preflight prevents partial edits on a conflict, and a failed second write rolls back the first', () =>
  fixture(async (p, a, id) => {
    const file = join(p.path, 'a.js')
    writeFileSync(file, 'before')
    const second = join(p.path, 'b.js')
    writeFileSync(second, 'user')
    const staged = a.offer('panel', id, [
      review('a.js', 'before', 'after'),
      review('b.js', 'old', 'new')
    ]).batch!
    await assert.rejects(a.apply('panel', id, staged.id, signal))
    assert.equal(readFileSync(file, 'utf8'), 'before')
    assert.equal(readFileSync(second, 'utf8'), 'user')
    // Each plan is valid before commit. The first path is a file, preventing the
    // second plan from creating a directory of the same name.
    const next = a.offer('panel', id, [
      review('item', null, 'data'),
      review('item/file.js', null, 'new')
    ]).batch!
    await assert.rejects(a.apply('panel', id, next.id, signal))
    assert(!existsSync(join(p.path, 'item')))
  }))

test('cancellation and an ended task cannot commit a pending change', () =>
  fixture(async (p, a, id) => {
    const batch = a.offer('panel', id, [review('a.js', null, 'new')]).batch!
    await assert.rejects(a.apply('panel', id, batch.id, AbortSignal.abort()))
    a.end('panel', id)
    await assert.rejects(a.apply('panel', id, batch.id, signal))
    assert(!existsSync(join(p.path, 'a.js')))
  }))
test('a repeated intermediate file state pauses without writing over the latest changes', () =>
  fixture(async (p, a, id) => {
    const path = join(p.path, 'a.js')
    writeFileSync(path, 'one')
    const batch = a.offer('panel', id, [review('a.js', 'one', 'two')]).batch!
    await a.apply('panel', id, batch.id, signal)
    assert.equal(a.checked('panel', id, result, true), undefined)
    const loop = a.offer('panel', id, [review('a.js', 'two', 'one')])
    assert(!loop.batch && loop.paused)
    assert.equal(readFileSync(path, 'utf8'), 'two')
  }))

test('manual changes during a run prevent subsequent automatic edits even to other files', () =>
  fixture(async (p, a, id) => {
    const batch = a.offer('panel', id, [review('a.js', null, 'one')]).batch!
    await a.apply('panel', id, batch.id, signal)
    writeFileSync(join(p.path, 'a.js'), 'user')
    a.checked('panel', id, result, true)
    const next = a.offer('panel', id, [review('b.js', null, 'two')]).batch!
    await assert.rejects(a.apply('panel', id, next.id, signal))
    assert(!existsSync(join(p.path, 'b.js')))
  }))
test('bounded retry includes a real last verification and stops with a failure if none pass', () =>
  fixture(async (p, a, id) => {
    let state: string | null = null
    for (let i = 1; i <= MAX_FIXES; i++) {
      const next = 'round ' + i
      const batch: Batch = a.offer('panel', id, [review('a.js', state, next)]).batch!
      assert.equal((await a.apply('panel', id, batch.id, signal)).pass, i)
      const stop = a.checked('panel', id, result, true)
      if (i === MAX_FIXES) assert.match(stop!, /не проходит/)
      else assert.equal(stop, undefined)
      state = next
    }
    assert.throws(() => a.offer('panel', id, [review('a.js', state, 'after limit')]))
    assert.equal(readFileSync(join(p.path, 'a.js'), 'utf8'), state)
  }))
test('no tests, timeouts and missing exit status never count as a successful verification', async () => {
  for (const output of [
    'ℹ tests 0\nℹ pass 0',
    'No tests found, exiting with code 0',
    'No test files found',
    'running 0 tests',
    'Ran 0 tests in 0s',
    'Tests: 2 skipped, 2 total',
    'ℹ tests 2\nℹ pass 0\nℹ skipped 2'
  ]) {
    assert(emptyCheck({ ...result, exitCode: 0, output }))
  }
  for (const output of [
    'running 1 test\ntest result: ok. 1 passed\nrunning 0 tests',
    'ℹ tests 1\nℹ pass 1',
    'OK'
  ])
    assert(!emptyCheck({ ...result, exitCode: 0, output }))
  assert(emptyCheck({ ...result, exitCode: 5, output: 'no tests ran in 0.01s' }))
  assert(emptyCheck({ ...result, exitCode: 1, output: 'No test files found, exiting with code 1' }))
  assert(emptyCheck({ ...result, exitCode: 0, output: '?   sample/app   [no test files]' }))
  assert(!emptyCheck({ ...result, exitCode: 1, output: 'Failed to load module. \nTests: 0 total' }))
  assert(
    !emptyCheck({
      ...result,
      exitCode: 0,
      output: '?   sample/lib   [no test files]\nok   sample/ui  0.10s'
    })
  )
  for (const status of [
    { ...result, timedOut: true, exitCode: null },
    { ...result, exitCode: null },
    { ...result, exitCode: 0, output: 'ℹ tests 0' }
  ])
    await fixture((p, a, id) => {
      const final = a.checked('panel', id, status, true)
      assert(final && !final.includes('прошла'))
      assert.throws(() => a.bind('panel', start(p, id), p))
    })
})
test('unfixed React issues block auto-write and expose diagnostics instead of an executable batch', () =>
  fixture(async (p) => {
    let turns = 0
    const agent = new Agents(check, async () =>
      ++turns === 1
        ? {
            text: '',
            calls: [
              {
                type: 'function',
                id: 'a',
                function: {
                  name: 'create_file',
                  arguments: JSON.stringify({ path: 'Control.tsx', content: 'const x=<input/>' })
                }
              }
            ]
          }
        : { text: 'Refused to fix', calls: [] }
    )
    const { task } = await agent.automatic.start('panel', { project: p, command, model: 'test' }, key)
    let reply = await agent.step('panel', start(p, task), key, signal)
    while (reply.more) reply = await agent.step('panel', { run: reply.run }, key, signal)
    assert.equal(turns, 5)
    assert(reply.issues?.length && reply.paused && !reply.batch)
    assert(!existsSync(join(p.path, 'Control.tsx')))
    agent.automatic.end('panel', task)
  }))
