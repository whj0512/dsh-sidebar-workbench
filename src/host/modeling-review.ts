import { z } from 'zod'
import { contextFieldPattern, executionDiagnostic } from '../shared/alignment-diagnostics.ts'
import { alignmentProposalSchema, type ReviewIssue } from '../shared/modeling-api.ts'
import { checkedDelta, relationDeltaSchema, type RelationDelta, type RelationSeed } from './modeling-relations.ts'
import { normalizeStatechartActions } from './model-editor-converter.ts'
import type { ModelSource, Requirements } from './modeling-validation.ts'

const relationFields = z.object({ source: z.string(), target: z.string(), relation_type: z.string(), subtype: z.string().nullish() })
type Relation = z.infer<typeof relationFields>
const relationKey = (edge: Relation) => JSON.stringify([edge.source, edge.target, edge.relation_type, edge.subtype ?? null])
const normalize = (value: string) => value.replace(/\r\n/g, '\n')
type ReviewChange = z.infer<typeof alignmentProposalSchema>['changes'][number] & { line: number }

export function reviewRelations(value: unknown, current: RelationSeed, name: string, text: string, sourcePath: string) {
  const input = relationDeltaSchema.parse(value)
  if (input.source_function !== name) throw new Error('Relation delta belongs to another function')
  if (current.requirements.filter(item => item.name === name).length !== 1) throw new Error('The source function name is ambiguous')
  const known = new Set([...current.relations, ...current.resource_artifact_relations].flatMap(item => {
    const edge = relationFields.safeParse(item)
    return edge.success ? [relationKey(edge.data)] : []
  }))
  const issues: unknown[] = [...input.consistency_issues]
  const evidence = (items: RelationDelta['relations'][number]['evidence']) => items.map(item => {
    const offset = normalize(text).indexOf(normalize(item.text))
    return { ...item, source_file: sourcePath, line: offset < 0 ? null : normalize(text).slice(0, offset).split('\n').length }
  })
  const disputed = new Set<string>()
  const candidates = input.external_candidates.flatMap(item => {
    try {
      const checked = checkedDelta({ ...input, relations: [], resource_artifact_relations: [], external_candidates: [item],
        consistency_issues: [] }, current, name, text, sourcePath)
      issues.push(...checked.consistency_issues)
      return checked.external_candidates
    } catch (error) {
      disputed.add(item.id)
      issues.push({ issue: error instanceof Error ? error.message : String(error), target: item.id, evidence: evidence(item.evidence) })
      return []
    }
  })
  const inspect = <T extends RelationDelta['relations'][number]>(edges: T[], resource: boolean) => edges.flatMap(edge => {
    try {
      if (disputed.has(edge.target)) throw new Error('Resolve the conflicting external object before adding this relation')
      const checked = checkedDelta({ ...input, relations: resource ? [] : [edge], resource_artifact_relations: resource ? [edge] : [],
        external_candidates: candidates, consistency_issues: [], external_references: [] }, current, name, text, sourcePath)
      const result = (resource ? checked.resource_artifact_relations : checked.relations)[0]
      if (!result) throw new Error('Unresolved endpoint')
      const duplicates = current.requirements.filter(item => item.name === edge.target).length > 1
      if (duplicates || edge.target === name) throw new Error('Endpoint is ambiguous or belongs to this function')
      const endpoint = [...current.external_candidates, ...candidates].find(item => item.id === edge.target)
      const names = endpoint ? [endpoint.name, ...endpoint.aliases ?? []] : [edge.target]
      const spelling = (value: string) => value.normalize('NFKC').trim().replace(/\s+/g, '')
      if (!edge.evidence.some(quote => names.some(label => spelling(label) && spelling(quote.text).includes(spelling(label))))) {
        throw new Error('The quoted source does not name the endpoint or a registered alias')
      }
      return [{ edge: { ...edge, evidence: evidence(edge.evidence) }, status: known.has(relationKey(edge)) ? 'existing' as const : 'new' as const }]
    } catch (error) {
      issues.push({ issue: error instanceof Error ? error.message : String(error), ...edge, evidence: evidence(edge.evidence) })
      return []
    }
  })
  const internal = inspect(input.relations, false)
  const resources = inspect(input.resource_artifact_relations, true)
  const added = [...internal, ...resources].filter(item => item.status === 'new')
  const delta = relationDeltaSchema.parse({
    schema_version: '2.0', source_function: name,
    relations: internal.filter(item => item.status === 'new').map(item => item.edge),
    resource_artifact_relations: resources.filter(item => item.status === 'new').map(item => item.edge),
    external_candidates: candidates.filter(item => added.some(entry => entry.edge.target === item.id)),
    external_references: [], consistency_issues: [],
  })
  return { delta: checkedDelta(delta, current, name, text, sourcePath), findings: [...internal, ...resources], issues }
}

const tokenPattern = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[\p{L}\p{N}_]+|[^\s]/gu
const tokens = (value: string) => value.match(tokenPattern) ?? []

function retainsBehavior(before: string, after: string, model: ModelSource, models: readonly ModelSource[]) {
  const normalizeStatementEnds = (value: string) => Array.from(value.matchAll(tokenPattern)).flatMap(token =>
    token[0] === ';' && /^[ \t]*(?:\r?\n|$)/.test(value.slice(token.index + 1)) ? [] : [token[0]],
  ).join('\0')
  if (normalizeStatementEnds(before) === normalizeStatementEnds(after)) return true
  if (model.kind === 'Statechart' && normalizeStatementEnds(normalizeStatechartActions(before)) === normalizeStatementEnds(after)) return true

  const interaction = /^\s*Interaction\s+([^\s;{}]+)\s*;?\s*$/
  const from = interaction.exec(before)?.[1]
  const to = interaction.exec(after)?.[1]
  if (model.kind === 'ExternalScenario' && from && to) {
    const alias = (value: string) => value.normalize('NFKC').replace(/[^\p{L}\p{N}]/gu, '')
    const environment = models.find(file => file.kind === 'Environment')?.text ?? ''
    const names = [...environment.matchAll(/^\s*Interaction\s+([^\s{;]+)\s*\{/gm)].map(match => match[1])
    const matches = names.filter(item => item && alias(item) === alias(from))
    if (matches.length === 1 && matches[0] === to) return true
  }

  // Append complete sibling statements and keep existing scopes and expressions intact.
  if (!normalize(after).startsWith(normalize(before) + '\n') || !/[;}][ \t]*$/.test(before)) return false
  const newTokens = tokens(normalize(after).slice(normalize(before).length))
  const closers = new Map([['{', '}'], ['(', ')'], ['[', ']']])
  const stack: string[] = []
  for (const token of newTokens) {
    const closer = closers.get(token)
    if (closer) stack.push(closer)
    else if (['}', ')', ']'].includes(token) && stack.pop() !== token) return false
  }
  return !stack.length && [';', '}'].includes(newTokens.at(-1) ?? '')
}

export function alignmentChanges(value: unknown, models: readonly ModelSource[], requirements: Requirements, mode: 'review' | 'repair' = 'review') {
  const proposal = alignmentProposalSchema.parse(value)
  const next = new Map(models.map(model => [model.path, { ...model }]))
  const byId = new Map(requirements.requirements.map(item => [item.requirement_id, item]))
  const issues: ReviewIssue[] = []
  const changes: ReviewChange[] = []
  for (const patch of proposal.changes) {
    const file = next.get(patch.file)
    const requirement = byId.get(patch.requirementId)
    // The read tool joins lines with LF even when the snapshot uses CRLF.
    const crlf = mode === 'repair' && file?.text.includes('\r\n') && !/(?<!\r)\n/.test(file.text)
    const before = crlf ? normalize(patch.before).replaceAll('\n', '\r\n') : patch.before
    const after = crlf ? normalize(patch.after).replaceAll('\n', '\r\n') : patch.after
    const first = file?.text.indexOf(before) ?? -1
    let problem: string | undefined
    if (!file) problem = 'DSL file is not in this function snapshot'
    else if (!requirement) problem = 'Requirement ID is not in this snapshot'
    else if (!normalize(requirement.source_text).includes(normalize(patch.quote))) problem = 'Quote does not match this requirement source_text'
    else if (first < 0) problem = 'Original fragment was not found. Read the current DSL and resubmit the exact fragment.'
    else if (file.text.indexOf(before, first + 1) !== -1) problem = 'Original fragment occurs more than once. Include surrounding lines.'
    else if (mode === 'review' && (!after || !retainsBehavior(before, after, file, [...next.values()]))) problem = 'Preservation of existing behavior could not be verified'
    if (!file || problem) {
      issues.push({ message: problem!, requirementId: patch.requirementId, file: patch.file, blocking: true })
      continue
    }
    if (before === after) continue
    changes.push({ ...patch, before, after, line: file.text.slice(0, first).split('\n').length })
    file.text = file.text.slice(0, first) + after + file.text.slice(first + before.length)
  }
  for (const issue of proposal.issues) {
    if (issue.category === 'context' && (executionDiagnostic(issue.message) || !issue.requirementId ||
      !byId.has(issue.requirementId) || !contextFieldPattern.test(issue.fieldPath ?? ''))) {
      issues.push({ message: `Invalid context diagnostic (requirement ID or field): ${issue.message}`, blocking: true })
    } else if ((issue.file && !next.has(issue.file)) || (issue.requirementId && !byId.has(issue.requirementId))) {
      issues.push({ message: `Unverified issue location: ${issue.message}`, blocking: true })
    } else issues.push(issue)
  }
  return { models: [...next.values()], changes, issues, assertions: proposal.assertions }
}

export function statechartGrammarRepairs(models: ModelSource[], requirements: Requirements, scope?: Map<string, Set<string>>) {
  const changes: ReviewChange[] = []
  const repaired = models.map(model => {
    if (model.kind !== 'Statechart') return model
    const text = normalizeStatechartActions(model.text)
    if (text === model.text) return model
    const original = model.text.split(/\r?\n/)
    const replacement = text.split(/\r?\n/)
    let source: Requirements['requirements'][number] | undefined
    const edits: ReviewChange[] = []
    for (const [index, before] of original.entries()) {
      if (/^\s*\/\//.test(before)) {
        source = requirements.requirements.find(item => before.includes(item.requirement_id)) ?? source
      }
      const after = replacement[index]!
      if (before === after) continue
      if (!source || scope && !scope.get(source.requirement_id)?.has(model.path)) return model
      edits.push({ file: model.path, line: index + 1, before, after, requirementId: source.requirement_id, quote: source.source_text })
    }
    changes.push(...edits)
    return { ...model, text }
  })
  return { models: repaired, changes }
}
