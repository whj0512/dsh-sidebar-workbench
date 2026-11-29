import { z } from 'zod'
import { contextDiagnostics, contextTarget, executionDiagnostic, needsModelingRestart } from '../shared/alignment-diagnostics.ts'
export { executionDiagnostic }
import { modelKinds, type ModelKind } from '../shared/modeling-api.ts'
import { editorKind } from './model-editor-store.ts'
import { requirementsSchema, type ModelSource, type Requirements } from './modeling-validation.ts'

type Row = Requirements['requirements'][number]
const indexed = /^requirements\[(\d+)\]\.(\w+)/
export function contextIssues(message: string, requirements?: Requirements, coverage?: { requirement_id: string; artifacts?: unknown }[]) {
  return (contextDiagnostics(message) ?? []).map(detail => {
    const match = indexed.exec(detail)
    const id = match && requirements?.requirements[Number(match[1])]?.requirement_id
    const refs = coverage?.find(item => item.requirement_id === id)?.artifacts
    return { category: 'context' as const, requirementId: id || undefined, field: match?.[2], fieldPath: match ? /^requirements\[\d+\]\.([\w.]+)/.exec(detail)?.[1] : undefined, blocking: true, message: detail,
      affectedModels: Array.isArray(refs) ? refs.filter((ref): ref is string => typeof ref === 'string') : [] }
  })
}

type Diagnostic = { requirementId?: string; field?: string }
export function repairTargets(issues: unknown[], requirements: Requirements, exactFields = false) {
  const result = new Map<string, Set<string>>()
  for (const raw of issues) {
    if (!needsModelingRestart([raw]) || !raw || typeof raw !== 'object' || !('message' in raw) || typeof raw.message !== 'string') continue
    const legacy = contextIssues(raw.message, requirements)
    let diagnostics: Diagnostic[] = legacy.length ? legacy : [raw as Diagnostic]
    const target = contextTarget(raw)
    if (target) {
      const ids = requirements.requirements.map(row => row.requirement_id)
      const id = target.index !== undefined ? ids[target.index] : target.namedId ?? target.id
      const invalid = () => new Error(`Cannot uniquely map ${target.id ?? target.namedId ?? 'requirements[' + target.index + ']'}.${target.field} to the requirements snapshot`)
      if (!id || target.id && target.id !== id || target.namedId && target.namedId !== id) throw invalid()
      let selected = [id]
      if (target.rangeEnd) {
        const parts = /^(.*_)(\d+)$/.exec(id)
        const end = target.rangeEnd.startsWith('REQ_') ? target.rangeEnd : id.replace(/[^_]+_[^_]+$/, target.rangeEnd)
        if (!parts || !end || !end.startsWith(parts[1]!)) throw invalid()
        selected = ids.slice(ids.indexOf(id), ids.indexOf(end) + 1)
        if (selected.at(-1) !== end || selected[0] !== id || selected.some((entry, offset) =>
          entry !== parts[1] + String(Number(parts[2]) + offset).padStart(parts[2]!.length, '0'))) throw invalid()
      }
      if (selected.some(key => ids.filter(entry => entry === key).length !== 1)) throw invalid()
      diagnostics = selected.map(requirementId => ({ requirementId, field: exactFields ? target.field : target.field.split('.')[0] }))
    }
    for (const diagnostic of diagnostics) {
      if (!diagnostic.requirementId || !diagnostic.field) continue
      if (!requirements.requirements.some(row => row.requirement_id === diagnostic.requirementId)) throw new Error('Repair report does not match the requirements snapshot')
      const fields = result.get(diagnostic.requirementId) ?? new Set<string>()
      fields.add(diagnostic.field)
      result.set(diagnostic.requirementId, fields)
    }
  }
  return result
}

function locate(source: string, quote: string, declared?: Row['source_location']) {
  if (!quote.trim()) return
  let first = source.indexOf(quote)
  if (first < 0) return
  if (source.indexOf(quote, first + 1) !== -1) {
    if (!declared || declared.end_line < declared.start_line) return
    const lines = source.split('\n')
    const span = lines.slice(declared.start_line - 1, declared.end_line).join('\n')
    const offset = span.indexOf(quote)
    if (offset < 0 || span.indexOf(quote, offset + 1) !== -1) return
    first = lines.slice(0, declared.start_line - 1).reduce((length, line) => length + line.length + 1, 0) + offset
  }
  const lines = source.slice(0, first).split('\n')
  const section = [...source.split('\n').slice(0, lines.length)].reverse().find(line => line.trimStart().startsWith('#'))?.trim().replace(/^#+\s*/, '')
  if (!section) return
  return { section, start_line: lines.length, end_line: lines.length + quote.split('\n').length - 1 }
}

// PDF table extraction can add a span attribute to an otherwise verbatim quotation.
function tableQuote(source: string, quote: string, declared: Row['source_location']) {
  if (!/^<t[dh]\b/i.test(quote) || source.includes(quote)) return
  const tags = /<t[dh](?:\s+(?:colspan|rowspan)="\d+")*\s*>/gi
  const normalizeTag = (tag: string) => tag.slice(0, 3).toLowerCase() + '>'
  const expected = quote.replace(tags, normalizeTag)
  const lines = source.split('\n').slice(declared.start_line - 1, declared.end_line).join('\n')
  const rawTags = [...lines.matchAll(tags)]
  const normalized = lines.replace(tags, normalizeTag)
  const start = normalized.indexOf(expected)
  if (start < 0 || normalized.indexOf(expected, start + 1) >= 0) return
  const rawOffset = (offset: number) => {
    let difference = 0
    for (const tag of rawTags) {
      const length = normalizeTag(tag[0]).length
      if (tag.index - difference + length > offset) break
      difference += tag[0].length - length
    }
    return offset + difference
  }
  return lines.slice(rawOffset(start), rawOffset(start + expected.length))
}

const patchSchema = z.object({ requirement_id: z.string(), source_text: z.string().min(1).optional(),
  expected_results: z.array(z.string().min(1)).min(1).optional(),
  evidence: z.array(z.object({ expected_result: z.string(), source_quote: z.string().min(1), start_line: z.number().int().positive(), end_line: z.number().int().positive() }).passthrough()).optional(),
}).strict()
const proposal = z.object({ patches: z.array(patchSchema), models: z.array(z.object({ path: z.string(), text: z.string().min(1) }).strict()),
  unresolved: z.array(z.string()) }).strict()

export async function localRepair(requirements: Requirements, rawSource: string, issues: unknown[], missing: ModelKind[],
  propose: (rows: Row[], missing: ModelKind[]) => Promise<unknown>) {
  const source = rawSource.replace(/\r\n/g, '\n')
  const targets = repairTargets(issues, requirements)
  const reportedFields = repairTargets(issues.filter(issue => contextTarget(issue)), requirements, true)
  const rows = structuredClone(requirements.requirements)
  const pending = new Map<string, Set<string>>()
  const blockers: string[] = []
  const changes: { requirementId: string; before: Row; after: Row }[] = []
  for (const row of rows) {
    const fields = targets.get(row.requirement_id)
    if (!fields) continue
    const unresolved = new Set(fields)
    const reported = reportedFields.get(row.requirement_id)
    if (reported && !reported.has('source_location') && !fields.has('source_text') &&
      [...reported].some(field => field.startsWith('source_location.'))) {
      const location = locate(source, row.source_text, row.source_location)
      for (const field of ['section', 'start_line', 'end_line'] as const) {
        if (!reported.has('source_location.' + field)) continue
        if (!location || location[field] === row.source_location[field]) {
          blockers.push(`${row.requirement_id}.source_location.${field}: the source does not establish a unique correction.`)
        } else {
          Object.assign(row.source_location, { [field]: location[field] })
        }
      }
      unresolved.delete('source_location')
    }
    if (unresolved.has('source_location') || unresolved.has('source_text')) {
      const quote = row.source_text.replace(/\r\n/g, '\n')
      const verifiedQuote = tableQuote(source, quote, row.source_location) ?? quote
      const location = locate(source, verifiedQuote, row.source_location)
      if (location) {
        if (reported?.has('source_location') && location.section === row.source_location.section &&
          location.start_line === row.source_location.start_line && location.end_line === row.source_location.end_line) {
          blockers.push(`${row.requirement_id}.source_location: the located source still has the reported section and lines. Review the source heading hierarchy.`)
        }
        if (!reported?.has('source_text') || verifiedQuote !== row.source_text) {
          unresolved.delete('source_text')
        }
        row.source_text = verifiedQuote
        row.source_location = location
        unresolved.delete('source_location')
      }
    }
    if (unresolved.size) pending.set(row.requirement_id, unresolved)
  }
  const additions: ModelSource[] = []
  if (pending.size || missing.length) {
    const answer = proposal.parse(await propose(structuredClone(rows.filter(row => pending.has(row.requirement_id))), missing))
    blockers.push(...answer.unresolved.filter(message => !executionDiagnostic(message)))
    for (const patch of answer.patches) {
      const fields = pending.get(patch.requirement_id)
      const row = rows.find(item => item.requirement_id === patch.requirement_id)
      if (!row || !fields) throw new Error('Proposed requirement outside repair scope')
      if (patch.source_text === row.source_text && !fields.has('source_location') && !fields.has('source_text')) delete patch.source_text
      if (JSON.stringify(patch.expected_results) === JSON.stringify(row.expected_results) && !fields.has('expected_results')) delete patch.expected_results
      if (JSON.stringify(patch.evidence) === JSON.stringify(row.evidence) && !fields.has('evidence')) delete patch.evidence
      if (patch.expected_results) {
        if (!fields.has('expected_results') || !patch.evidence) throw new Error('Assertion change requires a diagnosed assertion and matching source evidence')
        row.expected_results = patch.expected_results
      }
      if (patch.source_text !== undefined) {
        if (!fields.has('source_text') && !fields.has('source_location')) throw new Error('Source replacement outside repair scope')
        const location = locate(source, patch.source_text, row.source_location)
        if (!location) throw new Error('Proposed source quote cannot be located uniquely')
        row.source_text = patch.source_text
        row.source_location = location
      }
      if (patch.evidence) {
        const claims = new Set(patch.evidence.map(entry => entry.expected_result))
        if ((!fields.has('evidence') && !patch.expected_results) || claims.size !== patch.evidence.length ||
          row.expected_results.some(claim => !claims.has(claim)) || patch.evidence.some(entry => entry.end_line < entry.start_line || !row.expected_results.includes(entry.expected_result) ||
          !row.source_text.includes(entry.source_quote) || !source.split('\n').slice(entry.start_line - 1, entry.end_line).join('\n').includes(entry.source_quote))) {
          throw new Error('Unverified evidence or assertion outside repair scope')
        }
        row.evidence = patch.evidence
      }
      const resolved = new Set<string>()
      if (patch.evidence) resolved.add('evidence')
      if (patch.expected_results) resolved.add('expected_results')
      if (patch.source_text) {
        resolved.add('source_text')
        resolved.add('source_location')
      }
      if ([...fields].some(field => !resolved.has(field))) throw new Error(`Unresolved fields for ${row.requirement_id}: ${[...fields].join(', ')}`)
      pending.delete(patch.requirement_id)
    }
    if (pending.size) blockers.push(`Unresolved requirements: ${[...pending.keys()].join(', ')}`)
    for (const model of answer.models) {
      const kind = editorKind(model.path)
      if (!kind || !missing.includes(kind) || additions.some(row => row.path === model.path)) throw new Error('Proposed model outside missing dimension')
      additions.push({ ...model, kind })
    }
    for (const kind of missing) if (!additions.some(model => model.kind === kind)) blockers.push(`Required DSL missing: ${kind}`)
  }
  for (const [i, after] of rows.entries()) {
    const before = requirements.requirements[i]!
    if (JSON.stringify(before) !== JSON.stringify(after)) changes.push({ requirementId: after.requirement_id, before, after })
  }
  return { rows, changes, additions, blockers }
}

export function missingDimensions(models: ModelSource[], applicable?: boolean) {
  return modelKinds.filter(kind => (kind !== 'DialogMap' || applicable === true) && !models.some(model => model.kind === kind))
}
