import { homedir } from 'node:os'
import { ClientError } from './api.ts'
import { checkText, fingerprint } from './files.ts'
import { redact } from './redact.mjs'
import { bytes, services } from './protocol.ts'
import type { HubStatus, Service } from './protocol.ts'
import { hubKey, connectionError, mcpTransport, isObject, isService } from './mcp-http.ts'
import type { HubArgs, HubTool, HubTransport } from './mcp-http.ts'

type SafeStore = {
  get: () => Promise<string | null>
  set: (key: string) => Promise<void>
  forget: () => Promise<void>
}
type Cached = { time: number; items: HubTool[]; identity: string }
export type VerifiedTool = { service: Service; name: string; args: HubArgs; identity: string }
const missing = () => new ClientError('Подключите MCP в панели AlfaGen.')
const expired = () => new ClientError('Подключение MCP изменилось. Повторите запрос.')
const invalid = () => new ClientError('Проверьте параметры инструмента MCP.')
const ids = Object.keys(services) as Service[]
function safeText(value: string, key: string, api = '') {
  const clean = redact(value.replace(/[\u200b-\u200f\u2060\ufeff]/g, ''), '', homedir(), key)
  return (api ? clean.replaceAll(api, '[скрыто]') : clean).replace(
    /\b(?:x-mcp-platform-api_key|api[_-]?key|access[_-]?token|password|token|secret)["']?\s*[:=]\s*["']?[^"',\s}]+/gi,
    '[скрыто]'
  )
}
function cleanTree(value: unknown, key: string, depth = 0): unknown {
  if (depth > 16) throw invalid()
  if (Array.isArray(value)) return value.map((v) => cleanTree(v, key, depth + 1))
  if (isObject(value))
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [safeText(k, key), cleanTree(v, key, depth + 1)])
    )
  if (typeof value === 'string') return safeText(value, key)
  return value
}
function validateArgs(args: HubArgs, schema: Record<string, unknown>, key: string, api: string) {
  const src = JSON.stringify(args)
  if (!isObject(args) || bytes(args) > 14000 || src.includes(key) || (api && src.includes(api)))
    throw invalid()
  const scan = (v: unknown, level: number) => {
    if (level > 12) throw invalid()
    if (typeof v === 'number' && !Number.isFinite(v)) throw invalid()
    if (typeof v === 'string') {
      if (
        v.includes(key) ||
        (api && v.includes(api)) ||
        /[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/.test(v)
      )
        throw invalid()
      checkText(v, key)
    }
    if (Array.isArray(v)) for (const element of v) scan(element, level + 1)
    else if (isObject(v))
      for (const [name, n] of Object.entries(v)) {
        if (
          /^(?:__proto__|constructor|prototype|authorization|cookie|set-cookie|x-mcp-platform-api_key|password|secret|access[_-]?token|api[_-]?key)$/i.test(
            name
          )
        )
          throw invalid()
        scan(name, level + 1)
        scan(n, level + 1)
      }
  }
  scan(args, 0)
  if (Array.isArray(schema.required))
    for (const prop of schema.required) {
      if (typeof prop !== 'string' || !Object.hasOwn(args, prop))
        throw new ClientError(
          'Не все обязательные поля MCP заполнены. Запросите схему инструмента.'
        )
    }
  const props = schema.properties
  if (isObject(props))
    for (const [name, v] of Object.entries(args)) {
      if (!Object.hasOwn(props, name)) {
        if (schema.additionalProperties === false) throw invalid()
        continue
      }
      const shape = props[name]
      if (!isObject(shape)) continue
      if (
        (shape.type === 'string' && typeof v !== 'string') ||
        (shape.type === 'boolean' && typeof v !== 'boolean') ||
        (shape.type === 'number' && typeof v !== 'number') ||
        (shape.type === 'integer' && !Number.isInteger(v)) ||
        (shape.type === 'array' && !Array.isArray(v)) ||
        (shape.type === 'object' && !isObject(v))
      )
        throw invalid()
    }
}

export class McpHub {
  private store: SafeStore
  private transport: HubTransport
  private cache = new Map<Service, Cached>()
  private revision = 0
  constructor(store: SafeStore, transport: HubTransport = mcpTransport()) {
    this.store = store
    this.transport = transport
  }
  private async key() {
    const value = await this.store.get()
    if (!value) throw missing()
    return hubKey(value)
  }
  private async load(id: Service, key: string, signal: AbortSignal) {
    const list = await this.transport.list(id, key, signal)
    signal.throwIfAborted()
    if (!list.length) throw new ClientError('Сервис не предоставил инструменты.')
    return {
      time: Date.now(),
      identity: fingerprint(key)!,
      items: list.map((t) => {
        if (t.name.includes(key)) throw invalid()
        return {
          ...t,
          description: safeText(t.description, key).slice(0, 1200),
          schema: cleanTree(t.schema, key) as Record<string, unknown>
        }
      })
    }
  }
  async status(): Promise<HubStatus> {
    const key = await this.store.get()
    const id = key ? fingerprint(key) : null
    return {
      connected: !!key,
      servers: ids.map((service) => {
        const cached = this.cache.get(service)
        return cached && cached.identity === id
          ? { id: service, names: cached.items.map((t) => t.name) }
          : { id: service }
      })
    }
  }
  async connect(input: string | undefined, signal: AbortSignal): Promise<HubStatus> {
    const revision = ++this.revision
    const key = input === undefined ? await this.key() : hubKey(input)
    const loaded = new Map<Service, Cached>()
    const statuses = await Promise.all(
      ids.map(async (id) => {
        try {
          const item = await this.load(id, key, signal)
          loaded.set(id, item)
          return { id, names: item.items.map((t) => t.name) }
        } catch (e) {
          signal.throwIfAborted()
          return { id, error: connectionError(e).message }
        }
      })
    )
    signal.throwIfAborted()
    if (!loaded.size) throw new ClientError(statuses[0].error || 'Ни один сервис MCP не ответил.')
    if (revision !== this.revision) throw expired()
    if (input !== undefined) await this.store.set(key)
    if (revision !== this.revision) throw expired()
    this.cache = loaded
    return { connected: true, servers: statuses }
  }
  async forget() {
    this.revision++
    this.cache.clear()
    await this.store.forget()
  }
  private async catalog(id: Service, signal: AbortSignal) {
    if (!isService(id)) throw invalid()
    const key = await this.key()
    const cached = this.cache.get(id)
    if (cached && cached.identity === fingerprint(key) && Date.now() - cached.time < 10 * 60 * 1000)
      return cached
    const fresh = await this.load(id, key, signal)
    this.cache.set(id, fresh)
    return fresh
  }
  async list(id: Service, signal: AbortSignal) {
    const cache = await this.catalog(id, signal)
    return cache.items
  }
  async prepare(service: Service, name: string, args: HubArgs, api: string, signal: AbortSignal) {
    const { items, identity } = await this.catalog(service, signal)
    const tool = items.find((t) => t.name === name)
    if (!tool) throw new ClientError('Инструмента нет в каталоге MCP. Используйте mcp_tools.')
    const key = await this.key()
    if (fingerprint(key) !== identity) throw expired()
    validateArgs(args, tool.schema, key, api)
    return { tool, ticket: { service, name, args: structuredClone(args), identity } }
  }
  async execute(
    ticket: VerifiedTool,
    api: string,
    signal: AbortSignal,
    format: 'text' | 'search' = 'text'
  ) {
    const key = await this.key()
    if (fingerprint(key) !== ticket.identity) throw expired()
    const cache = this.cache.get(ticket.service)
    const tool = cache?.items.find((t) => t.name === ticket.name)
    if (!tool || cache?.identity !== ticket.identity) throw expired()
    validateArgs(ticket.args, tool.schema, key, api)
    signal.throwIfAborted()
    const result = await this.transport.call(ticket.service, key, ticket.name, ticket.args, signal)
    signal.throwIfAborted()
    if (format === 'search' && (ticket.service === 'web' || ticket.service === 'arag')) {
      // The response can be larger than the model's limit. Filter each value
      // separately to preserve the JSON structure. Only a small projection
      // of this document leaves the worker.
      let payload = ''
      if (!result.failed && !result.truncated) {
        try {
          payload = JSON.stringify(JSON.parse(result.text), (_, value) =>
            typeof value === 'string' ? safeText(value, key, api) : value
          )
        } catch {
          /* The search reader reports unexpected formats separately. */
        }
      }
      return { ok: !result.failed, untrustedData: payload, truncated: result.truncated }
    }
    const content = safeText(result.text, key, api)
    const limit = 24000
    return {
      ok: !result.failed,
      untrustedData: content.slice(0, limit),
      truncated: result.truncated || content.length > limit
    }
  }
}
