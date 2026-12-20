import { ClientError } from './api.ts'
import { Files, checkText, fingerprint } from './files.ts'
import { filePath } from './projects.ts'
import { redact } from './redact.mjs'
import { homedir } from 'node:os'
import type { Project, WebConfig } from './protocol.ts'
import { connect } from 'node:net'
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { prepareCommand } from './commands.ts'

export function cleanWeb(value: string, project: Project, key: string, count = 450) {
  return redact(value, project.path, homedir(), key)
    .replace(/(?:https?:\/\/|wss?:\/\/|file:\/\/)[^\s"'<>]+/gi, '[адрес]')
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/gi, '[почта]')
    .replace(/\b(?:[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}|[a-z0-9+/_-]{40,}={0,2})\b/gi, '[скрыто]')
    .replace(
      /\b(?:cookie|set-cookie|authorization|bearer|session[_-]?id|password|passcode|secret|access[_-]?token|jwt|api[_-]?key)\b\s*[:=]\s*.+/gi,
      '[скрыто]'
    )
    .trim()
    .slice(0, count)
}

function cleanField(value: unknown, max: number, key: string) {
  if (
    typeof value !== 'string' ||
    value.length > max ||
    /[\r\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)
  )
    throw new ClientError('Проверьте параметры браузера.')
  checkText(value, key)
  return value.trim()
}
export function localTarget(value: unknown, key: string): string {
  const bad = () =>
    new ClientError(
      'Укажите HTML-файл в проекте или http://localhost:порт/путь без ключей и параметров.'
    )
  const target = cleanField(value, 400, key)
  if (!target || /[\n\t\\?]/.test(target)) throw bad()
  if (!target.includes(':')) {
    if (!/\.html?$/i.test(target) || /[%#]/.test(target) || target.startsWith('/')) throw bad()
    return filePath(target)
  }
  if (!/^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):[1-9]\d{3,4}(?:\/[^\s]*)?$/i.test(target))
    throw bad()
  let url
  try {
    url = new URL(target)
  } catch {
    throw bad()
  }
  if (
    Number(url.port) < 1024 ||
    url.username ||
    url.password ||
    url.search ||
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  )
    throw bad()
  let decoded: string
  try {
    decoded = decodeURIComponent(target)
  } catch {
    throw bad()
  }
  if (decoded.split('/').includes('..') || /(?:^|\/)\.(?!\/)|\/@fs\/|[\\\x00-\x1f%?]/i.test(decoded))
    throw bad()
  checkText(decoded, key)
  return url.href
}
const serverScript = /^(?:dev|start|serve|preview)(?::(?:dev|local|web|client|frontend))?$/
export function webOptions(project: Project, key: string) {
  const files = new Files(project)
  let target = 'index.html'
  const servers: string[] = []
  try {
    const manifest = files.read('package.json', key)
    const pkg = manifest && JSON.parse(manifest.text)
    if (pkg?.scripts && typeof pkg.scripts === 'object') {
      const manager =
        (typeof pkg.packageManager === 'string'
          ? pkg.packageManager.match(/^(pnpm|yarn|bun|npm)@/)?.[1]
          : undefined) ||
        ['pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb']
          .find((f) => lstatSync(join(project.path, f), { throwIfNoEntry: false })?.isFile())
          ?.split(/[-.]/)[0] ||
        'npm'
      const priority = ['dev', 'dev:local', 'start:local', 'start:dev', 'start', 'serve', 'preview']
      for (const script of [
        ...new Set([...priority, ...Object.keys(pkg.scripts).filter((n) => serverScript.test(n))])
      ]) {
        const code = pkg.scripts[script]
        if (typeof code !== 'string' || !code.trim()) continue
        if (!servers.length) {
          const explicit = code.match(/\b(?:PORT=|port(?:=|\s+))(\d{4,5})\b/i)
          const port = explicit
            ? Number(explicit[1])
            : /\bvite\b/.test(code)
              ? script === 'preview'
                ? 4173
                : 5173
              : /\bvue-cli-service\b/.test(code)
                ? 8080
                : 3000
          target = 'http://localhost:' + (port >= 1024 && port < 65536 ? port : 3000) + '/'
        }
        servers.push(manager + ' run ' + script)
      }
    }
  } catch {}
  const config: WebConfig = { target, viewport: 'both', scenario: '', expected: '', interactive: true }
  return { config, servers }
}

// The panel can grant just the displayed script. A changed manifest, package
// manager or project invalidates that decision before the next start.
export function serverProof(project: Project, key: string, server: string) {
  if (!webOptions(project, key).servers.includes(server))
    throw new ClientError('Скрипт сервера недоступен. Выберите его заново.')
  const manifest = new Files(project).read('package.json', key)
  if (!manifest) throw new ClientError('Не найден package.json.')
  return fingerprint(
    JSON.stringify([project.workspace, project.path, project.identity, server, manifest.text])
  )!
}

export function webConfig(project: Project, key: string, input: WebConfig): WebConfig {
  if (
    !input ||
    typeof input !== 'object' ||
    !['mobile', 'desktop', 'both'].includes(input.viewport) ||
    typeof input.interactive !== 'boolean'
  )
    throw new ClientError('Проверьте настройки браузера.')
  const target = localTarget(input.target, key)
  const scenario = cleanField(input.scenario, 850, key)
  const expected = cleanField(input.expected, 160, key)
  if (!input.interactive && scenario) throw new ClientError('Для сценария включите действия в браузере.')
  const config: WebConfig = {
    target,
    viewport: input.viewport,
    scenario,
    expected,
    interactive: input.interactive
  }
  if (input.server) {
    if (
      !target.startsWith('http:') ||
      !webOptions(project, key).servers.includes(input.server) ||
      !/^(?:pnpm|npm|yarn|bun) run [\w:]+$/.test(input.server) ||
      !serverScript.test(input.server.split(' ')[2])
    )
      throw new ClientError('Выберите доступный скрипт запуска из package.json.')
    config.server = prepareCommand(input.server, key).command
  }
  if (input.autoPort !== undefined && typeof input.autoPort !== 'boolean')
    throw new ClientError('Проверьте режим выбора порта.')
  if (input.autoPort) {
    if (!config.server) throw new ClientError('Для автоопределения порта выберите скрипт запуска.')
    config.autoPort = true
  }
  if (input.serverProof !== undefined) {
    if (
      !config.server ||
      typeof input.serverProof !== 'string' ||
      input.serverProof !== serverProof(project, key, config.server)
    )
      throw new ClientError(
        'Настройки запуска сервера изменились. Проверьте скрипт и разрешите запуск заново.'
      )
    config.serverProof = input.serverProof
  }
  return config
}

export function serverHosts(target: URL) {
  if (target.hostname === 'localhost') return ['127.0.0.1', '::1']
  return [target.hostname === '[::1]' ? '::1' : '127.0.0.1']
}

// Only probe the single port the user chose. No DNS or server discovery.
export async function serverHost(config: WebConfig, signal: AbortSignal) {
  if (!config.target.startsWith('http:')) return undefined
  const url = new URL(config.target)
  for (const host of serverHosts(url)) {
    signal.throwIfAborted()
    const active = await new Promise<boolean>((resolve) => {
      const socket = connect({ host, port: Number(url.port), signal })
      function done(ok: boolean) {
        socket.destroy()
        resolve(ok)
      }
      socket.setTimeout(800, () => done(false))
      socket.once('connect', () => done(true))
      socket.once('error', () => done(false))
    })
    signal.throwIfAborted()
    if (active) return host
  }
}
