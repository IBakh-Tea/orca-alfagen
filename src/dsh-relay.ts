import { timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { ClientError, events } from './api.ts'

type Response = AsyncIterable<string | Uint8Array> & { headers: IncomingMessage['headers'] }
export type Forward = (body: string, signal: AbortSignal) => Promise<Response>
const loopback = '127.0.0.1'
const limit = 8 * 1024 * 1024
const fields = new Set([
  'model',
  'messages',
  'tools',
  'tool_choice',
  'parallel_tool_calls',
  'temperature',
  'top_p',
  'stop',
  'stream',
  'stream_options',
  'max_tokens',
  'max_completion_tokens',
  'response_format',
  'frequency_penalty',
  'presence_penalty',
  'seed'
])

function json(res: ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}
function reject(res: ServerResponse, code: number, message: string) {
  if (res.destroyed) return
  if (res.headersSent) return void res.destroy()
  res.setHeader('Connection', 'close')
  json(res, code, { error: { message, type: 'alfagen_error', code } })
}

async function bodyOf(req: IncomingMessage) {
  // Drain a modest overrun without buffering it, so DSH receives 413
  // instead of a connection reset during its upload.
  const length = Number(req.headers['content-length'])
  if (length > limit * 2) return
  const parts: Buffer[] = []
  let size = 0
  for await (const part of req.iterator({ destroyOnReturn: false })) {
    size += part.length
    if (size > limit * 2) return
    if (size <= limit && !(length > limit)) parts.push(part)
  }
  return size > limit ? undefined : Buffer.concat(parts)
}

async function* decode(response: Response) {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let size = 0
  for await (const piece of response) {
    size += Buffer.byteLength(piece)
    if (size > 2 * limit) throw Error()
    yield typeof piece === 'string' ? piece : decoder.decode(piece, { stream: true })
  }
  yield decoder.decode()
}

// EVC can finish an SSE stream at finish_reason. Also adapt models which
// return one JSON reply to a streaming request, including their tool calls.
async function reply(
  res: ServerResponse,
  response: Response,
  stream: boolean,
  signal: AbortSignal
) {
  const send = async (data: unknown) => {
    if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
    if (!res.write('data: ' + JSON.stringify(data) + '\n\n')) await once(res, 'drain', { signal })
  }
  if (response.headers['content-type']?.toLowerCase().includes('text/event-stream')) {
    if (!stream) throw Error()
    let finished = false
    let received = false
    for await (const event of events(decode(response))) {
      if (!event.trim()) continue
      if (event.trim() === '[DONE]') {
        finished = received
        break
      }
      const packet = JSON.parse(event)
      if (packet?.error || !Array.isArray(packet?.choices)) throw Error()
      if (packet.choices.length) received = true
      await send(packet)
      if (packet.choices[0]?.finish_reason) {
        finished = true
        break
      }
    }
    if (!finished) throw Error()
  } else {
    let source = ''
    for await (const part of decode(response)) source += part
    const packet = JSON.parse(source)
    const choice = packet?.choices?.[0]
    if (packet?.error || !choice?.message) throw Error()
    if (!stream) return json(res, 200, packet)
    const delta = choice.message
    if (Array.isArray(delta.tool_calls))
      delta.tool_calls.forEach((tool: { index: number }, index: number) => {
        tool.index = index
      })
    await send({
      ...packet,
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta, finish_reason: choice.finish_reason || 'stop' }]
    })
  }
  res.end('data: [DONE]\n\n')
}

export class DshRelay {
  private readonly auth: Buffer
  private readonly forward: Forward
  private controllers = new Set<AbortController>()
  private server = createServer({ headersTimeout: 10000, requestTimeout: 30000 }, (req, res) => {
    void this.handle(req, res).catch(() => reject(res, 502, 'Нет связи с AlfaGen.'))
  })
  private models = new Set<string>()
  private port = 0

  constructor(token: string, forward: Forward) {
    this.auth = Buffer.from('Bearer ' + token)
    this.forward = forward
    this.server.maxConnections = 32
    this.server.setTimeout(240000)
  }
  async start(port: number) {
    this.server.listen(port, loopback)
    await once(this.server, 'listening')
    this.server.unref()
    const address = this.server.address()
    if (!address || typeof address === 'string' || address.address !== loopback) throw Error()
    this.port = address.port
    return this.port
  }
  allow(models: string[]) {
    this.models = new Set(models)
  }
  close() {
    this.models.clear()
    this.server.close()
    this.server.closeAllConnections()
    for (const ctrl of this.controllers) ctrl.abort()
  }
  private async handle(req: IncomingMessage, res: ServerResponse) {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    const supplied = Buffer.from(req.headers.authorization || '')
    if (
      req.socket.remoteAddress !== loopback ||
      req.headers.host !== loopback + ':' + this.port ||
      req.headers.origin !== undefined ||
      req.headers['sec-fetch-site'] !== undefined ||
      supplied.length !== this.auth.length ||
      !timingSafeEqual(supplied, this.auth)
    )
      return reject(res, 401, 'Нет доступа к AlfaGen.')
    if (req.method === 'GET' && req.url === '/v1/models')
      return json(res, 200, {
        object: 'list',
        data: [...this.models].map((id) => ({ id, object: 'model', owned_by: 'alfagen' }))
      })
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions')
      return reject(res, 404, 'Неизвестный метод.')
    if (
      !/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '') ||
      req.headers['content-encoding']
    )
      return reject(res, 415, 'Ожидается JSON.')
    if (this.controllers.size >= 8) return reject(res, 429, 'Слишком много одновременных запросов.')
    const ctrl = new AbortController()
    this.controllers.add(ctrl)
    res.once('close', () => ctrl.abort())
    const signal = AbortSignal.any([ctrl.signal, AbortSignal.timeout(210000)])
    try {
      const buf = await bodyOf(req)
      if (!buf) return reject(res, 413, 'Слишком большой запрос.')
      let body: Record<string, unknown>
      try {
        body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buf))
      } catch {
        return reject(res, 400, 'Ожидается JSON.')
      }
      if (typeof body?.model !== 'string' || !this.models.has(body.model))
        return reject(res, 404, 'Модель недоступна. Обновите список в AlfaGen.')
      if (
        !Array.isArray(body.messages) ||
        !body.messages.length ||
        (body.stream !== undefined && typeof body.stream !== 'boolean')
      )
        return reject(res, 400, 'Некорректный запрос к модели.')
      const clean = Object.fromEntries(Object.entries(body).filter(([field]) => fields.has(field)))
      signal.throwIfAborted()
      const upstream = await this.forward(JSON.stringify(clean), signal)
      await reply(res, upstream, body.stream === true, signal)
    } catch (e) {
      if (e instanceof ClientError) reject(res, e.auth ? 401 : 502, e.message)
      else reject(res, 502, 'Запрос к AlfaGen прерван. Проверьте подключение в панели.')
    } finally {
      ctrl.abort()
      this.controllers.delete(ctrl)
    }
  }
}
