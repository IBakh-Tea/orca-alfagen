import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { installFailures, stableVersion } from './protocol.ts'
import type {
  InstallIssue,
  InstallPreview,
  InstallResult,
  ReleaseTarget,
  UpdateReport
} from './protocol.ts'
import { CheckError, executable, readGitHubCommit } from './updates.ts'
import { cleanEnvironment, gitCLI, insist, InstallProblem, orcaCLI } from './install-shared.ts'

export type Installer = {
  commit: (tag: string) => Promise<string>
  apply: (target: ReleaseTarget) => Promise<void>
}

const nodePaths = [
  '/opt/homebrew/bin/node',
  '/usr/local/bin/node',
  '/usr/bin/node',
  '/opt/local/bin/node'
]
const script = fileURLToPath(new URL('./installer.mjs', import.meta.url))

// This process must survive the old worker being stopped by Orca. It only
// runs the helper shipped with the *currently installed* trusted version.
export function launchInstaller(target: ReleaseTarget): Promise<void> {
  const node = nodePaths.find(executable)
  insist(node && executable(gitCLI) && executable(orcaCLI), 'tools')
  return new Promise((resolve, reject) => {
    const child = spawn(node, [script, '--confirmed', target.current, target.tag, target.commit], {
      env: cleanEnvironment(),
      cwd: '/',
      shell: false,
      detached: true,
      stdio: 'ignore'
    })
    child.once('error', () => reject(new InstallProblem('tools')))
    child.once('exit', (code) => {
      if (code === 0) resolve()
      else reject(new InstallProblem(installFailures[(code ?? 0) - 10] || 'host'))
    })
    child.unref()
  })
}

function issue(error: unknown): { ok: false; reason: InstallIssue } {
  if (error instanceof InstallProblem) return { ok: false, reason: error.reason }
  if (error instanceof CheckError) {
    if (error.reason === 'access') return { ok: false, reason: 'access' }
    if (error.reason === 'cli') return { ok: false, reason: 'tools' }
    if (error.reason === 'format') return { ok: false, reason: 'invalid' }
  }
  return { ok: false, reason: 'network' }
}

const lifetime = 5 * 60_000
export function installService(
  check: () => Promise<UpdateReport>,
  installer: Installer = { commit: readGitHubCommit, apply: launchInstaller },
  now = Date.now
) {
  type Ticket = { preview: InstallPreview; expires: number }
  const tickets = new Map<string, Ticket>()
  let active = false
  async function resolve(tag: string) {
    insist(stableVersion(tag), 'changed')
    const result = await check()
    if (result.status === 'unavailable') throw new CheckError(result.reason)
    insist(result.status === 'available' && result.tag === tag, 'changed')
    const commit = await installer.commit(tag)
    insist(typeof commit === 'string' && /^[a-f0-9]{40}$/.test(commit), 'invalid')
    return { current: result.current, latest: result.latest, tag, commit }
  }
  return {
    invalidate(panel: string) {
      tickets.delete(panel)
    },
    async review(
      panel: string,
      tag: string,
      signal: AbortSignal
    ): Promise<InstallResult<InstallPreview>> {
      try {
        insist(!active, 'busy')
        tickets.delete(panel)
        for (const [key, value] of tickets) if (now() >= value.expires) tickets.delete(key)
        const target = await resolve(tag)
        insist(!active && !signal.aborted, 'expired')
        const preview = { ...target, id: randomUUID() }
        tickets.set(panel, { preview, expires: now() + lifetime })
        return { ok: true, data: { ...preview } }
      } catch (e) {
        return issue(e)
      }
    },
    cancel(panel: string, id: string) {
      if (tickets.get(panel)?.preview.id === id) tickets.delete(panel)
    },
    async install(
      panel: string,
      input: { id: string; approved: true },
      signal: AbortSignal
    ): Promise<InstallResult<null>> {
      if (active) return { ok: false, reason: 'busy' }
      const ticket = tickets.get(panel)
      tickets.delete(panel)
      if (
        !ticket ||
        input?.approved !== true ||
        input?.id !== ticket.preview.id ||
        signal.aborted ||
        now() >= ticket.expires
      )
        return { ok: false, reason: 'expired' }
      active = true
      tickets.clear()
      try {
        // Never take a URL, a folder, a command or a replacement SHA from the frame.
        const { preview } = ticket
        const fresh = await resolve(preview.tag)
        insist(
          fresh.commit === preview.commit &&
            fresh.current === preview.current &&
            fresh.latest === preview.latest,
          'changed'
        )
        insist(!signal.aborted && now() < ticket.expires, 'expired')
        await installer.apply(fresh)
        return { ok: true, data: null }
      } catch (e) {
        return issue(e)
      } finally {
        active = false
      }
    }
  }
}
