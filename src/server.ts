import { execFile } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { request } from 'node:http'
import { ClientError } from './api.ts'
import { verifyRoot } from './projects.ts'
import { serverHost } from './web-config.ts'
import type { Project, WebConfig } from './protocol.ts'
import type { ServerChild } from './terminal.ts'

type Socket = { port: number; host: '127.0.0.1' | '::1'; pid: number }
export type Located = { host: string; url: string; pid?: number }
const unavailable = () =>
  new ClientError(
    'Не удалось определить порт на этом Mac. Проверьте lsof или укажите локальный адрес вручную.'
  )
const ambiguous = () =>
  new ClientError(
    'У проекта несколько локальных серверов. Выберите нужный адрес вручную в настройках браузера.'
  )

// macOS lsof supports both an exact cwd and a process group. Never list all
// host sockets, read process arguments or probe a range of ports.
async function lsof(args: string[], signal: AbortSignal) {
  signal.throwIfAborted()
  return new Promise<string>((resolve, reject) => {
    execFile(
      '/usr/sbin/lsof',
      ['-nP', '-w', '-a', ...(process.getuid ? ['-u', String(process.getuid())] : []), ...args],
      {
        signal,
        encoding: 'utf8',
        timeout: 4500,
        maxBuffer: 160 * 1024,
        shell: false,
        env: { PATH: '/bin:/usr/bin:/usr/sbin', LC_ALL: 'en_US.UTF-8' }
      },
      (err, out, stderr) => {
        if (signal.aborted) return reject(signal.reason)
        if (err && (err.code !== 1 || stderr.trim() || out.trim())) return reject(unavailable())
        resolve(out)
      }
    )
  })
}

export function cwdProcesses(data: string, path: string) {
  let pid = 0,
    app = false
  const pids = new Set<number>()
  for (const line of data.split('\n')) {
    if (line.startsWith('p')) {
      pid = Number(line.slice(1))
      app = false
    }
    if (line.startsWith('c'))
      app =
        /^(?:node(?:js)?|bun|deno|vite|next-server|next-dev|nuxt|webpack|parcel|react-scripts|astro)(?:$|[ .(-])/i.test(
          line.slice(1)
        )
    if (line === 'n' + path && app && Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid)
      pids.add(pid)
  }
  if (pids.size > 64) throw ambiguous()
  return [...pids]
}
export function localSockets(data: string, match: { group: number } | { pids: number[] }) {
  const found: Socket[] = []
  let pid = 0,
    group = 0,
    family = ''
  for (const line of data.split('\n')) {
    if (line.startsWith('p')) {
      pid = Number(line.slice(1))
      group = 0
      family = ''
    } else if (line.startsWith('g')) group = Number(line.slice(1))
    else if (line.startsWith('t')) family = line.slice(1)
    else if (line.startsWith('n')) {
      if (
        !Number.isSafeInteger(pid) ||
        pid < 2 ||
        ('group' in match ? group !== match.group : !match.pids.includes(pid))
      )
        continue
      const m = /^n(127\.0\.0\.1|0\.0\.0\.0|\[::1?\]|\*):([1-9]\d{3,4})$/.exec(line)
      if (!m) continue
      const port = Number(m[2])
      if (port < 1024 || port > 65535) continue
      const host = m[1].startsWith('[') || (m[1] === '*' && family === 'IPv6') ? '::1' : '127.0.0.1'
      if (!found.some((x) => x.port === port && x.host === host && x.pid === pid))
        found.push({ host, port, pid })
    }
  }
  return found
}
export function selectSocket(found: Socket[], hint?: number) {
  const hinted = hint ? found.filter((x) => x.port === hint) : []
  const eligible = hinted.length ? hinted : found
  if (new Set(eligible.map((x) => x.pid + ':' + x.port)).size > 1) throw ambiguous()
  return eligible[0] as Socket | undefined
}
async function sockets(project: Project, signal: AbortSignal, child?: ServerChild) {
  verifyRoot(project)
  let args: string[]
  let match: { group: number } | { pids: number[] }
  if (child) {
    if (!Number.isSafeInteger(child.group) || child.group < 2) throw unavailable()
    args = ['-g', String(child.group)]
    match = { group: child.group }
  } else {
    const pids = cwdProcesses(
      await lsof(['-d', 'cwd', '-Fpcn', '--', project.path], signal),
      project.path
    )
    if (!pids.length) return []
    args = ['-p', pids.join(',')]
    match = { pids }
  }
  const lines = await lsof([...args, '-iTCP', '-sTCP:LISTEN', '-Fpgnt'], signal)
  return localSockets(lines, match)
}
async function servesPage(socket: Socket, source: URL, signal: AbortSignal) {
  // No cookies, credentials, proxy, redirects or response body. Fail closed
  // on non-web listeners (e.g. a node debugger belonging to this project).
  const ok = await new Promise<boolean>((resolve) => {
    const timeout = AbortSignal.timeout(3200)
    const req = request(
      {
        host: socket.host,
        port: socket.port,
        method: 'HEAD',
        path: source.pathname,
        headers: { host: source.host, accept: 'text/html' },
        signal: AbortSignal.any([signal, timeout]),
        agent: false
      },
      (res) => {
        const code = res.statusCode || 0
        const html = /^(?:text\/html|application\/xhtml\+xml)(?:;|$)/i.test(
          res.headers['content-type'] || ''
        )
        const redirect = [301, 302, 303, 307, 308].includes(code) && !!res.headers.location
        resolve(html || redirect || code === 405)
        res.destroy()
      }
    )
    req.on('error', () => resolve(false))
    req.end()
  })
  signal.throwIfAborted()
  return ok
}

export async function locate(
  project: Project,
  config: WebConfig,
  signal: AbortSignal,
  child?: ServerChild
): Promise<Located | undefined> {
  if (!config.autoPort) {
    const host = await serverHost(config, signal)
    return host ? { host, url: config.target } : undefined
  }
  const source = new URL(config.target)
  const found = await sockets(project, signal, child)
  const selected = selectSocket(found, child ? child.port : Number(source.port))
  if (!selected) return
  source.port = String(selected.port)
  if (!(await servesPage(selected, source, signal))) return
  // Check again after a slow dev-server startup so another service cannot
  // satisfy the test merely by taking the same port.
  if (
    !(await stillOwned(
      project,
      { url: source.href, host: selected.host, pid: selected.pid },
      signal,
      child
    ))
  )
    return
  return { host: selected.host, url: source.href, pid: selected.pid }
}
export async function stillOwned(
  project: Project,
  where: Located,
  signal: AbortSignal,
  child?: ServerChild
) {
  if (!where.pid) return true
  const port = Number(new URL(where.url).port)
  return (await sockets(project, signal, child)).some(
    (s) => s.pid === where.pid && s.host === where.host && s.port === port
  )
}

// Check the original group only. A different project can immediately reuse
// the port. Never connect to the new occupant or send it any signals.
export async function serverStopped(
  project: Project,
  child: ServerChild,
  signal = AbortSignal.timeout(2400)
) {
  try {
    for (;;) {
      if (!(await sockets(project, signal, child)).length) return true
      await delay(150, undefined, { signal })
    }
  } catch {
    return false
  }
}
