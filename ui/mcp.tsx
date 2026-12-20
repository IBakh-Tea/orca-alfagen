import { useState } from 'react'
import { ButtonDesktop as Button } from '@alfalab/core-components/button/desktop'
import { PasswordInput } from '@alfalab/core-components/password-input'
import { Status } from '@alfalab/core-components/status'
import { Accordion } from '@alfalab/core-components/accordion'
import { Switch } from '@alfalab/core-components/switch'
import { Divider } from '@alfalab/core-components/divider'
import { Alert, Text, Title, Confirm, Back } from './common.tsx'
import type { Props } from './common.tsx'
import { KEY_LIMIT, services, jiraReadTitle } from '../src/protocol.ts'
import type { Service } from '../src/protocol.ts'

export function HubSettings({ c }: Props) {
  const [key, setKey] = useState('')
  const [changing, setChanging] = useState(false)
  const [forget, setForget] = useState(false)
  const { connected, servers } = c.hub
  const editing = !connected || changing
  const ready = servers.filter((s) => s.names?.length).length
  const total = servers.reduce((n, s) => n + (s.names?.length || 0), 0)
  const busy = c.hubBusy
  const ids = Object.keys(services) as Service[]
  async function connect() {
    if (!key.trim() || busy) return
    const secret = key.trim()
    setKey('')
    await c.connectHub(secret)
    if (!c.hubError) setChanging(false)
  }
  return (
    <section id="mcp-settings" className="screen subpage">
      <Back
        id="mcp-back"
        title={c.screen === 'account' ? 'К подключению' : 'К диалогу'}
        disabled={busy}
        click={() => c.showHub(false)}
      />
      <div className="copy-stack">
        <Title>Сервисы MCP</Title>
        <Text muted small>
          evc.mcphub.alfaintra.net
        </Text>
        {connected && !editing && (
          <Status
            color={c.hubError || ready !== ids.length ? 'orange' : 'green'}
            size={24}
            uppercase={false}
            view="soft"
          >
            {busy
              ? 'Проверяю подключение…'
              : c.hubError
                ? 'Проверка не удалась'
                : 'Сервисов ' + ready + ' из ' + ids.length + ' · инструментов ' + total}
          </Status>
        )}
      </div>
      {editing ? (
        <div className="copy-stack">
          <PasswordInput
            id="mcp-key"
            value={key}
            onChange={(e) => setKey(e.target.value)}
            client="desktop"
            label="Ключ MCP"
            aria-label="Ключ MCP"
            size={48}
            block
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            maxLength={KEY_LIMIT}
            disabled={busy || !c.canSave}
          />
          <Text muted small>
            После проверки ключ сохранится отдельно от ключа AlfaGen в защищённом хранилище Orca.
          </Text>
          {!c.canSave && <Alert>Для подключения откройте защищённое хранилище Orca.</Alert>}
          <Button
            id="mcp-connect"
            size={40}
            view="accent"
            block
            loading={busy}
            disabled={busy || !key.trim() || !c.canSave}
            onClick={() => void connect()}
          >
            {connected ? 'Проверить и заменить ключ' : 'Подключить MCP'}
          </Button>
          {connected && (
            <Button
              size={32}
              block
              view="text"
              disabled={busy}
              onClick={() => {
                setKey('')
                setChanging(false)
              }}
            >
              Отмена
            </Button>
          )}
        </div>
      ) : (
        <Switch
          id="mcp-enabled"
          size={20}
          compact
          block
          checked={c.hubEnabled}
          disabled={busy}
          onChange={(_, p) => {
            c.hubEnabled = p.checked
            c.changed()
          }}
          label="MCP в чате и коде"
          hint="Действует для всех моделей, пока открыта панель. При новом открытии сохранённый ключ подключается автоматически."
        />
      )}
      <Alert id="mcp-error">{c.hubError}</Alert>
      <div className="copy-stack">
        <Text small muted>
          Перед вызовом MCP агент покажет параметры и спросит разрешение. Ответ после фильтрации
          получит AlfaGen. Для /my_issues разрешение охватывает все страницы списка. Список остаётся
          в панели. В «Умном поиске» запрос отправляется по кнопке выбранного сервиса. Для ответа
          AlfaGen есть отдельная кнопка.
        </Text>
        <Divider />
        {ids.map((id) => {
          const state = servers.find((s) => s.id === id)
          const tools = state?.names
          const title = (
            <div className="row between">
              <Text bold small>
                {services[id]}
              </Text>
              {tools?.length ? (
                <Status size={20} view="soft" color="green" uppercase={false}>
                  {String(tools.length)}
                </Status>
              ) : state?.error ? (
                <Status size={20} view="soft" color="orange" uppercase={false}>
                  Ошибка
                </Status>
              ) : null}
            </div>
          )
          return (
            <div key={id} className="hub-row">
              {tools?.length ? (
                <Accordion header={title}>
                  <div className="copy-stack hub-list">
                    {tools.map((t) => (
                      <code key={t}>{t}</code>
                    ))}
                  </div>
                </Accordion>
              ) : (
                title
              )}
              {state?.error && (
                <Text small muted>
                  {state.error}
                </Text>
              )}
            </div>
          )
        })}
      </div>
      {connected && !editing && (
        <div className="copy-stack">
          <Button
            id="mcp-refresh"
            block
            size={40}
            view="secondary"
            disabled={busy}
            onClick={() => void c.connectHub()}
          >
            Проверить сервисы
          </Button>
          <Button
            id="mcp-replace"
            block
            size={32}
            view="text"
            disabled={busy}
            onClick={() => {
              setChanging(true)
              setForget(false)
            }}
          >
            Заменить ключ
          </Button>
          {forget ? (
            <Confirm
              busy={busy}
              title="Отключить MCP и удалить только его ключ из Orca?"
              yesId="mcp-forget-yes"
              noId="mcp-forget-no"
              label="Удалить ключ"
              cancel={() => setForget(false)}
              action={() => {
                setForget(false)
                void c.forgetHub()
              }}
            />
          ) : (
            <Button
              id="mcp-forget"
              block
              size={32}
              view="text"
              disabled={busy}
              onClick={() => setForget(true)}
            >
              Отключить MCP
            </Button>
          )}
        </div>
      )}
    </section>
  )
}

export function HubApproval({ c }: Props) {
  const action = c.hubApproval
  if (!action) return null
  const { prompt, decide } = action
  const jiraRead = prompt.service === 'jira' && jiraReadTitle(prompt.name)
  return (
    <section id="mcp-approval" className="screen subpage">
      <Back id="mcp-stop" title="Остановить задачу" click={() => c.stop()} />
      <div className="copy-stack">
        <Title>{prompt.planRead ? 'Проверить родителя' : jiraRead || 'Запрос MCP'}</Title>
        {prompt.planRead && (
          <>
            <Text small bold>
              {'Уже созданы · ' + prompt.planRead.created.join(', ')}
            </Text>
            <Text small>
              Перед созданием работы {prompt.planRead.position} из {prompt.planRead.total} проверим
              тип и статус её родителя. Отказ остановит план.
            </Text>
          </>
        )}
        <Text bold>{services[prompt.service]}</Text>
        <code className="command-line">{prompt.name}</code>
        {!jiraRead && prompt.description && (
          <Text small muted>
            {prompt.description}
          </Text>
        )}
      </div>
      <div className="copy-stack">
        <Text small bold>
          Параметры вызова
        </Text>
        <pre className="hub-params">{prompt.parameters}</pre>
      </div>
      <div className="copy-stack">
        <Text small>
          {jiraRead
            ? 'Только чтение. Для создания или изменения задачи потребуется отдельное подтверждение.'
            : prompt.readOnly
              ? 'Сервис пометил действие как чтение.'
              : 'Операция может изменить данные. Проверьте действие и параметры.'}
        </Text>
        <Text small muted>
          {prompt.service === 'web' ? 'Поисковый запрос уйдёт в Яндекс. ' : ''}Ответ после
          фильтрации получит AlfaGen.
        </Text>
      </div>
      <div className="copy-stack config-actions">
        <Button size={40} block id="mcp-once" view="primary" onClick={() => decide(true)}>
          {jiraRead ? 'Разрешить чтение' : 'Разрешить один раз'}
        </Button>
        <Button size={40} block id="mcp-decline" view="secondary" onClick={() => decide(false)}>
          Отклонить
        </Button>
      </div>
    </section>
  )
}
