import { z } from 'zod'
import { modelArtifactSchema } from './modeling-api.ts'

const hash = z.string().regex(/^[a-f0-9]{64}$/)
const id = z.string().uuid()
const scope = z.object({ sessionId: z.string().min(1), workspaceId: z.string().min(1) })
const selection = scope.extend({ featureIds: z.array(id) })
export const graphCommandSchema = z.discriminatedUnion('action', [
  scope.extend({ action: z.literal('inspect') }).strict(),
  scope.extend({ action: z.literal('history') }).strict(),
  selection.extend({ action: z.literal('preview') }).strict(),
  selection.extend({ action: z.literal('start'), fingerprint: hash, requestKey: id }).strict(),
  scope.extend({ action: z.enum(['detail', 'cancel', 'download']), runId: id }).strict(),
])
export type GraphCommand = z.infer<typeof graphCommandSchema>
type WithoutScope<T> = T extends unknown ? Omit<T, 'sessionId' | 'workspaceId'> : never
export type GraphAction = WithoutScope<GraphCommand>

const exclusion = z.enum(['unpublished', 'validation', 'changed', 'outside', 'ancestor'])
export const graphFeatureSchema = z.object({
  id, name: z.string(), source: z.string(), directory: z.string(),
  runId: id.optional(), revisionId: id.optional(), aligned: z.boolean(),
  models: z.array(modelArtifactSchema), excluded: exclusion.optional(),
}).strict()
const evidence = z.object({ section: z.string().optional(), text: z.string(), file: z.string().optional() }).strict()
export const graphRelationSchema = z.object({
  source: z.string(), target: z.string(), type: z.string(), subtype: z.string().optional(),
  sourceId: id.optional(), targetId: id.optional(), evidence: z.array(evidence),
  disposition: z.enum(['included', 'outside', 'external', 'unsupported', 'inferred', 'unresolved', 'missing-evidence']),
}).strict()
const preview = z.object({
  baselineId: id, materialVersion: z.string(), publication: z.number().int().nonnegative(),
  fingerprint: hash, features: z.array(graphFeatureSchema), relations: z.array(graphRelationSchema),
  issues: z.array(z.string()), original: z.string(), markdown: z.string(),
}).strict()
const run = z.object({
  id, state: z.enum(['queued', 'running', 'cancelling', 'succeeded', 'failed', 'cancelled', 'interrupted']),
  current: z.boolean().optional(), artifacts: z.array(z.string()),
}).strict()
export const graphReportSchema = z.object({
  passed: z.boolean(), issues: z.array(z.string()), warnings: z.array(z.string()),
  triples: z.number().int().nonnegative(), entities: z.number().int().nonnegative(), relations: z.number().int().nonnegative(),
  declaredRelations: z.number().int().nonnegative(), networkAttempts: z.array(z.string()),
  python: z.string(), textx: z.string(), rdflib: z.string(),
}).strict()
export const graphManifestSchema = z.object({
  schema: z.literal(1), runId: id, projectId: id, bindingRevision: z.number().int().positive(),
  baselineId: id, publication: z.number().int().positive(), materialVersion: z.string(),
  fingerprint: hash, relationSource: modelArtifactSchema, projectName: z.string(), documentName: z.string(),
  features: z.array(graphFeatureSchema), artifacts: z.array(modelArtifactSchema),
}).strict()
export const graphResultSchema = z.object({
  ok: z.boolean(), problem: z.enum(['unbound', 'permission', 'missing', 'changed', 'busy', 'invalid', 'unavailable']).optional(),
  detail: z.string().optional(), available: z.boolean().optional(), preview: preview.optional(),
  runs: z.array(run).optional(), run: run.optional(), report: graphReportSchema.optional(), manifest: graphManifestSchema.optional(),
  data: z.string().optional(), acceptedRunId: id.optional(),
}).strict()
export type GraphPreview = z.infer<typeof preview>
export type GraphFeature = z.infer<typeof graphFeatureSchema>
export type GraphRelation = z.infer<typeof graphRelationSchema>
export type GraphRun = z.infer<typeof run>
export type GraphResult = z.infer<typeof graphResultSchema>
