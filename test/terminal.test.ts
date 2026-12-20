import { test, assert } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  mkdtempSync,
  realpathSync,
  readFileSync,
  writeFileSync,
  rmSync,
  existsSync,
  statSync
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { Agents } from '../src/agent.ts'
import type { FunctionCall, ModelInput } from '../src/api.ts'
import { prepareCommand, verification, suggestCheck, requireLocalProject } from '../src/commands.ts'
import { identity, verifyRoot } from '../src/projects.ts'
import { readFrame, terminal } from '../src/terminal.ts'
import { redact } from '../src/redact.mjs'
import type { Project, AgentStart, CommandResult } from '../src/protocol.ts'

const key = 'local-test-credential'
const signal = new AbortController().signal
const command = 'node --test'
const plan = verification(command, key)
const start = (project: Project): AgentStart => ({
  project,
  model: 'fixture',
  id: 'review',
  messages: [{ role: 'user', content: 'check' }]
})
const approve = { command, approved: true }
const check = async (p: Project) => {
  verifyRoot(p)
  return p
}
const result: CommandResult = {
  command,
  output: 'expected 5, got -1',
  exitCode: 1,
  truncated: false,
  timedOut: false,
  durationMs: 70
}

async function fixture(fn: (p: Project) => unknown) {
  const path = mkdtempSync(join(realpathSync(tmpdir()), "alfagen test ' "))
  try {
    await fn({ path, identity: identity(path), workspace: 'local' })
  } finally {
    rmSync(path, { recursive: true, force: true })
  }
}
function tool(name: string, data: object): FunctionCall {
  return { id: 'call-' + name, type: 'function', function: { name, arguments: JSON.stringify(data) } }
}
const run = tool('run_command', { command, purpose: 'Проверить проект' })
const next = (calls: FunctionCall[]) => ({ text: '', calls })

test('normalizes an argv without expanding it, and session eligibility is restricted to checks', () => {
  assert.equal(verification(' node   --test ', key).command, command)
  for (const name of [
    'npm test',
    'npm run test:unit -- --runInBand',
    'pnpm run typecheck',
    'yarn lint',
    'bun test',
    'npm run build',
    './node_modules/.bin/vitest run',
    './node_modules/.bin/tsc --noEmit',
    './.venv/bin/pytest -q',
    'python3 -m pytest -q',
    'go test ./...',
    'cargo test',
    'node --check file.js',
    './gradlew test',
    'make test',
    'tsc --noEmit',
    'pytest tests/привет.py'
  ]) {
    assert.equal(verification(name, key).command, name)
  }
  for (const name of [
    'git status --short',
    'node --version',
    'pwd',
    'ls -l',
    'python3 app.py',
    'npm run demo',
    'node src/demo.mjs'
  ]) {
    assert.equal(prepareCommand(name, key).check, false)
    assert.throws(() => verification(name, key))
  }
})

test('refuses shell injection, control characters, secrets, paths and destructive commands', () => {
  for (const name of [
    '',
    'bash -c ls',
    'sudo echo a',
    'rm -rf .',
    'curl example.org',
    'node --test && pwd',
    'node --test\nnode a.js',
    'node --test | cat',
    'npm test > log',
    'npm test; git push',
    'node --test $(pwd)',
    'node --test $HOME',
    'node --test /outside',
    'node --test ./../outside',
    'node --test .env',
    'node --test --dir=../other',
    'node --test --env-file=config',
    'node --test --test-reporter-destination=other',
    'node --test -C/tmp',
    './node_modules/.bin/bash',
    './.venv/bin/python -c hello',
    'node --test --require ./bad',
    'node --test --watch',
    'node -e hello',
    'npm install pkg',
    'npm run deploy',
    'pnpm add x',
    'npx something',
    'git reset --hard',
    'git push',
    'git diff',
    'pytest --rootdir=/tmp',
    'python -c bad',
    './malicious',
    'node --test ' + key,
    'node --test ' + String.fromCharCode(0x202e) + 'hi'
  ]) {
    assert.throws(() => prepareCommand(name, key))
  }
  assert.equal(prepareCommand(command, key, 'purpose ' + key).purpose, '')
})

test('local discovery considers package scripts, changed files and package manager without running them', () =>
  fixture((p) => {
    const pkg = join(p.path, 'package.json')
    assert.throws(() => requireLocalProject(p, verification('npm test', key)))
    assert.equal(suggestCheck(p, key), null)
    assert.equal(suggestCheck(p, key, ['src/add.test.mjs'])?.command, command)
    assert.equal(suggestCheck(p, key, ['a b.js']), null)
    assert.equal(suggestCheck(p, key, ['--debug.js']), null)
    writeFileSync(pkg, JSON.stringify({ scripts: { test: 'echo no test specified', lint: 'eslint .' } }))
    writeFileSync(join(p.path, 'pnpm-lock.yaml'), '')
    assert.equal(suggestCheck(p, key)?.command, 'pnpm run lint')
    writeFileSync(pkg, JSON.stringify({ scripts: { test: 'vitest run', lint: 'eslint .' } }))
    assert.equal(suggestCheck(p, key)?.command, 'pnpm test')
    writeFileSync(join(p.path, '.alfagenignore'), 'package.json')
    assert.equal(suggestCheck(p, key), null)
  }))

test('only exact framed output is returned; redact paths, credentials, private keys and terminal sequences', () =>
  fixture((p) => {
    const marker = 'ab180c10def3456789123456'
    const lines = [
      'shell login secret',
      marker + ':out',
      '\x1b[31mred\x1b[0m ' + p.path + '/x',
      key,
      'password=private-value',
      'AUTHORIZATION: Bearer test',
      'https://me:password@localhost',
      'cookie: a=b',
      marker + ':end:7:2:128',
      'stray prompt'
    ]
    const frame = readFrame(lines, marker, p, command, key)
    assert(frame)
    assert.equal(frame.exitCode, 7)
    assert.equal(frame.durationMs, 128)
    assert(frame.truncated)
    assert.match(frame.output, /red \.\/x/)
    for (const needle of [key, p.path, 'password', 'cookie', 'Bearer', 'login', 'stray', '\x1b'])
      assert(!frame.output.includes(needle))
    assert(!readFrame(['prompt', 'other:end:0:0:10'], marker, p, command, key))
    assert.throws(() => readFrame([marker + ':end:0:0:10'], marker, p, command, key))
    assert(!redact('-----BEGIN RSA PRIVATE KEY-----\nbody', '/x', '/home').includes('body'))
  }))

test('command approval binds exact text, one-time continuation and calling panel', () =>
  fixture(async (p) => {
    let count = 0
    const agent = new Agents(
      check,
      async () => next([run]),
      async () => {
        count++
        return result
      }
    )
    const ask = async () => {
      const reply = await agent.step('p', start(p), key, signal)
      assert(reply.more && reply.command?.command === command)
      return reply.run
    }
    const id = await ask()
    await assert.rejects(agent.step('other', { run: id, decision: approve }, key, signal))
    await assert.rejects(
      agent.step('p', { run: id, decision: { approved: true, command: 'npm test' } }, key, signal)
    )
    await assert.rejects(agent.step('p', { run: await ask() }, key, signal))
    const skip = await agent.step(
      'p',
      { run: await ask(), decision: { command, approved: false } },
      key,
      signal
    )
    assert(skip.more)
    const repeated = await agent.step('p', { run: skip.run }, key, signal)
    assert(repeated.more && !repeated.command)
    assert.equal(count, 0)
    const valid = await ask()
    const executed = await agent.step('p', { run: valid, decision: approve }, key, signal)
    assert.deepEqual(executed.result, result)
    await assert.rejects(agent.step('p', { run: valid, decision: approve }, key, signal))
    assert.equal(count, 1)
    if (executed.more) agent.cancel('p', executed.run)
    agent.cancel('p', repeated.run)
  }))

test('an aborted decision or a workspace switch cannot create a terminal', () =>
  fixture(async (p) => {
    let moved = false
    let count = 0
    const agent = new Agents(
      async (project) => {
        if (moved) throw Error('moved')
        return check(project)
      },
      async () => next([run]),
      async () => {
        count++
        return result
      }
    )
    const initial = await agent.step('p', start(p), key, signal)
    assert(initial.more)
    await assert.rejects(
      agent.step('p', { run: initial.run, decision: approve }, key, AbortSignal.abort())
    )
    moved = true
    await assert.rejects(agent.step('p', { run: initial.run, decision: approve }, key, signal))
    assert.equal(count, 0)
  }))

test('a command mixed with an edit in either order is deferred until review', () =>
  fixture(async (p) => {
    const edit = tool('create_file', { path: 'one.js', content: 'ok\n' })
    for (const calls of [
      [run, edit],
      [edit, run]
    ]) {
      const queue = [next(calls), { text: 'review now', calls: [] }]
      const seen: ModelInput[] = []
      const agent = new Agents(
        check,
        async (_, input) => {
          seen.push(structuredClone(input))
          return queue.shift()!
        },
        async () => {
          throw Error('unexpected command')
        }
      )
      const a = await agent.step('p', start(p), key, signal)
      assert(a.more && !a.command)
      const b = await agent.step('p', { run: a.run }, key, signal)
      assert(!b.more)
      assert.equal(b.verify?.command, command)
      assert.equal(b.reviews.length, 1)
      assert(!existsSync(join(p.path, 'one.js')))
      assert(JSON.stringify(seen[1]).includes('deferred'))
    }
  }))

test('verification supplies real tool results to the model only after approval', () =>
  fixture(async (p) => {
    let calls = 0
    const agent = new Agents(
      check,
      async (_, request) => {
        calls++
        const last = request.messages.at(-1) as { role: string; content: string }
        assert.equal(last.role, 'tool')
        assert.deepEqual(JSON.parse(last.content), result)
        assert(!JSON.stringify(request).includes(p.path))
        assert(!JSON.stringify(request).includes(key))
        return { text: 'failed', calls: [] }
      },
      async () => result
    )
    const ask = async () => {
      const reply = await agent.step('p', { ...start(p), verify: command }, key, signal)
      assert(reply.more && reply.command?.command === command)
      return reply.run
    }
    const declined = await agent.step(
      'p',
      { run: await ask(), decision: { command, approved: false } },
      key,
      signal
    )
    assert(!declined.more)
    assert.equal(calls, 0)
    const reply = await agent.step('p', { run: await ask(), decision: approve }, key, signal)
    assert(reply.more && reply.result)
    assert.equal(calls, 0)
    const end = await agent.step('p', { run: reply.run }, key, signal)
    assert(!end.more)
    assert.equal(calls, 1)
  }))

test('a shell command cannot be smuggled in a valid run_command call', () =>
  fixture(async (p) => {
    for (const args of [
      { command, terminalId: 'some-terminal' },
      { command, approved: true },
      { command: 'rm -rf .' },
      { command, script: 'x' },
      { command, project: p.path }
    ]) {
      const agent = new Agents(check, async () => next([tool('run_command', args)]))
      const reply = await agent.step('p', start(p), key, signal)
      assert(reply.more && !reply.command)
      assert.match(reply.actions[0], /Пропущено/)
      agent.cancel('p', reply.run)
    }
  }))

test('real helper runs with isolated environment, cwd, exit status and bounded output', () =>
  fixture(async (p) => {
    const marker = 'cb1367f1be0123456789abcd'
    const runLocal = (code: string, limit = 5000, identity = p.identity) => {
      writeFileSync(join(p.path, 'run.js'), code)
      const ticket = join(p.path, 'request.json')
      writeFileSync(
        ticket,
        JSON.stringify({
          argv: ['node', 'run.js'],
          marker,
          path: p.path,
          identity,
          deadline: Date.now() + 5000,
          limit
        })
      )
      const text = execFileSync(
        process.execPath,
        [fileURLToPath(new URL('../src/runner.mjs', import.meta.url)), p.path],
        { encoding: 'utf8', timeout: 8500, env: { ...process.env, FAKE_SECRET: 'leak' } }
      )
      assert(!existsSync(ticket))
      return readFrame(text.split('\n'), marker, p, 'node run.js', key)!
    }
    const outcome = runLocal(
      "console.log(process.cwd(),process.env.FAKE_SECRET,process.env.CI);console.error('stderr');process.exitCode=9"
    )
    assert.equal(outcome.exitCode, 9)
    assert.match(outcome.output, /\. undefined true/)
    assert.match(outcome.output, /stderr/)
    const noisy = runLocal("for(let i=0;i<800;i++)console.log('out '+i)")
    assert(noisy.truncated)
    assert.match(noisy.output, /out 799/)
    assert(!noisy.output.includes('out 12\n'))
    const slow = runLocal('setInterval(()=>{},1000)', 200)
    assert(slow.timedOut)
    assert.equal(slow.exitCode, null)
    const changed = runLocal("console.log('do not run')", 200, 'wrong')
    assert.equal(changed.exitCode, null)
    assert(!changed.output.includes('do not run'))
  }))

test('the only terminal read and closed is the new local handle, including during cancellation', () =>
  fixture(async (p) => {
    for (const cancel of [false, true]) {
      const ctrl = new AbortController()
      const seen: string[] = []
      let dir = ''
      let marker = ''
      const orca = {
        host: {
          async call(name: string, params: Record<string, string>) {
            seen.push(name)
            if (name === 'terminal.create') {
              assert.equal(params.workspaceId, p.workspace)
              assert(!params.command.includes(key))
              assert(!params.command.includes(p.path))
              assert(!params.command.includes(command))
              dir = params.command.split("'").at(-2)!
              const f = join(dir, 'request.json')
              assert.equal(statSync(f).mode & 0o777, 0o600)
              const source = readFileSync(f, 'utf8')
              assert(!source.includes(key))
              const data = JSON.parse(source)
              assert.deepEqual(data.argv, ['node', '--test'])
              assert.equal(data.path, p.path)
              marker = data.marker
              return { terminalId: 'new' }
            }
            assert.equal(params.terminalId, 'new')
            if (name === 'terminal.read') {
              if (cancel) ctrl.abort()
              return { lines: [marker + ':out', 'done', marker + ':end:0:0:72'], truncated: false }
            }
            assert.equal(name, 'terminal.close')
            return { closed: true }
          }
        }
      } as unknown as OrcaWorkerApi
      const action = terminal(orca, check)(p, plan, key, ctrl.signal)
      if (cancel) await assert.rejects(action)
      else assert.equal((await action).exitCode, 0)
      assert.deepEqual(seen, ['terminal.create', 'terminal.read', 'terminal.close'])
      assert(!existsSync(dir))
    }
  }))
