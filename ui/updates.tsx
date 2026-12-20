import { useState } from 'react'
import { ModalDesktop } from '@alfalab/core-components/modal/desktop'
import { ButtonDesktop as Button } from '@alfalab/core-components/button/desktop'
import { Divider } from '@alfalab/core-components/divider'
import { OutsideSIcon } from '@alfalab/icons-glyph/OutsideSIcon'
import { CrossSIcon } from '@alfalab/icons-glyph/CrossSIcon'
import { Copy, Icon, Text, Title, Loading, Mark } from './common.tsx'
import type { Props } from './common.tsx'
import { GITHUB_REPO, releaseUrl } from '../src/protocol.ts'
import type { UpdateIssue, InstallIssue } from '../src/protocol.ts'

const problems: Record<UpdateIssue, string> = {
  cli: 'Для проверки нужен GitHub CLI (gh). Установите его и войдите в GitHub.',
  access: 'Проверьте вход через gh auth login и доступ к репозиторию IBakh-Tea/orca-alfagen.',
  network: 'GitHub не ответил. Проверьте подключение и повторите проверку.',
  format: 'GitHub не вернул поддерживаемую стабильную версию.',
  limit: 'Исчерпан лимит запросов GitHub. Повторите проверку позже.'
}

function ReleaseButton({
  tag,
  compact = false,
  id = 'release-open'
}: {
  tag: string
  compact?: boolean
  id?: string
}) {
  const [copy, setCopy] = useState(false)
  const url = releaseUrl(tag)
  if (!url) return null
  async function open() {
    if (!url) return
    try {
      const result = await orca.shell?.openExternal(url)
      if (!result?.opened && result?.reason !== 'cancelled') setCopy(true)
    } catch {
      setCopy(true)
    }
  }
  if (copy)
    return (
      <div className="row release-copy">
        <Text small className="grow">
          {url}
        </Text>
        <Copy content={url} label="Скопировать ссылку на релиз" />
      </div>
    )
  return (
    <Button
      id={id}
      size={32}
      type="button"
      view="text"
      rightAddons={<OutsideSIcon />}
      onClick={() => void open()}
    >
      {compact ? 'Релиз' : 'Релиз на GitHub'}
    </Button>
  )
}

function InstallButton({ c, compact = false }: Props & { compact?: boolean }) {
  return (
    <Button
      id="update-install"
      type="button"
      size={32}
      view="primary"
      block={!compact}
      disabled={c.busy || c.checkingUpdate || c.connecting}
      onClick={() => void c.prepareUpdate()}
    >
      {compact ? 'Обновить' : 'Установить обновление'}
    </Button>
  )
}

export function UpdateBanner({ c }: Props) {
  const u = c.update
  if (u?.updatedFrom && c.hiddenUpdate !== 'installed') {
    return (
      <div id="update-banner" role="status" className="row">
        <Text bold small className="grow">
          {'AlfaGen обновлён до ' + u.current}
        </Text>
        <Icon
          id="update-dismiss"
          title="Скрыть уведомление"
          icon={<CrossSIcon />}
          click={() => {
            c.hiddenUpdate = 'installed'
            c.changed()
          }}
        />
      </div>
    )
  }
  if (u?.status !== 'available' || c.hiddenUpdate === u.tag) return null
  return (
    <div id="update-banner" role="status" className="row">
      <Text bold small className="grow">
        {'Доступна версия ' + u.latest}
      </Text>
      <Icon
        id="update-dismiss"
        title="Скрыть уведомление"
        icon={<CrossSIcon />}
        click={() => {
          c.hiddenUpdate = u.tag
          c.changed()
        }}
      />
      <div className="row banner-actions">
        <InstallButton c={c} compact />
        <ReleaseButton key={u.tag} tag={u.tag} compact />
      </div>
    </div>
  )
}

export function UpdateSettings({ c }: Props) {
  const u = c.update
  const label =
    c.checkingUpdate || !u
      ? 'Проверяю релизы на GitHub…'
      : u.status === 'unavailable'
        ? problems[u.reason]
        : u.status === 'available'
          ? 'Доступна версия ' + u.latest + '. Установка начнётся после подтверждения.'
          : u.status === 'ahead'
            ? 'Локальная версия новее релиза ' + u.latest + '.'
            : u.updatedFrom
              ? 'AlfaGen обновлён с ' + u.updatedFrom + ' до ' + u.current + '.'
              : 'Установлена последняя версия.'
  return (
    <section id="update-settings" className="copy-stack" aria-label="Обновления AlfaGen">
      <Divider />
      <div className="row between">
        <Text bold>{'AlfaGen' + (u?.current ? ' ' + u.current : '')}</Text>
        {c.updateTime && !c.checkingUpdate && (
          <Text small muted>
            {'Проверка в ' + c.updateTime}
          </Text>
        )}
      </div>
      <div role="status">
        <Text small muted id="update-status">
          {label}
        </Text>
      </div>
      {u?.status === 'available' && !c.checkingUpdate && <InstallButton c={c} />}
      <div className="row update-actions">
        <Button
          id="update-check"
          size={32}
          type="button"
          view="secondary"
          disabled={c.checkingUpdate}
          loading={c.checkingUpdate}
          onClick={() => void c.checkUpdate()}
        >
          Проверить обновления
        </Button>
        {u && u.status !== 'unavailable' && !c.checkingUpdate && (
          <ReleaseButton key={u.tag} tag={u.tag} />
        )}
      </div>
    </section>
  )
}

const installProblems: Record<InstallIssue, string> = {
  expired: 'Срок подтверждения истёк. Проверьте релиз ещё раз.',
  changed: 'Релиз изменился. Посмотрите новую версию и подтвердите её отдельно.',
  network: 'Не удалось получить релиз. Проверьте подключение к GitHub и повторите попытку.',
  access: 'Для установки нужен доступ к репозиторию. Проверьте вход через gh auth login.',
  tools: 'Проверьте, что на Mac установлены Node.js 18 или новее, Git, GitHub CLI и Orca.',
  source:
    'Проверьте источник установки. Нужна локальная папка AlfaGen или основная ветка main из репозитория плагина.',
  modified:
    'В папке плагина есть локальные изменения или расхождение с релизом. Проверьте файлы и сохраните свои правки перед обновлением.',
  permissions:
    'Новая версия меняет права или состав плагина. Проверьте их и установите этот релиз вручную через Orca.',
  invalid: 'Файлы релиза не прошли проверку. Установка остановлена.',
  busy: 'Обновление уже выполняется или папка недоступна для записи. Дождитесь завершения и проверьте права на папку.',
  host: 'Не удалось подтвердить результат установки. Откройте панель заново и проверьте версию в настройках.',
  recovery:
    'Состояние файлов изменилось во время установки. Проверьте версию в Orca и содержимое папки AlfaGen перед повторной попыткой.',
  reopen: 'Новая версия установлена. Откройте панель AlfaGen заново.'
}

export function InstallScreen({ c }: Props) {
  const view = c.installView
  if (!view) return null
  return (
    <ModalDesktop
      open
      size="fullscreen"
      disableBackdropClick
      disableEscapeKeyDown={view.stage === 'installing'}
      onClose={() => c.closeUpdate()}
    >
      <section id="update-review" aria-label="Обновление AlfaGen" className="screen">
        <div className="account-wrap stack">
          <Mark />
          {view.stage === 'preparing' && <Loading>Проверяю версию на GitHub…</Loading>}
          {view.stage === 'confirm' && (
            <>
              <div className="copy-stack">
                <Title>Обновить AlfaGen?</Title>
                <Text bold>{view.preview.current + ' → ' + view.preview.latest}</Text>
              </div>
              <div className="copy-stack update-source">
                <Text small>{GITHUB_REPO}</Text>
                <Text muted small>
                  {'Коммит ' + view.preview.commit.slice(0, 12)}
                </Text>
                <ReleaseButton id="review-release" tag={view.preview.tag} />
              </div>
              <Text>
                Плагин загрузит эту версию с GitHub, обновит свою локальную папку и перезапустит
                панель.
              </Text>
              <Text small muted>
                {c.book.persistent && !c.book.warning
                  ? 'История и черновики сохранятся на этом Mac. '
                  : 'Скопируйте нужные сообщения и черновики перед установкой. '}
                При перезапуске временный ключ и разрешения на проверки сбросятся. Сохранённые ключи
                и сертификаты останутся.
              </Text>
              <Button
                id="confirm-update"
                type="button"
                size={40}
                view="accent"
                block
                onClick={() => void c.confirmUpdate()}
              >
                {'Установить ' + view.preview.latest}
              </Button>
            </>
          )}
          {view.stage === 'installing' && (
            <div role="status" className="copy-stack">
              <Loading>{'Устанавливаю AlfaGen ' + view.preview.latest + '…'}</Loading>
              <Text small muted>
                После проверки файлов Orca откроет панель заново.
              </Text>
            </div>
          )}
          {view.stage === 'done' && (
            <div role="status" className="copy-stack">
              <Title>Обновление установлено</Title>
              <Text>
                {'AlfaGen ' +
                  view.preview.latest +
                  '. Если панель не перезапустилась, откройте её заново.'}
              </Text>
            </div>
          )}
          {view.stage === 'error' && (
            <div className="copy-stack" role="alert">
              <Title>
                {view.reason === 'reopen' ? 'Обновление установлено' : 'Проверка обновления'}
              </Title>
              <Text>{installProblems[view.reason]}</Text>
            </div>
          )}
          {view.stage !== 'installing' && (
            <Button
              id="cancel-update"
              type="button"
              size={40}
              view="secondary"
              block
              onClick={() => c.closeUpdate()}
            >
              {view.stage === 'error' || view.stage === 'done' ? 'Закрыть' : 'Отмена'}
            </Button>
          )}
        </div>
      </section>
    </ModalDesktop>
  )
}
