export const contextBlockerPrefix = 'Context parsing needs review: '

export function needsModelingRestart(issues: readonly unknown[]): boolean {
  return issues.some(issue => {
    if (!issue || typeof issue !== 'object' || !('blocking' in issue) || issue.blocking !== true ||
      !('message' in issue) || typeof issue.message !== 'string') return false
    return ('category' in issue && issue.category === 'context') || issue.message.startsWith(contextBlockerPrefix) || issue.message.startsWith('Required DSL missing: ') ||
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
