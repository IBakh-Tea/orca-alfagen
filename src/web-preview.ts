import { createServer, request } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { randomBytes } from 'node:crypto'
import { extname, join } from 'node:path'
import { realpathSync } from 'node:fs'
import { Files } from './files.ts'
import { ClientError } from './api.ts'
import { verifyRoot } from './projects.ts'
import type { Project, WebConfig } from './protocol.ts'
import { localTarget, serverHosts } from './web-config.ts'

const types: Record<string, string> = {
  html: 'text/html',
  htm: 'text/html',
  js: 'text/javascript',
  mjs: 'text/javascript',
  css: 'text/css',
  json: 'application/json',
  svg: 'image/svg+xml',
  webmanifest: 'application/manifest+json',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  ico: 'image/x-icon',
  gif: 'image/gif',
  webp: 'image/webp',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf'
}
const policy = [
  "default-src 'self'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "style-src 'self' 'unsafe-inline'",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
  "frame-src 'none'",
  "frame-ancestors 'none'",
  "object-src 'none'",
  "base-uri 'self'",
  "worker-src 'none'",
  "form-action 'self'",
  'sandbox allow-scripts allow-same-origin allow-forms'
].join('; ')
const badPath =
  /(?:^|\/)(?:\.[^/]*|@fs|@id\/__x00__|__open-in-editor|__vite_ping__|__webpack_dev_server__|certs?|secrets?|credentials?)(?:\/|$)|\.(?:pem|pfx|crt|key|log|bak|sqlite|map)$|\\|[\x00-\x1f]/i
const errorPage = 'Предпросмотр недоступен.'
// A Vite dependency may use its generated cache URL or an /@fs/ URL for a
// linked package. Never expose a general filesystem URL through the preview.
export function allowedResource(path: string, project: Project, dev: boolean) {
  if (
    path.includes('//') ||
    /%[a-f0-9]{2}/i.test(path) ||
    path.split('/').includes('..') ||
    /[\\\x00-\x1f]/.test(path)
  )
    return false
  if (dev && /^\/node_modules\/\.vite\/deps(?:_[a-z0-9]+)?\/[\w@.-]+\.(?:js|mjs|css)$/.test(path))
    return true
  if (dev && path.startsWith('/@fs/')) {
    const match = path.match(/^\/@fs(\/.+\/node_modules\/((?:@[\w.-]+\/)?[\w.-]+\/[^?#]+))$/)
    if (!match || badPath.test(match[2]) || !/\.(?:m?js|css|woff2?|svg|png)$/i.test(match[2]))
      return false
    try {
      return realpathSync.native(join(project.path, 'node_modules', match[2])) === match[1]
    } catch {
      return false
    }
  }
  return !badPath.test(path)
}
const invalid = () => new ClientError('Не удалось открыть выбранный локальный адрес.')
export type Preview = {
  url: string
  origin: string
  start: string
  errors: string[]
  blocked: string[]
  settled: () => boolean
  close: () => void
}

// Present a fresh read-only origin to the new Orca profile. The upstream host is
// a verified loopback literal. Requests never inherit browser credentials.
export async function makePreview(
  project: Project,
  config: WebConfig,
  key: string,
  host: string | undefined,
  signal: AbortSignal
): Promise<Preview> {
  signal.throwIfAborted()
  const target = localTarget(config.target, key)
  const upstream = target.startsWith('http:') ? new URL(target) : undefined
  if (upstream && (!host || !serverHosts(upstream).includes(host))) throw invalid()
  const initial = upstream
    ? upstream.pathname + upstream.hash
    : '/' + target.split('/').map(encodeURIComponent).join('/')
  const seed = '/open-' + randomBytes(18).toString('hex')
  const ticket = 'alfagen_' + randomBytes(7).toString('hex') + '=' + randomBytes(24).toString('hex')
  const errors: string[] = []
  const blocked: string[] = []
  let origin = ''
  let used = false
  let requests = 0
  let total = 0
  let pendingResponses = 0
  let lastResponse = 0
  const stop = new AbortController()
  const pending = AbortSignal.any([signal, stop.signal])
  const report = (dest: string[], message: string) => {
    if (dest.length < 8 && !dest.includes(message)) dest.push(message)
  }
  function serve(req: IncomingMessage, res: ServerResponse) {
    const fail = (status: number, reason?: string) => {
      if (reason)
        report(
          status >= 400 && [403, 405, 413, 429, 502, 504].includes(status) ? blocked : errors,
          reason
        )
      if (res.headersSent) {
        res.destroy()
        return
      }
      res
        .writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' })
        .end(status === 204 ? '' : errorPage)
    }
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Content-Security-Policy', policy + '; connect-src ' + origin)
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()')
    if (
      !origin ||
      'http://' + req.headers.host !== origin ||
      !req.url?.startsWith('/') ||
      req.url.startsWith('//') ||
      pending.aborted
    )
      return fail(403)
    if (!used && req.method === 'GET' && req.url === seed) {
      used = true
      res.setHeader('Set-Cookie', ticket + '; HttpOnly; SameSite=Strict; Path=/')
      res
        .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        .end(
          '<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>AlfaGen</title><link rel="icon" href="data:,">'
        )
      return
    }
    if (
      !used ||
      !req.headers.cookie?.split(/;\s*/).includes(ticket) ||
      (req.headers.origin && req.headers.origin !== origin)
    )
      return fail(403)
    if (req.method !== 'GET' && req.method !== 'HEAD')
      return fail(405, 'Запрос на изменение данных заблокирован.')
    pendingResponses++
    res.once('close', () => {
      pendingResponses--
      lastResponse = Date.now()
    })
    if (++requests > 800 || total > 64 * 1024 * 1024 || req.url.length > 4000)
      return fail(429, 'Превышен лимит ресурсов предпросмотра.')
    let url, path
    try {
      verifyRoot(project)
      url = new URL(req.url, origin)
      path = decodeURIComponent(url.pathname)
      if (url.origin !== origin || !allowedResource(path, project, !!upstream))
        return fail(403, 'Недопустимый путь к ресурсу.')
    } catch {
      return fail(403, 'Не удалось проверить путь к ресурсу.')
    }
    if (path === '/favicon.ico') return fail(204)
    const resource = path.slice(0, 100)
    if (!upstream) {
      const name = path.slice(1) + (path.endsWith('/') ? 'index.html' : '')
      const ext = extname(name).slice(1).toLowerCase()
      const type = types[ext]
      if (!type) return fail(404, 'Ресурс не найден · ' + resource)
      try {
        const files = new Files(project)
        const data = /^(?:image\/(?!svg)|font\/)/.test(type)
          ? files.previewAsset(name, key)
          : files.read(name, key)?.text
        if (data === undefined) return fail(404, 'Ресурс не найден · ' + resource)
        total += Buffer.byteLength(data)
        res.setHeader('Content-Type', type + (typeof data === 'string' ? '; charset=utf-8' : ''))
        res.end(req.method === 'HEAD' ? undefined : data)
      } catch {
        fail(403, 'Не удалось прочитать файл предпросмотра. Проверьте правила доступа.')
      }
      return
    }
    // Never use an incoming absolute URL, cookie, authorization, proxy or
    // forwarding header. The only possible remote is the exact local dev server.
    const options = {
      hostname: host,
      port: Number(upstream.port),
      method: req.method,
      path: url.pathname + url.search,
      signal: pending,
      agent: false as const,
      headers: {
        host: upstream.host,
        accept: (req.headers.accept || '*/*').slice(0, 400),
        'accept-encoding': 'identity'
      }
    }
    const remote = request(options, (response) => {
      const status = response.statusCode || 502
      const location = response.headers.location
      if (status >= 300 && status < 400) {
        response.destroy()
        try {
          const dest = new URL(location || '', new URL(options.path, upstream))
          if (!location || dest.origin !== upstream.origin || dest.username || dest.password)
            throw invalid()
          res.writeHead(status, { location: origin + dest.pathname + dest.search + dest.hash }).end()
        } catch {
          fail(403, 'Перенаправление за пределы проекта заблокировано.')
        }
        return
      }
      if (status >= 400) report(errors, 'HTTP ' + status + ' · ' + resource)
      const contentType = response.headers['content-type'] || 'application/octet-stream'
      if (
        response.headers['content-disposition']?.includes('attachment') ||
        (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity')
      ) {
        response.destroy()
        return fail(403, 'Загрузка файла или неподдерживаемый тип ответа.')
      }
      if (
        !/^(?:text\/|image\/|font\/|application\/(?:javascript|json|manifest\+json|x-javascript|xml|wasm|font|vnd\.ms-fontobject|octet-stream))/i.test(
          contentType
        )
      ) {
        response.destroy()
        return fail(403, 'Неизвестный тип ресурса.')
      }
      let size = 0
      response.on('data', (data: Buffer) => {
        size += data.byteLength
        total += data.byteLength
        if (size > 12 * 1024 * 1024 || total > 64 * 1024 * 1024) {
          response.destroy()
          fail(413, 'Превышен размер ресурсов предпросмотра.')
        }
      })
      response.on('error', () => fail(502, 'Сервер прервал передачу данных.'))
      res.writeHead(status, { 'Content-Type': contentType })
      response.pipe(res)
    })
    remote.once('error', () => {
      if (!res.destroyed && !res.writableEnded) fail(502, 'Нет ответа локального сервера.')
    })
    remote.setTimeout(8000, () => remote.destroy())
    res.once('close', () => remote.destroy())
    remote.end()
  }
  const server = createServer({ requestTimeout: 12000, headersTimeout: 8000 }, (req, res) => {
    try {
      serve(req, res)
    } catch {
      res.destroy()
      report(blocked, 'Не удалось обработать ресурс страницы.')
    }
  })
  server.on('upgrade', (_req, socket) => socket.destroy())
  const close = () => {
    if (stop.signal.aborted) return
    stop.abort()
    signal.removeEventListener('abort', close)
    server.close()
    server.closeAllConnections()
  }
  await new Promise<void>((resolve, reject) => {
    server.once('error', () => reject(invalid()))
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (!address || typeof address === 'string' || signal.aborted) {
    close()
    signal.throwIfAborted()
    throw invalid()
  }
  origin = 'http://127.0.0.1:' + address.port
  signal.addEventListener('abort', close, { once: true })
  const settled = () => !pendingResponses && Date.now() - lastResponse >= 380
  return { origin, url: origin + initial, start: origin + seed, errors, blocked, settled, close }
}
