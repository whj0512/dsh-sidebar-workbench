import { randomUUID } from 'node:crypto'
import { useState } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { ModelingPanel } from '../src/client/features/models/ModelingPanel.tsx'
import { en, zh } from '../src/client/i18n/locales.ts'
import { initialView, type View } from '../src/client/state/view-store.ts'
import type { ModelingAction, ModelingResult, ModelingRunView } from '../src/shared/modeling-api.ts'

afterEach(cleanup)

it('opens the selected repair run without displaying a batch queue in run details', async () => {
  const t: TranslateNS<'sidebarWorkbench'> = (key, params) => (en[key as keyof typeof en] ?? key)
    .replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name] ?? ''))
  const baseline = { id: randomUUID(), label: 'V1' }
  const fullBatchId = randomUUID()
  const repairBatchId = randomUUID()
  const runs: ModelingRunView[] = ['First feature', 'Second feature'].map((name, index) => ({
    id: randomUUID(), baselineId: baseline.id, materialLabel: baseline.label, feature: { id: randomUUID(), name, requirementId: null },
    operation: index ? 'alignment' : undefined, repairKind: index ? 'local' : 'rebuild',
    state: 'running', stage: index ? 'alignment' : 'parse', sequence: 1, updatedAt: `2026-11-27T17:00:0${1 - index}.000Z`,
    artifacts: [], completed: ['snapshot'], stale: false, batchId: index ? repairBatchId : fullBatchId,
    executionSessionId: `execution-${index}`,
  }))
  const batches = runs.map((run, index): NonNullable<ModelingResult['batches']>[number] => ({
    id: run.batchId!, baselineId: baseline.id, materialLabel: baseline.label, operation: index ? 'repair' : 'full', createdAt: run.updatedAt,
    items: [{ name: run.feature.name, featureId: run.feature.id, state: 'running', step: 'alignment', key: randomUUID(), runId: run.id }],
  }))
  const remote = vi.fn(async (): Promise<ModelingResult> => ({ ok: true, available: true, baseline, runs, batches }))
  const openSession = vi.fn()
  function Panel() {
    const [view, setView] = useState<View>({ ...initialView, page: 'modeling-run', modelingBatch: repairBatchId, modelingFeature: runs[1]!.feature.id })
    return (
      <ModelingPanel
        t={t}
        view={view}
        change={patch => setView(previous => ({ ...previous, ...patch }))}
        remote={remote}
        openFile={() => {}}
        openSession={openSession}
      />
    )
  }
  render(
    <Panel />
  )
  const picker = await screen.findByRole('button', { name: en.run })
  expect(picker.textContent).toContain('Second feature')
  expect(within(picker).getByText(en.modelingRepairDslHint)).toBeTruthy()
  expect(screen.queryByRole('heading', { name: en.batchQueue })).toBeNull()
  expect(screen.queryByRole('combobox', { name: en.batchQueue })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: en.modelingOpenSession }))
  expect(openSession).toHaveBeenLastCalledWith('execution-1')
  fireEvent.click(picker)
  const rebuild = await screen.findByRole('menuitem', { name: t('modelingSelectRun', { name: runs[0]!.feature.name, id: runs[0]!.id }) })
  expect(within(rebuild).getByText(en.modelingFullRebuildHint)).toBeTruthy()
  fireEvent.click(rebuild)
  expect(within(picker).getByText(en.modelingFullRebuildHint)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: en.modelingOpenSession }))
  expect(openSession).toHaveBeenLastCalledWith('execution-0')
})

it.each(['context', 'dsl'])('starts Agent repair from a %s alignment blocker', async kind => {
  const t: TranslateNS<'sidebarWorkbench'> = key => en[key as keyof typeof en] ?? key
  const modelId = randomUUID()
  const reviewId = randomUUID()
  const baseline = { id: randomUUID(), label: 'V1' }
  const feature = { id: randomUUID(), name: 'Brake', requirementId: null }
  const file = 'Statecharts/Brake.dsl'
  const source = 'project/source.md'
  const path = `workbench-runs/${reviewId}/alignment_result.json`
  const requirements = `workbench-runs/${reviewId}/model/requirements.json`
  const artifact = (path: string) => ({ path, sha256: 'a'.repeat(64) })
  const common = { baselineId: baseline.id, materialLabel: baseline.label, feature, state: 'succeeded' as const, stage: 'finished' as const,
    sequence: 1, updatedAt: '2026-11-22T04:00:00.000Z', completed: [], stale: false }
  const model: ModelingRunView = { ...common, id: modelId, currentModel: true, artifacts: [artifact(`workbench-runs/${modelId}/model/${file}`)] }
  const review: ModelingRunView = { ...common, id: reviewId, operation: 'alignment', artifacts: [artifact(path), artifact(requirements),
    artifact(`workbench-runs/${reviewId}/alignment_report.md`)],
    alignmentInput: { modelRunId: modelId, revisionId: null }, review: { passed: false, report: path, publication: 1, changes: 0, issues: 1 } }
  const remote = vi.fn(async (request: ModelingAction): Promise<ModelingResult> => {
    if (request.action === 'artifact') return { ok: true, content: JSON.stringify({ source, issues: kind === 'context'
      ? [{ category: 'validation', message: 'requirements[0].source_location.section 章节不一致；需 Context 回调修正。', requirementId: 'REQ-1', blocking: true }]
      : [{ message: 'Use a declared Statechart state', file, line: 2, requirementId: 'REQ-1', blocking: true }] }) }
    if (request.action === 'editor-index') return { ok: true, editor: { files: [file] } }
    if (request.action === 'editor-open' || request.action === 'start-repair') return { ok: false, problem: 'validation' }
    return { ok: true, available: true, baseline, features: [feature], runs: [model, review], pollIntervalMs: 60000 }
  })
  const openFile = vi.fn()
  function Panel() {
    const [view, setView] = useState<View>({ ...initialView, page: 'modeling-run', modelingRun: reviewId })
    return (
      <ModelingPanel
        t={t}
        view={view}
        change={patch => setView(value => ({ ...value, ...patch }))}
        remote={remote}
        openFile={openFile}
      />
    )
  }
  render(
    <Panel />
  )
  const result = within(await screen.findByRole('region', { name: en.modelingAlignmentResults }))
  await result.findByRole('heading', { name: en.modelingRepairTitle })
  expect(result.getByRole('button', { name: en.modelingRepairAgent, description: en.modelingRepairDslHint })).toBeTruthy()
  expect(!!result.queryByRole('button', { name: en.modelingFullRebuild, description: en.modelingFullRebuildHint })).toBe(kind === 'context')
  expect(result.queryByRole('button', { name: en.modelingReviewAlignmentApply })).toBeNull()
  fireEvent.click(result.getByRole('button', { name: en.modelingRepairAgent }))
  await waitFor(() => expect(remote).toHaveBeenCalledWith(expect.objectContaining({ action: 'start-repair', runId: reviewId })))
  if (kind === 'context') {
    expect(result.getByText(en.modelingRebuildReasons)).toBeTruthy()
    expect(result.getByText(/REQ-1 · source_location\.section/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: en.modelingAlignmentRepeat })).toBeNull()
    fireEvent.click(result.getByRole('button', { name: en.modelingRepairRequirements }))
    expect(openFile).toHaveBeenCalledWith(requirements)
  } else {
    const item = within(result.getByText('Use a declared Statechart state').closest('li')!)
    fireEvent.click(item.getByRole('button', { name: en.modelingRepairDsl }))
    await waitFor(() => expect(remote).toHaveBeenCalledWith({ action: 'editor-open', runId: modelId, revisionId: null, file }))
  }
})

it('preserves the controls above the workbook actions and omits the report below them', async () => {
  const t: TranslateNS<'sidebarWorkbench'> = (key, params) => (en[key as keyof typeof en] ?? key)
    .replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name] ?? ''))
  const baseline = { id: randomUUID(), label: 'V1' }
  const feature = { id: randomUUID(), name: 'Brake', requirementId: null }
  const modelRunId = randomUUID()
  const runId = randomUUID()
  const artifact = (name: string) => ({ path: `workbench-runs/${runId}/testcase/${name}`, sha256: 'a'.repeat(64) })
  const testcase = { workbook: artifact('测试用例.xlsx'), mapping: artifact('requirement_testcase_map.json'), report: artifact('validation.json') }
  const base = { baselineId: baseline.id, materialLabel: baseline.label, feature, state: 'succeeded' as const, stage: 'finished' as const,
    sequence: 1, updatedAt: '2026-11-22T04:00:00.000Z', artifacts: [], completed: [], stale: false }
  const remote = vi.fn(async (request: ModelingAction): Promise<ModelingResult> => {
    if (request.action === 'testcase-result') {
      expect(request.runId).toBe(runId)
      return { ok: true, testcaseReport: {
        cases: [{ id: 'TC-1', name: 'Apply brake', condition: 'Vehicle moving', steps: ['Press the pedal'],
          results: ['Vehicle stops'], traces: [{ location: '2', text: 'Vehicle stops' }] }],
        coverage: [{ requirementId: 'REQ-1', status: 'covered', reason: '', source: 'source.md', startLine: 2, endLine: 2,
          sourceText: 'Vehicle stops', dsl: [], assertions: [{ caseId: 'TC-1', index: 1, text: 'Vehicle stops' }], uncovered: [] }],
      } }
    }
    if (request.action === 'testcase-download') {
      expect(request.runId).toBe(runId)
      return { ok: true, workbookBase64: 'UEs=' }
    }
    return { ok: true, available: true, baseline, features: [feature], modelingMaxConcurrency: 1, pollIntervalMs: 60_000, runs: [
      { ...base, id: modelRunId, operation: 'alignment', currentModel: true, alignmentReady: true, reviewApplied: true },
      { ...base, id: runId, operation: 'tests', testcase, testModelRunId: modelRunId },
    ] }
  })
  const openFile = vi.fn()
  function Panel() {
    const [view, setView] = useState<View>({ ...initialView, page: 'tests' })
    return (
      <ModelingPanel
        t={t}
        view={view}
        change={patch => setView(current => ({ ...current, ...patch }))}
        remote={remote}
        openFile={openFile}
      />
    )
  }
  render(
    <Panel />
  )
  const open = await screen.findByRole('button', { name: 'Open Excel' })
  const actionRow = open.parentElement!
  const panel = actionRow.parentElement!
  const controls = within(panel)
  expect(controls.getByRole('combobox', { name: en.modelingFeatures })).toBeTruthy()
  expect(controls.getByRole('combobox', { name: en.testcaseHistory })).toBeTruthy()
  expect(controls.getByRole('button', { name: en.testcaseRegenerate })).toBeTruthy()
  expect(controls.getByRole('button', { name: en.issues })).toBeTruthy()
  expect(panel.lastElementChild).toBe(actionRow)
  expect(within(actionRow).getAllByRole('button')).toHaveLength(2)
  await waitFor(() => expect((open as HTMLButtonElement).disabled).toBe(false))
  expect(controls.queryByText('1 of 1 testable requirements covered')).toBeNull()
  expect(controls.queryByText(/Apply brake/)).toBeNull()
  expect(controls.queryByRole('button', { name: en.testcaseCoverage })).toBeNull()
  fireEvent.click(open)
  expect(openFile).toHaveBeenCalledWith(testcase.workbook.path)
  const download = vi.fn()
  const createObjectURL = vi.fn(() => 'blob:workbook')
  const revokeObjectURL = vi.fn()
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = createObjectURL
    static revokeObjectURL = revokeObjectURL
  })
  const anchor = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    download(this.download)
  })
  try {
    fireEvent.click(within(actionRow).getByRole('button', { name: 'Download Excel' }))
    await waitFor(() => expect(download).toHaveBeenCalledWith('测试用例.xlsx'))
    await waitFor(() => expect(revokeObjectURL).toHaveBeenCalledWith('blob:workbook'), { timeout: 2000 })
  } finally {
    anchor.mockRestore()
    vi.unstubAllGlobals()
  }
})

function fixture(dictionary = en, validationIssues?: number) {
  const t: TranslateNS<'sidebarWorkbench'> = (key, params) => {
    const template = dictionary[key as keyof typeof dictionary] ?? key
    return template.replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name] ?? ''))
  }
  const baseline = { id: randomUUID(), label: 'V1' }
  const states = ['running', 'queued', 'cancelling', 'succeeded', 'failed', 'interrupted', 'cancelled'] as const
  const runs: ModelingRunView[] = states.map((state, index) => ({
    id: randomUUID(), baselineId: baseline.id, materialLabel: baseline.label,
    feature: { id: randomUUID(), name: `Feature ${state}`, requirementId: null },
    state, stage: state === 'succeeded' ? 'finished' : 'parse', sequence: 1,
    updatedAt: `2026-11-21T10:00:0${6 - index}.000Z`, artifacts: [], completed: ['snapshot'],
    stale: false, ...(state === 'failed' ? { problem: 'timeout', detail: 'Parse exceeded its time limit' } : {}),
    ...(state === 'succeeded' && validationIssues !== undefined ? { validationIssues } : {}),
  }))
  let visible = [...runs].reverse()
  const remote = vi.fn(async (request: ModelingAction): Promise<ModelingResult> => {
    if (request.action === 'delete-run') {
      visible = visible.filter(run => run.id !== request.runId)
      return { ok: true, deletedRunId: request.runId }
    }
    return { ok: true, available: true, runs: visible, baseline, features: [], pollIntervalMs: 60_000 }
  })
  function Panel() {
    const [view, setView] = useState<View>({ ...initialView, page: 'modeling-run' })
    return (
      <ModelingPanel
        t={t}
        view={view}
        change={patch => setView(current => ({ ...current, ...patch }))}
        remote={remote}
        openFile={() => {}}
      />
    )
  }
  render(
    <Panel />
  )
  return { t, runs, remote }
}

it.each([en, zh])('renders the latest five runs with status-specific content and expands older history', async dictionary => {
  const { t, runs } = fixture(dictionary)
  const trigger = await screen.findByRole('button', { name: dictionary.run })
  expect(trigger.getAttribute('aria-expanded')).toBe('false')
  expect(screen.queryByRole('region', { name: dictionary.run })).toBeNull()
  fireEvent.click(trigger)
  const history = within(await screen.findByRole('region', { name: dictionary.run }))
  const items = history.getAllByRole('listitem')
  expect(items).toHaveLength(5)
  expect(items.map(item => item.getAttribute('data-state'))).toEqual(['running', 'queued', 'cancelling', 'succeeded', 'failed'])
  expect(history.getByRole('progressbar', { name: dictionary.modelingProgress }).getAttribute('value')).toBe('1')
  expect(history.getByText(dictionary.modelingRunQueued)).toBeTruthy()
  expect(history.getByText(dictionary.modelingRunCancelling)).toBeTruthy()
  expect(history.getByText(t('modelingIssuesSummary', { gaps: 0, relations: 0 }))).toBeTruthy()
  expect(history.getByText(`${dictionary.modelingStage_parse} · ${dictionary.modelingError_timeout}`).getAttribute('title'))
    .toBe('Parse exceeded its time limit')
  expect(history.getAllByRole('button', { name: /^(Delete run|删除)/ })).toHaveLength(2)

  fireEvent.click(history.getByRole('button', { name: t('modelingOlderRuns', { count: 2 }) }))
  expect(history.getAllByRole('listitem')).toHaveLength(7)
  expect(history.getByText(dictionary.modelingReconcile)).toBeTruthy()
  expect(history.getByText(t('modelingRunCancelled', { stage: dictionary.modelingStage_parse }))).toBeTruthy()
  fireEvent.click(history.getByRole('menuitem', { name: t('modelingSelectRun', { name: runs[6]!.feature.name, id: runs[6]!.id }) }))
  expect(screen.getByText(runs[6]!.id)).toBeTruthy()
  expect(screen.queryByRole('menu')).toBeNull()
  fireEvent.click(trigger)
  const reopened = within(await screen.findByRole('region', { name: dictionary.run }))
  fireEvent.click(reopened.getByRole('button', { name: dictionary.modelingRecentRuns }))
  expect(reopened.getAllByRole('listitem')).toHaveLength(5)
})

it('closes the run selector with Escape or an outside click and returns keyboard focus', async () => {
  fixture()
  const trigger = await screen.findByRole('button', { name: en.run })
  trigger.focus()
  fireEvent.click(trigger)
  await screen.findByRole('menu')
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
  expect(screen.queryByRole('menu')).toBeNull()
  expect(document.activeElement).toBe(trigger)
  fireEvent.click(trigger)
  await screen.findByRole('menu')
  fireEvent.pointerDown(document.body)
  expect(screen.queryByRole('menu')).toBeNull()
  expect(trigger.getAttribute('aria-expanded')).toBe('false')
})

it.each([en, zh])('shows advisory validation issues in both completed history and run details', async dictionary => {
  const { t, runs } = fixture(dictionary, 3)
  fireEvent.click(await screen.findByRole('button', { name: dictionary.run }))
  const history = within(await screen.findByRole('region', { name: dictionary.run }))
  const notice = t('modelingValidationIssues', { count: 3 })
  expect(history.getByText(notice)).toBeTruthy()
  const run = runs[3]!
  fireEvent.click(history.getByRole('menuitem', { name: t('modelingSelectRun', { name: run.feature.name, id: run.id }) }))
  expect(screen.getByText(notice)).toBeTruthy()
})

it.each([en, zh])('identifies each operation in history and shows the matching result and adoption action', async dictionary => {
  const t: TranslateNS<'sidebarWorkbench'> = (key, params) =>
    (dictionary[key as keyof typeof dictionary] ?? key).replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name] ?? ''))
  const baseline = { id: randomUUID(), label: 'V1' }
  const feature = { id: randomUUID(), name: 'Braking', requirementId: null }
  const base = { baselineId: baseline.id, materialLabel: baseline.label, feature, state: 'succeeded' as const,
    stage: 'finished' as const, sequence: 1, updatedAt: '2026-11-21T10:00:00.000Z', stale: false }
  const dsl: ModelingRunView = { ...base, id: randomUUID(), completed: ['snapshot', 'parse'], artifacts: [], currentModel: true }
  const relations: ModelingRunView = { ...base, id: randomUUID(), operation: 'relations', completed: ['snapshot', 'relations', 'validate'],
    artifacts: [], review: { passed: true, publication: 4, report: 'relation-review.json', changes: 1, issues: 0 } }
  const alignment: ModelingRunView = { ...base, id: randomUUID(), operation: 'alignment', completed: ['snapshot', 'alignment', 'validate'],
    artifacts: [], alignmentInput: { modelRunId: dsl.id, revisionId: null },
    review: { passed: true, publication: 4, report: 'alignment-result.json', changes: 1, issues: 0 } }
  const relationReport = {
    source: 'source.md', issues: [], findings: [{ status: 'new', edge: { source: 'Braking', target: 'Speed control',
      relation_type: 'dependency', evidence: [{ text: 'Braking requires speed control.', section_id: '1', line: 4 }] } }],
  }
  const alignmentReport = {
    source: 'source.md', issues: [], changes: [{ requirementId: 'R-1', file: 'Statecharts/Brake.dsl',
      quote: 'Brake remains active.', line: 4, round: 1, rolledBack: false, before: 'before', after: 'after' }],
  }
  const runs = [dsl, relations, alignment]
  const remote = vi.fn(async (request: ModelingAction): Promise<ModelingResult> => {
    if (request.action === 'artifact') {
      return { ok: true, content: JSON.stringify(request.runId === relations.id ? relationReport : alignmentReport) }
    }
    if (request.action === 'apply-relations') relations.reviewApplied = true
    if (request.action === 'apply-alignment') alignment.reviewApplied = true
    return { ok: true, available: true, baseline, runs: [...runs], features: [feature], pollIntervalMs: 60_000 }
  })
  function Panel() {
    const [view, setView] = useState<View>({ ...initialView, page: 'modeling-run', modelingRun: dsl.id })
    return (
      <ModelingPanel
        t={t}
        view={view}
        change={patch => setView(current => ({ ...current, ...patch }))}
        remote={remote}
        openFile={() => {}}
      />
    )
  }
  render(
    <Panel />
  )
  expect(await screen.findByRole('heading', { name: t('modelingTitle') })).toBeTruthy()
  expect(screen.getByText(t('modelingStage_parse'))).toBeTruthy()
  const select = async (run: ModelingRunView, label: string) => {
    fireEvent.click(screen.getByRole('button', { name: t('run') }))
    const row = await screen.findByRole('menuitem', { name: t('modelingSelectRun', { name: feature.name, id: run.id }) })
    expect(row.getAttribute('aria-description')).toBe(label)
    fireEvent.click(row)
    return within(await screen.findByRole('region', { name: label }))
  }
  const relationView = await select(relations, t('modelingStage_relations'))
  expect(relationView.getByRole('heading', { name: t('modelingRelationResults') })).toBeTruthy()
  expect(relationView.getAllByText(t('modelingRelationComplete')).length).toBeGreaterThan(0)
  expect(relationView.queryByText(t('modelingState_succeeded'))).toBeNull()
  expect(relationView.getByText(t('modelingRelationValidate'))).toBeTruthy()
  expect(relationView.queryByText(t('modelingStage_parse'))).toBeNull()
  expect(await relationView.findByText(/Braking requires speed control/)).toBeTruthy()
  fireEvent.click(relationView.getByRole('button', { name: t('modelingReviewRelationsApply') }))
  expect(await relationView.findByText(t('modelingRelationMerged'))).toBeTruthy()
  expect(remote).toHaveBeenCalledWith({ action: 'apply-relations', runId: relations.id, publication: 4 })

  const alignmentView = await select(alignment, t('modelingStage_alignment'))
  expect(alignmentView.getByRole('heading', { name: t('modelingAlignmentResults') })).toBeTruthy()
  expect(alignmentView.getAllByText(t('modelingAlignmentRunComplete')).length).toBeGreaterThan(0)
  expect(alignmentView.queryByText(t('modelingState_succeeded'))).toBeNull()
  expect(alignmentView.getByText(t('modelingAlignmentValidate'))).toBeTruthy()
  expect(alignmentView.getByText(dsl.id)).toBeTruthy()
  expect(await alignmentView.findByRole('heading', { name: /DSL/ })).toBeTruthy()
  expect(alignmentView.queryByRole('button', { name: t('modelingReviewRelationsApply') })).toBeNull()
  expect(alignmentView.queryByText(t('modelingRelationValidate'))).toBeNull()
  fireEvent.click(alignmentView.getByRole('button', { name: t('modelingReviewAlignmentApply') }))
  expect(await alignmentView.findByText(t('modelingReviewApplied'))).toBeTruthy()
  expect(remote).toHaveBeenCalledWith({ action: 'apply-alignment', runId: alignment.id, publication: 4 })
})

it('confirms history deletion, removes the selected record and keeps remaining records selectable', async () => {
  const { t, runs, remote } = fixture()
  fireEvent.click(await screen.findByRole('button', { name: en.run }))
  let history = within(await screen.findByRole('region', { name: en.run }))
  const run = runs[4]!
  fireEvent.click(history.getByRole('menuitem', { name: t('modelingSelectRun', { name: run.feature.name, id: run.id }) }))
  expect(screen.getByText(run.id)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: en.run }))
  history = within(await screen.findByRole('region', { name: en.run }))
  const label = t('modelingDeleteRunLabel', { name: run.feature.name, id: run.id })
  fireEvent.click(history.getByRole('button', { name: label }))
  expect(history.getByText(en.modelingDeleteRunHint)).toBeTruthy()
  fireEvent.click(history.getByRole('button', { name: en.modelingKeepRun }))
  expect(remote.mock.calls.some(([request]) => request.action === 'delete-run')).toBe(false)
  fireEvent.click(history.getByRole('button', { name: label }))
  remote.mockResolvedValueOnce({ ok: false, problem: 'storage' })
  fireEvent.click(history.getByRole('button', { name: en.modelingConfirmDeleteRun }))
  await screen.findByText(en.modelingError_storage)
  expect(history.getByRole('alert').textContent).toContain(en.modelingError_storage)
  expect(history.getByRole('button', { name: label })).toBeTruthy()
  expect(history.getAllByRole('listitem')).toHaveLength(5)
  fireEvent.click(history.getByRole('button', { name: en.modelingConfirmDeleteRun }))
  await waitFor(() => expect(history.queryByRole('button', { name: label })).toBeNull())
  expect(remote).toHaveBeenCalledWith({ action: 'delete-run', runId: run.id })
  expect(history.getAllByRole('listitem')).toHaveLength(5)
  expect(screen.queryByText(run.id)).toBeNull()
  expect(screen.getByText(runs[0]!.id)).toBeTruthy()
})

it.each(['rejected', 'ignored'])('reports an older Host directly beside the deletion controls when the action is %s', async mode => {
  const { t, runs, remote } = fixture()
  fireEvent.click(await screen.findByRole('button', { name: en.run }))
  const history = within(await screen.findByRole('region', { name: en.run }))
  const run = runs[4]!
  const label = t('modelingDeleteRunLabel', { name: run.feature.name, id: run.id })
  fireEvent.click(history.getByRole('button', { name: label }))
  if (mode === 'rejected') remote.mockRejectedValueOnce(new Error('gateway/input-invalid'))
  else remote.mockResolvedValueOnce({ ok: true, runs })
  fireEvent.click(history.getByRole('button', { name: en.modelingConfirmDeleteRun }))
  await waitFor(() => expect(history.getByRole('alert').textContent).toContain(en['modelingError_host-upgrade-required']))
  expect(history.getByRole('button', { name: label })).toBeTruthy()
  expect(history.getAllByRole('listitem')).toHaveLength(5)
  fireEvent.click(history.getByRole('button', { name: en.modelingConfirmDeleteRun }))
  await waitFor(() => expect(history.queryByRole('button', { name: label })).toBeNull())
  expect(history.getByRole('menuitem', { name: t('modelingSelectRun', { name: runs[0]!.feature.name, id: runs[0]!.id }) })).toBeTruthy()
})

it('scopes model files and anchors to the chosen subfunction, requirement and revision', async () => {
  const feature = { id: randomUUID(), name: 'Braking', requirementId: null }
  const empty = { id: randomUUID(), name: 'Lighting', requirementId: null }
  const id = randomUUID()
  const revision = randomUUID()
  const path = `workbench-runs/${id}/model/requirements.json`
  const files = ['Environment.dsl', 'Statecharts/Brake.dsl', 'Statecharts/Other.dsl']
  const run: ModelingRunView = { id, feature, baselineId: randomUUID(), materialLabel: 'V1', state: 'succeeded', stale: false,
    stage: 'finished', updatedAt: '', completed: [], sequence: 1, artifacts: [{ path, sha256: 'f'.repeat(64) }] }
  const remote = vi.fn(async (request: ModelingAction): Promise<ModelingResult> => {
    if (request.action === 'artifact') return { ok: true, content: JSON.stringify({ requirements: ['R1', 'R2'].map(requirement_id => ({
      requirement_id, source_text: requirement_id, source_location: { section: '1', start_line: 1, end_line: 1 },
    })) }) }
    if (request.action === 'editor-index') return { ok: true, editor: { files, revisions: [{ id: revision, path: 'saved', createdAt: '' }],
      map: JSON.stringify({ coverage: [{ requirement_id: 'R1', status: 'missing', reason: '', assertions: [], uncovered_assertions: [],
        artifacts: request.revisionId ? ['Environment.dsl#Device'] : ['Statecharts/Brake.dsl#A', 'Statecharts/Brake.dsl#B', 'Statecharts/Absent.dsl#X'] }] }) } }
    if (request.action === 'editor-open') return { ok: true, editor: { file: request.file, text: '', hash: 'f'.repeat(64) } }
    return { ok: true, available: true, features: [feature, empty], runs: [run], pollIntervalMs: 60_000 }
  })
  function Panel() {
    const [view, setView] = useState<View>({ ...initialView, page: 'models' })
    return (
      <ModelingPanel
        t={key => en[key as keyof typeof en] ?? key}
        view={view}
        change={patch => setView(current => ({ ...current, ...patch }))}
        remote={remote}
        openFile={() => {}}
      />
    )
  }
  render(
    <Panel />
  )
  const artifacts = await screen.findByRole('combobox', { name: en.artifacts })
  expect(within(artifacts).getAllByRole('option').map(option => option.textContent)).toEqual(['Statecharts/Brake.dsl'])
  expect(screen.getByRole('button', { name: 'Statechart (1)' }).getAttribute('aria-pressed')).toBe('true')
  const anchors = screen.getByLabelText(en.modelingElement, { exact: false, selector: 'select' })
  expect(within(anchors).getAllByRole('option').map(option => option.textContent)).toEqual(['A', 'B'])
  const requirement = screen.getByRole('combobox', { name: en.modelingRequirement })
  expect(within(requirement).getByRole('option', { name: 'R1' })).toBeTruthy()
  expect(within(requirement).getByRole('option', { name: 'R2' }).getAttribute('data-note')).toBe(en.modelingUnlinkedLabel)
  fireEvent.change(requirement, { target: { value: 'R2' } })
  expect(screen.getByText(en.modelingNoLinkedModels)).toBeTruthy()
  expect(screen.queryByRole('combobox', { name: en.artifacts })).toBeNull()
  fireEvent.change(requirement, { target: { value: 'R1' } })
  fireEvent.change(screen.getByRole('combobox', { name: en.modelEditorRevision }), { target: { value: revision } })
  await screen.findByRole('button', { name: 'Environment (1)' })
  expect(screen.queryByRole('option', { name: files[1] })).toBeNull()
  fireEvent.change(screen.getByRole('combobox', { name: en.modelingSubfunction }), { target: { value: empty.id } })
  expect(screen.getByText(en.modelingNoRequirements)).toBeTruthy()
  expect(screen.queryByRole('combobox', { name: en.modelingRequirement })).toBeNull()
})
