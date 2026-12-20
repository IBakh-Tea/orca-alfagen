import { homedir, tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { lstatSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { stableVersion } from './protocol.ts'
import type { InstallIssue } from './protocol.ts'

export const pluginKey = 'local.alfagen'
export const orcaCLI = '/Applications/Orca.app/Contents/Resources/bin/orca'
export const gitCLI = '/usr/bin/git'
export const ghPaths = [
  '/opt/homebrew/bin/gh',
  '/usr/local/bin/gh',
  '/usr/bin/gh',
  '/opt/local/bin/gh'
]
export class InstallProblem extends Error {
  reason: InstallIssue
  constructor(reason: InstallIssue) {
    super('AlfaGen update')
    this.reason = reason
  }
}

export function insist(value: unknown, reason: InstallIssue): asserts value {
  if (!value) throw new InstallProblem(reason)
}

// No inherited GIT_*, ORCA_*, NODE_OPTIONS, agent keys or shell settings.
export function cleanEnvironment() {
  return {
    HOME: homedir(),
    USER: userInfo().username,
    TMPDIR: tmpdir(),
    PATH: '/usr/bin:/bin:/usr/sbin:/opt/homebrew/bin:/usr/local/bin',
    LANG: 'en_US.UTF-8',
    GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
    GH_NO_EXTENSION_UPDATE_NOTIFIER: '1'
  }
}

// On a successful update Orca replaces the calling worker. Only the matching
// new version reads this short-lived notice. It never authorizes an action.
export function noticePath(version: string) {
  return join(tmpdir(), 'orca-alfagen-' + userInfo().uid + '-' + version + '.json')
}
export function writeNotice(path: string, from: string) {
  try {
    writeFileSync(path, JSON.stringify({ from }), { flag: 'wx', mode: 0o600 })
    return true
  } catch {
    return false
  }
}
export function takeNotice(current: string, path = noticePath(current)): string | undefined {
  try {
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.uid !== userInfo().uid || stat.nlink !== 1 || stat.size > 128) return
    // macOS exposes sub-millisecond mtime while Date.now() is truncated.
    const age = Date.now() - Math.floor(stat.mtimeMs)
    const raw = readFileSync(path, 'utf8')
    unlinkSync(path)
    if (age < 0 || age > 300_000) return
    const { from } = JSON.parse(raw)
    if (typeof from === 'string' && stableVersion(from) === from && from !== current) return from
  } catch {}
}
