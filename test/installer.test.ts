import { test, assert } from 'orca/testing'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyRelease } from '../src/install-orca.ts'
import type { Host } from '../src/install-orca.ts'
import { checkoutRelease, git, repository, cleanHead, checkTree } from '../src/install-package.ts'
import { cleanEnvironment, InstallProblem, takeNotice, writeNotice } from '../src/install-shared.ts'
import { installFailures } from '../src/protocol.ts'
import type { ReleaseTarget, InstallIssue } from '../src/protocol.ts'

const current = '1.9.0',
  latest = '1.10.0',
  tag = 'v' + latest
const original = JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8'))
const text = (name: string) => readFileSync(name, 'utf8')
function sandbox(run: (root: string) => void) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'alfagen-upgrade-test-'))
  try {
    run(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}
function expectIssue(run: () => unknown, reason: InstallIssue) {
  let failure
  try {
    run()
  } catch (e) {
    failure = e
  }
  assert(failure instanceof InstallProblem)
  assert.equal(failure.reason, reason)
}
function inspect(path: string, version: string) {
  assert.equal(JSON.parse(text(join(path, 'orca-plugin.json'))).version, version)
  const hash = createHash('sha256')
  function walk(dir: string) {
    for (const name of readdirSync(dir).sort()) {
      if (name === '.git') continue
      const file = join(dir, name)
      if (lstatSync(file).isDirectory()) walk(file)
      else hash.update(file.slice(path.length)).update(readFileSync(file))
    }
  }
  walk(path)
  return hash.digest('hex')
}
function files(root: string, version: string) {
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'orca-plugin.json'), JSON.stringify({ ...original, version }))
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'local-alfagen', version }))
  writeFileSync(join(root, '.gitignore'), 'certs/\n.orca/\n')
  for (const name of ['panel.html', 'panel.js', 'worker.ts', 'panel.css'])
    writeFileSync(join(root, 'src', name), 'fixture ' + version)
}
function commit(root: string) {
  git(root, 'add', '.')
  git(
    root,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.test',
    'commit',
    '--quiet',
    '-m',
    'Version'
  )
  return git(root, 'rev-parse', 'HEAD')
}
function sample(root: string, clone = false) {
  const path = join(root, 'Папка с пробелами')
  const remote = join(root, 'fixture')
  const notice = join(root, 'notice')
  const cert = join(path, 'certs', 'st-ca-root.pem')
  const settings = join(path, '.orca', 'types.txt')
  const file = join(path, 'src', 'panel.js')
  let head: string | undefined
  if (clone) {
    files(remote, current)
    git(remote, 'init', '--initial-branch=main', '--template=', '--quiet')
    head = commit(remote)
    cpSync(remote, path, { recursive: true })
    git(path, 'remote', 'add', 'origin', repository + '.git')
  } else files(path, current)
  for (const name of ['certs', '.orca']) mkdirSync(join(path, name))
  writeFileSync(cert, 'local certificate')
  writeFileSync(settings, 'local typings')
  files(remote, latest)
  const target: ReleaseTarget = {
    current,
    latest,
    tag,
    commit: clone ? commit(remote) : 'a'.repeat(40)
  }
  if (clone) git(remote, 'tag', tag)
  const base = { path, version: current, hash: inspect(path, current) }
  let installed = base
  let opened = 0,
    updates = 0,
    downloads = 0
  const host: Host = {
    installed: () => installed,
    inspect,
    open: () => {
      opened++
    },
    update: () => {
      updates++
      installed = { path, version: latest, hash: inspect(path, latest) }
    }
  }
  function retrieve(stage: string, release: ReleaseTarget) {
    downloads++
    if (!clone) {
      cpSync(remote, stage, { recursive: true })
      return
    }
    git(stage, 'init', '--quiet', '--template=')
    git(
      stage,
      '-c',
      'protocol.file.allow=always',
      'fetch',
      '--no-tags',
      '--quiet',
      remote,
      'refs/tags/' + tag + ':refs/tags/' + tag
    )
    checkoutRelease(stage, release)
  }
  const options = { host, notice, retrieve }
  const run = () => applyRelease(target, options)
  const calls = () => ({ opened, updates, downloads })
  function check(version: string) {
    assert.equal(installed.version, version)
    assert.equal(installed.hash, inspect(path, version))
    assert.equal(text(cert), 'local certificate')
    assert.equal(text(settings), 'local typings')
    assert.equal(text(file), 'fixture ' + version)
    assert(!existsSync(join(root, '.orca-alfagen-update.lock')))
    if (clone) assert.equal(cleanHead(path), version === current ? head : target.commit)
  }
  return {
    options,
    host,
    base,
    run,
    path,
    remote,
    cert,
    notice,
    target,
    check,
    calls,
    file,
    retrieve
  }
}

for (const clone of [true, false]) {
  const mode = clone ? 'Git checkout' : 'folder install'
  test(
    mode + ' installs a verified release, preserves certificates and reopens only after update',
    () =>
      sandbox((root) => {
        const f = sample(root, clone)
        f.run()
        f.check(latest)
        assert.deepEqual(f.calls(), { opened: 1, updates: 1, downloads: 1 })
        assert.equal(takeNotice(latest, f.notice), current)
        assert.equal(takeNotice(latest, f.notice), undefined)
        if (!clone) {
          const backup = readdirSync(root).find((item) => item.startsWith('.alfagen-update-'))
          assert(backup)
          assert.equal(inspect(join(root, backup, 'previous'), current), f.base.hash)
        }
      })
  )
  test(mode + ' restores the old files when Orca refuses permission', () =>
    sandbox((root) => {
      const f = sample(root, clone)
      f.host.update = () => {
        throw new InstallProblem('permissions')
      }
      expectIssue(f.run, 'permissions')
      f.check(current)
      assert.equal(f.calls().opened, 0)
      assert(!existsSync(f.notice))
      assert(!readdirSync(root).some((item) => item.startsWith('.alfagen-update-')))
    })
  )
  test(mode + ' preserves user edits and stops before downloading on a dirty source', () =>
    sandbox((root) => {
      const f = sample(root, clone)
      writeFileSync(f.file, 'user changes')
      expectIssue(f.run, 'modified')
      assert.equal(f.calls().downloads, 0)
      assert.equal(text(f.file), 'user changes')
    })
  )
}

test('do not install a changed tag, an unexpected origin or a different development branch', () =>
  sandbox((root) => {
    const f = sample(root, true)
    f.target.commit = '0'.repeat(40)
    expectIssue(f.run, 'changed')
    f.check(current)
    git(f.path, 'remote', 'set-url', 'origin', 'https://outside.test/foreign.git')
    expectIssue(f.run, 'source')
    git(f.path, 'remote', 'set-url', 'origin', repository)
    git(f.path, 'switch', '-c', 'feature')
    expectIssue(f.run, 'source')
    assert.equal(f.calls().updates, 0)
  }))

test('a late local edit, a linked certificate and a second process cannot overwrite the source', () =>
  sandbox((root) => {
    const f = sample(root)
    f.options.retrieve = (stage, requested) => {
      expectIssue(f.run, 'busy')
      f.retrieve(stage, requested)
      writeFileSync(f.file, 'concurrent change')
    }
    expectIssue(f.run, 'modified')
    assert.equal(text(f.file), 'concurrent change')
    writeFileSync(f.file, 'fixture ' + current)
    rmSync(f.cert)
    const other = join(root, 'other')
    writeFileSync(other, 'local certificate')
    symlinkSync(other, f.cert)
    f.options.retrieve = f.retrieve
    expectIssue(f.run, 'modified')
    assert.equal(f.calls().updates, 0)
    assert.equal(text(other), 'local certificate')
  }))

test('reject new capabilities, different projects, mismatched versions and wrong manifests', () =>
  sandbox((root) => {
    const f = sample(root)
    const manifest = join(f.remote, 'orca-plugin.json')
    const next = JSON.parse(text(manifest))
    for (const changes of [
      { capabilities: [...next.capabilities, { kind: 'storage:own' }] },
      { contributes: {} },
      { execution: 'other' }
    ]) {
      writeFileSync(manifest, JSON.stringify({ ...next, ...changes }))
      expectIssue(f.run, 'permissions')
    }
    for (const changes of [
      { id: 'other' },
      { repository: 'https://outside.test/' },
      { version: current },
      { main: 'src/other.ts' }
    ]) {
      writeFileSync(manifest, JSON.stringify({ ...next, ...changes }))
      expectIssue(f.run, 'invalid')
    }
    f.target.tag = 'v' + current
    f.target.latest = current
    expectIssue(f.run, 'invalid')
    assert.equal(f.calls().updates, 0)
    f.check(current)
  }))

test('a lost CLI response after a successful install does not restore stale source files', () =>
  sandbox((root) => {
    const f = sample(root)
    const update = f.host.update
    f.host.update = () => {
      update()
      throw new InstallProblem('host')
    }
    f.run()
    f.check(latest)
    assert.equal(f.calls().opened, 1)
  }))

test('a failure to reopen never rolls back a successful installation', () =>
  sandbox((root) => {
    const f = sample(root)
    f.host.open = () => {
      throw Error('window not available')
    }
    expectIssue(f.run, 'reopen')
    f.check(latest)
  }))

test('reject links, path traversal, submodules, certificate overrides and oversized trees', () => {
  const entry = (name: string, mode = '100644 blob', size = 1) =>
    mode + ' ' + 'a'.repeat(40) + '  ' + size + '\t' + name + '\0'
  const list = [
    'orca-plugin.json',
    'package.json',
    'src/worker.ts',
    'src/panel.html',
    'src/panel.js',
    'src/panel.css'
  ]
    .map((n) => entry(n))
    .join('')
  checkTree(list)
  for (const row of [
    entry('src/extra', '120000 blob'),
    entry('src/file', '100755 blob'),
    entry('src/mod', '160000 commit'),
    entry('src/../file'),
    entry('src/.git/config'),
    entry('src/Worker.ts'),
    entry('src/extra.js', '100644 blob', 30 * 1024 * 1024),
    entry('certs/st-ca-root.pem'),
    entry('/elsewhere')
  ])
    expectIssue(() => checkTree(list + row), 'invalid')
})

test('the helper receives a clean environment and never runs without a valid explicit target', () =>
  sandbox((root) => {
    const env = cleanEnvironment()
    assert(
      !(
        'NODE_OPTIONS' in env ||
        'GH_TOKEN' in env ||
        'GITHUB_TOKEN' in env ||
        'ORCA_PAIRING_CODE' in env
      )
    )
    const script = fileURLToPath(new URL('../src/installer.mjs', import.meta.url))
    const proc = spawnSync(process.execPath, [script], {
      env,
      cwd: root,
      encoding: 'utf8',
      timeout: 5000
    })
    assert.equal(proc.status, 10 + installFailures.indexOf('invalid'))
    assert.equal(proc.stdout + proc.stderr, '')
    const path = join(root, 'message')
    assert(writeNotice(path, current))
    assert(!writeNotice(path, '1.2.3'))
    utimesSync(path, 1, 1)
    assert.equal(takeNotice(latest, path), undefined)
  }))

test('recover a defunct updater lock without touching an unknown one', () =>
  sandbox((root) => {
    const f = sample(root)
    const path = join(root, '.orca-alfagen-update.lock')
    writeFileSync(path, 'other program')
    expectIssue(f.run, 'busy')
    assert.equal(text(path), 'other program')
    writeFileSync(path, 'alfagen 99999999')
    f.run()
    f.check(latest)
  }))

test('a concurrent edit during refusal is kept for the user to reconcile', () =>
  sandbox((root) => {
    const f = sample(root)
    f.host.update = () => {
      writeFileSync(f.file, 'a concurrent edit')
      throw new InstallProblem('host')
    }
    expectIssue(f.run, 'recovery')
    assert.equal(text(f.file), 'a concurrent edit')
    assert.equal(f.calls().opened, 0)
    assert(!existsSync(f.notice))
    const backup = readdirSync(root).find((item) => item.startsWith('.alfagen-update-'))
    assert(backup)
    assert.equal(inspect(join(root, backup, 'previous'), current), f.base.hash)
  }))
