import { useEffect, useRef, useState } from 'react'
import { ButtonDesktop as Button } from '@alfalab/core-components/button/desktop'
import { InputDesktop } from '@alfalab/core-components/input/desktop'
import { Accordion } from '@alfalab/core-components/accordion'
import { Status } from '@alfalab/core-components/status'
import { Divider } from '@alfalab/core-components/divider'
import { MagnifierSIcon } from '@alfalab/icons-glyph/MagnifierSIcon'
import { ArrowRightSIcon } from '@alfalab/icons-glyph/ArrowRightSIcon'
import { CrossSIcon } from '@alfalab/icons-glyph/CrossSIcon'
import { Alert, Back, Copy, Icon, Loading, Text, Title } from './common.tsx'
import type { Props } from './common.tsx'
import { mineQuery } from '../src/protocol.ts'
import type { MyIssue, MyIssuesInput } from '../src/protocol.ts'

type List = { items: MyIssue[]; total?: number; warning?: string; stamp?: string }
const chunk = 25
const clock = () => new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
function Card({ c, item }: Props & { item: MyIssue }) {
  const { key, summary, type, status, priority, due } = item
  return (
    <article className="mine-card copy-stack" aria-label={key}>
      <div className="row">
        <Text bold>{key}</Text>
        <Text small muted className="grow">
          {type}
        </Text>
        <Copy
          label={'Скопировать ссылку на ' + key}
          content={'https://jira.moscow.alfaintra.net/browse/' + key}
        />
      </div>
      <Text className="mine-title">{summary}</Text>
      <div className="row mine-tags">
        <Status className="mine-status" view="muted-alt" uppercase={false} color="blue" size={20}>
          {status}
        </Status>
        {priority && (
          <Text small muted>
            {'Приоритет · ' + priority}
          </Text>
        )}
      </div>
      <div className="row between mine-footer">
        {due && <Text small>{'Срок ' + due.split('-').reverse().join('.')}</Text>}
        <Button
          size={32}
          view="text"
          className="mine-move"
          rightAddons={<ArrowRightSIcon />}
          title={'Подставить ' + key + ' в /move_issue'}
          onClick={() => c.leaveIssues(key)}
        >
          Изменить статус
        </Button>
      </div>
    </article>
  )
}

export function MyIssuesView({ c, project }: Props & { project: string }) {
  const [list, setList] = useState<List>()
  const [loading, setLoading] = useState(false)
  const [filter, setFilter] = useState('')
  const [visible, setVisible] = useState(chunk)
  const active = useRef<AbortController | null>(null)
  const viewport = useRef<HTMLDivElement>(null)
  const on = c.hub.connected && c.hubEnabled
  const scope = project ? 'Проект ' + project : 'Все проекты'
  useEffect(
    () => () => {
      active.current?.abort()
      active.current = null
    },
    []
  )
  function search(text: string) {
    setFilter(text)
    setVisible(chunk)
    if (viewport.current) viewport.current.scrollTop = 0
  }
  async function load() {
    if (!on || active.current) return
    const controller = new AbortController()
    const signal = controller.signal
    active.current = controller
    setLoading(true)
    search('')
    const data: List = { items: [] }
    setList({ ...data })
    let next: string | undefined
    try {
      do {
        const input: MyIssuesInput = next ? { next } : { approved: true, project }
        const result = await orca.plugin.request('jira.mine', input, { signal, timeoutMs: 100000 })
        if (!result.ok) {
          data.warning = result.error
          break
        }
        next = result.data.next
        signal.throwIfAborted()
        data.items = data.items.concat(result.data.items)
        data.total = result.data.total
        data.warning = result.data.warning
        setList({ ...data })
      } while (next && !data.warning)
      if (!data.warning && data.total === data.items.length) data.stamp = clock()
      else if (!data.warning) data.warning = 'Не все страницы доступны. Обновите список.'
    } catch {
      data.warning = 'Не удалось загрузить список. Проверьте подключение к Jira MCP.'
    } finally {
      if (next) void orca.plugin.request('jira.mine.cancel', { next }).catch(() => {})
      if (active.current === controller) {
        if (signal.aborted) data.warning = 'Загрузка остановлена.'
        if (data.warning && data.items.length) data.warning += ' Список неполный.'
        active.current = null
        setLoading(false)
        setList({ ...data })
      }
    }
  }
  const term = filter.trim().toLowerCase()
  const items = list?.items || []
  const matches = term
    ? items.filter((v) =>
        [v.key, v.summary, v.type, v.status, v.priority, v.due].join(' ').toLowerCase().includes(term)
      )
    : items
  const count = term
    ? 'Найдено ' + matches.length + ' из ' + items.length
    : list?.stamp
      ? 'Всего ' + items.length + ' · ' + list.stamp
      : list?.total !== undefined
        ? 'Загружено ' + items.length + ' из ' + list.total
        : ''
  return (
    <section className="screen" id="my-issues">
      <div className="copy-stack mine-header">
        <div className="row between">
          <Back title="К диалогу" id="mine-back" click={() => c.leaveIssues()} />
          {list &&
            (loading ? (
              <Button size={32} view="text" id="mine-stop" onClick={() => active.current?.abort()}>
                Остановить
              </Button>
            ) : (
              <Button size={32} view="text" id="mine-refresh" onClick={() => void load()}>
                Обновить
              </Button>
            ))}
        </div>
        <Title>Мои задачи</Title>
        <Text small muted>
          {scope + ' · Исполнитель — я'}
        </Text>
        {items.length > 0 && (
          <InputDesktop
            block
            size={40}
            id="mine-filter"
            placeholder="Ключ, тема, статус"
            aria-label="Поиск по задачам"
            autoComplete="off"
            spellCheck={false}
            leftAddons={<MagnifierSIcon />}
            rightAddons={
              filter ? (
                <Icon
                  title="Сбросить поиск"
                  id="mine-clear"
                  icon={<CrossSIcon />}
                  click={() => search('')}
                />
              ) : undefined
            }
            value={filter}
            onChange={(e) => search(e.target.value)}
          />
        )}
        {loading ? (
          <Loading>{count || 'Проверяю поля и получаю задачи…'}</Loading>
        ) : (
          count && (
            <Text small muted id="mine-count">
              {count}
            </Text>
          )
        )}
      </div>
      <Divider />
      <div ref={viewport} className="scroll stack mine-scroll">
        {!list ? (
          <>
            <div className="copy-stack">
              <Text bold>Активные задачи в Jira</Text>
              <Text>Включены все незавершённые задачи, в том числе из бэклога и с блокировками.</Text>
              <Text small muted>
                Сначала задачи с высоким приоритетом. При равном приоритете выше те, что обновлялись
                недавно.
              </Text>
            </div>
            <Accordion
              header={
                <Text small bold>
                  Фильтр JQL
                </Text>
              }
            >
              <pre className="hub-params">{mineQuery(project)}</pre>
            </Accordion>
            <Text small muted>
              Одно разрешение на проверку полей и чтение всех страниц этого списка через Jira MCP. Данные
              останутся в панели и не попадут в историю модели.
            </Text>
            <div className="copy-stack config-actions">
              {on ? (
                <Button view="primary" size={40} block id="mine-load" onClick={() => void load()}>
                  Разрешить чтение
                </Button>
              ) : (
                <Button view="primary" size={40} block id="mine-connect" onClick={() => c.showHub(true)}>
                  {c.hub.connected ? 'Включить MCP' : 'Подключить MCP'}
                </Button>
              )}
              <Button view="secondary" size={40} block id="mine-close" onClick={() => c.leaveIssues()}>
                Отмена
              </Button>
            </div>
          </>
        ) : (
          <>
            <Alert id="mine-error">{list.warning}</Alert>
            {list.stamp && !items.length && (
              <Text id="mine-empty">
                На вас нет активных задач{project ? ' в проекте ' + project : ''}.
              </Text>
            )}
            {term && !matches.length && <Text muted>По этому запросу ничего не найдено.</Text>}
            {matches.slice(0, visible).map((item) => (
              <Card key={item.key} c={c} item={item} />
            ))}
            {matches.length > visible && (
              <Button
                view="secondary"
                size={40}
                id="mine-more"
                block
                onClick={() => setVisible((v) => v + chunk)}
              >
                {'Показать ещё ' + Math.min(chunk, matches.length - visible)}
              </Button>
            )}
          </>
        )}
      </div>
    </section>
  )
}
