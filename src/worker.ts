import type { OrcaWorkerApi } from 'orca/worker'
import { ClientError, complete, failure, listModels, validateKey, modelTurn } from './api.ts'
import { DshProvider, apiSecret as SECRET } from './dsh.ts'
import { McpHub } from './mcp-hub.ts'
import { HubChats } from './mcp-dialog.ts'
import { Searches } from './search.ts'
import { HistoryVault } from './history.ts'
import { updateChecker } from './updates.ts'
import type { ReleaseReader } from './updates.ts'
import { installService } from './install.ts'
import type { Installer } from './install.ts'
import { takeNotice } from './install-shared.ts'
import { MyIssues } from './my-issues.ts'
import type { HubTransport } from './mcp-http.ts'
import { Agents } from './agent.ts'
import { applyChange } from './changes.ts'
import { suggestCheck, verification } from './commands.ts'
import { terminal } from './terminal.ts'
import { preflight } from './automatic.ts'
import { auditProject } from './core-ds.ts'
import { webOptions, webConfig, serverProof } from './web-config.ts'
import type { BrowserRunner } from './browser.ts'
import { fileError, Projects } from './projects.ts'
import type { Credentials, Project, Result } from './protocol.ts'

const MCP_SECRET = 'alfagen-mcp-key'

async function result<T>(fn: () => Promise<T>): Promise<Result<T>> {
  try {
    return { ok: true, data: await fn() }
  } catch (e) {
    return failure(e)
  }
}

async function secret<T>(fn: () => Promise<T>) {
  try {
    return await fn()
  } catch {
    throw new ClientError(
      'Нет доступа к защищённому хранилищу Orca. Проверьте связку ключей или используйте временный ключ.'
    )
  }
}

type Client = {
  listModels: typeof listModels
  complete: typeof complete
  turn?: typeof modelTurn
  browser?: BrowserRunner
  hub?: HubTransport
  readRelease?: ReleaseReader
  installer?: Installer
  historyRoot?: string
  dsh?: DshProvider
}

export function register(orca: OrcaWorkerApi, client: Client = { listModels, complete }): void {
  const projects = new Projects(orca)
  async function local<T>(operation: () => T | Promise<T>): Promise<T> {
    try {
      return await operation()
    } catch (error) {
      throw fileError(error)
    }
  }
  const check = (project: Project) => local(() => projects.check(project))
  const hub = new McpHub(
    {
      get: () => secret(() => orca.secrets.get(MCP_SECRET)),
      set: async (key) => {
        const { status } = await secret(() => orca.host.call('secrets.protection', {}))
        if (status !== 'os-keyring')
          throw new ClientError('Для ключа MCP нужно защищённое хранилище Orca.')
        await secret(() => orca.secrets.set(MCP_SECRET, key))
      },
      forget: () => secret(() => orca.secrets.delete(MCP_SECRET))
    },
    client.hub
  )
  const chats = new HubChats(hub, client.turn || modelTurn)
  const myIssues = new MyIssues(hub)
  const searches = new Searches(hub, client.turn || modelTurn)
  const agents = new Agents(check, client.turn, terminal(orca, check), client.browser, hub)
  async function credential(input: Credentials): Promise<string> {
    if (input?.key !== undefined) return validateKey(input.key)
    const key = await secret(() => orca.secrets.get(SECRET))
    if (!key) throw new ClientError('Введите ключ рабочей подписки.', true)
    return validateKey(key)
  }

  const history = new HistoryVault(orca, client.historyRoot)
  orca.panels.handle('history.read', (input) =>
    result(async () => history.page(await credential(input), input.offset, input.revision))
  )
  orca.panels.handle('history.write', (input, { panel }) =>
    result(async () => history.part(panel.id, await credential(input), input))
  )
  orca.panels.handle('history.clear', (input, { panel }) =>
    result(async () =>
      history.clear(panel.id, await credential(input), input.confirmed, input.revision)
    )
  )

  const checkUpdate = updateChecker(client.readRelease)
  const installs = installService(checkUpdate, client.installer)
  orca.panels.handle('updates.check', async (_, { panel }) => {
    installs.invalidate(panel.id)
    const result = await checkUpdate()
    const updatedFrom = client.readRelease ? undefined : takeNotice(result.current)
    return updatedFrom ? { ...result, updatedFrom } : result
  })
  orca.panels.handle('updates.review', (input, { panel, signal }) =>
    panel.surface === 'panel' && panel.contributionId === 'alfagen'
      ? installs.review(panel.id, input?.tag, signal)
      : ({ ok: false, reason: 'expired' } as const)
  )
  orca.panels.handle('updates.cancel', (input, { panel }) => {
    installs.cancel(panel.id, input?.id)
    return null
  })
  orca.panels.handle('updates.install', (input, { panel, signal }) =>
    panel.surface === 'panel' && panel.contributionId === 'alfagen'
      ? installs.install(panel.id, input, signal)
      : ({ ok: false, reason: 'expired' } as const)
  )

  orca.panels.handle('account.status', () =>
    result(async () => {
      const { status } = await secret(() => orca.host.call('secrets.protection', {}))
      const canSave = status === 'os-keyring'
      const saved = canSave && !!(await secret(() => orca.secrets.get(SECRET)))
      return { saved, canSave }
    })
  )

  const absent = { state: 'missing', count: 0 } as const
  orca.panels.handle('dsh.status', () => client.dsh?.status() ?? absent)
  orca.panels.handle('dsh.set', (input, { panel }) => {
    if (
      panel.surface !== 'panel' ||
      panel.contributionId !== 'alfagen' ||
      input?.confirmed !== true ||
      typeof input.enabled !== 'boolean'
    )
      return {
        state: 'error',
        count: 0,
        message: 'Подтвердите изменение в панели AlfaGen.'
      } as const
    return client.dsh?.set(input.enabled) ?? absent
  })

  orca.panels.handle('account.forget', () =>
    result(async () => {
      await secret(() => orca.secrets.delete(SECRET))
      searches.clear()
      const dsh = await client.dsh?.forget()
      return dsh?.state === 'error'
        ? { dshWarning: 'Ключ удалён. Проверьте оставшиеся настройки AlfaGen в профиле DSH.' }
        : null
    })
  )
  orca.panels.handle('mcp.status', () => result(() => hub.status()))
  orca.panels.handle('jira.mine', (input, { panel, signal }) =>
    result(() => myIssues.step(panel.id, input, signal))
  )
  orca.panels.handle('jira.mine.cancel', ({ next }, { panel }) =>
    result(async () => {
      myIssues.cancel(panel.id, next)
      return null
    })
  )
  orca.panels.handle('search.find', (input, { panel, signal }) =>
    result(async () => searches.find(panel.id, input, await credential(input), signal))
  )
  orca.panels.handle('search.answer', (input, { panel, signal }) =>
    result(async () => searches.answer(panel.id, input, await credential(input), signal))
  )
  orca.panels.handle('search.close', ({ id }, { panel }) =>
    result(async () => {
      searches.close(panel.id, id)
      return null
    })
  )
  orca.panels.handle('mcp.connect', (input, { signal }) =>
    result(async () => {
      const status = await hub.connect(input.key, signal)
      if (input.key !== undefined) searches.clear()
      return status
    })
  )
  orca.panels.handle('mcp.forget', () =>
    result(async () => {
      await hub.forget()
      searches.clear()
      return null
    })
  )

  orca.panels.handle('project.browse', (input) => result(() => local(() => projects.browse(input))))
  orca.panels.handle('project.select', (input) => result(() => local(() => projects.select(input))))
  orca.panels.handle('browser.config', (input) =>
    result(() =>
      local(async () => {
        const project = await check(input.project)
        const key = await credential(input)
        const data = webOptions(project, key)
        const previous = input.previous
        if (!input.config && previous?.server && previous.serverProof) {
          const grantValid =
            data.servers.includes(previous.server) &&
            previous.serverProof === serverProof(project, key, previous.server)
          return { ...data, grantValid }
        }
        if (input.config) {
          data.config = webConfig(project, key, { ...input.config, serverProof: undefined })
          if (input.allowServer === true && data.config.server)
            data.config.serverProof = serverProof(project, key, data.config.server)
        }
        return data
      })
    )
  )
  orca.panels.handle('project.audit', (input, { signal }) =>
    result(() =>
      local(async () => {
        const project = await check(input.project)
        const report = await auditProject(project, await credential(input), signal)
        await check(project)
        return report
      })
    )
  )
  orca.panels.handle('auto.start', (input, { panel }) =>
    result(async () => agents.automatic.start(panel.id, input, await credential(input)))
  )
  orca.panels.handle('auto.apply', ({ task, batch }, { panel, signal }) =>
    result(() => local(() => agents.automatic.apply(panel.id, task, batch, signal)))
  )
  orca.panels.handle('auto.end', ({ task }, { panel }) =>
    result(async () => {
      agents.automatic.end(panel.id, task)
      return null
    })
  )
  orca.panels.handle('auto.preflight', (input) =>
    result(() =>
      local(async () => {
        preflight(await check(input.project), input.changes)
        return null
      })
    )
  )
  orca.panels.handle('project.check', (input) =>
    result(async () => {
      const project = await check(input.project)
      const key = await credential(input)
      return input.command === undefined
        ? suggestCheck(project, key)
        : verification(input.command, key)
    })
  )
  orca.panels.handle('project.change', (input, { signal }) =>
    result(() =>
      local(async () => {
        const project = await projects.check(input.project)
        signal.throwIfAborted()
        applyChange(project, input.change, input.undo)
        return null
      })
    )
  )
  orca.panels.handle('agent.step', (input, { panel, signal }) =>
    result(async () => {
      const key = await credential(input)
      if ('hubChat' in input || ('run' in input && input.run.startsWith('mcp-')))
        return chats.step(panel.id, input, key, signal)
      return agents.step(panel.id, input, key, signal)
    })
  )
  orca.panels.handle('agent.cancel', ({ run }, { panel }) =>
    result(async () => {
      agents.cancel(panel.id, run)
      chats.cancel(panel.id, run)
      return null
    })
  )

  orca.panels.handle('models', (input, { signal }) =>
    result(async () => {
      const key = await credential(input)
      const ids = await client.listModels(key, signal)
      signal.throwIfAborted()
      // Changing the credential is explicit and requires a successful API check.
      if (input?.remember === true && input.key !== undefined) {
        const { status } = await secret(() => orca.host.call('secrets.protection', {}))
        if (status !== 'os-keyring')
          throw new ClientError('Для сохранения ключа нужно защищённое хранилище Orca.')
        await secret(() => orca.secrets.set(SECRET, key))
        searches.clear()
      }
      if (input?.key === undefined || input.remember === true) await client.dsh?.sync({ key, ids })
      return ids
    })
  )

  orca.panels.handle('chat', (input, { panel, signal }) =>
    result(async () => {
      const key = await credential(input)
      let pending = ''
      let last = 0
      return client.complete(key, input, signal, (delta) => {
        pending += delta
        const now = Date.now()
        // Limit posts and scope them to this panel. The response carries the complete text,
        // including any trailing or dropped chunks.
        if (signal.aborted || now - last < 100) return
        const text = pending.slice(0, 32_000)
        orca.panels.post('chat.delta', { id: input.id, text }, { panel: panel.id })
        pending = pending.slice(text.length)
        last = now
      })
    })
  )
}

let provider: DshProvider | undefined

export default function activate(orca: OrcaWorkerApi): void {
  provider = new DshProvider(orca)
  register(orca, { listModels, complete, dsh: provider })
  // A status bar contribution starts this worker even with the panel closed.
  void provider.sync()
}
export function deactivate() {
  provider?.dispose()
  provider = undefined
}
