import type { HubArgs, HubTransport } from '../src/mcp-http.ts'

export const response = (data: unknown) => ({
  failed: false,
  truncated: false,
  text: typeof data === 'string' ? data : JSON.stringify(data)
})
export const metadata = (args: HubArgs) =>
  (args.fields as { fieldName: string }[]).map(({ fieldName }) => ({
    inputFieldName: fieldName,
    exists: true,
    matchedFields: [{ jqlName: fieldName, value: fieldName, customField: false }],
    operatorCheck: { allowedOperators: ['=', '!='] }
  }))

export const dto = (n: number, title = 'Проверить выгрузку отчёта') =>
  "IssueDto{key='DEMO-" +
  n +
  "', summary='" +
  title +
  "', status='In Progress', issueType='Change task', project='null', parent='null', subtasks=[], customFields={duedate=2027-01-03, assignee={displayName=HIDDEN}, priority={self=hidden, iconUrl=hidden, name=High, id=1}}}"
export const row = (n: number) => ({
  key: 'DEMO-' + n,
  fields: {
    summary: 'Проверить расчёт ' + n,
    issuetype: { name: 'Task' },
    status: { name: 'Team Backlog', statusCategory: { key: 'new' } },
    priority: { name: 'Medium' },
    description: 'not-for-panel',
    assignee: { displayName: 'HIDDEN' }
  }
})
export function mineFixture(count = 2, cap = 25) {
  const events: { name: string; args: HubArgs }[] = []
  const records: unknown[] = Array.from({ length: count }, (_, i) => (i === 0 ? dto(1) : row(i + 1)))
  const hub: HubTransport = {
    list: async (service) => {
      if (service !== 'jira') throw Error('Only Jira is supported')
      return [
        {
          name: 'normalizeJqlFields',
          description: 'Read field names',
          readOnly: false,
          schema: {
            type: 'object',
            properties: { fields: { type: 'array' } },
            required: ['fields'],
            additionalProperties: false
          }
        },
        {
          name: 'jira_search',
          description: 'Search',
          readOnly: false,
          schema: {
            type: 'object',
            required: ['jql', 'fields', 'start', 'limit', 'expand', 'projects_filter'],
            properties: {
              jql: { type: 'string' },
              fields: { type: 'array' },
              start: { type: 'integer' },
              limit: { type: 'integer' },
              expand: { type: 'string' },
              projects_filter: { type: 'string' }
            },
            additionalProperties: false
          }
        }
      ]
    },
    call: async (service, _, name, args, signal) => {
      signal.throwIfAborted()
      if (service !== 'jira') throw Error('Unexpected service')
      events.push({ name, args: structuredClone(args) })
      if (name === 'normalizeJqlFields') return response(metadata(args))
      if (name !== 'jira_search') throw Error('Unexpected tool')
      const startAt = Number(args.start),
        maxResults = Math.min(cap, Number(args.limit))
      return response({
        issues: records.slice(startAt, startAt + maxResults),
        total: records.length,
        startAt,
        maxResults
      })
    }
  }
  return { hub, events, records, hubKey: 'fixture-my-issues-only' }
}
