import { execFile } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, unlinkSync, lstatSync } from 'node:fs'
import { tmpdir, homedir, userInfo } from 'node:os'
import { join, dirname, basename } from 'node:path'
import { randomUUID } from 'node:crypto'
import { ClientError } from './api.ts'
import type { Project } from './protocol.ts'
import type { Preview } from './web-preview.ts'

export type Device = 'desktop' | 'mobile'
export const devices = { desktop: { width: 1280, height: 800 }, mobile: { width: 390, height: 844 } }
export class PageFailure extends Error {}
type Response = {
  profile?: { id: string; scope: string; label: string }
  profileId?: string
  worktreeId?: string
  browserPageId?: string
  closed?: boolean
  deleted?: boolean
  entries?: { level: string; text: string }[]
  errors?: { text: string; line?: number; column?: number }[]
  result?: string
  url?: string
  path?: string
  width?: number
  height?: number
  effects?: { url?: string; newTabs?: unknown[]; downloads?: unknown[]; popups?: unknown[] }
}
class HostError extends Error {
  code: string
  constructor(code: string) {
    super('Orca browser')
    this.code = code
  }
}
export type BrowserCommand = (args: string[], signal?: AbortSignal, stdin?: string) => Promise<Response>
function hostCli() {
  const env = process.env.ORCA_CLI_COMMAND
  const path =
    env && /^\/.*\.app\/Contents\/Resources\/bin\/orca$/.test(env)
      ? env
      : '/Applications/Orca.app/Contents/Resources/bin/orca'
  if (!existsSync(path))
    throw new ClientError('CLI Orca не найден. Проверьте настольную Orca на этом Mac.')
  return path
}
export const browserCommand: BrowserCommand = async (args, signal, stdin) => {
  signal?.throwIfAborted()
  const file = hostCli()
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      [...args, '--environment', 'local', '--json'],
      {
        cwd: homedir(),
        encoding: 'utf8',
        shell: false,
        timeout: 11500,
        maxBuffer: 2 * 1024 * 1024,
        signal,
        env: {
          PATH: '/usr/bin:/bin:/usr/sbin:/opt/homebrew/bin:/usr/local/bin',
          HOME: homedir(),
          USER: userInfo().username,
          TMPDIR: tmpdir(),
          LANG: 'en_US.UTF-8'
        }
      },
      (err, stdout) => {
        if (signal?.aborted) return reject(signal.reason)
        try {
          const data = JSON.parse(stdout)
          if (!err && data.ok && data.result) return resolve(data.result)
          reject(new HostError(data.error?.code || 'host_error'))
        } catch {
          reject(new HostError('host_error'))
        }
      }
    )
    child.stdin?.on('error', () => {})
    child.stdin?.end(stdin)
  })
}

const identifier = (s: unknown): s is string => typeof s === 'string' && /^[\w.-]{5,150}$/.test(s)
const outside = () =>
  new ClientError('Страница вышла за пределы предпросмотра. Дальнейшие действия отменены.')
const failed = () =>
  new ClientError(
    'Не удалось управлять вкладкой Orca. Проверьте локальную рабочую область и запустите ещё раз.'
  )
function guard(url: string | undefined, origin: string) {
  if (
    !url ||
    url.length > 2048 ||
    !url.startsWith(origin + '/') ||
    /[\r\n]|(?:token|secret|password|session|api[_-]?key|code)=/i.test(url)
  )
    throw outside()
  try {
    const parsed = new URL(url)
    if (parsed.origin !== origin || parsed.username || parsed.password) throw outside()
  } catch {
    throw outside()
  }
  return url
}

export function readScreenshot(path: string): string | undefined {
  const parent = realpathSync.native(join(tmpdir(), 'orca-browser-screenshots'))
  if (
    !/^[a-f\d-]{36}-screenshot\.jpg$/i.test(basename(path)) ||
    realpathSync.native(dirname(path)) !== parent
  )
    return
  const stat = lstatSync(path)
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) return
  try {
    if (stat.size > 188 * 1024) return
    const bytes = readFileSync(path)
    if (bytes[0] !== 255 || bytes[1] !== 216) return
    return 'data:image/jpeg;base64,' + bytes.toString('base64')
  } finally {
    try {
      unlinkSync(path)
    } catch {}
  }
}

// Every page command is pinned to one newly allocated page. Never use the
// current tab, the user's profile, or any command supplied by a model.
export class OrcaPage {
  private id = ''
  private profile = ''
  private workspace = ''
  private location = ''
  private cli: BrowserCommand
  private signal: AbortSignal
  private origin: string
  constructor(preview: Preview, signal: AbortSignal, cli: BrowserCommand = browserCommand) {
    this.signal = signal
    this.origin = preview.origin
    this.cli = cli
  }
  private async invoke(args: string[], pinned = false, stdin?: string) {
    this.signal.throwIfAborted()
    if (!this.id) throw failed()
    const reply = await this.cli(
      [
        ...args,
        '--page',
        this.id,
        ...(pinned ? ['--expect-url', guard(this.location, this.origin)] : [])
      ],
      this.signal,
      stdin
    )
    if (reply.browserPageId && reply.browserPageId !== this.id) throw outside()
    const impact = reply.effects
    if (impact?.downloads?.length || impact?.newTabs?.length || impact?.popups?.length)
      throw new ClientError('Страница попыталась открыть новое окно или загрузку. Проверка остановлена.')
    if (impact?.url) this.location = guard(impact.url, this.origin)
    return reply
  }
  private async confirmProfile() {
    const info = await this.invoke(['tab', 'profile', 'show'])
    if (info.profileId !== this.profile || info.worktreeId !== this.workspace) throw outside()
  }
  async open(project: Project, preview: Preview, device: Device) {
    this.signal.throwIfAborted()
    const name = 'AlfaGen · ' + randomUUID().slice(0, 8)
    try {
      // Finish the two allocation calls even on Stop so that close() has both ids.
      const { profile } = await this.cli([
        'tab',
        'profile',
        'create',
        '--scope',
        'isolated',
        '--label',
        name
      ])
      if (
        !profile ||
        profile.scope !== 'isolated' ||
        profile.label !== name ||
        !identifier(profile.id) ||
        profile.id === 'default'
      )
        throw failed()
      this.profile = profile.id
      this.signal.throwIfAborted()
      const workspace = project.workspace.startsWith('folder:')
        ? project.workspace
        : 'id:' + project.workspace
      const { browserPageId } = await this.cli([
        'tab',
        'create',
        '--profile',
        this.profile,
        '--url',
        preview.start,
        '--worktree',
        workspace
      ])
      if (!identifier(browserPageId)) throw failed()
      this.id = browserPageId
      this.workspace = project.workspace
      await this.confirmProfile()
      this.location = preview.start
      await this.invoke(['capture', 'start'])
      const { width, height } = devices[device]
      const size = await this.invoke([
        'viewport',
        '--width',
        String(width),
        '--height',
        String(height),
        '--scale',
        '1',
        ...(device === 'mobile' ? ['--mobile'] : [])
      ])
      if (size.width !== width || size.height !== height) throw failed()
      const nav = await this.invoke(['goto', '--url', preview.url], true)
      this.location = guard(nav.url || nav.effects?.url || preview.url, this.origin)
    } catch (error) {
      this.signal.throwIfAborted()
      if (error instanceof ClientError) throw error
      if (error instanceof HostError && error.code === 'browser_dialog_opened')
        throw new PageFailure('Страница открыла блокирующий диалог.')
      throw failed()
    }
  }
  async observe() {
    for (let i = 0; i < 2; i++) {
      try {
        const response = await this.invoke(['eval', '--expression', readPage], true)
        const state = JSON.parse(response.result || '') as PageState
        if (
          !state ||
          !Array.isArray(state.controls) ||
          typeof state.text !== 'string' ||
          !Number.isFinite(state.width) ||
          !Number.isFinite(state.overflow)
        )
          throw failed()
        return state
      } catch (e) {
        this.signal.throwIfAborted()
        if (e instanceof ClientError) throw e
        if (e instanceof HostError && e.code === 'browser_expected_url_mismatch' && i === 0) {
          const current = await this.invoke(['snapshot', '--compact', '--depth', '1'])
          this.location = guard(current.url, this.origin)
          continue
        }
        throw failed()
      }
    }
    throw failed()
  }
  async act(
    verb: 'click' | 'hover' | 'fill' | 'check' | 'uncheck' | 'select' | 'press',
    control: Control,
    value: string
  ) {
    if (!/^body(?:>:nth-child\([1-9]\d{0,6}\)){1,35}$/.test(control.path)) throw failed()
    const arg = ['--selector', control.path]
    try {
      await this.confirmProfile()
      if (verb === 'press') {
        await this.invoke(['focus', ...arg], true)
        await this.invoke(['keypress', '--key', value], true)
      } else if (verb === 'fill') await this.invoke(['fill', ...arg, '--value-stdin'], true, value)
      else await this.invoke([verb, ...arg, ...(verb === 'select' ? ['--value', value] : [])], true)
    } catch (e) {
      this.signal.throwIfAborted()
      if (e instanceof ClientError) throw e
      if (e instanceof HostError) {
        if (e.code === 'browser_expected_url_mismatch') throw outside()
        if (
          [
            'browser_element_not_interactable',
            'browser_stale_ref',
            'browser_element_not_found',
            'browser_dialog_opened'
          ].includes(e.code)
        )
          throw new PageFailure('Элемент недоступен для действия или страница открыла диалог.')
      }
      throw failed()
    }
  }
  async errors() {
    await this.confirmProfile()
    const report = await this.invoke(['console', '--limit', '50'])
    // Orca keeps uncaught exceptions and rejected promises separate from console.error.
    const exceptions = await this.invoke(['exec', '--command', 'errors'])
    if (!Array.isArray(exceptions.errors)) throw failed()
    return [
      ...exceptions.errors
        .filter((row) => typeof row.text === 'string')
        .map(
          (row) =>
            'JavaScript' +
            (Number.isInteger(row.line) ? ' · строка ' + (row.line! + 1) : '') +
            ' · ' +
            row.text.split('\n')[0]
        ),
      ...(report.entries || [])
        .filter((row) => row.level === 'error' && typeof row.text === 'string')
        .map((row) => row.text)
    ]
  }
  async screenshot() {
    // Orca's screenshot verb lacks --expect-url. Check the bound profile
    // and the live document on both sides, and discard the file even on Stop.
    await this.confirmProfile()
    if ((await this.observe()).private) return
    const url = this.location
    const image = await this.cli(['screenshot', '--format', 'jpeg', '--page', this.id])
    const bytes = image.path ? readScreenshot(image.path) : undefined
    this.signal.throwIfAborted()
    if (image.browserPageId && image.browserPageId !== this.id) throw outside()
    await this.confirmProfile()
    if ((await this.observe()).private || this.location !== url) return
    return bytes
  }
  async close() {
    let closed = true
    if (this.id) {
      try {
        closed = !!(await this.cli(['tab', 'close', '--page', this.id])).closed
      } catch {
        closed = false
      }
      this.id = ''
    }
    if (this.profile) {
      try {
        const r = await this.cli(['tab', 'profile', 'delete', '--profile', this.profile])
        closed = !!r.deleted && closed
      } catch {
        closed = false
      }
      this.profile = ''
    }
    return closed
  }
}
export type Control = {
  path: string
  name: string
  hint: string
  kind: string
  disabled: boolean
  checked: boolean
  value?: string
  options?: string[]
  input: boolean
  unsafe: boolean
  toggle?: boolean
}
export type PageState = {
  title: string
  text: string
  controls: Control[]
  width: number
  height: number
  overflow: number
  visual: boolean
  private: boolean
  ready: boolean
  loading?: boolean
  clippedControls?: boolean
  clippedText?: boolean
}

// This expression is constant. No user text, model output, selectors, URLs or
// content from a page are interpolated into executable JavaScript.
const readPage = String.raw`(() => {
  const clean=(v,n=90)=>String(v||'').replace(/\s+/g,' ').trim().slice(0,n)
  const controls=[]
  const visible=(el)=>{
    const r=el.getBoundingClientRect()
    if(!r.width||!r.height)return false
    const style=getComputedStyle(el)
    return style.visibility==='visible' && style.display!=='none' && style.opacity!=='0' && !el.closest('[hidden],[inert],[aria-hidden=true]')
  }
  const route=el=>{
    let path=''
    while(el && el!==document.body){
      const index=Array.prototype.indexOf.call(el.parentElement.children,el)+1
      path='>:nth-child('+index+')'+path
      el=el.parentElement
    }
    return 'body'+path
  }
  const sensitive=el=>/^(password|file|hidden)$/i.test(el.type||'')||
    /passw|парол|token|секрет|одноразов|verification.code|card.number|security.code|credit.card|cvv|otp|keychain|auth.code|\bcc-|номер карт|код подтверждения/i.test(
      [el.id,el.name,el.placeholder,el.autocomplete,el.getAttribute('aria-label'),el.labels?.[0]?.innerText].join(' '))
  let privatePage=false
  for(const el of document.querySelectorAll('button,a[href],input,textarea,select,summary,[contenteditable=true],[role=button],[role=checkbox],[role=switch],[role=radio],[role=link],[role=option],[role=menuitem],[role=tab],[role=combobox],[role=textbox],[role=slider]')){
    if(!visible(el))continue
    if(sensitive(el)){privatePage=true;continue}
    const tag=el.tagName.toLowerCase()
    const field=tag==='input'||tag==='textarea'
    const type=field?el.type:''
    const kind=clean(el.getAttribute('role')||(field?type:tag),36)
    const by=(el.getAttribute('aria-labelledby')||'').split(/\s+/).slice(0,5).map(id=>document.getElementById(id)?.innerText||'').join(' ').trim()
    const label=el.labels?.[0]?.innerText
    const name=clean(el.getAttribute('aria-label')||by||label||(!field&&tag!=='select'?el.innerText:'')||
      el.placeholder||el.title||el.querySelector('img')?.alt||(/^(button|submit|reset)$/.test(type)?el.value:'')||el.getAttribute('data-testid')||el.id||el.name)
    const hint=clean(el.placeholder||el.getAttribute('data-testid')||el.title||el.name||el.id)
    const link=el.closest('a[href]')
    const unsafe=!!(link&&(link.hasAttribute('download')||link.target&&link.target!=='_self'||link.origin!==location.origin))||
      !!(el.form&&(new URL(el.form.action||location.href,location.href).origin!==location.origin||el.form.target&&el.form.target!=='_self'))||
      !!el.closest('label[for]')&&el.closest('label[for]').control?.type==='file' ||
      el.hasAttribute('download')||!!el.getAttribute('formtarget')||!!el.getAttribute('formaction')
    const input=field&&/^(?:text|textarea|number|search|email|tel|date|time|url)$/.test(type)
    controls.push({path:route(el),name,hint,kind,disabled:!!(el.matches(':disabled')||el.readOnly||el.getAttribute('aria-disabled')==='true'),
      toggle:el.hasAttribute('aria-pressed')||el.hasAttribute('aria-checked')||el.hasAttribute('aria-selected'),
      checked:!!el.checked||el.getAttribute('aria-checked')==='true'||el.getAttribute('aria-selected')==='true'||el.getAttribute('aria-pressed')==='true',
      input,unsafe:!!unsafe,options:tag==='select'?Array.from(el.options).slice(0,20).map(opt=>clean(opt.value,64)):undefined})
    if(controls.length>70)break
  }
  const root=document.documentElement
  const body=document.body
  const rawText=body?.innerText||''
  const text=rawText.slice(0,18000)
  const loading=!controls.length&&(/^(?:loading|загрузка|загружаем(?: данные)?|подождите|please wait)[\s.…!]*$/i.test(text.trim())||
    !!body?.matches('[aria-busy=true]')||!!body?.firstElementChild?.matches('[aria-busy=true]'))
  const visual=!!Array.from(document.querySelectorAll('canvas,svg,img,video')).slice(0,80).find(el=>visible(el)&&el.getBoundingClientRect().width>24)
  return {title:clean(document.title,120),text,controls:controls.slice(0,70),clippedControls:controls.length>70,clippedText:text.length<rawText.length,width:window.innerWidth,height:window.innerHeight,
    overflow:Math.max(0,root.scrollWidth-root.clientWidth),visual,private:privatePage||!!document.querySelector('input[type=password],input[autocomplete=one-time-code]')||
      Array.from(document.querySelectorAll('input,textarea,select')).some(el=>visible(el)&&sensitive(el)),
    loading,ready:!!body&&document.readyState!=='loading'}
})()`
