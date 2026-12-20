import { useMemo, useState } from 'react'
import { ButtonDesktop as Button } from '@alfalab/core-components/button/desktop'
import { Accordion } from '@alfalab/core-components/accordion'
import { Checkbox } from '@alfalab/core-components/checkbox'
import { Typography } from '@alfalab/core-components/typography'
import { Status } from '@alfalab/core-components/status'
import { Alert, Confirm, Copy, Loading, Mark, Text } from './common.tsx'
import type { Props } from './common.tsx'
import { Findings } from './checks.tsx'
import { BrowserReport } from './browser.tsx'
import type { FileReview, Pass, Turn } from './controller.ts'
import type { CommandResult } from '../src/protocol.ts'

function inline(text: string) {
  return text.split(/(\x60[^\x60\n]+\x60|\*\*[^*\n]+\*\*)/g).map((part, i) =>
    i % 2 === 0 ? (
      part
    ) : part.startsWith('\x60') ? (
      <code key={i}>{part.slice(1, -1)}</code>
    ) : (
      <Typography.Text key={i} weight="bold" view="primary-small">
        {part.slice(2, -2)}
      </Typography.Text>
    )
  )
}

// Only text nodes, semantic structure and Core components. No remote links or raw HTML.
function Markdown({ text }: { text: string }) {
  const blocks = useMemo(() => {
    const lines = text.replace(/\r\n?/g, '\n').split('\n')
    if (lines.length > 2000 || text.length > 60000) return <Text>{text}</Text>
    const output = []
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      const fence = line.match(/^\s*\x60\x60\x60(.*)/)
      if (fence) {
        const code = []
        while (++i < lines.length && !/^\s*\x60\x60\x60/.test(lines[i])) code.push(lines[i])
        const content = code.join('\n')
        output.push(
          <section key={i} className="code-block">
            <div className="row between code-top">
              <Text small muted>
                {fence[1].trim().slice(0, 40) || 'Код'}
              </Text>
              <Copy content={content} label="Скопировать код" />
            </div>
            <pre>{content}</pre>
          </section>
        )
        continue
      }
      if (!line.trim()) continue
      const heading = line.match(/^#{1,6}\s+(.+)/)
      const bullet = line.match(/^\s*[-*+]\s+(.+)/)
      output.push(
        <Text key={i} bold={!!heading}>
          {bullet ? '• ' : ''}
          {inline(heading?.[1] || bullet?.[1] || line)}
        </Text>
      )
    }
    return output
  }, [text])
  return <div className="answer">{blocks}</div>
}

function ResultCard({ result: r }: { result: CommandResult }) {
  const ok = r.exitCode === 0 && !r.timedOut && !r.noTests
  const label = r.noTests
    ? 'Нет тестов · код ' + r.exitCode
    : r.timedOut
      ? 'Тайм-аут'
      : r.exitCode === null
        ? 'Прервано'
        : (ok ? 'Успешно' : 'Ошибка') + ' · код ' + r.exitCode
  return (
    <div className="terminal-result" data-status={r.noTests ? 'empty' : ok ? 'passed' : 'failed'}>
      <Accordion
        defaultExpanded={!ok || r.closeFailed}
        header={
          <div className="grow">
            <div className="row between">
              <Status
                color={r.noTests ? 'orange' : ok ? 'green' : 'red'}
                size={20}
                uppercase={false}
                view="soft"
                className="run-status"
              >
                {label}
              </Status>
              <Text small muted>
                {(r.durationMs / 1000).toLocaleString('ru-RU', { maximumFractionDigits: 2 })} с
              </Text>
            </div>
            <code className="command-line">{r.command}</code>
          </div>
        }
      >
        <pre>{r.output || 'Нет вывода.'}</pre>
        {r.truncated && (
          <Text muted small>
            Показан конец вывода.
          </Text>
        )}
        {r.closeFailed && (
          <Alert>Orca не подтвердила закрытие терминала. Проверьте вкладку AlfaGen.</Alert>
        )}
      </Accordion>
    </div>
  )
}

function FileCard({ c, p, file: f, open }: Props & { p: Pass; file: FileReview; open: boolean }) {
  const [undo, setUndo] = useState(false)
  const isNew = f.change.original === null
  const label = {
    pending: isNew ? 'Новый файл' : 'Ожидает решения',
    applied: 'Записано на диск',
    skipped: 'Пропущено',
    undone: 'Изменение отменено'
  }[f.state]
  return (
    <section className="patch" data-state={f.state}>
      <Accordion
        defaultExpanded={open}
        header={
          <div className="grow">
            <Text small bold className="path">
              {f.change.path}
            </Text>
            <div className="row">
              <Text small muted>
                {label}
              </Text>
              <span className="added">+{f.added}</span>
              <span className="removed">−{f.removed}</span>
            </div>
          </div>
        }
      >
        <pre className="diff">
          {f.patch.split('\n').map((line, i) => (
            <span
              key={i}
              className={
                line.startsWith('+')
                  ? 'ins'
                  : line.startsWith('-')
                    ? 'del'
                    : line.startsWith('@@')
                      ? 'range'
                      : ''
              }
            >
              {line + '\n'}
            </span>
          ))}
        </pre>
        <Alert>{f.error}</Alert>
        {f.state === 'pending' && !p.issues?.length && (
          <div className="actions">
            <Button size={32} view="secondary" disabled={c.busy} onClick={() => c.skip(f)}>
              Пропустить
            </Button>
            <Button
              size={32}
              view="primary"
              className="primary"
              disabled={c.busy}
              onClick={() => void c.write(p, f, false)}
            >
              Применить
            </Button>
          </div>
        )}
        {f.state === 'applied' &&
          !p.applied &&
          (undo ? (
            <Confirm
              busy={c.busy}
              title={isNew ? 'Удалить созданный файл?' : 'Отменить правку этого файла?'}
              action={() => {
                setUndo(false)
                void c.write(p, f, true)
              }}
              label={isNew ? 'Удалить новый файл' : 'Вернуть исходный код'}
              cancel={() => setUndo(false)}
            />
          ) : (
            <Button size={32} block view="secondary" disabled={c.busy} onClick={() => setUndo(true)}>
              Отменить правку
            </Button>
          ))}
      </Accordion>
    </section>
  )
}

function ReviewList({ c, p }: Props & { p: Pass }) {
  if (!p.files.length) return null
  const waiting = p.files.some((f) => f.state === 'pending')
  const complete = !waiting && p.files.some((f) => f.state === 'applied')
  const blocked = !!p.issues?.length
  return (
    <section className="review copy-stack">
      <Text bold>
        {p.applied ? 'Автоправки · проход ' + p.applied : 'Изменения'} · {p.files.length}
      </Text>
      {!!p.issues?.length && <Findings items={p.issues} />}
      {!p.applied && !blocked && waiting && (
        <>
          <Text small muted>
            Сохраните файлы в редакторе и проверьте изменения перед записью.
          </Text>
          <div className="check-schedule">
            {p.verify || c.browser ? (
              <>
                <Checkbox
                  compact
                  size={20}
                  label="Проверить после применения"
                  disabled={c.busy}
                  checked={p.autoCheck}
                  onChange={(_, v) => {
                    p.autoCheck = v.checked
                    c.changed()
                  }}
                />
                <code className="command-line">
                  {c.browser
                    ? [c.command, 'Браузер · ' + c.browser.target].filter(Boolean).join(' + ')
                    : p.verify}
                </code>
              </>
            ) : (
              <Button
                size={32}
                view="secondary"
                block
                disabled={c.busy}
                onClick={() => void c.configure()}
              >
                Настроить проверку
              </Button>
            )}
          </div>
        </>
      )}
      {p.files.map((file, i) => (
        <FileCard key={file.change.path} c={c} p={p} file={file} open={!p.applied && i === 0} />
      ))}
      {!p.applied && complete && (p.verify || c.browser) && (
        <Button size={32} block view="secondary" disabled={c.busy} onClick={() => void c.verifyFiles(p)}>
          Проверить записанные файлы
        </Button>
      )}
    </section>
  )
}

function Undo({ c, turn }: Props & { turn: Turn }) {
  const [confirm, setConfirm] = useState(false)
  if (turn.undone || !turn.passes.some((p) => p.applied) || c.pending?.turn === turn) return null
  return confirm ? (
    <Confirm
      busy={c.busy}
      title="Отменить все автоправки этой задачи? Созданные файлы будут удалены, если они не изменились."
      label="Отменить все"
      cancel={() => setConfirm(false)}
      action={() => {
        setConfirm(false)
        void c.undo(turn)
      }}
    />
  ) : (
    <Button
      className="undo-task"
      size={32}
      block
      view="secondary"
      disabled={c.busy}
      onClick={() => setConfirm(true)}
    >
      Отменить автоправки задачи
    </Button>
  )
}

export function MessagePair({ c, turn }: Props & { turn: Turn }) {
  const content = turn.passes
    .map((p) => p.text)
    .join('\n\n')
    .trim()
  return (
    <>
      <article className={turn.verification ? 'verification-request' : 'user'}>
        <Text>{turn.verification ? 'Проверка · ' + turn.verification : turn.query}</Text>
      </article>
      <article className="assistant copy-stack">
        <div className="row author">
          <Mark small />
          <Text small bold>
            AlfaGen
          </Text>
          {turn.auto && (
            <Status color="purple" view="soft" uppercase={false}>
              Автоправки
            </Status>
          )}
          <div className="grow" />
          {content && c.pending?.turn !== turn && <Copy label="Скопировать ответ" content={content} />}
        </div>
        {turn.passes.map((p, index) => (
          <section key={index} className="pass copy-stack">
            {!!p.actions.length && (
              <Accordion
                className="activity"
                header={
                  <Text small muted>
                    {p.actions.some((a) => a.startsWith('MCP ·'))
                      ? 'Действия агента'
                      : 'Действия с проектом'}{' '}
                    · {p.actions.length}
                  </Text>
                }
              >
                <div className="steps">
                  {p.actions.map((v, i) => (
                    <Text small muted key={i}>
                      {v}
                    </Text>
                  ))}
                </div>
              </Accordion>
            )}
            {p.results.map((r, i) => (
              <ResultCard key={i} result={r} />
            ))}
            {p.web.map((r, i) => (
              <BrowserReport key={i} c={c} report={r} />
            ))}
            {p.text &&
              (p.status ? <Text className="stream">{p.text}</Text> : <Markdown text={p.text} />)}
            <Alert info>{p.paused}</Alert>
            <ReviewList c={c} p={p} />
            {p.status && !c.approval && !c.hubApproval && <Loading>{p.status}</Loading>}
          </section>
        ))}
        <Alert info>{turn.note}</Alert>
        {turn.error && turn.error !== c.error && <Alert>{turn.error}</Alert>}
        <Undo c={c} turn={turn} />
      </article>
    </>
  )
}
