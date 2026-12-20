import { issueDto } from './jira-dto.ts'
import { randomUUID } from 'node:crypto'
import { ClientError } from './api.ts'
import { isObject } from './mcp-http.ts'
import { bytes, mineProject, mineQuery } from './protocol.ts'
import type { McpHub } from './mcp-hub.ts'
import type { MyIssue, MyIssuesPage, MyIssuesInput } from './protocol.ts'

const selected = ['key', 'summary', 'issuetype', 'status', 'priority', 'duedate']
const required = ['assignee', 'statusCategory', 'updated', ...selected]
const lifetime = 150_000

type Search = {
  identity: string
  project: string
  fields: string[]
  start: number
  limit: number
  total?: number
  seen: Set<string>
}
type Pending = {
  panel: string
  search: Search
  timer: ReturnType<typeof setTimeout>
  expires: number
}
const stale = () => new ClientError('Поиск устарел или изменилось подключение. Обновите список.')
const invalid = () => new ClientError('Не удалось прочитать страницу Jira. Обновите список.')
const invalidFields = () =>
  new ClientError('Jira не подтвердила системные поля фильтра. Поиск остановлен.')
const changed = 'Во время поиска список изменился. Показаны не все задачи. Обновите список.'
const clean = (v: unknown) =>
  typeof v === 'string'
    ? v.replace(/[\s\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]+/g, ' ').trim()
    : ''
const map = (v: unknown) => (isObject(v) ? v : {})
const named = (v: unknown) => clean(v) || clean(map(v).name)
const number = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
function decode(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    throw invalid()
  }
}

// Only exact system fields may confirm the fixed query. Never interpolate a
// display name, custom-field alias, operator or expression returned by MCP.
function acceptedFields(data: unknown, names: string[]) {
  if (!Array.isArray(data)) throw invalidFields()
  const ids = new Map<string, string>()
  for (const name of names) {
    const row = data.find((v) => isObject(v) && v.inputFieldName === name)
    if (!row || row.exists === false || !Array.isArray(row.matchedFields)) throw invalidFields()
    const exact = row.matchedFields.find(
      (f: unknown) =>
        isObject(f) &&
        f.customField !== true &&
        clean(f.jqlName).toLowerCase() === name.toLowerCase() &&
        f.value === name
    )
    if (!exact) throw invalidFields()
    const operators = map(row.operatorCheck).allowedOperators
    const op =
      name === 'statusCategory' ? '!=' : name === 'assignee' || name === 'project' ? '=' : ''
    if (op && Array.isArray(operators) && !operators.includes(op)) throw invalidFields()
    ids.set(name, exact.value)
  }
  return selected.map((field) => ids.get(field)!)
}

function issue(raw: unknown, project: string): MyIssue {
  const value = typeof raw === 'string' && raw.trim().startsWith('{') ? decode(raw) : raw
  const obj = typeof value === 'string' ? issueDto(value) : map(value)
  if (!obj) throw invalid()
  const fields: Record<string, unknown> = { ...obj, ...map(map(obj).fields) }
  const extra = map(fields.customFields)
  const key = clean(fields.key || fields.issueKey).toUpperCase()
  const summary = clean(fields.summary)
  const type = named(fields.issuetype || fields.issueType || fields.type)
  const status = named(fields.status)
  const priority = named(fields.priority || extra.priority)
  const due = clean(fields.duedate || fields.due || extra.duedate)
  if (
    !/^[A-Z][A-Z0-9_]*-[1-9]\d*$/.test(key) ||
    (project && !key.startsWith(project + '-')) ||
    !summary ||
    !status ||
    !type ||
    map(map(fields.status).statusCategory).key === 'done'
  )
    throw invalid()
  return {
    key,
    summary,
    status,
    type,
    ...(priority && priority !== 'null' ? { priority } : {}),
    ...(/^\d{4}-\d\d-\d\d$/.test(due) ? { due } : {})
  }
}

// A continuation can read only the next page of the approved query in its
// original panel. Model tools, arbitrary JQL and caller-supplied offsets never
// enter this channel. An idle or cancelled search retains no issue bodies.
export class MyIssues {
  private hub: McpHub
  private pending = new Map<string, Pending>()
  constructor(hub: McpHub) {
    this.hub = hub
  }
  cancel(panel: string, next: string) {
    const entry = this.pending.get(next)
    if (!entry || entry.panel !== panel) return
    clearTimeout(entry.timer)
    this.pending.delete(next)
    if (Date.now() < entry.expires) return entry.search
  }
  private pause(panel: string, search: Search, items: MyIssue[] = []): MyIssuesPage {
    const next = randomUUID()
    const timer = setTimeout(() => this.pending.delete(next), lifetime)
    timer.unref()
    this.pending.set(next, { panel, search, timer, expires: Date.now() + lifetime })
    return { next, items, ...(search.total !== undefined ? { total: search.total } : {}) }
  }
  async step(panel: string, input: MyIssuesInput, signal: AbortSignal): Promise<MyIssuesPage> {
    signal.throwIfAborted()
    if (!isObject(input)) throw stale()
    if ('next' in input) {
      if (typeof input.next !== 'string' || Object.keys(input).length !== 1) throw stale()
      const search = this.cancel(panel, input.next)
      if (!search) throw stale()
      return this.page(panel, search, signal)
    }
    if (Object.keys(input).length !== 2 || input.approved !== true || !mineProject(input.project))
      throw new ClientError(
        'Подтвердите чтение своих задач для выбранного проекта или всех проектов.'
      )
    const project = input.project
    const names = project ? [...required, 'project'] : required
    const { ticket } = await this.hub.prepare(
      'jira',
      'normalizeJqlFields',
      { fields: names.map((fieldName) => ({ fieldName })) },
      '',
      signal
    )
    const result = await this.hub.execute(ticket, '', signal)
    if (!result.ok || result.truncated) throw invalidFields()
    const fields = acceptedFields(decode(result.untrustedData), names)
    return this.pause(panel, {
      identity: ticket.identity,
      project,
      fields,
      start: 0,
      limit: 25,
      seen: new Set()
    })
  }
  private async page(panel: string, search: Search, signal: AbortSignal): Promise<MyIssuesPage> {
    const { fields, project, start, limit } = search
    const { ticket } = await this.hub.prepare(
      'jira',
      'jira_search',
      {
        jql: mineQuery(project),
        fields,
        start,
        limit,
        expand: '',
        projects_filter: project
      },
      '',
      signal
    )
    if (ticket.identity !== search.identity) throw stale()
    const result = await this.hub.execute(ticket, '', signal)
    if (!result.ok)
      throw new ClientError('Jira не выполнила поиск. Проверьте подключение и доступ к проекту.')
    const smaller = () => {
      if (limit === 1)
        throw new ClientError(
          'Запись Jira слишком велика для безопасного просмотра. Список неполный.'
        )
      search.limit = Math.max(1, Math.floor(limit / 2))
      return this.pause(panel, search)
    }
    if (result.truncated) return smaller()
    const data = decode(result.untrustedData)
    if (
      !isObject(data) ||
      !Array.isArray(data.issues) ||
      !number(data.total) ||
      !number(data.startAt) ||
      data.startAt !== start ||
      data.issues.length > limit ||
      (data.maxResults !== undefined &&
        (!number(data.maxResults) || data.maxResults < data.issues.length))
    )
      throw invalid()
    const total = search.total ?? data.total
    if (total !== data.total || start + data.issues.length > total)
      return { total, items: [], warning: changed }
    if (!data.issues.length && start < total) throw invalid()
    const rows = data.issues.map((v: unknown) => issue(v, project))
    if (bytes(rows) > 48000) return smaller()
    const items: MyIssue[] = []
    for (const row of rows) {
      if (search.seen.has(row.key)) continue
      items.push(row)
      search.seen.add(row.key)
    }
    if (items.length !== rows.length) return { items, total, warning: changed }
    search.total = total
    // Count actual rows, even if the Jira server silently lowered maxResults.
    search.start += rows.length
    if (search.start < total) return this.pause(panel, search, items)
    return { items, total }
  }
}
