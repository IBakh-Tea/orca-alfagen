import { useState, useRef, useEffect } from 'react'
import { ButtonDesktop as Button } from '@alfalab/core-components/button/desktop'
import { InputDesktop } from '@alfalab/core-components/input/desktop'
import { PasswordInput } from '@alfalab/core-components/password-input'
import { Checkbox } from '@alfalab/core-components/checkbox'
import { FolderSIcon } from '@alfalab/icons-glyph/FolderSIcon'
import { ArrowUpSIcon } from '@alfalab/icons-glyph/ArrowUpSIcon'
import { ArrowRightSIcon } from '@alfalab/icons-glyph/ArrowRightSIcon'
import { ChevronRightSIcon } from '@alfalab/icons-glyph/ChevronRightSIcon'
import { KEY_LIMIT } from '../src/protocol.ts'
import { Back, Confirm, ErrorBox, Icon, Loading, Mark, Text, Title } from './common.tsx'
import type { Props } from './common.tsx'
import { DshSettings } from './dsh.tsx'
import { UpdateSettings } from './updates.tsx'
import { folderName } from './controller.ts'

export function Account({ c }: Props) {
  const [secret, setSecret] = useState('')
  const [remember, setRemember] = useState(false)
  const [forget, setForget] = useState(false)
  return (
    <section id="account" className="screen">
      <div className="account-wrap stack">
        {c.model && (
          <Back
            id="back"
            title="Вернуться в чат"
            disabled={c.connecting || c.dshBusy}
            click={() => c.navigate('chat')}
          />
        )}
        <Mark />
        <div className="copy-stack">
          <Title>{c.known ? 'Подключение' : 'Подключить AlfaGen'}</Title>
          <Text muted>
            {c.saved
              ? 'Ключ сохранён в защищённом хранилище Orca.'
              : c.known
                ? 'Ключ действует, пока панель остаётся в памяти.'
                : 'Введите API-ключ рабочей подписки, чтобы выбрать модель и начать чат.'}
          </Text>
        </div>
        {c.canSave && (
          <Text muted small>
            {c.book.warning ||
              'Чаты и черновики сохраняются на этом Mac в зашифрованном виде. Чтобы открыть их снова, нужен тот же API-ключ.'}
          </Text>
        )}
        {!c.known ? (
          <form
            id="signin"
            className="stack"
            autoComplete="off"
            onSubmit={(e) => {
              e.preventDefault()
              if (secret.trim()) void c.connect(secret, remember)
            }}
          >
            <PasswordInput
              id="key"
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              client="desktop"
              label="API-ключ"
              size={48}
              block
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              maxLength={KEY_LIMIT}
              disabled={c.connecting || c.dshBusy}
            />
            <Checkbox
              id="remember"
              compact
              size={20}
              label="Запомнить ключ в Orca"
              hint={
                c.canSave
                  ? remember
                    ? 'Ключ будет зашифрован на этом Mac. Если установлен DeepSeek Harness, модели подключатся и в нём.'
                    : 'Без отметки ключ останется только в памяти.'
                  : 'Защищённое хранилище недоступно.'
              }
              checked={remember}
              disabled={!c.canSave || c.connecting}
              onChange={(_, p) => setRemember(p.checked)}
            />
            <div className="copy-stack">
              <Button
                id="connect"
                type="submit"
                view="accent"
                size={40}
                block
                loading={c.connecting}
                disabled={c.connecting || !secret.trim()}
              >
                Подключиться
              </Button>
              <Button
                id="start-project"
                type="button"
                size={40}
                view="secondary"
                block
                disabled={c.connecting || c.dshBusy}
                leftAddons={<FolderSIcon />}
                onClick={() => c.pick()}
              >
                <span className="ellipsis">
                  {c.project ? 'Код · ' + folderName(c.project.path) : 'Выбрать папку для кода'}
                </span>
              </Button>
            </div>
          </form>
        ) : (
          <div className="copy-stack">
            <Button
              id="refresh"
              view="primary"
              size={40}
              block
              loading={c.connecting}
              disabled={c.connecting || c.dshBusy}
              onClick={() => void c.connect()}
            >
              Обновить модели
            </Button>
            {!forget ? (
              <Button
                id="forget"
                size={40}
                block
                disabled={c.connecting || c.dshBusy}
                onClick={() => setForget(true)}
              >
                {c.saved ? 'Отключиться и удалить ключ' : 'Отключиться'}
              </Button>
            ) : (
              <Confirm
                busy={c.connecting || c.dshBusy}
                title="Отключиться и удалить все чаты и черновики этого ключа на Mac?"
                yesId="do-forget"
                noId="cancel-forget"
                label="Отключиться"
                cancel={() => setForget(false)}
                action={() => {
                  setForget(false)
                  void c.disconnect()
                }}
              />
            )}
          </div>
        )}
        <Button
          id="mcp-account"
          size={40}
          block
          view="secondary"
          disabled={c.connecting || c.dshBusy}
          onClick={() => c.showHub(true)}
        >
          Сервисы MCP
        </Button>
        {c.hub.connected && (
          <Text small muted>
            MCP подключён отдельно. При выходе из AlfaGen ключ MCP останется в Orca.
          </Text>
        )}
        <ErrorBox c={c} id="account-error" />
        <UpdateSettings c={c} />
        <DshSettings c={c} />
      </div>
      <footer>
        <Text muted small>
          alfagen.moscow.alfaintra.net
          <br />
          Для доступа нужна корпоративная сеть или VPN.
        </Text>
      </footer>
    </section>
  )
}

export function Folders({ c }: Props) {
  const list = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (list.current) list.current.scrollTop = 0
    if (input.current) input.current.scrollLeft = input.current.scrollWidth
  }, [c.page])
  return (
    <section id="project-picker" className="screen">
      <div className="pane-top stack">
        <Back id="leave-picker" click={() => c.back()} />
        <div className="copy-stack">
          <Title>Папка проекта</Title>
          <Text muted small>
            Агент сможет читать код и передавать нужные фрагменты в AlfaGen. Выберите доверенный
            проект.
          </Text>
        </div>
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault()
            if (!c.folderBusy) void c.browse(c.path.trim())
          }}
        >
          <Icon
            id="up-dir"
            title="На уровень выше"
            icon={<ArrowUpSIcon />}
            disabled={c.folderBusy || !c.page?.parent}
            click={() => void c.browse(c.page?.parent || undefined)}
          />
          <div className="grow">
            <InputDesktop
              ref={input}
              id="folder-path"
              aria-label="Путь к папке"
              size={40}
              block
              value={c.path}
              disabled={c.folderBusy}
              onChange={(e) => {
                c.path = e.target.value
                c.changed()
              }}
              autoComplete="off"
              spellCheck={false}
              maxLength={1400}
            />
          </div>
          <Icon
            id="go-dir"
            title="Перейти"
            icon={<ArrowRightSIcon />}
            disabled={c.folderBusy}
            click={() => void c.browse(c.path.trim())}
          />
        </form>
        <ErrorBox c={c} id="folder-error" />
      </div>
      <div id="folder-list" ref={list} className="scroll">
        {c.folderBusy ? (
          <Loading>Проверяю папку…</Loading>
        ) : c.page?.children.length ? (
          c.page.children.map((name) => (
            <Button
              key={name}
              size={40}
              block
              view="transparent"
              className="folder-item"
              title={name}
              leftAddons={<FolderSIcon />}
              rightAddons={<ChevronRightSIcon />}
              onClick={() => void c.browse(c.page!.path + '/' + name)}
            >
              <span className="ellipsis">{name}</span>
            </Button>
          ))
        ) : (
          <Text small muted>
            Нет доступных подпапок.
          </Text>
        )}
        {c.page?.limited && (
          <Text small muted>
            Показаны первые 300 папок. Можно ввести путь вручную.
          </Text>
        )}
      </div>
      <div className="pane-bottom copy-stack">
        <Text muted small>
          {c.path !== c.page?.path
            ? 'Нажмите Enter, чтобы проверить путь.'
            : c.page?.selectable
              ? 'Выбрана папка «' + folderName(c.path) + '».'
              : 'Откройте папку конкретного проекта.'}
        </Text>
        <Button
          id="select-dir"
          view="primary"
          size={40}
          block
          disabled={c.folderBusy || !c.page?.selectable || c.page.path !== c.path}
          onClick={() => void c.selectFolder()}
        >
          Выбрать эту папку
        </Button>
      </div>
    </section>
  )
}
