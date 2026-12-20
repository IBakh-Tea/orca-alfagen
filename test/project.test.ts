import { test, assert, mockHost, mountWorker } from 'orca/testing'
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  existsSync
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyChange, Draft } from '../src/changes.ts'
import { Agents } from '../src/agent.ts'
import { Files } from '../src/files.ts'
import { identity, filePath, verifyRoot } from '../src/projects.ts'
import { parseTurn } from '../src/api.ts'
import type { FunctionCall, ModelAnswer, ModelInput } from '../src/api.ts'
import { ProjectTools } from '../src/project-tools.ts'
import { register } from '../src/worker.ts'
import type { Project } from '../src/protocol.ts'

const key = 'fake-only-no-credential'
const active = new AbortController().signal
const prompt = { model: 'test', id: 'test', messages: [{ role: 'user' as const, content: 'update' }] }

async function fixture(fn: (p: Project, dir: string) => unknown) {
  const parent = mkdtempSync(join(realpathSync(tmpdir()), 'alfagen-files-'))
  const path = join(parent, 'project')
  mkdirSync(path)
  try {
    await fn({ path, workspace: 'local', identity: identity(path) }, parent)
  } finally {
    rmSync(parent, { recursive: true, force: true })
  }
}

function call(name: string, args: object, id = 'tool-1'): FunctionCall {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } }
}

test('rejects unsafe paths, hidden data and confidential suffixes on every platform', () => {
  for (const p of [
    '..',
    '/abs',
    '../foo',
    'src/../file',
    'a//file',
    '.git/config',
    '.env.local',
    'c:\\code',
    'foo:name',
    'nested/.ssh/key',
    'bad\nfile',
    'x\u202e.ts',
    'cert.pem',
    'id_rsa',
    'secret.json',
    'credentials.json',
    'node_modules/foo.js',
    'src/../.env',
    '~/file',
    'x/.env.example'
  ]) {
    assert.throws(() => filePath(p))
  }
  assert.equal(filePath('./src/привет.ts'), 'src/привет.ts')
  assert.equal(filePath('.', true), '')
})

test('filters ignored files at all levels, binary data, credential literals and public listing', () =>
  fixture(async (p) => {
    const dir = p.path
    mkdirSync(join(dir, 'src'))
    writeFileSync(join(dir, '.gitignore'), 'local*.ts\nprivate/\n')
    writeFileSync(join(dir, '.alfagenignore'), 'draft.ts\n')
    writeFileSync(join(dir, 'src/.gitignore'), 'scratch.txt\n')
    mkdirSync(join(dir, 'private'))
    for (const name of [
      'src/main.ts',
      'src/local1.ts',
      'src/draft.ts',
      'src/scratch.txt',
      'private/x.ts',
      '.env'
    ]) {
      writeFileSync(join(dir, name), 'sample')
    }
    const files = new Files(p)
    assert.deepEqual(
      [...files.walk('.', true)].map((f) => f.path),
      ['src', 'src/main.ts']
    )
    for (const name of ['src/local1.ts', 'src/scratch.txt', 'src/draft.ts', 'private/x.ts', '.env']) {
      assert.throws(() => files.read(name))
    }
    assert.throws(() => files.commit('private/new.ts', null, 'denied'))
    assert(!existsSync(join(dir, 'private/new.ts')))
    for (const text of [
      'text\0',
      'password = "somesupersecret"',
      '-----BEGIN RSA PRIVATE KEY-----',
      key
    ]) {
      writeFileSync(join(dir, 'bad.txt'), text)
      assert.throws(() => files.read('bad.txt', key))
    }
    writeFileSync(join(dir, 'bad.txt'), Buffer.from([255, 254, 123]))
    assert.throws(() => files.read('bad.txt'))
    writeFileSync(join(dir, 'huge.txt'), 'a'.repeat(400000))
    assert.throws(() => files.read('huge.txt'))
  }))

test('subdirectory symlinks, final symlinks and hardlinks cannot escape', () =>
  fixture((p) => {
    const other = join(p.path, '..', 'other.txt')
    writeFileSync(other, 'outside')
    symlinkSync(other, join(p.path, 'file.txt'))
    symlinkSync('..', join(p.path, 'dir'))
    linkSync(other, join(p.path, 'hard.txt'))
    const files = new Files(p)
    for (const name of ['file.txt', 'hard.txt', 'dir/other.txt']) assert.throws(() => files.read(name))
    assert.throws(() => files.commit('dir/created.txt', null, 'example'))
    assert.deepEqual([...files.walk('.', true)], [])
    assert.equal(readFileSync(other, 'utf8'), 'outside')
  }))

test('project identity is not reused after a directory replacement', () =>
  fixture((p) => {
    renameSync(p.path, p.path + '-old')
    mkdirSync(p.path)
    assert.throws(() => verifyRoot(p))
  }))

test('edits must be unique and originate in a read range, preserving BOM and CRLF', () =>
  fixture((p) => {
    const raw = '\ufeff// file\r\nold\r\nrepeat\r\nrepeat\r\n'
    const path = join(p.path, 'main.ts')
    writeFileSync(path, raw)
    chmodSync(path, 0o750)
    const draft = new Draft('main.ts', new Files(p).read('main.ts')!.text)
    assert.throws(() => draft.replace('old', 'new', key))
    draft.read(2, 4)
    assert.throws(() => draft.replace('repeat', 'other', key))
    draft.replace('old\nrepeat', 'new\nnext', key)
    draft.replace('next', 'add', key)
    const review = draft.review()
    assert.equal(readFileSync(path, 'utf8'), raw)
    assert.match(review.patch, /\+new/)
    applyChange(p, review.change, false)
    assert.equal(readFileSync(path, 'utf8'), '\ufeff// file\r\nnew\r\nadd\r\nrepeat\r\n')
    assert.equal(statSync(path).mode & 0o777, 0o750)
    assert.throws(() => applyChange(p, review.change, false))
    applyChange(p, review.change, true)
    assert.equal(readFileSync(path, 'utf8'), raw)
    assert.deepEqual(readdirSync(p.path), ['main.ts'])
  }))

test('new file is only written on approval and undo refuses a later edit', () =>
  fixture((p) => {
    const name = 'lib/core/a.py'
    const draft = new Draft(name, null)
    draft.create('print(1)\n', key)
    const { change } = draft.review()
    assert(!existsSync(join(p.path, 'lib')))
    applyChange(p, change, false)
    assert.equal(readFileSync(join(p.path, name), 'utf8'), 'print(1)\n')
    assert.deepEqual(readdirSync(join(p.path, 'lib/core')), ['a.py'])
    writeFileSync(join(p.path, name), 'print(2)\n')
    assert.throws(() => applyChange(p, change, true))
    assert.throws(() => applyChange(p, change, false))
    assert.equal(readFileSync(join(p.path, name), 'utf8'), 'print(2)\n')
  }))

test('conflicts, tampered operations, ignore changes and symlink swaps block the write', () =>
  fixture((p) => {
    const file = join(p.path, 'a.js')
    writeFileSync(file, 'a')
    const draft = new Draft('a.js', 'a')
    draft.read(1)
    draft.replace('a', 'b', key)
    const { change } = draft.review()
    assert.throws(() =>
      applyChange(p, { ...change, edits: [{ offset: 0, before: 'a', after: 'other' }] }, false)
    )
    writeFileSync(file, 'user edit')
    assert.throws(() => applyChange(p, change, false))
    assert.equal(readFileSync(file, 'utf8'), 'user edit')
    writeFileSync(file, 'a')
    writeFileSync(join(p.path, '.alfagenignore'), 'a.js')
    assert.throws(() => applyChange(p, change, false))
    rmSync(join(p.path, '.alfagenignore'))
    renameSync(file, file + '.old')
    symlinkSync(file + '.old', file)
    assert.throws(() => applyChange(p, change, false))
    assert.equal(readFileSync(file, 'utf8'), 'a')
  }))

test('search and list do not leak ignored or secret content, arbitrary tools cannot run', () =>
  fixture(async (p) => {
    const tools = new ProjectTools(p)
    writeFileSync(join(p.path, 'code.ts'), 'first\nstring QUERY\n')
    writeFileSync(join(p.path, 'skip.ts'), 'QUERY secret')
    writeFileSync(join(p.path, 'auth.txt'), 'QUERY ' + key)
    writeFileSync(join(p.path, '.gitignore'), 'skip.ts')
    const found = await tools.call(call('search_text', { query: 'query' }), key, active)
    assert.deepEqual(found.output, {
      matches: [{ path: 'code.ts', line: 2, text: 'string QUERY' }],
      limited: false
    })
    for (const attempt of [
      call('exec', { command: 'something' }),
      call('project.change', { path: 'code.ts' }),
      call('read_file', { path: '../other' }),
      call('read_file', { path: 'skip.ts' }),
      call('read_file', { path: 'auth.txt' }),
      call('edit_file', { path: 'code.ts', old_text: 'first', new_text: 'second' }),
      call('create_file', { path: 'code.ts', content: 'x' }),
      call('create_file', { path: '.env', content: 'y' })
    ]) {
      const result = await tools.call(attempt, key, active)
      assert.ok((result.output as { error?: string }).error)
    }
    assert.deepEqual(tools.reviews(), [])
  }))

test('native EVC calls with nullable fields parse without reasoning or extra properties', () => {
  const c = call('list_files', {})
  const answer = parseTurn({
    choices: [
      {
        finish_reason: 'tool_calls',
        message: {
          content: null,
          reasoning_content: 'private',
          tool_calls: [{ ...c, index: null }]
        }
      }
    ]
  })
  assert.deepEqual(answer, { text: '', calls: [c] })
  for (const calls of [[c, c], [{ ...c, type: 'other' }], [{ ...c, id: '\nx' }]]) {
    assert.throws(() => parseTurn({ choices: [{ message: { tool_calls: calls } }] }))
  }
  assert.throws(() => parseTurn({ choices: [{ finish_reason: 'length', message: { content: 'cut' } }] }))
})

test('agent performs multiple rounds, scopes continuation to the caller, stages and never writes', () =>
  fixture(async (project) => {
    const file = join(project.path, 'test.ts')
    writeFileSync(file, 'export const value = 0')
    const replies: ModelAnswer[] = [
      { text: '', calls: [call('read_file', { path: 'test.ts' })] },
      {
        text: '',
        calls: [call('edit_file', { path: 'test.ts', old_text: 'value = 0', new_text: 'value = 42' })]
      },
      { text: 'Готово', calls: [] }
    ]
    const agent = new Agents(
      async (p) => p,
      async (k, input: ModelInput) => {
        assert.equal(k, key)
        assert(!JSON.stringify(input).includes(key))
        assert(!JSON.stringify(input).includes(project.path))
        if (replies.length === 2)
          assert(JSON.stringify(input.messages).includes('export const value = 0'))
        return replies.shift()!
      }
    )
    const a = await agent.step('p', { ...prompt, project, key }, key, active)
    assert(a.more)
    await assert.rejects(agent.step('other', { run: a.run }, key, active))
    const b = await agent.step('p', { run: a.run }, key, active)
    assert(b.more)
    await assert.rejects(agent.step('p', { run: a.run }, key, active))
    const c = await agent.step('p', { run: b.run }, key, active)
    assert(!c.more)
    assert.equal(c.reviews.length, 1)
    assert.match(c.reviews[0].patch, /value = 42/)
    assert.equal(readFileSync(file, 'utf8'), 'export const value = 0')
  }))

test('a cancelled task or an interrupted workspace produces no writes', () =>
  fixture(async (project) => {
    const agent = new Agents(
      async (p) => p,
      async () => ({ text: '', calls: [call('create_file', { path: 'new.js', content: 'test' })] })
    )
    const a = await agent.step('p', { ...prompt, project }, key, active)
    assert(a.more)
    agent.cancel('p', a.run)
    await assert.rejects(agent.step('p', { run: a.run }, key, active))
    await assert.rejects(agent.step('p', { ...prompt, project }, key, AbortSignal.abort()))
    assert.deepEqual(readdirSync(project.path), [])
  }))

test('workspace host selection handles changed and remote workspaces without fallback', () =>
  fixture(async (project) => {
    const host = mockHost({
      capabilities: ['workspace:read', 'secrets:own'],
      results: {
        'workspace.readContext': {
          workspaceId: 'local',
          branch: '',
          displayName: 'test',
          terminals: []
        },
        'workspace.list': {
          workspaces: [
            {
              id: 'local',
              kind: 'folder',
              name: 'test',
              path: project.path,
              branch: null,
              hostId: 'local'
            }
          ],
          truncated: false
        }
      }
    })
    const worker = await mountWorker({ default: (api) => register(api) }, { host })
    const selection = await worker.request('project.select', { workspace: 'local', path: project.path })
    assert.deepEqual(selection, { ok: true, data: project })
    const blocked = await worker.request('project.browse', { path: dirnameOf(project.path) })
    assert(!blocked.ok)
    const draft = new Draft('new.txt', null)
    draft.create('abc', key)
    host.respond('workspace.readContext', {
      workspaceId: 'other',
      branch: '',
      displayName: 'other',
      terminals: []
    })
    const result = await worker.request('project.change', {
      project,
      change: draft.review().change,
      undo: false
    })
    assert(!result.ok)
    host.respond('workspace.list', {
      workspaces: [{ id: 'other', kind: 'worktree', path: project.path, hostId: 'ssh:x' }],
      truncated: false
    })
    assert(!(await worker.request('project.browse', {})).ok)
    assert.deepEqual(readdirSync(project.path), [])
    await worker.deactivate()
  }))

function dirnameOf(path: string) {
  return join(path, '..')
}

test('a home workspace cannot be handed to the model as one project', async () => {
  const home = realpathSync(homedir())
  const host = mockHost({
    capabilities: ['workspace:read', 'secrets:own'],
    results: {
      'workspace.readContext': { workspaceId: 'home', branch: '', displayName: 'home', terminals: [] },
      'workspace.list': {
        workspaces: [
          { id: 'home', kind: 'folder', name: 'home', path: home, branch: null, hostId: 'local' }
        ],
        truncated: false
      }
    }
  })
  const worker = await mountWorker({ default: (api) => register(api) }, { host })
  const result = await worker.request('project.select', { workspace: 'home', path: home })
  assert(!result.ok)
  assert.match(result.error, /домашний каталог/)
  await worker.deactivate()
})

test('editing a previously read empty file and reversing the edit are lossless', () =>
  fixture((p) => {
    const file = join(p.path, 'empty.ts')
    writeFileSync(file, '')
    const draft = new Draft('empty.ts', '')
    assert.throws(() => draft.replace('', 'export {}', key))
    draft.read(1)
    draft.replace('', 'export {}', key)
    const { change } = draft.review()
    applyChange(p, change, false)
    assert.equal(readFileSync(file, 'utf8'), 'export {}')
    applyChange(p, change, true)
    assert.equal(readFileSync(file, 'utf8'), '')
  }))

test('an unfinished agent loop stops at the round budget', () =>
  fixture(async (project) => {
    let turns = 0
    const agent = new Agents(
      async (p) => p,
      async () => ({ text: '', calls: [call('list_files', {}, 'list' + ++turns)] })
    )
    let reply = await agent.step('p', { ...prompt, project }, key, active)
    while (reply.more && turns <= 20) reply = await agent.step('p', { run: reply.run }, key, active)
    assert(!reply.more)
    assert.equal(turns, 18)
    assert.match(reply.text, /лимит/)
    assert.deepEqual(readdirSync(project.path), [])
  }))
