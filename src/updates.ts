import { execFile } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { GITHUB_REPO, stableVersion } from './protocol.ts'
import type { UpdateIssue, UpdateReport } from './protocol.ts'
import { pluginVersion } from './version.ts'

export type ReleaseReader = () => Promise<unknown>
class CheckError extends Error {
  reason: UpdateIssue
  constructor(reason: UpdateIssue) {
    super('GitHub release check failed')
    this.reason = reason
  }
}

// Never run a gh found in the selected workspace or an arbitrary PATH.
// Authentication stays with the user's signed-in GitHub CLI.
const executables = [
  '/opt/homebrew/bin/gh',
  '/usr/local/bin/gh',
  '/usr/bin/gh',
  '/opt/local/bin/gh'
]
function executable(path: string) {
  try {
    accessSync(path, constants.X_OK)
    return statSync(path).isFile()
  } catch {
    return false
  }
}

export function githubRequest(available = executable) {
  const file = executables.find(available)
  if (!file) throw new CheckError('cli')
  return {
    file,
    args: [
      'api',
      '--hostname',
      'github.com',
      '--method',
      'GET',
      'repos/' + GITHUB_REPO + '/releases/latest',
      '--jq',
      '{tag_name,draft,prerelease}'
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

export const readGitHubRelease: ReleaseReader = async () => {
  const { file, args, options } = githubRequest()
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
  const installed = current.split('.').map(Number)
  const proposed = latest.split('.').map(Number)
  const diff = proposed.map((v, i) => v - installed[i]).find((v) => v !== 0) || 0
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
