import { z } from 'zod'
import { modelArtifactSchema } from './modeling-api.ts'

const hash = z.string().regex(/^[a-f0-9]{64}$/)
const id = z.string().uuid()
const scope = z.object({ sessionId: z.string().min(1), workspaceId: z.string().min(1) })
const selection = scope.extend({ featureIds: z.array(id) })
export const repositoryIdSchema = z.string().min(1).refine(value =>
  value === value.trim() && value !== '.' && value !== '..' && !/[\\/\x00-\x1f\x7f\uD800-\uDFFF]/u.test(value))
const destination = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('existing'), repository: repositoryIdSchema }).strict(),
  z.object({ kind: z.literal('create') }).strict(),
])
export const graphCommandSchema = z.discriminatedUnion('action', [
  scope.extend({ action: z.literal('inspect') }).strict(),
  scope.extend({ action: z.literal('history') }).strict(),
  selection.extend({ action: z.literal('preview') }).strict(),
  selection.extend({ action: z.literal('start'), fingerprint: hash, requestKey: id }).strict(),
  scope.extend({ action: z.enum(['detail', 'cancel', 'download']), runId: id }).strict(),
  scope.extend({ action: z.literal('upload-repositories'), serviceId: z.string().min(1) }).strict(),
  scope.extend({ action: z.literal('upload-preview'), runId: id, serviceId: z.string().min(1), destination }).strict(),
  scope.extend({ action: z.literal('upload-confirm'), runId: id, confirmation: id, allowMaterialization: z.boolean().optional() }).strict(),
  scope.extend({ action: z.literal('upload-check'), runId: id }).strict(),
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
export const uploadSnapshotSchema = z.object({
  sourceRunId: id, address: z.string(), repository: z.string(), graph: z.string(), sha256: hash,
  baselineId: id, materialVersion: z.string().optional(), publication: z.number().int().positive(),
  features: z.array(z.string()).optional(), triples: z.number().int().positive(), checkedAt: z.string().optional(),
  shapesDigest: hash, ontologyDigest: hash, targetDigest: hash,
  serviceId: z.string().optional(), create: z.boolean().optional(), ruleset: z.string().optional(),
}).strict()
export const uploadEvidenceSchema = z.object({
  snapshot: uploadSnapshotSchema, approvedAt: z.string(), dispatchedAt: z.string().optional(),
  httpStatus: z.number().int().optional(), verifiedAt: z.string().optional(),
  triples: z.number().int().nonnegative().optional(), labels: z.array(z.string()).optional(),
  readbackMatches: z.boolean().optional(), conforms: z.boolean().optional(),
  violations: z.number().int().nonnegative().optional(), problem: z.string().optional(),
  creation: z.enum(['dispatched', 'created']).optional(), conflict: z.boolean().optional(),
}).strict()
export type UploadSnapshot = z.infer<typeof uploadSnapshotSchema>
export type UploadEvidence = z.infer<typeof uploadEvidenceSchema>
const uploadTarget = z.object({ address: z.string(), repository: z.string() }).strict()
const uploadRun = uploadTarget.extend({
  sourceRunId: id, created: z.boolean(), canCheck: z.boolean(),
  conforms: z.boolean().optional(), problem: z.string().optional(), conflict: z.boolean().optional(),
}).strict()
const uploadCatalog = z.object({
  serviceId: z.string(),
  repositories: z.array(z.object({ id: repositoryIdSchema, writable: z.boolean() }).strict()),
  createName: repositoryIdSchema.optional(),
  createProblem: z.enum(['exists', 'name']).optional(),
}).strict()
const run = z.object({
  id, state: z.enum(['queued', 'running', 'cancelling', 'succeeded', 'failed', 'cancelled', 'interrupted', 'unknown']),
  current: z.boolean().optional(), artifacts: z.array(z.string()),
  upload: uploadRun.optional(), committed: z.boolean().optional(),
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
  uploadServices: z.array(z.object({ id: z.string(), label: z.string(), address: z.string() }).strict()).optional(),
  uploadCatalog: uploadCatalog.optional(),
  uploadPreview: uploadTarget.extend({
    confirmation: id, sourceRunId: id, create: z.boolean(), materializes: z.boolean(),
  }).strict().optional(),
}).strict()
export type GraphPreview = z.infer<typeof preview>
export type GraphFeature = z.infer<typeof graphFeatureSchema>
export type GraphRelation = z.infer<typeof graphRelationSchema>
export type GraphRun = z.infer<typeof run>
export type GraphResult = z.infer<typeof graphResultSchema>
