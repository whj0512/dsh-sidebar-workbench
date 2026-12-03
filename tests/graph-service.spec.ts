// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { graphInput } from '../src/host/graph-input.ts'
import { GraphService } from '../src/host/graph-service.ts'
import type { GraphRuntime } from '../src/host/graph-runtime.ts'
import { sha256, writeOwned } from '../src/host/itemization-files.ts'
import { featureRelationsHash, relationSeedSchema } from '../src/host/modeling-relations.ts'
import { ModelCommitQueue } from '../src/host/modeling-service.ts'
import type { ProjectService } from '../src/host/project-service.ts'
import { RunService, type DurableRun } from '../src/host/run-service.ts'
import type { ProjectBinding, ProjectManifest } from '../src/shared/project.ts'

const roots: string[] = []
const services: GraphService[] = []
afterEach(async () => {
  await Promise.all(services.splice(0).map(service => service.close()))
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
}, 20_000)

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'workbench-ttl-'))
  roots.push(root)
  const binding: ProjectBinding = { workspaceId: 'w', projectId: randomUUID(), root, status: 'active', revision: 1, unsettledRuns: [] }
  const project: ProjectManifest = { schema: 1, projectId: binding.projectId, baseline: null,
    materials: { original: 'origin.pdf', markdown: 'origin.md', version: 'V1', sameVersion: true },
    artifacts: [], createdAt: '2026-11-29', validation: 'not-checked' }
  const request = { workspaceId: binding.workspaceId, sessionId: 's' }
  const write = async (path: string, contents: unknown) => {
    const bytes = typeof contents === 'string' ? contents : JSON.stringify(contents)
    await writeOwned(root, path, bytes)
    return { path, sha256: sha256(bytes) }
  }
  const baseline = randomUUID(), candidateRun = randomUUID()
  const folder = `workbench-runs/${candidateRun}/candidate`
  const original = await write('.workbench/materials/origin.pdf', 'fixture PDF')
  const markdown = await write('.workbench/materials/origin.md', 'fixture source')
  const features = await Promise.all(['Parent', 'Parent/Child'].map(async (directory, index) => {
    const source = await write(`${folder}/${directory}/feature.md`, `Evidence ${index}`)
    return { source, row: { id: randomUUID(), path: source.path, name: directory.split('/').at(-1)!,
      requirementId: null, contentSha256: source.sha256 }, directory }
  }))
  const seed = relationSeedSchema.parse({ schema_version: '2.0', requirements: [
    { name: 'Project' }, ...features.map(item => ({ name: item.row.name, source_relative_path: item.directory + '/feature.md' })),
  ], relations: features.map(item => ({ source: 'Project', target: item.row.name, relation_type: 'inclusion',
    is_inferred: false, evidence: [{ section_id: '1', text: 'Evidence' }] })) })
  const relation = await write(`${folder}/requirement_relations.json`, seed)
  const index = await write(`${folder}/index.json`, { relationFingerprint: relation.sha256, functions: features.map(item => item.row), relations: [] })
  const chunks = await write(`${folder}/chunks.json`, { document_info: { title: 'Project' } })
  const materialId = randomUUID()
  await write('.workbench/itemization/000000000001.json', {
    schema: 1, projectId: binding.projectId, revision: 1, baseline, materials: [{ id: materialId, label: 'V1',
      original: original.path, originalSha256: original.sha256, markdown: markdown.path, markdownSha256: markdown.sha256 }],
    candidates: [{ id: baseline, materialId, runId: candidateRun, artifacts: [index, chunks, relation, ...features.map(item => item.source)] }],
  })
  const models = await Promise.all(features.map(async ({ row }) => {
    const runId = randomUUID()
    const base = `workbench-runs/${runId}/`
    const files = await Promise.all(['Environment.dsl', 'Statecharts/State.dsl', 'ExternalScenarios/Scenario.dsl']
      .map(path => write(base + 'model/' + path, 'fixture DSL')))
    const registry = await write(base + 'model/entity_registry.json', {})
    const checks = await write(base + 'validation.json', { passed: true,
      files: files.map(ref => ({ path: ref.path.slice((base + 'model/').length), sha256: ref.sha256 })) })
    return { runId, featureId: row.id, sourceSha256: row.contentSha256, relationSha256: featureRelationsHash(seed, row.name),
      delta: relation, artifacts: [...files, registry, checks] }
  }))
  const publish = (revision: number) => write(`.workbench/modeling/${String(revision).padStart(12, '0')}.json`, {
    schema: 1, projectId: binding.projectId, baselineId: baseline, revision, runId: models[0]!.runId, models, relations: relation,
  })
  await publish(1)
  const projects = { execute: async () => ({ ok: true, binding, project }) } as unknown as ProjectService
  const records = new Map<string, DurableRun>()
  const repo = { list: () => [...records.values()], put: async (run: DurableRun) => { records.set(run.id, run) } }
  const runs = new RunService(repo, async () => {}, () => true)
  const queue = new ModelCommitQueue()
  const makeService = () => {
    const service = new GraphService(projects, repo, runs, queue, 100_000, 20_000, vi.fn())
    services.push(service)
    return service
  }
  const service = makeService()
  const passed = { passed: true, issues: [], warnings: [], triples: 10, entities: 7, relations: 1,
    declaredRelations: 1, networkAttempts: [], python: 'test', textx: 'test', rdflib: 'test' }
  const runtime: GraphRuntime = {
    prepare: async ({ output }) => { await write(output + '/execution.json', {}); return 'test' },
    convert: async (_script, { output }) => {
      await write(output + '/project.abox.ttl', 'fixture TTL')
      await write(output + '/name-map.json', {})
      return passed
    },
  }
  service.setRuntime(runtime)
  const selection = features.map(row => row.row.id)
  return { root, binding, project, request, service, selection, models, runRecords: records, runs, makeService, publish, passed, runtime }
}

it('admits a unified-checked model, discovers an ancestor exclusion, and supports a parent-only scope', async () => {
  const { binding, project, selection } = await fixture()
  const both = (await graphInput({ binding, project }, 100_000, selection)).preview
  expect(both.features.map(row => [row.name, row.aligned, row.excluded])).toEqual([
    ['Parent', false, 'ancestor'],
    ['Child', false, undefined],
  ])
  expect(both.relations.map(row => row.disposition)).toEqual(['outside', 'included'])
  const parent = (await graphInput({ binding, project }, 100_000, [selection[0]!])).preview
  expect(parent.relations.map(row => row.disposition)).toEqual(['included', 'outside'])
})

it('rejects stale previews, reuses duplicate requests, recovers verified results, and rejects tampered downloads', async () => {
  const { root, service, request, selection, runRecords, runs, makeService, publish } = await fixture()
  const preview = async () => (await service.execute({ ...request, action: 'preview', featureIds: selection })).preview!
  const start = { ...request, action: 'start' as const, featureIds: selection, fingerprint: (await preview()).fingerprint, requestKey: randomUUID() }
  await publish(2)
  expect(await service.execute(start)).toMatchObject({ ok: false, problem: 'changed' })
  start.fingerprint = (await preview()).fingerprint
  const [a, b] = await Promise.all([service.execute(start), service.execute(start)])
  const runId = a.acceptedRunId!
  expect(runId).toBeTruthy()
  expect(runId).toBe(b.acceptedRunId)
  await vi.waitFor(() => expect(runRecords.get(runId)?.state).toBe('succeeded'), { timeout: 10_000 })
  await publish(3)
  const detail = await service.execute({ ...request, action: 'detail', runId })
  expect(detail.run?.current).toBe(false)
  const finished = runRecords.get(runId)!
  runRecords.set(runId, { ...finished, state: 'running' })
  await runs.recover()
  expect(runRecords.get(runId)?.state).toBe('interrupted')
  await makeService().recover()
  expect(runRecords.get(runId)?.state).toBe('succeeded')
  await writeFile(join(root, detail.manifest!.artifacts.find(file => file.path.endsWith('.ttl'))!.path), 'changed')
  expect(await service.execute({ ...request, action: 'download', runId })).toMatchObject({ ok: false, problem: 'changed' })
  await service.close()
}, 20_000)

it('persists converter diagnostics and settles cancellation before retry', async () => {
  const { service, request, selection, runtime, passed, runRecords } = await fixture()
  service.setRuntime({ ...runtime, convert: async () => ({ ...passed, passed: false, issues: ['Partial DSL parse'] }) })
  const { preview } = await service.execute({ ...request, action: 'preview', featureIds: selection })
  const command = { ...request, action: 'start' as const, featureIds: selection, fingerprint: preview!.fingerprint }
  const first = await service.execute({ ...command, requestKey: randomUUID() })
  const firstId = first.acceptedRunId!
  await vi.waitFor(() => expect(runRecords.get(firstId)?.state).toBe('failed'), { timeout: 10_000 })
  expect((await service.execute({ ...request, action: 'detail', runId: firstId })).report?.issues).toEqual(['Partial DSL parse'])
  expect(await service.execute({ ...request, action: 'download', runId: firstId })).toMatchObject({ ok: false })
  service.setRuntime({ ...runtime, convert: async (_script, _input, signal) => new Promise((_resolve, reject) => {
    if (signal.aborted) reject(signal.reason)
    else signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  }) })
  const second = await service.execute({ ...command, requestKey: randomUUID() })
  const secondId = second.acceptedRunId!
  expect(await service.execute({ ...command, requestKey: randomUUID() })).toMatchObject({ ok: false, problem: 'busy' })
  expect(await service.execute({ ...request, action: 'cancel', runId: secondId })).toMatchObject({ ok: true })
  await vi.waitFor(() => expect(runRecords.get(secondId)?.state).toBe('cancelled'), { timeout: 10_000 })
  await service.close()
}, 20_000)
