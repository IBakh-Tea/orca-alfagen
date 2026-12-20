import { useState } from 'react'
import { ButtonDesktop as Button } from '@alfalab/core-components/button/desktop'
import { InputDesktop } from '@alfalab/core-components/input/desktop'
import { MagnifierSIcon } from '@alfalab/icons-glyph/MagnifierSIcon'
import { TrashCanLineSIcon } from '@alfalab/icons-glyph/TrashCanLineSIcon'
import { Alert, Back, Copy, Confirm, Icon, Text, Title } from './common.tsx'
import type { Props } from './common.tsx'
import { folderName } from './controller.ts'
import { answerText } from './chat-book.ts'
import type { Dialog } from './chat-book.ts'

function title(d: Dialog) {
  return (d.turns[0]?.query || d.draft).trim().replace(/\s+/g, ' ').slice(0, 160) || 'Черновик'
}
function matches(d: Dialog, query: string) {
  const has = (s: string) => s.toLowerCase().includes(query)
  return (
    !query ||
    has(d.model) ||
    has(d.project?.path || '') ||
    has(d.draft) ||
    d.turns.some((t) => has(t.query) || has(answerText(t)))
  )
}
const stamp = new Intl.DateTimeFormat('ru-RU', {
  day: 'numeric',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit'
})
function ReadOnly({ d }: { d: Dialog }) {
  return (
    <div id="history-preview" className="scroll">
      <div className="stack">
        {d.turns.map((t) => (
          <section className="copy-stack" key={t.id}>
            <Text className="user">{t.query}</Text>
            <div className="row between">
              <Text bold>AlfaGen</Text>
              <Copy label="Скопировать ответ" content={answerText(t)} />
            </div>
            <Text className="history-text">{answerText(t)}</Text>
          </section>
        ))}
        {!!d.draft && (
          <section className="copy-stack">
            <div className="row between">
              <Text bold>Черновик</Text>
              <Copy label="Скопировать черновик" content={d.draft} />
            </div>
            <Text className="history-text">{d.draft}</Text>
          </section>
        )}
      </div>
    </div>
  )
}
export function ChatHistory({ c }: Props) {
  const [filter, setFilter] = useState('')
  const [deleting, setDeleting] = useState<Dialog | 'all'>()
  const [preview, setPreview] = useState<Dialog>()
  const rows = c.book.visible
  const query = filter.trim().toLowerCase()
  const list = rows.filter((d) => matches(d, query))
  const disabled = c.busy || !!deleting
  const open = async (d: Dialog) => {
    if (!(await c.openDialog(d))) setPreview(d)
  }
  const remove = async () => {
    if (!deleting) return
    await c.deleteDialog(deleting === 'all' ? undefined : deleting)
    setDeleting(undefined)
  }
  return (
    <section id="chat-history" className="screen">
      <div className="pane-top copy-stack">
        <Back
          id="leave-history"
          title={preview ? 'К истории' : 'Вернуться в чат'}
          disabled={disabled}
          click={() => {
            if (preview) {
              setPreview(undefined)
              c.historyError = ''
              c.changed()
            } else c.showHistory(false)
          }}
        />
        <Title>{preview ? 'Просмотр чата' : 'История чатов'}</Title>
        {preview ? (
          <Text muted small>
            {preview.model}
            {preview.project ? ' · ' + folderName(preview.project.path) : ''}
          </Text>
        ) : (
          rows.length > 0 && (
            <InputDesktop
              id="history-filter"
              size={40}
              block
              value={filter}
              placeholder="Поиск по чатам"
              aria-label="Поиск по чатам"
              autoComplete="off"
              spellCheck={false}
              leftAddons={<MagnifierSIcon />}
              disabled={disabled}
              onChange={(e) => setFilter(e.target.value)}
              clear
              onClear={() => setFilter('')}
            />
          )
        )}
        <Alert id="history-error" info={!!preview}>
          {c.historyError || c.book.warning}
        </Alert>
      </div>
      {preview ? (
        <ReadOnly d={preview} />
      ) : (
        <>
          <div id="history-list" className="scroll">
            {!list.length && (
              <div className="copy-stack history-empty">
                <Text bold>{query ? 'Ничего не найдено' : 'Здесь появятся ваши чаты'}</Text>
                <Text muted small>
                  {query
                    ? 'Попробуйте другое слово, название модели или проекта.'
                    : 'Напишите сообщение или оставьте черновик. Вернуться к нему можно через значок часов.'}
                </Text>
              </div>
            )}
            {list.map((d) => {
              const name = title(d)
              const project = d.project ? folderName(d.project.path) : 'Чат'
              return (
                <div className="row history-row" key={d.id}>
                  <div className="grow">
                    <Button
                      className="history-item"
                      size={64}
                      view="transparent"
                      block
                      disabled={disabled}
                      title={name + ' · ' + d.model + (d.project ? ' · ' + d.project.path : '')}
                      onClick={() => void open(d)}
                    >
                      <span className="ellipsis history-caption">{name}</span>
                      <span className="ellipsis history-meta">
                        {d.draft ? 'Черновик · ' : ''}
                        {stamp.format(d.updated)} · {project} · {d.model}
                      </span>
                    </Button>
                  </div>
                  <Icon
                    title={'Удалить чат «' + name.slice(0, 60) + '»'}
                    icon={<TrashCanLineSIcon />}
                    disabled={disabled}
                    click={() => setDeleting(d)}
                  />
                </div>
              )
            })}
          </div>
          <div className="pane-bottom copy-stack">
            {deleting ? (
              <Confirm
                title={
                  deleting === 'all'
                    ? 'Удалить все чаты и черновики для этого ключа на Mac? Это действие нельзя отменить.'
                    : 'Удалить чат «' + title(deleting).slice(0, 60) + '» вместе с черновиком?'
                }
                label="Удалить"
                noId="cancel-delete"
                yesId="confirm-delete"
                busy={c.busy}
                cancel={() => setDeleting(undefined)}
                action={() => void remove()}
              />
            ) : (
              <>
                {c.book.persistent && (
                  <Text small muted>
                    Чаты зашифрованы на этом Mac. Для восстановления нужен тот же API-ключ.
                  </Text>
                )}
                {(rows.length > 0 || (!c.book.persistent && c.canSave)) && (
                  <Button
                    id="clear-history"
                    size={40}
                    block
                    view="secondary"
                    disabled={disabled}
                    onClick={() => setDeleting('all')}
                  >
                    Очистить историю
                  </Button>
                )}
              </>
            )}
          </div>
        </>
      )}
    </section>
  )
}
