import type { LanguageServiceUrls } from '../shared/model-editor.ts'
import { randomUUID } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { posix } from 'node:path'
import type { ItemizationConfig } from '../shared/itemization-api.ts'
import { modelKinds, modelRunActive, modelRunDeletable, modelRunUnsettled, type ModelKind, type ModelProblem, type ModelingCommand, type ModelingResult, type ModelingRun, type ModelingRunView } from '../shared/modeling-api.ts'
import type { ProjectBinding } from '../shared/project.ts'
import { boundedFile, candidateIndexSchema, collectRunArtifacts, imageReferences, sha256, writeOwned } from './itemization-files.ts'
import { ItemizationStore } from './itemization-store.ts'
import type { ProjectConfig } from './material-inspection.ts'
import { checkedDelta, ExternalIdentityConflict, externalIdentity, externalIdentityDifferences, registeredDelta, type RelationDelta, featureRelationsHash, mergeModelRelations, relationDeltaSchema, relationSeedSchema, type RelationSeed } from './modeling-relations.ts'
import { ModelExecutionError, parseOutputs, reportName, type ModelingAgent, type ModelingRuntime } from './modeling-runtime.ts'
import { contextIssues, executionDiagnostic, localRepair, missingDimensions } from './modeling-local-repair.ts'
import { alignmentChanges, reviewRelations, statechartGrammarRepairs } from './modeling-review.ts'
import { ModelArtifactChanged, ModelingStore, type ModelPublication } from './modeling-store.ts'
import { makeMapping, modelReceipts, modelingDirectories, registrySchema, requirementsSchema, unchangedModelReceipt, unifiedChecks, validateIfThen, type ModelSource } from './modeling-validation.ts'
import { confined, ProjectError, type ProjectService } from './project-service.ts'
import { defaultConverterUrl, ModelEditorConverter, ModelEditorError } from './model-editor-converter.ts'
import { editorBase, editorJson, editorRevisionPath, editorSummary, ModelEditorStore, type EditorRevision } from './model-editor-store.ts'
import type { ReviewIssue } from '../shared/modeling-api.ts'
import { contextBlockerPrefix, contextDiagnostics, needsModelingRestart } from '../shared/alignment-diagnostics.ts'
import { batchViewSchema, testcaseReportSchema, type BatchItem, type BatchRecord } from '../shared/testcase-api.ts'
import { testcaseMapping, testcaseProjection, testcaseReport, testcaseWorkbook, verifyTestcaseInputs, verifyTestcaseOutput } from './modeling-testcases.ts'

export interface ModelingRepository { list(): readonly ModelingRun[]; put(run: ModelingRun): Promise<void> }
export interface BatchRepository { list(): readonly BatchRecord[]; put(batch: BatchRecord): Promise<void> }
class ModelProblemError extends Error {
  constructor(readonly code: ModelProblem, detail?: string) { super(detail ?? code) }
}
const message = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 3500)
const problemOf = (error: unknown, fallback: ModelProblem): ModelProblem => {
  if (error instanceof ModelProblemError || error instanceof ModelExecutionError || error instanceof ProjectError || error instanceof ModelEditorError) return error.code
  if (error instanceof ExternalIdentityConflict) return 'conflict'
  return error instanceof ModelArtifactChanged ? 'changed' : fallback
}
const parse = (bytes: Buffer): unknown => JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''))
function optionalJson(bytes: Buffer): unknown {
  try { return parse(bytes) }
  catch { return undefined }
}
type Scope = Awaited<ReturnType<ModelingService['scope']>>
type Start = Extract<ModelingCommand, { action: 'start' | 'start-relations' | 'start-alignment' }>
type StartTest = Pick<Start, 'sessionId' | 'workspaceId' | 'baselineId' | 'featureId' | 'requestKey'> & { action: 'start-tests'; modelRunId: string }
type BatchCommand = Extract<ModelingCommand, { action: 'preview-batch' | 'start-batch' | 'start-tests' | 'retry-batch-feature' | 'cancel-batch-feature' }>
type StartRepair = Extract<ModelingCommand, { action: 'start-repair' }>
type ApplyReview = Extract<ModelingCommand, { action: 'apply-relations' | 'apply-alignment' }>
type Artifact = ModelingRun['artifacts'][number]
const repairReportNames = ['alignment_result.json', 'alignment_report.md'] as const
type RepairReports = { files: readonly Buffer[]; issues: unknown[]; notes: string[] }
type AlignmentInput = {
  original: ModelSource[]
  localBlocker?: string
  repairScope?: Map<string, Set<string>>
  receipts: ReturnType<typeof modelReceipts.parse>
  dialogApplicable?: boolean
  latest?: ModelPublication
  inputs: Artifact[]
  signal: AbortSignal
  source: string
}
type EditorRequest = Extract<ModelingCommand, { action: `editor-${string}` }>
type ModelJob = {
  run: ModelingRun
  abort: AbortController
  done: Promise<void>
  agentRepair: boolean
}

function usesDialog(requirements: ReturnType<typeof requirementsSchema.parse> | undefined,
  registry: ReturnType<typeof registrySchema.parse> | undefined, source: string) {
  const widget = /页面|控件|弹窗|菜单|跳转|按钮|\b(?:page|popup|menu|widget|button|navigation)\b/i
  return (registry?.functions[0]?.entities.pages.length ?? 0) > 0 ||
    !!requirements?.requirements.some(row => row.requirement_type === 'ui' && row.responsibility_scope === 'current_system' &&
      row.testability === 'testable' && widget.test(row.source_text)) || ((!requirements || !registry) && widget.test(source))
}

function samePublication(a: ModelPublication | undefined, b: ModelPublication | undefined): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b)
}

const batchPending = (item: BatchItem) => item.state === 'queued' || item.state === 'running' || item.state === 'waiting'

function syntaxDiagnostic(error: unknown): { detail: string; line?: number; column?: number } {
  const detail = message(error)
  try {
    const value = JSON.parse(detail) as { detail?: unknown; line?: unknown; column?: unknown }
    const position = (number: unknown) => typeof number === 'number' && Number.isInteger(number) && number > 0 ? number : undefined
    if (typeof value.detail === 'string') return { detail: value.detail, line: position(value.line), column: position(value.column) }
  } catch { /* Execution errors have plain text diagnostics. */ }
  return { detail }
}

/** Project coordination shared only by operations that publish an adopted baseline or model. */
export class ModelCommitQueue {
  private tails = new Map<string, Promise<void>>()

  async run<T>(projectId: string, action: () => Promise<T>): Promise<T> {
    const task = (this.tails.get(projectId) ?? Promise.resolve()).then(action)
    const settled = task.then(() => {}, () => {})
    this.tails.set(projectId, settled)
    try { return await task }
    finally {
      if (this.tails.get(projectId) === settled) this.tails.delete(projectId)
    }
  }
}

export class ModelingService {
  private runtime?: ModelingRuntime
  private stopped = false
  private admission: Promise<void> = Promise.resolve()
  private updates = new ModelCommitQueue()
  private jobs = new Map<string, ModelJob>()
  private readonly converter: ModelEditorConverter

  constructor(private readonly projects: ProjectService, private readonly records: ModelingRepository,
    private readonly config: ItemizationConfig, private readonly limits: ProjectConfig, private readonly commits: ModelCommitQueue,
    private readonly report: (error: unknown) => void, converterBaseUrl = defaultConverterUrl,
    private readonly languageServiceUrls: LanguageServiceUrls = {}, private readonly batches?: BatchRepository) {
    this.converter = new ModelEditorConverter(converterBaseUrl, config.pythonExecutable)
  }

  setRuntime(runtime: ModelingRuntime): void {
    if (this.stopped) return
    this.runtime = runtime
    this.kick()
  }

  async detachRuntime(runtime: ModelingRuntime): Promise<void> {
    if (this.runtime !== runtime) return
    this.runtime = undefined
    await this.stopJobs()
  }

  unsettled(projectId: string): boolean {
    return this.records.list().some(run => run.projectId === projectId && (this.jobs.has(run.id) || modelRunUnsettled(run.state))) ||
      this.batches?.list().some(batch => batch.projectId === projectId && batch.items.some(batchPending)) === true
  }

  private serialize<T>(action: () => Promise<T>): Promise<T> {
    const task = this.admission.then(action)
    this.admission = task.then(() => {}, () => {})
    return task
  }

  private kick(): void {
    if (this.runtime && this.batches && !this.stopped) void this.serialize(() => this.pump()).catch(this.report)
  }

  executionSessions(binding: Pick<ProjectBinding, 'projectId' | 'root'>) {
    return this.records.list().flatMap(run =>
      run.projectId === binding.projectId && run.root === binding.root && run.executionSessionId
        ? [{ sessionId: run.executionSessionId, runId: run.id }]
        : [],
    )
  }

  private get(id: string): ModelingRun {
    const run = this.records.list().find(run => run.id === id)
    if (!run) throw new ModelProblemError('invalid')
    return run
  }

  private change(id: string, update: Partial<ModelingRun> | ((run: ModelingRun) => Partial<ModelingRun> | undefined)): Promise<void> {
    return this.updates.run(id, async () => {
      const run = this.get(id)
      const patch = typeof update === 'function' ? update(run) : update
      if (patch) await this.records.put({ ...run, ...patch, sequence: run.sequence + 1, updatedAt: new Date().toISOString() })
    })
  }

  private store(binding: Pick<ProjectBinding, 'root' | 'projectId'>) { return new ModelingStore(binding.root, binding.projectId, this.limits.maxMaterialBytes) }

  private async scope(request: Pick<ModelingCommand, 'sessionId' | 'workspaceId'>) {
    const result = await this.projects.execute({ action: 'inspect', sessionId: request.sessionId, workspaceId: request.workspaceId })
    if (!result.ok || !result.binding || result.binding.status !== 'active') throw new ModelProblemError(result.problem ?? 'unbound')
    const binding = result.binding
    const state = await new ItemizationStore(binding.root, binding.projectId).read()
    const candidate = state?.candidates.find(item => item.id === state.baseline)
    const material = state?.materials.find(item => item.id === candidate?.materialId)
    return { binding, candidate, material }
  }

  private async check(run: ModelingRun): Promise<Scope> {
    const scope = await this.scope(run.request)
    if (scope.binding.root !== run.root || scope.binding.revision !== run.bindingRevision || scope.binding.projectId !== run.projectId) {
      throw new ModelProblemError('identity')
    }
    if (scope.candidate?.id !== run.baselineId) throw new ModelProblemError('conflict', 'Adopted baseline changed')
    return scope
  }

  private registered(scope: Scope, path: string) {
    const ref = scope.candidate?.artifacts.find(item => item.path === path)
    if (!ref || !path.startsWith(`workbench-runs/${scope.candidate?.runId}/`)) throw new ModelProblemError('validation', `Unregistered baseline file: ${path}`)
    return ref
  }

  private async readIndex(scope: Scope) {
    const folder = `workbench-runs/${scope.candidate?.runId}/candidate`
    const value = await this.store(scope.binding).verified(this.registered(scope, `${folder}/index.json`))
    const index = candidateIndexSchema.parse(parse(value))
    return { index, folder, seed: index.relationPath ?? `${folder}/requirement_relations.json`, chunks: index.sourceChunks ?? `${folder}/chunks.json` }
  }

  private featureReserved(projectId: string, featureId: string, except?: string): boolean {
    return this.batches?.list().some(batch => batch.projectId === projectId && batch.id !== except &&
      batch.items.some(item => item.featureId === featureId && batchPending(item))) === true
  }

  private batchRun(batch: BatchRecord, item: BatchItem): ModelingRun | undefined {
    return this.records.list().find(run => run.batchId === batch.id && run.request.requestKey === item.key)
  }

  private async updateBatchItem(batchId: string, featureId: string, patch: Partial<BatchItem>): Promise<void> {
    const batch = this.batches!.list().find(record => record.id === batchId)!
    await this.batches!.put({ ...batch, items: batch.items.map(item => item.featureId === featureId ? { ...item, ...patch } : item) })
  }

  private async modelingRepairNotes(run: ModelingRun): Promise<string[] | undefined> {
    if (run.operation !== 'alignment' || !run.review || run.review.passed || run.deletedAt || modelRunUnsettled(run.state)) return
    const ref = run.artifacts.find(item => item.path === run.review!.report &&
      item.path.startsWith(`workbench-runs/${run.id}/`))
    if (!ref) return
    const report = parse(await this.store(run).verified(ref)) as { issues?: unknown }
    if (!Array.isArray(report?.issues) || !needsModelingRestart(report.issues)) return
    return this.repairNotes(report.issues)
  }

  private repairNotes(issues: unknown[]): string[] {
    return issues.flatMap(raw => {
      if (!needsModelingRestart([raw])) return []
      const issue = raw as ReviewIssue
      return contextDiagnostics(issue.message) ?? [issue.message]
    }).filter(note => !executionDiagnostic(note)).map(note => note.slice(0, 400)).slice(0, 32)
  }

  private async repairReports(run: ModelingRun): Promise<RepairReports> {
    const base = `workbench-runs/${run.id}`
    if (run.operation !== 'alignment' || run.review?.report !== `${base}/alignment_result.json` ||
      run.review.passed || run.deletedAt || modelRunUnsettled(run.state)) {
      throw new ModelProblemError('validation', 'A blocked review with both alignment reports is required')
    }
    const store = this.store(run)
    const files = await Promise.all(repairReportNames.map(async name => {
      const artifact = run.artifacts.find(item => item.path === `${base}/${name}`)
      if (!artifact) throw new ModelProblemError('validation', `Missing registered report: ${name}`)
      return store.verified(artifact)
    }))
    const result = parse(files[0]!) as { passed?: boolean; issues?: unknown }
    if (result?.passed !== false || !Array.isArray(result.issues) || !files[1]!.toString('utf8').trim()) {
      throw new ModelProblemError('validation', 'Alignment reports do not describe a blocked review')
    }
    return { files, issues: result.issues, notes: this.repairNotes(result.issues) }
  }

  private async stageRepairReports(run: ModelingRun, reports?: RepairReports): Promise<string[]> {
    if (!reports) return []
    return Promise.all(repairReportNames.map(async (name, index) => {
      const path = `workbench-runs/${run.id}/input/repair/${name}`
      await writeOwned(run.root, path, reports.files[index]!)
      return path
    }))
  }

  private async startRepair(request: StartRepair): Promise<ModelingResult> {
    if (!this.batches) throw new ModelProblemError('unavailable')
    const scope = await this.scope(request)
    const run = this.get(request.runId)
    this.checkRepairScope(run, scope, run.feature.id)
    if (!run.alignmentInput) throw new ModelProblemError('validation')
    const { binding } = scope
    const previous = this.batches.list().find(batch => batch.projectId === binding.projectId && batch.requestKey === request.requestKey)
    if (previous) {
      this.checkBatchScope(previous, scope)
      if (previous.initialReportRunId !== run.id) throw new ModelProblemError('conflict')
      return { ...await this.inspect(scope), acceptedBatchId: previous.id }
    }
    const batch = this.batches.list().find(row => row.id === run.batchId)
    const item = batch?.items.find(row => row.featureId === run.feature.id)
    if (batch) {
      this.checkBatchScope(batch, scope)
      if (item?.commandKeys?.includes(request.requestKey)) return { ...await this.inspect(scope), acceptedBatchId: batch.id }
      if (!item || item.runId !== run.id || batch.operation === 'tests' || !['blocked', 'failed'].includes(item.state)) {
        throw new ModelProblemError('changed', 'Choose the current blocked alignment review of the batch')
      }
    }
    if (!this.runtime) throw new ModelProblemError('executor')
    if (this.featureReserved(run.projectId, run.feature.id, batch?.id) || this.records.list().some(row =>
      row.projectId === run.projectId && row.feature.id === run.feature.id && (modelRunUnsettled(row.state) || this.jobs.has(row.id)))) {
      throw new ModelProblemError('unsettled')
    }
    const current = await this.store(run).read()
    if (current && run.review?.publication !== current.revision && !await this.alignmentInputsMatch(run, current)) {
      throw new ModelProblemError('changed', 'Model, editing revision or related relations changed since this review')
    }
    const model = current?.baselineId === run.baselineId ? current.models.find(row => row.featureId === run.feature.id) : undefined
    if (model && model.runId !== run.alignmentInput.modelRunId) throw new ModelProblemError('changed', 'Choose the review of the current model')
    const reports = await this.repairReports(run)
    if (request.rebuild && !needsModelingRestart(reports.issues)) throw new ModelProblemError('validation', 'No upstream blocker calls for a rebuild')
    const step = request.rebuild ? 'dsl' : 'alignment'
    const next: BatchItem = { featureId: run.feature.id, name: run.feature.name, step, state: 'queued', key: randomUUID(),
      runId: run.id, modelRunId: run.alignmentInput.modelRunId, reportRunId: run.id,
      commandKeys: [...item?.commandKeys ?? [], request.requestKey] }
    if (batch) {
      await this.updateBatchItem(batch.id, run.feature.id, { ...next, detail: undefined, alignmentRunId: undefined, repairRunId: undefined })
      return { ...await this.inspect(scope), acceptedBatchId: batch.id }
    }
    const id = randomUUID()
    await this.batches.put({ id, operation: 'repair', projectId: run.projectId, root: run.root, bindingRevision: binding.revision,
      sessionId: request.sessionId, workspaceId: request.workspaceId, requestKey: request.requestKey, baselineId: run.baselineId,
      initialReportRunId: run.id, materialLabel: run.materialLabel, createdAt: new Date().toISOString(), items: [next] })
    return { ...await this.inspect(scope), acceptedBatchId: id }
  }

  private checkRepairScope(run: ModelingRun, scope: Scope, featureId: string): void {
    if (run.projectId !== scope.binding.projectId || run.root !== scope.binding.root) throw new ModelProblemError('identity')
    if (run.bindingRevision !== scope.binding.revision || run.baselineId !== scope.candidate?.id || run.feature.id !== featureId) {
      throw new ModelProblemError('changed', 'Repair inputs belong to a different feature or baseline')
    }
  }

  private async batchCommand(request: BatchCommand): Promise<ModelingResult> {
    if (!this.batches) throw new ModelProblemError('unavailable')
    const scope = await this.scope(request)
    const { binding, candidate, material } = scope
    if (request.action === 'retry-batch-feature' || request.action === 'cancel-batch-feature') {
      const batch = this.batches.list().find(row => row.id === request.batchId && row.projectId === binding.projectId && row.root === binding.root)
      const item = batch?.items.find(row => row.featureId === request.featureId)
      if (!batch || !item) throw new ModelProblemError('invalid')
      if (item.commandKeys?.includes(request.requestKey)) return { ...await this.inspect(scope), acceptedBatchId: batch.id }
      const run = this.batchRun(batch, item)
      const commandKeys = [...item.commandKeys ?? [], request.requestKey]
      if (request.action === 'cancel-batch-feature') {
        let state = item.state
        if (batchPending(item)) {
          const job = run && this.jobs.get(run.id)
          if (job && run && modelRunActive(run.state)) {
            await this.change(run.id, { state: 'cancelling' })
            job.abort.abort(new ModelProblemError('invalid', 'cancelled'))
          } else if (item.step !== 'tests' || run?.state !== 'succeeded') state = 'cancelled'
        }
        await this.updateBatchItem(batch.id, item.featureId, { state, commandKeys })
      } else {
        if (batchPending(item) || item.state === 'succeeded' || this.featureReserved(binding.projectId, item.featureId, batch.id)) throw new ModelProblemError('unsettled')
        this.checkBatchScope(batch, scope)
        if (run?.state === 'interrupted') await this.reconcile(run, true)
        const current = await this.store(binding).read()
        const model = current?.baselineId === batch.baselineId ? current.models.find(row => row.featureId === item.featureId) : undefined
        const sourceMatches = model && (await this.readIndex(scope)).index.functions.some(row => row.id === item.featureId && row.contentSha256 === model.sourceSha256)
        const retryReview = batch.operation !== 'tests' && run?.operation === 'alignment' && run.review?.passed === false &&
          run.review.report === `workbench-runs/${run.id}/alignment_result.json` ? run.id : undefined
        let step = item.step
        let modelRunId = model?.runId
        if (batch.operation !== 'tests' && (!sourceMatches || item.step === 'dsl')) {
          step = 'dsl'
          modelRunId = undefined
        } else if (item.step === 'tests' || batch.operation === 'tests' || batch.operation === 'full' && item.step === 'alignment' && model?.alignmentRunId) {
          try { await this.testInputs(scope, item.featureId, modelRunId ?? '', current); step = 'tests' }
          catch (error) {
            if (batch.operation === 'tests') throw error
            step = 'alignment'
          }
        }
        await this.updateBatchItem(batch.id, item.featureId, { step, state: 'queued', runId: undefined, modelRunId,
          alignmentRunId: model?.alignmentRunId, key: randomUUID(), commandKeys, detail: undefined,
          repairRunId: sourceMatches ? item.repairRunId : undefined,
          reportRunId: retryReview ?? item.reportRunId })
      }
      return { ...await this.inspect(scope), acceptedBatchId: batch.id }
    }
    if (!candidate || !material || candidate.id !== request.baselineId) throw new ModelProblemError('unreviewed')
    const ids = [...new Set(request.action === 'start-tests' ? [request.featureId] : request.featureIds)]
    const operation = request.action === 'start-tests' ? 'tests' : 'full'
    if (request.action !== 'preview-batch') {
      const previous = this.batches.list().find(row => row.projectId === binding.projectId && row.requestKey === request.requestKey)
      if (previous) {
        this.checkBatchScope(previous, scope)
        if (previous.operation !== operation || previous.items.map(row => row.featureId).join() !== ids.join() ||
          request.action === 'start-tests' && previous.initialModelRunId !== request.modelRunId) throw new ModelProblemError('conflict')
        return { ...await this.inspect(scope), acceptedBatchId: previous.id }
      }
    }
    const { index } = await this.readIndex(scope)
    const preview = ids.map(featureId => {
      const feature = index.functions.find(row => row.id === featureId)
      if (!feature) throw new ModelProblemError('invalid')
      const busy = this.featureReserved(binding.projectId, featureId) || this.records.list().some(run =>
        run.projectId === binding.projectId && run.feature.id === featureId && modelRunUnsettled(run.state))
      return { featureId, name: feature.name, detail: busy ? 'unsettled' : !this.runtime?.generateTests ? 'executor' : undefined } as const
    })
    if (request.action === 'preview-batch') return { ok: true, batchPreview: preview, modelingMaxConcurrency: this.config.modelingMaxConcurrency }
    if (request.action === 'start-tests') {
      if (preview[0]?.detail) throw new ModelProblemError(preview[0].detail)
      await this.testInputs(scope, request.featureId, request.modelRunId)
    }
    if (preview.every(row => row.detail)) throw new ModelProblemError(preview.some(row => row.detail === 'executor') ? 'executor' : 'unsettled')
    const batch: BatchRecord = { id: randomUUID(), projectId: binding.projectId, root: binding.root, bindingRevision: binding.revision,
      sessionId: request.sessionId, workspaceId: request.workspaceId, requestKey: request.requestKey, baselineId: candidate.id,
      materialLabel: material.label, operation, createdAt: new Date().toISOString(),
      initialModelRunId: request.action === 'start-tests' ? request.modelRunId : undefined, items: preview.map(row => ({
        ...row, key: randomUUID(), step: operation === 'full' ? 'dsl' : 'tests', state: row.detail ? 'blocked' : 'queued',
        modelRunId: request.action === 'start-tests' ? request.modelRunId : undefined,
        alignmentRunId: request.action === 'start-tests' ? request.modelRunId : undefined,
      })) }
    await this.batches.put(batch)
    return { ...await this.inspect(scope), acceptedBatchId: batch.id }
  }

  private checkBatchScope(batch: BatchRecord, scope: Scope): void {
    if (batch.projectId !== scope.binding.projectId || batch.root !== scope.binding.root || batch.bindingRevision !== scope.binding.revision ||
      batch.baselineId !== scope.candidate?.id) throw new ModelProblemError('changed', 'Batch input version or project binding changed')
  }

  private async pump(): Promise<void> {
    if (!this.runtime || !this.batches || this.stopped) return
    for (const batch of [...this.batches.list()].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
      for (const item of batch.items.filter(batchPending)) {
        const update = (patch: Partial<BatchItem>) => this.updateBatchItem(batch.id, item.featureId, patch)
        const run = this.batchRun(batch, item)
        if (run && (this.jobs.has(run.id) || modelRunActive(run.state))) continue
        try {
          if (run?.state === 'succeeded') {
            if (item.step === 'tests') { await update({ state: 'succeeded', runId: run.id }); continue }
            if (item.step === 'dsl') {
              await update({ step: 'alignment', state: 'queued', key: randomUUID(), runId: run.id, modelRunId: run.id, repairRunId: undefined })
              this.kick()
              continue
            }
            if (!run.review?.passed) {
              await update({ state: 'blocked', runId: run.id, detail: 'validation' })
              continue
            }
            if (!run.appliedPublication && !await this.store(run).read(run.id)) {
              const current = await this.store(run).read()
              if ((current?.revision ?? 0) !== run.review.publication && !await this.canRebaseAlignment(run, current)) {
                await update({ state: 'blocked', runId: run.id, detail: 'changed' })
                continue
              }
              if (item.state !== 'waiting') await update({ state: 'waiting', runId: run.id })
              continue
            }
            if (batch.operation === 'repair') {
              await update({ state: 'succeeded', runId: run.id, alignmentRunId: run.id })
              continue
            }
            await update({ step: 'tests', state: 'queued', key: randomUUID(), runId: run.id, modelRunId: run.id, alignmentRunId: run.id, reportRunId: undefined })
            this.kick()
            continue
          }
          if (run) {
            const state = run.state === 'cancelled' || run.state === 'interrupted' ? run.state : 'failed'
            await update({ state, runId: run.id, detail: run.detail ?? run.problem })
            continue
          }
          if (item.state !== 'queued') continue
          const agentRepair = batch.operation === 'repair' || !!item.reportRunId
          if (!agentRepair && [...this.jobs.values()].filter(job => job.run.batchId && !job.agentRepair).length >= this.config.modelingMaxConcurrency) continue
          const scope = await this.scope(batch)
          this.checkBatchScope(batch, scope)
          const args = { sessionId: batch.sessionId, workspaceId: batch.workspaceId, baselineId: batch.baselineId,
            featureId: item.featureId, requestKey: item.key }
          const current = item.step === 'alignment' ? await this.store(batch).read() : undefined
          const selected = item.reportRunId && item.step === 'alignment' ? this.get(item.reportRunId).alignmentInput : undefined
          const revisionId = selected && selected.modelRunId === item.modelRunId ? selected.revisionId
            : current?.models.find(model => model.runId === item.modelRunId)?.editorRevisionId ?? null
          const request = item.step === 'dsl' ? { ...args, action: 'start' as const, repairRunId: item.repairRunId }
            : item.step === 'alignment' ? { ...args, action: 'start-alignment' as const, input: { modelRunId: item.modelRunId!, revisionId } }
              : { ...args, action: 'start-tests' as const, modelRunId: item.modelRunId! }
          const result = await this.start(request, batch, item.step === 'tests' ? undefined : item.reportRunId)
          await update({ state: 'running', runId: result.acceptedRunId })
        } catch (error) {
          await update({ state: 'blocked', detail: message(error) })
        }
      }
    }
  }

  private async testInputs(scope: Scope, featureId: string, modelRunId: string, known?: ModelPublication) {
    const store = this.store(scope.binding)
    const publication = known ?? await store.read()
    const { index } = await this.readIndex(scope)
    const feature = index.functions.find(item => item.id === featureId)
    const model = publication?.baselineId === scope.candidate?.id ? publication?.models.find(row => row.featureId === featureId) : undefined
    if (!publication || !scope.material || !feature || !model || model.runId !== modelRunId || model.alignmentRunId !== modelRunId) {
      throw new ModelProblemError('validation', 'The current model needs an adopted, passing alignment review')
    }
    const [relationBytes, sourceBytes] = await Promise.all([
      store.verified(publication.relations), store.verified(this.registered(scope, feature.path)),
      store.verified({ path: scope.material.original, sha256: scope.material.originalSha256 }),
      store.verified({ path: scope.material.markdown, sha256: scope.material.markdownSha256 }),
    ])
    const sourceSha = sha256(sourceBytes)
    if (sourceSha !== feature.contentSha256 || sourceSha !== model.sourceSha256 ||
      model.relationSha256 !== featureRelationsHash(relationSeedSchema.parse(parse(relationBytes)), feature.name)) {
      throw new ModelProblemError('changed', 'The source or relevant relations have changed since alignment')
    }
    const base = `workbench-runs/${modelRunId}/`
    const file = (relative: string) => {
      const ref = model.artifacts.find(item => item.path === base + relative)
      if (!ref) throw new ModelProblemError('validation', `Missing adopted alignment evidence: ${relative}`)
      return ref
    }
    const docs = ['model/requirements.json', 'model/requirement_dsl_map.json', 'alignment_result.json',
      'alignment_grammar_validation.json', 'alignment_report.md', 'model/entity_registry.json', 'model/if-then.md'] as const
    const refs = docs.map(file)
    const [requirementsBytes, dslBytes, alignmentBytes, grammarBytes, report, entities, ifThen] = await Promise.all(refs.map(ref => store.verified(ref)))
    const files = new Map(model.artifacts.filter(ref => ref.path.startsWith(`${base}model/`) && ref.path.endsWith('.dsl'))
      .map(ref => [ref.path.slice(`${base}model/`.length), ref]))
    const dslFiles = await Promise.all([...files].map(async ([path, ref]) => ({ path, bytes: await store.verified(ref) })))
    try {
      const requirements = requirementsSchema.parse(parse(requirementsBytes!))
      const original = sourceBytes.toString('utf8')
      const dsl = verifyTestcaseInputs({ requirements, requirementsSha: refs[0]!.sha256, sourceSha, alignment: parse(alignmentBytes!),
        dsl: parse(dslBytes!), grammar: parse(grammarBytes!), files })
      const models = dslFiles.map(({ path, bytes }) => {
        const kind = modelKinds.find(key => key === 'Environment' ? path === modelingDirectories[key] : path.startsWith(`${modelingDirectories[key]}/`))
        if (!kind) throw new Error(`Unknown model kind: ${path}`)
        return { path, kind, text: bytes.toString('utf8') }
      })
      unifiedChecks(models)
      const sourceName = posix.basename(feature.path)
      const inputSha256 = sha256(JSON.stringify([modelRunId, sourceSha, model.relationSha256, refs, [...files.values()]]))
      return { inputSha256, modelId: modelRunId, sourceName, source: feature.path, original, requirements, files, dsl,
        snapshots: [[sourceName, sourceBytes], ['requirements.json', requirementsBytes!], ['requirement_dsl_map.json', dslBytes!],
          ['alignment_result.json', alignmentBytes!], ['alignment_report.md', report!], ['entity_registry.json', entities!],
          ['if-then.md', ifThen!], ...dslFiles.map(({ path, bytes }) => [path, bytes] as const)] as readonly (readonly [string, Buffer])[] }
    } catch (error) { throw new ModelProblemError('validation', message(error)) }
  }

  private async runTestcases(run: ModelingRun, runtime: ModelingRuntime, input: Awaited<ReturnType<ModelingService['testInputs']>>, abort: AbortController) {
    const { signal } = abort
    const base = `workbench-runs/${run.id}`
    const read = (path: string) => boundedFile(run.root, `${base}/${path}`, this.limits.maxMaterialBytes)
    const write = (path: string, value: unknown) => writeOwned(run.root, `${base}/${path}`, JSON.stringify(value, null, 2) + '\n')
    const timer = setTimeout(() => abort.abort(new ModelProblemError('timeout', 'Testcase generation exceeded the stage timeout')), this.config.modelingStageTimeoutMs)
    try {
      if (!runtime.generateTests) throw new ModelProblemError('executor')
      await write('request.json', run)
      await Promise.all(input.snapshots.map(([path, bytes]) => writeOwned(run.root, `${base}/input/${path}`, bytes)))
      signal.throwIfAborted()
      await this.change(run.id, { state: 'running', stage: 'tests', completed: ['snapshot'] })
      const selfcheckPath = 'testcase/selfcheck_report.json'
      let outputDigests: string[] = []
      await runtime.generateTests(run, `${base}/input/${input.sourceName}`, signal, async () => {
        signal.throwIfAborted()
        outputDigests = await Promise.all([testcaseWorkbook, testcaseMapping, selfcheckPath].map(async file => sha256(await read(file))))
        await this.change(run.id, { stage: 'validate', completed: ['snapshot', 'tests'] })
      })
      const [cases, map, selfcheck] = await Promise.all([read(testcaseProjection), read(testcaseMapping), read(selfcheckPath)])
      if (sha256(map) !== outputDigests[1] || sha256(selfcheck) !== outputDigests[2]) throw new ModelProblemError('changed', 'Testcase output changed during validation')
      const report = verifyTestcaseOutput({ ...input, cases: parse(cases), map: parse(map), selfcheck: parse(selfcheck) })
      await write(testcaseReport, report)
      const artifacts = await collectRunArtifacts(run.root, run.id, this.limits)
      const ref = (path: string) => {
        const result = artifacts.find(item => item.path === `${base}/${path}`)
        if (!result) throw new ModelProblemError('validation', `Missing test artifact ${path}`)
        return result
      }
      const testcase = { workbook: ref(testcaseWorkbook), mapping: ref(testcaseMapping), report: ref(testcaseReport) }
      if (testcase.workbook.sha256 !== outputDigests[0] || testcase.mapping.sha256 !== outputDigests[1]) {
        throw new ModelProblemError('changed', 'Testcase output changed before publication')
      }
      for (const [path, bytes] of input.snapshots) {
        if (sha256(await read(`input/${path}`)) !== sha256(bytes)) throw new ModelProblemError('changed', `Changed testcase input: ${path}`)
      }
      await this.commits.run(run.projectId, async () => {
        const scope = await this.check(run)
        const current = await this.testInputs(scope, run.feature.id, input.modelId)
        if (current.inputSha256 !== run.testInputSha256) throw new ModelProblemError('changed')
        await Promise.all(Object.values(testcase).map(artifact => this.store(run).verified(artifact)))
        signal.throwIfAborted()
        await this.change(run.id, record => {
          signal.throwIfAborted()
          if (record.state === 'cancelling') throw new ModelProblemError('invalid', 'cancelled')
          return { state: 'succeeded', stage: 'finished', completed: ['snapshot', 'tests', 'validate', 'publish'], artifacts: Object.values(testcase), testcase }
        })
      })
    } catch (error) {
      const failure = signal.aborted ? signal.reason : error
      const problem = problemOf(failure, 'validation')
      const detail = message(failure)
      await write('failure.json', { passed: false, problem, detail }).catch(this.report)
      const artifacts = await collectRunArtifacts(run.root, run.id, this.limits).catch(() => [])
      await this.change(run.id, record => record.testcase ? undefined : {
        state: signal.aborted && problem !== 'timeout' ? 'cancelled' : 'failed', problem, detail,
        artifacts: artifacts.filter(item => item.path.endsWith('/failure.json') || item.path.endsWith('/selfcheck_report.json')),
      })
    } finally { clearTimeout(timer) }
  }

  async execute(request: ModelingCommand): Promise<ModelingResult> {
    if (this.stopped) return { ok: false, problem: 'unavailable' }
    try {
      if (request.action === 'start' || request.action === 'start-relations' || request.action === 'start-alignment') {
        return await this.serialize(() => this.start(request))
      }
      if (request.action === 'start-repair') {
        const result = await this.serialize(() => this.startRepair(request))
        this.kick()
        return result
      }
      if (request.action === 'preview-batch' || request.action === 'start-batch' || request.action === 'start-tests' ||
        request.action === 'retry-batch-feature' || request.action === 'cancel-batch-feature') {
        const result = await this.serialize(() => this.batchCommand(request))
        this.kick()
        return result
      }
      const scope = await this.scope(request)
      if (request.action === 'inspect') return await this.inspect(scope)
      const run = this.get(request.runId)
      if (run.projectId !== scope.binding.projectId || run.root !== scope.binding.root) throw new ModelProblemError('identity')
      if (request.action === 'preview-recovery' || request.action === 'recover-publication') {
        return await this.serialize(() => this.recoverPublication(request, run, scope))
      }
      if (request.action === 'apply-relations' || request.action === 'apply-alignment') {
        await this.applyReview(request, run)
        if (request.action === 'apply-alignment' && request.generateTests) {
          const batch = this.batches?.list().find(row => row.id === run.batchId)
          const result = await this.serialize(async () => {
            if (batch?.operation === 'full') return { ...await this.inspect(scope), acceptedBatchId: batch.id }
            await this.pump()
            return this.batchCommand({ action: 'start-tests', sessionId: request.sessionId, workspaceId: request.workspaceId,
              baselineId: run.baselineId, featureId: run.feature.id, modelRunId: run.id, requestKey: run.id })
          })
          this.kick()
          return result
        }
        this.kick()
        return await this.inspect(scope)
      }
      if (request.action === 'testcase-result' || request.action === 'testcase-download') {
        if (!run.testcase || run.state !== 'succeeded') throw new ModelProblemError('validation', 'No published testcases')
        const store = this.store(scope.binding)
        if (request.action === 'testcase-download') {
          return { ok: true, workbookBase64: (await store.verified(run.testcase.workbook)).toString('base64') }
        }
        await Promise.all([store.verified(run.testcase.workbook), store.verified(run.testcase.mapping)])
        return { ok: true, testcaseReport: testcaseReportSchema.parse(parse(await store.verified(run.testcase.report))) }
      }
      if (request.action === 'delete-run') {
        await this.change(run.id, current => {
          if (current.deletedAt !== undefined) return
          if (current.batchId || this.jobs.has(current.id) || !modelRunDeletable(current.state)) throw new ModelProblemError('run-not-deletable')
          return { deletedAt: new Date().toISOString() }
        })
        const snapshot = await this.inspect(scope).catch(error => {
          this.report(error)
          return { ok: true }
        })
        return { ...snapshot, deletedRunId: run.id }
      }
      if (request.action === 'editor-index' || request.action === 'editor-open' || request.action === 'editor-convert' || request.action === 'editor-save' || request.action === 'editor-adopt') {
        if (run.operation === 'tests' || run.operation === 'relations' || run.operation === 'alignment' && !run.review?.passed) throw new ModelProblemError('validation')
        return await this.edit(request, run, scope)
      }
      if (request.action === 'artifact') {
        const artifact = run.artifacts.find(item => item.path === request.path)
        if (!artifact || !artifact.path.startsWith(`workbench-runs/${run.id}/`) || !/\.(?:md|json|dsl|txt)$/i.test(artifact.path)) {
          throw new ModelProblemError('invalid')
        }
        const content = (await this.store(scope.binding).verified(artifact)).toString('utf8')
        if (content.length > 2_000_000) return { ok: false, problem: 'validation', detail: 'Preview limit exceeded; open the registered source file.' }
        return { ok: true, content }
      }
      const active = this.jobs.get(run.id)
      if (request.action === 'cancel' && active) {
        await this.change(run.id, current => modelRunActive(current.state) ? { state: 'cancelling' } : undefined)
        active.abort.abort(new ModelProblemError('invalid', 'cancelled'))
      }
      if (request.action === 'reconcile' && !active && run.state === 'interrupted') await this.reconcile(run, true)
      return await this.inspect(scope)
    } catch (error) {
      const problem = problemOf(error, 'storage')
      if (problem === 'storage') this.report(error)
      return { ok: false, problem, detail: message(error) }
    }
  }

  private async inspect(scope: Scope): Promise<ModelingResult> {
    const { binding, candidate, material } = scope
    const store = this.store(binding)
    const publication = await store.read()
    const latest = publication && publication.baselineId === candidate?.id ? publication : undefined
    const latestRelations = latest ? relationSeedSchema.parse(parse(await store.verified(latest.relations))) : undefined
    const damaged = new Set<string>()
    await Promise.all((latest?.models ?? []).filter(model => model.alignmentRunId).map(async model => {
      try {
        const required = model.artifacts.filter(artifact => /(?:\/model\/.*\.dsl|\/(?:alignment_result|alignment_grammar_validation|requirements|requirement_dsl_map|entity_registry)\.json|\/(?:if-then|alignment_report)\.md)$/.test(artifact.path))
        await Promise.all(required.map(artifact => store.verified(artifact)))
      } catch { damaged.add(model.runId) }
    }))
    const projectRecords = this.records.list().filter(run => run.projectId === binding.projectId && run.root === binding.root)
    const alignmentInputs = new Map(projectRecords.map(run => [run.id, run.alignmentInput]))
    const records = projectRecords.filter(run => !run.deletedAt)
    const versions = new Map(latest?.models.map(model => [model.featureId, model]))
    const runs = (await Promise.all(records.map(async record => {
      const { schema: _schema, projectId: _project, bindingRevision: _binding, root: _root, request: _request,
      expectedRelationRevision: _revision, sourceSha256: _source, seedSha256: _seed, deletedAt: _deleted,
      reviewInputs: _inputs, requirementsRunId: _requirementsRun, testInputSha256: _testInput, repairRunId, ...run } = record
      let repairKind: ModelingRunView['repairKind']
      if (repairRunId && !run.recoveredFrom) {
        if (!run.operation) repairKind = 'rebuild'
        if (run.operation === 'alignment' && run.alignmentInput) {
          const sourceInput = alignmentInputs.get(repairRunId)
          if (sourceInput) repairKind = sourceInput.modelRunId === run.alignmentInput.modelRunId ? 'local' : 'rebuild-review'
        }
      }
      const model = versions.get(run.feature.id)
      const reviewApplied = run.operation === 'relations'
        ? !!run.appliedPublication || latest?.reviewedRelations?.some(item => item.runId === run.id) === true
        : run.operation === 'alignment' && (!!run.appliedPublication || model?.alignmentRunId === run.id)
      const currentModel = model?.runId === run.id
      const currentRevision = publication?.revision ?? 0
      const staleReview = !!run.review && !reviewApplied && run.review.publication !== currentRevision &&
        !await this.canRebaseAlignment(record, publication).catch(() => false)
      const staleTest = run.operation === 'tests' && (run.testModelRunId !== model?.alignmentRunId ||
        !model || !latestRelations || damaged.has(model.runId) || model.relationSha256 !== featureRelationsHash(latestRelations, run.feature.name))
      const stale = run.baselineId !== candidate?.id || damaged.has(run.id) || staleTest || (!!latestRelations && currentModel
        ? model.relationSha256 !== featureRelationsHash(latestRelations, run.feature.name)
        : run.operation === undefined ? !!latestRelations && run.state === 'succeeded'
          : run.operation === 'alignment' && reviewApplied || staleReview)
      return { ...run, repairKind, stale, reviewApplied, currentModel, alignmentReady: currentModel && !stale && !!model.alignmentRunId,
        ...(currentModel ? { currentEditorRevision: model.editorRevisionId } : {}) }
    }))).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    const batches = this.batches?.list().filter(row => row.projectId === binding.projectId && row.root === binding.root)
      .map(row => batchViewSchema.strip().parse(row)).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    const common = { ok: true, available: !!this.runtime, runs, pollIntervalMs: this.config.pollIntervalMs, batches,
      modelingMaxConcurrency: this.batches && this.runtime?.generateTests ? this.config.modelingMaxConcurrency : undefined }
    if (!candidate || !material) return { ...common, baseline: null, features: [] }
    const { index } = await this.readIndex(scope)
    return { ...common, baseline: { id: candidate.id, label: material.label },
      features: index.functions.map(({ id, name, requirementId, path }) => ({ id, name, requirementId, section: posix.basename(path).match(/^\d+(?:\.\d+)*/)?.[0] })) }
  }

  private async edit(request: EditorRequest, run: ModelingRun, scope: Scope): Promise<ModelingResult> {
    if (run.state !== 'succeeded' && run.state !== 'failed') throw new ModelProblemError('unsettled')
    const store = this.store(scope.binding)
    const files = new ModelEditorStore(run, store, this.limits.maxMaterialBytes)
    const catalog = await files.catalog()
    const latest = catalog.at(-1)
    const parent = catalog.find(item => item.id === request.revisionId)
    if (request.revisionId && !parent) throw new ModelProblemError('invalid', 'Unknown editor revision')
    const checkBaseline = async () => {
      const current = await this.scope(request)
      if (current.binding.projectId !== run.projectId || current.binding.root !== run.root ||
        current.binding.revision !== run.bindingRevision) throw new ModelProblemError('identity')
      if (current.candidate?.id !== run.baselineId) throw new ModelProblemError('conflict', 'Adopted baseline changed')
      return current
    }
    const publication = await store.read()
    const adopted = publication?.baselineId === run.baselineId
      ? publication.models.find(item => item.runId === run.id)?.editorRevisionId ?? null : null
    const revisionInfo = { revisions: catalog.map(item => editorSummary(run, item)), latest: latest?.id ?? null,
      adopted, publication: publication?.revision ?? 0 }
    if (request.action === 'editor-index') {
      return { ok: true, editor: { ...revisionInfo, files: files.files(parent).map(item => item.file),
        map: await files.map(parent), review: parent?.review } }
    }
    if (request.action === 'editor-adopt') {
      await this.adoptEditor(request, run, files, parent!, checkBaseline)
      return { ok: true, editor: { ...revisionInfo, adopted: parent!.id, publication: request.publication + 1 } }
    }
    const target = files.files(parent).find(item => item.file === request.file)
    if (!target) throw new ModelProblemError('invalid', 'DSL file is not registered for this revision')
    const { file, artifact, kind } = target
    const text = await files.text(artifact)
    const ports = { Environment: 3001, ExternalScenario: 3002, Statechart: 3000, DialogMap: 3004 }
    const languageServiceUrl = this.languageServiceUrls[kind] ?? `ws://127.0.0.1:${ports[kind]}`
    if (request.action === 'editor-open') {
      return { ok: true, editor: { ...revisionInfo, file, text, languageServiceUrl, hash: artifact.sha256,
        layout: parent?.layout[file], map: await files.map(parent), review: parent?.review } }
    }
    if (request.hash !== artifact.sha256) throw new ModelProblemError('changed', 'The draft was opened from different DSL bytes')
    if (request.action === 'editor-save') {
      await checkBaseline()
      if (request.expectedLatest !== revisionInfo.latest) throw new ModelProblemError('conflict', 'Another editor saved a revision')
    }
    const env = kind === 'ExternalScenario' ? files.files(parent).find(item => item.kind === 'Environment') : undefined
    const { wire, ...synced } = await this.converter.sync(kind, await files.grammar(kind), request.draft, env ? await files.text(env.artifact) : undefined)
    if (request.action === 'editor-convert') {
      return { ok: true, editor: { ...synced, render: { kind, data: JSON.stringify(wire) }, file, hash: artifact.sha256 } }
    }
    const models = (await files.models(parent)).map(model => model.path === file ? { ...model, text: synced.text } : model)
    const { map, review } = await this.traceRevision(run, files, models)
    return this.commits.run(run.projectId, async () => {
      const verify = async () => {
        const active = await checkBaseline()
        const { index } = await this.readIndex(active)
        const source = index.functions.find(item => item.id === run.feature.id)
        if (!source || source.contentSha256 !== run.sourceSha256) throw new ModelProblemError('changed', 'Function source changed')
        await store.verified(this.registered(active, source.path))
        await Promise.all([...files.files(), ...files.files(parent)].map(item => store.verified(item.artifact)))
        await files.grammar(kind)
      }
      const revision = await files.save(latest, parent, models, { ...parent?.layout, [file]: request.layout }, map, review, verify)
      const descriptor = editorSummary(run, revision)
      return { ok: true, editor: { ...revisionInfo, ...synced, file, languageServiceUrl, hash: sha256(synced.text), layout: request.layout, map, review,
        latest: revision.id, revisions: [...revisionInfo.revisions, descriptor], revision: descriptor } }
    })
  }

  private async traceRevision(run: ModelingRun, files: ModelEditorStore, models: ModelSource[], savedMap?: string) {
    const original = await files.models()
    const originalMap = await files.map()
    if (!files.registered('model/requirements.json')) return { review: [] }
    const parsedRequirements = requirementsSchema.safeParse(editorJson(await files.original('model/requirements.json')))
    if (!parsedRequirements.success) return { review: [] }
    const requirements = parsedRequirements.data
    if (requirements.run_id !== (run.requirementsRunId ?? run.id) || requirements.feature_id !== run.feature.id || requirements.source.sha256 !== run.sourceSha256) {
      throw new ModelProblemError('identity', 'Requirements do not belong to the source run')
    }
    const reports: Parameters<typeof makeMapping>[2] = {}
    const review = new Set<string>()
    const published = originalMap ? JSON.parse(originalMap) as ReturnType<typeof makeMapping> : undefined
    for (const kind of modelKinds) {
      const path = `model/${reportName(kind)}`
      if (!files.registered(path)) continue
      const check = `checks/${kind}-artifacts-1.json`
      if (files.registered(check)) {
        const { issues } = JSON.parse((await files.original(check)).toString('utf8')) as { issues: { path: string }[] }
        if (issues.some(issue => issue.path === modelingDirectories[kind])) continue
      }
      const rows = editorJson(await files.original(path))
      if (!Array.isArray(rows)) continue
      reports[kind] = rows.flatMap(value => {
        const parsed = modelReceipts.element.safeParse(value)
        if (!parsed.success) return []
        const receipt = parsed.data
        const before = original.find(model => model.kind === kind && model.path === receipt.file)
        const after = models.find(model => model.kind === kind && model.path === receipt.file)
        if (before && after && unchangedModelReceipt(before, after, receipt)) return [receipt]
        review.add(receipt.requirement_id)
        return []
      })
    }
    const flagEvidence = (_kind: ModelKind, _error: unknown, id?: string) => { if (id) review.add(id) }
    const map = makeMapping(requirements, models, reports, flagEvidence)
    if (!published && !map.coverage.some(entry => entry.artifacts.length)) return { review: [...review] }
    const current = new Map(map.coverage.map(entry => [entry.requirement_id, entry]))
    for (const entry of published?.coverage ?? []) {
      const updated = current.get(entry.requirement_id)
      if (entry.artifacts.some(ref => !updated?.artifacts.includes(ref)) || entry.assertions.some(result => !updated?.assertions.includes(result))) {
        review.add(entry.requirement_id)
      }
    }
    const text = JSON.stringify(map, null, 2) + '\n'
    // Older saved revisions contain only assertion locations. Verify that exact
    // representation as well when adopting one of those immutable revisions.
    if (savedMap && savedMap !== text) {
      const legacy = makeMapping(requirements, models, reports, flagEvidence, false)
      if (JSON.stringify(legacy, null, 2) + '\n' === savedMap) return { map: savedMap, review: [...review] }
    }
    return { map: text, review: [...review] }
  }

  private async adoptEditor(request: Extract<EditorRequest, { action: 'editor-adopt' }>, run: ModelingRun, files: ModelEditorStore,
    revision: EditorRevision, checkBaseline: () => Promise<Scope>) {
    const scope = await checkBaseline()
    const store = this.store(scope.binding)
    const { index, seed: seedPath } = await this.readIndex(scope)
    const feature = index.functions.find(item => item.id === run.feature.id)
    if (!feature || feature.contentSha256 !== run.sourceSha256 || run.dialogApplicable === undefined ||
      (!run.completed.includes('parse') && !run.review?.passed)) {
      throw new ModelProblemError('validation', 'The source run has no validated function context')
    }
    const sourceRef = this.registered(scope, feature.path)
    const seedRef = this.registered(scope, seedPath)
    if (seedRef.sha256 !== run.seedSha256) throw new ModelProblemError('changed', 'The adopted relation seed changed')
    const [source, seedBytes, models, mapped] = await Promise.all([
      store.verified(sourceRef), store.verified(seedRef), files.models(revision), files.map(revision),
    ])
    const needed = modelKinds.filter(kind => kind !== 'DialogMap' || run.dialogApplicable)
    const absent = needed.filter(kind => !models.some(model => model.kind === kind))
    if (absent.length) throw new ModelProblemError('validation', `Required DSL missing: ${absent.join(', ')}`)
    const trace = await this.traceRevision(run, files, models, mapped)
    if (!mapped || mapped !== trace.map) throw new ModelProblemError('validation', 'Requirement mapping has no verified source evidence')
    for (const model of models) await this.converter.validate(model.kind, await files.grammar(model.kind), model.text)
    try { unifiedChecks(models) }
    catch (error) { throw new ModelProblemError('validation', message(error)) }
    const seed = relationSeedSchema.parse(parse(seedBytes))
    const delta = checkedDelta(editorJson(await files.original('model/relation_delta.json')), seed, run.feature.name, source.toString('utf8'), feature.path)
    await this.commits.run(run.projectId, async () => {
      await checkBaseline()
      const current = await store.read()
      if ((current?.revision ?? 0) !== request.publication) throw new ModelProblemError('conflict', 'Project publication changed before adoption')
      if (current) await store.verified(current.relations)
      const prior = current?.baselineId === run.baselineId ? current.models.filter(item => item.featureId !== run.feature.id) : []
      const reviewedRelations = current?.baselineId === run.baselineId ? current.reviewedRelations : undefined
      const contributions = await this.contributions(store, [...prior, ...reviewedRelations ?? []])
      const combined = mergeModelRelations(seed, [...contributions, { runId: run.id, featureId: run.feature.id, sourceSha256: run.sourceSha256, delta }])
      // Use a unique attempt directory so a publication conflict can be retried.
      const dir = `${editorRevisionPath(run, revision.id)}/adoptions/${randomUUID()}`
      const write = async (name: string, value: unknown) => {
        const path = `${dir}/${name}`
        const text = JSON.stringify(value, null, 2) + '\n'
        await writeOwned(run.root, path, text)
        return { path, sha256: sha256(text) }
      }
      const relationRef = await write('requirement_relations.json', combined)
      const deltaRef = await write('relation_delta.checked.json', delta)
      const validation = await write('validation.json', { passed: true, scope: 'editor-adoption', revisionId: revision.id,
        sourceRunId: run.id, dialogApplicable: run.dialogApplicable, files: revision.artifacts, review: trace.review })
      const previousModel = current?.models.find(item => item.featureId === run.feature.id && item.runId === run.id)
      const dslIdentity = (artifacts: Artifact[]) => artifacts.filter(item => item.path.includes('/model/') && item.path.endsWith('.dsl')).flatMap(item => {
        const logicalPath = item.path.split('/model/').at(-1)
        return logicalPath ? [`${logicalPath}:${item.sha256}`] : []
      }).sort()
      const unchanged = !!previousModel && JSON.stringify(dslIdentity(previousModel.artifacts)) === JSON.stringify(dslIdentity(revision.artifacts))
      const published: ModelPublication = {
        schema: 1, runId: revision.id, projectId: run.projectId, baselineId: run.baselineId, revision: request.publication + 1,
        relations: relationRef, reviewedRelations, models: [...prior, { runId: run.id, featureId: run.feature.id, sourceSha256: run.sourceSha256,
          relationSha256: featureRelationsHash(combined, run.feature.name), editorRevisionId: revision.id,
          alignmentRunId: unchanged && previousModel?.relationSha256 === featureRelationsHash(combined, run.feature.name) ? previousModel.alignmentRunId : undefined,
          delta: deltaRef,
          artifacts: [...run.artifacts.filter(item => !item.path.startsWith(`${editorBase(run)}/model/`) ||
            (!item.path.endsWith('.dsl') && !item.path.endsWith('/requirement_dsl_map.json'))),
          ...revision.artifacts, revision.map!, validation] }],
      }
      const committed = await store.publish(request.publication, published, async () => {
        await checkBaseline()
        const sourceArtifacts = run.artifacts.filter(item => item.path.startsWith(`${editorBase(run)}/model/`))
        await Promise.all([sourceRef, seedRef, ...sourceArtifacts, ...revision.artifacts, revision.map!].map(item => store.verified(item)))
        for (const kind of needed) await files.grammar(kind)
      })
      if (!committed) throw new ModelProblemError('conflict', 'Project publication changed before adoption')
    })
  }

  private async start(request: Start | StartTest, batch?: BatchRecord, reportRunId?: string): Promise<ModelingResult> {
    const scope = await this.scope(request)
    const { binding, candidate, material } = scope
    const existing = this.records.list().find(run => run.projectId === binding.projectId && run.request.requestKey === request.requestKey)
    const operation = request.action === 'start-relations' ? 'relations' : request.action === 'start-alignment' ? 'alignment' : request.action === 'start-tests' ? 'tests' : undefined
    const alignmentInput = request.action === 'start-alignment' ? request.input : undefined
    const repairRunId = reportRunId ?? (request.action === 'start' ? request.repairRunId : undefined)
    if (existing) {
      if (existing.baselineId !== request.baselineId || existing.feature.id !== request.featureId || existing.root !== binding.root
        || existing.bindingRevision !== binding.revision || existing.operation !== operation || existing.batchId !== batch?.id
        || existing.repairRunId !== repairRunId || JSON.stringify(existing.alignmentInput) !== JSON.stringify(alignmentInput)) throw new ModelProblemError('conflict')
      return { ...batch ? { ok: true } : await this.inspect(scope), acceptedRunId: existing.id }
    }
    if (!candidate || !material) throw new ModelProblemError('unreviewed')
    if (candidate.id !== request.baselineId) throw new ModelProblemError('conflict', 'Adopted baseline changed')
    const runtime = this.runtime
    if (!runtime || this.stopped) throw new ModelProblemError('executor')
    if (!batch && this.featureReserved(binding.projectId, request.featureId)) throw new ModelProblemError('unsettled')
    if (this.records.list().some(run => run.projectId === binding.projectId && run.feature.id === request.featureId
      && (this.jobs.has(run.id) || modelRunUnsettled(run.state)))) throw new ModelProblemError('unsettled')
    const { index, folder, seed: seedPath, chunks } = await this.readIndex(scope)
    const feature = index.functions.find(item => item.id === request.featureId)
    if (!feature) throw new ModelProblemError('invalid')
    const store = this.store(binding)
    await Promise.all([
      store.verified({ path: material.original, sha256: material.originalSha256 }),
      store.verified({ path: material.markdown, sha256: material.markdownSha256 }),
    ])
    const sourceBytes = await store.verified(this.registered(scope, feature.path))
    if (sha256(sourceBytes) !== feature.contentSha256) throw new ModelProblemError('changed', 'Feature snapshot hash mismatch')
    const seedRef = this.registered(scope, seedPath)
    const seed = relationSeedSchema.parse(parse(await store.verified(seedRef)))
    const path = posix.relative(posix.dirname(seedPath), feature.path)
    if (!feature.path.startsWith(`${folder}/`) || path.startsWith('../') ||
      seed.requirements.filter(item => item.name === feature.name && item.source_relative_path?.replaceAll('\\', '/') === path).length !== 1) {
      throw new ModelProblemError('validation', 'Function does not resolve uniquely in the adopted relationship seed')
    }
    const id = await this.commits.run(binding.projectId, async () => {
      const previous = await store.read()
      const testModel = request.action === 'start-tests' ? await this.testInputs(scope, request.featureId, request.modelRunId, previous) : undefined
      const current = previous?.baselineId === candidate.id ? previous.models.find(item => item.featureId === feature.id) : undefined
      let repairNotes: string[] | undefined
      let reports: RepairReports | undefined
      if (repairRunId) {
        const repair = this.get(repairRunId)
        this.checkRepairScope(repair, scope, feature.id)
        const regenerated = operation === 'alignment' && reportRunId && current && this.records.list().some(row =>
          row.id === current.runId && row.batchId === batch?.id && row.repairRunId === repair.id)
        if (repair.sourceSha256 !== feature.contentSha256 || !repair.alignmentInput ||
          current && repair.alignmentInput.modelRunId !== current.runId && !regenerated) {
          throw new ModelProblemError('changed', 'Choose the review of the current model')
        }
        if (!regenerated && previous && previous.revision !== repair.review?.publication && !await this.alignmentInputsMatch(repair, previous)) {
          throw new ModelProblemError('changed', 'The reviewed model, editing revision or related relations changed')
        }
        if (reportRunId) {
          reports = await this.repairReports(repair)
          repairNotes = reports.notes
        } else {
          repairNotes = await this.modelingRepairNotes(repair)
          if (!repairNotes?.length) throw new ModelProblemError('validation', 'This review does not call for restarting modeling')
        }
      }
      let requirementsRunId: string | undefined
      if (alignmentInput) {
        const parent = this.get(alignmentInput.modelRunId)
        if (parent.projectId !== binding.projectId || parent.root !== binding.root || parent.bindingRevision !== binding.revision ||
          parent.baselineId !== candidate.id || parent.feature.id !== feature.id || parent.operation === 'relations' ||
          parent.sourceSha256 !== feature.contentSha256 || !['succeeded', 'failed'].includes(parent.state) ||
          current && current.runId !== parent.id) throw new ModelProblemError('changed', 'Choose the current model for this adopted function')
        requirementsRunId = parent.requirementsRunId ?? parent.id
      }
      const id = randomUUID()
      const run: ModelingRun = {
        schema: 1, id, projectId: binding.projectId, baselineId: candidate.id, materialLabel: material.label,
        bindingRevision: binding.revision, root: binding.root, expectedRelationRevision: previous?.revision ?? 0,
        seedSha256: seedRef.sha256, sourceSha256: feature.contentSha256, request: { workspaceId: request.workspaceId, sessionId: request.sessionId, requestKey: request.requestKey },
        feature: { id: feature.id, name: feature.name, requirementId: feature.requirementId, section: posix.basename(feature.path).match(/^\d+(?:\.\d+)*/)?.[0] },
        state: 'queued', stage: 'snapshot', sequence: 1, updatedAt: new Date().toISOString(), artifacts: [], completed: [],
        operation, alignmentInput, requirementsRunId, repairRunId, batchId: batch?.id,
        testModelRunId: testModel?.modelId, testInputSha256: testModel?.inputSha256,
      }
      await this.check(run)
      if (this.stopped || this.runtime !== runtime) throw new ModelProblemError('executor')
      await this.records.put(run)
      const abort = new AbortController()
      const execution = testModel ? this.runTestcases(run, runtime, testModel, abort)
        : operation ? this.runReview(run, runtime, scope, path, feature.path, sourceBytes, chunks, seedPath, previous, abort, reports)
          : this.run(run, runtime, scope, seed, path, feature.path, sourceBytes, chunks, seedPath, previous, abort, repairNotes, reports)
      const done = execution
        .catch(this.report).finally(() => { this.jobs.delete(id); this.kick() })
      this.jobs.set(id, { run, abort, done, agentRepair: batch?.operation === 'repair' || !!reportRunId })
      return id
    })
    // Admission stays successful if another unrelated inspection fails after the run is recorded.
    const snapshot = batch ? { ok: true } : await this.inspect(scope).catch(error => {
      this.report(error)
      return { ok: true }
    })
    return { ...snapshot, acceptedRunId: id }
  }

  private contributions(store: ModelingStore, entries: Pick<ModelPublication['models'][number], 'runId' | 'featureId' | 'sourceSha256' | 'delta'>[]) {
    return Promise.all(entries.map(async entry => ({
      ...entry, delta: relationDeltaSchema.parse(parse(await store.verified(entry.delta))),
    })))
  }

  private async canRebaseAlignment(run: ModelingRun, current: ModelPublication | undefined): Promise<boolean> {
    return !!run.batchId && !!run.review?.passed && !!current && this.alignmentInputsMatch(run, current)
  }

  private async alignmentInputsMatch(run: ModelingRun, current: ModelPublication) {
    if (!run.review || run.operation !== 'alignment' || current.baselineId !== run.baselineId) return false
    const store = this.store(run)
    const reviewed = await store.readRevision(run.review.publication)
    const parent = (publication: ModelPublication) => publication.models.find(item => item.featureId === run.feature.id)
    if (reviewed?.baselineId !== run.baselineId || !parent(reviewed) || JSON.stringify(parent(reviewed)) !== JSON.stringify(parent(current))) return false
    const relations = async (publication: ModelPublication) => featureRelationsHash(relationSeedSchema.parse(parse(await store.verified(publication.relations))), run.feature.name)
    const [before, after] = await Promise.all([relations(reviewed), relations(current)])
    return before === after
  }

  private async applyReview(request: ApplyReview, run: ModelingRun) {
    const operation = request.action === 'apply-relations' ? 'relations' : 'alignment'
    if (run.operation !== operation || run.state !== 'succeeded' || !run.review?.passed || run.deletedAt) {
      throw new ModelProblemError('validation', 'A completed and verified review is required')
    }
    await this.commits.run(run.projectId, async () => {
      const scope = await this.check(run)
      const store = this.store(run)
      const applied = await store.read(run.id)
      if (applied) {
        if (!this.get(run.id).appliedPublication) await this.change(run.id, { appliedPublication: applied.revision })
        return
      }
      const current = await store.read()
      const revision = current?.revision ?? 0
      if (request.publication !== run.review!.publication || revision !== request.publication && !await this.canRebaseAlignment(run, current)) {
        throw new ModelProblemError('conflict', 'The publication changed. Re-run the review on the current version.')
      }
      const { index, seed: seedPath } = await this.readIndex(scope)
      const source = index.functions.find(item => item.id === run.feature.id)
      if (!source || source.contentSha256 !== run.sourceSha256) throw new ModelProblemError('changed')
      const seedRef = this.registered(scope, seedPath)
      if (seedRef.sha256 !== run.seedSha256) throw new ModelProblemError('changed')
      const candidate = this.registered(scope, source.path)
      const base = `workbench-runs/${run.id}`
      const deltaPath = operation === 'relations' ? 'reviewed-relation-delta.json' : 'model/relation_delta.checked.json'
      const delta = run.artifacts.find(item => item.path === `${base}/${deltaPath}`)
      if (!delta || !run.reviewInputs) throw new ModelProblemError('validation')
      const latest = current?.baselineId === run.baselineId ? current : undefined
      const models = latest?.models ?? []
      const entry = { runId: run.id, featureId: run.feature.id, sourceSha256: run.sourceSha256, delta }
      const prior = operation === 'alignment' ? models.filter(model => model.featureId !== run.feature.id) : models
      const reviewedRelations = [...latest?.reviewedRelations ?? [], ...operation === 'relations' ? [entry] : []]
      const checkInputs = async () => {
        await this.check(run)
        await Promise.all([candidate, seedRef, ...run.reviewInputs!, ...run.artifacts, ...latest ? [latest.relations] : []].map(ref => store.verified(ref)))
      }
      await checkInputs()
      const seed = relationSeedSchema.parse(parse(await store.verified(seedRef)))
      const combined = mergeModelRelations(seed, await this.contributions(store,
        [...prior, ...reviewedRelations, ...operation === 'alignment' ? [entry] : []]))
      const path = `${base}/publications/${randomUUID()}/requirement_relations.json`
      const text = JSON.stringify(combined, null, 2) + '\n'
      await writeOwned(run.root, path, text)
      const evidence = new Set(['alignment_result.json', 'alignment_grammar_validation.json', 'alignment_report.md',
        'alignment_changes.md', 'local-repair.json', 'completion_plan.md'].map(name => `${base}/${name}`))
      const updated = operation === 'alignment' ? [...prior, {
        ...entry, relationSha256: featureRelationsHash(combined, run.feature.name), alignmentRunId: run.id,
        artifacts: run.artifacts.filter(item => evidence.has(item.path) || item.path.startsWith(`${base}/model/`) &&
          !item.path.includes('/alignment-proposal-') && !item.path.endsWith('/local-repair-proposal.json') && !item.path.endsWith('/input-map.json') && !item.path.endsWith('/.staging')),
      }] : prior
      const publication = {
        schema: 1 as const, projectId: run.projectId, baselineId: run.baselineId, revision: revision + 1, runId: run.id,
        relations: { path, sha256: sha256(text) }, reviewedRelations, models: updated,
      }
      const success = await store.publish(revision, publication, checkInputs)
      if (!success) throw new ModelProblemError('conflict')
      await this.change(run.id, { appliedPublication: revision + 1 })
    })
  }

  private async runReview(run: ModelingRun, runtime: ModelingRuntime, scope: Scope, sourceRelative: string,
    original: string, sourceBytes: Buffer, chunks: string, seedPath: string, previous: ModelPublication | undefined, abort: AbortController,
    reports?: RepairReports) {
    const store = this.store(run)
    const { signal } = abort
    const base = `workbench-runs/${run.id}`
    const directory = `${base}/model`
    const source = `${base}/input/project/${sourceRelative}`
    const operation = run.operation!
    const latest = previous?.baselineId === run.baselineId ? previous : undefined
    const relationInput = latest?.relations ?? this.registered(scope, seedPath)
    const write = (file: string, data: unknown) => writeOwned(run.root, `${base}/${file}`, JSON.stringify(data, null, 2) + '\n')
    const read = (file: string) => boundedFile(run.root, `${base}/${file}`, this.limits.maxMaterialBytes)
    let timer: ReturnType<typeof setTimeout>
    const startTimer = () => {
      clearTimeout(timer)
      timer = setTimeout(() => abort.abort(new ModelProblemError('timeout', `Review exceeded ${this.config.modelingStageTimeoutMs / 1000} seconds`)),
        this.config.modelingStageTimeoutMs)
    }
    const advance = async (stage: ModelingRun['stage'], from: ModelingRun['stage']) => {
      signal.throwIfAborted()
      await this.check(run)
      await this.change(run.id, record => {
        signal.throwIfAborted()
        startTimer()
        return { state: 'running', stage, completed: [...record.completed, from] }
      })
    }
    let agent: ModelingAgent | undefined
    startTimer()
    try {
      await write('request.json', run)
      const relations = `${base}/input/project/requirement_relations.json`
      const chunksCopy = `${base}/input/project/chunks.json`
      const relationBytes = await store.verified(relationInput)
      const relationContext = relationSeedSchema.parse(parse(relationBytes))
      const chunksRef = this.registered(scope, chunks)
      const { material } = scope
      if (!material) throw new ModelProblemError('unreviewed')
      const inputs: Artifact[] = [
        this.registered(scope, original), chunksRef, relationInput,
        { path: material.original, sha256: material.originalSha256 },
        { path: material.markdown, sha256: material.markdownSha256 },
      ]
      await writeOwned(run.root, source, sourceBytes)
      await writeOwned(run.root, relations, relationBytes)
      await writeOwned(run.root, chunksCopy, await store.verified(chunksRef))
      await writeOwned(run.root, `${directory}/.staging`, 'Review staging directory\n')
      const assets: Record<string, string> = {}
      if (operation === 'alignment') {
        for (const ref of imageReferences(sourceBytes.toString('utf8'))) {
          const reference = decodeURIComponent(ref.split('#')[0]!).replaceAll('\\', '/')
          if (/^\/|:/.test(reference)) throw new ModelProblemError('escape')
          const asset = this.registered(scope, posix.normalize(posix.join(posix.dirname(original), reference)))
          const copy = posix.normalize(posix.join(posix.dirname(source), reference))
          if (!copy.startsWith(`${base}/input/project/`)) throw new ModelProblemError('escape')
          if (Object.values(assets).includes(copy)) continue
          await writeOwned(run.root, copy, await store.verified(asset))
          inputs.push(asset)
          assets[ref] = copy
        }
      }
      const repairReports = await this.stageRepairReports(run, reports)
      await advance(operation, 'snapshot')
      agent = await runtime.open({ run, directory, source, chunks: chunksCopy, relations, sourceRelative, assets,
        allowedReads: [source, relations, ...(operation === 'alignment' ? [chunksCopy] : []), ...Object.values(assets), ...repairReports], signal, repairReports,
        onSession: id => this.change(run.id, { executionSessionId: id }) })
      if (!agent.review) throw new ModelProblemError('executor', 'This runtime cannot run a modeling review')
      const publication = previous?.revision ?? 0
      let outcome: NonNullable<ModelingRun['review']>
      let localBlocker: string | undefined
      let repairScope: AlignmentInput['repairScope']
      let dialogApplicable: boolean | undefined
      if (operation === 'relations') {
        const incident = (item: unknown) => !!item && typeof item === 'object' &&
          (('source' in item && item.source === run.feature.name) || ('target' in item && item.target === run.feature.name))
        const relationContextBrief = JSON.stringify({
          requirements: relationContext.requirements.map(item => item.name),
          external_candidates: relationContext.external_candidates.map(({ id, name, kind, system_name, aliases }) => ({ id, name, kind, system_name, aliases })),
          incident: [...relationContext.relations, ...relationContext.resource_artifact_relations].filter(incident),
        })
        await agent.review(1, { files: [], diagnostics: [], relationContext: relationContextBrief.length < 12_000 ? relationContextBrief : undefined })
        await advance('validate', 'relations')
        const result = reviewRelations(parse(await read('model/relation_delta.json')), relationContext, run.feature.name, sourceBytes.toString('utf8'), original)
        await write('reviewed-relation-delta.json', result.delta)
        await write('relation-review.json', { ...result, source: original })
        const changes = result.findings.filter(item => item.status === 'new').length
        outcome = { passed: changes > 0, changes, issues: result.issues.length, publication, report: `${base}/relation-review.json` }
      } else {
        const selection = run.alignmentInput!
        const parent = this.get(selection.modelRunId)
        const repairSource = run.repairRunId ? this.get(run.repairRunId) : undefined
        const continuation = repairSource?.alignmentInput?.modelRunId === parent.id &&
          repairSource.alignmentInput.revisionId === selection.revisionId &&
          repairSource.artifacts.some(ref => ref.path === `workbench-runs/${repairSource.id}/local-repair.json`) ? repairSource : undefined
        if (continuation) {
          for (const ref of continuation.reviewInputs ?? []) await store.verified(ref)
          run.requirementsRunId = continuation.requirementsRunId
          await this.change(run.id, { requirementsRunId: run.requirementsRunId })
        }
        const files = new ModelEditorStore(continuation ?? parent, store, this.limits.maxMaterialBytes)
        const revision = selection.revisionId && !continuation ? (await files.catalog()).find(item => item.id === selection.revisionId) : undefined
        if (selection.revisionId && !continuation && !revision) throw new ModelProblemError('invalid', 'Saved revision does not exist')
        const originalModels = await files.models(revision)
        inputs.push(...files.files(revision).map(file => file.artifact))
        const copyUpstream = async (file: string, ref: Artifact | undefined) => {
          if (!ref) return
          await writeOwned(run.root, `${directory}/${file}`, await store.verified(ref))
          inputs.push(ref)
        }
        dialogApplicable = parent.dialogApplicable
        const reqRef = files.registered('model/requirements.json')
        if (reports) {
          const snapshots = [...files.files(revision).map(row => ({ name: row.file, ref: row.artifact })),
            { name: 'requirements.json', ref: reqRef }, { name: 'requirement_dsl_map.json', ref: revision?.map ?? files.registered('model/requirement_dsl_map.json') }]
          const manifest = []
          for (const { name, ref } of snapshots) {
            if (!ref) continue
            const path = `${base}/input/repair/baseline/${name}`
            await writeOwned(run.root, path, await store.verified(ref))
            manifest.push({ path, source: ref.path, sha256: ref.sha256 })
          }
          await write('input/repair/manifest.json', manifest)
        }
        let repairedRequirements: Buffer | undefined
        let repairedMap: Buffer | undefined
        if (reports && reqRef && repairSource?.alignmentInput?.modelRunId === parent.id && needsModelingRestart(reports.issues)) {
          try {
            const bytes = await store.verified(reqRef)
            const raw = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''))
            const requirements = requirementsSchema.parse(raw)
            if (requirements.feature_id !== run.feature.id || requirements.source.sha256 !== run.sourceSha256 ||
              requirements.run_id !== run.requirementsRunId) throw new ModelProblemError('changed', 'Requirements identity changed')
            if (dialogApplicable === undefined) {
              const registryRef = files.registered('model/entity_registry.json')
              if (registryRef) {
                const registry = registrySchema.safeParse(optionalJson(await store.verified(registryRef)))
                if (registry.success) dialogApplicable = usesDialog(requirements, registry.data, sourceBytes.toString('utf8'))
              }
            }
            const reportReq = repairSource.artifacts.find(ref => ref.path === `workbench-runs/${repairSource.id}/model/requirements.json`)
            if (reqRef.sha256 !== reportReq?.sha256) throw new ModelProblemError('changed', 'Choose a review of this requirements snapshot')
            const missingKinds = missingDimensions(originalModels, dialogApplicable)
            const checkRevision = (revision: unknown) => localRepair(requirements, sourceBytes.toString('utf8'), reports.issues, missingKinds, async () => revision)
            const requirementText = (result: Awaited<ReturnType<typeof localRepair>>) => {
              if (!result.changes.length) return bytes.toString('utf8')
              const candidate = structuredClone(raw)
              for (const change of result.changes) {
                const row = candidate.requirements.find((item: { requirement_id: string }) => item.requirement_id === change.requirementId)
                for (const key of ['source_location', 'source_text', 'evidence', 'expected_results'] as const) {
                  if (JSON.stringify(change.before[key]) !== JSON.stringify(change.after[key])) row[key] = change.after[key]
                }
              }
              return JSON.stringify({ ...candidate, run_id: run.id }, null, 2)
            }
            const saveRevision = async (revision: unknown) => {
              const verified = await checkRevision(revision)
              const refs = await this.saveCandidate(run, [
                { path: 'requirements.json', text: requirementText(verified) },
                ...verified.additions,
              ])
              await write('candidate-journal/requirements.json', revision)
              return refs.map(ref => ({ ...ref, requirementIds: verified.changes.map(change => change.requirementId), added: verified.additions.map(file => file.path), unresolved: verified.blockers }))
            }
            const legacy = repairSource.artifacts.find(ref => ref.path === `workbench-runs/${repairSource.id}/model/local-repair-proposal.json`)
            let historical: Awaited<ReturnType<typeof localRepair>> | undefined
            const saved = await this.interruptedRevision(run, 'requirements') ?? (legacy && parse(await store.verified(legacy)))
            if (saved) {
              const value = saved
              try { historical = await checkRevision(value) } catch { /* Validate a fresh revision against this snapshot. */ }
            }
            const result = historical ?? await localRepair(requirements, sourceBytes.toString('utf8'), reports.issues,
              missingDimensions(originalModels, dialogApplicable), async (rows, missing) => {
                if (!agent?.proposeLocalRepair) throw new Error('Targeted proposal unavailable')
                if (!missing.length) return agent.proposeLocalRepair(rows, missing, [], reports.notes, saveRevision)
                const repairFiles: string[] = []
                for (const [name, ref] of [
                  ['requirements.json', reqRef], ['entity_registry.json', files.registered('model/entity_registry.json')],
                  ['if-then.md', files.registered('model/if-then.md')], ['input-map.json', revision?.map ?? files.registered('model/requirement_dsl_map.json')],
                ] as const) {
                  if (!ref) continue
                  const path = `${base}/input/repair/${name}`
                  await writeOwned(run.root, path, await store.verified(ref))
                  repairFiles.push(path)
                  inputs.push(ref)
                }
                for (const model of originalModels) {
                  const path = `${base}/input/repair/selected/${model.path}`
                  await writeOwned(run.root, path, model.text)
                  repairFiles.push(path)
                }
                return agent.proposeLocalRepair(rows, missing, repairFiles, reports.notes, saveRevision)
              })
            localBlocker = [...result.blockers, agent.executionIssue].filter(Boolean).join('\n') || undefined
            repairScope = new Map<string, Set<string>>()
            originalModels.push(...result.additions)
            if (result.changes.length) {
              const sourceMap = revision ? revision.map : files.registered('model/requirement_dsl_map.json')
              if (!sourceMap) throw new Error('Missing input mapping')
              const map = JSON.parse((await store.verified(sourceMap)).toString('utf8'))
              if (map.run_id !== requirements.run_id || map.feature_id !== requirements.feature_id || map.source_sha256 !== run.sourceSha256) throw new Error('Input mapping identity changed')
              for (const change of result.changes) {
                const refs = (map as ReturnType<typeof makeMapping>).coverage.find(row => row.requirement_id === change.requirementId)?.artifacts ?? []
                const content = (quote: string) => quote.replace(/(<t[dh])(?:\s+(?:colspan|rowspan)="\d+")+(>)/gi, '$1$2')
                if (JSON.stringify(change.before.expected_results) !== JSON.stringify(change.after.expected_results) ||
                  content(change.before.source_text) !== content(change.after.source_text)) {
                  repairScope.set(change.requirementId, new Set(refs.map(ref => ref.split('#')[0]!)))
                }
              }
              repairedMap = Buffer.from(JSON.stringify({ ...map, run_id: run.id }, null, 2))
              repairedRequirements = Buffer.from(requirementText(result))
              run.requirementsRunId = run.id
              await this.change(run.id, { requirementsRunId: run.id })
            }
            if (result.additions.length) {
              for (const row of requirements.requirements) {
                const paths = repairScope.get(row.requirement_id) ?? new Set<string>()
                result.additions.forEach(model => paths.add(model.path))
                repairScope.set(row.requirement_id, paths)
              }
            }
            await write('local-repair.json', { sourceRun: repairSource.id, changes: result.changes, addedModels: result.additions })
          } catch (error) {
            signal.throwIfAborted()
            localBlocker = message(error)
          }
        }
        if (reports && !repairScope) await write('local-repair.json', { sourceRun: repairSource!.id, changes: [], addedModels: [] })
        if (repairedRequirements && reqRef) {
          await writeOwned(run.root, `${directory}/requirements.json`, repairedRequirements)
          inputs.push(reqRef)
        } else await copyUpstream('requirements.json', reqRef)
        await copyUpstream('entity_registry.json', files.registered('model/entity_registry.json'))
        await copyUpstream('if-then.md', files.registered('model/if-then.md'))
        const mapRef = revision ? revision.map : files.registered('model/requirement_dsl_map.json')
        if (repairedMap && mapRef) {
          await writeOwned(run.root, `${directory}/input-map.json`, repairedMap)
          inputs.push(mapRef)
        } else await copyUpstream('input-map.json', mapRef)
        const receipts: AlignmentInput['receipts'] = []
        if (mapRef) {
          const value = optionalJson(await store.verified(mapRef)) as ReturnType<typeof makeMapping> | undefined
          const originalIndex = new Map(Array.isArray(value?.coverage) ? value.coverage.map(item => [item.requirement_id, item]) : [])
          const initialModels = revision ? await files.models() : originalModels
          if (revision) inputs.push(...files.files().map(file => file.artifact))
          for (const kind of modelKinds) {
            const ref = files.registered(`model/${reportName(kind)}`)
            if (!ref) continue
            inputs.push(ref)
            const raw = optionalJson(await store.verified(ref))
            if (!Array.isArray(raw)) continue
            for (const entry of raw) {
              const row = modelReceipts.element.safeParse(entry)
              if (!row.success) continue
              const prior = originalIndex.get(row.data.requirement_id)
              const before = initialModels.find(file => file.kind === kind && file.path === row.data.file)
              const after = originalModels.find(file => file.kind === kind && file.path === row.data.file)
              if (Array.isArray(prior?.assertions) && prior.assertions.includes(row.data.result) &&
                before && after && unchangedModelReceipt(before, after, row.data)) receipts.push(row.data)
            }
          }
        }
        const currentModel = latest?.models.find(model => model.featureId === run.feature.id)
        const delta = currentModel?.delta ?? files.registered('model/relation_delta.checked.json')
        const checked = delta ? relationDeltaSchema.parse(parse(await store.verified(delta))) : relationDeltaSchema.parse({
          schema_version: '2.0', source_function: run.feature.name, relations: [],
        })
        if (delta) inputs.push(delta)
        for (const name of ['relation_delta.json', 'relation_delta.checked.json']) await write(`model/${name}`, checked)
        outcome = await this.reviewAlignment(run, agent, advance, read, write, {
          original: originalModels, receipts, dialogApplicable, latest, inputs, signal, source: original, localBlocker, repairScope,
        })
      }
      signal.throwIfAborted()
      await this.check(run)
      await Promise.all(inputs.map(ref => store.verified(ref)))
      if (operation === 'alignment' && reports) {
        const saved = optionalJson(await read('local-repair.json').catch(() => Buffer.alloc(0))) as { changes?: unknown[] } | undefined
        outcome.requirementChanges = saved?.changes?.length ?? 0
        const candidate = await collectRunArtifacts(run.root, run.id, this.limits)
        const manifest = parse(await read('input/repair/manifest.json')) as (Artifact & { source: string })[]
        const originalDsl = new Set(manifest.map(ref => `${ref.path.slice(`${base}/input/repair/baseline/`.length)}:${ref.sha256}`))
        outcome.dslChanges = candidate.filter(ref => ref.path.startsWith(`${directory}/`) && ref.path.endsWith('.dsl') && !originalDsl.has(`${ref.path.slice(directory.length + 1)}:${ref.sha256}`)).length
      }
      const artifacts = await collectRunArtifacts(run.root, run.id, this.limits)
      await this.change(run.id, record => {
        signal.throwIfAborted()
        return { state: 'succeeded', stage: 'finished', completed: [...record.completed, 'validate'], artifacts,
          dialogApplicable, reviewInputs: inputs, review: outcome }
      })
    } catch (error) {
      const failure = signal.aborted ? signal.reason : error
      const problem = problemOf(failure, 'validation')
      const cancelled = signal.aborted && problem !== 'timeout'
      await write('failure.json', { passed: false, problem, detail: message(failure) }).catch(this.report)
      const artifacts = await collectRunArtifacts(run.root, run.id, this.limits).catch(() => [])
      const preflight = artifacts.find(item => item.path === `${base}/alignment_preflight.json`)
      const report = preflight ? optionalJson(await store.verified(preflight).catch(() => Buffer.alloc(0))) as { issues?: unknown[] } | undefined : undefined
      await this.change(run.id, { state: cancelled ? 'cancelled' : 'failed', problem: cancelled ? undefined : problem,
        detail: cancelled ? undefined : message(failure), artifacts,
        review: preflight && Array.isArray(report?.issues)
          ? { passed: false, changes: 0, issues: report.issues.length, publication: run.expectedRelationRevision, report: preflight.path } : undefined })
    } finally {
      clearTimeout(timer!)
      await agent?.close().catch(this.report)
    }
  }

  private async interruptedRevision(run: ModelingRun, name: string) {
    if (!run.batchId || !run.repairRunId) return
    const prior = this.records.list().filter(item => item.id !== run.id && item.projectId === run.projectId &&
      item.batchId === run.batchId && item.feature.id === run.feature.id && item.repairRunId === run.repairRunId &&
      item.sourceSha256 === run.sourceSha256 && JSON.stringify(item.alignmentInput) === JSON.stringify(run.alignmentInput) &&
      ['failed', 'interrupted', 'cancelled'].includes(item.state)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    for (const item of prior) {
      const ref = item.artifacts.find(row => row.path === `workbench-runs/${item.id}/candidate-journal/${name}.json`)
      if (ref) return parse(await this.store(run).verified(ref))
    }
  }

  private async saveCandidate(run: ModelingRun, files: { path: string; text: string }[]) {
    const directory = `workbench-runs/${run.id}/candidates/${randomUUID()}`
    const refs = []
    for (const file of files) {
      const path = `${directory}/${file.path}`
      await writeOwned(run.root, path, file.text)
      refs.push({ path, sha256: sha256(file.text) })
    }
    return refs
  }

  private async reviewAlignment(run: ModelingRun, agent: ModelingAgent,
    advance: (stage: ModelingRun['stage'], from: ModelingRun['stage']) => Promise<void>,
    read: (file: string) => Promise<Buffer>, write: (file: string, data: unknown) => Promise<unknown>,
    { original, receipts: inherited, dialogApplicable, latest, inputs, signal, source, localBlocker, repairScope }: AlignmentInput): Promise<NonNullable<ModelingRun['review']>> {
    const base = `workbench-runs/${run.id}`
    const store = this.store(run)
    const upstream: ReviewIssue[] = localBlocker ? [{ message: executionDiagnostic(localBlocker) ? localBlocker : contextBlockerPrefix + localBlocker, blocking: true }] : []
    let requirements: ReturnType<typeof requirementsSchema.parse> | undefined
    let priorRequirementsSha256: string | undefined
    let originalGaps: string[] = []
    try {
      const input = await read('model/requirements.json')
      priorRequirementsSha256 = sha256(input)
      requirements = requirementsSchema.parse(parse(input))
      if (requirements.run_id !== run.requirementsRunId || requirements.feature_id !== run.feature.id || requirements.source.sha256 !== run.sourceSha256) {
        throw new Error('Requirements do not match the source')
      }
      const originalMap = parse(await read('model/input-map.json')) as ReturnType<typeof makeMapping>
      if (originalMap.run_id !== requirements.run_id || originalMap.feature_id !== requirements.feature_id ||
        originalMap.source_sha256 !== run.sourceSha256 || !Array.isArray(originalMap.coverage)) throw new Error('Input mapping identity does not match')
      const coverageIds = new Set(originalMap.coverage.map(item => item.requirement_id))
      if (originalMap.coverage.length !== requirements.requirements.length || requirements.requirements.some(item => !coverageIds.has(item.requirement_id))) {
        throw new Error('Input mapping does not list each atomic requirement exactly once')
      }
      if (repairScope) for (const row of originalMap.coverage) {
        const paths = repairScope.get(row.requirement_id) ?? new Set<string>()
        for (const model of original) {
          if ((row.status === 'missing' || row.status === 'partial') &&
            (row.artifacts.some(ref => ref.split('#')[0] === model.path) || model.text.includes(row.requirement_id))) paths.add(model.path)
        }
        repairScope.set(row.requirement_id, paths)
      }
      originalGaps = originalMap.coverage.filter(row => row.status === 'partial' || row.status === 'missing')
        .map(row => `${row.requirement_id} · ${Array.isArray(row.uncovered_assertions) ? row.uncovered_assertions.join(' / ') : 'coverage needs review'}`)
      await agent.validateRequirements(false)
    } catch (error) {
      signal.throwIfAborted()
      const diagnostic = contextBlockerPrefix + message(error)
      const map = optionalJson(await read('model/input-map.json').catch(() => Buffer.alloc(0))) as ReturnType<typeof makeMapping> | undefined
      const localized = contextIssues(diagnostic, requirements, map?.coverage)
      upstream.push(...localized.map(row => row.requirementId ? row : { message: diagnostic, blocking: true }))
    }
    for (const kind of modelKinds.filter(item => item !== 'DialogMap' || dialogApplicable)) {
      if (!original.some(model => model.kind === kind)) upstream.push({ message: `Required DSL missing: ${kind}`, blocking: true })
    }
    if (dialogApplicable === undefined) upstream.push({ message: 'The source run did not establish DialogMap applicability', blocking: true })
    const checkSyntax = async (snapshot: string, models: ModelSource[]) => {
      const checks: { file: string; kind: ModelKind; passed: boolean; detail?: string; line?: number; column?: number }[] = []
      for (const model of models) {
        signal.throwIfAborted()
        const path = `${base}/${snapshot}/${model.path}`
        if (snapshot !== 'model') await writeOwned(run.root, path, model.text)
        try {
          await agent.validateSyntax([{ ...model, path: await confined(run.root, path) }])
          checks.push({ file: model.path, kind: model.kind, passed: true })
        } catch (error) {
          signal.throwIfAborted()
          checks.push({ file: model.path, kind: model.kind, passed: false, ...syntaxDiagnostic(error) })
        }
      }
      return checks
    }
    const peers: { path: string; text: string }[] = []
    if (original.some(model => model.kind === 'Statechart')) {
      for (const model of latest?.models ?? []) {
        if (model.featureId === run.feature.id) continue
        for (const artifact of model.artifacts.filter(item => /\/model\/Statecharts\/[^/]+\.dsl$/.test(item.path))) {
          peers.push({ path: artifact.path, text: (await store.verified(artifact)).toString('utf8') })
          inputs.push(artifact)
        }
      }
    }
    let models = original
    let snapshot = 'input/selected'
    let grammar = await checkSyntax(snapshot, models)
    const originalGrammar = grammar
    if (repairScope && requirements) for (const check of grammar.filter(row => !row.passed)) {
      const model = original.find(row => row.path === check.file)
      for (const row of requirements.requirements) if (model?.text.includes(row.requirement_id)) repairScope.get(row.requirement_id)?.add(check.file)
    }
    const sourceLocations = Object.fromEntries(requirements?.requirements.map(item => [item.requirement_id, item.source_location]) ?? [])
    await write('alignment_preflight.json', {
      source, sourceLocations, passed: false, issues: [...upstream, ...grammar.filter(result => !result.passed).map(result => ({
        file: result.file, line: result.line, message: result.detail ?? 'DSL syntax failed', blocking: true,
      }))],
    })
    let map = requirements ? makeMapping(requirements, models, {}) : undefined
    let finalReceipts: ReturnType<typeof modelReceipts.parse> = []
    let executionFailure: string | undefined = localBlocker && executionDiagnostic(localBlocker) ? localBlocker : undefined
    let issues = [...upstream]
    const changes: (ReturnType<typeof alignmentChanges>['changes'][number] & { round: number; rolledBack: boolean })[] = []
    let diagnostics = [...grammar.flatMap(result => result.passed ? [] : [`${result.file}: ${result.detail}`]), ...originalGaps].slice(0, 40)
    if (requirements && !upstream.length && grammar.some(result => !result.passed && result.kind === 'Statechart')) {
      const repaired = statechartGrammarRepairs(original, requirements, repairScope)
      if (repaired.changes.length) {
        const corrected = 'input/grammar-repairs'
        const results = await checkSyntax(corrected, repaired.models)
        const rolledBack = results.some(result => !result.passed)
        changes.push(...repaired.changes.map(change => ({ ...change, round: 1, rolledBack })))
        if (!rolledBack) {
          snapshot = corrected
          models = repaired.models
          grammar = results
          diagnostics = ['Host normalized Statechart ActionItem field separators and strictly rechecked the full directory.', ...originalGaps].slice(0, 40)
        }
      }
    }
    if (requirements && !upstream.length) for (let round = 1; round <= 3; round++) {
      const filePaths = models.map(file => `${base}/${snapshot}/${file.path}`)
      const contextPaths = ['requirements.json', 'input-map.json', 'entity_registry.json', 'if-then.md']
      const context = run.alignmentInput ? new ModelEditorStore(this.get(run.alignmentInput.modelRunId), store, this.limits.maxMaterialBytes) : undefined
      const available = contextPaths.filter(file => file === 'input-map.json' || context?.registered(`model/${file}`))
      const scopeNote = repairScope ? [`优先检查以下需求与文件。原文支持时可修改本功能快照中的其他 DSL：${JSON.stringify([...repairScope].filter(([, paths]) => paths.size).map(([id, paths]) => [id, [...paths]]))}`] : []
      const checkedRequirements = requirements
      try {
        const recovered = await this.interruptedRevision(run, `dsl-${round}`)
        if (recovered) await write(`model/alignment-proposal-${round}.json`, recovered)
        else await agent.review!(round, { files: [...filePaths, ...available.map(file => `${base}/model/${file}`)], diagnostics: [...scopeNote, ...diagnostics],
          apply: run.repairRunId ? async value => {
            const revised = alignmentChanges(value, models, checkedRequirements, 'repair')
            const files = revised.models.filter(model => models.find(row => row.path === model.path)?.text !== model.text)
            const refs = await this.saveCandidate(run, files)
            const journal = `candidate-journal/dsl-${round}.json`
            await write(journal, value)
            if (!refs.length && revised.issues.length) {
              return [{ path: `${base}/${journal}`, sha256: sha256(await read(journal)), changes: [], issues: revised.issues }]
            }
            return refs.map(ref => ({ ...ref, changes: revised.changes.filter(row => ref.path.endsWith('/' + row.file)), issues: revised.issues }))
          } : undefined })
      } catch (error) {
        signal.throwIfAborted()
        if (!run.repairRunId) throw error
        executionFailure = message(error)
        issues = [...issues, { message: executionFailure, blocking: true }]
        break
      }
      let candidate: ReturnType<typeof alignmentChanges>
      try {
        candidate = alignmentChanges(parse(await read(`model/alignment-proposal-${round}.json`)), models, requirements, run.repairRunId ? 'repair' : 'review')
      } catch (error) {
        signal.throwIfAborted()
        diagnostics = [`Invalid alignment proposal: ${message(error)}`]
        issues = [...upstream, { message: diagnostics[0]!, blocking: true }]
        continue
      }
      const next = `rounds/${round}`
      const results = await checkSyntax(next, candidate.models)
      const syntaxIssues = results.filter(result => !result.passed)
      const rolledBack = !run.repairRunId && syntaxIssues.length > 0
      changes.push(...candidate.changes.map(change => ({ ...change, round, rolledBack })))
      issues = [...upstream, ...candidate.issues, ...agent.executionIssue ? [{ message: agent.executionIssue, blocking: true }] : []]
      issues.push(...syntaxIssues.map(result => ({
        message: result.detail ?? 'DSL syntax failed', file: result.file, line: result.line, blocking: true,
      })))
      if (!rolledBack) {
        models = candidate.models
        grammar = results
        snapshot = next
      }
      try { unifiedChecks(models) }
      catch (error) { issues.push({ message: message(error), blocking: true }) }
      for (const model of models.filter(file => file.kind === 'Statechart')) {
        const normalized = (text: string) => text.replace(/^\s*\/\/.*$/gm, '').replace(/\s+/g, ' ').trim()
        const duplicate = peers.find(peer => normalized(peer.text) === normalized(model.text))
        if (duplicate) issues.push({ message: `Statechart is already modeled in ${duplicate.path}`, file: model.path, blocking: true })
      }
      const assertions = modelReceipts.safeParse(candidate.assertions)
      if (!assertions.success) issues.push({ message: 'Invalid assertion evidence', blocking: true })
      const receipts = (assertions.data ?? []).filter(row => {
        if (models.some(model => model.path === row.file)) return true
        issues.push({ requirementId: row.requirement_id, message: `Assertion references an unregistered file: ${row.file}`, blocking: true })
        return false
      })
      for (const row of inherited) {
        const before = original.find(model => model.path === row.file)
        const after = models.find(model => model.path === row.file)
        if (before && after && unchangedModelReceipt(before, after, row)) receipts.push(row)
      }
      map = makeMapping(requirements, models, Object.fromEntries(modelKinds.map(kind => [
        kind, receipts.filter(row => models.some(model => model.kind === kind && model.path === row.file)),
      ])), (_kind, error, requirementId) => issues.push({ message: message(error), requirementId, blocking: true }))
      finalReceipts = receipts
      for (const row of map.coverage) if (row.status === 'partial' || row.status === 'missing') {
        issues.push({ requirementId: row.requirement_id, message: `Uncovered: ${row.uncovered_assertions.join(' / ')}`, blocking: true })
      }
      if (repairScope) for (const row of map.coverage) {
        if (row.status !== 'missing' && row.status !== 'partial') continue
        const paths = repairScope.get(row.requirement_id) ?? new Set<string>()
        for (const model of models) if (model.text.includes(row.requirement_id) || row.artifacts.some(ref => ref.split('#')[0] === model.path)) paths.add(model.path)
        repairScope.set(row.requirement_id, paths)
      }
      diagnostics = issues.filter(item => item.blocking).map(item => [item.file, item.requirementId, item.message].filter(Boolean).join(' · ')).slice(0, 30)
      if (agent.executionIssue || !diagnostics.length || !run.repairRunId && !candidate.changes.length && round > 1) break
    }
    if (agent.executionIssue || executionFailure) {
      await write('execution-issue.json', { message: agent.executionIssue ?? executionFailure, retryable: true })
      if (requirements && !finalReceipts.length) {
        finalReceipts = inherited.filter(row => models.some(model => model.path === row.file &&
          original.some(before => before.path === row.file && unchangedModelReceipt(before, model, row))))
        map = makeMapping(requirements, models, Object.fromEntries(modelKinds.map(kind => [kind,
          finalReceipts.filter(row => models.some(model => model.kind === kind && model.path === row.file))])), (_kind, error, requirementId) =>
          issues.push({ requirementId, message: message(error), blocking: true }))
        for (const row of map.coverage.filter(row => row.status === 'partial' || row.status === 'missing')) {
          if (!issues.some(issue => issue.requirementId === row.requirement_id && issue.message.startsWith('Uncovered:'))) {
            issues.push({ requirementId: row.requirement_id, message: `Uncovered: ${row.uncovered_assertions.join(' / ')}`, blocking: true })
          }
        }
      }
    }
    await advance('validate', 'alignment')
    for (const model of models) await writeOwned(run.root, `${base}/model/${model.path}`, model.text)
    grammar = await checkSyntax('model', models)
    const requirementsSha256 = priorRequirementsSha256 ? sha256(await read('model/requirements.json')) : undefined
    if (requirementsSha256 !== priorRequirementsSha256) throw new ModelProblemError('changed', 'The requirements snapshot changed during alignment')
    if (map) {
      await write('model/requirement_dsl_map.json', map)
      if (!upstream.length && !issues.some(issue => issue.blocking)) {
        try { await agent.validateRequirements(true) }
        catch (error) {
          signal.throwIfAborted()
          issues.push({ message: `DSL coverage contract: ${message(error)}`, blocking: true })
        }
      }
    }
    const checkedGrammars = new Set(agent.grammarEvidence?.grammars.map(item => item.kind))
    const grammarPassed = modelKinds.every(kind => checkedGrammars.has(kind)) && grammar.length > 0 && grammar.every(result => result.passed)
    for (const result of grammar.filter(item => !item.passed)) {
      if (issues.some(issue => issue.blocking && issue.file === result.file)) continue
      issues.push({ file: result.file, line: result.line, message: result.detail ?? 'DSL syntax failed', blocking: true })
    }
    if (!modelKinds.every(kind => checkedGrammars.has(kind))) issues.push({ message: 'Strict grammar provenance is incomplete', blocking: true })
    const passed = grammarPassed && !!map && !issues.some(issue => issue.blocking) &&
      map.coverage.every(row => row.status !== 'partial' && row.status !== 'missing' && !row.uncovered_assertions.length)
    const details = issues.map(item => {
      const affected = map?.coverage.find(row => row.requirement_id === item.requirementId)?.artifacts ?? []
      const missingKind = item.message.startsWith('Required DSL missing: ') && item.message.slice('Required DSL missing: '.length)
      const category = item.message === executionFailure || executionDiagnostic(item.message) ? 'execution' : missingKind ? 'missing-model' : item.message.startsWith('Uncovered:') ? 'coverage' :
        item.message.startsWith(contextBlockerPrefix) ? 'context' : item.file ? 'dsl' : 'validation'
      return { category, affectedModels: item.file ? [item.file] : missingKind ? [missingKind] : affected, ...item }
    })
    const aligned = { ...map, stage: 'alignment', passed, source, issues: details, changes, sourceLocations }
    if (passed || run.repairRunId) for (const kind of modelKinds) {
      await write(`model/${reportName(kind)}`, finalReceipts.filter(row => models.some(model => model.kind === kind && model.path === row.file)))
    }
    await write('alignment_result.json', aligned)
    await write('alignment_grammar_validation.json', { strict: true, backend: 'textX', ...agent.grammarEvidence,
      passed: grammarPassed, sourceSha256: run.sourceSha256, requirementsSha256,
      requirementsUnchanged: !!requirementsSha256 && requirementsSha256 === priorRequirementsSha256,
      before: originalGrammar, results: grammar.map(result => ({
        ...result, sha256: sha256(models.find(model => model.path === result.file)!.text),
      })) })
    const markdown = (path: string, lines: string[]) => writeOwned(run.root, `${base}/${path}`, lines.join('\n') + '\n')
    await markdown('alignment_report.md', ['# DSL 对齐复验', '', passed ? '通过，等待采用。' : '仍有复验阻塞。', '',
      ...issues.map(item => `- ${[item.requirementId, item.file, item.message].filter(Boolean).join(' · ')}`)])
    await markdown('completion_plan.md', ['# 待处理事项', '', ...issues.filter(item => item.blocking)
      .map(item => `- ${[item.requirementId, item.file, item.message].filter(Boolean).join(' · ')}`)])
    await markdown('alignment_changes.md', ['# 修订记录', '', ...changes.flatMap(item => [
      `## ${item.file}:${item.line} · ${item.requirementId} · ${item.rolledBack ? '已回滚' : '候选'}`,
      '', item.quote, '', '修改前', '\n~~~text', item.before, '~~~', '修改后', '\n~~~text', item.after, '~~~', '',
    ]), ...changes.length ? [] : ['本次复验未写入 DSL 修订。']])
    return { passed, publication: run.expectedRelationRevision, report: `${base}/alignment_result.json`,
      changes: changes.filter(item => !item.rolledBack).length, issues: issues.filter(item => item.blocking).length }
  }

  private async run(run: ModelingRun, runtime: ModelingRuntime, scope: Scope, seed: RelationSeed, sourceRelative: string,
    original: string, sourceBytes: Buffer, chunks: string, seedPath: string, previous: ModelPublication | undefined, abort: AbortController,
    repairNotes?: string[], priorRepair?: RepairReports): Promise<void> {
    const { signal } = abort
    const base = `workbench-runs/${run.id}`
    const directory = `${base}/model`
    const source = `${base}/input/project/${sourceRelative}`
    const sourceText = sourceBytes.toString('utf8')
    const active = previous?.baselineId === run.baselineId ? previous : undefined
    const store = this.store(scope.binding)
    const write = (path: string, value: unknown) => writeOwned(run.root, `${base}/${path}`, JSON.stringify(value, null, 2) + '\n')
    const read = (file: string) => boundedFile(run.root, `${directory}/${file}`, this.limits.maxMaterialBytes)
    let timer: ReturnType<typeof setTimeout> | undefined
    const startStageTimer = (stage: ModelingRun['stage']) => {
      clearTimeout(timer)
      const limit = this.config.modelingStageTimeoutMs
      timer = setTimeout(() => abort.abort(new ModelProblemError('timeout', `Modeling stage ${stage} exceeded ${limit / 1000} seconds`)), limit)
    }
    const advance = async (stage: ModelingRun['stage'], completed?: ModelingRun['stage']) => {
      signal.throwIfAborted()
      await this.check(run)
      await this.change(run.id, current => {
        signal.throwIfAborted()
        startStageTimer(stage)
        return { state: 'running', stage, completed: completed ? [...current.completed, completed] : current.completed }
      })
      signal.throwIfAborted()
    }
    let agent: ModelingAgent | undefined
    let published = false
    try {
      startStageTimer('snapshot')
      const chunksCopy = `${base}/input/project/chunks.json`
      const relations = `${base}/input/project/requirement_relations.json`
      await write('request.json', run)
      await writeOwned(run.root, source, sourceBytes)
      await writeOwned(run.root, chunksCopy, await store.verified(this.registered(scope, chunks)))
      const relationsBytes = await store.verified(active?.relations ?? this.registered(scope, seedPath))
      await writeOwned(run.root, relations, relationsBytes)
      const assets: Record<string, string> = {}
      for (const ref of imageReferences(sourceText)) {
        const reference = decodeURIComponent(ref.split('#')[0]!).replaceAll('\\', '/')
        if (/^\/|:/.test(reference)) throw new ModelProblemError('escape')
        const absolute = posix.normalize(posix.join(posix.dirname(original), reference))
        const relative = posix.normalize(posix.join(posix.dirname(source), reference))
        if (!relative.startsWith(`${base}/input/project/`)) throw new ModelProblemError('escape')
        if (Object.values(assets).includes(relative)) { assets[ref] = relative; continue }
        await writeOwned(run.root, relative, await store.verified(this.registered(scope, absolute)))
        assets[ref] = relative
      }
      await writeOwned(run.root, `${directory}/.staging`, 'Modeling staging directory\n')
      const repairReports = await this.stageRepairReports(run, priorRepair)
      await advance('parse', 'snapshot')
      agent = await runtime.open({ run, directory, source, chunks: chunksCopy, relations, sourceRelative, assets,
        allowedReads: [source, chunksCopy, relations, ...Object.values(assets), ...repairReports], signal, repairNotes, repairReports,
        onSession: id => this.change(run.id, { executionSessionId: id }) })
      const execution = agent
      const issues: { stage: ModelingRun['stage']; path: string; detail: string }[] = []
      // Validation is advisory. Execution, cancellation and project integrity failures still stop the run.
      const inspect = async <T>(stage: ModelingRun['stage'], path: string, validate: () => Promise<T>): Promise<T | undefined> => {
        try { return await validate() }
        catch (error) {
          signal.throwIfAborted()
          if (error instanceof ExternalIdentityConflict || problemOf(error, 'validation') !== 'validation'
            || (error instanceof Error && 'code' in error && ['EACCES', 'EPERM', 'EIO', 'ENOSPC'].includes(String(error.code)))) throw error
          await this.check(run)
          issues.push({ stage, path, detail: message(error) })
          return undefined
        }
      }
      const recordChecks = async (stage: ModelingRun['stage']) => {
        const stageIssues = issues.filter(issue => issue.stage === stage)
        await write(`checks/${stage}-artifacts-1.json`, { passed: stageIssues.length === 0, policy: 'continue', issues: stageIssues })
        await this.change(run.id, { validationIssues: issues.length })
      }
      const relationContext = relationSeedSchema.parse(parse(relationsBytes))
      await execution.execute('parse')
      const inputs = await Promise.all(parseOutputs.map(file => inspect('parse', file, () => read(file))))
      const requirements = inputs[0] && await inspect('parse', 'requirements.json', async () => {
        const value = requirementsSchema.parse(parse(inputs[0]!))
        const sourceAbsolute = await confined(run.root, source)
        if (value.run_id !== run.id || value.feature_id !== run.feature.id || value.source.sha256 !== run.sourceSha256
          || value.source.path.replaceAll('\\', '/') !== sourceAbsolute.replaceAll('\\', '/')) {
          throw new Error('Invalid requirements source or identity')
        }
        return value
      })
      const registry = inputs[1] && await inspect('parse', 'entity_registry.json', async () => registrySchema.parse(parse(inputs[1]!)))
      if (inputs[0]) await inspect('parse', 'requirements.json', () => execution.validateRequirements(false))
      if (inputs[1]) await inspect('parse', 'entity_registry.json', () => execution.validateEntityRegistry())
      if (inputs[2] && requirements) await inspect('parse', 'if-then.md', async () => validateIfThen(inputs[2]!.toString('utf8'), requirements))
      const checked = inputs[3] && await inspect('parse', 'relation_delta.json', async () =>
        checkedDelta(parse(inputs[3]!), relationContext, run.feature.name, sourceText, original))
      const previousModel = active?.models.find(model => model.featureId === run.feature.id)
      let delta = checked
      if (!delta) {
        const retained = previousModel ? relationDeltaSchema.parse(parse(await store.verified(previousModel.delta)))
          : relationDeltaSchema.parse({ schema_version: '2.0', source_function: run.feature.name, relations: [] })
        delta = { ...retained, consistency_issues: [...retained.consistency_issues,
          { issue: 'Relation delta did not pass validation; retained the previous contribution or applied no new relations',
            source_run_id: previousModel?.runId ?? null }] }
      }
      await recordChecks('parse')
      const dialogApplicable = usesDialog(requirements, registry, sourceText)
      await this.change(run.id, { dialogApplicable })
      const reports: Parameters<typeof makeMapping>[2] = {}
      const models: ModelSource[] = []
      let completed: ModelingRun['stage'] = 'parse'
      for (const kind of modelKinds) {
        if (kind === 'DialogMap' && !dialogApplicable) continue
        await advance(kind, completed)
        await execution.execute(kind)
        const location = modelingDirectories[kind]
        const names = await inspect(kind, location, async () => {
          const names = kind === 'Environment' ? [location]
            : (await readdir(await confined(run.root, `${directory}/${location}`))).filter(name => name.endsWith('.dsl')).sort().map(name => `${location}/${name}`)
          if (!names.length) throw new ModelProblemError('validation', `No ${kind} DSL produced`)
          return names
        })
        const files = (await Promise.all((names ?? []).map(path => inspect(kind, path, async () =>
          ({ kind, path, text: (await read(path)).toString('utf8') }))))).filter((file): file is ModelSource => file !== undefined)
        const receipt = await inspect(kind, reportName(kind), async () => parse(await read(reportName(kind))))
        const syntaxValid = files.length && await inspect(kind, location, async () => {
          await execution.validateSyntax(files)
          return true
        })
        models.push(...files)
        if (receipt !== undefined && syntaxValid) reports[kind] = receipt
        await recordChecks(kind)
        completed = kind
      }
      await advance('validate', completed)
      const unchanged = await Promise.all(parseOutputs.map(async (file, index) => !inputs[index] || sha256(await read(file)) === sha256(inputs[index]!)))
      if (unchanged.includes(false)) throw new ModelProblemError('changed', 'Parsing output changed during DSL generation')
      await inspect('validate', 'model/*.dsl', async () => unifiedChecks(models))
      const mapping = requirements ? makeMapping(requirements, models, reports, (kind, error) => {
        issues.push({ stage: 'validate', path: reportName(kind), detail: message(error) })
      }) : { schema_version: '1.0', run_id: run.id, feature_id: run.feature.id, stage: 'dsl', source_sha256: run.sourceSha256, coverage: [] }
      const gaps = mapping.coverage.filter(item => item.status === 'partial' || item.status === 'missing')
      await write('model/requirement_dsl_map.json', mapping)
      await inspect('validate', 'requirement_dsl_map.json', () => execution.validateRequirements(true))
      await recordChecks('validate')
      await agent.close()
      agent = undefined
      await write('model/relation_delta.checked.json', delta)
      await write('validation.json', { passed: issues.length === 0, policy: 'continue', issues, scope: 'dsl', parser: 'textX', dialogApplicable,
        files: models.map(({ kind, path, text }) => ({ kind, path, sha256: sha256(text) })),
        mappingAvailable: !!requirements, incomplete: gaps })
      await this.change(run.id, { gaps: gaps.length, relationIssues: delta.consistency_issues.length })
      await advance('publish', 'validate')
      const artifacts = await this.publishModel(run, seed, original, seedPath, delta, signal)
      published = true
      clearTimeout(timer)
      await this.change(run.id, current => ({ state: 'succeeded', stage: 'finished', artifacts, completed: [...current.completed, 'publish'] }))
    } catch (error) {
      clearTimeout(timer)
      if (agent) await agent.close().catch(this.report)
      if (published) { this.report(error); await this.reconcile(this.get(run.id), false); return }
      const failure = signal.aborted ? signal.reason : error
      const cancelled = signal.aborted && !(failure instanceof ModelProblemError && failure.code === 'timeout')
      const problem = problemOf(failure, 'validation')
      await write('failure.json', { passed: false, stage: this.get(run.id).stage, problem, detail: message(failure) }).catch(this.report)
      const artifacts = await collectRunArtifacts(run.root, run.id, this.limits).catch(() => [])
      await this.change(run.id, { state: cancelled ? 'cancelled' : 'failed', problem: cancelled ? undefined : problem,
        detail: cancelled ? undefined : message(failure), artifacts })
    } finally {
      clearTimeout(timer)
    }
  }

  private async reconnectRecovery(run: ModelingRun) {
    if (!run.batchId || !run.recoveredFrom || run.state !== 'succeeded') return
    const batch = this.batches?.list().find(row => row.id === run.batchId)
    const item = batch?.items.find(row => row.featureId === run.feature.id)
    if (!item || item.runId !== run.recoveredFrom || item.state !== 'failed') return
    await this.updateBatchItem(run.batchId, run.feature.id, { key: run.request.requestKey, state: 'running',
      runId: run.id, step: 'dsl', detail: undefined, reportRunId: undefined })
    this.kick()
  }

  private async recoverPublication(request: Extract<ModelingCommand, { action: 'recover-publication' | 'preview-recovery' }>,
    failed: ModelingRun, scope: Scope): Promise<ModelingResult> {
    this.checkRepairScope(failed, scope, failed.feature.id)
    if (failed.operation || failed.recoveredFrom || failed.state !== 'failed' || failed.stage !== 'publish' ||
      !failed.completed.includes('validate') || failed.deletedAt) throw new ModelProblemError('invalid', 'Choose a modeling run that failed during publication')
    const store = this.store(failed)
    const base = `workbench-runs/${failed.id}/`
    const get = (path: string) => {
      const ref = failed.artifacts.find(row => row.path === base + path)
      if (!ref) throw new ModelProblemError('changed', `Missing registered recovery artifact: ${path}`)
      return store.verified(ref)
    }
    const snapshot = relationSeedSchema.parse(parse(await get('input/project/requirement_relations.json')))
    const delta = relationDeltaSchema.parse(parse(await get('model/relation_delta.checked.json')))
    const differences = externalIdentityDifferences(delta, snapshot)
    if (request.action === 'preview-recovery') {
      const { seed } = await this.readIndex(scope)
      await this.publicationBase(failed, relationSeedSchema.parse(parse(await store.verified(this.registered(scope, seed)))), delta)
      for (const ref of failed.artifacts) await store.verified(ref)
      return { ok: true, recovery: differences }
    }
    const records = this.records.list().filter(row => row.projectId === failed.projectId)
    const existing = records.find(row => row.recoveredFrom === failed.id && row.state === 'succeeded') ??
      records.find(row => row.request.requestKey === request.requestKey && row.state !== 'interrupted')
    if (existing) {
      if (existing.recoveredFrom !== failed.id) throw new ModelProblemError('conflict')
      if (existing.state !== 'succeeded') throw new ModelProblemError('conflict', existing.detail ?? 'Recovery is unfinished')
      await this.reconnectRecovery(existing)
      return { ...await this.inspect(scope), acceptedRunId: existing.id }
    }
    for (const interrupted of records.filter(row => row.recoveredFrom === failed.id && row.state === 'interrupted')) {
      await this.reconcile(interrupted, true)
      const recovered = this.get(interrupted.id)
      if (recovered.state === 'succeeded') {
        await this.reconnectRecovery(recovered)
        return { ...await this.inspect(scope), acceptedRunId: recovered.id }
      }
    }
    const batch = this.batches?.list().find(row => row.id === failed.batchId)
    if (failed.batchId && !batch?.items.some(item => item.featureId === failed.feature.id && item.runId === failed.id && item.state === 'failed')) {
      throw new ModelProblemError('changed', 'The batch has moved to another attempt')
    }
    if (this.featureReserved(failed.projectId, failed.feature.id, failed.batchId) ||
      this.records.list().some(row => row.projectId === failed.projectId && row.feature.id === failed.feature.id &&
        modelRunUnsettled(row.state) && !(row.recoveredFrom === failed.id && row.state === 'interrupted'))) throw new ModelProblemError('unsettled')
    const { index, seed } = await this.readIndex(scope)
    const feature = index.functions.find(row => row.id === failed.feature.id)
    if (!feature || feature.contentSha256 !== failed.sourceSha256) throw new ModelProblemError('changed', 'Feature source changed')
    const corrected = registeredDelta(delta, snapshot, request.acceptIdentities)
    const previous = await store.readRevision(failed.expectedRelationRevision)
    const seedRef = this.registered(scope, seed)
    const originalRelations = await store.verified(previous?.baselineId === failed.baselineId ? previous.relations : seedRef)
    if (sha256(originalRelations) !== sha256(await get('input/project/requirement_relations.json'))) throw new ModelProblemError('changed', 'Relation snapshot changed')
    await get('validation.json')
    await get('model/requirements.json')
    await get('model/requirement_dsl_map.json')
    const run: ModelingRun = { ...failed, id: randomUUID(), recoveredFrom: failed.id, requirementsRunId: failed.requirementsRunId ?? failed.id,
      request: { sessionId: request.sessionId, workspaceId: request.workspaceId, requestKey: request.requestKey },
      state: 'running', stage: 'publish', artifacts: [], sequence: 1, updatedAt: new Date().toISOString(),
      executionSessionId: undefined, detail: undefined, problem: undefined }
    const target = `workbench-runs/${run.id}/`
    await this.records.put(run)
    try {
      for (const ref of failed.artifacts) {
        if (!ref.path.startsWith(base)) throw new ModelProblemError('identity')
        const bytes = await store.verified(ref)
        const path = ref.path.slice(base.length)
        if (/^(model\/|input\/|checks\/|validators\/|validation\.json$)/.test(path) && path !== 'model/relation_delta.checked.json') {
          await writeOwned(run.root, target + path, bytes)
        }
      }
      await writeOwned(run.root, target + 'request.json', JSON.stringify(run, null, 2))
      await writeOwned(run.root, target + 'model/relation_delta.checked.json', JSON.stringify(corrected, null, 2))
      await writeOwned(run.root, target + 'recovery.json', JSON.stringify({ sourceRun: failed.id, acceptedIdentities: request.acceptIdentities, differences }, null, 2))
      const artifacts = await this.publishModel(run, relationSeedSchema.parse(parse(await store.verified(seedRef))), feature.path, seed, corrected)
      await this.change(run.id, { state: 'succeeded', stage: 'finished', completed: [...run.completed, 'publish'], artifacts })
    } catch (error) {
      if (await store.read(run.id)) await this.reconcile(run, false)
      else {
        await this.change(run.id, { state: 'failed', detail: message(error), problem: problemOf(error, 'validation') })
        throw error
      }
    }
    await this.reconnectRecovery(this.get(run.id))
    return { ...await this.inspect(scope), acceptedRunId: run.id }
  }

  private async publicationBase(run: ModelingRun, seed: RelationSeed, delta: RelationDelta) {
    const store = this.store(run)
    const previous = await store.readRevision(run.expectedRelationRevision)
    const current = await store.read()
    const inputRelations = async (pub?: ModelPublication) => pub?.baselineId === run.baselineId
      ? relationSeedSchema.parse(parse(await store.verified(pub.relations))) : seed
    const latest = await inputRelations(current)
    if (!samePublication(previous, current)) {
      const writer = this.records.list().find(row => row.id === current?.runId)
      if (!current || current.baselineId !== run.baselineId || writer?.projectId !== run.projectId ||
        writer.root !== run.root) throw new ModelProblemError('conflict', 'Unrecognized project publication')
      const model = (pub?: ModelPublication) => pub?.baselineId === run.baselineId
        ? pub.models.find(row => row.featureId === run.feature.id) : undefined
      if (JSON.stringify(model(previous)) !== JSON.stringify(model(current))) throw new ModelProblemError('conflict', 'Selected feature model or revision changed')
      const before = await inputRelations(previous)
      if (featureRelationsHash(before, run.feature.name) !== featureRelationsHash(latest, run.feature.name)) {
        throw new ModelProblemError('conflict', 'Relations used by this feature changed')
      }
      const ids = new Set([...delta.external_candidates.map(row => row.id), ...delta.relations.map(row => row.target),
        ...delta.resource_artifact_relations.map(row => row.target)])
      for (const id of ids) {
        const identity = (snapshot: RelationSeed) => externalIdentity(snapshot.external_candidates.find(row => row.id === id))
        if (JSON.stringify(identity(before)) !== JSON.stringify(identity(latest))) throw new ModelProblemError('conflict', `Referenced external identity changed: ${id}`)
      }
    }
    return current
  }

  private async publishModel(run: ModelingRun, seed: RelationSeed, original: string, seedPath: string,
    delta: RelationDelta, signal?: AbortSignal) {
    const store = this.store(run)
    const base = `workbench-runs/${run.id}`
    return this.commits.run(run.projectId, async () => {
      await this.check(run)
      signal?.throwIfAborted()
      const current = await this.publicationBase(run, seed, delta)
      const active = current?.baselineId === run.baselineId ? current : undefined
      const prior = active?.models.filter(row => row.featureId !== run.feature.id) ?? []
      const contributions = await this.contributions(store, [...prior, ...active?.reviewedRelations ?? []])
      const combined = mergeModelRelations(seed, [...contributions, { featureId: run.feature.id, runId: run.id, sourceSha256: run.sourceSha256, delta }])
      await writeOwned(run.root, `${base}/requirement_relations.json`, JSON.stringify(combined, null, 2) + '\n')
      const artifacts = await collectRunArtifacts(run.root, run.id, this.limits)
      const artifact = (path: string) => artifacts.find(ref => ref.path === `${base}/${path}`)!
      const revision = current?.revision ?? 0
      const publication: ModelPublication = {
        schema: 1, projectId: run.projectId, baselineId: run.baselineId, revision: revision + 1, runId: run.id,
        reviewedRelations: active?.reviewedRelations, relations: artifact('requirement_relations.json'),
        models: [...prior, { runId: run.id, featureId: run.feature.id, sourceSha256: run.sourceSha256,
          relationSha256: featureRelationsHash(combined, run.feature.name), delta: artifact('model/relation_delta.checked.json'), artifacts }],
      }
      if (!await store.publish(revision, publication, async () => {
        const scope = await this.check(run)
        const { chunks } = await this.readIndex(scope)
        const snapshot = `${base}/input/project/`
        const inputHashes: [string, string][] = [[original, run.sourceSha256], [seedPath, run.seedSha256]]
        for (const ref of artifacts.filter(item => item.path.startsWith(snapshot))) {
          const relative = ref.path.slice(snapshot.length)
          if (relative === 'requirement_relations.json') continue
          const path = relative === 'chunks.json' ? chunks : posix.join(posix.dirname(seedPath), relative)
          inputHashes.push([path, ref.sha256])
        }
        for (const [path, expected] of inputHashes) {
          const ref = this.registered(scope, path)
          if (ref.sha256 !== expected) throw new ModelProblemError('changed', `Input changed: ${path}`)
          await store.verified(ref)
        }
        signal?.throwIfAborted()
      })) throw new ModelProblemError('conflict', 'Project changed during publication')
      return artifacts
    })
  }

  private async reconcile(run: ModelingRun, settle: boolean): Promise<void> {
    const store = this.store(run)
    const publication = await store.read(run.id)
    if (!publication) {
      const artifacts = await collectRunArtifacts(run.root, run.id, this.limits).catch(() => run.artifacts)
      await this.change(run.id, { state: settle ? 'cancelled' : 'interrupted', artifacts })
      return
    }
    const model = publication.models.find(item => item.runId === run.id)
    if (!model || publication.baselineId !== run.baselineId) throw new ModelProblemError('identity', 'Publication does not identify the execution')
    await Promise.all([publication.relations, ...model.artifacts].map(artifact => store.verified(artifact)))
    await this.change(run.id, current => ({ state: 'succeeded', stage: 'finished', artifacts: model.artifacts,
      completed: [...new Set([...current.completed, 'publish' as const])], problem: undefined, detail: undefined }))
  }

  async recover(): Promise<void> {
    for (const run of this.records.list().filter(item => modelRunActive(item.state))) {
      try { await this.reconcile(run, false) }
      catch (error) { await this.change(run.id, { state: 'interrupted', detail: message(error) }) }
    }
    for (const run of this.records.list().filter(row => row.recoveredFrom && row.state === 'succeeded')) {
      await this.reconnectRecovery(run)
    }
  }

  private async stopJobs(): Promise<void> {
    await this.admission
    for (const job of this.jobs.values()) job.abort.abort()
    await Promise.all([...this.jobs.values()].map(job => job.done))
  }

  async close(): Promise<void> {
    this.stopped = true
    await this.stopJobs()
  }
}
