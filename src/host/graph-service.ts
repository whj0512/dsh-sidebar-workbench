import { graphManifestSchema, graphReportSchema, type GraphCommand, type GraphFeature, type GraphResult, type GraphRun } from '../shared/graph-api.ts'
import { belongsToGraph, graphBinding, graphInput, GraphProblem } from './graph-input.ts'
import type { GraphRuntime } from './graph-runtime.ts'
import { boundedFile, sha256, writeOwned } from './itemization-files.ts'
import type { ModelCommitQueue } from './modeling-service.ts'
import type { ProjectService } from './project-service.ts'
import type { DurableRun, RunRepository, RunService } from './run-service.ts'
import { confined } from './project-service.ts'
import { GraphUpload, uploadView, type UploadService } from './graph-upload.ts'

type Input = Awaited<ReturnType<typeof graphInput>>
type ModelInput = NonNullable<Input['included'][number]['input']>
type StagedFeature = Omit<GraphFeature, 'source'> & { source: Input['included'][number]['source']; files: string[];
  fileSources: ModelInput['files']; checks: ModelInput['checks'] }
const manifestFile = 'manifest.json'
const ttlFile = 'project.abox.ttl'
const reportFile = 'validation.json'
const outputs = [ttlFile, 'name-map.json', reportFile, 'execution.json', 'inputs.json']
const read = (bytes: Buffer): unknown => JSON.parse(bytes.toString('utf8'))
const active = (run: DurableRun) => ['queued', 'running', 'cancelling'].includes(run.state)
const visibleRun = (run: DurableRun): GraphRun => ({
  id: run.id, state: run.state === 'unknown' || run.state === 'blocked' || run.state === 'waiting-user' ? 'interrupted' : run.state,
  artifacts: run.artifacts,
})
const detail = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 3000)

export class GraphService {
  private runtime?: GraphRuntime
  private upload?: GraphUpload
  private stopped = false
  private readonly jobs = new Map<string, { controller: AbortController; task: Promise<void> }>()

  constructor(private readonly projects: ProjectService, private readonly records: RunRepository,
    private readonly runs: RunService, private readonly commits: ModelCommitQueue,
    private readonly limit: number, private readonly timeout: number, private readonly warn: (error: unknown) => void) {}

  get available() { return !!this.runtime && !this.stopped }
  get uploadAvailable() { return !!this.upload && !this.stopped }
  enableUpload(services: readonly UploadService[], workspaceTitle: (id: string) => string | undefined) {
    this.upload = new GraphUpload(services, this.records, this.runs, this.commits, async request => {
      const { binding } = await graphBinding(this.projects, request)
      const title = workspaceTitle(binding.workspaceId)
      if (title === undefined) throw new GraphProblem('unbound')
      return { binding, title }
    }, async (binding, runId, currentRequest) => {
      const run = this.recordsFor(binding.projectId).find(row => row.id === runId && belongsToGraph(row, binding))
      if (!run || run.state !== 'succeeded' || run.validation !== 'passed') throw new GraphProblem('invalid')
      const { manifest, report, ttl } = await this.receipt(run)
      if (currentRequest) {
        const scope = await graphBinding(this.projects, currentRequest)
        if (!belongsToGraph(run, scope.binding)) throw new GraphProblem('changed')
        const input = await graphInput(scope, this.limit, run.scope)
        if (input.preview.fingerprint !== run.fingerprint || manifest.publication !== input.preview.publication || !report.triples) {
          throw new GraphProblem('changed', 'Generate a current, verified ABox before uploading')
        }
      }
      return { ttl, sourceRunId: run.id, baselineId: manifest.baselineId, publication: manifest.publication, triples: report.triples,
        featureIds: manifest.features.map(feature => feature.id) }
    }, this.limit, this.warn)
  }
  setRuntime(runtime: GraphRuntime) { this.runtime = runtime }
  detachRuntime(runtime: GraphRuntime) {
    if (this.runtime !== runtime) return
    this.runtime = undefined
    for (const job of this.jobs.values()) job.controller.abort(new Error('Graph executor was removed'))
  }

  private recordsFor(projectId: string) {
    return this.records.list().filter(run => run.projectId === projectId && run.operation === 'ttl').reverse()
  }
  private path(run: DurableRun, file: string) { return `${run.output}/graph/${file}` }
  private file(run: DurableRun, file: string) { return boundedFile(run.root, this.path(run, file), this.limit) }
  private write(run: DurableRun, file: string, value: unknown) {
    return writeOwned(run.root, this.path(run, file), JSON.stringify(value, null, 2) + '\n')
  }

  private async receipt(run: DurableRun) {
    const bytes = await this.file(run, manifestFile)
    if (!run.receiptSha256 || sha256(bytes) !== run.receiptSha256) throw new GraphProblem('changed', 'Graph manifest has changed')
    const manifest = graphManifestSchema.parse(read(bytes))
    if (manifest.runId !== run.id || manifest.projectId !== run.projectId || manifest.bindingRevision !== run.bindingRevision ||
      manifest.fingerprint !== run.fingerprint || manifest.baselineId !== run.inputVersion || manifest.artifacts.length !== outputs.length) {
      throw new GraphProblem('changed', 'Graph manifest does not match the run')
    }
    const files = await Promise.all(outputs.map(async file => {
      const contents = await this.file(run, file)
      const artifact = manifest.artifacts.find(ref => ref.path === this.path(run, file))
      if (!artifact || sha256(contents) !== artifact.sha256) throw new GraphProblem('changed', `Changed output: ${file}`)
      return contents
    }))
    const report = graphReportSchema.parse(read(files[2]!))
    if (!report.passed || report.networkAttempts.length) throw new GraphProblem('invalid')
    return { manifest, report, ttl: files[0]! }
  }

  async recover() {
    for (const run of this.records.list()) if (run.operation === 'ttl' && run.state === 'interrupted' && run.receiptSha256) {
      const verified = await this.receipt(run).catch(() => undefined)
      if (verified) await this.runs.update(run.id, run.sequence, { ...run, state: 'succeeded' })
    }
  }

  async execute(request: GraphCommand): Promise<GraphResult> {
    try {
      if (request.action === 'upload-repositories' || request.action === 'upload-preview' || request.action === 'upload-confirm' || request.action === 'upload-check') {
        if (!this.uploadAvailable || !this.upload) throw new GraphProblem('unavailable')
        return await this.upload.execute(request)
      }
      const scope = await graphBinding(this.projects, request)
      const { binding } = scope
      const records = () => this.recordsFor(binding.projectId).filter(run => belongsToGraph(run, binding))
      const uploads = () => this.records.list().filter(run => run.operation === 'upload' && run.upload && belongsToGraph(run, binding)).reverse()
      const history = () => [...uploads().map(uploadView), ...records().map(visibleRun)]
      if (request.action === 'history') return { ok: true, uploadServices: this.upload?.choices, runs: history() }
      if (request.action === 'inspect' || request.action === 'preview') {
        const input = await graphInput(scope, this.limit, request.action === 'preview' ? request.featureIds : undefined)
        return { ok: true, available: this.available, uploadServices: this.upload?.choices, preview: input.preview, runs: history() }
      }
      if (request.action === 'start') {
        return await this.commits.run(binding.projectId, async () => {
          const previous = records().find(run => run.requestKey === request.requestKey)
          const ids = [...new Set(request.featureIds)].sort()
          if (previous) {
            if (previous.fingerprint !== request.fingerprint || JSON.stringify(previous.scope) !== JSON.stringify(ids)) throw new GraphProblem('changed')
            return { ok: true, acceptedRunId: previous.id }
          }
          const runtime = this.runtime
          if (!runtime || this.stopped) throw new GraphProblem('unavailable')
          if (records().some(active)) throw new GraphProblem('busy')
          const current = await graphBinding(this.projects, request)
          if (!belongsToGraph({ ...binding, bindingRevision: binding.revision }, current.binding)) throw new GraphProblem('changed')
          const input = await graphInput(current, this.limit, ids)
          if (input.preview.fingerprint !== request.fingerprint) throw new GraphProblem('changed')
          if (!input.preview.publication || !input.included.length) throw new GraphProblem('invalid', 'Select at least one verified feature')
          const run = await this.runs.start({ binding, requestKey: request.requestKey, operation: 'ttl', scope: ids,
            inputVersion: input.preview.baselineId, fingerprint: input.preview.fingerprint })
          const controller = new AbortController()
          const task = this.run(run, input, runtime, request, controller).finally(() => this.jobs.delete(run.id))
          this.jobs.set(run.id, { controller, task })
          return { ok: true, acceptedRunId: run.id }
        })
      }
      const upload = uploads().find(item => item.id === request.runId)
      if (upload) {
        if (request.action === 'detail') return { ok: true, run: uploadView(upload) }
        if (request.action === 'cancel' && this.upload) return this.upload.cancel(upload)
        throw new GraphProblem('invalid')
      }
      const run = records().find(item => item.id === request.runId)
      if (!run) throw new GraphProblem('missing')
      if (request.action === 'cancel') {
        return await this.commits.run(binding.projectId, async () => {
          const job = this.jobs.get(run.id)
          const latest = records().find(item => item.id === run.id)!
          if (job && active(latest)) {
            const cancelling = await this.runs.update(run.id, latest.sequence, { ...latest, state: 'cancelling' })
            if (cancelling.state === 'cancelling') job.controller.abort(new Error('Cancelled'))
            return { ok: true, run: visibleRun(cancelling) }
          }
          return { ok: true, run: visibleRun(latest) }
        })
      }
      if (run.state !== 'succeeded') {
        if (request.action === 'download') throw new GraphProblem('invalid')
        const diagnostic = [reportFile, 'failure.json'].find(file => run.artifacts.includes(this.path(run, file)))
        const report = diagnostic
          ? await this.file(run, diagnostic).then(bytes => graphReportSchema.parse(read(bytes))).catch(() => undefined) : undefined
        return { ok: true, run: visibleRun(run), report }
      }
      const verified = await this.receipt(run)
      const current = await graphInput(scope, this.limit, run.scope).then(input => input.preview.fingerprint === run.fingerprint).catch(() => false)
      return request.action === 'download' ? { ok: true, data: verified.ttl.toString('base64') }
        : { ok: true, run: { ...visibleRun(run), current }, report: verified.report, manifest: verified.manifest }
    } catch (error) {
      if (!(error instanceof GraphProblem)) this.warn(error)
      return { ok: false, problem: error instanceof GraphProblem ? error.code : 'invalid', detail: detail(error) }
    }
  }

  private async run(initial: DurableRun, input: Input, runtime: GraphRuntime, request: GraphCommand, controller: AbortController) {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(this.timeout)])
    const run = initial
    const output = `${run.output}/graph`
    const tree = `${output}/input/${input.projectName}`
    const finish = (patch: Partial<DurableRun>) => {
      const latest = this.records.list().find(item => item.id === run.id)!
      return this.runs.update(run.id, latest.sequence, { ...latest, ...patch })
    }
    try {
      signal.throwIfAborted()
      await finish({ state: 'running' })
      await writeOwned(run.root, `${tree}/requirement_relations.json`, input.relationBytes)
      const features: StagedFeature[] = []
      for (const entry of input.included) {
        signal.throwIfAborted()
        const { feature, input: model } = entry
        if (!model) throw new GraphProblem('invalid')
        for (const { ref, destination } of model.files) {
          await writeOwned(run.root, `${tree}/${feature.directory}/${destination}`, await input.store.verified(ref))
        }
        features.push({ ...feature, source: entry.source, files: model.files.map(file => file.destination), fileSources: model.files, checks: model.checks })
      }
      const inputManifest = { ...input.preview, features, relationSource: input.relationRef }
      await this.write(run, 'inputs.json', inputManifest)
      const script = await runtime.prepare({ root: run.root, output }, signal)
      const report = await runtime.convert(script, { root: run.root, tree: await confined(run.root, tree), output, document: input.documentName }, signal)
      signal.throwIfAborted()
      await this.write(run, reportFile, report)
      if (!report.passed || report.networkAttempts.length) {
        await this.commits.run(run.projectId, async () => {
          signal.throwIfAborted()
          await finish({ state: 'failed', validation: 'failed', artifacts: [reportFile, 'execution.json', 'inputs.json'].map(file => this.path(run, file)) })
        })
        return
      }
      await this.commits.run(run.projectId, async () => {
        signal.throwIfAborted()
        const scope = await graphBinding(this.projects, request)
        if (!belongsToGraph(run, scope.binding) ||
          (await graphInput(scope, this.limit, run.scope)).preview.fingerprint !== run.fingerprint) throw new GraphProblem('changed', 'Input publication changed during conversion')
        const staged = [{ path: `${tree}/requirement_relations.json`, sha256: input.relationRef.sha256 },
          ...features.flatMap(feature => feature.fileSources.map(({ ref, destination }) => ({
            path: `${tree}/${feature.directory}/${destination}`, sha256: ref.sha256,
          })))]
        await Promise.all(staged.map(ref => input.store.verified(ref)))
        const artifacts = await Promise.all(outputs.map(async file => ({ path: this.path(run, file), sha256: sha256(await this.file(run, file)) })))
        const manifest = graphManifestSchema.parse({ schema: 1, runId: run.id, projectId: run.projectId,
          bindingRevision: run.bindingRevision, baselineId: input.preview.baselineId, publication: input.preview.publication,
          materialVersion: input.preview.materialVersion, fingerprint: run.fingerprint, relationSource: input.relationRef,
          projectName: input.projectName, documentName: input.documentName, features: input.included.map(row => row.feature), artifacts })
        signal.throwIfAborted()
        await this.write(run, manifestFile, manifest)
        await finish({ validation: 'passed', receiptSha256: sha256(await this.file(run, manifestFile)),
          artifacts: [manifestFile, ...outputs].map(file => this.path(run, file)) })
        await finish({ state: 'succeeded' })
      })
    } catch (error) {
      const artifact = 'failure.json'
      const failure = { passed: false, issues: [detail(error)], warnings: [], triples: 0, entities: 0, relations: 0,
        declaredRelations: 0, networkAttempts: [], python: '', textx: '', rdflib: '' }
      const saved = await this.write(run, artifact, failure).then(() => [this.path(run, artifact)]).catch(() => [])
      await this.commits.run(run.projectId, async () => {
        const state = this.stopped ? 'interrupted' : controller.signal.aborted && this.runtime ? 'cancelled' : 'failed'
        await finish({ state, artifacts: saved, validation: 'failed' })
      }).catch(this.warn)
    }
  }

  async close() {
    this.stopped = true
    await this.upload?.close()
    const jobs = [...this.jobs.values()]
    for (const { controller } of jobs) controller.abort(new Error('Graph service closed'))
    await Promise.allSettled(jobs.map(job => job.task))
  }
}
