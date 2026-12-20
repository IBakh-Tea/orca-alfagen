import { corporateCA } from './certificates.ts'
import { request } from 'node:https'
import type { IncomingMessage } from 'node:http'
import { bytes, ENDPOINT, KEY_LIMIT, MAX_TURNS, MESSAGE_LIMIT } from './protocol.ts'
import type { ChatInput, Completion, Failure } from './protocol.ts'

export class ClientError extends Error {
  readonly auth: boolean
  constructor(message: string, auth = false) {
    super(message)
    this.auth = auth
  }
}

export function failure(e: unknown): Failure {
  if (e instanceof ClientError) return { ok: false, error: e.message, auth: e.auth }
  const code = String((e as { code?: unknown })?.code ?? '')
  if (e instanceof Error && (e.name === 'AbortError' || e.name === 'TimeoutError')) {
    return { ok: false, error: 'Запрос прерван или время ожидания истекло.' }
  }
  if (/CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO_VERIFY/.test(code)) {
    return {
      ok: false,
      error:
        'Не удалось проверить сертификат AlfaGen. Проверьте дату и корпоративный УЦ в системе или в папке certs плагина.'
    }
  }
  return {
    ok: false,
    error: 'Нет связи с AlfaGen. Проверьте подключение к корпоративной сети или VPN.'
  }
}

function statusError(code: number): ClientError {
  switch (code) {
    case 401:
      return new ClientError('AlfaGen отклонил ключ. Проверьте его или выпустите новый.', true)
    case 403:
      return new ClientError('Нет доступа. Проверьте права ключа и доступность модели.', true)
    case 400:
    case 422:
      return new ClientError(
        'Модель отклонила запрос. Попробуйте сократить сообщение или начать новый чат.'
      )
    case 404:
      return new ClientError('Модель или метод API недоступны. Обновите список моделей.')
    case 413:
      return new ClientError('Слишком большой запрос. Начните новый чат или сократите текст.')
    case 429:
      return new ClientError('Лимит запросов исчерпан. Повторите позже.')
    default:
      if (code >= 300 && code < 400)
        return new ClientError('AlfaGen вернул перенаправление. Проверьте сеть и ключ.')
      return new ClientError('AlfaGen не выполнил запрос (HTTP ' + code + '). Попробуйте позже.')
  }
}

export function validateKey(key: unknown): string {
  if (typeof key !== 'string' || !key || key.length > KEY_LIMIT || !/^[\x21-\x7e]+$/.test(key)) {
    throw new ClientError('Введите API-ключ без пробелов и префикса Bearer.', true)
  }
  return key
}

function validModel(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 256 &&
    value.trim() === value &&
    !/[\u0000-\u001f\u007f]/.test(value)
  )
}

function open(
  path: '/models' | '/chat/completions',
  key: string,
  signal: AbortSignal,
  body?: string
) {
  validateKey(key)
  signal.throwIfAborted()
  return new Promise<IncomingMessage>((resolve, reject) => {
    // node:https does not follow redirects. Never forward a bearer token to a login page.
    const req = request(
      ENDPOINT + path,
      {
        method: body ? 'POST' : 'GET',
        ca: corporateCA(),
        agent: false,
        rejectUnauthorized: true,
        minVersion: 'TLSv1.2',
        signal,
        headers: {
          Authorization: 'Bearer ' + key,
          Accept: body ? 'text/event-stream, application/json' : 'application/json',
          ...(body
            ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
            : {})
        }
      },
      (response) => {
        const status = response.statusCode ?? 0
        if (status !== 200) {
          response.destroy()
          reject(statusError(status))
        } else {
          resolve(response)
        }
      }
    )
    req.on('error', reject)
    req.end(body)
  })
}

const malformed = () => new ClientError('Не удалось прочитать ответ AlfaGen. Повторите запрос.')
const tooLarge = () => new ClientError('Ответ слишком большой. Попросите модель отвечать короче.')

async function* chunks(response: IncomingMessage, maxBytes: number): AsyncGenerator<string> {
  response.setEncoding('utf8')
  let size = 0
  for await (const piece of response) {
    size += Buffer.byteLength(piece)
    if (size > maxBytes) throw tooLarge()
    yield piece
  }
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    throw malformed()
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function modelIds(result: unknown): string[] {
  if (!record(result) || !Array.isArray(result.data)) throw malformed()
  const ids = result.data.map((item) => (record(item) ? item.id : null)).filter(validModel)
  if (!ids.length)
    throw new ClientError('У этого ключа нет доступных моделей. Проверьте подписку.', true)
  return [...new Set(ids)]
}

// The DSH adapter shares the panel's fixed destination, TLS checks and
// error mapping. Callers can never select an upstream URL or inject headers.
export function dshCompletion(key: string, body: string, signal: AbortSignal) {
  return open('/chat/completions', key, signal, body)
}

export async function listModels(key: string, signal: AbortSignal) {
  const response = await open('/models', key, AbortSignal.any([signal, AbortSignal.timeout(15000)]))
  let text = ''
  for await (const part of chunks(response, 512 * 1024)) text += part
  return modelIds(parse(text))
}

// An SSE event may cross TCP chunks, including a split CRLF. Support multi-line data and
// the last event even when the proxy closes without a blank line.
export async function* events(stream: AsyncIterable<string>) {
  let buffer = ''
  let data: string[] = []
  for await (const piece of stream) {
    buffer += piece
    let pos = 0
    for (;;) {
      const end = buffer.indexOf('\n', pos)
      if (end < 0) break
      const line = buffer.slice(pos, end).replace(/\r$/, '')
      pos = end + 1
      if (line === '') {
        if (data.length) yield data.join('\n')
        data = []
      } else if (line.startsWith('data:')) {
        data.push(line.slice(5).replace(/^ /, ''))
      }
    }
    buffer = buffer.slice(pos)
  }
  if (buffer.startsWith('data:')) data.push(buffer.slice(5).trim())
  if (data.length) yield data.join('\n')
}

export async function readCompletion(
  stream: AsyncIterable<string>,
  sse: boolean,
  onText: (delta: string) => void
): Promise<Completion> {
  let text = ''
  let finished = false
  let truncated = false
  function consume(packet: unknown) {
    if (!record(packet) || packet.error || !Array.isArray(packet.choices)) throw malformed()
    const first = packet.choices[0]
    if (!first && sse && packet.usage) return
    if (!record(first)) throw malformed()
    const data = sse && record(first.delta) ? first.delta : first.message
    // Deliberately ignore reasoning_content, tool calls and all other non-answer fields.
    const content = record(data) ? data.content : null
    if (typeof content === 'string' && content) {
      text += content
      if (text.length > 100_000) throw tooLarge()
      onText(content)
    }
    const reason = first.finish_reason
    if (reason === 'content_filter')
      throw new ClientError('Модель не может ответить на этот запрос.')
    if (reason === 'tool_calls' || reason === 'function_call') {
      throw new ClientError(
        'Модель запросила внешний инструмент. Панель поддерживает только текстовые ответы.'
      )
    }
    if (reason === 'length') truncated = true
    if (reason === 'stop' || reason === 'length') finished = true
  }
  if (sse) {
    for await (const event of events(stream)) {
      if (!event.trim()) continue
      if (event.trim() === '[DONE]') {
        finished = true
        break
      }
      consume(parse(event))
      // EVC ends with a finish_reason and no [DONE].
      if (finished) break
    }
  } else {
    let source = ''
    for await (const part of stream) source += part
    consume(parse(source))
    finished = true
  }
  if (!finished) throw new ClientError('Поток ответа прерван. Повторите запрос.')
  if (!text.trim())
    throw new ClientError('Модель не вернула текст. Повторите запрос или выберите другую модель.')
  return { text, truncated }
}

export function validatedChat(input: ChatInput) {
  if (
    !input ||
    typeof input.id !== 'string' ||
    !/^[a-zA-Z0-9_-]{1,80}$/.test(input.id) ||
    !validModel(input.model) ||
    !Array.isArray(input.messages) ||
    input.messages.length % 2 !== 1 ||
    input.messages.length > MAX_TURNS * 2 + 1
  )
    throw new ClientError('Некорректный запрос к модели.')
  const messages = input.messages.map((item, index) => {
    if (
      !item ||
      item.role !== (index % 2 ? 'assistant' : 'user') ||
      typeof item.content !== 'string' ||
      !item.content.trim()
    )
      throw new ClientError('Некорректная история диалога.')
    return { role: item.role, content: item.content }
  })
  if (bytes(messages) > MESSAGE_LIMIT)
    throw new ClientError('Сократите запрос или начните новый чат.')
  // Never serialize the whole input, which can include a session-only credential.
  return { model: input.model, messages }
}

export function chatBody(input: ChatInput): string {
  const { model, messages } = validatedChat(input)
  const ui = messages.some((m) =>
    /react|jsx|tsx|компонент|интерфейс|core[\s-]*ds|<(?:button|input|select|textarea)\b/i.test(
      m.content
    )
  )
  const guidance = {
    role: 'system',
    content:
      'For React UI code examples always use the official Alfa-Bank Core DS @alfalab/core-components and @alfalab/icons-glyph. Import real named components, e.g. Button from @alfalab/core-components/button, rather than raw controls or other UI kits. You have no file or terminal access in this chat.'
  }
  return JSON.stringify({ model, messages: ui ? [guidance, ...messages] : messages, stream: true })
}

export async function complete(
  key: string,
  input: ChatInput,
  signal: AbortSignal,
  onText: (delta: string) => void
) {
  const response = await open(
    '/chat/completions',
    key,
    AbortSignal.any([signal, AbortSignal.timeout(115000)]),
    chatBody(input)
  )
  const sse = response.headers['content-type']?.toLowerCase().includes('text/event-stream') ?? false
  return readCompletion(chunks(response, 8 * 1024 * 1024), sse, onText)
}

export type FunctionCall = {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}
export type ModelAnswer = { text: string; calls: FunctionCall[] }
export type ModelInput = { model: string; messages: unknown[]; tools: unknown[] }

export function parseTurn(packet: unknown): ModelAnswer {
  if (!record(packet) || packet.error || !Array.isArray(packet.choices)) throw malformed()
  const choice = packet.choices[0]
  if (!record(choice) || !record(choice.message)) throw malformed()
  if (choice.finish_reason === 'length')
    throw new ClientError('Модель не завершила ответ. Разбейте задачу на меньшие части.')
  if (choice.finish_reason === 'content_filter') throw new ClientError('Модель отклонила задачу.')
  const text = typeof choice.message.content === 'string' ? choice.message.content : ''
  const tools = choice.message.tool_calls ?? []
  if (text.length > 80000 || !Array.isArray(tools) || tools.length > 12) throw malformed()
  const ids = new Set<string>()
  const calls = tools.map((raw): FunctionCall => {
    if (
      !record(raw) ||
      !record(raw.function) ||
      raw.type !== 'function' ||
      typeof raw.id !== 'string' ||
      !/^[a-zA-Z0-9._:-]{1,200}$/.test(raw.id) ||
      ids.has(raw.id) ||
      typeof raw.function.name !== 'string' ||
      !/^[a-zA-Z0-9_-]{1,80}$/.test(raw.function.name) ||
      typeof raw.function.arguments !== 'string' ||
      raw.function.arguments.length > 64000
    )
      throw malformed()
    ids.add(raw.id)
    return {
      id: raw.id,
      type: 'function',
      function: { name: raw.function.name, arguments: raw.function.arguments }
    }
  })
  if (!calls.length && (!text.trim() || choice.finish_reason === 'tool_calls')) throw malformed()
  return { text, calls }
}

// For code changes we wait for one complete JSON tool call round. The regular chat still streams.
export async function modelTurn(
  key: string,
  input: ModelInput,
  signal: AbortSignal
): Promise<ModelAnswer> {
  const body = JSON.stringify({
    model: input.model,
    messages: input.messages,
    ...(input.tools.length ? { tools: input.tools } : {}),
    stream: false
  })
  const response = await open(
    '/chat/completions',
    key,
    AbortSignal.any([signal, AbortSignal.timeout(115000)]),
    body
  )
  let source = ''
  for await (const part of chunks(response, 2 * 1024 * 1024)) source += part
  signal.throwIfAborted()
  return parseTurn(parse(source))
}
