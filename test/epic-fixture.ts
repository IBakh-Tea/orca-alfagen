import { action, call, catalog, jiraFixture, task } from './jira-fixture.ts'
import type { DraftRow } from '../src/jira.ts'
import type { HubArgs } from '../src/mcp-http.ts'

export const epic = {
  tool: 'createEpic',
  args: { projectKey: 'DEMO', epicName: 'Выгрузка отчётов', issueCategoryOptionId: '123' }
}
export const story = {
  tool: 'createIssue',
  parent: 1,
  args: { ...task, issueType: 'User Story', summary: 'Сверка отчёта' }
}
export const work = {
  tool: 'createIssue',
  parent: 2,
  args: {
    ...task,
    issueType: 'Change task',
    summary: 'Добавить выгрузку',
    customFields: { customfield_10372: 3, customfield_59170: 'Web' }
  }
}
export const processWork = {
  tool: 'createIssue',
  parent: 2,
  args: {
    ...work.args,
    issueType: 'Process task',
    summary: 'Подготовить инструкцию',
    customFields: { customfield_10372: 1, customfield_59170: 'Документация' }
  }
}
export const tree = [epic, story, work]
export const plan = (items: DraftRow[] = tree) => call('jira_drafts', { items })
export const metadata = (issueType: string) =>
  action('getIssueEditableFields', { projectKey: 'DEMO', issueType })
export function planSteps(items: DraftRow[] = tree) {
  const types = [
    ...new Set(
      items.map((item) => (item.tool === 'createEpic' ? 'Epic' : String(item.args.issueType)))
    )
  ]
  return [catalog, ...types.map(metadata), plan(items)]
}

export function treeFixture() {
  const fixture = jiraFixture()
  const original = fixture.hub.call
  const checked: HubArgs[] = []
  const state: { status: string; type?: string; fail?: boolean; dto?: boolean } = { status: 'Open' }
  fixture.hub.call = async (service, key, name, args, signal) => {
    if (name !== 'jira_get_issues') return original(service, key, name, args, signal)
    if (service !== 'jira') throw Error('Unexpected parent lookup')
    checked.push(structuredClone(args))
    const id = String((args.issueKeys as string[])[0])
    const created = fixture.writes[Number(id.split('-')[1]) - 101]?.args
    const type = state.type || created?.issueType
    const issue = { key: id, summary: created?.summary, issueType: type, status: state.status }
    const text = state.dto
      ? JSON.stringify({
          issues: [
            "IssueDto{key='" +
              id +
              "', summary='test', status='" +
              state.status +
              "', issueType='" +
              type +
              "', project=Demo}"
          ]
        })
      : JSON.stringify({ issues: [issue] })
    return { text, failed: !!state.fail, truncated: false }
  }
  return { ...fixture, checked, state }
}
