// @vitest-environment node
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { GraphDb } from '../src/host/graph-db.ts'
import { GraphUpload } from '../src/host/graph-upload.ts'
import { sha256 } from '../src/host/itemization-files.ts'
import { ModelCommitQueue } from '../src/host/modeling-service.ts'
import { RunService, type DurableRun } from '../src/host/run-service.ts'

const sourceRunId = '38bb40c1-bb3c-4ba7-8ea5-af23231a7c03'
const projectId = '7bd8a781-cd0a-4f89-8c66-063887d5fe00'
const commandScope = { workspaceId: 'workspace', sessionId: 'session' }
const workspaceName = '中文工作区'
const paths: string[] = []
afterEach(async () => {
  vi.unstubAllGlobals()
  for (const path of paths.splice(0)) await rm(path, { recursive: true, force: true })
})

async function setup(options: { loss?: boolean; creationLoss?: boolean; unavailableReport?: boolean; failSeed?: boolean; failList?: boolean; ruleset?: string } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'workbench-upload-'))
  paths.push(root)
  const records = new Map<string, DurableRun>()
  const repo = { list: () => [...records.values()], put: async (run: DurableRun) => { records.set(run.id, structuredClone(run)) } }
  const runs = new RunService(repo, async () => {}, () => true)
  const binding = { workspaceId: commandScope.workspaceId, projectId, root, revision: 1, status: 'active' as const, unsettledRuns: [] }
  const ttl = Buffer.from('<urn:a> <urn:b> "中文" .')
  const hash = sha256(ttl)
  const published = { sourceRunId, baselineId: projectId, publication: 1, triples: 1, featureIds: [projectId], ttl }
  const observed = new Map<string, Buffer>()
  const repositoryNames = new Set(['fixture'])
  const append = vi.fn(async (repository: string, _graph: string, bytes: Buffer, _signal: AbortSignal, dispatch: () => Promise<void>) => {
    await dispatch()
    observed.set(repository, bytes)
    if (options.loss) throw new Error('Lost response after commit')
    return 204
  })
  const create = vi.fn(async (repository: string, _signal: AbortSignal, dispatch: () => Promise<void>) => {
    await dispatch()
    if (repositoryNames.has(repository)) return 409
    repositoryNames.add(repository)
    if (options.creationLoss) throw new Error('Lost response after creating repository')
    return 201
  })
  const seed = vi.fn(async () => { if (options.failSeed) throw new Error('Rules were not installed') })
  const db = {
    address: 'http://127.0.0.1:17200', config: { shapesDigest: hash, ontologyDigest: hash, rulesDirectory: root },
    targetDigest: (repository: string) => sha256(repository), permits: () => true,
    repositories: async () => {
      if (options.failList) throw new Error('Repository list unavailable')
      return [...repositoryNames].map(id => ({ id, readable: true, writable: true }))
    },
    repository: async (repository: string) => repositoryNames.has(repository) ? { ruleset: options.ruleset ?? 'empty', readOnly: false } : undefined,
    ready: async () => ({ shapes: ttl, ruleset: options.ruleset ?? 'empty' }),
    localRules: async () => ({ shapes: ttl, ontology: ttl }),
    read: async (repository: string) => observed.get(repository) ?? Buffer.alloc(0),
    summarize: async (bytes: Buffer) => ({ digest: sha256(bytes), triples: bytes.length ? 1 : 0 }),
    create, seed, append, validate: async () => {
      if (options.unavailableReport) throw new Error('Unavailable report')
      return { bytes: Buffer.from('report'), conforms: false, violations: 1 }
    },
  } as unknown as GraphDb
  const start = () => new GraphUpload([{ id: 'fixture', label: 'Fixture', db }], repo, runs, new ModelCommitQueue(),
    async () => ({ binding, title: workspaceName }), async () => ({ ...published }), 1_000, () => {})
  const service = start()
  const preview = (createNew = false) => service.execute({ ...commandScope, action: 'upload-preview', runId: sourceRunId, serviceId: 'fixture',
    destination: createNew ? { kind: 'create' } : { kind: 'existing', repository: 'fixture' } })
  const confirm = (confirmation: string, allowMaterialization?: boolean) => service.execute({
    ...commandScope, action: 'upload-confirm', runId: sourceRunId, confirmation, allowMaterialization,
  })
  return { service, preview, confirm, start, append, create, seed, records, runs, published, repositoryNames }
}

it('requires current confirmation, deduplicates acceptance and preserves a committed SHACL failure', async () => {
  const { service, preview, confirm, append, records, published } = await setup()
  await expect(confirm(projectId)).rejects.toThrow('missing or expired')
  const stale = await preview()
  published.publication++
  await expect(confirm(stale.uploadPreview!.confirmation)).rejects.toMatchObject({ code: 'changed' })
  expect(append).not.toHaveBeenCalled()
  const ready = await preview()
  expect(ready.uploadPreview).not.toHaveProperty('sha256')
  const [first, second] = await Promise.all([confirm(ready.uploadPreview!.confirmation), confirm(ready.uploadPreview!.confirmation)])
  expect(first.acceptedRunId).toEqual(second.acceptedRunId)
  await vi.waitFor(() => expect(records.get(first.acceptedRunId!)?.state).toBe('failed'))
  expect(append).toHaveBeenCalledTimes(1)
  expect(records.get(first.acceptedRunId!)).toMatchObject({
    state: 'failed', committed: true, validation: 'failed', upload: { readbackMatches: true, conforms: false, triples: 1 },
  })
  await service.close()
})

it('reconciles a lost upload response after restart without repeating its write', async () => {
  const { service, preview, confirm, start, append, records, runs } = await setup({ loss: true })
  const ready = await preview()
  const { acceptedRunId } = await confirm(ready.uploadPreview!.confirmation)
  await vi.waitFor(() => expect(records.get(acceptedRunId!)).toMatchObject({ state: 'unknown', committed: false }))
  await service.close()
  await runs.recover()
  const restart = start()
  const check = await restart.execute({ ...commandScope, action: 'upload-check', runId: acceptedRunId! })
  expect(check.run).toMatchObject({ state: 'failed', committed: true, upload: { conforms: false } })
  expect(append).toHaveBeenCalledTimes(1)
  await restart.close()
})

it('retains compact commit evidence when the SHACL service is unavailable', async () => {
  const { service, preview, confirm, records } = await setup({ unavailableReport: true })
  const ready = await preview()
  const { acceptedRunId } = await confirm(ready.uploadPreview!.confirmation)
  await vi.waitFor(() => expect(records.get(acceptedRunId!)).toMatchObject({
    state: 'unknown', committed: true, artifacts: [], upload: { httpStatus: 204, readbackMatches: true },
  }))
  await service.close()
})

it('lists repositories and creates the exact workspace name under a single confirmation', async () => {
  const { service, preview, confirm, create, seed, append, records } = await setup()
  const list = await service.execute({ ...commandScope, action: 'upload-repositories', serviceId: 'fixture' })
  expect(list.uploadCatalog).toMatchObject({ createName: workspaceName, repositories: [{ id: 'fixture', writable: true }] })
  const ready = await preview(true)
  expect(ready.uploadPreview).toMatchObject({ repository: workspaceName, create: true, materializes: false })
  expect(create).not.toHaveBeenCalled()
  const { acceptedRunId } = await confirm(ready.uploadPreview!.confirmation)
  await vi.waitFor(() => expect(records.get(acceptedRunId!)).toMatchObject({ committed: true, upload: { creation: 'created' } }))
  expect(create.mock.calls[0]?.[0]).toBe(workspaceName)
  expect(seed).toHaveBeenCalledTimes(1)
  expect(append.mock.calls[0]?.[0]).toBe(workspaceName)
  await expect(preview(true)).rejects.toMatchObject({ code: 'changed' })
  await service.close()
})

it('uses explicit materialization consent on an existing repository', async () => {
  const { service, preview, confirm, append, records } = await setup({ ruleset: 'rdfsplus-optimized' })
  const ready = await preview()
  expect(ready.uploadPreview?.materializes).toBe(true)
  await expect(confirm(ready.uploadPreview!.confirmation)).rejects.toMatchObject({ code: 'permission' })
  expect(append).not.toHaveBeenCalled()
  const { acceptedRunId } = await confirm(ready.uploadPreview!.confirmation, true)
  await vi.waitFor(() => expect(records.get(acceptedRunId!)?.committed).toBe(true))
  await service.close()
})

it('stops on a same-name race and reports partial completion on rule failure', async () => {
  const race = await setup()
  const ready = await race.preview(true)
  race.repositoryNames.add(workspaceName)
  const first = await race.confirm(ready.uploadPreview!.confirmation)
  await vi.waitFor(() => expect(race.records.get(first.acceptedRunId!)).toMatchObject({
    state: 'failed', committed: false, upload: { conflict: true },
  }))
  expect(race.seed).not.toHaveBeenCalled()
  expect(race.append).not.toHaveBeenCalled()
  await race.service.close()

  const partial = await setup({ failSeed: true })
  const next = await partial.preview(true)
  const second = await partial.confirm(next.uploadPreview!.confirmation)
  await vi.waitFor(() => expect(partial.records.get(second.acceptedRunId!)).toMatchObject({
    state: 'failed', committed: false, upload: { creation: 'created' },
  }))
  expect(partial.append).not.toHaveBeenCalled()
  await partial.service.close()
})

it('checks a lost repository creation response without seeding an unconfirmed repository', async () => {
  const { service, preview, confirm, create, seed, append, records } = await setup({ creationLoss: true })
  const ready = await preview(true)
  const { acceptedRunId } = await confirm(ready.uploadPreview!.confirmation)
  await vi.waitFor(() => expect(records.get(acceptedRunId!)).toMatchObject({ state: 'unknown', upload: { creation: 'dispatched' } }))
  const check = await service.execute({ ...commandScope, action: 'upload-check', runId: acceptedRunId! })
  expect(check.run).toMatchObject({ state: 'failed', committed: false, upload: { conflict: true, created: false } })
  expect(create).toHaveBeenCalledTimes(1)
  expect(seed).not.toHaveBeenCalled()
  expect(append).not.toHaveBeenCalled()
  await service.close()
})

it('keeps repository selection and creation blocked when listing fails', async () => {
  const { service, preview, create, append } = await setup({ failList: true })
  await expect(service.execute({ ...commandScope, action: 'upload-repositories', serviceId: 'fixture' })).rejects.toThrow('list unavailable')
  await expect(preview(true)).rejects.toThrow('list unavailable')
  expect(create).not.toHaveBeenCalled()
  expect(append).not.toHaveBeenCalled()
  await service.close()
})

it('creates Unicode IDs through RDF4J and binds the exact name into both request locations', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
  vi.stubGlobal('fetch', fetch)
  const hash = 'a'.repeat(64)
  const db = new GraphDb({ address: 'http://127.0.0.1:17200', ontologyDigest: hash, shapesDigest: hash }, 'python', 1000, async () => undefined)
  const dispatch = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
  const status = await db.create(workspaceName, AbortSignal.timeout(5000), dispatch)
  expect(status).toBe(204)
  expect(dispatch).toHaveBeenCalledOnce()
  expect(fetch.mock.calls[1]).toMatchObject([
    db.address + '/repositories/' + encodeURIComponent(workspaceName),
    { method: 'PUT', body: expect.stringContaining('rep:repositoryID "' + workspaceName + '"') },
  ])
})
