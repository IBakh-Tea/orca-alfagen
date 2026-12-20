import { execFile } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { GITHUB_REPO, stableVersion, versionDifference } from './protocol.ts'
import type { UpdateIssue, UpdateReport } from './protocol.ts'
import { pluginVersion } from './version.ts'
import { ghPaths } from './install-shared.ts'

export type ReleaseReader = () => Promise<unknown>
export class CheckError extends Error {
  reason: UpdateIssue
  constructor(reason: UpdateIssue) {
    super('GitHub release check failed')
    this.reason = reason
  }
}

// Never run a gh found in the selected workspace or an arbitrary PATH.
// Authentication stays with the user's signed-in GitHub CLI.
export function executable(path: string) {
  try {
    accessSync(path, constants.X_OK)
    return statSync(path).isFile()
  } catch {
    return false
  }
}

export function githubRequest(available = executable, tag?: string) {
  if (tag !== undefined && !stableVersion(tag)) throw new CheckError('format')
  const file = ghPaths.find(available)
  if (!file) throw new CheckError('cli')
  return {
    file,
    args: [
      'api',
      '--hostname',
      'github.com',
      '--method',
      'GET',
      'repos/' + GITHUB_REPO + (tag ? '/commits/' + tag : '/releases/latest'),
      '--jq',
      tag ? '{sha}' : '{tag_name,draft,prerelease}'
    ],
    options: {
      shell: false,
      cwd: '/',
      timeout: 8000,
      killSignal: 'SIGKILL' as const,
      maxBuffer: 8192,
      encoding: 'utf8' as const,
      env: {
        HOME: homedir(),
        PATH: '/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin',
        LANG: 'en_US.UTF-8',
        GH_PROMPT_DISABLED: '1',
        GH_NO_UPDATE_NOTIFIER: '1',
        GH_NO_EXTENSION_UPDATE_NOTIFIER: '1'
      }
    }
  }
}

// Don't return or log CLI messages, which may contain private account details.
export function githubIssue(code: string | number | null | undefined, stderr: string): UpdateIssue {
  if (code === 'ENOENT' || code === 'EACCES') return 'cli'
  if (/rate limit|HTTP 429/i.test(stderr)) return 'limit'
  if (code === 4 || /gh auth login|authentication|HTTP 40[134]/i.test(stderr)) return 'access'
  return 'network'
}

async function githubMetadata(tag?: string): Promise<unknown> {
  const { file, args, options } = githubRequest(executable, tag)
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, options, (error, stdout, stderr) => {
      if (error) {
        reject(new CheckError(githubIssue(error.code, stderr)))
        return
      }
      try {
        resolve(JSON.parse(stdout))
      } catch {
        reject(new CheckError('format'))
      }
    })
    child.stdin?.end()
  })
}

export const readGitHubRelease: ReleaseReader = () => githubMetadata()
export async function readGitHubCommit(tag: string) {
  const payload = (await githubMetadata(tag)) as { sha?: unknown }
  if (typeof payload?.sha !== 'string' || !/^[a-f0-9]{40}$/.test(payload.sha))
    throw new CheckError('format')
  return payload.sha
}

export function compareRelease(current: string, payload: unknown): UpdateReport {
  const { tag_name: tag, draft, prerelease } = (payload || {}) as Record<string, unknown>
  const latest = stableVersion(tag)
  if (
    typeof tag !== 'string' ||
    !latest ||
    draft !== false ||
    prerelease !== false ||
    stableVersion(current) !== current
  )
    return { current, status: 'unavailable', reason: 'format' }
  const diff = versionDifference(current, latest)
  return { current, status: diff > 0 ? 'available' : diff < 0 ? 'ahead' : 'current', tag, latest }
}

// Startup requests from simultaneously opened panels can share a read.
// Do not poll, cache failures, download assets or change the installation.
export function updateChecker(read: ReleaseReader = readGitHubRelease) {
  let pending: Promise<UpdateReport> | undefined
  return () => {
    pending ??= Promise.resolve()
      .then(read)
      .then((reply) => compareRelease(pluginVersion, reply))
      .catch((e): UpdateReport => ({
        current: pluginVersion,
        status: 'unavailable',
        reason: e instanceof CheckError ? e.reason : 'network'
      }))
      .finally(() => {
        pending = undefined
      })
    return pending
  }
}
