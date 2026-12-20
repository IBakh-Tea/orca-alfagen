import { useState } from 'react'
import { ButtonDesktop as Button } from '@alfalab/core-components/button/desktop'
import { Divider } from '@alfalab/core-components/divider'
import { Alert, Confirm, Text } from './common.tsx'
import type { Props } from './common.tsx'

export function DshSettings({ c }: Props) {
  const [confirm, setConfirm] = useState(false)
  if (!c.saved) return null
  const dsh = c.dsh
  const ready = dsh?.state === 'ready'
  const error = dsh?.state === 'error'
  const disabled = c.busy || c.connecting
  const summary = !dsh
    ? 'Проверяю подключение…'
    : ready
      ? 'Подключено моделей · ' + dsh.count
      : dsh.state === 'off'
        ? 'Модели отключены от DSH'
        : dsh.state === 'missing'
          ? 'Установите DeepSeek Harness на этот Mac и повторите проверку.'
          : dsh.state === 'login'
            ? 'Войдите с сохранённым ключом.'
            : 'Подключение недоступно'
  return (
    <section id="dsh-settings" className="copy-stack" aria-label="AlfaGen в DeepSeek Harness">
      <Divider />
      <Text bold>AlfaGen в DeepSeek Harness</Text>
      <div role="status">
        <Text small id="dsh-status">
          {summary}
        </Text>
      </div>
      {error && <Alert id="dsh-error">{dsh.message}</Alert>}
      {(ready || dsh?.state === 'off') && (
        <Text small muted>
          {ready
            ? 'В новом чате Orca выберите DeepSeek Harness и модель AlfaGen. Панель можно закрыть. Инструментами и правами управляет DSH.'
            : 'Модели доступны в панели AlfaGen. При подключении они также появятся в DSH.'}
        </Text>
      )}
      {!ready && dsh && dsh.state !== 'login' && (
        <Button
          id="dsh-enable"
          size={32}
          type="button"
          block
          view="secondary"
          disabled={disabled}
          loading={c.dshBusy}
          onClick={() => void c.setDsh(true)}
        >
          {dsh.state === 'missing' ? 'Проверить ещё раз' : 'Подключить к DSH'}
        </Button>
      )}
      {(ready || error) &&
        (confirm ? (
          <Confirm
            busy={disabled}
            title="Убрать модели AlfaGen из DSH? Текущие запросы DSH к ним прервутся. Чаты в панели сохранятся."
            yesId="dsh-stop"
            noId="dsh-cancel"
            label="Отключить"
            cancel={() => setConfirm(false)}
            action={() => {
              setConfirm(false)
              void c.setDsh(false)
            }}
          />
        ) : (
          <Button
            id="dsh-disable"
            size={32}
            type="button"
            block
            view="secondary"
            disabled={disabled}
            onClick={() => setConfirm(true)}
          >
            Отключить от DSH
          </Button>
        ))}
    </section>
  )
}
