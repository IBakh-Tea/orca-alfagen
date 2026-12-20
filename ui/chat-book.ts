import {
  HISTORY_PART,
  HISTORY_BYTES,
  chatScope,
  bytes,
  panelCommand,
  isSearch
} from '../src/protocol.ts'
import type {
  ChatEdit,
  ChatInfo,
  Credentials,
  ChatPage,
  ChatSaved,
  SavedChat,
  SavedPair,
  JiraSkill,
  Project,
  Result
} from '../src/protocol.ts'
import type { Turn } from './controller.ts'

export type Dialog = ChatInfo & {
  updated: number
  turns: Turn[]
  jiraSkill?: JiraSkill
  shortened?: boolean
}
const onlyMemory = 'История недоступна. Новые сообщения останутся только в памяти этой панели.'
const newId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
    b.toString(16).padStart(2, '0')
  ).join('')

export function answerText(turn: Turn) {
  return (
    turn.passes
      .map((p) => p.text)
      .join('\n\n')
      .trim() || 'Агент завершил работу с проектом.'
  )
}
function restored(chat: SavedChat): Dialog {
  return {
    ...chat,
    turns: chat.turns.map(({ query, answer }, i) => ({
      id: 'saved-' + chat.id + '-' + i,
      query,
      auto: false,
      committed: true,
      passes: [
        { text: answer, status: '', results: [], web: [], actions: [], files: [], autoCheck: false }
      ]
    }))
  }
}
function info(d: Dialog): ChatInfo {
  const command = panelCommand(d.draft)
  const draft = isSearch(command) || command === 'my_issues' ? '' : d.draft
  return { id: d.id, model: d.model, project: d.project, draft }
}
function scope(d: Dialog) {
  return chatScope(d.model, d.project)
}
export function hasContent(d: Dialog) {
  return !!(d.draft || d.turns.length)
}

// All updates from this frame are ordered, including a draft saved just
// before changing models, starting a new conversation or signing out.
export class ChatBook {
  rows: Dialog[] = []
  warning = ''
  private revision = ''
  private key: Credentials
  private changed: () => void
  private tail: Promise<unknown> = Promise.resolve()
  private pendingDraft?: Dialog
  private timer?: ReturnType<typeof setTimeout>
  private startedTyping = 0
  private connected = false
  private memoryOnly = false
  constructor(credentials: Credentials, changed: () => void) {
    this.key = credentials
    this.changed = changed
  }
  get ready() {
    return this.connected
  }
  get persistent() {
    return !!this.revision
  }
  get visible() {
    return this.rows.filter(hasContent)
  }
  private data<T>(result: Result<T>) {
    if (!result.ok) {
      this.warning = result.error
      throw new Error('history unavailable')
    }
    return result.data
  }
  async load(canSave: boolean) {
    if (!canSave) {
      this.memoryOnly = this.connected = true
      this.warning =
        'Защищённое хранилище Orca недоступно. Чаты останутся только в памяти этой панели.'
      return
    }
    const items: Dialog[] = []
    let page: ChatPage
    let offset = 0
    let revision: string | undefined
    try {
      do {
        page = this.data(
          await orca.plugin.request('history.read', {
            ...this.key,
            offset,
            ...(revision ? { revision } : {})
          })
        )
        items.push(...page.chats.map(restored))
        revision = page.revision
        offset = page.next ?? 0
      } while (offset)
      this.rows = items
      this.revision = revision
    } catch {
      this.warning ||= onlyMemory
    }
    this.connected = true
    return this.rows[0]
  }
  current(model: string, project?: Project) {
    return (
      this.rows.find((c) => scope(c) === chatScope(model, project)) || this.create(model, project)
    )
  }
  create(model: string, project?: Project): Dialog {
    const chat = { id: newId(), model, project, draft: '', updated: Date.now(), turns: [] }
    this.rows.unshift(chat)
    return chat
  }
  private promote(d: Dialog) {
    this.rows = [d, ...this.rows.filter((c) => c !== d && (scope(c) !== scope(d) || hasContent(c)))]
    d.updated = Date.now()
  }
  private queue(edit: ChatEdit): Promise<boolean> {
    const write = async () => {
      if (!this.revision) return false
      try {
        const text = JSON.stringify(edit)
        let result: ChatSaved | null = null
        for (let offset = 0; offset < text.length; offset += HISTORY_PART) {
          const data = text.slice(offset, offset + HISTORY_PART)
          result = this.data(
            await orca.plugin.request('history.write', {
              ...this.key,
              revision: this.revision,
              offset,
              data,
              more: offset + data.length < text.length
            })
          )
        }
        if (!result) throw new Error('missing receipt')
        this.revision = result.revision
        if (result.removed.length)
          this.rows = this.rows.filter((c) => !result.removed.includes(c.id))
        if (result.shortened)
          this.warning = 'Достигнут лимит истории. На диске сохранены последние сообщения и чаты.'
        this.changed()
        return true
      } catch {
        this.revision = ''
        this.warning ||= onlyMemory
        this.changed()
        return false
      }
    }
    const task = this.tail.then(write)
    this.tail = task
    return task
  }
  private cancelTimer() {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    this.pendingDraft = undefined
  }
  draft(d: Dialog) {
    const now = Date.now()
    const first = !this.timer || now - this.startedTyping >= 1500
    this.cancelTimer()
    if (first) {
      this.startedTyping = now
      void this.save(d)
    } else this.pendingDraft = d
    this.timer = setTimeout(() => void this.flush(), 250)
  }
  flush() {
    const d = this.pendingDraft
    this.cancelTimer()
    if (d) void this.save(d)
    return this.tail
  }
  save(d: Dialog, turn?: Turn) {
    if (this.pendingDraft && this.pendingDraft !== d) void this.flush()
    this.cancelTimer()
    if (!this.connected || !d.model) return Promise.resolve(false)
    this.promote(d)
    const chat = info(d)
    let pair: SavedPair | undefined
    if (turn?.committed && !turn.verification) {
      pair = { query: turn.query, answer: answerText(turn) }
      if (bytes(pair) > HISTORY_BYTES - 108 * 1024) {
        pair.answer = pair.answer.slice(0, 36000) + '\n\n[Длинный ответ сокращён в истории]'
        this.warning = 'Длинный ответ сохранён в истории частично.'
      }
    }
    if (bytes(chat) > 100 * 1024) {
      chat.draft = ''
      this.warning = 'Слишком длинный черновик остался только в этой панели.'
    }
    return this.queue({ type: 'save', chat, pair })
  }
  async remove(d: Dialog) {
    await this.flush()
    if (!this.memoryOnly) return this.queue({ type: 'delete', id: d.id })
    this.rows = this.rows.filter((c) => c !== d)
    return true
  }
  async clear() {
    this.cancelTimer()
    await this.tail
    if (this.memoryOnly) {
      this.rows = []
      return true
    }
    try {
      const data = this.data(
        await orca.plugin.request('history.clear', {
          ...this.key,
          confirmed: true,
          ...(this.revision ? { revision: this.revision } : {})
        })
      )
      this.revision = data.revision
      this.warning = ''
      this.rows = []
      return true
    } catch {
      this.warning ||= 'Не удалось очистить историю.'
      return false
    }
  }
}
