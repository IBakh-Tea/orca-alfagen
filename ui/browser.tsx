import { useState } from 'react'
import { ButtonDesktop as Button } from '@alfalab/core-components/button/desktop'
import { Accordion } from '@alfalab/core-components/accordion'
import { InputDesktop } from '@alfalab/core-components/input/desktop'
import { Textarea } from '@alfalab/core-components/textarea'
import { SegmentedControl, Segment } from '@alfalab/core-components/segmented-control'
import { SelectDesktop } from '@alfalab/core-components/select/desktop'
import { Switch } from '@alfalab/core-components/switch'
import { Status } from '@alfalab/core-components/status'
import { Divider } from '@alfalab/core-components/divider'
import { MobilePhoneLineSIcon } from '@alfalab/icons-glyph/MobilePhoneLineSIcon'
import { DesktopMIcon } from '@alfalab/icons-glyph/DesktopMIcon'
import { CheckmarkSIcon } from '@alfalab/icons-glyph/CheckmarkSIcon'
import type { WebReport, WebView } from '../src/protocol.ts'
import { MAX_FIXES } from '../src/protocol.ts'
import { Back, Alert, Text, Title } from './common.tsx'
import type { Props } from './common.tsx'

export function WebSettings({ c }: Props) {
  const [auto, setAuto] = useState(c.auto)
  const [allowed, setAllowed] = useState(!!c.webForm?.serverProof)
  const w = c.webForm!
  const busy = c.validating
  const http = w.target.trim().startsWith('http:')
  const base = w.target.match(/^http:\/\/[^/]+/)?.[0] || ''
  return (
    <section className="screen subpage" id="browser-form">
      <Back id="back-browser" title="К проекту" disabled={busy} click={() => c.hideCheck()} />
      <div className="copy-stack">
        <Title>Проверка в браузере</Title>
        <Text muted small className="path">
          {c.project?.path}
        </Text>
      </div>
      <div className="copy-stack">
        {!!c.servers.length && (
          <Switch
            compact
            block
            size={20}
            id="browser-auto-port"
            checked={!!w.autoPort}
            disabled={busy}
            label="Определять порт автоматически"
            hint={
              w.autoPort
                ? 'Плагин найдёт сервер этого проекта или запустит выбранный скрипт.'
                : 'Укажите адрес сервера или путь к HTML-файлу.'
            }
            onChange={(_, p) => {
              setAllowed(false)
              c.editBrowser({
                autoPort: p.checked,
                target: p.checked ? c.serverHint : w.target,
                server: p.checked ? c.servers[0] : undefined
              })
            }}
          />
        )}
        {w.autoPort ? (
          <InputDesktop
            id="browser-route"
            label="Путь в приложении"
            labelView="outer"
            size={40}
            block
            value={w.target.slice(base.length)}
            placeholder="/"
            autoComplete="off"
            spellCheck={false}
            disabled={busy}
            maxLength={300}
            onChange={(e) =>
              c.editBrowser({
                target:
                  base + (e.target.value && !e.target.value.startsWith('/') ? '/' : '') + e.target.value
              })
            }
          />
        ) : (
          <>
            <InputDesktop
              id="browser-target"
              label="Адрес или HTML-файл"
              labelView="outer"
              size={40}
              block
              value={w.target}
              onChange={(e) => c.editBrowser({ target: e.target.value })}
              autoComplete="off"
              placeholder="http://localhost:5173/"
              spellCheck={false}
              disabled={busy}
              maxLength={400}
            />
            <Text small muted>
              {http
                ? 'Только локальный HTTP-сервер с указанным портом.'
                : 'Укажите путь в проекте, например index.html, или http://localhost:5173/.'}
            </Text>
          </>
        )}
        {http && !!c.servers.length && (
          <>
            <SelectDesktop
              id="browser-server"
              size={40}
              optionsSize={40}
              label={w.autoPort ? 'Скрипт запуска' : 'Если сервер выключен'}
              labelView="outer"
              block
              options={[
                ...(w.autoPort ? [] : [{ key: 'none', content: 'Не запускать' }]),
                ...c.servers.map((key) => ({ key, content: key }))
              ]}
              selected={w.server || 'none'}
              allowUnselect={false}
              disabled={busy}
              onChange={({ selected }) => {
                setAllowed(false)
                c.editBrowser({ server: selected?.key === 'none' ? undefined : selected?.key })
              }}
            />
            {w.server && (
              <Switch
                id="server-session"
                compact
                block
                size={20}
                checked={allowed}
                disabled={busy}
                label="Разрешить автозапуск на сеанс"
                hint={
                  allowed
                    ? w.server +
                      ' будет запускаться с вашими правами без повторного запроса. После проверки плагин остановит свой сервер.'
                    : 'Плагин запросит подтверждение перед каждым запуском скрипта. Действуют ваши права.'
                }
                onChange={(_, p) => setAllowed(p.checked)}
              />
            )}
          </>
        )}
      </div>
      <div className="copy-stack">
        <Text bold>Размер экрана</Text>
        <SegmentedControl
          size={32}
          selectedId={w.viewport}
          disabled={busy}
          segmentWidth="equal"
          onChange={(id) => {
            if (id === 'desktop' || id === 'mobile' || id === 'both') c.editBrowser({ viewport: id })
          }}
        >
          <Segment id="desktop" title="ПК" />
          <Segment id="mobile" title="Телефон" />
          <Segment id="both" title="Оба" />
        </SegmentedControl>
        <Text muted small>
          {w.viewport === 'desktop'
            ? '1280 × 800'
            : w.viewport === 'mobile'
              ? '390 × 844'
              : '1280 × 800 и 390 × 844'}{' '}
          · проверка загрузки, ширины и ошибок в консоли.
        </Text>
      </div>
      <div className="copy-stack">
        <Switch
          compact
          block
          size={20}
          id="browser-interactive"
          checked={w.interactive}
          disabled={busy}
          label="Действия на странице"
          onChange={(_, p) =>
            c.editBrowser({ interactive: p.checked, ...(!p.checked ? { scenario: '' } : {}) })
          }
          hint={
            w.interactive
              ? 'Агент выберет действия по задаче. Можно задать свой сценарий.'
              : 'Проверка без кликов и ввода.'
          }
        />
        {w.interactive && (
          <Textarea
            id="browser-scenario"
            client="desktop"
            block
            size={48}
            minRows={2}
            maxRows={5}
            resize="none"
            maxLength={850}
            label="Что проверить"
            labelView="outer"
            placeholder="Введи «Кофе», нажми «Добавить» и проверь список"
            value={w.scenario}
            disabled={busy}
            onChange={(e) => c.editBrowser({ scenario: e.target.value })}
          />
        )}
        <InputDesktop
          id="browser-expected"
          size={40}
          block
          label="Ожидаемый текст"
          labelView="outer"
          maxLength={160}
          autoComplete="off"
          placeholder="Необязательно"
          disabled={busy}
          value={w.expected}
          onChange={(e) => c.editBrowser({ expected: e.target.value })}
        />
      </div>
      <Divider />
      <Switch
        compact
        block
        size={20}
        id="browser-auto"
        checked={auto}
        disabled={busy}
        label="Автоправки до успеха"
        onChange={(_, p) => setAuto(p.checked)}
        hint={
          auto
            ? 'Запись без просмотра. До ' +
              MAX_FIXES +
              ' попыток или 20 минут. При остановке правки сохранятся.'
            : 'Перед записью вы сможете проверить каждый файл.'
        }
      />
      <div className="copy-stack">
        {c.command && (
          <Text small bold>
            На сеансе сначала выполняется {c.command}, затем проверка в браузере.
          </Text>
        )}
        <Text muted small>
          Используйте доверенный проект с тестовыми данными. Orca откроет отдельную вкладку. Внешние
          ресурсы и запросы на запись через предпросмотр ограничены.
        </Text>
        <Text muted small>
          AlfaGen получает текст страницы и ошибки после фильтрации
          {w.autoPort ? ', а также найденный порт' : ''}. Снимки остаются на этом устройстве.
        </Text>
      </div>
      <Alert id="browser-error">{c.fieldError}</Alert>
      <div className="copy-stack config-actions">
        <Button
          block
          size={40}
          view="primary"
          disabled={busy || !w.target.trim()}
          id="enable-browser"
          onClick={() => void c.acceptBrowser('session', auto, allowed && !!w.server)}
        >
          {c.browser ? 'Сохранить на сеанс' : 'Включить на сеанс'}
        </Button>
        <Button
          block
          size={40}
          view="secondary"
          disabled={busy || !w.target.trim()}
          id="once-browser"
          onClick={() => void c.acceptBrowser('once', false)}
        >
          Проверить один раз
        </Button>
        <Text muted small>
          Разовая проверка не включает автоправки и разрешения на сеанс.
        </Text>
        {c.browser && (
          <Button
            block
            size={32}
            view="text"
            disabled={busy}
            id="off-browser"
            onClick={() => c.disableBrowser()}
          >
            Отключить браузер
          </Button>
        )}
      </div>
    </section>
  )
}

function ViewCard({ view, c }: { view: WebView } & Props) {
  const mobile = view.device === 'mobile'
  const title = (mobile ? 'Телефон' : 'ПК') + ' · ' + view.width + ' × ' + view.height
  const photo = view.screenshot
  return (
    <div className="web-view copy-stack">
      <div className="row">
        {mobile ? <MobilePhoneLineSIcon /> : <DesktopMIcon />}
        <Text small bold>
          {title}
        </Text>
      </div>
      {view.title && (
        <Text small muted>
          {view.title}
        </Text>
      )}
      {view.steps.map((step, i) => (
        <div className="row web-step" key={i}>
          <CheckmarkSIcon />
          <Text small>{step}</Text>
        </div>
      ))}
      {view.issues.map((message, i) => (
        <Alert key={i}>{message}</Alert>
      ))}
      {view.observed && (
        <>
          <Text small bold>
            На странице
          </Text>
          <pre className="web-observed">{view.observed}</pre>
        </>
      )}
      {view.note && (
        <Text muted small>
          {view.note}
        </Text>
      )}
      {photo && (
        <>
          <img className="web-thumb" src={photo} alt={'Снимок страницы, ' + title} />
          <Button
            size={32}
            view="secondary"
            className="open-photo"
            disabled={c.busy}
            onClick={() => {
              c.photo = { url: photo, title }
              c.changed()
            }}
          >
            Открыть снимок
          </Button>
        </>
      )}
    </div>
  )
}

export function BrowserReport({ report: r, c }: { report: WebReport } & Props) {
  const good = r.status === 'passed'
  const blocked = r.status === 'blocked'
  return (
    <section className="terminal-result browser-result" data-status={r.status}>
      <Accordion
        defaultExpanded={!good}
        header={
          <div className="copy-stack">
            <div className="row between">
              <Status
                color={good ? 'green' : blocked ? 'orange' : 'red'}
                size={20}
                uppercase={false}
                view="soft"
              >
                {good ? 'Браузер · пройдено' : blocked ? 'Браузер · остановлено' : 'Браузер · ошибка'}
              </Status>
              <Text small muted>
                {(r.durationMs / 1000).toLocaleString('ru-RU', { maximumFractionDigits: 1 })} с
              </Text>
            </div>
            <code className="command-line">
              {r.resolvedTarget || (r.autoPort ? 'Порт не определён' : r.target)}
            </code>
            {r.serverMode && (
              <Text small muted>
                {r.serverMode === 'existing'
                  ? 'Использован работающий сервер'
                  : r.serverStopped
                    ? 'Временный сервер остановлен'
                    : r.serverStopped === false
                      ? 'Остановка сервера не подтверждена'
                      : 'Временный сервер для проверки'}
              </Text>
            )}
            {!!r.views.length && (
              <Text small muted>
                {r.views.map((v) => (v.device === 'mobile' ? 'Телефон' : 'ПК')).join(' и ')} ·{' '}
                {r.views.filter((v) => v.screenshot).length} сним.
              </Text>
            )}
          </div>
        }
      >
        {r.views.map((view) => (
          <ViewCard c={c} key={view.device} view={view} />
        ))}
        {r.note && <Alert info>{r.note}</Alert>}
      </Accordion>
    </section>
  )
}

export function Snapshot({ c }: Props) {
  const [zoom, setZoom] = useState(false)
  const photo = c.photo!
  return (
    <section className="screen" id="web-photo">
      <div className="pane-top copy-stack">
        <div className="row between">
          <Back
            id="close-photo"
            title="К диалогу"
            click={() => {
              c.photo = undefined
              c.changed()
            }}
          />
          <Button size={32} view="secondary" onClick={() => setZoom(!zoom)}>
            {zoom ? 'Вписать' : '100 %'}
          </Button>
        </div>
        <Text small muted>
          {photo.title}
        </Text>
      </div>
      <div className="photo-area">
        <img className={zoom ? 'zoom' : ''} src={photo.url} alt={photo.title} />
      </div>
    </section>
  )
}
