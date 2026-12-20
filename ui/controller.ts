import {
  context,
  detectedServer,
  panelCommand,
  isSearch,
  jiraCommands,
  jiraDraft,
  mineProject,
  MAX_FIXES,
  MAX_AUTO_MS
} from '../src/protocol.ts'
import type {
  AgentNext,
  AgentReply,
  AgentStart,
  Audit,
  BrowserPage,
  Command,
  CommandResult,
  Decision,
  DshStatus,
  Finding,
  HubStatus,
  HubChatStart,
  HubDecision,
  HubPrompt,
  JiraSkill,
  SearchSkill,
  UpdateReport,
  InstallIssue,
  InstallPreview,
  Message,
  Project,
  Review,
  WebConfig,
  WebReport,
  Result
} from '../src/protocol.ts'

import { ChatBook } from './chat-book.ts'
import type { Dialog } from './chat-book.ts'

export type FileReview = Review & {
  state: 'pending' | 'applied' | 'skipped' | 'undone'
  error?: string
}
export type Pass = {
  actions: string[]
  mcpInFlight?: boolean
  jiraSent?: boolean
  results: CommandResult[]
  web: WebReport[]
  intent?: string
  text: string
  status: string
  files: FileReview[]
  verify?: string
  autoCheck: boolean
  applied?: number
  paused?: string
  issues?: Finding[]
}
export type Turn = {
  query: string
  id: string
  verification?: string
  passes: Pass[]
  auto: boolean
  committed: boolean
  error?: string
  undone?: boolean
  note?: string
}
type Approval = { plan: Command; path: string; decide: (mode: 'no' | 'once' | 'session') => void }
type Pending = { abort: AbortController; turn?: Turn }
export const folderName = (path: string) => path.split('/').filter(Boolean).at(-1) || path
const same = (a: Project, b: Project) =>
  a.path === b.path && a.workspace === b.workspace && a.identity === b.identity

class Problem extends Error {
  auth: boolean
  constructor(message: string, auth = false) {
    super(message)
    this.auth = auth
  }
}
function requireData<T>(result: Result<T>): T {
  if (!result.ok) throw new Problem(result.error, result.auth)
  return result.data
}
function message(e: unknown) {
  if (e instanceof Problem) return e.message
  const code = (e as { code?: string })?.code
  return code === 'timeout'
    ? 'Время ожидания истекло. Проверьте состояние проекта.'
    : code === 'too_large'
      ? 'Запрос слишком большой. Разбейте задачу на части.'
      : 'Не удалось выполнить запрос. Проверьте подключение и доступность плагина.'
}
function history(dialog: Dialog): Message[] {
  return dialog.turns
    .filter((t) => t.committed)
    .slice(-30)
    .flatMap(
      (t) =>
        [
          { role: 'user', content: t.query },
          {
            role: 'assistant',
            content:
              t.passes
                .map((p) =>
                  [
                    p.text,
                    ...p.web.map((r) => {
                      const server = detectedServer(r)
                      const observed = server
                        ? ' · ' +
                          (server.stopped
                            ? 'временный сервер остановлен'
                            : server.temporary
                              ? 'временный сервер'
                              : 'работавший сервер') +
                          ' · порт ' +
                          server.port
                        : ''
                      return 'Браузер · ' + r.status + observed + ' · ' + r.summary
                    }),
                    ...p.files.map((f) => JSON.stringify(f.change.path) + ' — ' + f.state),
                    ...p.results.map(
                      (r) => r.command + ' · ' + (r.timedOut ? 'timeout' : String(r.exitCode))
                    )
                  ].join('\n')
                )
                .join('\n')
                .slice(-26000) || 'Готово'
          }
        ] as Message[]
    )
}
function newPass(): Pass {
  return {
    actions: [],
    results: [],
    web: [],
    text: '',
    status: 'Агент работает…',
    files: [],
    autoCheck: true
  }
}
function verifyText(command: string, browser?: WebConfig) {
  return (
    'Проверь код на диске' +
    (command ? ' командой ' + command : '') +
    (browser
      ? (command ? ', затем' : '') +
        ' в браузере Orca' +
        (browser.scenario ? ' по сценарию «' + browser.scenario + '»' : '')
      : '') +
    '. Объясни результат. Если проверка не прошла, найди причину и предложи исправление.'
  )
}
type InstallView =
  | { stage: 'preparing'; abort: AbortController }
  | { stage: 'confirm' | 'installing' | 'done'; preview: InstallPreview }
  | { stage: 'error'; reason: InstallIssue }

export class Controller {
  screen: 'boot' | 'account' | 'project' | 'chat' = 'boot'
  private previous: 'account' | 'chat' = 'account'
  canSave = false
  saved = false
  private temporary = ''
  get known() {
    return this.saved || !!this.temporary
  }
  private get credentials() {
    return this.temporary ? { key: this.temporary } : {}
  }
  update?: UpdateReport
  installView?: InstallView
  checkingUpdate = false
  updateTime = ''
  hiddenUpdate = ''
  connecting = false
  dsh?: DshStatus
  dshBusy = false
  private dshRevision = 0
  models: string[] = []
  model = ''
  project?: Project
  lastProject?: Project
  page?: BrowserPage
  folderBusy = false
  path = ''
  approval?: Approval
  hubApproval?: {
    prompt: HubPrompt
    decide: (approved: boolean, jiraConsent?: string, revise?: boolean) => void
  }
  hub: HubStatus = { connected: false, servers: [] }
  hubOpen = false
  hubBusy = false
  hubEnabled = false
  hubError = ''
  myIssuesProject?: string
  search?: { skill: SearchSkill; queries: Record<SearchSkill, string> }
  audit?: Audit
  error = ''
  private serial = 0
  private picker = 0
  private lookup = 0
  private watch?: { dispose(): void }
  book = new ChatBook({}, () => this.changed())
  historyOpen = false
  historyBusy = false
  historyError = ''
  pending?: Pending
  writing = false
  validating = false
  command = ''
  auto = false
  config = false
  browser?: WebConfig
  webForm?: WebConfig
  servers: string[] = []
  serverHint = ''
  photo?: { url: string; title: string }
  field = ''
  fieldError = ''
  private revision = 0
  private listeners = new Set<() => void>()
  subscribe = (update: () => void) => {
    this.listeners.add(update)
    return () => {
      this.listeners.delete(update)
    }
  }
  snapshot = () => this.revision
  changed = () => {
    this.revision++
    for (const update of this.listeners) update()
  }
  get busy() {
    return (
      !!this.pending ||
      this.writing ||
      this.validating ||
      this.hubBusy ||
      this.dshBusy ||
      this.historyBusy ||
      !!this.installView
    )
  }
  get dialog(): Dialog {
    return this.book.current(this.model, this.project)
  }
  get preview() {
    const d = this.dialog
    return d.draft.trim() ? context(history(d), d.draft.trim()) : undefined
  }
  start() {
    window.addEventListener('pagehide', () => void this.book.flush())
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) void this.book.flush()
    })
    orca.plugin.on('chat.delta', ({ id, text }) => {
      const t = this.pending?.turn
      if (t?.id === id && !this.pending?.abort.signal.aborted) {
        t.passes[0].text += text
        this.changed()
      }
    })
    void this.account()
    void this.checkUpdate()
  }
  async checkUpdate() {
    if (this.checkingUpdate || this.installView) return
    this.checkingUpdate = true
    this.changed()
    try {
      this.update = await orca.plugin.request('updates.check', undefined, { timeoutMs: 12000 })
    } catch {
      this.update = {
        current: this.update?.current || '',
        status: 'unavailable',
        reason: 'network'
      }
    } finally {
      this.checkingUpdate = false
      this.updateTime = new Date().toLocaleTimeString('ru-RU', {
        hour: '2-digit',
        minute: '2-digit'
      })
      this.changed()
    }
  }
  async prepareUpdate() {
    const update = this.update
    if (update?.status !== 'available' || this.busy || this.connecting || this.checkingUpdate)
      return
    const abort = new AbortController()
    this.installView = { stage: 'preparing', abort }
    this.changed()
    try {
      const answer = await orca.plugin.request(
        'updates.review',
        { tag: update.tag },
        { timeoutMs: 22000, signal: abort.signal }
      )
      if (abort.signal.aborted) return
      this.installView = answer.ok
        ? { stage: 'confirm', preview: answer.data }
        : { stage: 'error', reason: answer.reason }
    } catch {
      if (abort.signal.aborted) return
      this.installView = { stage: 'error', reason: 'network' }
    }
    this.changed()
  }
  closeUpdate() {
    const view = this.installView
    if (!view || view.stage === 'installing') return
    if (view.stage === 'preparing') view.abort.abort()
    if (view.stage === 'confirm')
      void orca.plugin.request('updates.cancel', { id: view.preview.id }).catch(() => {})
    this.installView = undefined
    this.changed()
    if (view.stage === 'error' && ['expired', 'changed'].includes(view.reason))
      void this.checkUpdate()
  }
  async confirmUpdate() {
    const view = this.installView
    if (view?.stage !== 'confirm') return
    const preview = view.preview
    this.installView = { stage: 'installing', preview }
    this.changed()
    try {
      await this.book.flush()
      const reply = await orca.plugin.request(
        'updates.install',
        { id: preview.id, approved: true },
        { timeoutMs: 120000 }
      )
      this.installView = reply.ok
        ? { stage: 'done', preview }
        : { stage: 'error', reason: reply.reason }
    } catch {
      // The old frame can lose its worker during the host's reload.
      this.installView = { stage: 'error', reason: 'host' }
    }
    this.changed()
  }
  private async account() {
    try {
      const data = requireData(await orca.plugin.request('account.status'))
      this.canSave = data.canSave
      this.saved = data.saved
      if (this.canSave)
        try {
          this.hub = requireData(await orca.plugin.request('mcp.status'))
          this.hubEnabled = this.hub.connected
        } catch (e) {
          this.hubError = message(e)
        }
      if (this.saved) return this.connect()
    } catch (e) {
      this.error = message(e)
    }
    this.screen = 'account'
    this.changed()
  }
  showHub(show: boolean) {
    if (this.busy || this.connecting) return
    this.hubOpen = show
    this.hubError = ''
    this.changed()
    if (show && this.hub.connected) void this.connectHub()
  }
  async connectHub(key?: string) {
    if (this.busy || this.connecting || !this.hubOpen) return
    this.hubBusy = true
    this.hubError = ''
    this.changed()
    try {
      this.hub = requireData(
        await orca.plugin.request('mcp.connect', key === undefined ? {} : { key: key.trim() }, {
          timeoutMs: 30000
        })
      )
      if (key !== undefined) this.hubEnabled = true
    } catch (e) {
      this.hubError = message(e)
    } finally {
      this.hubBusy = false
      this.changed()
    }
  }
  async forgetHub() {
    if (this.busy || !this.hubOpen) return
    this.hubBusy = true
    this.hubError = ''
    this.changed()
    try {
      requireData(await orca.plugin.request('mcp.forget'))
      this.hub = { connected: false, servers: [] }
      this.hubEnabled = false
    } catch (e) {
      this.hubError = message(e)
    } finally {
      this.hubBusy = false
      this.changed()
    }
  }
  private async readDsh() {
    if (!this.saved || this.dshBusy) return
    const revision = ++this.dshRevision
    try {
      const current = await orca.plugin.request('dsh.status', undefined, { timeoutMs: 20000 })
      if (revision === this.dshRevision) this.dsh = current
    } catch {
      if (revision === this.dshRevision)
        this.dsh = { state: 'error', count: 0, message: 'Не удалось получить состояние DSH.' }
    }
    this.changed()
  }
  async setDsh(enabled: boolean) {
    if (this.busy || this.connecting || !this.saved) return
    this.dshRevision++
    this.dshBusy = true
    this.changed()
    try {
      this.dsh = await orca.plugin.request(
        'dsh.set',
        { enabled, confirmed: true },
        { timeoutMs: 22000 }
      )
    } catch {
      this.dsh = {
        state: 'error',
        count: 0,
        message: 'Проверьте подключение DSH и повторите попытку.'
      }
    } finally {
      this.dshBusy = false
      this.changed()
    }
  }
  async connect(key?: string, remember = false) {
    if (this.connecting || this.dshBusy) return
    this.connecting = true
    this.error = ''
    this.changed()
    const save = !!key && remember && this.canSave
    try {
      await this.book.flush()
      const input = key ? { key: key.trim(), remember: save } : this.credentials
      const models = requireData(await orca.plugin.request('models', input, { timeoutMs: 20000 }))
      if (key) {
        this.saved = save
        this.temporary = save ? '' : key.trim()
      }
      this.models = models
      if (!this.book.ready || key) {
        this.book = new ChatBook(this.credentials, () => this.changed())
        const recent = await this.book.load(this.canSave)
        this.model = recent && models.includes(recent.model) ? recent.model : models[0]
        if (!this.project && recent?.project && this.model === recent.model) {
          try {
            this.setProject(await this.checkedFolder(recent.project), false)
          } catch {
            this.error =
              'Папка последнего чата недоступна или изменилась. Переписку можно прочитать в истории.'
          }
        }
        if (recent && recent.model !== this.model)
          this.error = 'Прежняя модель недоступна. Переписку можно прочитать в истории.'
      } else if (!models.includes(this.model)) this.selectModel(models[0])
      this.screen = 'chat'
    } catch (e) {
      this.screen = 'account'
      this.error = message(e)
    } finally {
      this.connecting = false
      void this.readDsh()
      this.changed()
    }
  }
  async disconnect() {
    if (this.busy || this.connecting) return
    this.connecting = true
    this.changed()
    try {
      const cleared = !this.canSave || (await this.book.clear())
      const logout = this.saved ? requireData(await orca.plugin.request('account.forget')) : null
      this.dshRevision++
      this.dsh = undefined
      this.temporary = this.model = ''
      this.error = cleared
        ? ''
        : 'Ключ отключён. Удалить историю не удалось. Войдите с тем же ключом и очистите историю вручную.'
      if (logout) this.error = [this.error, logout.dshWarning].filter(Boolean).join(' ')
      this.saved = false
      this.models = []
      this.watch?.dispose()
      this.watch = this.project = this.lastProject = this.page = undefined
      this.book = new ChatBook({}, () => this.changed())
      this.historyOpen = false
      this.historyError = ''
      this.resetSession()
      this.screen = 'account'
    } catch (e) {
      this.error = message(e)
    } finally {
      this.connecting = false
      this.changed()
    }
  }
  navigate(screen: 'account' | 'chat') {
    if (this.busy || this.connecting) return
    this.screen = screen
    if (screen === 'account') void this.readDsh()
    this.error = ''
    this.changed()
  }
  selectModel(id: string) {
    if (this.busy || this.model === id) return
    void this.book.flush()
    this.resetSession()
    this.model = id
    this.error = ''
    void this.book.save(this.dialog)
    this.changed()
  }
  resetDialog() {
    if (this.busy) return
    void this.book.flush()
    const blank = this.book.create(this.model, this.project)
    void this.book.save(blank)
    this.resetSession()
    this.error = ''
    this.changed()
  }
  private async checkedFolder(project: Project) {
    const ref = requireData(
      await orca.plugin.request('project.select', {
        workspace: project.workspace,
        path: project.path
      })
    )
    if (!same(ref, project)) throw new Problem('Папка изменилась.')
    return ref
  }
  showHistory(open: boolean) {
    if (this.busy) return
    void this.book.flush()
    this.historyOpen = open
    this.historyError = ''
    this.changed()
  }
  async openDialog(d: Dialog) {
    if (this.busy || !this.book.rows.includes(d)) return false
    this.historyBusy = true
    this.historyError = ''
    this.changed()
    try {
      if (!this.models.includes(d.model)) {
        this.historyError = 'Модель недоступна. Чат открыт только для чтения.'
        return false
      }
      const project = d.project ? await this.checkedFolder(d.project) : undefined
      this.historyBusy = false
      this.model = d.model
      this.setProject(project, false)
      void this.book.save(d)
      this.historyOpen = false
      return true
    } catch {
      this.historyError =
        'Папка изменилась или недоступна в этой рабочей области. Чат открыт только для чтения.'
      return false
    } finally {
      this.historyBusy = false
      this.changed()
    }
  }
  async deleteDialog(d?: Dialog) {
    if (this.busy) return false
    this.historyBusy = true
    this.historyError = ''
    this.changed()
    try {
      const current = !d || this.dialog === d
      const ok = d ? await this.book.remove(d) : await this.book.clear()
      if (!ok) {
        this.historyError = this.book.warning || 'Не удалось удалить переписку.'
        return false
      }
      if (current) {
        this.resetSession()
        this.error = ''
        if (d) await this.book.save(this.book.create(this.model, this.project))
      }
      return true
    } finally {
      this.historyBusy = false
      this.changed()
    }
  }
  private resetSession() {
    this.search = undefined
    this.myIssuesProject = undefined
    this.command = ''
    this.auto = false
    this.browser = undefined
    this.photo = undefined
    this.audit = undefined
    this.hideCheck()
  }
  setProject(p?: Project, remember = true) {
    if (this.busy) return
    void this.book.flush()
    this.resetSession()
    this.error = ''
    this.project = p
    if (remember && this.book.ready && this.model) void this.book.save(this.dialog)
    if (p) {
      this.lastProject = p
      this.watch?.dispose()
      this.watch = orca.on('workspace.changed', ({ context }) => {
        if (context?.workspaceId === p.workspace) return
        this.pending?.abort.abort()
        this.watch?.dispose()
        this.watch = this.project = this.lastProject = undefined
        this.picker++
        if (this.screen === 'project') this.screen = this.previous
        this.resetSession()
        this.error = 'Рабочая область сменилась. Выберите папку проекта заново.'
        this.changed()
      })
    }
    this.changed()
  }
  pick() {
    if (this.busy || this.connecting) return
    this.previous = this.screen === 'account' ? 'account' : 'chat'
    this.screen = 'project'
    this.page = undefined
    this.path = ''
    void this.browse(this.lastProject?.path)
  }
  back() {
    this.picker++
    this.screen = this.previous
    this.page = undefined
    this.folderBusy = false
    this.error = ''
    this.changed()
  }
  async browse(path?: string) {
    const id = ++this.picker
    this.error = ''
    this.folderBusy = true
    this.changed()
    try {
      const result = await orca.plugin.request('project.browse', {
        ...(path === undefined ? {} : { path }),
        ...(this.page ? { workspace: this.page.workspace } : {})
      })
      if (id !== this.picker) return
      this.page = requireData(result)
      this.path = this.page.path
    } catch (e) {
      if (id === this.picker) this.error = message(e)
    } finally {
      if (id === this.picker) {
        this.folderBusy = false
        this.changed()
      }
    }
  }
  async selectFolder() {
    if (this.folderBusy || !this.page?.selectable || this.page.path !== this.path) return
    const id = ++this.picker
    this.folderBusy = true
    this.changed()
    try {
      const result = await orca.plugin.request('project.select', {
        workspace: this.page.workspace,
        path: this.path
      })
      if (id !== this.picker) return
      this.setProject(requireData(result))
      this.back()
    } catch (e) {
      if (id === this.picker) this.error = message(e)
    } finally {
      if (id === this.picker) {
        this.folderBusy = false
        this.changed()
      }
    }
  }

  hideCheck() {
    this.lookup++
    this.validating = false
    this.config = false
    this.webForm = undefined
    this.servers = []
    this.field = this.fieldError = ''
    this.changed()
  }
  async configureBrowser() {
    if (!this.project || this.busy) return
    const id = ++this.lookup
    this.validating = true
    this.error = ''
    this.fieldError = ''
    this.changed()
    try {
      const result = await orca.plugin.request('browser.config', {
        ...this.credentials,
        ...(this.browser?.serverProof
          ? { previous: { server: this.browser.server, serverProof: this.browser.serverProof } }
          : {}),
        project: this.project
      })
      if (id !== this.lookup) return
      const data = requireData(result)
      this.servers = data.servers
      this.serverHint = data.config.target
      const current = this.browser
      const unavailable = !!current?.server && !data.servers.includes(current.server)
      this.webForm =
        current && !unavailable
          ? { ...current }
          : {
              ...data.config,
              ...(data.servers.length ? { server: data.servers[0], autoPort: true } : {})
            }
      if (!data.grantValid) delete this.webForm.serverProof
      if (unavailable || (current?.serverProof && !data.grantValid))
        this.fieldError =
          'Скрипты проекта изменились. Проверьте настройки и выберите разрешение заново.'
    } catch (e) {
      if (id === this.lookup) this.error = message(e)
    } finally {
      if (id === this.lookup) {
        this.validating = false
        this.changed()
      }
    }
  }
  editBrowser(values: Partial<WebConfig>) {
    if (!this.webForm || this.validating) return
    this.webForm = { ...this.webForm, ...values }
    if (!this.webForm.target.startsWith('http:') || !this.webForm.server) delete this.webForm.server
    this.fieldError = ''
    this.changed()
  }
  disableBrowser() {
    if (this.busy) return
    this.browser = undefined
    this.auto = false
    this.hideCheck()
  }
  async acceptBrowser(mode: 'once' | 'session', auto: boolean, allowServer = false) {
    if (!this.project || !this.webForm || this.busy) return
    const id = ++this.lookup
    this.validating = true
    this.changed()
    try {
      const result = await orca.plugin.request('browser.config', {
        ...this.credentials,
        project: this.project,
        config: this.webForm,
        allowServer: mode === 'session' && allowServer
      })
      if (id !== this.lookup) return
      const { config } = requireData(result)
      if (mode === 'once') {
        this.hideCheck()
        void this.submit('', true, { browser: config })
      } else {
        this.browser = config
        this.auto = auto
        this.hideCheck()
      }
    } catch (e) {
      if (id === this.lookup) this.fieldError = message(e)
    } finally {
      if (id === this.lookup) {
        this.validating = false
        this.changed()
      }
    }
  }
  verifyFiles(pass: Pass) {
    if (this.browser)
      return this.submit(this.command, false, { browser: this.browser, intent: pass.intent })
    if (pass.verify) return this.submit(pass.verify)
  }
  async configure() {
    if (!this.project || this.busy) return
    if (this.config) return this.hideCheck()
    const id = ++this.lookup
    this.field = this.command
    this.config = true
    this.fieldError = ''
    this.changed()
    if (this.field) return
    try {
      const result = await orca.plugin.request('project.check', {
        ...this.credentials,
        project: this.project
      })
      if (id !== this.lookup || this.busy || this.field) return
      this.field = requireData(result)?.command || ''
    } catch (e) {
      if (id === this.lookup) this.fieldError = message(e)
    }
    this.changed()
  }
  typeField(text: string) {
    this.lookup++
    this.field = text
    this.fieldError = ''
    this.changed()
  }
  setGrant(command: string, auto = false) {
    this.command = command
    this.auto = !!command && auto
    for (const turn of this.dialog.turns)
      for (const p of turn.passes) {
        if (p.files.length && !p.applied) p.verify = command || p.verify
      }
    this.hideCheck()
  }
  async accept(mode: 'once' | 'session' | 'auto') {
    if (this.busy || !this.project || !this.config) return
    if (!this.field.trim()) {
      this.fieldError = 'Укажите команду проверки.'
      this.changed()
      return
    }
    const id = ++this.lookup
    this.validating = true
    this.changed()
    try {
      const result = await orca.plugin.request('project.check', {
        ...this.credentials,
        project: this.project,
        command: this.field
      })
      if (id !== this.lookup) return
      const plan = requireData(result)
      if (!plan?.check) throw new Problem('Нужна команда проверки.')
      if (mode === 'once') {
        this.hideCheck()
        void this.submit(plan.command, true)
      } else this.setGrant(plan.command, mode === 'auto')
    } catch (e) {
      if (id === this.lookup) this.fieldError = message(e)
    } finally {
      if (id === this.lookup) {
        this.validating = false
        this.changed()
      }
    }
  }
  stop() {
    this.pending?.abort.abort()
  }
  async scan() {
    if (!this.project || this.busy) return
    const task = { abort: new AbortController() }
    this.pending = task
    this.error = ''
    this.audit = undefined
    this.hideCheck()
    try {
      const result = await orca.plugin.request(
        'project.audit',
        { ...this.credentials, project: this.project },
        { signal: task.abort.signal, timeoutMs: 120000 }
      )
      task.abort.signal.throwIfAborted()
      this.audit = requireData(result)
    } catch (e) {
      if (!task.abort.signal.aborted) this.error = message(e)
    } finally {
      this.pending = undefined
      this.changed()
    }
  }
  private ask(plan: Command, project: Project, signal: AbortSignal, once?: string) {
    signal.throwIfAborted()
    if (plan.check && (plan.command === this.command || plan.command === once))
      return Promise.resolve(true)
    return new Promise<boolean>((resolve, reject) => {
      const cancel = () => {
        this.approval = undefined
        reject(signal.reason)
      }
      signal.addEventListener('abort', cancel, { once: true })
      this.approval = {
        plan,
        path: project.path,
        decide: (mode) => {
          if (signal.aborted || !this.project || !same(this.project, project) || !this.approval)
            return
          signal.removeEventListener('abort', cancel)
          this.approval = undefined
          if (mode === 'session' && plan.check && !this.command) this.setGrant(plan.command)
          resolve(mode !== 'no')
          this.changed()
        }
      }
      this.changed()
    })
  }

  private askHub(prompt: HubPrompt, signal: AbortSignal) {
    signal.throwIfAborted()
    return new Promise<HubDecision | undefined>((resolve, reject) => {
      const end = prompt.jira?.expiresAt
      let timeout: ReturnType<typeof setTimeout> | undefined
      const cancel = () => {
        clearTimeout(timeout)
        this.hubApproval = undefined
        reject(signal.reason)
      }
      const expire = () => {
        if (this.hubApproval?.prompt.id !== prompt.id) return
        clearTimeout(timeout)
        signal.removeEventListener('abort', cancel)
        this.hubApproval = undefined
        resolve(undefined)
        this.changed()
      }
      if (end) timeout = setTimeout(expire, Math.max(0, end - Date.now()))
      signal.addEventListener('abort', cancel, { once: true })
      this.hubApproval = {
        prompt,
        decide: (approved, jiraConsent, revise) => {
          if (signal.aborted || this.hubApproval?.prompt.id !== prompt.id) return
          if (end && Date.now() >= end) return expire()
          clearTimeout(timeout)
          signal.removeEventListener('abort', cancel)
          this.hubApproval = undefined
          resolve({
            approved,
            id: prompt.id,
            ...(jiraConsent ? { jiraConsent } : {}),
            ...(revise ? { revise: true } : {})
          })
          this.changed()
        }
      }
      this.changed()
    })
  }
  private async round(
    request: AgentStart | HubChatStart,
    p: Pass,
    signal: AbortSignal,
    once?: string
  ) {
    let run: string | undefined
    let decision: Decision | undefined
    let hubDecision: HubDecision | undefined
    try {
      for (;;) {
        signal.throwIfAborted()
        const input: AgentStart | HubChatStart | AgentNext = run
          ? {
              ...this.credentials,
              run,
              ...(decision ? { decision } : {}),
              ...(hubDecision ? { hubDecision } : {})
            }
          : request
        decision = undefined
        p.mcpInFlight = hubDecision?.approved
        if (hubDecision?.approved && hubDecision.jiraConsent) p.jiraSent = true
        hubDecision = undefined
        const reply: AgentReply = requireData(
          await orca.plugin.request('agent.step', input, { signal, timeoutMs: 120000 })
        )
        run = reply.more ? reply.run : undefined
        p.actions.push(...reply.actions)
        p.mcpInFlight = false
        signal.throwIfAborted()
        if (reply.result) p.results.push(reply.result)
        if (reply.web) p.web.push(reply.web)
        if (!reply.more) {
          p.text = reply.text
          p.status = ''
          p.files = reply.reviews.map((r) => ({ ...r, state: 'pending' }))
          p.paused = reply.paused
          p.issues = reply.issues
          p.verify = reply.verify?.command || this.command
          if (p.issues?.length) p.autoCheck = false
          this.changed()
          return reply.batch
        }
        p.status = reply.checkingBrowser
          ? 'Проверяю интерфейс в Orca…'
          : 'Агент работает · шаг ' + (reply.step + 1)
        if (reply.command) {
          if (!('project' in request)) throw new Problem('Команды доступны только в режиме «Код».')
          p.status = 'Нужно подтверждение запуска'
          const approved = await this.ask(reply.command, request.project, signal, once)
          once = undefined
          decision = { approved, command: reply.command.command }
          p.status = approved ? 'Выполняю · ' + reply.command.command : 'Команда отклонена'
        }
        if (reply.hubPrompt) {
          p.status = reply.hubPrompt.jira ? 'Предпросмотр Jira' : 'Нужно подтверждение MCP'
          hubDecision = await this.askHub(reply.hubPrompt, signal)
          if (!hubDecision) {
            const created = reply.hubPrompt.jira?.batch?.created
            p.status = ''
            p.text =
              jiraDraft(reply.hubPrompt, true) +
              (created?.length ? '\n\nУже созданы · ' + created.join(', ') : '')
            return
          }
          p.status = hubDecision.approved ? 'Выполняю запрос MCP…' : 'Запрос MCP отклонён'
        }
        this.changed()
      }
    } finally {
      if (run) void orca.plugin.request('agent.cancel', { run }).catch(() => {})
    }
  }

  type(text: string) {
    const d = this.dialog
    d.draft = text
    this.book.draft(d)
    this.error = ''
    this.changed()
  }
  exitSkill() {
    if (this.busy) return
    const d = this.dialog
    d.jiraSkill = undefined
    if (panelCommand(d.draft)) {
      d.draft = d.draft.replace(/^\s*\/[a-z_]+\s*/i, '')
      void this.book.save(d)
    }
    this.error = ''
    this.changed()
  }
  openSearch(skill: SearchSkill, query = '') {
    if (this.busy) return
    this.hideCheck()
    this.dialog.jiraSkill = undefined
    this.search = { skill, queries: { arag: '', web_search: '', [skill]: query } }
    this.error = ''
    this.changed()
  }
  async find(skill: SearchSkill, query: string, signal: AbortSignal) {
    return orca.plugin.request(
      'search.find',
      { ...this.credentials, approved: true, skill, query },
      { signal, timeoutMs: 90000 }
    )
  }
  async answer(id: string, signal: AbortSignal) {
    return orca.plugin.request(
      'search.answer',
      { ...this.credentials, model: this.model, id },
      { signal, timeoutMs: 120000 }
    )
  }
  openIssues(project = '') {
    if (this.busy) return
    this.error = ''
    this.hideCheck()
    this.myIssuesProject = project
    this.dialog.jiraSkill = undefined
    this.changed()
  }
  leaveIssues(key?: string) {
    this.myIssuesProject = undefined
    if (key) this.type('/move_issue ' + key + ' ')
    this.changed()
  }
  async submit(verify?: string, once = false, webRun?: { browser: WebConfig; intent?: string }) {
    if (
      this.busy ||
      this.connecting ||
      !this.model ||
      this.screen !== 'chat' ||
      (verify !== undefined && !this.project)
    )
      return
    const d = this.dialog
    const project = this.project
    const model = this.model
    const browser = webRun?.browser || (once ? undefined : this.browser)
    const verifying = verify !== undefined
    if (verifying && !verify && !browser) return
    const query = verifying ? verifyText(verify || '', browser) : d.draft.trim()
    const command = !verifying ? panelCommand(query) : undefined
    if (isSearch(command)) {
      d.draft = ''
      void this.book.save(d)
      this.openSearch(command, query.slice(command.length + 1).trim())
      return
    }
    // A personal list is a transient, read-only view. Even in Code it must
    // never run the model, enter its history, start an edit loop or check files.
    if (command === 'my_issues') {
      const filter = query
        .slice(command.length + 1)
        .trim()
        .toUpperCase()
      if (!mineProject(filter)) {
        this.error =
          'Укажите один ключ проекта, например /my_issues DEMO, или только /my_issues для всех проектов.'
      } else {
        d.draft = ''
        void this.book.save(d)
        this.openIssues(filter)
        return
      }
      this.changed()
      return
    }
    const jiraSkill = !verifying ? command || d.jiraSkill : undefined
    const intent = webRun?.intent ?? (verifying ? '' : query.slice(0, 800))
    const previous = history(d)
    const next = context(previous, query)
    if (!next || !query) return
    if (command) d.jiraSkill = command
    const auto = !!(
      !jiraSkill &&
      project &&
      this.auto &&
      (this.command || browser) &&
      (!verify || verify === this.command) &&
      !once
    )
    const turn: Turn = {
      id: 'turn-' + ++this.serial,
      query,
      verification: verifying
        ? [verify, browser ? 'Браузер' : undefined].filter(Boolean).join(' + ')
        : undefined,
      passes: [newPass()],
      auto,
      committed: false
    }
    const pending: Pending = { turn, abort: new AbortController() }
    const { signal } = pending.abort
    const deadline = auto ? setTimeout(() => pending.abort.abort('limit'), MAX_AUTO_MS) : undefined
    this.pending = pending
    if (!verifying) {
      d.draft = ''
      void this.book.save(d)
    }
    d.turns.push(turn)
    this.error = ''
    this.audit = undefined
    this.hideCheck()
    let task: string | undefined
    let p = turn.passes[0]
    try {
      if (command && query.toLowerCase() === '/' + command) {
        p.text = jiraCommands[command].hint
        p.status = ''
      } else if (jiraSkill || (!project && this.hub.connected && this.hubEnabled)) {
        await this.round(
          {
            ...this.credentials,
            hubChat: true,
            id: turn.id,
            model,
            messages: next.messages,
            ...(jiraSkill ? { jiraSkill, offline: !this.hub.connected || !this.hubEnabled } : {})
          },
          p,
          signal
        )
      } else if (!project) {
        const result = requireData(
          await orca.plugin.request(
            'chat',
            { ...this.credentials, id: turn.id, model, messages: next.messages },
            { signal, timeoutMs: 120000 }
          )
        )
        signal.throwIfAborted()
        p.text = result.text
        p.status = ''
        if (result.truncated) turn.note = 'Достигнут лимит ответа. Можно попросить продолжить.'
      } else {
        const preferred = once && webRun ? '' : this.command
        if (auto) {
          task = requireData(
            await orca.plugin.request(
              'auto.start',
              {
                ...this.credentials,
                model,
                project,
                command: preferred,
                ...(browser ? { browser } : {})
              },
              { signal }
            )
          ).task
        }
        let messages = next.messages
        for (let i = 0; i <= MAX_FIXES; i++) {
          signal.throwIfAborted()
          p.intent = intent
          const request: AgentStart = {
            ...this.credentials,
            model,
            project,
            ...(this.hub.connected && this.hubEnabled ? { mcp: true } : {}),
            id: turn.id + '-' + i,
            messages,
            ...(verify ? { verify } : {}),
            ...(browser ? { browser, checkBrowser: verify !== undefined, intent } : {}),
            ...(preferred ? { preferred } : {}),
            ...(task ? { auto: task } : {})
          }
          const batch = await this.round(request, p, signal, once ? verify : undefined)
          if (!task || !batch || !p.files.length || p.paused) break
          if (
            !this.project ||
            !same(this.project, project) ||
            preferred !== this.command ||
            browser !== this.browser ||
            !this.auto ||
            model !== this.model
          )
            throw new Problem('Сеанс автоправок изменился.')
          signal.throwIfAborted()
          p.status = 'Применяю набор правок ' + batch.pass
          this.writing = true
          this.changed()
          try {
            // The critical section must return a receipt even if Stop is pressed.
            const applied = requireData(
              await orca.plugin.request('auto.apply', { task, batch: batch.id })
            )
            p.applied = applied.pass
            for (const f of p.files) f.state = 'applied'
          } finally {
            this.writing = false
            p.status = ''
          }
          signal.throwIfAborted()
          const prompt =
            verifyText(preferred, browser) +
            '\nИсходная задача\n' +
            query.slice(0, 3200) +
            '\nНа диске применены правки в файлах ' +
            JSON.stringify(p.files.map((f) => f.change.path)) +
            '. Проход ' +
            batch.pass +
            ' из ' +
            MAX_FIXES +
            '.'
          const traces = turn.passes.map((pass) => ({
            role: 'assistant' as const,
            content: (
              pass.text +
              '\n' +
              pass.results.map((r) => r.command + ' · код ' + String(r.exitCode)).join('\n') +
              pass.web.map((r) => '\nБраузер · ' + r.summary).join('')
            ).slice(-2500)
          }))
          const follow = context(
            [
              ...previous,
              { role: 'user', content: query },
              {
                role: 'assistant',
                content:
                  traces
                    .map((t) => t.content)
                    .join('\n')
                    .slice(-6500) || 'Правки применены.'
              }
            ],
            prompt
          )
          if (!follow)
            throw new Problem('Контекст проверки слишком большой. Запустите проверку вручную.')
          messages = follow.messages
          verify = preferred
          p = newPass()
          p.status = 'Проверяю записанный код…'
          turn.passes.push(p)
          this.changed()
        }
      }
      turn.committed = true
    } catch (e) {
      p.status = ''
      const reason = p.mcpInFlight
        ? 'Нет подтверждения от MCP. Действие могло выполниться. Перед повтором проверьте результат в сервисе.'
        : signal.aborted
          ? signal.reason === 'limit'
            ? 'Истекли 20 минут. Автоправки остановлены.'
            : 'Выполнение остановлено.'
          : message(e)
      if (
        turn.passes.some(
          (a) =>
            a.results.length ||
            a.web.length ||
            a.files.length ||
            a.text ||
            a.actions.some((x) => x.startsWith('MCP ·'))
        )
      ) {
        turn.error = reason
        if (!project) turn.note = 'Ответ прерван и не войдёт в контекст.'
      } else d.turns = d.turns.filter((t) => t !== turn)
      if (!turn.verification && !turn.passes.some((v) => v.applied || v.mcpInFlight || v.jiraSent))
        d.draft = query
      if (!this.error) this.error = reason
      if (e instanceof Problem && e.auth) this.screen = 'account'
    } finally {
      clearTimeout(deadline)
      if (task) void orca.plugin.request('auto.end', { task }).catch(() => {})
      this.approval = undefined
      this.hubApproval = undefined
      if (!verifying) await this.book.save(d, turn)
      this.pending = undefined
      this.changed()
    }
  }
  async write(pass: Pass, file: FileReview, undo: boolean) {
    const project = this.project
    if (
      !project ||
      this.busy ||
      pass.issues?.length ||
      file.state !== (undo ? 'applied' : 'pending')
    )
      return
    this.writing = true
    file.error = ''
    this.changed()
    let done = false
    try {
      requireData(
        await orca.plugin.request('project.change', { project, change: file.change, undo })
      )
      file.state = undo ? 'undone' : 'applied'
      this.audit = undefined
      done = true
    } catch (e) {
      file.error = message(e)
    } finally {
      this.writing = false
      this.changed()
    }
    if (
      done &&
      !undo &&
      pass.autoCheck &&
      (pass.verify || this.browser) &&
      pass.files.every((f) => f.state === 'applied') &&
      this.project === project
    ) {
      pass.autoCheck = false
      void this.verifyFiles(pass)
    }
  }
  skip(file: FileReview) {
    if (!this.busy && file.state === 'pending') {
      file.state = 'skipped'
      this.changed()
    }
  }
  async undo(turn: Turn) {
    if (!this.project || this.busy || turn.undone) return
    const project = this.project
    const edits = turn.passes
      .filter((p) => p.applied)
      .flatMap((p) => p.files)
      .filter((f) => f.state === 'applied')
      .reverse()
    if (!edits.length) return
    this.writing = true
    this.changed()
    let count = 0
    try {
      const latest = new Map<string, string>()
      for (const { change } of edits)
        if (!latest.has(change.path)) latest.set(change.path, change.proposed)
      requireData(
        await orca.plugin.request('auto.preflight', {
          project,
          changes: [...latest].map(([path, proposed]) => ({ path, proposed }))
        })
      )
      for (const f of edits) {
        if (this.project !== project) throw new Problem('Рабочая область сменилась.')
        requireData(
          await orca.plugin.request('project.change', { project, change: f.change, undo: true })
        )
        f.state = 'undone'
        count++
      }
      turn.undone = true
      turn.note = 'Автоправки этой задачи отменены. Побочные эффекты тестов сохранены.'
      this.audit = undefined
    } catch (e) {
      this.error = message(e) + ' Отменено правок — ' + count + ' из ' + edits.length + '.'
    } finally {
      this.writing = false
      this.changed()
    }
  }
}
