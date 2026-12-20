import type { ReactNode, ReactElement } from 'react'
import { useState } from 'react'
import { ButtonDesktop as Button } from '@alfalab/core-components/button/desktop'
import { IconButtonDesktop } from '@alfalab/core-components/icon-button/desktop'
import { Typography } from '@alfalab/core-components/typography'
import { PlateDesktop } from '@alfalab/core-components/plate/desktop'
import { Spinner } from '@alfalab/core-components/spinner'
import { AlfaBankLogoMIcon } from '@alfalab/icons-logotype/AlfaBankLogoMIcon'
import { ArrowLeftSIcon } from '@alfalab/icons-glyph/ArrowLeftSIcon'
import { CheckmarkSIcon } from '@alfalab/icons-glyph/CheckmarkSIcon'
import { CopySIcon } from '@alfalab/icons-glyph/CopySIcon'
import { CrossSIcon } from '@alfalab/icons-glyph/CrossSIcon'
import type { Controller } from './controller.ts'
export type Props = { c: Controller }
export function Mark({ small = false }: { small?: boolean }) {
  return (
    <div className={small ? 'mark mini' : 'mark'} aria-hidden="true">
      <AlfaBankLogoMIcon />
    </div>
  )
}
export function Title({ children }: { children: ReactNode }) {
  return (
    <Typography.Title tag="h1" view="small" font="system" className="title">
      {children}
    </Typography.Title>
  )
}
export function Text({
  children,
  small = false,
  muted = false,
  bold = false,
  className = '',
  id
}: {
  children: ReactNode
  small?: boolean
  muted?: boolean
  bold?: boolean
  className?: string
  id?: string
}) {
  return (
    <Typography.Text
      tag="div"
      id={id}
      view={small ? 'secondary-medium' : 'primary-small'}
      weight={bold ? 'medium' : 'regular'}
      className={(muted ? 'muted ' : '') + className}
    >
      {children}
    </Typography.Text>
  )
}
export function Icon({
  id,
  title,
  icon,
  disabled,
  click,
  primary = false
}: {
  id?: string
  title: string
  icon: ReactElement
  disabled?: boolean
  click: () => void
  primary?: boolean
}) {
  return (
    <IconButtonDesktop
      id={id}
      type="button"
      className="icon-action"
      view={primary ? 'primary' : 'transparent'}
      size={32}
      title={title}
      aria-label={title}
      icon={icon}
      disabled={disabled}
      onClick={click}
    />
  )
}
export function Back({
  click,
  disabled,
  id,
  title = 'Назад'
}: {
  click: () => void
  disabled?: boolean
  id: string
  title?: string
}) {
  return (
    <Button
      id={id}
      type="button"
      view="text"
      size={32}
      disabled={disabled}
      leftAddons={<ArrowLeftSIcon />}
      onClick={click}
    >
      {title}
    </Button>
  )
}
export function Loading({ children }: { children: ReactNode }) {
  return (
    <div className="loading" role="status">
      <Spinner visible preset={16} />
      <Text small muted>
        {children}
      </Text>
    </div>
  )
}
export function Alert({
  children,
  close,
  id,
  info = false
}: {
  children?: ReactNode
  close?: () => void
  id?: string
  info?: boolean
}) {
  return children ? (
    <div role={info ? 'status' : 'alert'} id={id} className="notice">
      <PlateDesktop view={info ? 'common' : 'negative'}>
        <div className="row">
          <Text small>{children}</Text>
          {close && <Icon icon={<CrossSIcon />} title="Закрыть" click={close} />}
        </div>
      </PlateDesktop>
    </div>
  ) : null
}
export function ErrorBox({ c, id }: Props & { id?: string }) {
  return (
    <Alert
      id={id}
      close={() => {
        c.error = ''
        c.changed()
      }}
    >
      {c.error}
    </Alert>
  )
}
export function Confirm({
  title,
  action,
  label,
  busy,
  cancel,
  yesId,
  noId
}: {
  title: string
  action: () => void
  label: string
  busy: boolean
  cancel: () => void
  yesId?: string
  noId?: string
}) {
  return (
    <div className="confirmation">
      <Text>{title}</Text>
      <div className="actions">
        <Button id={noId} size={32} view="secondary" disabled={busy} onClick={cancel}>
          Назад
        </Button>
        <Button id={yesId} size={32} view="accent" disabled={busy} onClick={action}>
          {label}
        </Button>
      </div>
    </div>
  )
}
async function clipboard(text: string) {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    const selection = window.getSelection()
    if (!selection) return false
    const node = document.createElement('pre')
    node.style.cssText = 'position:fixed;left:-100000px;top:0'
    node.textContent = text
    document.body.appendChild(node)
    const previous = selection.rangeCount ? selection.getRangeAt(0) : undefined
    try {
      const range = document.createRange()
      range.selectNodeContents(node)
      selection.removeAllRanges()
      selection.addRange(range)
      return document.execCommand('copy')
    } catch {
      return false
    } finally {
      selection.removeAllRanges()
      node.remove()
      if (previous) selection.addRange(previous)
    }
  }
}
export function Copy({ content, label }: { content: string; label: string }) {
  const [status, setStatus] = useState('')
  return (
    <Icon
      title={status || label}
      icon={status === 'Скопировано' ? <CheckmarkSIcon /> : <CopySIcon />}
      click={async () => {
        setStatus((await clipboard(content)) ? 'Скопировано' : 'Выделите и скопируйте вручную')
        setTimeout(() => setStatus(''), 1800)
      }}
    />
  )
}
