import { z } from 'zod'

const id = z.string().uuid()
const scope = z.object({ sessionId: z.string().min(1), workspaceId: z.string().min(1) })
const selection = scope.extend({ baselineId: id, featureIds: z.array(id).min(1) })
const control = scope.extend({ batchId: id, featureId: id, requestKey: id })
export const batchCommands = [
  selection.extend({ action: z.literal('preview-batch') }).strict(),
  selection.extend({ action: z.literal('start-batch'), requestKey: id }).strict(),
  scope.extend({ action: z.literal('start-tests'), baselineId: id, featureId: id, modelRunId: id, requestKey: id }).strict(),
  scope.extend({ action: z.literal('start-repair'), runId: id, requestKey: id, rebuild: z.boolean().optional() }).strict(),
  control.extend({ action: z.literal('retry-batch-feature') }).strict(),
  control.extend({ action: z.literal('cancel-batch-feature') }).strict(),
  scope.extend({ action: z.enum(['testcase-result', 'testcase-download']), runId: id }).strict(),
] as const

export const batchStep = z.enum(['dsl', 'alignment', 'tests'])
export type BatchStep = z.infer<typeof batchStep>
const state = z.enum(['queued', 'running', 'waiting', 'blocked', 'succeeded', 'failed', 'cancelled', 'interrupted'])
const batchItem = z.object({
  featureId: id, name: z.string(), step: batchStep, state, detail: z.string().optional(),
  key: id, runId: id.optional(), modelRunId: id.optional(), alignmentRunId: id.optional(), commandKeys: z.array(id).optional(), repairRunId: id.optional(),
  reportRunId: id.optional(),
}).strict()
export const batchViewSchema = z.object({
  id, baselineId: id, materialLabel: z.string(), operation: z.enum(['full', 'tests', 'repair']), createdAt: z.string(), items: z.array(batchItem),
}).strict()
export const batchRecordSchema = batchViewSchema.extend({
  projectId: id, root: z.string(), bindingRevision: z.number().int(), sessionId: z.string(), workspaceId: z.string(), requestKey: id,
  initialModelRunId: id.optional(), initialReportRunId: id.optional(),
}).strict()
export type BatchRecord = z.infer<typeof batchRecordSchema>
export type BatchItem = BatchRecord['items'][number]
export type BatchView = z.infer<typeof batchViewSchema>
export const batchPreviewSchema = z.array(z.object({ featureId: id, name: z.string(), detail: z.string().optional() }).strict())

export const testcaseCase = z.object({
  id: z.string(), name: z.string(), condition: z.string(), steps: z.array(z.string()), results: z.array(z.string()),
  traces: z.array(z.object({ location: z.string(), text: z.string() }).strict()),
}).strict()
export const testcaseReportSchema = z.object({
  cases: z.array(testcaseCase),
  coverage: z.array(z.object({
    requirementId: z.string(), status: z.enum(['covered', 'partial', 'missing', 'non_testable', 'external_dependency', 'deferred']),
    reason: z.string(), source: z.string(), startLine: z.number().int().positive(), endLine: z.number().int().positive(), sourceText: z.string(),
    dsl: z.array(z.object({ path: z.string(), location: z.string() }).strict()),
    assertions: z.array(z.object({ caseId: z.string(), index: z.number().int().positive(), text: z.string() }).strict()),
    uncovered: z.array(z.string()),
  }).strict()),
}).strict()
export type TestcaseReport = z.infer<typeof testcaseReportSchema>
