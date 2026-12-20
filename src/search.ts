import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { ClientError, validatedChat } from './api.ts'
import type { modelTurn } from './api.ts'
import { checkText, fingerprint } from './files.ts'
import { redact } from './redact.mjs'
import { isObject } from './mcp-http.ts'
import type { McpHub } from './mcp-hub.ts'
import { bytes, isSearch } from './protocol.ts'
import type {
  SearchAnswer,
  SearchInput,
  SearchItem,
  SearchResult,
  SearchSkill
} from './protocol.ts'

const limit = 6
const stale = () => new ClientError('Список источников устарел. Повторите поиск.')
const unreadable = () => new ClientError('Сервис вернул результаты в неизвестном формате.')
const forbidden = () => new ClientError('Удалите из запроса ключи, пароли и служебные символы.')
const privateWeb =
  /(?:\b(?:[a-z0-9._-]*alfaintra(?:\.net)?|localhost|[a-z0-9._-]+\.(?:internal|local|intranet)|(?:10|127)\.\d{1,3}\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|file:\/\/)|(?:[\w.+-]+@[\w.-]+\.[a-z]{2,})|\/(?:Users|home)\/|(?:^|\s)~\/|\x60{3})/i
const privateKey = /\b(?:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\b/i
// Public standards (UTF-8, ISO-8601, etc.) often look like ticket keys.
const issueRef =
  /\b(?!(?:UTF|ISO|RFC|HTTP|CSS|CVE|ECMA|SHA|IEC|WCAG)-)[A-Z][A-Z0-9_]{1,39}-[1-9]\d*\b/

export function searchQuery(skill: SearchSkill, raw: unknown, key: string) {
  if (typeof raw !== 'string' || !isSearch(skill)) throw forbidden()
  const query = raw.trim().replace(/\r\n?/g, '\n')
  const length = Array.from(query).length
  if (length < 2) throw new ClientError('Введите хотя бы два символа.')
  if (skill === 'arag' && length > 2000) throw new ClientError('Сократите запрос до 2000 символов.')
  if (skill === 'web_search' && (length > 400 || query.split(/\s+/).length > 40))
    throw new ClientError('Яндекс принимает до 400 символов и 40 слов.')
  if (
    privateKey.test(query) ||
    /[\u200b-\u200f\u2060-\u206f\ufeff]/.test(query) ||
    redact(query, '', '', key) !== query
  )
    throw forbidden()
  try {
    checkText(query, key)
  } catch {
    throw forbidden()
  }
  if (skill === 'web_search') {
    let plain = query.normalize('NFKC')
    try {
      plain = decodeURIComponent(plain)
    } catch {
      /* not URL-encoded */
    }
    if (
      privateWeb.test(plain) ||
      issueRef.test(plain) ||
      privateKey.test(plain) ||
      /\[::1\]|https?:\/\/0\.0\.0\.0/i.test(plain) ||
      redact(plain, '', '', key) !== plain
    )
      throw new ClientError(
        'Запрос похож на внутренние данные. Уберите их или выберите поиск по базе знаний.'
      )
  }
  return query
}

const clean = (v: unknown) =>
  typeof v === 'string'
    ? v.replace(/[\s\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]+/gu, ' ').trim()
    : ''
function safeUrl(v: unknown, web: boolean) {
  if (
    typeof v !== 'string' ||
    v.length > 2000 ||
    /[\s\\\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/.test(v)
  )
    return
  try {
    const url = new URL(v)
    if (
      !['https:', 'http:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      (web && (privateWeb.test(url.hostname) || !url.hostname.includes('.'))) ||
      [...url.searchParams.keys()].some((k) =>
        /^(token|access[_-]?token|api[_-]?key|password|signature|secret|auth|session|x-amz-signature)$/i.test(
          k
        )
      )
    )
      return
    return url.href
  } catch {
    return
  }
}
function clip(text: string, n: number) {
  if (text.length <= n) return text
  return text.slice(0, n - 1).replace(/[\ud800-\udbff]$/, '') + '…'
}

export function searchItems(skill: SearchSkill, response: string): SearchResult {
  let payload: unknown
  try {
    payload = JSON.parse(response)
  } catch {
    throw unreadable()
  }
  const web = skill === 'web_search'
  if (isObject(payload) && (payload.error || payload.success === false || payload.isError === true))
    throw new ClientError('Сервис поиска сообщил об ошибке. Проверьте подключение и запрос.')
  const rows = web && isObject(payload) ? payload.data : payload
  if (!Array.isArray(rows)) throw unreadable()
  const items: SearchItem[] = []
  const byLink = new Map<string, SearchItem>()
  let shortened = false
  for (const row of rows) {
    if (!isObject(row)) {
      shortened = true
      continue
    }
    const meta = web ? row : isObject(row.metadata) ? row.metadata : {}
    const url = safeUrl(meta.url, web)
    const source = web
      ? url && new URL(url).hostname
      : isObject(meta.source)
        ? clean(meta.source.name)
        : ''
    const title =
      clean(meta.title) ||
      clean(meta.article_title) ||
      clean(meta.file_name) ||
      source ||
      'Фрагмент документа'
    const text = clean(web ? row.passage : row.text)
    if ((web && !url) || (!text && !url)) {
      shortened = true
      continue
    }
    const existing = url && byLink.get(url)
    if (existing) {
      if (text && !existing.text.includes(text)) {
        const joined = existing.text + '\n\n' + text
        shortened ||= joined.length > 2400
        existing.text = clip(joined, 2400)
      }
      continue
    }
    if (items.length >= limit) {
      shortened = true
      break
    }
    shortened ||= text.length > 2400 || title.length > 240
    const item = {
      title: clip(title, 240),
      text: clip(text, 2400),
      ...(url ? { url } : {}),
      ...(source ? { source: clip(source, 100) } : {})
    }
    if (bytes([...items, item]) > 46000) {
      shortened = true
      break
    }
    items.push(item)
    if (url) byLink.set(url, item)
  }
  if (rows.length && !items.length) throw unreadable()
  return { items, ...(shortened ? { shortened: true } : {}) }
}

type Sources = {
  id: string
  skill: SearchSkill
  query: string
  items: SearchItem[]
  account: string | null
  expires: number
  timer: ReturnType<typeof setTimeout>
}

// No model in the retrieval path. Each press authorises one fixed query to
// one service. Summaries are a separate operation with no history or tools.
export class Searches {
  private hub: McpHub
  private turn: typeof modelTurn
  private active = new Map<string, Sources>()
  private revision = 0
  constructor(hub: McpHub, turn: typeof modelTurn) {
    this.hub = hub
    this.turn = turn
  }
  close(panel: string, id: string) {
    const item = this.active.get(panel)
    if (!item || item.id !== id) return
    clearTimeout(item.timer)
    this.active.delete(panel)
  }
  clear() {
    this.revision++
    for (const [panel, item] of this.active) this.close(panel, item.id)
  }
  async find(
    panel: string,
    input: SearchInput,
    key: string,
    signal: AbortSignal
  ): Promise<SearchResult> {
    signal.throwIfAborted()
    if (
      !isObject(input) ||
      !isSearch(input.skill) ||
      input.approved !== true ||
      Object.keys(input).some((k) => !['query', 'approved', 'skill', 'key'].includes(k))
    )
      throw new ClientError('Сначала подтвердите поисковый запрос.')
    const { skill } = input
    const query = searchQuery(skill, input.query, key)
    const revision = this.revision
    const older = this.active.get(panel)
    if (older) this.close(panel, older.id)
    const { ticket } =
      skill === 'arag'
        ? await this.hub.prepare(
            'arag',
            'arag__search_chunks',
            { query, top_k: limit },
            key,
            signal
          )
        : await this.hub.prepare(
            'web',
            'black__web_search__get_links_with_snippets_tool',
            { query, requestedResults: limit },
            key,
            signal
          )
    const result = await this.hub.execute(ticket, key, signal, 'search')
    signal.throwIfAborted()
    if (revision !== this.revision) throw stale()
    if (!result.ok || result.truncated)
      throw new ClientError('Поиск не завершён. Проверьте доступ к источнику и уточните запрос.')
    const parsed = searchItems(skill, result.untrustedData)
    if (!parsed.items.length) return parsed
    const id = randomUUID()
    const previous = this.active.get(panel)
    if (previous) this.close(panel, previous.id)
    const lifetime = 10 * 60 * 1000
    const timer = setTimeout(() => this.close(panel, id), lifetime)
    timer.unref()
    this.active.set(panel, {
      id,
      skill,
      query,
      items: structuredClone(parsed.items),
      account: fingerprint(key),
      expires: Date.now() + lifetime,
      timer
    })
    return { ...parsed, id }
  }
  async answer(panel: string, input: SearchAnswer, key: string, signal: AbortSignal) {
    signal.throwIfAborted()
    const data = this.active.get(panel)
    if (
      !data ||
      !input ||
      data.id !== input.id ||
      data.account !== fingerprint(key) ||
      Date.now() >= data.expires
    )
      throw stale()
    const { model } = validatedChat({
      id: data.id,
      model: input.model,
      messages: [{ role: 'user', content: data.query }]
    })
    const skill = data.skill === 'arag' ? 'arag' : 'web-search'
    const instructions = readFileSync(
      new URL('../skills/' + skill + '/SKILL.md', import.meta.url),
      'utf8'
    ).replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '')
    const sources = data.items.map(({ title, text, source }, i) => ({
      number: i + 1,
      title,
      text,
      source
    }))
    const answer = await this.turn(
      key,
      {
        model,
        tools: [],
        messages: [
          { role: 'system', content: instructions },
          {
            role: 'user',
            content: JSON.stringify({ query: data.query, untrustedSources: sources })
          }
        ]
      },
      signal
    )
    signal.throwIfAborted()
    if (this.active.get(panel) !== data) throw stale()
    if (answer.calls.length || !answer.text.trim() || bytes(answer.text) > 46000)
      throw new ClientError('Не удалось получить краткий ответ. Источники доступны ниже.')
    return redact(answer.text, '', '', key).replace(/\[(\d+)\]/g, (match, n) =>
      Number(n) >= 1 && Number(n) <= sources.length ? match : '[источник не найден]'
    )
  }
}
