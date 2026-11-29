import { z } from 'zod'

export type GraphTone = 'active' | 'success' | 'warning' | 'error' | 'neutral'

export interface GraphIssueEvidence {
  section?: string
  title?: string
  text: string
  position?: number
  file?: string
}

export interface GraphIssueMeta {
  key: string
  value: string
}

export type ParsedGraphIssue =
  | {
    kind: 'structured'
    title: string
    badges: string[]
    endpoint?: { source: string; target: string }
    evidence: GraphIssueEvidence[]
    metadata: GraphIssueMeta[]
  }
  | {
    kind: 'prefixed-json'
    title: string
    payload: string
  }
  | {
    kind: 'text'
    tag?: string
    title: string
    detail?: string
  }

const evidenceObjectSchema = z.object({
  section_id: z.string().trim().min(1).optional(),
  section: z.string().trim().min(1).optional(),
  title: z.string().trim().min(1).optional(),
  text: z.string().trim().min(1),
  position: z.number().optional(),
  source_file: z.string().trim().min(1).optional(),
  file: z.string().trim().min(1).optional(),
}).passthrough()

const structuredIssueSchema = z.object({
  issue: z.string().trim().min(1).optional(),
  description: z.string().trim().min(1).optional(),
  message: z.string().trim().min(1).optional(),
  id: z.string().trim().min(1).optional(),
  code: z.string().trim().min(1).optional(),
  location: z.string().trim().min(1).optional(),
  source: z.string().trim().min(1).optional(),
  target: z.string().trim().min(1).optional(),
  evidence: z.array(z.unknown()).optional(),
}).passthrough()

const KNOWN_KEYS = new Set([
  'issue', 'description', 'message', 'id', 'code', 'location', 'source', 'target', 'evidence',
])

function tryParseObject(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return undefined
  try {
    const value: unknown = JSON.parse(trimmed)
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown>
      : undefined
  } catch {
    return undefined
  }
}

function parseEvidence(items: readonly unknown[] | undefined): GraphIssueEvidence[] {
  if (!items?.length) return []
  return items.flatMap<GraphIssueEvidence>(item => {
    if (typeof item === 'string') {
      const text = item.trim()
      return text ? [{ text }] : []
    }
    const parsed = evidenceObjectSchema.safeParse(item)
    if (!parsed.success) return []
    const row = parsed.data
    return [{
      section: row.section_id ?? row.section,
      title: row.title,
      text: row.text,
      position: row.position,
      file: row.source_file ?? row.file,
    }]
  })
}

function formatMetaValue(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (value === null) return 'null'
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function parseStructured(record: Record<string, unknown>): ParsedGraphIssue | undefined {
  const parsed = structuredIssueSchema.safeParse(record)
  if (!parsed.success) return undefined
  const data = parsed.data
  const title = data.issue ?? data.description ?? data.message
  const evidence = parseEvidence(data.evidence)
  const badges = [data.id, data.code, data.location].filter((value): value is string => Boolean(value))
  const endpoint = data.source && data.target ? { source: data.source, target: data.target } : undefined
  const metadata = Object.entries(record)
    .filter(([key, value]) => !KNOWN_KEYS.has(key) && value !== undefined)
    .map(([key, value]) => ({ key, value: formatMetaValue(value) }))
  if (data.source && !data.target) metadata.unshift({ key: 'source', value: data.source })
  if (data.target && !data.source) metadata.unshift({ key: 'target', value: data.target })
  if (!title && !evidence.length && !badges.length && !endpoint) return undefined
  return {
    kind: 'structured',
    title: title ?? JSON.stringify(record),
    badges,
    endpoint,
    evidence,
    metadata,
  }
}

function splitDiagnosticDetail(text: string): { title: string; detail?: string } {
  const fullWidth = text.indexOf('：')
  if (fullWidth > 0 && fullWidth < text.length - 1) {
    return {
      title: text.slice(0, fullWidth).trim(),
      detail: text.slice(fullWidth + 1).trim(),
    }
  }
  const ascii = text.indexOf(': ')
  if (ascii > 0 && ascii < text.length - 2) {
    return {
      title: text.slice(0, ascii).trim(),
      detail: text.slice(ascii + 2).trim(),
    }
  }
  return { title: text }
}

/**
 * Parse a raw issue or warning string into a structured display model without mutating the source data.
 * @param raw - Raw issue or warning text emitted by Host preview or TTL validation.
 * @returns Structured, prefixed-JSON, or plain-text presentation model.
 */
export function parseGraphIssue(raw: string): ParsedGraphIssue {
  const trimmed = raw.trim()
  const direct = tryParseObject(trimmed)
  if (direct) {
    const structured = parseStructured(direct)
    if (structured) return structured
    return {
      kind: 'prefixed-json',
      title: '',
      payload: JSON.stringify(direct, null, 2),
    }
  }
  const colon = trimmed.indexOf(': {')
  if (colon > 0) {
    const tail = tryParseObject(trimmed.slice(colon + 2))
    if (tail) {
      return {
        kind: 'prefixed-json',
        title: trimmed.slice(0, colon).trim(),
        payload: JSON.stringify(tail, null, 2),
      }
    }
  }
  const tagMatch = /^\[(FAIL|WARN|ERROR|INFO)\]\s*(.+)$/s.exec(trimmed)
  const tag = tagMatch?.[1]
  const body = (tagMatch?.[2] ?? trimmed).trim()
  const { title, detail } = splitDiagnosticDetail(body)
  return { kind: 'text', tag, title, detail }
}
