import { randomUUID } from 'node:crypto'
import { ClientError } from './api.ts'
import { prepareChange } from './changes.ts'
import { verification, requireLocalProject } from './commands.ts'
import { conflict, Files, fingerprint } from './files.ts'
import { MAX_AUTO_MS as maximum, MAX_FIXES } from './protocol.ts'
import type {
  AgentStart,
  Batch,
  Change,
  CommandResult,
  Project,
  Review,
  WebConfig,
  WebReport
} from './protocol.ts'
import type { WebMemory } from './web-scenario.ts'
import { webConfig } from './web-config.ts'

type Pending = { id: string; changes: Change[] }
type Task = {
  id: string
  panel: string
  model: string
  project: Project
  command: string
  browser?: WebConfig
  webMemory: WebMemory
  awaitingBrowser?: boolean
  pass: number
  started: number
  history: Map<string, Set<string | null>>
  latest: Map<string, string>
  mustCheck: boolean
  stopped?: string
  pending?: Pending
  timer: ReturnType<typeof setTimeout>
  runners: Set<string>
}

const expired = () => new ClientError('Сеанс автоправок завершён. Начните новую задачу.')
const testPath =
  /(?:^|\/)(?:__(?:tests?|snapshots?|fixtures?|mocks?)__|tests?|specs?|fixtures?|snapshots?|mocks?|e2e|integrationtests?|cypress|playwright|testdata)(?:\/|$)|(?:^|[.\/_-])(?:tests?|specs?|conftest|setupTests?|snapshot|snap|testsuite|spec_helper|e2e|cy)(?:[.\/_-]|$)/i
const namedTest = /(?:Tests?|Spec|IT)\.[^.\/]+$|(?:^|\/)(?:[Tt]ests?|[Ss]pec)[A-Z]/
const controlFile =
  /(?:^|\/)(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-(?:lock|workspace)\.yaml|bun\.lockb?|go\.(?:mod|sum|work)|cargo\.(?:toml|lock)|pom\.xml|gradlew|mvnw|makefile|dockerfile|gemfile|rakefile|requirements[^/]*\.txt|pyproject\.toml|pipfile|setup\.(?:cfg|py)|pytest\.ini|tox\.ini|tsconfig[^/]*\.json|AGENTS\.md|Jenkinsfile|orca-plugin\.json|(?:vite|vitest|jest|babel|webpack|eslint|playwright|mocha|rollup|karma|prettier)[^/]*\.(?:[cm]?[jt]s|json)|[^/]+\.config\.[^/]+)$|\.(?:sh|zsh|bash|cmd|ps1|bat|gradle(?:\.kts)?|lock|csproj|sln|xcconfig)$/i
export function needsReview(path: string, command: string) {
  const clean = path.normalize('NFKC')
  if (
    testPath.test(clean) ||
    namedTest.test(clean) ||
    controlFile.test(clean) ||
    /(?:^|\/)(?:scripts?|config|ci|hooks?)\//i.test(clean)
  )
    return true
  const args = command.split(' ')
  if (args[1] === '--check' || command.includes('py_compile')) return false
  return args
    .slice(1)
    .some((arg) => arg.split('=').at(-1)?.replace(/^\.\//, '').toLowerCase() === clean.toLowerCase())
}
// Protect runner files with nonstandard names, too. Treat script bodies as text
// and retain only relative file names. Do not execute or interpolate scripts.
function scriptFiles(project: Project, key: string, command: string) {
  const paths = new Set<string>()
  const [bin, action, argument] = command.split(' ')
  if (!['npm', 'pnpm', 'yarn', 'bun'].includes(bin)) return paths
  const name = action === 'run' ? argument : action === 't' ? 'test' : action
  try {
    const manifest = new Files(project).read('package.json', key)
    if (!manifest) return paths
    const scripts = JSON.parse(manifest.text).scripts
    for (const [id, script] of Object.entries(scripts || {})) {
      if (typeof script !== 'string' || ![name, 'pre' + name, 'post' + name].includes(id)) continue
      if (/^\s*node\s+--check\s+\S+\s*$/.test(script)) continue
      for (const word of script.split(/[\s'"=;&|()<>]+/)) {
        const path = word.replace(/^\.\//, '')
        if (/^[\w@./-]+\.(?:[cm]?[jt]sx?|py|rb|php|sh|json|ya?ml)$/i.test(path))
          paths.add(path.normalize('NFKC').toLowerCase())
      }
    }
  } catch {
    /* Ignored or unreadable manifests are never evaluated. */
  }
  return paths
}
export function emptyCheck(result: CommandResult) {
  if (result.timedOut || result.exitCode === null) return false
  const text = result.output
  if (
    /(?:^\s*[ℹ#]?\s*pass\s+[1-9]\d*\b|\b[1-9]\d*\s+passed\b|^ok\s+\S+\s+(?:\d|\(cached\))|Tests run:\s*[1-9]\d*)/im.test(
      text
    )
  )
    return false
  if (
    /^\s*(?:[=ℹ#]+\s*)?no tests? (?:files? )?(?:were )?(?:found|collected|to run|ran|specified)\b/im.test(
      text
    )
  )
    return true
  // A nonzero exit with zero tests may be a genuine error while loading code.
  if (result.exitCode !== 0) return false
  if (
    /(?:^\s*[ℹ#]?\s*pass\s+0\s*$|\b[1-9]\d* skipped\b.*\b[1-9]\d* total\b|\[no test files\]|^\s*\d+ skipped in [\d.]+s\s*$)/im.test(
      text
    )
  )
    return true
  return (
    /(?:^|\n)\s*(?:[ℹ#=]+\s*)?(?:tests?\s*:?\s*0\b|tests? run:\s*0\b|0\s+tests?\b|no tests? (?:files? )?(?:were )?(?:found|collected|to run|ran)|ran 0 tests\b|running 0 tests\b)/im.test(
      text
    ) &&
    !/(?:^|\n)\s*(?:[ℹ#]\s*)?(?:tests?\s*:?\s*[1-9]\d*|[1-9]\d*\s+tests?|ran [1-9]\d* tests?\b|running [1-9]\d* tests?\b)/im.test(
      text
    )
  )
}
export function preflight(project: Project, changes: { path: string; proposed: string }[]) {
  if (!Array.isArray(changes) || changes.length > MAX_FIXES * 10) throw expired()
  const files = new Files(project)
  for (const item of changes) {
    if (fingerprint(files.read(item.path)?.text ?? null) !== item.proposed) throw conflict()
  }
}

// A panel must opt in explicitly. The model never receives these tokens, chooses
// a terminal id, submits an edit to this class, or authorizes a batch itself.
export class Automatic {
  private tasks = new Map<string, Task>()
  private check: (project: Project) => Promise<Project>
  constructor(check: (project: Project) => Promise<Project>) {
    this.check = check
  }

  async start(
    panel: string,
    input: { project: Project; model: string; command: string; browser?: WebConfig },
    key: string
  ) {
    const project = await this.check(input.project)
    const browser = input.browser ? webConfig(project, key, input.browser) : undefined
    const plan = browser && input.command === '' ? undefined : verification(input.command, key)
    if (plan) requireLocalProject(project, plan)
    const command = plan?.command || ''
    if (!input.model || typeof input.model !== 'string') throw expired()
    for (const t of this.tasks.values()) if (t.panel === panel) this.end(panel, t.id)
    const id = randomUUID()
    const timer = setTimeout(() => this.tasks.delete(id), maximum)
    timer.unref()
    this.tasks.set(id, {
      id,
      panel,
      model: input.model,
      command,
      browser,
      webMemory: {},
      project,
      pass: 0,
      started: Date.now(),
      timer,
      history: new Map(),
      latest: new Map(),
      mustCheck: false,
      runners: new Set([
        ...scriptFiles(project, key, command),
        ...scriptFiles(project, key, browser?.server || '')
      ])
    })
    return { task: id }
  }
  end(panel: string, id: string) {
    const t = this.tasks.get(id)
    if (t?.panel !== panel) return
    clearTimeout(t.timer)
    this.tasks.delete(id)
  }
  private get(panel: string, id: string) {
    const t = this.tasks.get(id)
    if (!t || t.panel !== panel || t.stopped || Date.now() - t.started >= maximum) throw expired()
    return t
  }
  bind(panel: string, input: AgentStart, project: Project) {
    const task = this.get(panel, input.auto!)
    if (
      task.model !== input.model ||
      task.command !== (input.preferred || '') ||
      JSON.stringify(task.browser) !== JSON.stringify(input.browser) ||
      task.awaitingBrowser ||
      task.project.path !== project.path ||
      task.project.workspace !== project.workspace ||
      task.project.identity !== project.identity ||
      task.pending ||
      (task.mustCheck && (input.verify || '') !== task.command) ||
      (task.mustCheck && task.browser && !input.checkBrowser) ||
      (input.checkBrowser && (!task.browser || (input.verify || '') !== task.command)) ||
      (input.verify && task.browser && !input.checkBrowser) ||
      (input.verify && input.verify !== task.command)
    )
      throw expired()
    return task.id
  }
  memory(panel: string, id: string) {
    return this.get(panel, id).webMemory
  }
  checkedBrowser(panel: string, id: string, report: WebReport, direct: boolean) {
    const task = this.get(panel, id)
    if (
      !task.browser ||
      report.target !== task.browser.target ||
      (direct && task.command && !task.awaitingBrowser)
    )
      throw expired()
    if (!direct) return
    task.mustCheck = false
    task.awaitingBrowser = false
    if (report.status === 'blocked') task.stopped = report.summary
    if (report.status === 'passed')
      task.stopped =
        (task.command ? 'Команда проверки прошла. ' : '') +
        report.summary +
        (task.pass ? ' Наборов правок — ' + task.pass + '.' : '')
    if (report.status === 'failed' && task.pass >= MAX_FIXES)
      task.stopped =
        'Интерфейс не прошёл проверку после ' + MAX_FIXES + ' попыток. Автоправки остановлены.'
    return task.stopped
  }
  checked(panel: string, id: string, result: CommandResult, direct: boolean) {
    const task = this.get(panel, id)
    if (result.command !== task.command) return
    const verifying = task.mustCheck || direct
    task.mustCheck = false
    if (result.timedOut) task.stopped = 'Проверка превысила 90 секунд. Автоправки остановлены.'
    else if (result.exitCode === null)
      task.stopped = 'Не получен код завершения. Автоправки остановлены.'
    else if (emptyCheck(result))
      task.stopped = 'Команда не нашла тестов или пропустила их все. Выберите другую проверку.'
    else if (result.exitCode === 0 && verifying && task.browser) task.awaitingBrowser = true
    else if (result.exitCode === 0 && verifying)
      task.stopped = task.pass
        ? 'Проверка прошла. Код завершения 0. Наборов правок — ' + task.pass + '.'
        : 'Проверка прошла с первого запуска. Правки не потребовались.'
    else if (result.exitCode !== 0 && task.pass >= MAX_FIXES)
      task.stopped =
        'Проверка всё ещё не проходит после ' + MAX_FIXES + ' попыток. Автоправки остановлены.'
    return task.stopped
  }
  offer(panel: string, id: string, reviews: Review[]): { batch?: Batch; paused?: string } {
    const task = this.get(panel, id)
    if (task.mustCheck || task.awaitingBrowser || task.pending || task.pass >= MAX_FIXES) throw expired()
    if (!reviews.length) return {}
    const changes = reviews.map((r) => r.change)
    const guarded = changes.find(
      (c) =>
        needsReview(c.path, task.command) || task.runners.has(c.path.normalize('NFKC').toLowerCase())
    )
    if (guarded)
      return {
        paused:
          'Тесты, скрипты и настройки требуют просмотра. Проверьте ' +
          guarded.path +
          ' и остальные правки вручную.'
      }
    if (changes.every((c) => task.history.get(c.path)?.has(c.proposed)))
      return { paused: 'Агент возвращается к уже проверенной версии. Автоправки остановлены.' }
    const batch = { id: randomUUID(), pass: task.pass + 1 }
    task.pending = { id: batch.id, changes: structuredClone(changes) }
    return { batch }
  }
  async apply(panel: string, id: string, batch: string, signal: AbortSignal) {
    signal.throwIfAborted()
    const task = this.get(panel, id)
    const pending = task.pending
    if (!pending || pending.id !== batch || task.mustCheck || task.pass >= MAX_FIXES) throw expired()
    const project = await this.check(task.project)
    if (this.get(panel, id) !== task || task.pending !== pending) throw expired()
    task.pending = undefined
    signal.throwIfAborted()
    preflight(
      project,
      [...task.latest].map(([path, proposed]) => ({ path, proposed }))
    )
    const plans = pending.changes.map((c) => prepareChange(project, c, false))
    const names = plans.map((p) => p.path.normalize('NFC').toLowerCase())
    if (new Set(names).size !== names.length) throw conflict()
    signal.throwIfAborted()
    // Synchronous critical section. If a later write fails, roll back only the
    // unchanged outputs just committed by this batch, in reverse order.
    let count = 0
    try {
      for (const plan of plans) {
        new Files(project).commit(plan.path, plan.expected, plan.next)
        count++
      }
    } catch (e) {
      const conflicts: string[] = []
      for (let i = count - 1; i >= 0; i--) {
        const plan = plans[i]
        try {
          new Files(project).commit(plan.path, pending.changes[i].proposed, plan.current)
        } catch {
          conflicts.push(plan.path)
        }
      }
      if (conflicts.length)
        throw new ClientError('Не удалось вернуть часть файлов. Проверьте ' + conflicts.join(', ') + '.')
      throw e
    }
    for (const edit of pending.changes) {
      const versions = task.history.get(edit.path) || new Set<string | null>()
      versions.add(edit.original)
      versions.add(edit.proposed)
      task.history.set(edit.path, versions)
      task.latest.set(edit.path, edit.proposed)
    }
    task.pass++
    task.mustCheck = true
    return { pass: task.pass }
  }
}
