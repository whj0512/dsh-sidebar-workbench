import { randomUUID } from 'node:crypto'
import { repositoryIdSchema } from '../shared/graph-api.ts'
import type { GraphCommand, GraphResult, GraphRun, UploadSnapshot } from '../shared/graph-api.ts'
import type { ProjectBinding } from '../shared/project.ts'
import { GraphRepositoryConflict, type GraphDb } from './graph-db.ts'
import { belongsToGraph, GraphProblem } from './graph-input.ts'
import { boundedFile, sha256, writeOwned } from './itemization-files.ts'
import type { ModelCommitQueue } from './modeling-service.ts'
import type { DurableRun, RunRepository, RunService } from './run-service.ts'

type Scope = Pick<GraphCommand, 'sessionId' | 'workspaceId'>
type UploadCommand = Extract<GraphCommand, { action: 'upload-repositories' | 'upload-preview' | 'upload-confirm' | 'upload-check' }>
type Source = Pick<UploadSnapshot, 'sourceRunId' | 'baselineId' | 'publication' | 'triples'> & { ttl: Buffer; featureIds: string[] }
type LoadSource = (binding: ProjectBinding, runId: string, currentRequest?: Scope) => Promise<Source>
type LoadWorkspace = (scope: Scope) => Promise<{ binding: ProjectBinding; title: string }>
export type UploadService = { id: string; label: string; db: GraphDb }
type Save = (patch: Partial<DurableRun>) => Promise<DurableRun>
const now = () => new Date().toISOString()
const lifetime = 300_000
const rejected = (status?: number) => status !== undefined && [400, 401, 403, 404, 405, 409, 413, 415, 422].includes(status)
const accepted = (status: number) => [200, 201, 204].includes(status)
const problem = (error: unknown) => error instanceof GraphProblem ? error.message : 'Unable to complete GraphDB upload'
const sameBinding = (left: ProjectBinding, right: ProjectBinding) => belongsToGraph({ ...left, bindingRevision: left.revision }, right)

export const uploadView = (run: DurableRun): GraphRun => {
  const evidence = run.upload
  return {
    id: run.id, artifacts: [], committed: run.committed,
    state: run.state === 'blocked' || run.state === 'waiting-user' ? 'interrupted' : run.state,
    upload: evidence && {
      address: evidence.snapshot.address, repository: evidence.snapshot.repository,
      sourceRunId: evidence.snapshot.sourceRunId, created: evidence.creation === 'created',
      canCheck: run.state === 'unknown' && !!(evidence.dispatchedAt || evidence.creation),
      conforms: evidence.conforms, problem: evidence.problem, conflict: evidence.conflict,
    },
  }
}

export class GraphUpload {
  private readonly previews = new Map<string, { sessionId: string; binding: ProjectBinding; snapshot: UploadSnapshot; expires: number }>()
  private readonly jobs = new Map<string, { controller: AbortController; task: Promise<void> }>()
  private closed = false

  constructor(private readonly services: readonly UploadService[], private readonly records: RunRepository,
    private readonly runs: RunService, private readonly commits: ModelCommitQueue,
    private readonly workspace: LoadWorkspace, private readonly source: LoadSource,
    private readonly limit: number, private readonly warn: (error: unknown) => void) {}

  get choices() {
    return this.services.map(({ id, label, db }) => ({ id, label, address: db.address }))
  }

  private service(id: string) {
    const service = this.services.find(choice => choice.id === id)
    if (!service) throw new GraphProblem('missing', 'GraphDB service is unavailable')
    return service
  }

  private original(snapshot: UploadSnapshot) {
    const service = this.services.find(({ id, db }) => (!snapshot.serviceId || id === snapshot.serviceId) &&
      db.permits(snapshot.repository) && db.targetDigest(snapshot.repository) === snapshot.targetDigest)
    if (!service) throw new GraphProblem('changed', 'Original GraphDB target configuration is required')
    return service.db
  }

  cancel(run: DurableRun): GraphResult {
    if (run.state === 'queued' && !run.upload?.dispatchedAt && !run.upload?.creation) this.jobs.get(run.id)?.controller.abort()
    return { ok: true, run: uploadView(run) }
  }

  async execute(command: UploadCommand): Promise<GraphResult> {
    if (this.closed) throw new GraphProblem('unavailable')
    const workspace = await this.workspace(command)
    const { binding, title } = workspace
    if (command.action === 'upload-repositories') {
      const { id, db } = this.service(command.serviceId)
      const list = await db.repositories(AbortSignal.timeout(20_000))
      const repositories = list.filter(row => row.readable && db.permits(row.id)).map(({ id: repository, writable }) => ({ id: repository, writable }))
      const canCreate = !db.config.repository && !!db.config.rulesDirectory
      const createProblem = canCreate ? !repositoryIdSchema.safeParse(title).success ? 'name'
        : list.some(row => row.id === title) ? 'exists' : undefined : undefined
      return { ok: true, uploadCatalog: { serviceId: id, repositories,
        createName: canCreate && !createProblem ? title : undefined, createProblem } }
    }

    if (command.action === 'upload-preview') {
      const { id, db } = this.service(command.serviceId)
      const create = command.destination.kind === 'create'
      const repository = command.destination.kind === 'existing' ? command.destination.repository : title
      if (!repositoryIdSchema.safeParse(repository).success) throw new GraphProblem('invalid', 'The workspace name is not a valid repository ID')
      if (!db.permits(repository)) throw new GraphProblem('permission')
      const source = await this.source(binding, command.runId, command)
      const signal = AbortSignal.timeout(30_000)
      const list = await db.repositories(signal)
      const listed = list.find(row => row.id === repository)
      const hash = sha256(source.ttl)
      const graph = 'urn:dsh-workbench:abox:' + binding.projectId + ':' + hash
      let ruleset = 'empty'
      if (create) {
        if (listed || await db.repository(repository, signal)) throw new GraphRepositoryConflict()
        await db.localRules(signal)
      } else {
        if (!listed?.writable || !listed.readable) throw new GraphProblem('permission', 'The selected repository is unavailable for upload')
        ruleset = (await db.ready(repository, signal)).ruleset
        await this.requireEmpty(db, repository, graph, signal)
      }
      for (const [key, item] of this.previews) if (item.expires <= Date.now() ||
        (item.sessionId === command.sessionId && item.binding.workspaceId === command.workspaceId)) this.previews.delete(key)
      const confirmation = randomUUID()
      const snapshot: UploadSnapshot = {
        sourceRunId: source.sourceRunId, baselineId: source.baselineId, publication: source.publication, triples: source.triples,
        address: db.address, serviceId: id, repository, create, ruleset, sha256: hash, graph,
        targetDigest: db.targetDigest(repository), ontologyDigest: db.config.ontologyDigest, shapesDigest: db.config.shapesDigest,
      }
      this.previews.set(confirmation, { sessionId: command.sessionId, binding, snapshot, expires: Date.now() + lifetime })
      return { ok: true, uploadPreview: {
        confirmation, sourceRunId: snapshot.sourceRunId, address: snapshot.address, repository, create, materializes: ruleset !== 'empty',
      } }
    }

    const result = await this.commits.run(binding.projectId, async () => {
      if (this.closed) throw new GraphProblem('unavailable')
      const { binding: current, title: currentTitle } = await this.workspace(command)
      if (!sameBinding(binding, current)) throw new GraphProblem('changed')
      const records = this.records.list().filter(run => run.operation === 'upload' && run.upload && belongsToGraph(run, current))
      if (command.action === 'upload-check') {
        const run = records.find(item => item.id === command.runId)
        if (!run || !uploadView(run).upload?.canCheck) throw new GraphProblem('invalid')
        if (this.jobs.has(run.id)) throw new GraphProblem('busy')
        const db = this.original(run.upload!.snapshot)
        return { runId: run.id, task: this.launch(run, (signal, save) => this.check(current, db, run, signal, save)) }
      }

      const previous = records.find(run => run.requestKey === command.confirmation)
      if (previous) {
        if (previous.upload?.snapshot.sourceRunId !== command.runId) throw new GraphProblem('changed')
        return { acceptedRunId: previous.id }
      }
      const approval = this.previews.get(command.confirmation)
      if (!approval || approval.expires <= Date.now() || approval.sessionId !== command.sessionId ||
        !sameBinding(approval.binding, current) || approval.snapshot.sourceRunId !== command.runId) {
        throw new GraphProblem('permission', 'GraphDB upload confirmation is missing or expired')
      }
      const { snapshot } = approval
      if (snapshot.ruleset !== 'empty' && !command.allowMaterialization) {
        throw new GraphProblem('permission', 'Confirm the repository’s automatic materialization first')
      }
      const db = this.original(snapshot)
      const source = await this.verifiedSource(current, currentTitle, snapshot, command)
      if (records.some(run => run.upload?.snapshot.graph === snapshot.graph && run.upload.snapshot.targetDigest === snapshot.targetDigest &&
        (run.committed || (!!run.upload.dispatchedAt && !rejected(run.upload.httpStatus)) ||
          run.state === 'queued' || run.state === 'running' || run.state === 'unknown'))) {
        throw new GraphProblem('busy', 'An upload already exists for this ABox')
      }
      const run = await this.runs.start({ binding: current, requestKey: command.confirmation, operation: 'upload', scope: source.featureIds,
        inputVersion: snapshot.baselineId, fingerprint: snapshot.sha256, upload: { snapshot, approvedAt: now() } })
      this.previews.delete(command.confirmation)
      this.launch(run, (signal, save) => this.upload(command, current, db, run, source.ttl, signal, save))
      return { acceptedRunId: run.id }
    })
    if (result.task) {
      await result.task
      return { ok: true, run: uploadView(this.get(result.runId)) }
    }
    return { ok: true, acceptedRunId: result.acceptedRunId }
  }

  private async verifiedSource(binding: ProjectBinding, title: string, snapshot: UploadSnapshot, command: Scope) {
    if (snapshot.create && title !== snapshot.repository) throw new GraphProblem('changed', 'The workspace name has changed')
    const source = await this.source(binding, snapshot.sourceRunId, command)
    if (source.baselineId !== snapshot.baselineId || source.publication !== snapshot.publication || sha256(source.ttl) !== snapshot.sha256) {
      throw new GraphProblem('changed', 'The verified TTL has changed')
    }
    return source
  }

  private async requireEmpty(db: GraphDb, repository: string, graph: string, signal: AbortSignal) {
    if ((await db.summarize(await db.read(repository, graph, signal), signal)).triples) {
      throw new GraphProblem('changed', 'This ABox already exists. Check the previous upload result.')
    }
  }

  private async upload(command: Scope, original: ProjectBinding, db: GraphDb, run: DurableRun, ttl: Buffer, signal: AbortSignal, save: Save) {
    const { snapshot } = run.upload!
    const { repository } = snapshot
    const beforeWrite = (mark: Partial<NonNullable<DurableRun['upload']>> = {}) => this.commits.run(run.projectId, async () => {
      signal.throwIfAborted()
      const { binding, title } = await this.workspace(command)
      if (!sameBinding(binding, original)) throw new GraphProblem('changed')
      await this.verifiedSource(binding, title, snapshot, command)
      signal.throwIfAborted()
      await save({ state: 'running', upload: { ...this.get(run.id).upload!, ...mark } })
    })
    if ((await db.summarize(ttl, signal)).triples !== snapshot.triples) throw new GraphProblem('changed')
    if (snapshot.create) {
      const rules = await db.localRules(signal)
      const status = await db.create(repository, signal, () => beforeWrite({ creation: 'dispatched' }))
      if (!accepted(status)) {
        if (status === 409 || (status === 400 && await db.repository(repository, signal))) throw new GraphRepositoryConflict()
        if (rejected(status)) await save({ upload: { ...this.get(run.id).upload!, creation: undefined } })
        throw new GraphProblem('unavailable', 'Could not create GraphDB repository (HTTP ' + status + ')')
      }
      await save({ upload: { ...this.get(run.id).upload!, creation: 'created' } })
      if ((await db.repository(repository, signal))?.ruleset !== 'empty') throw new GraphProblem('changed', 'New repository configuration changed')
      await db.seed(repository, rules, signal, () => beforeWrite())
    }
    const prepared = await db.ready(repository, signal)
    if (prepared.ruleset !== snapshot.ruleset) throw new GraphProblem('changed', 'The repository ruleset changed. Confirm the upload again.')
    await this.requireEmpty(db, repository, snapshot.graph, signal)
    const status = await db.append(repository, snapshot.graph, ttl, signal, async () => {
      if ((await db.repository(repository, signal))?.ruleset !== snapshot.ruleset) throw new GraphProblem('changed', 'The repository ruleset changed')
      await beforeWrite({ dispatchedAt: now() })
    })
    const latest = this.get(run.id)
    const acknowledged = await save({ committed: accepted(status), upload: { ...latest.upload!, httpStatus: status } })
    if (!acknowledged.committed) throw new GraphProblem('unavailable', 'GraphDB rejected the upload (HTTP ' + status + ')')
    await this.check(original, db, acknowledged, signal, save, ttl, prepared.shapes)
  }

  private get(id: string) {
    return this.records.list().find(run => run.id === id)!
  }

  private launch(run: DurableRun, perform: (signal: AbortSignal, save: Save) => Promise<void>) {
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(180_000)])
    const save: Save = patch => {
      const latest = this.get(run.id)
      return this.runs.update(run.id, latest.sequence, { ...latest, ...patch })
    }
    const task = Promise.resolve().then(() => perform(signal, save)).catch(async error => {
      const latest = this.get(run.id)
      const upload = latest.upload!
      const conflict = error instanceof GraphRepositoryConflict
      const uncertain = !conflict && (upload.creation === 'dispatched' || (!!upload.dispatchedAt && !rejected(upload.httpStatus)))
      await save({ state: uncertain ? 'unknown' : controller.signal.aborted && !upload.creation ? 'cancelled' : 'failed',
        validation: latest.committed ? 'failed' : 'not-checked', upload: { ...upload, conflict: conflict || undefined, problem: problem(error) } })
    }).catch(this.warn).finally(() => this.jobs.delete(run.id))
    this.jobs.set(run.id, { controller, task })
    return task
  }

  private async check(binding: ProjectBinding, db: GraphDb, run: DurableRun, signal: AbortSignal, save: Save,
    verifiedTtl?: Buffer, verifiedShapes?: Buffer) {
    const upload = run.upload!
    const { snapshot } = upload
    if (!upload.dispatchedAt) {
      if (upload.creation === 'created') {
        const exists = await db.repository(snapshot.repository, signal)
        await save({ state: 'failed', upload: { ...upload, problem: exists ? undefined : 'The created repository is no longer available' } })
      } else if (await db.repository(snapshot.repository, signal)) {
        await save({ state: 'failed', upload: { ...upload, conflict: true, problem: 'Repository exists, but its creation was not confirmed. Select it from the refreshed list.' } })
      }
      return
    }

    const ttl = verifiedTtl ?? await (snapshot.serviceId
      ? this.source(binding, snapshot.sourceRunId).then(source => source.ttl)
      : boundedFile(run.root, run.output + '/graph-upload/input.abox.ttl', this.limit))
    if (!ttl || sha256(ttl) !== snapshot.sha256) throw new GraphProblem('changed', 'The original verified TTL is unavailable')
    const [expected, observed] = await Promise.all([
      db.summarize(ttl, signal),
      db.read(snapshot.repository, snapshot.graph, signal).then(bytes => db.summarize(bytes, signal)),
    ])
    const matches = observed.triples > 0 && expected.digest === observed.digest
    const evidence = { ...upload, readbackMatches: matches, triples: observed.triples, verifiedAt: now(),
      problem: matches ? undefined : 'GraphDB readback differs from the confirmed ABox' }
    await save({ committed: matches || run.committed, state: matches ? run.state : 'unknown',
      validation: matches ? 'not-checked' : 'failed', upload: evidence })
    if (!matches) return
    const prepared = verifiedShapes ? { shapes: verifiedShapes, ruleset: snapshot.ruleset } : await db.ready(snapshot.repository, signal)
    if ((snapshot.ruleset ?? 'empty') !== (prepared.ruleset ?? 'empty')) throw new GraphProblem('changed', 'The repository ruleset changed')
    const report = await db.validate(snapshot.repository, prepared.shapes, signal)
    const reportPath = run.output + '/graph-upload/shacl-' + randomUUID() + '.ttl'
    await writeOwned(run.root, reportPath, report.bytes)
    await save({ state: report.conforms ? 'succeeded' : 'failed', validation: report.conforms ? 'passed' : 'failed',
      committed: true, upload: { ...evidence, conforms: report.conforms, verifiedAt: now() }, artifacts: [reportPath] })
  }

  async close() {
    this.closed = true
    this.previews.clear()
    for (const job of this.jobs.values()) job.controller.abort()
    await Promise.allSettled([...this.jobs.values()].map(job => job.task))
  }
}
