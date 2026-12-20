import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { installedManifest } from './version.ts'
import { GITHUB_REPO, stableVersion } from './protocol.ts'
import type { ReleaseTarget } from './protocol.ts'
import { cleanEnvironment, gitCLI, ghPaths, InstallProblem, insist } from './install-shared.ts'

export const repository = 'https://github.com/' + GITHUB_REPO
const tracked =
  /^(?:\.gitignore|\.gitattributes|README\.md|package\.json|orca-plugin\.json|tsconfig\.json|(?:src|scripts|ui|skills|vendor|test)(?:\/[a-zA-Z0-9_][a-zA-Z0-9_.-]*)+)$/
const local = ['certs', '.orca', '.DS_Store']

export function git(root: string, ...args: string[]) {
  try {
    return execFileSync(
      gitCLI,
      [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'protocol.allow=never',
        '-c',
        'gc.auto=0',
        '-c',
        'maintenance.auto=false',
        ...args
      ],
      {
        cwd: root,
        encoding: 'utf8',
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 512 * 1024,
        timeout: args.includes('fetch') ? 30_000 : 8000,
        killSignal: 'SIGKILL',
        env: {
          ...cleanEnvironment(),
          GIT_TERMINAL_PROMPT: '0',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_NO_REPLACE_OBJECTS: '1',
          GIT_LFS_SKIP_SMUDGE: '1'
        }
      }
    ).trimEnd()
  } catch (e) {
    throw new InstallProblem((e as NodeJS.ErrnoException).code === 'ENOENT' ? 'tools' : 'modified')
  }
}

// Check the tree before Git has permission to write any release files. No
// submodules, links, executable files, local certificates or hidden paths.
export function checkTree(list: string) {
  const rows = list.split('\0')
  insist(rows.pop() === '' && rows.length > 0 && rows.length <= 1024, 'invalid')
  let total = 0
  const files = new Set<string>()
  for (const row of rows) {
    const fields = /^100644 blob [a-f0-9]{40} +(\d+)\t([^\n\r\t]+)$/.exec(row)
    insist(fields && tracked.test(fields[2]), 'invalid')
    const name = fields[2].toLowerCase()
    insist(!files.has(name) && !name.endsWith('.'), 'invalid')
    files.add(name)
    total += Number(fields[1])
    insist(total <= 24 * 1024 * 1024, 'invalid')
  }
  for (const file of [
    'orca-plugin.json',
    'package.json',
    'src/worker.ts',
    'src/panel.html',
    'src/panel.js',
    'src/panel.css'
  ])
    insist(files.has(file), 'invalid')
}

export function checkoutRelease(root: string, target: ReleaseTarget) {
  insist(
    stableVersion(target.tag) === target.latest && /^[a-f0-9]{40}$/.test(target.commit),
    'invalid'
  )
  const actual = git(root, 'rev-parse', '--verify', 'refs/tags/' + target.tag + '^{commit}')
  insist(actual === target.commit, 'changed')
  checkTree(git(root, 'ls-tree', '-rlz', actual))
  git(root, 'checkout', '--quiet', '--detach', actual)
}

// The network operation only runs in an empty repository. Git never reads
// credentials or remote URLs from the user's project or the plugin source.
export function download(root: string, target: ReleaseTarget) {
  const gh = ghPaths.find((path) => existsSync(path))
  insist(gh && stableVersion(target.tag) && stableVersion(target.tag) === target.latest, 'tools')
  git(root, 'init', '--quiet', '--template=', '--initial-branch=main')
  const tag = 'refs/tags/' + target.tag
  try {
    git(
      root,
      '-c',
      'protocol.https.allow=always',
      '-c',
      'http.followRedirects=false',
      '-c',
      'credential.helper=',
      '-c',
      'credential.helper=' + gh + ' auth git-credential',
      'fetch',
      '--quiet',
      '--no-tags',
      '--no-recurse-submodules',
      repository + '.git',
      tag + ':' + tag
    )
  } catch {
    throw new InstallProblem('network')
  }
  checkoutRelease(root, target)
}

function json(root: string, name: string) {
  const file = join(root, name)
  insist(lstatSync(file).isFile() && lstatSync(file).size <= 65536, 'invalid')
  return JSON.parse(readFileSync(file, 'utf8'))
}

export function validatePackage(source: string, stage: string, target: ReleaseTarget) {
  try {
    const original = json(source, 'orca-plugin.json')
    const next = json(stage, 'orca-plugin.json')
    const pkg = json(stage, 'package.json')
    insist(
      original.id === 'alfagen' &&
        original.repository === repository &&
        (original.version === target.current || original.version === target.latest),
      'source'
    )
    insist(
      next.id === 'alfagen' &&
        next.name === 'AlfaGen' &&
        next.repository === repository &&
        next.main === 'src/worker.ts' &&
        pkg.name === 'local-alfagen' &&
        next.version === target.latest &&
        pkg.version === target.latest,
      'invalid'
    )
    // New grants or contributions need a separate review outside this flow.
    insist(
      next.execution === 'trusted-worker' &&
        next.pluginApi === 1 &&
        next.manifestVersion === 2 &&
        isDeepStrictEqual(installedManifest.capabilities, next.capabilities) &&
        isDeepStrictEqual(installedManifest.contributes, next.contributes) &&
        isDeepStrictEqual(original.capabilities, next.capabilities) &&
        isDeepStrictEqual(original.contributes, next.contributes),
      'permissions'
    )
  } catch (e) {
    if (e instanceof InstallProblem) throw e
    throw new InstallProblem('invalid')
  }
}

export function preserveLocal(source: string, stage: string) {
  let total = 0,
    files = 0
  function visit(path: string, depth = 0) {
    const file = lstatSync(path)
    insist(depth < 12 && ++files <= 1024, 'modified')
    if (file.isDirectory()) for (const item of readdirSync(path)) visit(join(path, item), depth + 1)
    else {
      insist(file.isFile() && file.nlink === 1, 'modified')
      total += file.size
      insist(total <= 16 * 1024 * 1024, 'modified')
    }
  }
  for (const name of readdirSync(source)) {
    if (name === '.git') continue
    if (!local.includes(name)) {
      insist(
        tracked.test(name) || ['src', 'ui', 'test', 'skills', 'vendor', 'scripts'].includes(name),
        'modified'
      )
      continue
    }
    const path = join(source, name)
    visit(path)
    cpSync(path, join(stage, name), { recursive: true, force: false, errorOnExist: true })
  }
}

// Refuse linked worktrees, a different origin, a development branch or
// any edits. Nothing in this workflow performs a forced checkout or reset.
export function cleanHead(root: string): string | undefined {
  const meta = join(root, '.git')
  if (!existsSync(meta)) return
  insist(lstatSync(meta).isDirectory() && lstatSync(join(meta, 'config')).isFile(), 'source')
  const config = git(
    root,
    'config',
    '--file',
    join(meta, 'config'),
    '--no-includes',
    '--name-only',
    '--list'
  )
  insist(
    !/^(?:include(?:if)?\.|core\.(?:worktree|sshcommand)|url\.|filter\.|extensions\.)/im.test(
      config
    ),
    'source'
  )
  insist(
    realpathSync(git(root, 'rev-parse', '--show-toplevel')) === root &&
      git(root, 'branch', '--show-current') === 'main' &&
      [repository, repository + '.git'].includes(git(root, 'remote', 'get-url', 'origin')),
    'source'
  )
  const changes = git(
    root,
    'status',
    '--porcelain=v1',
    '--untracked-files=all',
    '--ignored=matching',
    '-z'
  )
  insist(
    changes.split('\0').every((s) => !s || /^!! (certs\/|\.orca\/|\.DS_Store)$/.test(s)),
    'modified'
  )
  for (const name of [
    'index.lock',
    'MERGE_HEAD',
    'CHERRY_PICK_HEAD',
    'REVERT_HEAD',
    'rebase-apply',
    'rebase-merge',
    'BISECT_LOG'
  ])
    insist(!existsSync(join(meta, name)), 'modified')
  return git(root, 'rev-parse', '--verify', 'HEAD')
}

export function advance(root: string, stage: string, old: string, commit: string) {
  git(
    root,
    '-c',
    'protocol.file.allow=always',
    'fetch',
    '--quiet',
    '--no-tags',
    '--no-write-fetch-head',
    '--no-recurse-submodules',
    stage,
    commit
  )
  git(root, 'merge-base', '--is-ancestor', old, commit)
  insist(cleanHead(root) === old, 'modified')
  git(root, 'merge', '--quiet', '--ff-only', '--no-edit', '--no-overwrite-ignore', commit)
}
