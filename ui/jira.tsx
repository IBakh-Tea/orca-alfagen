import { ButtonDesktop as Button } from '@alfalab/core-components/button/desktop'
import { Accordion } from '@alfalab/core-components/accordion'
import { Divider } from '@alfalab/core-components/divider'
import { Status } from '@alfalab/core-components/status'
import { CrossSIcon } from '@alfalab/icons-glyph/CrossSIcon'
import { MagnifierSIcon } from '@alfalab/icons-glyph/MagnifierSIcon'
import { PlusSIcon } from '@alfalab/icons-glyph/PlusSIcon'
import { ListSIcon } from '@alfalab/icons-glyph/ListSIcon'
import { ArrowRightSIcon } from '@alfalab/icons-glyph/ArrowRightSIcon'
import { Alert, Back, Icon, Text, Title } from './common.tsx'
import type { Props } from './common.tsx'
import { panelCommand, panelCommands, isSearch, searchCommands } from '../src/protocol.ts'
import type { PanelSkill, JiraReview } from '../src/protocol.ts'

export function suggestions(text: string) {
  const prefix = text.trimStart().toLowerCase()
  if (!/^\/[a-z_]*$/.test(prefix) || panelCommand(prefix)) return []
  return (Object.keys(panelCommands) as PanelSkill[]).filter((s) => ('/' + s).startsWith(prefix))
}

export function SkillBar({
  c,
  matches,
  select
}: Props & { matches: PanelSkill[]; select: (skill: PanelSkill) => void }) {
  const skill = panelCommand(c.dialog.draft) || c.dialog.jiraSkill
  const on = c.hub.connected && c.hubEnabled
  if (matches.length)
    return (
      <section className="jira-options" id="jira-options" aria-label="Команды AlfaGen">
        <Text small muted bold>
          Jira и поиск
        </Text>
        {matches.map((key) => (
          <Button
            block
            size={40}
            view="transparent"
            key={key}
            id={'pick-' + key}
            leftAddons={
              isSearch(key) ? (
                <MagnifierSIcon />
              ) : key === 'my_issues' ? (
                <ListSIcon />
              ) : key === 'create_issue' ? (
                <PlusSIcon />
              ) : (
                <ArrowRightSIcon />
              )
            }
            onClick={() => select(key)}
          >
            <div className="jira-choice">
              <code>{'/' + key}</code>
              <Text small muted>
                {panelCommands[key].label}
              </Text>
            </div>
          </Button>
        ))}
      </section>
    )
  if (!skill) return null
  return (
    <div id="jira-active" className="jira-active">
      <div className="row">
        <Status size={20} view="soft" color="blue" uppercase={false}>
          {isSearch(skill) ? searchCommands[skill].source : 'Jira'}
        </Status>
        <code className="grow">{'/' + skill}</code>
        <Icon
          id="exit-jira"
          title="Выйти из команды"
          icon={<CrossSIcon />}
          disabled={c.busy}
          click={() => c.exitSkill()}
        />
      </div>
      {!on && (
        <div className="row between">
          <Text small muted>
            {skill === 'my_issues' || isSearch(skill) ? 'Нужен MCP' : 'Только черновик'}
          </Text>
          <Button
            size={32}
            view="text"
            id="jira-mcp"
            disabled={c.busy}
            onClick={() => c.showHub(true)}
          >
            {c.hub.connected ? 'Включить MCP' : 'Подключить MCP'}
          </Button>
        </div>
      )}
    </div>
  )
}

const ordinary: Record<string, string> = {
  projectKey: 'Проект',
  jiraProjectKey: 'Проект',
  issueType: 'Тип задачи',
  summary: 'Тема',
  description: 'Описание',
  issueKey: 'Ключ',
  issueKeys: 'Задачи',
  transitionName: 'Переход',
  epicName: 'Название эпика',
  issueCategoryOptionId: 'ID категории',
  reporter: 'Автор',
  assignee: 'Исполнитель',
  epicKey: 'Эпик',
  parentIssueKey: 'Родитель',
  commentText: 'Комментарий',
  mentionedUserIdentifier: 'Упоминание',
  valueToUpdate: 'Новое значение',
  fieldName: 'Поле',
  updateCategory: 'Категория изменения',
  labelAction: 'Действие',
  userFields: 'Пользователи'
}
const extras: Record<string, string> = {
  customfield_10376: 'Epic Link',
  customfield_10377: 'Название эпика',
  customfield_55976: 'Родитель',
  customfield_59170: 'Delivery component',
  customfield_10372: 'Story Points',
  customfield_10375: 'Спринт',
  customfield_14871: 'Флаг блокировки',
  customfield_60871: 'Alfa DoR',
  customfield_60870: 'Alfa DoD',
  customfield_62079: 'DoD аналитики',
  customfield_62080: 'DoD разработки',
  customfield_62081: 'DoD тестирования',
  customfield_31172: 'Критерии приёмки',
  customfield_21176: 'Категория запроса'
}
function labelOf(labels: Record<string, string>, key: string) {
  return Object.hasOwn(labels, key) ? labels[key] : key
}
function asText(v: unknown) {
  if (typeof v === 'string' && v.trim()) return v
  return JSON.stringify(v, null, 2)
}
function Field({ name, value }: { name: string; value: unknown }) {
  return (
    <div className="jira-field">
      <Text small muted>
        {name}
      </Text>
      <Text className="jira-value">{asText(value)}</Text>
    </div>
  )
}
function Card({
  name,
  parameters,
  review
}: {
  name: string
  parameters: string
  review?: JiraReview
}) {
  // Only render worker-held arguments. No remote HTML, rich text or hidden field values.
  const args: Record<string, unknown> = JSON.parse(parameters)
  const create = !review || review.kind === 'create'
  const proj = args.projectKey || args.jiraProjectKey
  const type = name === 'createEpic' ? 'Epic' : args.issueType
  const source = review?.source
  const common = Object.entries(args).filter(([k, v]) => {
    if (k === 'customFields') return false
    if (create && (k === 'projectKey' || k === 'jiraProjectKey') && v === proj && proj) return false
    if (create && k === 'issueType' && v === type && type) return false
    if (review?.kind === 'transition' && k === 'transitionName') return false
    if (k === 'issueKey' && source && v === source.key) return false
    return true
  })
  const custom = args.customFields
  const fields = { ...extras, ...review?.fields }
  const defaultReporter =
    create &&
    !Object.hasOwn(args, 'reporter') &&
    !(custom && typeof custom === 'object' && Object.hasOwn(custom, 'reporter'))
  return (
    <div className="jira-card copy-stack">
      {create && (
        <div className="row jira-kinds">
          {!!proj && (
            <Status color="grey" size={20} uppercase={false} view="soft">
              {asText(proj)}
            </Status>
          )}
          {!!type && (
            <Text small bold>
              {asText(type)}
            </Text>
          )}
        </div>
      )}
      {source && (
        <div className="copy-stack jira-source">
          <Text bold>
            {(create ? 'Родитель · ' : '') + source.key + (source.type ? ' · ' + source.type : '')}
          </Text>
          {source.summary && <Text>{source.summary}</Text>}
          {source.status && review?.kind !== 'transition' && (
            <Text muted small>
              {'Сейчас · ' + source.status}
            </Text>
          )}
        </div>
      )}
      {review?.kind === 'transition' && (
        <div className="jira-target">
          <Text bold>
            {(source?.status || 'Статус не проверен') + ' → ' + asText(args.transitionName)}
          </Text>
        </div>
      )}
      {common.map(([k, v]) => (
        <Field key={k} name={labelOf(ordinary, k)} value={v} />
      ))}
      {custom && typeof custom === 'object' && !Array.isArray(custom) ? (
        Object.entries(custom).map(([k, v]) => {
          const label = labelOf(fields, k)
          return <Field key={k} name={label === k ? k : label + ' · ' + k} value={v} />
        })
      ) : custom !== undefined ? (
        <Field name="Дополнительные поля" value={custom} />
      ) : null}
      {defaultReporter && (
        <Text small muted>
          Автор не передаётся. Его определит Jira.
        </Text>
      )}
      <Accordion
        header={
          <Text small muted>
            {'Параметры MCP · ' + name}
          </Text>
        }
      >
        <pre className="hub-params">{JSON.stringify(args, null, 2)}</pre>
      </Accordion>
    </div>
  )
}

const titles = {
  create: 'Создание задачи',
  transition: 'Переход в Jira',
  flag: 'Изменение флага',
  comment: 'Комментарий в Jira'
}
const confirm = {
  create: 'Создать в Jira',
  transition: 'Подтвердить переход',
  flag: 'Изменить флаг',
  comment: 'Добавить комментарий'
}
export function JiraApproval({ c }: Props) {
  const { prompt, decide } = c.hubApproval!
  const review = prompt.jira!
  const { kind, batch } = review
  return (
    <section id="jira-approval" className="screen subpage">
      <Back id="jira-stop" title="Остановить задачу" click={() => c.stop()} />
      <div className="copy-stack">
        <Text small muted bold>
          {batch
            ? 'Предпросмотр · ' + batch.position + ' из ' + batch.total
            : 'Предпросмотр · Jira'}
        </Text>
        <Title>
          {batch?.hierarchy
            ? batch.position === 1
              ? 'Эпик и задачи'
              : 'Задача из плана'
            : titles[kind]}
        </Title>
        {batch?.hierarchy && (
          <Text small muted>
            Эпик, истории и работы создаются по очереди. Ссылки на родителя заполнятся после
            получения ключа из Jira.
          </Text>
        )}
        {!!batch?.created?.length && (
          <Text small bold>
            {'Уже созданы · ' + batch.created.join(', ')}
          </Text>
        )}
        <Text small muted>
          {kind === 'create'
            ? 'Проверьте поля. Эта задача ещё не создана.'
            : 'Проверьте изменение перед отправкой.'}
        </Text>
      </div>
      <Card name={prompt.name} parameters={prompt.parameters} review={review} />
      {review.warnings.map((x) => (
        <Alert info key={x}>
          {x}
        </Alert>
      ))}
      {batch && batch.next.length > 0 && (
        <div className="copy-stack">
          <Divider />
          <Text small bold>
            Следующие задачи
          </Text>
          <Text small muted>
            Для каждой потребуется отдельное подтверждение.
          </Text>
          {batch.next.map((item, i) => (
            <div className="copy-stack" key={i}>
              <Text small muted>
                {'Задача ' + (batch.position + i + 1) + ' из ' + batch.total}
              </Text>
              {item.parent && (
                <Text small bold>
                  {(item.parent === 1 ? 'Эпик' : 'Родитель') +
                    ' · карточка №' +
                    item.parent +
                    (batch.created?.[item.parent - 1]
                      ? ' · ' + batch.created[item.parent - 1]
                      : '')}
                </Text>
              )}
              <Card {...item} />
            </div>
          ))}
        </div>
      )}
      <div className="copy-stack config-actions">
        <Text small muted>
          {batch
            ? 'Подтверждаете только задачу ' + batch.position + ' из ' + batch.total + '. '
            : 'На проверку есть 5 минут. '}
          Ответ Jira после фильтрации доступен AlfaGen.
        </Text>
        <Button
          block
          size={40}
          view="accent"
          id="jira-confirm"
          onClick={(event: React.MouseEvent) => {
            if (event.detail <= 1) decide(true, review.consent)
          }}
        >
          {confirm[kind]}
        </Button>
        <Button
          block
          size={40}
          view="secondary"
          id="jira-revise"
          onClick={() => decide(false, undefined, true)}
        >
          Исправить в чате
        </Button>
        <Button block size={32} view="text" id="jira-decline" onClick={() => decide(false)}>
          Отклонить
        </Button>
      </div>
    </section>
  )
}
