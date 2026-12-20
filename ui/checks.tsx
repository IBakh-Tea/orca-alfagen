import { useState } from 'react'
import { ButtonDesktop as Button } from '@alfalab/core-components/button/desktop'
import { Switch } from '@alfalab/core-components/switch'
import { Textarea } from '@alfalab/core-components/textarea'
import { Status } from '@alfalab/core-components/status'
import { CheckmarkSIcon } from '@alfalab/icons-glyph/CheckmarkSIcon'
import { CrossSIcon } from '@alfalab/icons-glyph/CrossSIcon'
import { PlayCompactMIcon } from '@alfalab/icons-glyph/PlayCompactMIcon'
import { ChevronRightSIcon } from '@alfalab/icons-glyph/ChevronRightSIcon'
import { CheckmarkCircleSIcon } from '@alfalab/icons-glyph/CheckmarkCircleSIcon'
import { MAX_FIXES } from '../src/protocol.ts'
import type { Finding } from '../src/protocol.ts'
import { Back, Alert, Icon, Text, Title } from './common.tsx'
import type { Props } from './common.tsx'

export function CheckBar({ c }: Props) {
  const active = !!(c.command || c.browser)
  const scan = (
    <Button
      id="scan-core"
      view="text"
      size={32}
      disabled={c.busy}
      onClick={() => void c.scan()}
      title="Проверить компоненты Core DS"
    >
      Core DS
    </Button>
  )
  return (
    <section id="checks">
      <div className="row">
        <Button
          id="configure-check"
          className="grow check-button"
          title={c.command || 'Выбрать проверку в терминале'}
          view="secondary"
          size={32}
          rightAddons={!active ? <ChevronRightSIcon /> : undefined}
          disabled={c.busy}
          onClick={() => void c.configure()}
        >
          <span className="ellipsis">{c.command || 'Терминал'}</span>
        </Button>
        <Button
          id="configure-browser"
          view={c.browser ? 'primary' : 'secondary'}
          size={32}
          disabled={c.busy}
          title={
            c.browser?.autoPort
              ? 'Порт автоматически · ' + c.browser.server
              : c.browser?.target || 'Настроить проверку в браузере'
          }
          leftAddons={c.browser ? <CheckmarkSIcon /> : undefined}
          onClick={() => void c.configureBrowser()}
        >
          Браузер
        </Button>
        {active ? (
          <>
            <Icon
              primary
              title="Запустить проверку"
              id="run-check"
              icon={<PlayCompactMIcon />}
              disabled={c.busy}
              click={() => void c.submit(c.command)}
            />
            <Icon
              title={c.browser ? 'Отключить все проверки' : 'Отозвать разрешение'}
              id="revoke-check"
              icon={<CrossSIcon />}
              disabled={c.busy}
              click={() => {
                c.disableBrowser()
                c.setGrant('')
              }}
            />
          </>
        ) : (
          scan
        )}
      </div>
      {active && (
        <>
          <div className="row between session-row">
            <Switch
              id="auto-fix"
              compact
              size={20}
              label="Автоправки"
              checked={c.auto}
              disabled={c.busy}
              onChange={(_, p) => {
                c.auto = p.checked
                c.changed()
              }}
            />
            {scan}
          </div>
          {c.browser && (
            <Text muted small className="ellipsis path web-target">
              {c.browser.autoPort ? 'Порт автоматически · ' + c.browser.server : c.browser.target}
            </Text>
          )}
          {c.browser?.serverProof && (
            <Text muted small>
              Автозапуск разрешён на сеанс
            </Text>
          )}
          <Text muted small className="session-description">
            {c.auto
              ? 'На сеанс · запись без просмотра и повтор проверки, до ' + MAX_FIXES + ' раз.'
              : 'На сеанс · правки с подтверждением.'}
          </Text>
        </>
      )}
    </section>
  )
}

export function Configure({ c }: Props) {
  const [auto, setAuto] = useState(c.auto)
  return (
    <section className="screen subpage" id="check-form">
      <Back id="back-check" title="К проекту" disabled={c.validating} click={() => c.hideCheck()} />
      <div className="copy-stack">
        <Title>Проверка кода</Title>
        <Text muted small className="path">
          {c.project?.path}
        </Text>
      </div>
      <Textarea
        id="check-command"
        label="Команда проверки"
        labelView="outer"
        block
        size={48}
        client="desktop"
        value={c.field}
        placeholder="Например, npm test"
        minRows={1}
        maxRows={6}
        resize="none"
        maxLength={360}
        autoComplete="off"
        autoCapitalize="off"
        spellCheck={false}
        disabled={c.validating}
        onChange={(e) => c.typeField(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') c.hideCheck()
          if (e.key === 'Enter') e.preventDefault()
        }}
      />
      <Switch
        id="configure-auto"
        size={20}
        compact
        block
        checked={auto}
        label="Автоправки до успеха"
        disabled={c.validating}
        onChange={(_, p) => setAuto(p.checked)}
        hint={
          auto
            ? 'Агент запишет изменения без просмотра и повторит проверку. Тесты, настройки и скрипты требуют просмотра.'
            : 'Перед записью вы сможете проверить каждый файл.'
        }
      />
      <div className="copy-stack">
        <Text muted small>
          На сеанс разрешается повтор только этой команды с теми же аргументами. Другие команды требуют
          отдельного решения.
        </Text>
        <Text muted small>
          Код выполняется с вашими правами. Вывод после фильтрации получит AlfaGen. Выбирайте доверенный
          проект.
        </Text>
        {auto && (
          <Text muted small>
            До {MAX_FIXES} наборов правок или 20 минут. При остановке уже записанные изменения
            сохраняются. В диалоге доступен откат.
          </Text>
        )}
      </div>
      <Alert id="check-error">{c.fieldError}</Alert>
      <div className="copy-stack config-actions">
        <Button
          id="check-allow"
          size={40}
          block
          view="primary"
          disabled={c.validating || !c.field.trim()}
          onClick={() => void c.accept(auto ? 'auto' : 'session')}
        >
          {auto ? 'Включить автоправки на сеанс' : c.command ? 'Заменить на сеанс' : 'На сеанс'}
        </Button>
        <Button
          id="check-once"
          size={40}
          block
          view="secondary"
          disabled={c.validating || !c.field.trim()}
          onClick={() => void c.accept('once')}
        >
          Запустить один раз
        </Button>
      </div>
    </section>
  )
}

export function Approval({ c }: Props) {
  const request = c.approval
  if (!request) return null
  const { plan, path, decide } = request
  const canKeep = plan.check && !c.command
  return (
    <section className="terminal-approval box copy-stack">
      <Text bold>Запрос на запуск</Text>
      <pre className="command-line">{plan.command}</pre>
      <Text small muted className="run-path path">
        {path}
      </Text>
      {plan.purpose && <Text>{plan.purpose}</Text>}
      <Text small muted>
        Скрипты работают с вашими правами. Вывод после фильтрации получит AlfaGen.
      </Text>
      <div className="actions">
        <Button size={32} className="decline" view="outlined" onClick={() => decide('no')}>
          Отклонить
        </Button>
        <Button
          size={32}
          className="once"
          view={canKeep ? 'secondary' : 'primary'}
          onClick={() => decide('once')}
        >
          Один раз
        </Button>
        {canKeep && (
          <Button className="session" size={32} view="primary" onClick={() => decide('session')}>
            На сеанс
          </Button>
        )}
      </div>
      {canKeep && (
        <Text small muted>
          «На сеанс» разрешает повтор этой проверки в текущем проекте.
        </Text>
      )}
    </section>
  )
}

export function Findings({ items }: { items: Finding[] }) {
  return (
    <div className="findings">
      {items.map((f, i) => (
        <div className="finding" key={i}>
          <Text small bold className="path">
            {f.path} · {f.line}
          </Text>
          <Text small muted>
            {f.message}
          </Text>
        </div>
      ))}
    </div>
  )
}

export function AuditScreen({ c }: Props) {
  const data = c.audit!
  const close = () => {
    c.audit = undefined
    c.changed()
  }
  return (
    <section className="screen subpage" id="audit">
      <Back id="back-audit" title="К проекту" click={close} />
      <div className="copy-stack">
        <Title>Проверка Core DS</Title>
        <Text muted small className="path">
          {c.project?.path}
        </Text>
      </div>
      <div className="audit-summary box copy-stack">
        <Status
          color={
            data.issueCount ? 'orange' : data.limited || !data.react || data.skipped ? 'grey' : 'green'
          }
          uppercase={false}
          view="soft"
          size={24}
        >
          {data.issueCount
            ? 'Замечаний · ' + data.issueCount
            : !data.react
              ? 'React не обнаружен'
              : 'Нет явных нарушений'}
        </Status>
        <Text>Проверено файлов JS и TS · {data.scanned}</Text>
        <Text>Файлов с React · {data.react}</Text>
        <Text>С прямым использованием Core DS · {data.core}</Text>
        <Text>Файлов с замечаниями · {data.affected}</Text>
      </div>
      {(data.limited || data.skipped > 0) && (
        <Alert info>
          Проверка неполная. {data.limited ? 'Достигнут лимит обхода. ' : ''}Пропущено при чтении ·{' '}
          {data.skipped}.
        </Alert>
      )}
      <Text small muted>
        Статический анализ доступных файлов на диске. Локальные обёртки и динамический выбор компонентов
        могут потребовать ручной проверки. Код не исполнялся.
      </Text>
      {data.issueCount > 0 && (
        <>
          <Button
            id="fix-core"
            view="primary"
            size={40}
            block
            leftAddons={<CheckmarkCircleSIcon />}
            onClick={() => {
              close()
              c.type(
                (c.dialog.draft ? c.dialog.draft + '\n\n' : '') +
                  'Проверь проект через audit_core_ds. Замени нарушения в React на компоненты @alfalab/core-components, сохрани поведение и проверь результат.'
              )
            }}
          >
            Подготовить задачу агенту
          </Button>
          {data.issueCount > data.findings.length && (
            <Text small muted>
              Показаны первые {data.findings.length} замечаний.
            </Text>
          )}
          <Findings items={data.findings} />
        </>
      )}
    </section>
  )
}
