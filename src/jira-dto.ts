// The corporate Jira MCP returns IssueDto strings. Keep the summary
// boundary anchored to the typed suffix so punctuation inside a title survives.
export function issueDto(text: string) {
  const dto =
    /^IssueDto\{\s*key='([A-Za-z][A-Za-z0-9_]*-[1-9]\d*)',\s*summary='([\s\S]*)',\s*status='([^'\r\n]+)',\s*issueType='([^'\r\n]+)',\s*project=/u.exec(
      text.trim()
    )
  if (!dto) return
  const extra = text.trim().slice(dto[0].length).split('customFields={').at(1) || ''
  const priority = /(?:^|,\s*)priority=\{[^{}]*?\bname=([^,}]+)/u.exec(extra)?.[1]
  const due = /(?:^|,\s*)duedate=(\d{4}-\d\d-\d\d)(?=,|\})/u.exec(extra)?.[1]
  return { key: dto[1], summary: dto[2], status: dto[3], type: dto[4], priority, due }
}
