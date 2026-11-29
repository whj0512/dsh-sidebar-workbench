export const contextBlockerPrefix = 'Context parsing needs review: '

export const executionDiagnostic = (message: string) => /Agent turn ended with (?:TRANSPORT|TIMEOUT|MISSING_CREDENTIAL|INVALID_CREDENTIAL)\b|Configured model credentials are unavailable|Modeling stage .* exceeded/i.test(message)

export const contextFieldPattern = /^(?:source_location(?:\.(?:section|start_line|end_line))?|source_text|evidence|expected_results)$/

export function contextTarget(raw: unknown) {
  if (!raw || typeof raw !== 'object') return
  const issue = raw as Record<string, unknown>
  const message = issue.message
  if (issue.blocking !== true || typeof message !== 'string' || executionDiagnostic(message)) return
  if (issue.category && !['validation', 'context'].includes(String(issue.category))) return
  const id = typeof issue.requirementId === 'string' ? issue.requirementId : undefined
  const indexed = /\brequirements\[(\d+)\]\.(source_location(?:\.(?:section|start_line|end_line))?|source_text|expected_results|evidence)\b/.exec(message)
  const named = /\b(REQ_[\w]+)(?:[~～](\w+))?\s*的\s*(source_location(?:\.(?:section|start_line|end_line))?|source_text|expected_results|evidence)\b/.exec(message)
  const field = issue.fieldPath ?? issue.field ?? indexed?.[2] ?? named?.[3]
  if (typeof field !== 'string' || !contextFieldPattern.test(field)) return
  if (issue.category !== 'context' && ((!indexed && !named) ||
    !/(?:[；，。]\s*|^)需(?:要)?\s*(?:回调\s*requirement[_-]context[_-]parse|Context\s*(?:回调|将\s*source_text\s*改为))/i.test(message))) return
  return { field, id, namedId: named?.[1], rangeEnd: named?.[2], index: indexed ? Number(indexed[1]) : undefined }
}

export function needsModelingRestart(issues: readonly unknown[]): boolean {
  return issues.some(issue => {
    if (!issue || typeof issue !== 'object' || !('blocking' in issue) || issue.blocking !== true ||
      !('message' in issue) || typeof issue.message !== 'string') return false
    if (executionDiagnostic(issue.message) || ('category' in issue && issue.category === 'execution')) return false
    return !!contextTarget(issue) || ('category' in issue && issue.category === 'context') || issue.message.startsWith(contextBlockerPrefix) || issue.message.startsWith('Required DSL missing: ') ||
      issue.message === 'The source run did not establish DialogMap applicability'
  })
}

export function contextDiagnostics(message: string): string[] | undefined {
  if (!message.startsWith(contextBlockerPrefix)) return
  const diagnostic = message.slice(contextBlockerPrefix.length)
  try {
    const errors: unknown = JSON.parse(diagnostic).errors
    if (Array.isArray(errors) && errors.length && errors.every(error => typeof error === 'string')) return errors
  } catch { /* Older reports may contain plain text or a truncated diagnostic. */ }
  return [diagnostic]
}
