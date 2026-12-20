export const ENDPOINT = 'https://alfagen.moscow.alfaintra.net/evc-api'
export const KEY_LIMIT = 1024
export const MESSAGE_LIMIT = 56 * 1024
export const MAX_TURNS = 30
export const MAX_FIXES = 8
export const MAX_AUTO_MS = 20 * 60 * 1000

export type DshStatus = {
  state: 'login' | 'missing' | 'off' | 'ready' | 'error'
  count: number
  message?: string
}

export const GITHUB_REPO = 'IBakh-Tea/orca-alfagen'
export const stableVersion = (tag: unknown): string | undefined =>
  typeof tag === 'string' && /^v?(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/.test(tag)
    ? tag.replace(/^v/, '')
    : undefined

export function versionDifference(current: string, latest: string) {
  const installed = current.split('.').map(Number)
  return (
    latest
      .split('.')
      .map((n, i) => Number(n) - installed[i])
      .find((n) => n !== 0) ?? 0
  )
}

export const releaseUrl = (tag: string) =>
  stableVersion(tag) ? 'https://github.com/' + GITHUB_REPO + '/releases/tag/' + tag : undefined

export type UpdateIssue = 'cli' | 'access' | 'network' | 'format' | 'limit'
export type UpdateReport = { current: string; updatedFrom?: string } & (
  | { status: 'current' | 'available' | 'ahead'; tag: string; latest: string }
  | { status: 'unavailable'; reason: UpdateIssue }
)

export type ReleaseTarget = { current: string; tag: string; latest: string; commit: string }
export type InstallPreview = ReleaseTarget & { id: string }
export const installFailures = [
  'expired',
  'changed',
  'network',
  'access',
  'tools',
  'source',
  'modified',
  'permissions',
  'invalid',
  'busy',
  'host',
  'recovery',
  'reopen'
] as const
export type InstallIssue = (typeof installFailures)[number]
export type InstallResult<T> = { ok: true; data: T } | { ok: false; reason: InstallIssue }

export type Message = { role: 'user' | 'assistant'; content: string }
export type Credentials = { key?: string }
export type ChatInput = Credentials & { id: string; model: string; messages: Message[] }
export type Completion = { text: string; truncated: boolean }
export type Failure = { ok: false; error: string; auth?: boolean }
export type Result<T> = { ok: true; data: T } | Failure

// Project paths stay on the desktop. The model sees only paths relative to this root.
export type Folder = { workspace: string; path: string }
export type Project = Folder & { identity: string }
// History contains display text only. Never serialize a live agent task or a permission.
export type SavedPair = { query: string; answer: string }
export type ChatInfo = { id: string; model: string; project?: Project; draft: string }
export type SavedChat = ChatInfo & { updated: number; turns: SavedPair[]; shortened?: boolean }
export type ChatPage = { revision: string; chats: SavedChat[]; next?: number }
export type ChatEdit =
  { type: 'save'; chat: ChatInfo; pair?: SavedPair } | { type: 'delete'; id: string }
export type ChatPart = Credentials & {
  revision: string
  offset: number
  data: string
  more: boolean
}
export type ChatSaved = { revision: string; removed: string[]; shortened?: boolean }
export const HISTORY_LIMIT = 100
export const HISTORY_PAIRS = 100
export const HISTORY_BYTES = 384 * 1024
export const HISTORY_PART = 14000
export const chatScope = (model: string, project?: Project) =>
  JSON.stringify([model, project?.path, project?.workspace, project?.identity])

export type BrowserPage = Folder & {
  parent: string | null
  children: string[]
  selectable: boolean
  limited: boolean
}
export type Operation = { offset: number; before: string; after: string }
export type Change = {
  path: string
  original: string | null
  proposed: string
  edits: Operation[]
}
export type Review = {
  change: Change
  patch: string
  added: number
  removed: number
}
export type Command = { command: string; check: boolean; purpose: string }
export type CommandResult = {
  command: string
  exitCode: number | null
  timedOut: boolean
  output: string
  truncated: boolean
  durationMs: number
  closeFailed?: boolean
  noTests?: boolean
}
export type Decision = { command: string; approved: boolean }
export const services = {
  jira: 'Jira',
  confluence: 'Confluence',
  bitbucket: 'Bitbucket',
  web: 'Яндекс · Websearch',
  exchange: 'Exchange',
  arag: 'AdvancedRAG'
} as const
export type Service = keyof typeof services
export type HubStatus = {
  connected: boolean
  servers: { id: Service; names?: string[]; error?: string }[]
}
// The Jira facade omits MCP readOnlyHint for these known read operations.
const jiraReadTools: Record<string, string> = {
  getIssueEditableFields: 'Проверить поля задачи',
  jira_get_issues: 'Прочитать задачи',
  jira_describe_field: 'Проверить тип и значения поля',
  jira_user_search: 'Найти пользователя Jira',
  jira_search: 'Найти задачи в Jira',
  normalizeJqlFields: 'Проверить поля запроса JQL',
  getFixVersions: 'Получить список версий',
  getCheckListState: 'Прочитать чек-лист',
  jira_get_ternary_checklist: 'Прочитать чек-лист',
  jira_get_issue_changelog: 'Прочитать историю задачи',
  listChildWork: 'Найти дочерние работы',
  listChildWorkOptions: 'Проверить параметры дочерних работ'
}
export const jiraReadTitle = (name: string) =>
  Object.hasOwn(jiraReadTools, name) ? jiraReadTools[name] : undefined
export const jiraCommands = {
  create_issue: {
    label: 'Создать задачу',
    hint: 'Укажите проект и опишите результат. Перед созданием вы увидите все поля.'
  },
  move_issue: {
    label: 'Изменить статус',
    hint: 'Введите ключ или ссылку на задачу и нужный статус. Например, DEMO-42 в REVIEW.'
  },
  my_issues: {
    label: 'Мои задачи',
    hint: 'Все незавершённые задачи, где вы исполнитель. По умолчанию поиск идёт по всем доступным проектам.'
  }
} as const
export type JiraSkill = keyof typeof jiraCommands
export function jiraCommand(message: string): JiraSkill | undefined {
  const command = /^\/([a-z_]+)(?=\s|$)/i.exec(message.trimStart())?.[1].toLowerCase()
  return command && Object.hasOwn(jiraCommands, command) ? (command as JiraSkill) : undefined
}
export const searchCommands = {
  arag: {
    label: 'База знаний',
    source: 'AdvancedRAG',
    hint: 'Найдите внутренние документы по теме или задайте вопрос.',
    example: 'Как оформить критерии приёмки для User Story?'
  },
  web_search: {
    label: 'Поиск в интернете',
    source: 'Яндекс',
    hint: 'Введите общедоступный запрос без данных компании и личной информации.',
    example: 'Как работает AbortSignal.timeout в JavaScript?'
  }
} as const
export type SearchSkill = keyof typeof searchCommands
export const isSearch = (s: unknown): s is SearchSkill => s === 'arag' || s === 'web_search'
export const panelCommands = { ...jiraCommands, ...searchCommands }
export type PanelSkill = keyof typeof panelCommands
export function panelCommand(message: string): PanelSkill | undefined {
  const command = /^\/([a-z_]+)(?=\s|$)/i.exec(message.trimStart())?.[1].toLowerCase()
  return isSearch(command) ? command : jiraCommand(message)
}
export type SearchInput = Credentials & { skill: SearchSkill; query: string; approved: true }
export type SearchItem = { title: string; text: string; source?: string; url?: string }
export type SearchResult = { items: SearchItem[]; shortened?: boolean; id?: string }
export type SearchAnswer = Credentials & { id: string; model: string }
export const mineProject = (v: unknown): v is string =>
  typeof v === 'string' && (v === '' || /^[A-Z][A-Z0-9_]{0,63}$/.test(v))
export function mineQuery(project: string) {
  if (!mineProject(project)) throw new Error('Некорректный ключ проекта Jira.')
  return (
    'assignee = currentUser() AND statusCategory != Done' +
    (project ? ' AND project = "' + project + '"' : '') +
    ' ORDER BY priority DESC, updated DESC, key ASC'
  )
}
export type MyIssue = {
  key: string
  summary: string
  status: string
  type: string
  priority?: string
  due?: string
}
export type MyIssuesInput = { approved: true; project: string } | { next: string }
export type MyIssuesPage = { items: MyIssue[]; total?: number; next?: string; warning?: string }
export type JiraSource = {
  key: string
  type?: string
  status?: string
  summary?: string
  done?: boolean
}
export type JiraReview = {
  kind: 'create' | 'transition' | 'flag' | 'comment'
  consent: string
  expiresAt?: number
  source?: JiraSource
  fields?: Record<string, string>
  warnings: string[]
  batch?: {
    total: number
    position: number
    created?: string[]
    hierarchy?: boolean
    next: { name: string; parameters: string; parent?: number }[]
  }
}
export type HubPrompt = {
  id: string
  service: Service
  name: string
  parameters: string
  description: string
  readOnly: boolean
  jira?: JiraReview
  planRead?: { created: string[]; position: number; total: number }
}
export type HubDecision = { id: string; approved: boolean; jiraConsent?: string; revise?: boolean }
export function jiraDraft(prompt: HubPrompt, expired = false) {
  const reason = expired ? 'Время подтверждения истекло.' : 'Эта версия не отправлена.'
  const cards = [prompt, ...(prompt.jira?.batch?.next || [])]
  const drafts = cards.map((card, i) => {
    const { name, parameters } = card
    const parent = 'parent' in card ? card.parent : undefined
    const data = JSON.parse(parameters)
    const label = [
      data.projectKey || data.issueKey,
      data.summary || data.epicName || data.transitionName
    ]
      .filter(Boolean)
      .join(' · ')
    const line = prompt.jira?.batch?.hierarchy
      ? 'Карточка ' +
        ((prompt.jira.batch.position || 1) + i) +
        (parent ? ' · родитель №' + parent : '') +
        '\n'
      : ''
    return (
      line +
      (label ? label + '\n' : '') +
      '\x60\x60\x60' +
      name +
      '\n' +
      parameters +
      '\n\x60\x60\x60'
    )
  })
  return (
    reason +
    (expired ? ' Текущий запрос не отправлен.' : '') +
    ' Напишите, что исправить. Для новой версии потребуется подтверждение.\n\nЧерновик\n' +
    drafts.join('\n\n')
  )
}
export type WebConfig = {
  target: string
  viewport: 'desktop' | 'mobile' | 'both'
  scenario: string
  expected: string
  interactive: boolean
  server?: string
  autoPort?: boolean
  serverProof?: string
}
export type WebView = {
  device: 'desktop' | 'mobile'
  width: number
  height: number
  title: string
  steps: string[]
  issues: string[]
  observed?: string
  screenshot?: string
  note?: string
}
export type WebReport = {
  target: string
  autoPort?: boolean
  resolvedTarget?: string
  serverMode?: 'existing' | 'started'
  serverStopped?: boolean
  views: WebView[]
  status: 'passed' | 'failed' | 'blocked'
  summary: string
  durationMs: number
  note?: string
}
// Only report the port observed by the runner, never a framework default
// or the internal proxy URL. Manually entered addresses stay local.
export function detectedServer(report: WebReport) {
  if (!report.autoPort || !report.serverMode || !report.resolvedTarget) return
  const found = /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):(\d{4,5})\//i.exec(
    report.resolvedTarget
  )
  if (!found) return
  const port = Number(found[1])
  if (port < 1024 || port > 65535) return
  const temporary = report.serverMode === 'started'
  return { port, temporary, ...(temporary && report.serverStopped ? { stopped: true } : {}) }
}
export type Finding = { path: string; line: number; message: string }
export type Audit = {
  scanned: number
  react: number
  core: number
  affected: number
  skipped: number
  findings: Finding[]
  limited: boolean
  issueCount: number
}
export type Batch = { id: string; pass: number }
export type AgentStart = ChatInput & {
  project: Project
  mcp?: boolean
  preferred?: string
  verify?: string
  auto?: string
  browser?: WebConfig
  checkBrowser?: boolean
  intent?: string
}
export type HubChatStart = ChatInput & { hubChat: true; jiraSkill?: JiraSkill; offline?: boolean }
export type AgentNext = Credentials & {
  run: string
  decision?: Decision
  hubDecision?: HubDecision
}
export type AgentReply = {
  step: number
  actions: string[]
  result?: CommandResult
  web?: WebReport
  checkingBrowser?: boolean
} & (
  | { more: true; run: string; command?: Command; hubPrompt?: HubPrompt }
  | {
      more: false
      text: string
      reviews: Review[]
      verify?: Command
      batch?: Batch
      paused?: string
      issues?: Finding[]
    }
)

declare module 'orca' {
  interface PluginRequests {
    'updates.check': { output: UpdateReport }
    'updates.review': { input: { tag: string }; output: InstallResult<InstallPreview> }
    'updates.cancel': { input: { id: string }; output: null }
    'updates.install': { input: { id: string; approved: true }; output: InstallResult<null> }
    'dsh.status': { input: undefined; output: DshStatus }
    'dsh.set': { input: { enabled: boolean; confirmed: true }; output: DshStatus }
    'history.read': {
      input: Credentials & { offset?: number; revision?: string }
      output: Result<ChatPage>
    }
    'history.write': { input: ChatPart; output: Result<ChatSaved | null> }
    'history.clear': {
      input: Credentials & { confirmed: true; revision?: string }
      output: Result<ChatSaved>
    }
    'account.status': { output: Result<{ saved: boolean; canSave: boolean }> }
    'account.forget': { output: Result<null | { dshWarning: string }> }
    'mcp.status': { output: Result<HubStatus> }
    'mcp.connect': { input: { key?: string }; output: Result<HubStatus> }
    'mcp.forget': { output: Result<null> }
    'search.find': { input: SearchInput; output: Result<SearchResult> }
    'search.answer': { input: SearchAnswer; output: Result<string> }
    'search.close': { input: { id: string }; output: Result<null> }
    'jira.mine': { input: MyIssuesInput; output: Result<MyIssuesPage> }
    'jira.mine.cancel': { input: { next: string }; output: Result<null> }
    models: {
      input: Credentials & { remember?: boolean }
      output: Result<string[]>
    }
    chat: { input: ChatInput; output: Result<Completion> }
    'project.browse': { input: { path?: string; workspace?: string }; output: Result<BrowserPage> }
    'project.select': { input: Folder; output: Result<Project> }
    'project.check': {
      input: Credentials & { project: Project; command?: string }
      output: Result<Command | null>
    }
    'project.change': {
      input: { project: Project; change: Change; undo: boolean }
      output: Result<null>
    }
    'project.audit': { input: Credentials & { project: Project }; output: Result<Audit> }
    'browser.config': {
      input: Credentials & {
        project: Project
        config?: WebConfig
        allowServer?: boolean
        previous?: Pick<WebConfig, 'server' | 'serverProof'>
      }
      output: Result<{ config: WebConfig; servers: string[]; grantValid?: boolean }>
    }
    'auto.start': {
      input: Credentials & { project: Project; model: string; command: string; browser?: WebConfig }
      output: Result<{ task: string }>
    }
    'auto.apply': { input: { task: string; batch: string }; output: Result<{ pass: number }> }
    'auto.end': { input: { task: string }; output: Result<null> }
    'auto.preflight': {
      input: { project: Project; changes: { path: string; proposed: string }[] }
      output: Result<null>
    }
    'agent.step': { input: AgentStart | HubChatStart | AgentNext; output: Result<AgentReply> }
    'agent.cancel': { input: { run: string }; output: Result<null> }
  }
  interface PluginPanelEvents {
    'chat.delta': { id: string; text: string }
  }
}

export function bytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length
}

// The host limits requests to 64 KiB. Keep space for the transport, model ID and credential.
// Never split a turn or silently shorten the new prompt.
export function context(history: Message[], prompt: string) {
  const messages: Message[] = [{ role: 'user', content: prompt }]
  let size = bytes(messages)
  if (size > MESSAGE_LIMIT) return null
  for (let i = history.length - 2; i >= 0 && messages.length <= 2 * MAX_TURNS - 1; i -= 2) {
    const pair = history.slice(i, i + 2)
    size += bytes(pair) - 1
    if (size > MESSAGE_LIMIT) break
    messages.unshift(...pair)
  }
  return { messages, shortened: messages.length < history.length + 1 }
}
