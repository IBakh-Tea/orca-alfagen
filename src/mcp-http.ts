import { pluginVersion } from './version.ts'
import { corporateCA } from './certificates.ts'
import { request } from 'node:https'
import type { IncomingMessage } from 'node:http'
import { ClientError } from './api.ts'
import { bytes, services } from './protocol.ts'
import type { Service } from './protocol.ts'

const host = 'https://evc.mcphub.alfaintra.net/'
const paths: Record<Service, string> = {
  jira: 'jira-neurohub-mcp-server',
  confluence: 'confluence-mcp-server',
  bitbucket: 'bitbucket-mcp-server',
  web: 'mr-black-web-search-mcp-server',
  exchange: 'exchange-mcp-server',
  arag: 'arag-mcp-server'
}
const versions = ['2025-06-18', '2025-03-26', '2025-11-25']
const maxBytes = 2 * 1024 * 1024
const bad = () => new ClientError('Не удалось прочитать ответ MCP Hub.')
export const isObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v)
export const isService = (v: unknown): v is Service =>
  typeof v === 'string' && Object.hasOwn(services, v)
export function hubKey(value: unknown) {
  if (
    typeof value !== 'string' ||
    value.length < 8 ||
    value.length > 1024 ||
    !/^[\x21-\x7e]+$/.test(value)
  )
    throw new ClientError('Введите ключ MCP без пробелов и названия заголовка.')
  return value
}
export type HubTool = {
  name: string
  description: string
  schema: Record<string, unknown>
  readOnly: boolean
}
export type HubResult = { failed: boolean; text: string; truncated: boolean }
export type HubArgs = Record<string, unknown>
export type HubTransport = {
  list: (service: Service, key: string, signal: AbortSignal) => Promise<HubTool[]>
  call: (
    service: Service,
    key: string,
    name: string,
    args: HubArgs,
    signal: AbortSignal
  ) => Promise<HubResult>
}
export function connectionError(e: unknown) {
  if (e instanceof ClientError) return e
  if (e instanceof Error && /AbortError|TimeoutError/.test(e.name))
    return new ClientError('Истекло время ожидания MCP.')
  return new ClientError('Нет связи с MCP Hub. Проверьте корпоративную сеть и сертификаты.')
}

type Channel = { service: Service; key: string; version?: string; session?: string }
type Exchange = (
  channel: Channel,
  message: Record<string, unknown> | null,
  signal: AbortSignal
) => Promise<IncomingMessage>
const exchange: Exchange = async (channel, message, signal) => {
  signal.throwIfAborted()
  const { service, key, session, version } = channel
  if (!isService(service)) throw bad()
  // Fixed HTTPS origins only. No redirects, no per-tool headers, no inherited
  // EVC Authorization, cookies or values supplied by the language model.
  const body = message ? JSON.stringify(message) : ''
  if (Buffer.byteLength(body) > 32768) throw new ClientError('Слишком большой запрос к MCP.')
  return new Promise((resolve, reject) => {
    const req = request(
      host + paths[service],
      {
        method: message ? 'POST' : 'DELETE',
        signal,
        ca: corporateCA(),
        minVersion: 'TLSv1.2',
        rejectUnauthorized: true,
        agent: false,
        headers: {
          'X-MCP-Platform-Api_key': hubKey(key),
          accept: 'application/json, text/event-stream',
          ...(message
            ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }
            : {}),
          ...(version ? { 'MCP-Protocol-Version': version } : {}),
          ...(session ? { 'Mcp-Session-Id': session } : {})
        }
      },
      resolve
    )
    req.on('error', reject)
    req.end(body)
  })
}

function decode(source: string): unknown {
  try {
    return JSON.parse(source)
  } catch {
    throw bad()
  }
}
function frame(line: string, id: number) {
  const payload = line
    .split(/\r?\n/)
    .filter((s) => s.startsWith('data:'))
    .map((s) => s.slice(5).trimStart())
    .join('\n')
  if (!payload.trim()) return
  const data = decode(payload)
  if (isObject(data) && data.id === id) return data
}
// Streamable HTTP. Notifications may precede the matching SSE response. No
// server-initiated capabilities (sampling, roots, elicitation) are advertised.
export async function readRpc(source: AsyncIterable<string>, mime: string, id: number) {
  const events = mime.split(';')[0].trim().toLowerCase()
  if (events !== 'application/json' && events !== 'text/event-stream') throw bad()
  let total = 0,
    buffer = ''
  for await (const piece of source) {
    total += Buffer.byteLength(piece)
    if (total > maxBytes) throw new ClientError('Ответ MCP превысил 2 МиБ. Сузьте запрос.')
    buffer += piece
    if (events === 'text/event-stream') {
      const parts = buffer.split(/\r?\n\r?\n/)
      buffer = parts.pop()!
      for (const part of parts) {
        const value = frame(part, id)
        if (value) return value
      }
    }
  }
  const value = events === 'application/json' ? decode(buffer) : frame(buffer, id)
  if (!isObject(value) || value.id !== id) throw bad()
  return value
}
function httpStatus(code: number) {
  if (code === 401 || code === 403)
    return new ClientError('Нет доступа к MCP. Проверьте ключ и права (HTTP ' + code + ').')
  if (code === 429) return new ClientError('Превышен лимит запросов MCP.')
  if (code >= 300 && code < 400)
    return new ClientError('MCP вернул перенаправление. Ключ не передан.')
  return new ClientError('Ошибка MCP Hub (HTTP ' + code + ').')
}
async function rpc(
  send: Exchange,
  channel: Channel,
  method: string,
  signal: AbortSignal,
  id?: number,
  params?: Record<string, unknown>
) {
  const response = await send(
    channel,
    { jsonrpc: '2.0', method, ...(id === undefined ? {} : { id }), ...(params ? { params } : {}) },
    signal
  )
  try {
    const status = response.statusCode || 0
    if (status < 200 || status > 299) throw httpStatus(status)
    if (method === 'initialize') {
      const sid = response.headers['mcp-session-id']
      if (sid !== undefined) {
        if (typeof sid !== 'string' || !/^[\x21-\x7e]{1,2048}$/.test(sid)) throw bad()
        channel.session = sid
      }
    }
    if (id === undefined) return {}
    response.setEncoding('utf8')
    const data = await readRpc(response, response.headers['content-type'] || '', id)
    if (data.jsonrpc !== '2.0' || data.id !== id) throw bad()
    if (data.error) {
      if (isObject(data.error) && data.error.code === -32602)
        throw new ClientError('MCP отклонил параметры. Проверьте обязательные поля.')
      throw new ClientError('MCP вернул ошибку на шаге ' + method + '.')
    }
    if (!isObject(data.result)) throw bad()
    return data.result
  } finally {
    response.destroy()
  }
}

function toolsFrom(raw: unknown) {
  if (!Array.isArray(raw)) throw bad()
  return raw.map((tool): HubTool => {
    if (
      !isObject(tool) ||
      typeof tool.name !== 'string' ||
      !/^[-a-zA-Z0-9._:]{1,128}$/.test(tool.name) ||
      !isObject(tool.inputSchema) ||
      bytes(tool.inputSchema) > 64000
    )
      throw bad()
    return {
      name: tool.name,
      description: typeof tool.description === 'string' ? tool.description : '',
      schema: tool.inputSchema,
      readOnly:
        isObject(tool.annotations) &&
        tool.annotations.readOnlyHint === true &&
        tool.annotations.destructiveHint !== true
    }
  })
}
export function readResult(result: Record<string, unknown>): HubResult {
  const texts: string[] = []
  let skipped = false
  if (Array.isArray(result.content)) {
    for (const chunk of result.content) {
      if (isObject(chunk) && chunk.type === 'text' && typeof chunk.text === 'string')
        texts.push(chunk.text)
      else if (
        isObject(chunk) &&
        chunk.type === 'resource' &&
        isObject(chunk.resource) &&
        typeof chunk.resource.text === 'string'
      )
        texts.push(chunk.resource.text)
      else skipped = true
    }
  }
  if (!texts.length && isObject(result.structuredContent))
    texts.push(JSON.stringify(result.structuredContent))
  if (!texts.length && !skipped && !Array.isArray(result.content)) throw bad()
  if (skipped) texts.push('[Ссылки на ресурсы и двоичные данные пропущены.]')
  // readRpc already caps the size. Redact complete values in McpHub before
  // cutting the text to the model's limit, even across a truncation boundary.
  return { failed: result.isError === true, text: texts.join('\n'), truncated: skipped }
}

export function mcpTransport(send: Exchange = exchange): HubTransport {
  async function withSession<T>(
    service: Service,
    key: string,
    parent: AbortSignal,
    timeout: number,
    work: (ch: Channel, signal: AbortSignal) => Promise<T>
  ) {
    if (!isService(service)) throw bad()
    const channel: Channel = { key: hubKey(key), service }
    const signal = AbortSignal.any([parent, AbortSignal.timeout(timeout)])
    try {
      const init = await rpc(send, channel, 'initialize', signal, 1, {
        protocolVersion: versions[0],
        capabilities: {},
        clientInfo: { name: 'AlfaGen-Orca', version: pluginVersion }
      })
      if (
        typeof init.protocolVersion !== 'string' ||
        !versions.includes(init.protocolVersion) ||
        !isObject(init.capabilities) ||
        !isObject(init.capabilities.tools)
      )
        throw new ClientError('Сервер не поддерживает нужную версию MCP или инструменты.')
      channel.version = init.protocolVersion
      await rpc(send, channel, 'notifications/initialized', signal)
      signal.throwIfAborted()
      return await work(channel, signal)
    } catch (e) {
      parent.throwIfAborted()
      throw connectionError(signal.aborted ? signal.reason : e)
    } finally {
      if (channel.session)
        try {
          const end = await send(channel, null, AbortSignal.timeout(1800))
          end.destroy()
        } catch {}
    }
  }
  return {
    list: (service, key, parent) =>
      withSession(service, key, parent, 18000, async (ch, signal) => {
        const tools = new Map<string, HubTool>()
        let cursor: string | undefined
        for (let index = 0; index < 10; index++) {
          const page = await rpc(
            send,
            ch,
            'tools/list',
            signal,
            index + 2,
            cursor ? { cursor } : {}
          )
          for (const entry of toolsFrom(page.tools)) {
            if (tools.size >= 256 || tools.has(entry.name)) throw bad()
            tools.set(entry.name, entry)
          }
          if (!page.nextCursor) return [...tools.values()]
          if (
            typeof page.nextCursor !== 'string' ||
            page.nextCursor === cursor ||
            page.nextCursor.length > 4096
          )
            throw bad()
          cursor = page.nextCursor
        }
        throw bad()
      }),
    call: (service, key, name, args, parent) =>
      withSession(service, key, parent, 60000, async (ch, signal) => {
        // In particular, do not replay tools/call after timeouts or disconnects.
        const result = await rpc(send, ch, 'tools/call', signal, 2, { name, arguments: args })
        return readResult(result)
      })
  }
}
