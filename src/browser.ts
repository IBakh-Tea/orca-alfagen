import { setTimeout as delay } from 'node:timers/promises'
import { ClientError, modelTurn } from './api.ts'
import { detectedServer } from './protocol.ts'
import type { CommandResult, Project, WebConfig, WebReport, WebView } from './protocol.ts'
import { prepareCommand, requireLocalProject } from './commands.ts'
import type { Execute, ServerChild } from './terminal.ts'
import { webConfig, cleanWeb } from './web-config.ts'
import { locate, stillOwned, serverStopped } from './server.ts'
import { makePreview } from './web-preview.ts'
import type { Preview } from './web-preview.ts'
import { OrcaPage, PageFailure, devices } from './web-orca.ts'
import type { BrowserCommand, Device, PageState } from './web-orca.ts'
import { planScenario, performStep, stepLabel } from './web-scenario.ts'
import type { WebMemory } from './web-scenario.ts'

export const browserTool = {
  type: 'function',
  function: {
    name: 'verify_ui',
    description:
      'Run the configured UI test in an isolated Orca tab on files already on disk. In automatic port mode this starts or reuses the project server and reports its observed port. No arguments. Runs after saved edits. No shell command is needed.',
    parameters: { type: 'object', properties: {}, additionalProperties: false }
  }
}
export type WebRequest = {
  project: Project
  config: WebConfig
  key: string
  model: string
  intent: string
  memory: WebMemory
  signal: AbortSignal
  serverApproved: boolean
}
export type BrowserRunner = (input: WebRequest) => Promise<WebReport>
export type BrowserContext = {
  check: (p: Project) => Promise<Project>
  turn: typeof modelTurn
  execute?: Execute
  cli?: BrowserCommand
}
export function webData(r: WebReport) {
  const server = detectedServer(r)
  return {
    status: r.status,
    summary: r.summary,
    ...(server ? { server } : {}),
    views: r.views.map((v) => ({
      device: v.device,
      width: v.width,
      height: v.height,
      title: v.title,
      steps: v.steps,
      issues: v.issues,
      observed: v.observed
    }))
  }
}

async function settle(page: OrcaPage, preview: Preview, signal: AbortSignal) {
  const expires = Date.now() + 4600
  let state: PageState
  do {
    state = await page.observe()
    if (
      state.ready &&
      !state.loading &&
      preview.settled() &&
      (state.text.trim() || state.controls.length || state.visual)
    )
      return state
    await delay(110, undefined, { signal })
  } while (Date.now() < expires)
  if (!preview.settled())
    throw new ClientError(
      'Страница не завершила загрузку ресурсов. Проверьте локальный сервер и повторите запуск.'
    )
  return state
}
function layout(state: PageState, view: WebView, add: (message: string) => void) {
  if (!state.ready || (!state.text.trim() && !state.controls.length && !state.visual))
    add('Страница не отобразила содержимое.')
  if (state.loading) add('Страница осталась в состоянии загрузки.')
  if (state.overflow > 3)
    add('Горизонтальная прокрутка · лишних пикселей ' + Math.round(state.overflow) + '.')
  if (view.device === 'mobile' && state.width > view.width + 6)
    add(
      'Ширина страницы ' +
        state.width +
        ' вместо ' +
        view.width +
        ' px. Проверьте meta viewport и адаптивность.'
    )
}
const cancelled = () =>
  new ClientError('Не удалось запустить локальный сервер. Проверьте скрипт и адрес.')
async function runView(
  input: WebRequest,
  device: Device,
  host: string | undefined,
  ctx: BrowserContext,
  report: WebReport
) {
  const { project, config, key, signal, memory } = input
  const size = devices[device]
  const view: WebView = { device, ...size, title: '', steps: [], issues: [] }
  const clean = (text: string, n = 220) => cleanWeb(text, project, key, n)
  const add = (issue: string) => {
    const s = clean(issue)
    if (s && view.issues.length < 10 && !view.issues.includes(s)) view.issues.push(s)
  }
  const preview = await makePreview(project, config, key, host, signal)
  const page = new OrcaPage(preview, signal, ctx.cli)
  report.views.push(view)
  try {
    await page.open(project, preview, device)
    let state = await settle(page, preview, signal)
    view.title = clean(state.title, 110)
    layout(state, view, add)
    let privatePage = state.private
    if (privatePage && config.interactive)
      throw new ClientError(
        'На странице есть поле с конфиденциальными данными. Выберите страницу без авторизации или отключите действия.'
      )
    if (
      state.ready &&
      !state.loading &&
      (state.text.trim() || state.controls.length || state.visual) &&
      !preview.errors.length &&
      !preview.blocked.length
    ) {
      view.steps.push('Страница открыта')
      if (!memory.plan) {
        await ctx.check(project)
        const plan = await planScenario(
          ctx.turn,
          input.model,
          config,
          input.intent,
          state,
          project,
          key,
          signal
        )
        memory.plan = plan
      } else if (memory.plan.length) view.note = 'Повтор того же сценария.'
      const history = [state]
      for (const step of memory.plan || []) {
        signal.throwIfAborted()
        await ctx.check(project)
        try {
          await performStep(page, step, signal, history, config.interactive)
          view.steps.push(clean(stepLabel(step)))
        } catch (e) {
          if (e instanceof PageFailure) {
            add(e.message)
            break
          }
          throw e
        }
        if (preview.blocked.length) break
      }
      state = await settle(page, preview, signal)
      privatePage ||= state.private
      if (privatePage && config.interactive)
        throw new ClientError('Проверка остановлена из-за приватных полей на странице.')
      layout(state, view, add)
      if (!view.issues.some((s) => s.includes('пикселей') || s.includes('Ширина страницы')))
        view.steps.push('Проверена ширина страницы')
    }
    await ctx.check(project)
    if (!privatePage) {
      try {
        view.screenshot = await page.screenshot()
      } catch (e) {
        signal.throwIfAborted()
        if (e instanceof ClientError) throw e
      }
    }
    if (!view.screenshot)
      view.note = privatePage
        ? 'Снимок пропущен из-за приватных полей.'
        : 'Снимок недоступен или слишком большой.'
    const errors = await page.errors()
    for (const text of errors) {
      if (
        /favicon\.ico|(?:vite|hmr).*(?:websocket|ws:)|(?:websocket|ws:).*(?:vite|hmr)|(?:connect to|access to).*wss?:\/\/.*(?:policy|CSP)/i.test(
          text
        )
      )
        continue
      if (/content security policy|violates .*policy|blocked by .*policy/i.test(text)) {
        if (/font|image/i.test(text)) view.note = 'Внешние шрифты или изображения заблокированы.'
        else if (preview.blocked.length === 0)
          preview.blocked.push(
            'Страница требует заблокированный ресурс. Проверьте локальные зависимости.'
          )
        continue
      }
      add('Консоль · ' + text)
    }
    for (const error of preview.errors) add(error)
    if (!privatePage && view.issues.length) view.observed = clean(state.text, 1100)
    if (preview.blocked.length) throw new ClientError(preview.blocked[0])
    if (!view.issues.length) view.steps.push('Ошибок страницы и консоли не обнаружено')
  } catch (e) {
    if (e instanceof PageFailure) add(e.message)
    else throw e
  } finally {
    preview.close()
    if (!(await page.close()))
      report.note =
        'Orca не подтвердила закрытие временной вкладки или профиля. Проверьте вкладки AlfaGen.'
  }
}

export function browserRunner(ctx: BrowserContext): BrowserRunner {
  return async (input) => {
    const { project, key } = input
    const config = webConfig(project, key, input.config)
    const started = Date.now()
    const deadline = AbortSignal.timeout(92000)
    const lifecycle = new AbortController()
    const signal = AbortSignal.any([input.signal, deadline, lifecycle.signal])
    const report: WebReport = {
      target: config.target,
      ...(config.autoPort ? { autoPort: true } : {}),
      status: 'blocked',
      summary: '',
      views: [],
      durationMs: 0
    }
    let serving: Promise<void> | undefined
    let child: ServerChild | undefined
    let ended: CommandResult | undefined
    let watching = false
    const watch = setInterval(async () => {
      if (watching || signal.aborted) return
      watching = true
      try {
        await ctx.check(project)
      } catch {
        lifecycle.abort(new ClientError('Рабочая область сменилась. Проверка остановлена.'))
      } finally {
        watching = false
      }
    }, 2100)
    try {
      await ctx.check(project)
      signal.throwIfAborted()
      let site = await locate(project, config, signal)
      if (!site && config.target.startsWith('http:')) {
        if (!config.server || !input.serverApproved || !ctx.execute)
          throw new ClientError(
            'Локальный сервер недоступен. Проверьте адрес или выберите скрипт запуска в настройках браузера.'
          )
        const plan = prepareCommand(config.server, key)
        requireLocalProject(project, plan)
        await ctx.check(project)
        // Validate the same manifest again immediately before dispatch.
        webConfig(project, key, config)
        serving = ctx
          .execute(
            project,
            plan,
            key,
            signal,
            config.autoPort
              ? (running) => {
                  child = running
                }
              : undefined
          )
          .then(
            (result) => {
              ended = result
              if (!signal.aborted) lifecycle.abort(cancelled())
            },
            () => {
              if (!signal.aborted) lifecycle.abort(cancelled())
            }
          )
        const until = Date.now() + 32000
        do {
          await delay(300, undefined, { signal })
          if (!config.autoPort || child) site = await locate(project, config, signal, child)
        } while (!site && Date.now() < until)
        if (!site)
          throw new ClientError(
            'За 32 секунды не удалось найти локальный HTTP-сервер. Проверьте скрипт или укажите адрес вручную.'
          )
      }
      if (site) {
        report.resolvedTarget = site.url
        report.serverMode = serving ? 'started' : 'existing'
      }
      const live = site ? { ...config, target: site.url } : config
      const modes: Device[] = config.viewport === 'both' ? ['desktop', 'mobile'] : [config.viewport]
      for (const device of modes) {
        signal.throwIfAborted()
        await ctx.check(project)
        if (site && !(await stillOwned(project, site, signal, child)))
          throw new ClientError('Сервер проекта остановлен или порт занят другим процессом.')
        await runView({ ...input, config: live, signal }, device, site?.host, ctx, report)
        if (site && !(await stillOwned(project, site, signal, child)))
          throw new ClientError('Не удалось подтвердить, что порт всё ещё принадлежит приложению.')
        if (report.note)
          throw new ClientError('Не завершена очистка браузера. Следующий запуск остановлен.')
      }
      await ctx.check(project)
      signal.throwIfAborted()
      const bad = report.views.filter((v) => v.issues.length)
      report.status = bad.length ? 'failed' : 'passed'
      report.summary = bad.length
        ? 'Проверка интерфейса не прошла. ' + bad[0].issues[0]
        : (input.memory.plan?.length ? 'Сценарий выполнен' : 'Базовая проверка страницы пройдена') +
          (modes.length === 2
            ? ' в режимах ПК и телефона.'
            : modes[0] === 'mobile'
              ? ' в мобильном режиме.'
              : ' в режиме ПК.')
    } catch (error) {
      input.signal.throwIfAborted()
      if (error instanceof ClientError && error.auth) throw error
      const reason = signal.aborted ? signal.reason : error
      report.status = 'blocked'
      report.summary = deadline.aborted
        ? 'Браузерная проверка не завершилась за 92 секунды.'
        : reason instanceof ClientError
          ? reason.message
          : 'Не удалось завершить проверку в Orca. Проверьте страницу и настройки.'
      if (ended?.output) report.note = cleanWeb(ended.output.slice(-500), project, key, 500)
    } finally {
      clearInterval(watch)
      lifecycle.abort()
      if (serving) await serving
      if (child && serving) {
        report.serverStopped = await serverStopped(project, child)
        if (!report.serverStopped) {
          report.status = 'blocked'
          report.note = [report.note, report.summary].filter(Boolean).join('\n')
          report.summary =
            'Не удалось подтвердить остановку временного сервера. Проверьте проект перед повторным запуском.'
        }
      }
      report.durationMs = Date.now() - started
    }
    input.signal.throwIfAborted()
    return report
  }
}
