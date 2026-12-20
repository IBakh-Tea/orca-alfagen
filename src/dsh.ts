import type { OrcaWorkerApi } from 'orca/worker'
import { randomBytes } from 'node:crypto'
import { ClientError, dshCompletion, listModels, validateKey } from './api.ts'
import { DshConfigError, dshHome, installedDsh, updateDshProfile } from './dsh-profile.ts'
import { DshRelay } from './dsh-relay.ts'
import type { Forward } from './dsh-relay.ts'
import type { DshStatus } from './protocol.ts'

const pref = 'alfagen-dsh-v1'
export const apiSecret = 'alfagen-api-key'
type Preference = { off: boolean; port?: number; token?: string }
type Host = Pick<OrcaWorkerApi, 'secrets' | 'host'>
type Options = {
  root?: string
  available?: boolean
  list?: typeof listModels
  send?: (key: string, ...args: Parameters<Forward>) => ReturnType<Forward>
}
type Action = 'auto' | 'on' | 'off' | 'forget'
const status = (state: DshStatus['state']): DshStatus => ({ state, count: 0 })
const failed = 'Не удалось подключить AlfaGen к DSH. Проверьте сеть и доступ к настройкам DSH.'
function preference(text: string | null): Preference {
  if (text === null) return { off: false }
  const data = JSON.parse(text)
  if (
    typeof data?.off !== 'boolean' ||
    ((data.token !== undefined || data.port !== undefined) &&
      (typeof data.token !== 'string' ||
        !/^[a-f0-9]{64}$/.test(data.token) ||
        !Number.isInteger(data.port) ||
        data.port < 1024 ||
        data.port > 65535))
  )
    throw Error()
  return data
}

// Only the worker holds the bridge. The DSH profile is never read by the
// panel and no panel request can supply a token, model list, port or path.
export class DshProvider {
  private readonly orca: Host
  private readonly options: Options
  private current = status('login')
  private relay?: { server: DshRelay; port: number; token: string; root: string }
  private readonly stop = new AbortController()
  private tasks: Promise<void> = Promise.resolve()

  constructor(orca: Host, options: Options = {}) {
    this.orca = orca
    this.options = options
  }
  sync(verified?: { key: string; ids: string[] }) {
    return this.enqueue('auto', verified)
  }
  set(enabled: boolean) {
    return this.enqueue(enabled ? 'on' : 'off')
  }
  forget() {
    return this.enqueue('forget')
  }
  async status() {
    await this.tasks
    return this.current
  }
  private close() {
    this.relay?.server.close()
    this.relay = undefined
  }
  private detach() {
    const active = this.relay
    this.close()
    // Remove only our own route on graceful unload or credentials failure.
    // Avoid leaving a DSH client pointing to a released port.
    if (active) {
      try {
        updateDshProfile(active.root, undefined, active.token)
      } catch {}
    }
  }
  dispose() {
    this.stop.abort()
    this.detach()
  }
  private enqueue(action: Action, verified?: { key: string; ids: string[] }) {
    const next = this.tasks.then(async (): Promise<DshStatus> => {
      if (this.stop.signal.aborted) return status('off')
      try {
        this.current = await this.apply(action, verified)
      } catch (e) {
        this.detach()
        this.current = {
          ...status('error'),
          message: e instanceof DshConfigError || e instanceof ClientError ? e.message : failed
        }
      }
      if (!this.stop.signal.aborted) {
        const ready = this.current.state === 'ready'
        const params = {
          id: 'alfagen-dsh',
          visible: ready || this.current.state === 'error',
          tone: ready ? ('neutral' as const) : ('warning' as const),
          text: ready ? 'AlfaGen · ' + this.current.count : 'AlfaGen · DSH',
          tooltip: ready
            ? 'Модели AlfaGen в DeepSeek Harness · ' + this.current.count
            : this.current.message || 'AlfaGen'
        }
        try {
          await this.orca.host.call('statusBar.update', params)
        } catch {}
      }
      return this.current
    })
    this.tasks = next.then(() => {})
    return next
  }

  private async account() {
    const { status } = await this.orca.host.call('secrets.protection', {})
    if (status !== 'os-keyring') return null
    const saved = await this.orca.secrets.get(apiSecret)
    return saved ? validateKey(saved) : null
  }
  private async forward(body: string, signal: AbortSignal) {
    const saved = await this.account()
    if (!saved) throw new ClientError('Войдите в AlfaGen с сохранённым ключом.', true)
    signal.throwIfAborted()
    return (this.options.send || dshCompletion)(saved, body, signal)
  }
  private async listen(root: string, old: Preference) {
    if (this.relay && this.relay.token === old.token && this.relay.root === root) return this.relay
    this.close()
    const start = async (token: string, port: number) => {
      const server = new DshRelay(token, (body, signal) => this.forward(body, signal))
      try {
        const bound = await server.start(port)
        this.stop.signal.throwIfAborted()
        return { server, token, port: bound, root }
      } catch (e) {
        server.close()
        throw e
      }
    }
    if (old.token && old.port) {
      try {
        return await start(old.token, old.port)
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw e
      }
    }
    return start(randomBytes(32).toString('hex'), 0)
  }
  private async apply(
    action: Action,
    verified?: { key: string; ids: string[] }
  ): Promise<DshStatus> {
    const secrets = this.orca.secrets
    const root = this.options.root ?? dshHome()
    if (action === 'off' || action === 'forget') this.close()
    const old = preference(await secrets.get(pref))
    this.stop.signal.throwIfAborted()
    if (action === 'off' || action === 'forget') {
      const off = action === 'off' || old.off
      if (off && !old.off) await secrets.set(pref, JSON.stringify({ ...old, off: true }))
      if (old.token) updateDshProfile(root, undefined, old.token)
      if (off) await secrets.set(pref, JSON.stringify({ off: true }))
      else if (old.token) await secrets.delete(pref)
      return status(action === 'off' ? 'off' : 'login')
    }
    if (old.off && action === 'auto') {
      this.close()
      if (old.token) updateDshProfile(root, undefined, old.token)
      return status('off')
    }
    if (!(this.options.available ?? installedDsh(root))) {
      this.detach()
      return status('missing')
    }
    let ids: string[]
    try {
      const key = await this.account()
      if (!key) {
        this.close()
        if (old.token) updateDshProfile(root, undefined, old.token)
        return status('login')
      }
      ids =
        verified?.key === key
          ? verified.ids
          : await (this.options.list || listModels)(key, this.stop.signal)
      this.stop.signal.throwIfAborted()
      if (!ids.length) throw Error()
    } catch (e) {
      // Recover an orphaned route after an unclean shutdown, including when
      // the previous key has expired and the catalog can no longer load.
      if (!this.relay && old.token && !this.stop.signal.aborted)
        updateDshProfile(root, undefined, old.token)
      throw e
    }
    const active = await this.listen(root, old)
    this.relay = active
    const next = { off: false, port: active.port, token: active.token }
    const changed = old.off || old.token !== next.token || old.port !== next.port
    if (changed) await secrets.set(pref, JSON.stringify(next))
    try {
      this.stop.signal.throwIfAborted()
      updateDshProfile(root, { port: active.port, token: active.token, models: ids }, old.token)
    } catch (e) {
      if (changed) {
        if (old.off || old.token) await secrets.set(pref, JSON.stringify(old))
        else await secrets.delete(pref)
      }
      throw e
    }
    active.server.allow(ids)
    return { state: 'ready', count: ids.length }
  }
}
