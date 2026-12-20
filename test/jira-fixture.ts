// Deliberately independent of the corporate environment. No network or real issue keys.
import type { HubArgs, HubTransport } from '../src/mcp-http.ts'
import type { ModelAnswer } from '../src/api.ts'

export const task = {
  projectKey: 'DEMO',
  issueType: 'Task',
  summary: 'Проверить выгрузку',
  description: 'Получить корректный CSV.\nПроверить пустой ответ.',
  customFields: { customfield_31172: 'Файл открывается без ошибок' }
}
export const nextTask = { ...task, summary: 'Обновить документацию' }
export const parent = {
  key: 'DEMO-42',
  fields: {
    issuetype: { name: 'Task' },
    summary: 'Выгрузка отчёта',
    status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } }
  }
}
export const meta = [
  { internalName: 'summary', displayName: 'Тема', type: 'string', required: true },
  { internalName: 'issuetype', displayName: 'Тип', type: 'issuetype', required: true },
  { internalName: 'reporter', displayName: 'Автор', type: 'user', required: true },
  { internalName: 'customfield_31172', displayName: 'Условия приёмки', type: 'string', required: false }
]
export const attributes = { projectKey: 'DEMO', issueType: 'Task' }
export const readArgs = { issueKeys: ['DEMO-42'] }
export const moveArgs = { issueKey: 'DEMO-42', transitionName: 'In Release' }
export const fakeKey = 'fixture-mcp-only'
const shapes: Record<string, string[]> = {
  getIssueEditableFields: [],
  jira_get_issues: ['issueKeys'],
  jira_describe_field: ['issueKey', 'fieldName'],
  createIssue: ['projectKey', 'issueType', 'summary'],
  createEpic: ['projectKey', 'epicName', 'issueCategoryOptionId'],
  createSubtask: ['parentIssueKey', 'summary'],
  jira_transition_issue: ['issueKey', 'transitionName'],
  jira_add_comment: ['issueKey', 'commentText'],
  updateIssues: ['issueKeys', 'updateCategory', 'valueToUpdate', 'labelAction', 'fieldName'],
  otherAction: [],
  jira_create_issue: [],
  jira_search: ['jql']
}
export function call(name: string, args: unknown): ModelAnswer {
  return {
    text: '',
    calls: [{ type: 'function', id: name, function: { name, arguments: JSON.stringify(args) } }]
  }
}
export const action = (tool: string, args: HubArgs) => call('mcp_call', { service: 'jira', tool, args })
export const catalog = call('mcp_tools', { service: 'jira' })
export const fields = action('getIssueEditableFields', attributes)
export const read = action('jira_get_issues', readArgs)
export const create = action('createIssue', task)
export const move = action('jira_transition_issue', moveArgs)
export const batch = (...args: HubArgs[]) =>
  call('jira_drafts', { items: args.map((args) => ({ tool: 'createIssue', args })) })
export const finish = { text: 'Проверка завершена', calls: [] }
export function jiraFixture() {
  const writes: { name: string; args: HubArgs }[] = []
  const reads: string[] = []
  const replies: string[] = []
  const hub: HubTransport = {
    list: async () =>
      Object.entries(shapes).map(([name, required]) => ({
        name,
        readOnly: false,
        description: 'Тестовый инструмент',
        schema: { type: 'object', required }
      })),
    call: async (service, _, name, args) => {
      if (service !== 'jira') throw Error('Unexpected service')
      const result = (data: unknown) => ({
        failed: false,
        truncated: false,
        text: typeof data === 'string' ? data : JSON.stringify(data)
      })
      if (name === 'getIssueEditableFields') {
        reads.push(name)
        return result(meta)
      }
      if (name === 'jira_get_issues') {
        reads.push(name)
        const latest = writes.filter((w) => w.name === 'jira_transition_issue').at(-1)
          ?.args.transitionName
        return result({
          issues: [
            latest ? { ...parent, fields: { ...parent.fields, status: { name: latest } } } : parent
          ]
        })
      }
      writes.push({ name, args: structuredClone(args) })
      if (replies.length) return result(replies.shift())
      return result(
        name.toLowerCase().includes('create')
          ? { key: 'DEMO-' + (100 + writes.length) }
          : { success: true, issueKey: args.issueKey, status: args.transitionName }
      )
    }
  }
  return { hub, hubKey: fakeKey, writes, reads, replies }
}
