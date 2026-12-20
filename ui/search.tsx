import { useEffect, useRef, useState } from 'react'
import { ButtonDesktop as Button } from '@alfalab/core-components/button/desktop'
import { SegmentedControl, Segment } from '@alfalab/core-components/segmented-control'
import { Textarea } from '@alfalab/core-components/textarea'
import { Divider } from '@alfalab/core-components/divider'
import { Accordion } from '@alfalab/core-components/accordion'
import { MagnifierSIcon } from '@alfalab/icons-glyph/MagnifierSIcon'
import { Alert, Back, Copy, Loading, Text, Title } from './common.tsx'
import type { Props } from './common.tsx'
import { isSearch, searchCommands } from '../src/protocol.ts'
import type { SearchResult, SearchItem } from '../src/protocol.ts'

function Source({ item, index }: { item: SearchItem; index: number }) {
  const long = item.text.length > 280
  return (
    <article className="search-card copy-stack">
      <div className="row between">
        <Text small muted className="grow">
          {'[' + index + '] ' + (item.source || 'Документ')}
        </Text>
        {item.url && <Copy label={'Скопировать ссылку ' + index} content={item.url} />}
      </div>
      <Text bold>{item.title}</Text>
      {item.text && (
        <Text className="search-text">
          {long ? item.text.slice(0, 275).trimEnd() + '…' : item.text}
        </Text>
      )}
      {(item.url || long) && (
        <Accordion
          header={
            <Text muted small>
              {long ? 'Весь фрагмент' : 'Адрес источника'}
            </Text>
          }
        >
          <div className="copy-stack">
            {long && <Text className="search-text">{item.text}</Text>}
            {item.url && (
              <Text small muted className="search-url">
                {item.url}
              </Text>
            )}
          </div>
        </Accordion>
      )}
    </article>
  )
}

function discard(id?: string) {
  if (id) void orca.plugin.request('search.close', { id }).catch(() => {})
}

export function SearchView({ c, state }: Props & { state: NonNullable<Props['c']['search']> }) {
  const { skill, queries } = state
  const web = skill === 'web_search'
  const mode = searchCommands[skill]
  const on = c.hub.connected && c.hubEnabled
  const [results, setResults] = useState<SearchResult>()
  const [answer, setAnswer] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState<'find' | 'answer'>()
  const active = useRef<AbortController | null>(null)
  const session = useRef<string>()
  const field = useRef<HTMLTextAreaElement>(null)
  const viewport = useRef<HTMLDivElement>(null)
  const query = queries[skill]
  useEffect(
    () => () => {
      active.current?.abort()
      active.current = null
      discard(session.current)
    },
    []
  )
  useEffect(() => {
    if (!queries[skill]) field.current?.focus({ preventScroll: true })
  }, [skill])
  function reset() {
    discard(session.current)
    session.current = undefined
    setResults(undefined)
    setAnswer('')
    setError('')
  }
  async function run(action: 'find' | 'answer') {
    if (!on || active.current || !query.trim()) return
    const id = session.current
    if (action === 'answer' && !id) return
    if (action === 'find') reset()
    const ctrl = new AbortController()
    const { signal } = ctrl
    active.current = ctrl
    setBusy(action)
    setError('')
    if (viewport.current) viewport.current.scrollTop = 0
    try {
      if (action === 'answer' && id) {
        const result = await c.answer(id, signal)
        signal.throwIfAborted()
        if (result.ok) setAnswer(result.data)
        else setError(result.error)
      } else {
        const result = await c.find(skill, query.trim(), signal)
        if (signal.aborted && result.ok) discard(result.data.id)
        signal.throwIfAborted()
        if (!result.ok) setError(result.error)
        else {
          session.current = result.data.id
          setResults(result.data)
        }
      }
    } catch {
      if (active.current === ctrl)
        setError(
          signal.aborted ? 'Остановлено.' : 'Не удалось получить ответ. Проверьте подключение.'
        )
    } finally {
      if (active.current === ctrl) {
        active.current = null
        setBusy(undefined)
      }
    }
  }
  return (
    <section id="smart-search" className="screen subpage" ref={viewport}>
      <div className="row between">
        <Back
          title="К диалогу"
          id="search-back"
          click={() => {
            c.search = undefined
            c.changed()
          }}
        />
        {busy && (
          <Button size={32} view="text" id="search-stop" onClick={() => active.current?.abort()}>
            Остановить
          </Button>
        )}
      </div>
      <div className="copy-stack">
        <Title>Умный поиск</Title>
        <div className="search-tabs">
          <SegmentedControl
            size={32}
            selectedId={skill}
            disabled={!!busy}
            onChange={(id) => {
              if (active.current || id === skill || !isSearch(id)) return
              reset()
              state.skill = id
              c.changed()
            }}
          >
            <Segment id="arag" title="База знаний" />
            <Segment id="web_search" title="Интернет" />
          </SegmentedControl>
        </div>
      </div>
      <div className="copy-stack">
        <Textarea
          id="search-query"
          ref={field}
          size={48}
          client="desktop"
          block
          resize="none"
          minRows={2}
          maxRows={6}
          maxHeight={140}
          aria-label="Поисковый запрос"
          placeholder={mode.example}
          value={query}
          readOnly={!!busy}
          spellCheck={false}
          autoComplete="off"
          onChange={(e) => {
            reset()
            queries[skill] = e.target.value
            c.changed()
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault()
              if (!e.repeat) void run('find')
            }
          }}
        />
        <Text small muted id="search-notice">
          {web
            ? 'Запрос уйдёт в Яндекс. Уберите внутренние ссылки, личные данные и код проекта. До 40 слов и 400 символов.'
            : 'AdvancedRAG проверит доступные вам документы. В поиске участвует только этот запрос.'}
        </Text>
        {on ? (
          <Button
            view="primary"
            size={40}
            block
            id="search-go"
            disabled={!query.trim() || !!busy}
            leftAddons={<MagnifierSIcon />}
            onClick={() => void run('find')}
          >
            {web ? 'Искать в Яндексе' : 'Искать в ARAG'}
          </Button>
        ) : (
          <Button
            view="primary"
            size={40}
            block
            id="search-connect"
            onClick={() => c.showHub(true)}
          >
            {c.hub.connected ? 'Включить MCP' : 'Подключить MCP'}
          </Button>
        )}
      </div>
      <Alert id="search-error">{error}</Alert>
      {busy && <Loading>{busy === 'find' ? 'Ищу материалы…' : 'Составляю ответ…'}</Loading>}
      {results && !results.items.length && (
        <Text id="search-empty">Ничего не найдено. Попробуйте уточнить запрос.</Text>
      )}
      {results && results.items.length > 0 && (
        <>
          <Divider />
          <section className="copy-stack">
            {answer ? (
              <>
                <div className="row between">
                  <Text bold>Ответ по источникам</Text>
                  <Copy label="Скопировать ответ" content={answer} />
                </div>
                <Text id="search-answer" className="search-text">
                  {answer}
                </Text>
              </>
            ) : (
              !busy && (
                <>
                  <Button
                    size={40}
                    view="secondary"
                    block
                    id="search-summarize"
                    onClick={() => void run('answer')}
                  >
                    Краткий ответ
                  </Button>
                  <Text small muted>
                    По этой кнопке AlfaGen получит запрос и найденные выдержки. История чата
                    останется отдельно.
                  </Text>
                </>
              )
            )}
            <Text small bold id="search-count">
              {'Источники · ' + results.items.length}
            </Text>
            {results.shortened && (
              <Text small muted>
                Часть материалов сокращена или пропущена.
              </Text>
            )}
            {results.items.map((item, i) => (
              <Source key={i} item={item} index={i + 1} />
            ))}
          </section>
        </>
      )}
    </section>
  )
}
