// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it, vi } from 'vitest'
import { ItemizationStore } from '../src/host/itemization-store.ts'
import { sha256, writeOwned } from '../src/host/itemization-files.ts'
import { ModelCommitQueue, ModelingService } from '../src/host/modeling-service.ts'
import { ModelingStore } from '../src/host/modeling-store.ts'
import { ModelEditorConverter } from '../src/host/model-editor-converter.ts'
import { ModelEditorStore } from '../src/host/model-editor-store.ts'
import { ModelExecutionError, type ModelingRuntime, type ModelingStage } from '../src/host/modeling-runtime.ts'
import { resolveProjectConfig } from '../src/host/material-inspection.ts'
import type { ProjectService } from '../src/host/project-service.ts'
import { candidateReferenceSchema, materialVersionSchema } from '../src/shared/itemization.ts'
import { itemizationConfigSchema } from '../src/shared/itemization-api.ts'
import { modelRunActive, modelingResultSchema, type ModelKind, type ModelingAction, type ModelingRun } from '../src/shared/modeling-api.ts'
import type { BatchRecord } from '../src/shared/testcase-api.ts'
import { testcaseMapping, testcaseProjection, testcaseWorkbook } from '../src/host/modeling-testcases.ts'

const identities = { sessionId: 's1', workspaceId: 'w1' }
const sourceText = '# 2 Drive\nDrive shall stop when Brake requests stop.\n'
const dispose: (() => Promise<void>)[] = []
afterEach(async () => { for (const cleanup of dispose.splice(0).reverse()) await cleanup() }, 30_000)

async function fixture({ parallel = false, editor = false, batch = false, steering = false, modelingMaxConcurrency }: {
  parallel?: boolean; editor?: boolean; batch?: boolean; steering?: boolean; modelingMaxConcurrency?: number
} = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-modeling-')))
  dispose.push(() => rm(root, { recursive: true, force: true }))
  const id = randomUUID()
  const featureId = randomUUID()
  const brakeId = randomUUID()
  const steeringId = randomUUID()
  const store = new ItemizationStore(root, id)
  const write = async (path: string, value: unknown) => {
    const contents = typeof value === 'string' ? value : JSON.stringify(value)
    await writeOwned(root, path, contents)
    return { path, sha256: sha256(contents) }
  }
  const original = await write('.workbench/materials/source.pdf', 'control')
  const markdown = await write('.workbench/materials/source.md', sourceText)
  const material = materialVersionSchema.parse({ id: randomUUID(), label: 'V1', original: original.path, originalSha256: original.sha256,
    markdown: markdown.path, markdownSha256: markdown.sha256 })
  await store.registerMaterial(material, 0)
  const addCandidate = async () => {
    const runId = randomUUID()
    const folder = `workbench-runs/${runId}/candidate`
    const source = await write(`${folder}/2Drive/2Drive.md`, sourceText)
    const brake = parallel ? await write(`${folder}/3Brake/3Brake.md`, '# 3 Brake\nBrake shall hold.\n') : undefined
    const steeringSource = steering ? await write(`${folder}/4Steering/4Steering.md`, '# 4 Steering\nSteering shall center.\n') : undefined
    const index = await write(`${folder}/index.json`, { relationFingerprint: 'r1', functions: [
      { id: featureId, name: 'Drive', requirementId: 'UserReq.001', contentSha256: source.sha256, path: source.path },
      ...(brake ? [{ id: brakeId, name: 'Brake', requirementId: 'UserReq.002', contentSha256: brake.sha256, path: brake.path }] : []),
      ...(steeringSource ? [{ id: steeringId, name: 'Steering', requirementId: 'UserReq.003', contentSha256: steeringSource.sha256, path: steeringSource.path }] : []),
    ], relations: [] })
    const chunks = await write(`${folder}/chunks.json`, {})
    const seed = await write(`${folder}/requirement_relations.json`, { schema_version: '2.0',
      requirements: [{ name: 'Drive', source_relative_path: '2Drive/2Drive.md' }, { name: 'Brake', source_relative_path: brake ? '3Brake/3Brake.md' : undefined },
        ...(steeringSource ? [{ name: 'Steering', source_relative_path: '4Steering/4Steering.md' }] : [])],
      relations: [{ source: 'System', target: 'Drive', relation_type: 'inclusion' }] })
    const candidate = candidateReferenceSchema.parse({ id: randomUUID(), materialId: material.id, runId,
      artifacts: [index, source, chunks, seed, ...(brake ? [brake] : []), ...(steeringSource ? [steeringSource] : [])] })
    await store.publishCandidate(candidate, (await store.read())!.revision)
    return candidate
  }
  const baseline = await addCandidate()
  const adopt = async (candidate = baseline) => store.adopt(candidate.id, (await store.read())!.revision, [])
  const projects = { execute: async ({ sessionId, workspaceId }: typeof identities) =>
    sessionId !== 's1' || workspaceId !== 'w1' ? { ok: false, problem: 'unbound' } : {
      ok: true, binding: { workspaceId, projectId: id, root, revision: 1, status: 'active', unsettledRuns: [] },
    } } as unknown as ProjectService
  const records = new Map<string, ModelingRun>()
  const batches = new Map<string, BatchRecord>()
  const createService = () => new ModelingService(projects, { list: () => [...records.values()], put: async run => { records.set(run.id, run) } },
    itemizationConfigSchema.parse({ modelingMaxConcurrency: modelingMaxConcurrency ?? (batch ? 2 : 1) }), resolveProjectConfig({}), new ModelCommitQueue(), () => {},
    undefined, undefined, batch ? { list: () => [...batches.values()], put: async value => { batches.set(value.id, value) } } : undefined)
  const service = createService()
  dispose.push(() => service.close())
  const options = { edge: true, invalid: false, pause: false, dialog: false, invalidParse: false, invalidContext: false,
    corruptRequirements: false, invalidEvidence: false, invalidDelta: false, invalidFinalContract: false,
    omit: [] as string[], failAt: undefined as ModelingStage | undefined, invalidSyntax: undefined as ModelKind | undefined,
    beforeParse: undefined as ((input: Parameters<ModelingRuntime['open']>[0]) => Promise<void>) | undefined,
    beforeEnvironment: undefined as ((signal: AbortSignal) => Promise<void>) | undefined,
    review: undefined as ((input: Parameters<ModelingRuntime['open']>[0], round: number) => unknown) | undefined,
    invalidTestFeature: undefined as string | undefined }
  const calls = { execute: [] as ModelingStage[], requirements: [] as boolean[], registry: 0, syntax: [] as ModelKind[] }
  let entered: () => void
  const waiting = new Promise<void>(resolve => { entered = resolve })
  const runtime: ModelingRuntime = { open: async input => {
    const { run } = input
    if (editor) {
      for (const [name, grammar] of [['environment', 'grammar.tx'], ['externalscenario', 'grammar.tx'], ['constraint', 'grammar.tx'], ['dialogmap', 'grammar_dialogmap.tx']]) {
        await write(`workbench-runs/${run.id}/validators/requirement-${name}/${grammar}`, 'controlled textX validator')
      }
    }
    const braking = run.feature.id === brakeId
    const turning = run.feature.id === steeringId
    const quote = braking ? 'Brake shall hold.' : turning ? 'Steering shall center.' : 'Drive shall stop when Brake requests stop.'
    const section = braking ? '3' : turning ? '4' : '2'
    await input.onSession(parallel ? `controlled-${run.id}` : 'controlled-session')
    const save = (file: string, value: unknown) => options.omit.includes(file) ? Promise.resolve() : write(`${input.directory}/${file}`, value).catch(async error => {
      if (error.code !== 'EEXIST') throw error
      await writeFile(join(root, input.directory, file), typeof value === 'string' ? value : JSON.stringify(value))
    })
    return {
      review: async round => {
        const name = run.operation === 'relations' ? 'relation_delta.json' : `alignment-proposal-${round}.json`
        await save(name, options.review?.(input, round))
      },
      grammarEvidence: {
        checkerSha256: sha256('test checker'), python: 'controlled',
        grammars: (['Environment', 'ExternalScenario', 'Statechart', 'DialogMap'] as const).map(kind =>
          ({ kind, sha256: sha256(kind), path: `test/${kind}.tx` })),
      },
      execute: async step => {
        calls.execute.push(step)
        if (options.failAt === step) throw new ModelExecutionError('model', `Execution failed at ${step}`)
        if (step === 'parse') {
          entered()
          await options.beforeParse?.(input)
          if (options.pause) {
            input.signal.throwIfAborted()
            await new Promise<void>((_resolve, reject) => input.signal.addEventListener('abort', () => reject(input.signal.reason), { once: true }))
          }
          await save('requirements.json', options.corruptRequirements ? '{' : { schema_version: '1.0', run_id: run.id, feature_id: run.feature.id,
            source: { path: join(root, input.source), sha256: run.sourceSha256 }, requirements: [
              { requirement_id: 'REQ-1', source_location: { section, start_line: 2, end_line: 2 },
                source_text: quote, requirement_type: 'behavior', responsibility_scope: 'current_system',
                expected_results: ['Drive stops'], testability: 'testable', reason: '' },
            ] })
          await save('entity_registry.json', { functions: [{ entities: { pages: options.dialog ? [{ name: 'Home' }] : [] } }] })
          await save('if-then.md', options.invalidParse ? 'IF Brake requests stop THEN Drive stops'
            : 'IF Brake requests stop THEN Drive stops // [derivation: null] [requirement_id: REQ-1]')
          await save('relation_delta.json', { schema_version: '2.0', source_function: run.feature.name, relations: options.edge ? [
            { source: run.feature.name, target: braking ? 'Drive' : 'Brake', relation_type: 'dependency', subtype: 'service_dependency', is_inferred: false,
              evidence: [{ section_id: section, text: options.invalidDelta ? 'Unsupported relation' : quote }] },
          ] : [] })
          return
        }
        if (step === 'Environment') await options.beforeEnvironment?.(input.signal)
        const model = {
          Environment: ['Environment.dsl', 'Environment {\nInteraction Stop {\n}\n}'],
          ExternalScenario: ['ExternalScenarios/stop.dsl', `Scenario Stop {\nInteraction ${options.invalid ? 'Unknown' : 'Stop'};\n}`],
          Statechart: ['Statecharts/Drive.dsl', `Statechart ${batch ? run.feature.name : 'Drive'} {\nStart Start;\n// requirement_ids: REQ-1\nTransition Stop {\nfrom: Start\nto: Stopped\n};\n}\n`],
          DialogMap: ['DialogMaps/entry.dsl', 'DialogMap Entry {\nEntry Start;\nPage Home {};\n}\n'],
        }[step]
        await save(model[0]!, model[1]!)
        await save(`${step}.evidence.json`, step === 'Statechart' ? [{ requirement_id: 'REQ-1', result: 'Drive stops',
          file: model[0], element: 'Stop', code: options.invalidEvidence ? 'to: Invented' : 'to: Stopped' }] : [])
      },
      validateRequirements: async mapped => {
        calls.requirements.push(mapped)
        if (!mapped && options.invalidContext) throw new Error(JSON.stringify({ passed: false, errors: ['requirements[0].source_location.section does not match the heading'] }))
        if (mapped && options.invalidFinalContract) throw new Error('Invalid final DSL contract')
      },
      validateEntityRegistry: async () => {
        calls.registry++
        if (options.invalidParse) throw new Error('Invalid entity shape')
      },
      validateSyntax: async models => {
        calls.syntax.push(...new Set(models.map(model => model.kind)))
        if (models.some(model => model.kind === options.invalidSyntax)) throw new Error(`Invalid ${options.invalidSyntax} syntax`)
      }, close: async () => {},
    }
  } }
  if (batch) runtime.generateTests = async (run, _source, _signal, validate) => {
    const base = `workbench-runs/${run.id}`
    const context = JSON.parse(await readFile(join(root, base, 'input/requirements.json'), 'utf8'))
    const quote = context.requirements[0].source_text
    const bad = options.invalidTestFeature === run.feature.id
    await write(`${base}/${testcaseWorkbook}`, 'controlled workbook bytes')
    await write(`${base}/${testcaseMapping}`, { schema_version: '1.0', run_id: context.run_id, feature_id: context.feature_id,
      stage: 'testcase', source_sha256: context.source.sha256, coverage: [{ requirement_id: 'REQ-1', status: 'covered',
        artifacts: [`测试用例.xlsx#TC-1#预期结果${bad ? 1 : 2}`], assertions: ['Drive stops'], uncovered_assertions: [], reason: '' }] })
    await write(`${base}/${testcaseProjection}`, [{ id: 'TC-1', name: '需求验证 [REQ-1]', condition: '1、触发条件：执行该需求规定的用户操作', steps: ['Drive', 'Brake'],
      results: ['Moving', 'Drive stops'], traces: [{ location: `source.md §${context.requirements[0].source_location.section}`, text: quote }] }])
    await write(`${base}/testcase/selfcheck_report.json`, { execution_mode: 'formal', total: 23, failed: [] })
    await validate()
  }
  service.setRuntime(runtime)
  const execute = async (action: ModelingAction) => modelingResultSchema.parse(await service.execute({ ...identities, ...action }))
  const start = (key = randomUUID(), selection = featureId) => execute({ action: 'start', baselineId: baseline.id, featureId: selection, requestKey: key })
  const settle = async (runId: string) => {
    await expect.poll(() => !modelRunActive(records.get(runId)!.state) && !service.unsettled(id), { timeout: 12000 }).toBe(true)
    return records.get(runId)!
  }
  return { root, id, featureId, brakeId, steeringId, baseline, service, createService, records, batches, runtime, options, calls, waiting, execute, start, settle, adopt, addCandidate }
}

it('parks both aligned functions for adoption, publishes independently, and retries only an invalid workbook', async () => {
  const f = await fixture({ batch: true, parallel: true })
  await f.adopt()
  f.options.edge = false
  f.options.review = () => ({ changes: [], issues: [], assertions: [] })
  f.options.invalidTestFeature = f.brakeId
  const selection = { baselineId: f.baseline.id, featureIds: [f.featureId, f.brakeId] }
  expect(await f.execute({ ...selection, action: 'preview-batch' })).toMatchObject({ modelingMaxConcurrency: 2 })
  const command = { ...selection, action: 'start-batch' as const, requestKey: randomUUID() }
  const batchId = (await f.execute(command)).acceptedBatchId!
  const batch = () => f.batches.get(batchId)!
  expect((await f.execute(command)).acceptedBatchId).toBe(batchId)
  await expect.poll(() => batch().items.map(item => item.state), { timeout: 12000 }).toEqual(['waiting', 'waiting'])
  expect([...f.records.values()].filter(run => run.operation === 'tests')).toHaveLength(0)
  for (const item of batch().items) {
    const run = f.records.get(item.runId!)!
    expect((await f.execute({ action: 'apply-alignment', runId: run.id, publication: run.review!.publication })).ok).toBe(true)
  }
  await expect.poll(() => batch().items.map(item => item.state), { timeout: 12000 }).toEqual(['succeeded', 'failed'])
  const [good, bad] = batch().items
  const result = await f.execute({ action: 'testcase-result', runId: good!.runId! })
  expect(result.testcaseReport?.coverage[0]?.assertions[0]?.index).toBe(2)
  expect((await f.execute({ action: 'testcase-download', runId: bad!.runId! })).ok).toBe(false)
  const store = new ModelingStore(f.root, f.id, 10_000_000)
  const originalPublication = await store.read()
  const before = f.calls.execute.length
  f.options.invalidTestFeature = undefined
  expect((await f.execute({ action: 'retry-batch-feature', batchId, featureId: f.brakeId, requestKey: randomUUID() })).ok).toBe(true)
  await expect.poll(() => batch().items.map(item => item.state), { timeout: 8000 }).toEqual(['succeeded', 'succeeded'])
  expect(batch().items[0]?.runId).toBe(good!.runId)
  expect(f.calls.execute).toHaveLength(before)
  expect(await store.read()).toEqual(originalPublication)
  const regenerate = await f.execute({ action: 'start-tests', baselineId: f.baseline.id, featureId: f.featureId,
    modelRunId: good!.alignmentRunId!, requestKey: randomUUID() })
  expect(regenerate.ok).toBe(true)
  await expect.poll(() => f.batches.get(regenerate.acceptedBatchId!)?.items[0]?.state).toBe('succeeded')
  expect(await store.read()).toEqual(originalPublication)
}, 15000)

it.each(['standalone', 'batch'])('reparses a %s context blocker with the verified diagnostic and preserves the adoption gate', async mode => {
  const f = await fixture({ batch: mode === 'batch' })
  await f.adopt()
  f.options.invalidContext = true
  f.options.review = () => ({ changes: [], issues: [], assertions: [] })
  let notes: string[] | undefined
  f.options.beforeParse = async input => {
    if (!input.repairNotes) return
    notes = input.repairNotes
    f.options.invalidContext = false
  }
  const requestKey = randomUUID()
  let blocked: ModelingRun
  if (mode === 'batch') {
    const started = await f.execute({ action: 'start-batch', requestKey, baselineId: f.baseline.id, featureIds: [f.featureId] })
    const batch = () => f.batches.get(started.acceptedBatchId!)!.items[0]!
    await expect.poll(() => batch().state, { timeout: 12000 }).toBe('blocked')
    blocked = f.records.get(batch().runId!)!
    expect((await f.execute({ action: 'start-repair', rebuild: true, runId: blocked.id, requestKey: randomUUID() })).ok).toBe(true)
    await expect.poll(() => batch().state, { timeout: 12000 }).toBe('waiting')
  } else {
    const modeled = await f.settle((await f.start()).acceptedRunId!)
    const alignment = await f.execute({ action: 'start-alignment', requestKey, baselineId: f.baseline.id, featureId: f.featureId,
      input: { modelRunId: modeled.id, revisionId: null } })
    blocked = await f.settle(alignment.acceptedRunId!)
    const repaired = await f.execute({ action: 'start', requestKey: randomUUID(), baselineId: f.baseline.id, featureId: f.featureId, repairRunId: blocked.id })
    await f.settle(repaired.acceptedRunId!)
  }
  expect(blocked.review?.passed).toBe(false)
  expect(notes).toEqual(['requirements[0].source_location.section does not match the heading'])
  const history = (await f.execute({ action: 'inspect' })).runs!
  expect(history.filter(row => row.repairKind === 'rebuild')).toHaveLength(1)
  expect(history.filter(row => row.repairKind === 'rebuild-review')).toHaveLength(mode === 'batch' ? 1 : 0)
  expect(history.find(row => row.id === blocked.id)?.repairKind).toBeUndefined()
  expect((await f.execute({ action: 'apply-alignment', runId: blocked.id, publication: blocked.review!.publication })).problem).toBe('validation')
  expect([...f.records.values()].filter(run => run.operation === 'tests')).toHaveLength(0)
}, 20000)

it.each(['dsl', 'context'])('uses both registered reports for automatic Agent repair of a %s blocker', async kind => {
  const f = await fixture({ batch: true })
  await f.adopt()
  const context = kind === 'context'
  f.options.invalidContext = context
  f.options.invalidEvidence = !context
  const files = ['alignment_result.json', 'alignment_report.md']
  const modelAgentStages: string[] = []
  const firstOpen = f.runtime.open.bind(f.runtime)
  let blocked: ModelingRun
  f.runtime.open = async input => {
    if (input.repairReports?.length) {
      expect(input.repairReports.map(path => path.split('/').at(-1))).toEqual(files)
      for (const path of input.repairReports) {
        expect(input.allowedReads).toContain(path)
        expect(await readFile(join(f.root, path))).toEqual(await readFile(join(f.root, 'workbench-runs', blocked.id, path.split('/').at(-1)!)))
      }
      modelAgentStages.push(input.run.operation ?? 'dsl')
      if (input.run.operation === 'alignment') f.options.invalidContext = false
    }
    return firstOpen(input)
  }
  f.options.review = input => ({ changes: [], issues: [], assertions: input.repairReports?.length ? [{
    requirement_id: 'REQ-1', result: 'Drive stops', file: 'Statecharts/Drive.dsl', element: 'Stop', code: 'to: Stopped',
  }] : [] })
  let fullBatchId: string | undefined
  if (context) {
    fullBatchId = (await f.execute({ action: 'start-batch', featureIds: [f.featureId], baselineId: f.baseline.id, requestKey: randomUUID() })).acceptedBatchId!
    const item = () => f.batches.get(fullBatchId!)!.items[0]!
    await expect.poll(() => item(), { timeout: 12000 }).toMatchObject({ state: 'blocked' })
    blocked = f.records.get(item().runId!)!
  } else {
    const model = await f.settle((await f.start()).acceptedRunId!)
    const attempt = await f.execute({ action: 'start-alignment', featureId: f.featureId, baselineId: f.baseline.id, requestKey: randomUUID(),
      input: { modelRunId: model.id, revisionId: null } })
    blocked = await f.settle(attempt.acceptedRunId!)
  }
  expect(blocked.review?.passed).toBe(false)
  const action = { action: 'start-repair' as const, runId: blocked.id, requestKey: randomUUID() }
  const started = await f.execute(action)
  expect(started.ok).toBe(true)
  const batchId = started.acceptedBatchId!
  if (fullBatchId) expect(batchId).toBe(fullBatchId)
  expect((await f.execute(action)).acceptedBatchId).toBe(batchId)
  const item = () => f.batches.get(batchId)!.items[0]!
  await expect.poll(() => item(), { timeout: 12000 }).toMatchObject({ state: 'waiting' })
  expect(modelAgentStages).toEqual(['alignment'])
  const checked = f.records.get(item().runId!)!
  expect(checked.repairRunId).toBe(blocked.id)
  expect((await f.execute({ action: 'inspect' })).runs?.find(row => row.id === checked.id)?.repairKind).toBe('local')
  expect(checked.review?.passed).toBe(true)
  expect([...f.records.values()].some(run => run.operation === 'tests')).toBe(false)
  const generate = { action: 'apply-alignment' as const, runId: checked.id, publication: checked.review!.publication, generateTests: true }
  const adopted = await f.execute(generate)
  expect(adopted.ok, adopted.detail).toBe(true)
  expect((await f.execute(generate)).acceptedBatchId).toBe(adopted.acceptedBatchId)
  await expect.poll(() => f.batches.get(adopted.acceptedBatchId!)?.items[0]?.state, { timeout: 10000 }).toBe('succeeded')
  expect([...f.records.values()].filter(run => run.operation === 'tests').map(run => run.testModelRunId)).toEqual([checked.id])
}, 20000)

it('carries a syntax-invalid repair candidate through the next rounds and blocks adoption until validation passes', async () => {
  const f = await fixture({ batch: true })
  await f.adopt()
  f.options.invalidEvidence = true
  const parent = await f.settle((await f.start()).acceptedRunId!)
  f.options.review = () => ({ changes: [], assertions: [], issues: [] })
  const first = await f.settle((await f.execute({ action: 'start-alignment', featureId: f.featureId, baselineId: f.baseline.id,
    input: { modelRunId: parent.id, revisionId: null }, requestKey: randomUUID() })).acceptedRunId!)
  const open = f.runtime.open.bind(f.runtime)
  const file = 'Statecharts/Drive.dsl'
  const snapshots: string[] = []
  f.runtime.open = async input => {
    const agent = await open(input)
    if (!input.run.repairRunId) return agent
    agent.validateSyntax = async models => {
      if (models.some(model => model.text.includes('to: ?'))) throw new Error('Invalid target')
    }
    agent.review = async (round, context) => {
      const path = context.files.find(path => path.endsWith(file))!
      snapshots.push(await readFile(join(f.root, path), 'utf8'))
      const revision = { changes: round === 1 ? [{ file, requirementId: 'REQ-1', quote: 'Drive shall stop',
        before: 'to: Stopped', after: 'to: ?' }] : [], issues: [], assertions: [] }
      const refs = await context.apply!(revision)
      if (round === 1) expect(await readFile(join(f.root, refs[0]!.path), 'utf8')).toContain('to: ?')
      await writeOwned(f.root, `${input.directory}/alignment-proposal-${round}.json`, JSON.stringify(revision))
    }
    return agent
  }
  const start = await f.execute({ action: 'start-repair', runId: first.id, requestKey: randomUUID() })
  const item = () => f.batches.get(start.acceptedBatchId!)!.items[0]!
  await expect.poll(() => item().state, { timeout: 12000 }).toBe('blocked')
  const run = f.records.get(item().runId!)!
  expect(snapshots.map(text => text.includes('to: ?'))).toEqual([false, true, true])
  expect(run.review).toMatchObject({ passed: false, changes: 1 })
  expect(await readFile(join(f.root, 'workbench-runs', run.id, 'model', file), 'utf8')).toContain('to: ?')
  expect(await readFile(join(f.root, 'workbench-runs', parent.id, 'model', file), 'utf8')).toContain('to: Stopped')
  expect((await f.execute({ action: 'apply-alignment', runId: run.id, publication: run.review!.publication })).problem).toBe('validation')
})

it('persists an evidence edit before tool return and replays its journal after a Host interruption', async () => {
  const f = await fixture({ batch: true })
  await f.adopt()
  const parent = await f.settle((await f.start()).acceptedRunId!)
  const open = f.runtime.open.bind(f.runtime)
  let edits = 0
  f.runtime.open = async input => {
    const agent = await open(input)
    if (!input.run.repairRunId) {
      agent.validateRequirements = async () => { throw new Error(JSON.stringify({ errors: ['requirements[0].evidence invalid'] })) }
    }
    agent.proposeLocalRepair = async (_rows, _missing, _files, _diagnostics, apply) => {
      edits++
      const quote = 'Drive shall stop when Brake requests stop.'
      const revision = { patches: [{ requirement_id: 'REQ-1', source_text: quote, evidence: [{ expected_result: 'Drive stops',
        source_quote: quote, start_line: 2, end_line: 2 }] }], models: [], unresolved: [] }
      const refs = await apply!(revision)
      const bytes = await readFile(join(f.root, refs[0]!.path))
      expect(sha256(bytes)).toBe(refs[0]!.sha256)
      expect(JSON.parse(bytes.toString()).requirements[0].evidence).toHaveLength(1)
      return revision
    }
    return agent
  }
  f.options.review = () => ({ changes: [], assertions: [], issues: [] })
  const first = await f.settle((await f.execute({ action: 'start-alignment', featureId: f.featureId, baselineId: f.baseline.id,
    input: { modelRunId: parent.id, revisionId: null }, requestKey: randomUUID() })).acceptedRunId!)
  const started = await f.execute({ action: 'start-repair', runId: first.id, requestKey: randomUUID() })
  const item = () => f.batches.get(started.acceptedBatchId!)!.items[0]!
  await expect.poll(() => ['waiting', 'blocked'].includes(item().state), { timeout: 10000 }).toBe(true)
  expect(edits).toBe(1)
  const saved = f.records.get(item().runId!)!
  expect(saved.review?.requirementChanges).toBe(1)
  await f.service.close()
  f.records.set(saved.id, { ...saved, state: 'running', review: undefined, artifacts: [] })
  const restarted = f.createService()
  try {
    await restarted.recover()
    restarted.setRuntime(f.runtime)
    const batch = f.batches.get(started.acceptedBatchId!)!
    f.batches.set(batch.id, { ...batch, items: [{ ...item(), state: 'interrupted' }] })
    const retry = await restarted.execute({ ...identities, action: 'retry-batch-feature', batchId: batch.id, featureId: f.featureId, requestKey: randomUUID() })
    expect(retry.ok, retry.detail).toBe(true)
    await expect.poll(() => ['waiting', 'blocked'].includes(item().state), { timeout: 10000 }).toBe(true)
    expect(f.records.get(item().runId!)!.review?.requirementChanges).toBe(1)
    expect(edits).toBe(1)
  } finally { await restarted.close() }
}, 30_000)

it('runs three explicitly requested Agent repairs when the regular modeling limit is one', async () => {
  const f = await fixture({ batch: true, parallel: true, steering: true, modelingMaxConcurrency: 1 })
  await f.adopt()
  f.options.invalidContext = true
  f.options.edge = false
  f.options.review = () => ({ changes: [], issues: [], assertions: [] })
  const reviews: ModelingRun[] = []
  for (const featureId of [f.featureId, f.brakeId, f.steeringId]) {
    const parent = await f.settle((await f.start(randomUUID(), featureId)).acceptedRunId!)
    const started = await f.execute({ action: 'start-alignment', baselineId: f.baseline.id, featureId,
      requestKey: randomUUID(), input: { modelRunId: parent.id, revisionId: null } })
    reviews.push(await f.settle(started.acceptedRunId!))
  }
  expect(reviews.every(run => run.review?.passed === false)).toBe(true)
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const parsing = new Set<string>()
  const open = f.runtime.open.bind(f.runtime)
  f.runtime.open = async input => {
    const agent = await open(input)
    if (input.repairReports?.length) {
      parsing.add(input.run.id)
      await held
      f.options.invalidContext = false
    }
    return agent
  }
  try {
    const repairs = await Promise.all(reviews.map(run => f.execute({ action: 'start-repair', runId: run.id, requestKey: randomUUID() })))
    expect(repairs.map(result => result.ok)).toEqual([true, true, true])
    await expect.poll(() => parsing.size, { timeout: 5000 }).toBe(3)
    const active = [...parsing].map(id => f.records.get(id)!)
    expect(active.map(run => run.state)).toEqual(['running', 'running', 'running'])
    expect(new Set(active.map(run => run.executionSessionId)).size).toBe(3)
    expect(active.every(run => !!run.executionSessionId)).toBe(true)
    expect((await f.execute({ action: 'start-repair', runId: reviews[0]!.id, requestKey: randomUUID() })).problem).toBe('unsettled')
    release()
    const item = (id: string) => f.batches.get(id)!.items[0]!
    await expect.poll(() => repairs.map(result => item(result.acceptedBatchId!).state), { timeout: 8000 }).toEqual(['waiting', 'waiting', 'waiting'])
    for (const repair of repairs) {
      const ready = f.records.get(item(repair.acceptedBatchId!).runId!)!
      expect((await f.execute({ action: 'apply-alignment', runId: ready.id, publication: ready.review!.publication })).ok).toBe(true)
    }
    await expect.poll(() => repairs.map(result => item(result.acceptedBatchId!).state)).toEqual(['succeeded', 'succeeded', 'succeeded'])
  } finally { release() }
}, 20000)

it('reviews relationships before merging and retains a confirmed contribution on remodeling', async () => {
  const f = await fixture()
  await f.adopt()
  f.options.edge = false
  const store = new ModelingStore(f.root, f.id, 10_000_000)
  f.options.review = () => ({
    schema_version: '2.0', source_function: 'Drive',
    relations: [
      { source: 'Drive', target: 'Brake', relation_type: 'dependency', is_inferred: false,
        evidence: [{ section_id: '2', text: 'Drive shall stop when Brake requests stop.' }] },
      { source: 'Drive', target: 'Unknown', relation_type: 'dependency', is_inferred: false,
        evidence: [{ section_id: '2', text: 'Drive shall stop when Brake requests stop.' }] },
    ],
  })
  const command = { action: 'start-relations' as const, baselineId: f.baseline.id, featureId: f.featureId, requestKey: randomUUID() }
  const started = await f.execute(command)
  expect((await f.execute(command)).acceptedRunId).toBe(started.acceptedRunId)
  const checked = await f.settle(started.acceptedRunId!)
  expect(checked.review).toMatchObject({ passed: true, changes: 1, issues: 1, publication: 0 })
  expect(await store.read()).toBeUndefined()
  const apply = { action: 'apply-relations' as const, runId: checked.id, publication: 0 }
  expect((await f.execute(apply)).runs?.find(item => item.id === checked.id)?.reviewApplied).toBe(true)
  expect((await f.execute(apply)).ok).toBe(true)
  expect((await store.read())?.revision).toBe(1)
  const modeled = await f.start()
  await f.settle(modeled.acceptedRunId!)
  const latest = (await store.read())!
  expect(latest.reviewedRelations?.map(entry => entry.runId)).toEqual([checked.id])
  const relations = JSON.parse((await store.verified(latest.relations)).toString()).relations
  expect(relations).toEqual([expect.objectContaining({ relation_type: 'inclusion' }),
    expect.objectContaining({ source: 'Drive', target: 'Brake', relation_type: 'dependency' })])
})

it('binds alignment to verified files, blocks uncovered assertions, and requires explicit adoption', async () => {
  const f = await fixture({ editor: true })
  await f.adopt()
  f.options.invalidEvidence = true
  const original = await f.settle((await f.start()).acceptedRunId!)
  const store = new ModelingStore(f.root, f.id, 10_000_000)
  const select = { action: 'start-alignment' as const, baselineId: f.baseline.id, featureId: f.featureId,
    input: { modelRunId: original.id, revisionId: null } }
  f.options.review = () => ({ changes: [], issues: [], assertions: [] })
  const blocked = await f.settle((await f.execute({ ...select, requestKey: randomUUID() })).acceptedRunId!)
  expect(blocked.review).toMatchObject({ passed: false, issues: 1 })
  expect((await f.execute({ action: 'apply-alignment', runId: blocked.id, publication: 1 })).problem).toBe('validation')
  f.options.review = () => ({ changes: [], issues: [], assertions: [{
    requirement_id: 'REQ-1', result: 'Drive stops', file: 'Statecharts/Drive.dsl', element: 'Stop', code: 'to: Stopped',
  }] })
  const checked = await f.settle((await f.execute({ ...select, requestKey: randomUUID() })).acceptedRunId!)
  expect(checked.review).toMatchObject({ passed: true, publication: 1 })
  expect((await store.read())?.models[0]?.runId).toBe(original.id)
  expect((await f.execute({ action: 'apply-alignment', runId: checked.id, publication: 0 })).problem).toBe('conflict')
  const apply = { action: 'apply-alignment' as const, runId: checked.id, publication: 1 }
  expect((await f.execute(apply)).runs?.find(item => item.id === checked.id)?.alignmentReady).toBe(true)
  expect((await f.execute(apply)).ok).toBe(true)
  expect((await store.read())?.revision).toBe(2)
  expect((await store.read())?.models[0]?.artifacts.some(item => /\/(?:rounds|input\/selected)\//.test(item.path))).toBe(false)
  const artifact = checked.artifacts.find(item => item.path.endsWith('/model/Environment.dsl'))!
  await writeFile(join(f.root, artifact.path), 'Externally edited')
  expect((await f.execute({ action: 'inspect' })).runs?.find(item => item.id === checked.id))
    .toMatchObject({ stale: true, alignmentReady: false })
  const next = await f.addCandidate()
  await f.adopt(next)
  const stale = (await f.execute({ action: 'inspect' })).runs?.find(item => item.id === checked.id)
  expect(stale).toMatchObject({ stale: true, alignmentReady: false })
})

it('leaves a concurrent publication intact and requires a new relationship review before merging', async () => {
  const f = await fixture({ parallel: true })
  await f.adopt()
  f.options.review = () => ({
    schema_version: '2.0', source_function: 'Drive',
    relations: [{ source: 'Drive', target: 'Brake', relation_type: 'dependency', is_inferred: false,
      evidence: [{ section_id: '2', text: 'Drive shall stop when Brake requests stop.' }] }],
  })
  const review = () => f.execute({ action: 'start-relations', baselineId: f.baseline.id, featureId: f.featureId, requestKey: randomUUID() })
  const first = await f.settle((await review()).acceptedRunId!)
  await f.settle((await f.start(randomUUID(), f.brakeId)).acceptedRunId!)
  expect((await f.execute({ action: 'apply-relations', runId: first.id, publication: 0 })).problem).toBe('conflict')
  const rerun = await f.settle((await review()).acceptedRunId!)
  expect(rerun.review).toMatchObject({ publication: 1, passed: true })
  expect((await f.execute({ action: 'apply-relations', runId: rerun.id, publication: 1 })).ok).toBe(true)
  const store = new ModelingStore(f.root, f.id, 10_000_000)
  const publication = (await store.read())!
  const combined = JSON.parse((await store.verified(publication.relations)).toString())
  expect(combined.relations).toEqual(expect.arrayContaining([
    expect.objectContaining({ source: 'Drive', target: 'Brake' }),
    expect.objectContaining({ source: 'Brake', target: 'Drive' }),
  ]))
})

it('stores separate editor revisions, preserves originals and adopts with publication CAS', async () => {
  const convert = vi.spyOn(ModelEditorConverter.prototype, 'sync').mockImplementation(async (_kind, _grammar, draft) =>
    ({ text: draft.text, graph: { nodes: [], edges: [] }, wire: { nodes: [], transitions: [] } }))
  const validate = vi.spyOn(ModelEditorConverter.prototype, 'validate').mockResolvedValue('checked')
  try {
    const f = await fixture({ editor: true })
    await f.adopt()
    const run = await f.settle((await f.start()).acceptedRunId!)
    expect(run.state).toBe('succeeded')
    const file = 'Statecharts/Drive.dsl'
    const query = { runId: run.id, revisionId: null, file }
    const index = (await f.execute({ action: 'editor-index', runId: run.id, revisionId: null })).editor!
    expect(index.files).toContain(file)
    expect(index.text).toBeUndefined()
    const original = (await f.execute({ ...query, action: 'editor-open' })).editor!
    expect(original.languageServiceUrl).toBe('ws://127.0.0.1:3000')
    const converted = await f.execute({ ...query, action: 'editor-convert', hash: original.hash!,
      draft: { text: original.text!, changes: [] } })
    expect(converted.editor?.render).toEqual({
      kind: 'Statechart', data: JSON.stringify({ nodes: [], transitions: [] }),
    })
    expect((await f.execute({ ...query, action: 'editor-open', file: '../Drive.dsl' })).problem).toBe('invalid')
    expect((await f.service.execute({ ...query, action: 'editor-open', ...identities, workspaceId: 'denied' })).ok).toBe(false)
    const text = original.text!.replace('to: Stopped', 'to: Start')
    const request = { ...query, action: 'editor-save' as const, hash: original.hash!, expectedLatest: null,
      draft: { text, changes: [] }, layout: {} }
    const saves = await Promise.all([f.execute(request), f.execute(request)])
    expect(saves.map(result => result.ok).sort()).toEqual([false, true])
    expect(saves.find(result => !result.ok)?.problem).toBe('conflict')
    const saved = saves.find(result => result.ok)!.editor!
    const revisionId = saved.revision!.id
    const savedIndex = await f.execute({ action: 'editor-index', runId: run.id, revisionId })
    expect(savedIndex.editor).toMatchObject({ map: saved.map, files: index.files, review: saved.review })
    expect(saved.review).toEqual(['REQ-1'])
    expect(JSON.parse(saved.map!).coverage[0]).toMatchObject({ status: 'missing', artifacts: ['Statecharts/Drive.dsl#Drive'], uncovered_assertions: ['Drive stops'] })
    expect(await readFile(join(f.root, saved.revision!.path, 'model', file), 'utf8')).toBe(text)
    expect(await readFile(join(f.root, 'workbench-runs', run.id, 'model', file), 'utf8')).toBe(original.text)
    const restarted = f.createService()
    dispose.push(() => restarted.close())
    const reopened = await restarted.execute({ ...identities, ...query, action: 'editor-open', revisionId })
    expect(reopened.editor?.text).toBe(text)
    expect(reopened.editor?.adopted).toBe(null)
    const adopt = (publication: number) => f.execute({ action: 'editor-adopt', runId: run.id, revisionId, publication })
    expect((await adopt(0)).problem).toBe('conflict')
    expect((await adopt(1)).ok).toBe(true)
    expect((await f.execute({ action: 'inspect' })).runs?.[0]?.currentEditorRevision).toBe(revisionId)
    expect((await adopt(1)).problem).toBe('conflict')
    await f.adopt(await f.addCandidate())
    expect((await f.execute({ ...request, expectedLatest: revisionId })).problem).toBe('conflict')
    expect((await f.execute({ ...query, action: 'editor-open', revisionId })).editor?.text).toBe(text)
  } finally {
    convert.mockRestore()
    validate.mockRestore()
  }
}, 30000)

it('keeps a failed run editable and blocks adoption of an incomplete model', async () => {
  const convert = vi.spyOn(ModelEditorConverter.prototype, 'sync').mockImplementation(async (_kind, _grammar, draft) =>
    ({ text: draft.text, graph: { nodes: [], edges: [] }, wire: { nodes: [], transitions: [] } }))
  try {
    const f = await fixture({ editor: true })
    await f.adopt()
    f.options.failAt = 'Statechart'
    const run = await f.settle((await f.start()).acceptedRunId!)
    expect(run.state).toBe('failed')
    const query = { runId: run.id, revisionId: null, file: 'Environment.dsl' }
    const original = (await f.execute({ ...query, action: 'editor-open' })).editor!
    const request = { ...query, action: 'editor-save' as const, hash: original.hash!, expectedLatest: null,
      draft: { text: original.text! + '\n', changes: [] }, layout: {} }
    const saved = await f.execute(request)
    expect(saved.ok, saved.detail).toBe(true)
    expect(saved.editor?.map).toBeUndefined()
    const adoption = await f.execute({ action: 'editor-adopt', runId: run.id, revisionId: saved.editor!.revision!.id, publication: 0 })
    expect(adoption).toMatchObject({ ok: false, problem: 'validation', detail: 'Required DSL missing: Statechart' })
    expect(await new ModelingStore(f.root, f.id, 1_000_000).read()).toBeUndefined()
    await writeFile(join(f.root, 'workbench-runs', run.id, 'model', 'Environment.dsl'), 'External edit')
    expect((await f.execute({ ...request, expectedLatest: saved.editor!.revision!.id })).problem).toBe('changed')
  } finally { convert.mockRestore() }
}, 30000)

it('can adopt a previously saved revision with assertion-only artifact references', async () => {
  const validate = vi.spyOn(ModelEditorConverter.prototype, 'validate').mockResolvedValue('checked')
  try {
    const f = await fixture({ editor: true })
    await f.adopt()
    const run = await f.settle((await f.start()).acceptedRunId!)
    const store = new ModelEditorStore(run, new ModelingStore(f.root, f.id, 1_000_000), 1_000_000)
    const map = JSON.parse((await store.map())!)
    map.coverage[0].artifacts = ['Statecharts/Drive.dsl#Stop']
    const revision = await store.save(undefined, undefined, await store.models(), {}, JSON.stringify(map, null, 2) + '\n', [], async () => {})
    expect((await f.execute({ action: 'editor-adopt', runId: run.id, revisionId: revision.id, publication: 1 })).ok).toBe(true)
  } finally { validate.mockRestore() }
}, 30000)

it('validates parse outputs once, records failures and continues through publication without another model request', async () => {
  const f = await fixture()
  await f.adopt()
  f.options.invalidParse = true
  const started = await f.start()
  const run = await f.settle(started.acceptedRunId!)
  expect(run.state, run.detail).toBe('succeeded')
  expect(f.calls).toEqual({ execute: ['parse', 'Environment', 'ExternalScenario', 'Statechart'],
    requirements: [false, true], registry: 1, syntax: ['Environment', 'ExternalScenario', 'Statechart'] })
  expect(run.validationIssues).toBe(2)
  const report = JSON.parse(await readFile(join(f.root, 'workbench-runs', run.id, 'validation.json'), 'utf8'))
  expect(report).toMatchObject({ passed: false, policy: 'continue', issues: [
    { stage: 'parse', path: 'entity_registry.json', detail: 'Invalid entity shape' },
    { stage: 'parse', path: 'if-then.md', detail: expect.stringContaining('if-then.md needs IF') },
  ] })
  expect((await new ModelingStore(f.root, f.id, 1_000_000).read())?.runId).toBe(run.id)
}, 30000)

it.each(['Environment', 'ExternalScenario', 'Statechart', 'DialogMap'] as const)('continues after one failed %s syntax check', async kind => {
  const f = await fixture()
  await f.adopt()
  f.options.dialog = true
  f.options.invalidSyntax = kind
  const run = await f.settle((await f.start()).acceptedRunId!)
  expect(run).toMatchObject({ state: 'succeeded', stage: 'finished', validationIssues: 1 })
  expect(f.calls.execute).toEqual(['parse', 'Environment', 'ExternalScenario', 'Statechart', 'DialogMap'])
  expect(f.calls.syntax).toEqual(['Environment', 'ExternalScenario', 'Statechart', 'DialogMap'])
  const report = JSON.parse(await readFile(join(f.root, 'workbench-runs', run.id, 'validation.json'), 'utf8'))
  expect(report).toMatchObject({ passed: false, issues: [{ stage: kind, detail: `Invalid ${kind} syntax` }] })
  const map = JSON.parse(await readFile(join(f.root, 'workbench-runs', run.id, 'model/requirement_dsl_map.json'), 'utf8'))
  expect(map.coverage[0].status).toBe(kind === 'Statechart' ? 'missing' : 'covered')
}, 30000)

it('publishes after cross-file, evidence and final contract failures without retrying any stage', async () => {
  const f = await fixture()
  await f.adopt()
  f.options.invalid = true
  f.options.invalidEvidence = true
  f.options.invalidFinalContract = true
  const run = await f.settle((await f.start()).acceptedRunId!)
  expect(run).toMatchObject({ state: 'succeeded', stage: 'finished', validationIssues: 3, gaps: 1 })
  expect(f.calls.execute).toEqual(['parse', 'Environment', 'ExternalScenario', 'Statechart'])
  expect(f.calls.requirements).toEqual([false, true])
  const report = JSON.parse(await readFile(join(f.root, 'workbench-runs', run.id, 'validation.json'), 'utf8'))
  expect(report.issues.map((issue: { detail: string }) => issue.detail)).toEqual([
    expect.stringContaining('does not declare Interaction Unknown'),
    expect.stringContaining('Unverified DSL location or assertion'),
    'Invalid final DSL contract',
  ])
  const map = JSON.parse(await readFile(join(f.root, 'workbench-runs', run.id, 'model/requirement_dsl_map.json'), 'utf8'))
  expect(map.coverage[0]).toMatchObject({ status: 'missing', artifacts: ['Statecharts/Drive.dsl#Drive'], assertions: [] })
  const restarted = f.createService()
  dispose.push(() => restarted.close())
  f.records.set(run.id, { ...run, state: 'running', stage: 'publish' })
  await restarted.recover()
  expect((await restarted.execute({ ...identities, action: 'inspect' })).runs?.[0])
    .toMatchObject({ state: 'succeeded', validationIssues: 3 })
}, 30000)

it.each(['malformed', 'missing'])('continues with %s parse outputs and records unavailable mapping without inventing requirements', async mode => {
  const f = await fixture()
  await f.adopt()
  f.options.corruptRequirements = mode === 'malformed'
  if (mode === 'missing') f.options.omit = ['requirements.json', 'entity_registry.json', 'if-then.md', 'relation_delta.json',
    'ExternalScenarios/stop.dsl', 'ExternalScenario.evidence.json']
  const run = await f.settle((await f.start()).acceptedRunId!)
  expect(run.state, run.detail).toBe('succeeded')
  expect(f.calls.execute).toEqual(['parse', 'Environment', 'ExternalScenario', 'Statechart'])
  expect(run.validationIssues).toBeGreaterThan(0)
  const report = JSON.parse(await readFile(join(f.root, 'workbench-runs', run.id, 'validation.json'), 'utf8'))
  expect(report).toMatchObject({ passed: false, mappingAvailable: false })
  const map = JSON.parse(await readFile(join(f.root, 'workbench-runs', run.id, 'model/requirement_dsl_map.json'), 'utf8'))
  expect(map).toMatchObject({ run_id: run.id, feature_id: f.featureId, coverage: [] })
  expect((await new ModelingStore(f.root, f.id, 1_000_000).read())?.runId).toBe(run.id)
}, 30000)

it.each([false, true])('retains existing relation contributions when the new delta is invalid (previous publication: %s)', async published => {
  const f = await fixture()
  await f.adopt()
  const previous = published ? await f.settle((await f.start()).acceptedRunId!) : undefined
  f.options.invalidDelta = true
  const run = await f.settle((await f.start()).acceptedRunId!)
  expect(run).toMatchObject({ state: 'succeeded', validationIssues: 1, relationIssues: 1 })
  const publication = (await new ModelingStore(f.root, f.id, 1_000_000).read())!
  expect(publication.runId).toBe(run.id)
  const relations = JSON.parse(await readFile(join(f.root, publication.relations.path), 'utf8'))
  expect(relations.relations.map((edge: { relation_type: string }) => edge.relation_type))
    .toEqual(published ? ['inclusion', 'dependency'] : ['inclusion'])
  expect(relations.consistency_issues[0]).toMatchObject({ source_run_id: previous?.id ?? null })
}, 30000)

it('persists deletion of completed and failed records while preserving published artifacts and request deduplication', async () => {
  const f = await fixture()
  await f.adopt()
  const key = randomUUID()
  const run = await f.settle((await f.start(key)).acceptedRunId!)
  expect(run.state).toBe('succeeded')
  const publication = new ModelingStore(f.root, f.id, 1_000_000)
  const published = await publication.read()
  const artifact = run.artifacts.find(item => item.path.endsWith('/model/requirements.json'))!
  const original = await readFile(join(f.root, artifact.path), 'utf8')
  const deletion = { action: 'delete-run', runId: run.id } as const
  expect(await f.execute(deletion)).toMatchObject({ ok: true, deletedRunId: run.id, runs: [] })
  const deleted = f.records.get(run.id)!
  expect(deleted.deletedAt).toBeTruthy()
  expect(await f.execute(deletion)).toMatchObject({ ok: true, deletedRunId: run.id, runs: [] })
  expect((await f.execute({ action: 'inspect' })).runs).toEqual([])
  expect(f.records.get(run.id)?.sequence).toBe(deleted.sequence)
  expect((await f.start(key)).acceptedRunId).toBe(run.id)
  expect((await f.execute({ action: 'artifact', runId: run.id, path: artifact.path })).content).toBe(original)
  expect(await publication.read()).toEqual(published)

  const restarted = f.createService()
  dispose.push(() => restarted.close())
  await restarted.recover()
  expect(await restarted.execute({ ...identities, action: 'inspect' })).toMatchObject({ ok: true, runs: [] })
  f.options.failAt = 'Statechart'
  const failed = await f.settle((await f.start()).acceptedRunId!)
  expect(failed.state).toBe('failed')
  expect(await f.execute({ action: 'delete-run', runId: failed.id })).toMatchObject({ ok: true, deletedRunId: failed.id, runs: [] })
  expect((await f.execute({ action: 'inspect' })).runs).toEqual([])
  expect(f.records.get(failed.id)?.deletedAt).toBeTruthy()
  expect(await publication.read()).toEqual(published)
}, 30000)

it('acknowledges a committed deletion even when the unrelated baseline index cannot be inspected', async () => {
  const f = await fixture()
  await f.adopt()
  const run = await f.settle((await f.start()).acceptedRunId!)
  const index = f.baseline.artifacts.find(item => item.path.endsWith('/index.json'))!
  const path = join(f.root, index.path)
  await writeFile(path, (await readFile(path, 'utf8')) + '\n')
  expect((await f.execute({ action: 'inspect' })).problem).toBe('changed')
  expect(await f.execute({ action: 'delete-run', runId: run.id })).toEqual({ ok: true, deletedRunId: run.id })
  expect(f.records.get(run.id)?.deletedAt).toBeTruthy()
}, 30000)

it('rejects deleting live, interrupted and cancelled records or records owned by another project', async () => {
  const f = await fixture()
  await f.adopt()
  f.options.pause = true
  const id = (await f.start()).acceptedRunId!
  await f.waiting
  const deletion = { action: 'delete-run', runId: id } as const
  expect((await f.execute(deletion)).problem).toBe('run-not-deletable')
  expect(await f.service.execute({ ...identities, ...deletion, workspaceId: 'denied' }))
    .toMatchObject({ ok: false, problem: 'unbound' })
  await f.execute({ action: 'cancel', runId: id })
  const cancelled = await f.settle(id)
  for (const state of ['queued', 'running', 'cancelling', 'cancelled', 'interrupted'] as const) {
    f.records.set(id, { ...cancelled, state })
    expect((await f.execute(deletion)).problem).toBe('run-not-deletable')
    expect(f.records.get(id)?.deletedAt).toBeUndefined()
  }
  f.records.set(id, { ...cancelled, state: 'failed', projectId: randomUUID() })
  expect((await f.execute(deletion)).problem).toBe('identity')
  expect(f.records.get(id)?.deletedAt).toBeUndefined()
}, 30000)

it('gives Environment a full hour after parsing and records any timeout against that stage', async () => {
  const f = await fixture()
  await f.adopt()
  let releaseParse!: () => void
  let enteredEnvironment!: (signal: AbortSignal) => void
  const parseGate = new Promise<void>(resolve => { releaseParse = resolve })
  const environmentSignal = new Promise<AbortSignal>(resolve => { enteredEnvironment = resolve })
  f.options.beforeParse = () => parseGate
  f.options.beforeEnvironment = async signal => {
    signal.throwIfAborted()
    enteredEnvironment(signal)
    await new Promise<void>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  }
  const minute = 60_000
  let runId!: string
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    runId = (await f.start()).acceptedRunId!
    await f.waiting
    vi.advanceTimersByTime(50 * minute)
    releaseParse()
    const signal = await environmentSignal
    vi.advanceTimersByTime(60 * minute - 1)
    expect(signal.aborted).toBe(false)
    vi.advanceTimersByTime(1)
    expect(signal.aborted).toBe(true)
  } finally {
    releaseParse()
    vi.useRealTimers()
  }
  const run = await f.settle(runId)
  expect(run).toMatchObject({
    state: 'failed', stage: 'Environment', completed: ['snapshot', 'parse'], problem: 'timeout',
    detail: 'Modeling stage Environment exceeded 3600 seconds',
  })
  expect(JSON.parse(await readFile(join(f.root, 'workbench-runs', runId, 'failure.json'), 'utf8')))
    .toMatchObject({ stage: 'Environment', problem: 'timeout' })
  expect(await new ModelingStore(f.root, f.id, 1_000_000).read()).toBeUndefined()
}, 30000)

it('admits only an adopted baseline, deduplicates submission and preserves the publication on execution failure', async () => {
  const f = await fixture()
  expect((await f.service.execute({ action: 'inspect', workspaceId: 'other', sessionId: 's1' })).problem).toBe('unbound')
  expect((await f.start()).problem).toBe('unreviewed')
  await f.adopt()
  const key = randomUUID()
  const first = (await f.start(key)).acceptedRunId!
  expect((await f.start(key)).acceptedRunId).toBe(first)
  const result = await f.settle(first)
  expect(f.service.executionSessions({ projectId: f.id, root: f.root })).toEqual([{ sessionId: 'controlled-session', runId: first }])
  expect(f.service.executionSessions({ projectId: f.id, root: '/other-project' })).toEqual([])
  expect(result.state, result.detail).toBe('succeeded')
  const manifest = new ModelingStore(f.root, f.id, 1_000_000)
  const published = (await manifest.read())!
  const relations = JSON.parse(await readFile(join(f.root, published.relations.path), 'utf8'))
  expect(relations.relations.map((edge: { relation_type: string }) => edge.relation_type)).toEqual(['inclusion', 'dependency'])
  expect((await f.execute({ action: 'artifact', runId: first, path: '../other.md' })).problem).toBe('invalid')
  f.options.failAt = 'Statechart'
  const failed = await f.settle((await f.start()).acceptedRunId!)
  expect(failed).toMatchObject({ state: 'failed', problem: 'model', detail: 'Execution failed at Statechart' })
  expect((await manifest.read())?.runId).toBe(first)
  f.options.failAt = undefined
  f.options.edge = false
  f.options.dialog = true
  const replacement = await f.settle((await f.start()).acceptedRunId!)
  expect(replacement.state, replacement.detail).toBe('succeeded')
  expect(replacement.artifacts.some(item => item.path.endsWith('/DialogMaps/entry.dsl'))).toBe(true)
  const current = (await manifest.read())!
  expect(JSON.parse(await readFile(join(f.root, current.relations.path), 'utf8')).relations).toHaveLength(1)
  expect((await f.execute({ action: 'inspect' })).runs?.find(item => item.id === first)?.stale).toBe(true)
  await f.adopt(await f.addCandidate())
  expect((await f.execute({ action: 'inspect' })).runs?.find(item => item.id === replacement.id)?.stale).toBe(true)
  f.records.set(first, { ...result, state: 'running', stage: 'publish' })
  await f.service.recover()
  expect(f.records.get(first)?.state).toBe('succeeded')
}, 45000)

it('waits for cancellation and reconciles an orphan without publishing its files', async () => {
  const f = await fixture()
  await f.adopt()
  f.options.pause = true
  const id = (await f.start()).acceptedRunId!
  await f.waiting
  expect((await f.start()).problem).toBe('unsettled')
  await f.execute({ action: 'cancel', runId: id })
  const result = await f.settle(id)
  expect(result.state).toBe('cancelled')
  f.records.set(id, { ...result, state: 'running' })
  await f.service.recover()
  expect(f.records.get(id)?.state).toBe('interrupted')
  await f.execute({ action: 'reconcile', runId: id })
  expect(f.records.get(id)?.state).toBe('cancelled')
  expect(await new ModelingStore(f.root, f.id, 1_000_000).read()).toBeUndefined()
}, 30000)

it('rejects a concurrent publication when the winning contribution changes the other feature’s relationship inputs', async () => {
  const f = await fixture({ parallel: true })
  await f.adopt()
  const entered = new Set<string>()
  let release!: () => void
  const barrier = new Promise<void>(resolve => { release = resolve })
  f.options.beforeParse = async ({ run }) => {
    entered.add(run.feature.id)
    await barrier
  }
  const key = randomUUID()
  let runIds: string[]
  try {
    const [drive, brake] = await Promise.all([f.start(key), f.start(randomUUID(), f.brakeId)])
    expect(drive.ok, drive.detail).toBe(true)
    expect(brake.ok, brake.detail).toBe(true)
    runIds = [drive.acceptedRunId!, brake.acceptedRunId!]
    await expect.poll(() => entered.size).toBe(2)
    expect(new Set(runIds.map(id => f.records.get(id)?.executionSessionId)).size).toBe(2)
    expect((await f.start(key)).acceptedRunId).toBe(drive.acceptedRunId)
    expect((await f.start()).problem).toBe('unsettled')
  } finally { release() }
  const completed = await Promise.all(runIds.map(f.settle))
  const winner = completed.find(row => row.state === 'succeeded')
  expect(winner).toBeDefined()
  expect(completed.find(row => row.state === 'failed')).toMatchObject({ problem: 'conflict', detail: 'Relations used by this feature changed' })
  const publication = await new ModelingStore(f.root, f.id, 1_000_000).read()
  expect(publication?.revision).toBe(1)
  expect(publication?.models.map(model => model.runId)).toEqual([winner!.id])
  const relations = JSON.parse(await readFile(join(f.root, publication!.relations.path), 'utf8'))
  expect(relations.contributions).toHaveLength(1)
  expect(relations.relations).toHaveLength(2)
}, 30000)

it('cancels one concurrent feature while the other finishes and publishes', async () => {
  const f = await fixture({ parallel: true })
  await f.adopt()
  f.options.beforeParse = async ({ run, signal }) => {
    if (run.feature.id === f.featureId) {
      signal.throwIfAborted()
      await new Promise<void>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    }
  }
  const [drive, brake] = await Promise.all([f.start(), f.start(randomUUID(), f.brakeId)])
  await f.waiting
  await f.execute({ action: 'cancel', runId: drive.acceptedRunId! })
  const [cancelled, completed] = await Promise.all([f.settle(drive.acceptedRunId!), f.settle(brake.acceptedRunId!)])
  expect(cancelled.state).toBe('cancelled')
  expect(completed.state, completed.detail).toBe('succeeded')
  const published = await new ModelingStore(f.root, f.id, 1_000_000).read()
  expect(published?.models.map(model => model.featureId)).toEqual([f.brakeId])
}, 30000)

it('recovers a failed commit once after an unrelated publication and reconciles it after restart', async () => {
  const f = await fixture({ parallel: true, editor: true })
  await f.adopt()
  f.options.edge = false
  const store = new ModelingStore(f.root, f.id, 1_000_000)
  const blocked = vi.spyOn(ModelingStore.prototype, 'publish').mockResolvedValueOnce(false)
  let failed: ModelingRun
  try { failed = await f.settle((await f.start()).acceptedRunId!) }
  finally { blocked.mockRestore() }
  expect(failed).toMatchObject({ state: 'failed', stage: 'publish' })
  const other = await f.settle((await f.start(randomUUID(), f.brakeId)).acceptedRunId!)
  const previous = await store.read()
  expect(previous?.runId).toBe(other.id)
  const calls = [...f.calls.execute]
  const request = { action: 'recover-publication' as const, runId: failed.id, requestKey: randomUUID(), acceptIdentities: [] }
  const [a, b] = await Promise.all([f.execute(request), f.execute({ ...request, requestKey: randomUUID() })])
  expect(a.ok, a.detail).toBe(true)
  expect(b.acceptedRunId).toBe(a.acceptedRunId)
  const result = f.records.get(a.acceptedRunId!)!
  expect(result).toMatchObject({ state: 'succeeded', recoveredFrom: failed.id, requirementsRunId: failed.id })
  expect(result.artifacts.some(ref => ref.path.includes('/validators/'))).toBe(true)
  expect((await store.read())?.models).toContainEqual(previous!.models[0])
  expect(await store.readRevision(2)).toMatchObject({ runId: result.id })
  expect(f.calls.execute).toEqual(calls)
  expect(f.records.get(failed.id)).toEqual(failed)
  for (const ref of failed.artifacts) await store.verified(ref)
  f.records.set(result.id, { ...result, state: 'running', stage: 'publish' })
  const restarted = f.createService()
  try {
    await restarted.recover()
    expect(f.records.get(result.id)?.state).toBe('succeeded')
  } finally { await restarted.close() }
})

it.each(['artifact', 'editor'])('blocks recovery after the registered %s changes', async change => {
  const f = await fixture()
  await f.adopt()
  const initial = await f.settle((await f.start()).acceptedRunId!)
  const store = new ModelingStore(f.root, f.id, 1_000_000)
  const blocked = vi.spyOn(ModelingStore.prototype, 'publish').mockResolvedValueOnce(false)
  let failed: ModelingRun
  try { failed = await f.settle((await f.start()).acceptedRunId!) }
  finally { blocked.mockRestore() }
  const prev = (await store.read())!
  if (change === 'artifact') {
    await writeFile(join(f.root, 'workbench-runs', failed.id, 'validation.json'), '{}')
  } else {
    const writer = randomUUID()
    f.records.set(writer, { ...initial, id: writer })
    await store.publish(1, { ...prev, revision: 2, runId: writer, models: [{ ...prev.models[0]!, editorRevisionId: randomUUID() }] }, async () => {})
  }
  const before = await store.read()
  const result = await f.execute({ action: 'recover-publication', runId: failed.id, requestKey: randomUUID(), acceptIdentities: [] })
  expect(result.problem).toBe(change === 'artifact' ? 'changed' : 'conflict')
  expect(await store.read()).toEqual(before)
})

it('rejects a relation revision that changed after admission and leaves its winning publication intact', async () => {
  const f = await fixture()
  await f.adopt()
  const first = await f.settle((await f.start()).acceptedRunId!)
  expect(first.state, first.detail).toBe('succeeded')
  const store = new ModelingStore(f.root, f.id, 1_000_000)
  const previous = (await store.read())!
  const winner = { ...previous, revision: 2, runId: randomUUID() }
  f.options.beforeParse = async () => { expect(await store.publish(1, winner, async () => {})).toBe(true) }
  const next = await f.settle((await f.start()).acceptedRunId!)
  expect(next).toMatchObject({ state: 'failed', problem: 'conflict' })
  expect((await store.read())?.runId).toBe(winner.runId)
}, 30000)
