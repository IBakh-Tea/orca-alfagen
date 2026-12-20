import type { OrcaWorkerApi } from 'orca/worker'
import { lstatSync, realpathSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { ClientError } from './api.ts'
import type { BrowserPage, Folder, Project } from './protocol.ts'

const HOME = realpathSync(homedir())
const invalid = /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069\\:]/
const hidden =
  /^(?:node_modules|__pycache__|vendor-cache|coverage|dist|out|build|target|venv|Library|Keychains|certs?|certificates|secrets?|credentials?|private[-_]?keys?|\.{1,2})$/i

const assetPattern = /\.(?:png|webp|gif|jpe?g|ico|woff2?|ttf)$/i
export function allowedName(name: string, previewAsset = false) {
  return (
    !!name &&
    !name.startsWith('.') &&
    !name.startsWith('~') &&
    name === name.trim() &&
    name.length <= 255 &&
    !invalid.test(name) &&
    !hidden.test(name) &&
    !/(?:^|[._-])(?:env|secret|secrets|credentials|passwd|passwords|id_rsa|id_ed25519|kubeconfig|api[-_]?key|auth[-_]?token|private[-_]?key|keystore)(?:[._-]|$)/i.test(
      name
    ) &&
    assetPattern.test(name) === previewAsset &&
    !/\.(?:pem|p12|pfx|crt|cer|der|key|asc|pub|kdbx?|jks|gpg|pgp|sqlite3?|db|log|bak|swp|zip|tgz|gz|bz2|7z|xz|jar|pdf|docx?|xlsx?|pptx?|mp[34]|mov|exe|so|dll|dylib|class|pyc|wasm|bin|map)$/i.test(
      name
    )
  )
}

export function filePath(input: unknown, directory = false, previewAsset = false) {
  if (typeof input !== 'string' || input.length > 700)
    throw new ClientError('Нужен относительный путь в проекте.')
  const relativeName = input.replace(/^\.\//, '')
  const name = directory ? relativeName.replace(/\/$/, '') : relativeName
  if (directory && (input === '.' || input === './' || input === '')) return ''
  const segments = name.split('/')
  if (
    isAbsolute(input) ||
    !name ||
    segments.length > 30 ||
    segments.some(
      (part, index) => !allowedName(part, previewAsset && !directory && index === segments.length - 1)
    )
  ) {
    throw new ClientError('Путь вне проекта или закрыт для доступа.')
  }
  return name
}

export function fileError(error: unknown): ClientError {
  if (error instanceof ClientError) return error
  const code = (error as { code?: string })?.code
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
    return new ClientError('Нет прав на доступ к файлу или каталогу.')
  }
  if (code === 'ENOENT') return new ClientError('Файл или каталог не найден.')
  if (code === 'EEXIST') return new ClientError('Файл уже существует. Проверьте проект ещё раз.')
  if (code === 'ENOSPC') return new ClientError('Недостаточно места на диске.')
  return new ClientError('Не удалось выполнить операцию с файлами проекта.')
}

export function identity(root: string) {
  const stat = lstatSync(root, { bigint: true })
  if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync.native(root) !== root) {
    throw new ClientError('Выберите обычную локальную папку без символических ссылок.')
  }
  return String(stat.dev) + '-' + String(stat.ino)
}

export function verifyRoot(ref: Project) {
  if (!ref || !ref.path || identity(ref.path) !== ref.identity)
    throw new ClientError('Папка изменилась. Выберите проект заново.')
}

type Base = { path: string; workspace: string }
export class Projects {
  private host: OrcaWorkerApi
  constructor(host: OrcaWorkerApi) {
    this.host = host
  }

  private async base(): Promise<Base> {
    const focus = await this.host.host.call('workspace.readContext', {})
    if (!focus?.workspaceId) throw new ClientError('Сначала откройте локальный проект в Orca.')
    const { workspaces } = await this.host.host.call('workspace.list', {})
    const active = workspaces.find((row) => row.id === focus.workspaceId)
    if (
      !active ||
      (active.hostId && active.hostId !== 'local') ||
      !isAbsolute(active.path) ||
      active.path.startsWith('//') ||
      /^\\\\/.test(active.path)
    ) {
      throw new ClientError(
        'Откройте локальную рабочую область. SSH и WSL недоступны для файлового режима.'
      )
    }
    const path = realpathSync.native(active.path)
    if (path === dirname(path) || path === dirname(HOME) || path.startsWith(HOME + '/.')) {
      throw new ClientError('Откройте отдельную папку проекта в Orca.')
    }
    return { path, workspace: active.id }
  }

  private async locate(request: Partial<Folder>) {
    const base = await this.base()
    if (request.workspace !== undefined && request.workspace !== base.workspace) {
      throw new ClientError('Рабочая область сменилась. Выберите проект заново.')
    }
    const value = request.path ?? base.path
    if (typeof value !== 'string' || value.length > 1400 || invalid.test(value))
      throw new ClientError('Некорректный путь к проекту.')
    const path = resolve(
      base.path,
      value === '~' ? HOME : value.startsWith('~/') ? join(HOME, value.slice(2)) : value
    )
    const rel = relative(base.path, path)
    if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
      throw new ClientError('Выберите папку в текущей рабочей области.')
    }
    let dir = base.path
    for (const component of rel ? rel.split(sep) : []) {
      if (!allowedName(component)) throw new ClientError('Эта папка недоступна для агента.')
      dir = join(dir, component)
      const st = lstatSync(dir)
      if (st.isSymbolicLink() || !st.isDirectory())
        throw new ClientError('Ссылки и файлы нельзя выбрать как проект.')
    }
    const real = realpathSync.native(path)
    if (real !== path) throw new ClientError('Выберите путь из списка папок.')
    const protectedRoot =
      real === HOME ||
      ['Desktop', 'Documents', 'Downloads', 'Library', 'Public'].some((n) => real === join(HOME, n))
    const selectable = !protectedRoot && allowedName(basename(real))
    return { path: real, workspace: base.workspace, selectable, parent: rel ? dirname(real) : null }
  }

  async browse(request: Partial<Folder>): Promise<BrowserPage> {
    const folder = await this.locate(request)
    const list = readdirSync(folder.path, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink() && allowedName(entry.name))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b))
    return { ...folder, children: list.slice(0, 300), limited: list.length > 300 }
  }

  async select(input: Folder): Promise<Project> {
    if (!input?.path || !input.workspace) throw new ClientError('Выберите папку проекта.')
    const { path, workspace, selectable } = await this.locate(input)
    if (!selectable)
      throw new ClientError('Выберите конкретную папку проекта, а не весь домашний каталог.')
    return { path, workspace, identity: identity(path) }
  }

  async check(input: Project): Promise<Project> {
    const actual = await this.select(input)
    if (actual.identity !== input.identity)
      throw new ClientError('Каталог проекта был заменён. Подключите его заново.')
    return actual
  }
}
