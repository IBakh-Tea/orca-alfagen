import type { OrcaWorkerApi } from 'orca/worker'
import { randomBytes } from 'node:crypto'
import { accessSync, constants, mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { ClientError } from './api.ts'
import { prepareCommand, requireLocalProject } from './commands.ts'
import { verifyRoot } from './projects.ts'
import { redact } from './redact.mjs'
import type { Project, Command, CommandResult } from './protocol.ts'

export type ServerChild = { group: number; port?: number }
export type Execute = (
  project: Project,
  plan: Command,
  key: string,
  signal: AbortSignal,
  onServer?: (process: ServerChild) => void
) => Promise<CommandResult>
const limit = 90000
const grace = 12000
const helper = fileURLToPath(new URL('./runner.mjs', import.meta.url))
const executable = () => {
  for (const candidate of [
    '/opt/homebrew/bin/node',
    '/usr/local/bin/node',
    '/usr/bin/node',
    process.execPath
  ]) {
    if (basename(candidate) !== 'node') continue
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {}
  }
  return 'node'
}
function quote(value: string) {
  if (/[\x00-\x1f\x7f]/.test(value)) throw new ClientError('Недопустимый путь к программе запуска.')
  return "'" + value.replaceAll("'", "'\\''") + "'"
}

export function readFrame(
  lines: string[],
  marker: string,
  project: Project,
  command: string,
  key: string
): CommandResult | undefined {
  const match = new RegExp('^' + marker + ':end:(-|[0-9]{1,3}):([0-3]):([0-9]{1,8})$')
  const end = lines.findIndex((line) => match.test(line.trim()))
  if (end < 0) return
  const start = lines.lastIndexOf(marker + ':out', end)
  if (start < 0) throw new ClientError('Orca вернула неполный результат. Повторите проверку.')
  const [, exit, flags, duration] = lines[end].trim().match(match)!
  const timedOut = (Number(flags) & 1) !== 0
  const output = redact(lines.slice(start + 1, end).join('\n'), project.path, homedir(), key)
  return {
    command,
    exitCode: timedOut || exit === '-' ? null : Number(exit),
    timedOut,
    output: output.slice(-12000),
    truncated: (Number(flags) & 2) !== 0 || output.length > 12000,
    durationMs: Number(duration)
  }
}

// A ticket is readable by this user only. Removing its directory also cancels the
// runner if the host closes the tab late. The ticket never contains the credential.
export function terminal(orca: OrcaWorkerApi, check: (project: Project) => Promise<Project>): Execute {
  return async (project, plan, key, signal, onServer) => {
    signal.throwIfAborted()
    const { command } = prepareCommand(plan.command, key)
    const actual = await check(project)
    verifyRoot(actual)
    requireLocalProject(actual, plan)
    signal.throwIfAborted()
    const marker = randomBytes(12).toString('hex')
    let dir = ''
    let terminalId = ''
    let result: CommandResult | undefined
    try {
      const now = Date.now()
      dir = mkdtempSync(join(tmpdir(), 'alfagen-check-'))
      const job = {
        marker,
        argv: command.split(' '),
        path: actual.path,
        identity: actual.identity,
        ...(onServer ? { discoverPort: true } : {}),
        deadline: now + grace,
        limit
      }
      writeFileSync(join(dir, 'request.json'), JSON.stringify(job), { flag: 'wx', mode: 0o600 })
      const start = ['/usr/bin/env', '-u', 'NODE_OPTIONS', '-u', 'NODE_PATH', executable(), helper, dir]
        .map(quote)
        .join(' ')
      const opened = await orca.host.call('terminal.create', {
        workspaceId: actual.workspace,
        title: 'AlfaGen · ' + job.argv[0],
        command: start
      })
      if (typeof opened?.terminalId !== 'string' || !opened.terminalId) throw new Error()
      terminalId = opened.terminalId
      let running = false
      let nextCheck = now + 2500
      while (Date.now() - now < limit + grace + 3500) {
        signal.throwIfAborted()
        if (Date.now() >= nextCheck) {
          await check(actual)
          nextCheck = Date.now() + 2500
        }
        let lines: string[]
        try {
          const response = await orca.host.call('terminal.read', { terminalId, maxLines: 1200 })
          lines = response.lines.map((line) => line.replace(/\r$/, ''))
        } catch (error) {
          const failure = error as { code?: string; retryAfterMs?: number }
          if (failure.code === 'rate_limited') {
            await delay(Math.min(3000, Math.max(500, failure.retryAfterMs || 1000)), undefined, {
              signal
            })
            continue
          }
          if (Date.now() - now > 2200) throw error
          lines = []
        }
        if (onServer) {
          const announced = new RegExp('^' + marker + ':server:([1-9][0-9]{0,8}):([0-9]{1,5})$')
          for (const line of lines) {
            const m = announced.exec(line.trim())
            if (m) onServer({ group: Number(m[1]), port: Number(m[2]) || undefined })
          }
        }
        result = readFrame(lines, marker, actual, command, key)
        if (result) {
          await check(actual)
          signal.throwIfAborted()
          return result
        }
        running ||= lines.some((line) => line.trim() === marker + ':run')
        if (!running && Date.now() - now > grace)
          throw new ClientError(
            'Не запустилась проверка. Нужен Node.js 18+ в локальном терминале и доступ к папке.'
          )
        await delay(running ? 550 : 300, undefined, { signal })
      }
      throw new ClientError('Orca не вернула код завершения. Проверка остановлена.')
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof ClientError) throw error
      throw new ClientError(
        'Не удалось запустить или прочитать отдельный терминал Orca. Проверьте права плагина и повторите попытку.'
      )
    } finally {
      if (dir) {
        try {
          unlinkSync(join(dir, 'request.json'))
        } catch {}
        try {
          rmdirSync(dir)
        } catch {}
      }
      // Never use the active terminal, a model-provided id, or a terminal from a list.
      if (terminalId) {
        try {
          const closed = await orca.host.call('terminal.close', { terminalId })
          if (!closed.closed && result) result.closeFailed = true
        } catch {
          if (result) result.closeFailed = true
        }
      }
    }
  }
}
