import { useEffect, useRef, useState, useSyncExternalStore, useLayoutEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { ButtonDesktop as Button } from '@alfalab/core-components/button/desktop'
import { SelectDesktop } from '@alfalab/core-components/select/desktop'
import { SegmentedControl, Segment } from '@alfalab/core-components/segmented-control'
import { Textarea } from '@alfalab/core-components/textarea'
import { Divider } from '@alfalab/core-components/divider'
import { SettingsCompactSIcon } from '@alfalab/icons-glyph/SettingsCompactSIcon'
import { ClockRepeatCwCompactLineSIcon } from '@alfalab/icons-glyph/ClockRepeatCwCompactLineSIcon'
import { ChatHistory } from './history.tsx'
import { PlusSIcon } from '@alfalab/icons-glyph/PlusSIcon'
import { FolderSIcon } from '@alfalab/icons-glyph/FolderSIcon'
import { ArrowUpSIcon } from '@alfalab/icons-glyph/ArrowUpSIcon'
import { StopCompactMIcon } from '@alfalab/icons-glyph/StopCompactMIcon'
import { MagnifierSIcon } from '@alfalab/icons-glyph/MagnifierSIcon'
import { CheckmarkCircleSIcon } from '@alfalab/icons-glyph/CheckmarkCircleSIcon'
import { ListSIcon } from '@alfalab/icons-glyph/ListSIcon'
import { PencilSIcon } from '@alfalab/icons-glyph/PencilSIcon'
import { Alert, Confirm, ErrorBox, Icon, Loading, Mark, Text, Title } from './common.tsx'
import type { Props } from './common.tsx'
import { Controller, folderName } from './controller.ts'
import { Account, Folders } from './account.tsx'
import { CheckBar, Approval, AuditScreen, Configure } from './checks.tsx'
import { MessagePair } from './conversation.tsx'
import { WebSettings, Snapshot } from './browser.tsx'
import { HubApproval, HubSettings } from './mcp.tsx'
import { JiraApproval, SkillBar, suggestions } from './jira.tsx'
import { MyIssuesView } from './my-issues.tsx'
import { UpdateBanner, InstallScreen } from './updates.tsx'
import { SearchView } from './search.tsx'
import { panelCommand, panelCommands, isSearch, searchCommands } from '../src/protocol.ts'
import type { PanelSkill } from '../src/protocol.ts'
import '@alfalab/core-components/vars/colors-bluetint.css'
import '@alfalab/core-components/vars/gaps.css'
import '@alfalab/core-components/vars/border-radius.css'
import '@alfalab/core-components/vars/typography-vars.css'
import '@alfalab/core-components/themes/dark.css'
import './panel.css'

function Header({ c }: Props) {
  const [reset, setReset] = useState(false)
  const { project } = c
  return (
    <header>
      <div className="row model-bar">
        <Mark small />
        <div className="grow">
          <span id="models-label" className="visually-hidden">
            Модель
          </span>
          <SelectDesktop
            id="models"
            className="model-select"
            size={40}
            optionsSize={40}
            block
            allowUnselect={false}
            selected={c.model}
            options={c.models.map((key) => ({ key, content: key }))}
            disabled={c.busy}
            optionsListWidth="content"
            fieldProps={{ 'aria-label': 'Модель' }}
            onChange={({ selected }) => {
              if (selected?.key) {
                c.selectModel(selected.key)
                setReset(false)
              }
            }}
          />
        </div>
        <Icon
          id="history"
          title="История чатов"
          icon={<ClockRepeatCwCompactLineSIcon />}
          disabled={c.busy}
          click={() => c.showHistory(true)}
        />
        <Icon
          id="reset"
          title="Новый чат"
          icon={<PlusSIcon />}
          disabled={c.busy || (!c.dialog.turns.length && !c.dialog.draft)}
          click={() => setReset(true)}
        />
        <Icon
          id="settings"
          title="Подключение и обновления"
          icon={<SettingsCompactSIcon />}
          disabled={c.busy}
          click={() => c.navigate('account')}
        />
      </div>
      <div id="mode-bar" className="row between">
        <SegmentedControl
          size={32}
          selectedId={project ? 'code' : 'chat'}
          segmentWidth="content"
          disabled={c.busy}
          onChange={(id) => {
            if (c.busy || id === (project ? 'code' : 'chat')) return
            setReset(false)
            if (id === 'chat') c.setProject()
            else if (c.lastProject) c.setProject(c.lastProject)
            else c.pick()
          }}
        >
          <Segment id="chat" title="Чат" />
          <Segment id="code" title="Код" />
        </SegmentedControl>
        <Button
          id="mcp"
          size={32}
          view="transparent"
          title="Сервисы MCP"
          disabled={c.busy}
          onClick={() => c.showHub(true)}
          leftAddons={
            c.hub.connected && c.hubEnabled ? <span className="hub-light" aria-hidden /> : undefined
          }
        >
          MCP
        </Button>
        <Button
          id="choose-folder"
          view="transparent"
          size={32}
          title={project?.path || 'Выбрать папку'}
          aria-label={project ? 'Сменить папку ' + folderName(project.path) : 'Выбрать папку'}
          disabled={c.busy}
          leftAddons={<FolderSIcon />}
          onClick={() => c.pick()}
        >
          <span className="ellipsis">
            {project ? (
              folderName(project.path)
            ) : (
              <>
                <span className="folder-long">Выбрать папку</span>
                <span className="folder-short">Папка</span>
              </>
            )}
          </span>
        </Button>
      </div>
      <UpdateBanner c={c} />
      <Alert
        id="history-warning"
        info={c.book.persistent}
        close={
          c.book.persistent
            ? () => {
                c.book.warning = ''
                c.changed()
              }
            : undefined
        }
      >
        {c.book.warning}
      </Alert>
      {project && <CheckBar c={c} />}
      {reset && (
        <Confirm
          title="Начать новый чат? Текущий останется в истории. Проверки отключатся."
          busy={c.busy}
          yesId="do-reset"
          noId="cancel-reset"
          action={() => {
            c.resetDialog()
            setReset(false)
          }}
          cancel={() => setReset(false)}
          label="Начать"
        />
      )}
      <Divider />
    </header>
  )
}
function Starters({ c }: Props) {
  return (
    <div id="starters" className="copy-stack">
      <Button
        id="start-create"
        block
        size={40}
        view="outlined"
        disabled={c.busy}
        leftAddons={<PlusSIcon />}
        onClick={() => {
          c.type('/create_issue ' + c.dialog.draft.trimStart())
          document.getElementById('prompt')?.focus()
        }}
      >
        Создать задачу
      </Button>
      <Button
        id="start-mine"
        block
        size={40}
        view="outlined"
        disabled={c.busy}
        leftAddons={<ListSIcon />}
        onClick={() => c.openIssues()}
      >
        Мои задачи
      </Button>
      <Button
        id="start-search"
        block
        size={40}
        view="outlined"
        disabled={c.busy}
        leftAddons={<MagnifierSIcon />}
        onClick={() => c.openSearch('arag')}
      >
        Умный поиск
      </Button>
    </div>
  )
}
const codeStarters = [
  {
    name: 'Проверить и исправить',
    text: 'Запусти выбранную проверку. Найди причину ошибок, исправь исходный код и повтори проверку. Не меняй тесты.',
    icon: CheckmarkCircleSIcon
  },
  {
    name: 'Внести изменения',
    text: 'Изучи проект и реализуй задачу. Проверь результат.',
    icon: PencilSIcon
  },
  {
    name: 'Изучить проект',
    text: 'Изучи структуру проекта и объясни основные точки входа. Ничего не меняй.',
    icon: FolderSIcon
  },
  {
    name: 'Добавить тесты',
    text: 'Изучи тесты проекта и добавь проверки граничных случаев для следующего модуля.',
    icon: ListSIcon
  }
]
function Empty({ c }: Props) {
  const skill = panelCommand(c.dialog.draft) || c.dialog.jiraSkill
  if (skill) {
    if (isSearch(skill)) {
      const mode = searchCommands[skill]
      return (
        <section id="empty" className="stack">
          <Mark />
          <div className="copy-stack">
            <Title>{mode.label}</Title>
            <Text muted>{mode.hint}</Text>
          </div>
          <div className="copy-stack">
            <Text small bold>
              Пример запроса
            </Text>
            <Text className="jira-example">{'/' + skill + ' ' + mode.example}</Text>
            <Text muted small>
              Проверьте запрос на следующем экране перед отправкой.
            </Text>
          </div>
        </section>
      )
    }
    const creating = skill === 'create_issue'
    const mine = skill === 'my_issues'
    const key = /^\/move_issue\s+([a-z][a-z0-9_]*-[1-9]\d*)\s*$/i.exec(
      c.dialog.draft.trimStart()
    )?.[1]
    return (
      <section id="empty" className="stack">
        <Mark />
        <div className="copy-stack">
          <Title>{panelCommands[skill].label}</Title>
          <Text muted>
            {key
              ? 'Укажите нужный статус и причину перехода для ' + key + '.'
              : panelCommands[skill].hint}
          </Text>
        </div>
        <div className="copy-stack">
          <Text small bold>
            Пример запроса
          </Text>
          <Text className="jira-example">
            {mine
              ? '/my_issues DEMO'
              : creating
                ? 'В проекте DEMO нужна история. Аналитик выгружает отчёт в CSV, чтобы сверить суммы. В файле должны сохраниться фильтры и порядок колонок.'
                : 'Проверь ' +
                  (key || 'DEMO-42') +
                  ' и подготовь перевод в In Progress. Разработка началась.'}
          </Text>
          <Text small muted>
            {creating &&
              'Для эпика начните с /create_issue Epic. При необходимости попросите разбить его на истории и работы. '}
            {mine
              ? 'Для одного проекта добавьте его ключ. Список откроется после разрешения на чтение.'
              : 'Каждое изменение в Jira требует вашего подтверждения.'}
          </Text>
        </div>
      </section>
    )
  }
  return (
    <section id="empty" className="stack">
      <Mark />
      <div className="copy-stack">
        <Title>{c.project ? 'Что изменить в проекте?' : 'Чем помочь?'}</Title>
        <Text muted>
          {!c.project
            ? 'Задайте вопрос, выберите действие или введите «/» для всех команд.'
            : c.auto
              ? 'Агент сможет записывать изменения в выбранную папку и повторять проверку без запроса на каждый файл.'
              : c.browser
                ? 'Агент предложит правки и проверит интерфейс после записи. Нажмите ▶ для проверки текущей страницы.'
                : 'Агент предложит правки. Чтобы проверить результат, настройте терминал или браузер.'}
        </Text>
      </div>
      {!c.project ? (
        <Starters c={c} />
      ) : (
        <div id="code-starters" className="copy-stack">
          {codeStarters.map((s) => (
            <Button
              block
              view="outlined"
              size={40}
              key={s.name}
              leftAddons={<s.icon />}
              onClick={() => {
                if (!c.dialog.draft) c.type(s.text + '\n\n')
                document.getElementById('prompt')?.focus()
              }}
            >
              {s.name}
            </Button>
          ))}
        </div>
      )}
    </section>
  )
}

function Composer({ c }: Props) {
  const next = c.preview
  const stop = !!c.pending
  const input = useRef<HTMLTextAreaElement>(null)
  const [closed, setClosed] = useState(false)
  const draft = c.dialog.draft
  const matches = c.busy || closed ? [] : suggestions(draft)
  const skill = panelCommand(draft) || c.dialog.jiraSkill
  const select = (key: PanelSkill) => {
    c.type('/' + key + ' ')
    setClosed(false)
    input.current?.focus()
  }
  useEffect(() => {
    if (!c.busy && !c.error) input.current?.focus({ preventScroll: true })
  }, [c.model, c.project, c.busy])
  return (
    <div id="bottom" className="copy-stack">
      <ErrorBox c={c} id="chat-error" />
      <SkillBar c={c} matches={matches} select={select} />
      {next?.shortened && skill !== 'my_issues' && !isSearch(skill) && (
        <Text muted small>
          В запрос войдут только последние сообщения.
        </Text>
      )}
      <Textarea
        ref={input}
        id="prompt"
        client="desktop"
        block
        size={48}
        aria-label="Сообщение"
        value={c.dialog.draft}
        placeholder={
          skill
            ? panelCommands[skill].label + ' · уточните детали…'
            : c.project
              ? 'Опишите задачу для агента…'
              : 'Спросите AlfaGen…'
        }
        resize="none"
        minRows={2}
        maxRows={6}
        maxHeight={135}
        readOnly={c.busy}
        onChange={(e) => {
          setClosed(false)
          c.type(e.target.value)
        }}
        onKeyDown={(e) => {
          if (matches.length && e.key === 'Escape') {
            e.preventDefault()
            setClosed(true)
            return
          }
          if (
            matches.length &&
            !e.shiftKey &&
            !e.nativeEvent.isComposing &&
            (e.key === 'Tab' || e.key === 'Enter' || e.key === 'ArrowDown')
          ) {
            e.preventDefault()
            if (matches.length === 1 && e.key !== 'ArrowDown') select(matches[0])
            else document.getElementById('pick-' + matches[0])?.focus()
            return
          }
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault()
            if (!e.repeat && !c.busy) void c.submit()
          }
          if (e.key === 'Escape') c.stop()
        }}
        bottomAddons={
          <div className="row between composer-row">
            <Text small muted>
              {c.writing ? (
                'Запись…'
              ) : c.approval || c.hubApproval ? (
                'Ожидаю разрешения'
              ) : stop ? (
                c.pending?.turn ? (
                  'Агент работает…'
                ) : (
                  'Проверяю Core DS…'
                )
              ) : next === null ? (
                'Сократите запрос'
              ) : matches.length ? (
                'Выберите команду'
              ) : isSearch(skill) ? (
                'Проверить запрос'
              ) : skill === 'my_issues' ? (
                'Только чтение'
              ) : skill ? (
                'Тетрис 3.0'
              ) : draft ? (
                'Shift + Enter для переноса'
              ) : (
                <Button
                  id="jira-menu"
                  size={32}
                  view="transparent"
                  disabled={c.busy}
                  title="Команды AlfaGen"
                  onClick={() => {
                    setClosed(false)
                    c.type('/')
                    input.current?.focus()
                  }}
                >
                  / Команды
                </Button>
              )}
            </Text>
            <Icon
              primary
              id="send"
              title={stop ? 'Остановить' : 'Отправить'}
              icon={stop ? <StopCompactMIcon /> : <ArrowUpSIcon />}
              disabled={!stop && (c.busy || !next || !!matches.length)}
              click={() => (stop ? c.stop() : void c.submit())}
            />
          </div>
        }
      />
    </div>
  )
}

function Chat({ c }: Props) {
  const scroll = useRef<HTMLDivElement>(null)
  const sticky = useRef(true)
  const d = c.dialog
  const counter = d.turns.length
  useLayoutEffect(() => {
    sticky.current = true
  }, [d, counter, c.approval, c.hubApproval])
  useLayoutEffect(() => {
    const box = scroll.current
    if (box && sticky.current) box.scrollTop = counter || c.pending ? box.scrollHeight : 0
  })
  if (c.config) return <Configure c={c} />
  if (c.webForm) return <WebSettings c={c} />
  if (c.photo) return <Snapshot c={c} />
  if (c.search) return <SearchView c={c} state={c.search} />
  if (c.myIssuesProject !== undefined) return <MyIssuesView c={c} project={c.myIssuesProject} />
  if (c.hubApproval?.prompt.jira) return <JiraApproval key={c.hubApproval.prompt.id} c={c} />
  if (c.hubApproval) return <HubApproval c={c} />
  if (c.audit) return <AuditScreen c={c} />
  return (
    <main id="chat" className="screen">
      <Header c={c} />
      <div
        id="scroll"
        className="scroll"
        ref={scroll}
        onScroll={(e) => {
          const box = e.currentTarget
          sticky.current = box.scrollHeight - box.scrollTop - box.clientHeight < 70
        }}
      >
        {d.shortened && (
          <Text small muted className="history-empty">
            Показаны последние сообщения этого чата.
          </Text>
        )}
        {!counter && !c.pending ? <Empty c={c} /> : null}
        <section id="messages" role="log" aria-label="Диалог">
          {d.turns.map((turn) => (
            <MessagePair key={turn.id} c={c} turn={turn} />
          ))}
          {c.approval && <Approval c={c} />}
          {c.pending && !c.pending.turn && <Loading>Проверяю Core DS…</Loading>}
        </section>
      </div>
      <Composer c={c} />
    </main>
  )
}

function App({ c }: Props) {
  useSyncExternalStore(c.subscribe, c.snapshot)
  useEffect(() => {
    c.start()
  }, [c])
  if (c.screen === 'boot')
    return (
      <div id="boot">
        <Loading>Проверяю подключение…</Loading>
      </div>
    )
  if (c.hubOpen) return <HubSettings c={c} />
  if (c.historyOpen) return <ChatHistory c={c} />
  if (c.screen === 'project') return <Folders c={c} />
  return (
    <>
      {c.screen === 'account' ? <Account c={c} /> : <Chat c={c} />}
      {c.installView && <InstallScreen c={c} />}
    </>
  )
}
const controller = new Controller()
createRoot(document.getElementById('root')!).render(<App c={controller} />)
