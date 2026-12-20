import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  realpathSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import {
  cleanEnvironment,
  InstallProblem,
  insist,
  noticePath,
  orcaCLI,
  pluginKey,
  writeNotice
} from './install-shared.ts'
import {
  advance,
  cleanHead,
  download,
  git,
  preserveLocal,
  repository,
  validatePackage
} from './install-package.ts'
import type { ReleaseTarget } from './protocol.ts'
import { stableVersion, versionDifference } from './protocol.ts'

type Installed = { path: string; version: string; hash: string }
export type Host = {
  installed: () => Installed
  inspect: (root: string, version: string) => string
  update: () => void
  open: () => void
}
type Info = {
  pluginKey: string
  status: string
  version: string
  isDev: boolean
  needsReconsent: boolean
  repository: string
  source: { kind: string; reference: string; contentHash: string }
}

function orca(args: string[]) {
  const local = args[0] === 'inspect' ? [] : ['--environment', 'local']
  const result = spawnSync(orcaCLI, ['plugin', ...args, ...local, '--json'], {
    env: cleanEnvironment(),
    cwd: homedir(),
    encoding: 'utf8',
    shell: false,
    timeout: 15_000,
    killSignal: 'SIGKILL',
    maxBuffer: 2 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let data
  try {
    data = JSON.parse(result.stdout)
  } catch {
    throw new InstallProblem('host')
  }
  if (['approval_required', 'approval_stale'].includes(data?.error?.code))
    throw new InstallProblem('permissions')
  insist(result.status === 0 && data?.ok && data.result, 'host')
  return data.result
}

export const localOrca: Host = {
  installed() {
    const plugin = orca(['list']).plugins.find((p: Info) => p.pluginKey === pluginKey) as
      Info | undefined
    insist(
      plugin &&
        !plugin.isDev &&
        !plugin.needsReconsent &&
        plugin.repository === repository &&
        plugin.source?.kind === 'local-path' &&
        ['idle', 'running'].includes(plugin.status),
      'source'
    )
    return {
      path: plugin.source.reference,
      version: plugin.version,
      hash: plugin.source.contentHash
    }
  },
  inspect(root, version) {
    const info = orca(['inspect', root])
    insist(
      info.valid &&
        info.plugin?.pluginKey === pluginKey &&
        info.plugin.version === version &&
        /^[a-f0-9]{64}$/.test(info.contentHash),
      'invalid'
    )
    return info.contentHash
  },
  update() {
    orca(['update', pluginKey])
  },
  open() {
    orca(['open', pluginKey, '--panel', 'alfagen'])
  }
}

function same(a: Installed, b: Installed) {
  return a.path === b.path && a.version === b.version && a.hash === b.hash
}
function lockSource(parent: string) {
  const path = join(parent, '.orca-alfagen-update.lock')
  // A killed helper can leave its lock behind. Never delete an active
  // lock, a symlink, somebody else's file or a file we don't recognize.
  if (existsSync(path)) {
    const info = lstatSync(path)
    insist(
      info.isFile() && info.nlink === 1 && info.uid === process.getuid?.() && info.size < 32,
      'busy'
    )
    const value = readFileSync(path, 'utf8')
    insist(/^alfagen [1-9]\d{0,8}$/.test(value), 'busy')
    const pid = Number(value.slice(8))
    try {
      process.kill(pid, 0)
      throw new InstallProblem('busy')
    } catch (e) {
      insist((e as NodeJS.ErrnoException).code === 'ESRCH', 'busy')
    }
    insist(lstatSync(path).ino === info.ino, 'busy')
    unlinkSync(path)
  }
  let ino: number
  try {
    const fd = openSync(path, 'wx', 0o600)
    try {
      writeFileSync(fd, 'alfagen ' + process.pid)
      ino = lstatSync(path).ino
    } finally {
      closeSync(fd)
    }
  } catch {
    throw new InstallProblem('busy')
  }
  return () => {
    try {
      if (lstatSync(path).ino === ino) unlinkSync(path)
    } catch {}
  }
}

type InstallOptions = {
  host?: Host
  retrieve?: typeof download
  notice?: string
}

// Only the CLI supplies the location. The plugin cannot install into the
// selected project, an arbitrary directory from IPC or another Orca host.
export function applyRelease(target: ReleaseTarget, options: InstallOptions = {}) {
  const { host = localOrca, retrieve = download, notice = noticePath(target.latest) } = options
  const { current, commit, latest, tag } = target
  insist(
    stableVersion(tag) === latest &&
      stableVersion(current) === current &&
      /^[a-f0-9]{40}$/.test(commit) &&
      versionDifference(current, latest) > 0,
    'invalid'
  )
  const before = host.installed()
  insist(
    before.version === current && isAbsolute(before.path) && lstatSync(before.path).isDirectory(),
    'source'
  )
  const root = realpathSync(before.path)
  const parent = dirname(root)
  insist(root !== parent && root !== homedir() && !homedir().startsWith(root + '/'), 'source')
  const unlock = lockSource(parent)
  let work: string | undefined
  let wroteNotice = false
  try {
    const old = cleanHead(root)
    const sourceVersion = old === commit ? latest : current
    const base = host.inspect(root, sourceVersion)
    insist(base === before.hash || old === commit, 'modified')
    work = mkdtempSync(join(parent, '.alfagen-update-'))
    const stage = join(work, 'candidate'),
      backup = join(work, 'previous')
    mkdirSync(stage, { mode: 0o700 })
    retrieve(stage, target)
    validatePackage(root, stage, target)
    preserveLocal(root, stage)
    const expected = host.inspect(stage, latest)
    if (!old) {
      // Only remove the Git metadata from our own fresh download.
      rmSync(join(stage, '.git'), { recursive: true, force: true })
      chmodSync(stage, lstatSync(root).mode & 0o777)
    }
    insist(
      same(before, host.installed()) &&
        cleanHead(root) === old &&
        host.inspect(root, sourceVersion) === base,
      'modified'
    )
    let committed = false
    try {
      if (old) {
        if (old !== commit) advance(root, stage, old, commit)
        insist(cleanHead(root) === commit, 'modified')
      } else {
        renameSync(root, backup)
        renameSync(stage, root)
      }
      insist(host.inspect(root, latest) === expected, 'modified')
      insist(same(before, host.installed()), 'changed')
      wroteNotice = writeNotice(notice, current)
      // No automatic approval. The caller may disappear here, so all checks,
      // recovery and reopening are performed by this independent helper.
      let updateError: unknown
      try {
        host.update()
      } catch (e) {
        updateError = e
      }
      let after: Installed
      try {
        after = host.installed()
      } catch {
        throw new InstallProblem('recovery')
      }
      if (same(after, before)) throw updateError || new InstallProblem('host')
      insist(
        after.version === latest && after.path === before.path && after.hash === expected,
        'recovery'
      )
      committed = true
      try {
        host.open()
      } catch {
        throw new InstallProblem('reopen')
      }
    } catch (error) {
      if (committed) throw error
      if (wroteNotice)
        try {
          unlinkSync(notice)
        } catch {}
      try {
        // Never reverse an update which the host might already have accepted.
        insist(same(before, host.installed()), 'recovery')
        if (old && old !== commit && cleanHead(root) === commit) {
          insist(host.inspect(root, latest) === expected, 'recovery')
          git(root, 'reset', '--keep', old)
        } else if (!old && existsSync(backup)) {
          if (existsSync(root)) {
            insist(host.inspect(root, latest) === expected, 'recovery')
            renameSync(root, stage)
          }
          renameSync(backup, root)
        }
        insist(host.inspect(root, sourceVersion) === base, 'recovery')
      } catch {
        throw new InstallProblem('recovery')
      }
      throw error
    }
  } finally {
    try {
      // A folder installation keeps the previous copy, including local CAs.
      // Never delete a user's original directory even on a partial failure.
      if (work && !existsSync(join(work, 'previous')))
        rmSync(work, { recursive: true, force: true })
    } finally {
      unlock()
    }
  }
}
