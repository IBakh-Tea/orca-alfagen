import { useState } from 'react'
import { ButtonDesktop as Button } from '@alfalab/core-components/button/desktop'
import { Divider } from '@alfalab/core-components/divider'
import { OutsideSIcon } from '@alfalab/icons-glyph/OutsideSIcon'
import { CrossSIcon } from '@alfalab/icons-glyph/CrossSIcon'
import { Copy, Icon, Text } from './common.tsx'
import type { Props } from './common.tsx'
import { releaseUrl } from '../src/protocol.ts'
import type { UpdateIssue } from '../src/protocol.ts'

const problems: Record<UpdateIssue, string> = {
  cli: 'Для проверки нужен GitHub CLI (gh). Установите его и войдите в GitHub.',
  access:
    'Проверьте вход через gh auth login и доступ к приватному репозиторию IBakh-Tea/orca-alfagen.',
  network: 'GitHub не ответил. Проверьте подключение и повторите проверку.',
  format: 'GitHub не вернул поддерживаемую стабильную версию.',
  limit: 'Исчерпан лимит запросов GitHub. Повторите проверку позже.'
}

function ReleaseButton({ tag, compact = false }: { tag: string; compact?: boolean }) {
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
      id="release-open"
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

export function UpdateBanner({ c }: Props) {
  const u = c.update
  if (u?.status !== 'available' || c.hiddenUpdate === u.tag) return null
  return (
    <div id="update-banner" role="status" className="row">
      <Text bold small className="grow">
        {'Доступна версия ' + u.latest}
      </Text>
      <ReleaseButton key={u.tag} tag={u.tag} compact />
      <Icon
        id="update-dismiss"
        title="Скрыть уведомление"
        icon={<CrossSIcon />}
        click={() => {
          c.hiddenUpdate = u.tag
          c.changed()
        }}
      />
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
          ? 'Доступна версия ' + u.latest + '. Обновление устанавливается вручную.'
          : u.status === 'ahead'
            ? 'Локальная версия новее релиза ' + u.latest + '.'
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
