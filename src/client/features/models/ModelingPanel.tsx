import { useEffect, useMemo, useRef, useState } from 'react'
import { Button, IconChevronDownOutlineRegular, Input, Menu } from '@deepseek-ai/dsh-client-ui-primitives'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { modelKinds, modelRunActive, modelRunDeletable, modelRunUnsettled, type ModelKind, type ModelProblem, type ModelingAction, type ModelingResult, type ModelingRunView } from '../../../shared/modeling-api.ts'
import type { View } from '../../state/view-store.ts'
import type { EditorResult } from '../../../shared/model-editor.ts'
import { ModelFileEditor } from './ModelFileEditor.tsx'
import { AlignmentRunDetails } from './AlignmentRunDetails.tsx'
import { DslRunDetails } from './DslRunDetails.tsx'
import { RelationRunDetails } from './RelationRunDetails.tsx'
import { alignmentReviewStatus, relationReviewStatus, repairDescriptions, runHistoryTitle, runPresentation, runStateLabel } from './modeling-run-presentation.ts'
import { RunTaskFrame, type RunDetailsProps } from './RunTaskFrame.tsx'
import { BatchQueue, TestcasePanel } from './TestcasePanel.tsx'
import css from './ModelingPanel.module.css'

type Props = {
  t: TranslateNS<'sidebarWorkbench'>
  view: View
  change: (patch: Partial<View>) => void
  remote?: (request: ModelingAction) => Promise<ModelingResult>
  openFile: (path: string) => void
  openSession?: (id: string) => void
}
type Mapped = { requirement_id: string; status: 'covered' | 'partial' | 'missing' | 'non_testable' | 'external_dependency' | 'deferred'; artifacts: string[]; assertions: string[]; uncovered_assertions: string[]; reason: string }
type Requirement = { requirement_id: string; source_text: string; source_location: { section: string; start_line: number; end_line: number } }
type StartFailure = { id: string; feature: string; problem: ModelProblem; detail?: string }
type AlignmentInput = Extract<ModelingAction, { action: 'start-alignment' }>['input']
type ReviewCommand = { action: 'start-relations'; featureId: string } | { action: 'start-alignment'; featureId: string; input: AlignmentInput }
type StartRelations = (featureId: string) => void
type StartAlignment = (featureId: string, input: AlignmentInput) => void
const RECENT_RUN_COUNT = 5
const modelLocation: Record<ModelKind, string> = {
  Environment: 'Environment.dsl', ExternalScenario: 'ExternalScenarios/', Statechart: 'Statecharts/', DialogMap: 'DialogMaps/',
}

function latest(results: ModelingResult | undefined, feature: string | undefined): ModelingRunView | undefined {
  const models = results?.runs?.filter(run => run.feature.id === feature &&
    (run.operation === undefined || run.operation === 'alignment' && run.reviewApplied))
  return models?.find(run => run.currentModel) ?? models?.find(run => !run.stale) ?? models?.[0]
}

export function ModelingPanel({ t, view, change, remote, openFile, openSession }: Props) {
  const [result, setResult] = useState<ModelingResult>()
  const [error, setError] = useState<ModelingResult | undefined>()
  const [startFailures, setStartFailures] = useState<StartFailure[]>([])
  const [busy, setBusy] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<string>()
  const [deleteError, setDeleteError] = useState<ModelingResult>()
  const [historyOpen, setHistoryOpen] = useState(false)
  const [batchPreview, setBatchPreview] = useState<{ signature: string; rows: NonNullable<ModelingResult['batchPreview']>; limit: number }>()
  const requestKeys = useRef(new Map<string, string>())
  const pending = useRef(false)
  const latestRead = useRef(0)
  const scope = useRef(0)
  useEffect(() => {
    if (!remote) return
    const generation = ++scope.current
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      const read = ++latestRead.current
      let interval = 2000
      try {
        const response = await remote({ action: 'inspect' })
        interval = response.pollIntervalMs ?? interval
        if (generation !== scope.current || read !== latestRead.current || pending.current) return
        setResult(response)
      } catch {
        if (generation === scope.current && read === latestRead.current && !pending.current) {
          setResult({ ok: false, problem: 'unavailable' })
        }
      } finally {
        if (generation === scope.current) timer = setTimeout(() => void poll(), interval)
      }
    }
    void poll()
    return () => { scope.current++; clearTimeout(timer) }
  }, [remote])

  const mutate = async (operation: (send: NonNullable<Props['remote']>, isCurrent: () => boolean) => Promise<void>) => {
    if (!remote || pending.current) return
    pending.current = true
    latestRead.current++
    const generation = scope.current
    setBusy(true)
    setError(undefined)
    const isCurrent = () => generation === scope.current
    try {
      await operation(remote, isCurrent)
    } catch {
      if (isCurrent()) setError({ ok: false, problem: 'unavailable' })
    } finally {
      pending.current = false
      if (isCurrent()) setBusy(false)
    }
  }

  const call = (action: ModelingAction) => mutate(async (send, isCurrent) => {
    const response = await send(action)
    if (!isCurrent()) return
    if (response.ok) setResult(response)
    else setError(response)
  })
  const deleteRun = (runId: string) => mutate(async (send, isCurrent) => {
    setDeleteError(undefined)
    let response: ModelingResult
    try { response = await send({ action: 'delete-run', runId }) }
    catch (error) {
      const incompatible = error instanceof Error && (error.message === 'gateway/input-invalid' || error.message === 'gateway/method-unavailable')
      response = { ok: false, problem: incompatible ? 'host-upgrade-required' : 'unavailable' }
    }
    if (!isCurrent()) return
    if (!response.ok) {
      setDeleteError(response)
      return
    }
    const confirmed = response.deletedRunId === runId || (response.runs !== undefined && !response.runs.some(run => run.id === runId))
    if (!confirmed) {
      setDeleteError({ ok: false, problem: 'host-upgrade-required' })
      return
    }
    setResult(current => current ? { ...current, runs: current.runs?.filter(run => run.id !== runId) } : current)
    setDeleteTarget(undefined)
    if (view.modelingRun === runId) change({ modelingRun: undefined })
  })
  const baseline = result?.baseline
  const runs = result?.runs?.slice().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) ?? []
  const visibleRuns = view.modelingShowOlderRuns ? runs : runs.slice(0, RECENT_RUN_COUNT)
  const activeCount = runs.filter(run => modelRunActive(run.state)).length
  const blocked = new Map(runs.filter(run => modelRunUnsettled(run.state)).map(run => [run.feature.id, run]))
  const selectedIds = view.modelingSelection?.baselineId === baseline?.id ? view.modelingSelection?.featureIds ?? [] : []
  const selection = new Set(selectedIds)
  const selected = result?.features?.filter(feature => selection.has(feature.id) && !blocked.has(feature.id)) ?? []
  const batches = result?.batches ?? []
  const focusedBatch = view.page === 'modeling-run' ? batches.find(row => row.id === view.modelingBatch) : undefined
  const focusedItem = focusedBatch?.items.find(item => item.featureId === view.modelingFeature) ?? focusedBatch?.items[0]
  const selectedRunId = view.modelingRun ?? focusedItem?.runId
  const run = runs.find(run => run.id === selectedRunId) ?? runs.find(run => modelRunActive(run.state)) ?? runs[0]
  const problem = error ?? (result?.ok === false ? result : undefined)
  const search = view.modelingSearch ?? ''
  const filter = view.modelingFilter ?? 'all'
  const submitReview = (command: ReviewCommand) => {
    if (!baseline || blocked.has(command.featureId)) return
    void mutate(async (send, isCurrent) => {
      const signature = JSON.stringify([baseline.id, command])
      const requestKey = requestKeys.current.get(signature) ?? crypto.randomUUID()
      requestKeys.current.set(signature, requestKey)
      const response = await send({ ...command, baselineId: baseline.id, requestKey })
      if (!isCurrent()) return
      if (!response.ok || !response.acceptedRunId) {
        setError(response.ok ? { ok: false, problem: 'host-upgrade-required' } : response)
        return
      }
      requestKeys.current.delete(signature)
      setResult(response)
      change({ page: 'modeling-run', modelingRun: response.acceptedRunId, modelingFeature: command.featureId })
    })
  }
  const startRelations: StartRelations = featureId => submitReview({ action: 'start-relations', featureId })
  const startAlignment: StartAlignment = (featureId, input) => submitReview({ action: 'start-alignment', featureId, input })
  const selectedModel = selected.length === 1 ? latest(result, selected[0]?.id) : undefined
  const workflowBatches = batches.filter(row => row.operation !== 'repair')
  const batch = workflowBatches.find(row => row.id === view.modelingBatch) ?? workflowBatches[0]
  const featureIds = result?.features?.filter(feature => selection.has(feature.id)).map(feature => feature.id) ?? []
  const previewSignature = JSON.stringify([baseline?.id, featureIds])
  const preview = batchPreview?.signature === previewSignature ? batchPreview : undefined
  const reserved = (featureId: string | undefined) => batches.some(row => row.items.some(item => item.featureId === featureId &&
    ['queued', 'running', 'waiting'].includes(item.state)))
  const preflight = () => {
    if (!baseline || !featureIds.length) return
    void mutate(async (send, isCurrent) => {
      const response = await send({ action: 'preview-batch', baselineId: baseline.id, featureIds })
      if (!isCurrent()) return
      if (!response.ok || !response.batchPreview) setError(response.ok ? { ok: false, problem: 'host-upgrade-required' } : response)
      else setBatchPreview({ signature: previewSignature, rows: response.batchPreview, limit: response.modelingMaxConcurrency ?? 1 })
    })
  }
  const submitBatch = (model?: ModelingRunView) => {
    if (!baseline || (!model && !preview)) return
    void mutate(async (send, isCurrent) => {
      const signature = model ? `tests:${model.id}` : `batch:${previewSignature}`
      const requestKey = requestKeys.current.get(signature) ?? crypto.randomUUID()
      requestKeys.current.set(signature, requestKey)
      const response = await send(model ? { action: 'start-tests', baselineId: baseline.id, featureId: model.feature.id, modelRunId: model.id, requestKey }
        : { action: 'start-batch', baselineId: baseline.id, featureIds, requestKey })
      if (!isCurrent()) return
      if (!response.ok || !response.acceptedBatchId) {
        setError(response.ok ? { ok: false, problem: 'host-upgrade-required' } : response)
        return
      }
      requestKeys.current.delete(signature)
      setResult(response)
      setBatchPreview(undefined)
      change({ modelingBatch: response.acceptedBatchId, modelingRun: undefined,
        ...(model ? { page: 'modeling-run', modelingFeature: model.feature.id, testcaseRun: undefined } : {}) })
    })
  }
  const controlBatch = (action: 'retry-batch-feature' | 'cancel-batch-feature', featureId: string) => {
    if (!batch) return
    void call({ action, featureId, batchId: batch.id, requestKey: crypto.randomUUID() })
  }
  const canAlignSelected = selectedModel?.baselineId === baseline?.id && selectedModel?.artifacts.some(artifact => artifact.path.endsWith('.dsl'))
  const start = () => {
    if (!baseline || !selected.length) return
    void mutate(async (send, isCurrent) => {
      setStartFailures([])
      const submissions = await Promise.all(selected.map(async feature => {
        const signature = `${baseline.id}:${feature.id}`
        const requestKey = requestKeys.current.get(signature) ?? crypto.randomUUID()
        requestKeys.current.set(signature, requestKey)
        const response = await send({ action: 'start', baselineId: baseline.id, featureId: feature.id, requestKey })
          .catch((): ModelingResult => ({ ok: false, problem: 'unavailable' }))
        const runId = response.ok ? response.acceptedRunId : undefined
        if (runId) requestKeys.current.delete(signature)
        return { feature, response, runId }
      }))
      if (!isCurrent()) return
      const failures = submissions.filter(item => !item.runId)
      const accepted = submissions.find(item => item.runId)
      setStartFailures(failures.map(({ feature, response }) => ({
        id: feature.id, feature: feature.name, problem: response.problem ?? 'unavailable', detail: response.detail,
      })))
      if (accepted) {
        const snapshot = await send({ action: 'inspect' }).catch(() => undefined)
        if (!isCurrent()) return
        if (snapshot?.ok) setResult(snapshot)
        change({
          modelingSelection: { baselineId: baseline.id, featureIds: failures.map(({ feature }) => feature.id) },
          modelingRun: accepted.runId,
          page: failures.length ? 'features' : 'modeling-run',
        })
      }
    })
  }
  const runTitle = run ? t(runHistoryTitle(run)) : t('run')
  const runBatch = focusedItem?.runId === run?.id ? focusedBatch : batches.find(row => row.id === run?.batchId)
  const runBatchItem = runBatch?.items.find(item => item.featureId === run?.feature.id && item.runId === run?.id)
  const queuedHere = runBatchItem?.state === 'queued' && !!run && !modelRunActive(run.state)
  const retryHere = runBatch?.operation === 'repair' && runBatch.baselineId === baseline?.id &&
    (runBatchItem?.state === 'cancelled' || runBatchItem?.state === 'failed')
  const controlRunBatch = (action: 'cancel-batch-feature' | 'retry-batch-feature') => {
    if (!runBatch || !runBatchItem) return
    void mutate(async (send, isCurrent) => {
      const response = await send({ action, batchId: runBatch.id, featureId: runBatchItem.featureId, requestKey: crypto.randomUUID() })
      if (!isCurrent()) return
      if (!response.ok) {
        setError(response)
        return
      }
      setResult(response)
      if (action === 'retry-batch-feature') change({ modelingRun: undefined, modelingBatch: runBatch.id, modelingFeature: runBatchItem.featureId })
    })
  }
  const details: RunDetailsProps | undefined = run && {
    t, run, busy, openFile, openSession,
    act: action => void call({ action, runId: run.id }),
  }
  const showModels = () => {
    if (run) change({ page: 'models', modelingFeature: run.feature.id, modelingRun: run.id })
  }
  const canStartFromRun = !!run && !blocked.has(run.feature.id) && !!result?.available && run.baselineId === baseline?.id
  const alignmentParent = run?.operation === 'alignment' ? runs.find(model => model.feature.id === run.feature.id && model.currentModel)
    ?? runs.find(model => model.id === run.alignmentInput?.modelRunId) : undefined
  const repairBatch = run?.batchId ? batches.find(row => row.id === run.batchId) : undefined
  const repairBatchItem = repairBatch?.items.find(item => item.featureId === run?.feature.id && item.runId === run?.id)
  const canRepair = canStartFromRun && !!alignmentParent && run?.alignmentInput?.modelRunId === alignmentParent.id && !reserved(run?.feature.id)
  const repairWithAgent = canRepair && run.review?.passed === false && (!run.batchId || repairBatch && repairBatch.operation !== 'tests' &&
    (repairBatchItem?.state === 'blocked' || repairBatchItem?.state === 'failed')) ? (rebuild = false) => {
    void mutate(async (send, isCurrent) => {
      const signature = `${rebuild ? 'rebuild' : 'repair'}:${run.id}`
      const requestKey = requestKeys.current.get(signature) ?? crypto.randomUUID()
      requestKeys.current.set(signature, requestKey)
      const response = await send({ action: 'start-repair', runId: run.id, requestKey, ...(rebuild ? { rebuild: true } : {}) })
      if (!isCurrent()) return
      if (!response.ok || !response.acceptedBatchId) {
        setError(response.ok ? { ok: false, problem: 'host-upgrade-required' } : response)
        return
      }
      requestKeys.current.delete(signature)
      setResult(response)
      change({ page: 'modeling-run', modelingBatch: response.acceptedBatchId, modelingRun: undefined, modelingFeature: run.feature.id })
    })
  } : undefined
  const repairModel = alignmentParent ? (issue?: { requirementId?: string; file?: string }) => {
    const parent = alignmentParent
    const existing = view.modelingEditors?.[parent.id]
    const revisionId = run?.alignmentInput?.modelRunId === parent.id ? run.alignmentInput.revisionId : parent.currentEditorRevision ?? null
    const repairFile = issue?.file && parent.artifacts.some(item => item.path === `workbench-runs/${parent.id}/model/${issue.file}`) ? issue.file : ''
    change({ page: 'models', modelingFeature: parent.feature.id, modelingRun: parent.id,
      modelingRepairFile: repairFile ? { runId: parent.id, file: repairFile } : undefined,
      modelingEditors: { ...view.modelingEditors, [parent.id]: { file: repairFile, revisionId, mode: 'dsl',
        requirementId: issue?.requirementId ?? existing?.requirementId } } })
  } : undefined
  const checkRelations = run && canStartFromRun ? () => startRelations(run.feature.id) : undefined
  const retryAlignment = run && canStartFromRun ? () => {
    const input = run.alignmentInput
    const current = latest(result, run.feature.id)
    if (current && current.id !== input?.modelRunId) {
      startAlignment(run.feature.id, { ...input, modelRunId: current.id, revisionId: current.currentEditorRevision ?? null })
    } else if (input) startAlignment(run.feature.id, input)
  } : undefined
  return (
    <section
      aria-label={view.page === 'modeling-run' ? runTitle : t(view.page === 'tests' ? 'tests' : 'modelingTitle')}
      className={css.panel}
    >
      <header className={css.header}>
        <h2>
          {view.page === 'features' ? t('modelingFeatures') : view.page === 'models' ? t('models') : view.page === 'tests' ? t('tests') : runTitle}
        </h2>
        {view.page === 'features' && baseline && (
          <p className={css.baseline}>
            <span>
              {t('modelingBaseline')}
            </span>
            <strong className={css.badge}>
              {baseline.label}
            </strong>
          </p>
        )}
        {view.page !== 'features' && (
          <Button
            className={css.secondary}
            variant="outline"
            onClick={() => change({ page: 'features' })}
          >
            {t('modelingFeatures')}
          </Button>
        )}
      </header>
      {(!remote || result?.available === false) && (
        <p
          className={css.notice}
          role="status"
        >
          {t('modelingUnavailable')}
        </p>
      )}
      {!result && remote && (
        <p
          className={css.notice}
          role="status"
        >
          {t('modelingLoading')}
        </p>
      )}
      {problem && (
        <p
          className={css.error}
          role="alert"
        >
          <strong>
            {t(`modelingError_${problem.problem ?? 'invalid'}`)}
          </strong>
          {problem.detail && (
            <span>
              {problem.detail}
            </span>
          )}
        </p>
      )}
      {view.page === 'features' && startFailures.length > 0 && (
        <ul
          className={css.list}
          role="alert"
        >
          {startFailures.map(({ id, feature, problem, detail }) => (
            <li
              key={id}
              className={css.error}
            >
              <strong>
                {feature}
              </strong>
              <span>
                {t(`modelingError_${problem}`)}
              </span>
              {detail && (
                <span>
                  {detail}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
      {view.page === 'features' && (
        <div className={css.card}>
          {!baseline && (
            <p className={css.empty}>
              {t('modelingNoBaseline')}
            </p>
          )}
          {baseline && (
            <>
              <div className={css.filters}>
                <Input
                  className={css.field}
                  aria-label={t('search')}
                  placeholder={t('search')}
                  value={search}
                  onChange={event => change({ modelingSearch: event.target.value })}
                />
                <select
                  aria-label={t('modelingFilter')}
                  value={filter}
                  onChange={event => {
                    const value = event.target.value
                    if (value === 'all' || value === 'current' || value === 'attention') change({ modelingFilter: value })
                  }}
                >
                  <option value="all">
                    {t('modelingAll')}
                  </option>
                  <option value="current">
                    {t('modelingSucceeded')}
                  </option>
                  <option value="attention">
                    {t('modelingAttention')}
                  </option>
                </select>
              </div>
              <ul className={css.list}>
                {result?.features?.filter(feature => {
                  const current = blocked.get(feature.id) ?? latest(result, feature.id)
                  const ready = current?.state === 'succeeded' && !current.stale
                  return `${feature.name} ${feature.requirementId ?? ''} ${feature.section ?? ''}`.toLowerCase().includes(search.toLowerCase())
                    && (filter === 'all' || (filter === 'current' ? ready : !ready))
                }).map(feature => {
                  const current = blocked.get(feature.id) ?? latest(result, feature.id)
                  const isSelected = selection.has(feature.id) && !blocked.has(feature.id)
                  return (
                    <li
                      key={feature.id}
                      className={css.featureRow}
                      data-selected={isSelected}
                    >
                      <Button
                        className={css.featureButton}
                        variant="ghost"
                        aria-pressed={isSelected}
                        disabled={busy || blocked.has(feature.id)}
                        onClick={() => change({
                          modelingSelection: {
                            baselineId: baseline.id,
                            featureIds: isSelected ? selectedIds.filter(id => id !== feature.id) : [...selectedIds, feature.id],
                          },
                        })}
                      >
                        <span
                          className={css.selectionMark}
                          aria-hidden="true"
                        >
                          {isSelected ? '✓' : ''}
                        </span>
                        {feature.name}
                      </Button>
                      <div className={css.featureMeta}>
                        {(feature.requirementId || feature.section) && (
                          <span className={css.caption}>
                            {[feature.requirementId, feature.section].filter(Boolean).join(' · ')}
                          </span>
                        )}
                        <span
                          className={css.badge}
                          data-state={current?.state ?? 'pending'}
                        >
                          {current ? t(runStateLabel(current)) : t('modelingNew')}
                        </span>
                        {current?.operation && modelRunUnsettled(current.state) && (
                          <span className={css.caption}>
                            {t(runPresentation(current.operation).title)}
                          </span>
                        )}
                        {current?.stale && (
                          <span
                            className={css.badge}
                            data-state="pending"
                          >
                            {t('modelingStale')}
                          </span>
                        )}
                      </div>
                    </li>
                  )
                })}
              </ul>
            </>
          )}
          {(baseline || !!result?.runs?.length) && (
            <div className={css.actionArea}>
              {activeCount > 0 && (
                <p className={css.notice}>
                  {t('modelingActiveCount', { count: activeCount })}
                </p>
              )}
              {selected.length > 0 && baseline && (
                <p className={css.caption}>
                  {t('modelingSelected', { count: selected.length, version: baseline.label })}
                </p>
              )}
              <div className={css.actions}>
                {baseline && (
                  <Button
                    className={css.primary}
                    variant="primary"
                    disabled={!featureIds.length || !result?.modelingMaxConcurrency || busy}
                    onClick={preflight}
                  >
                    {t('batchFull')}
                  </Button>
                )}
                <Button
                  className={css.secondary}
                  variant="outline"
                  disabled={!selected.length || !result?.available || !result.ok || busy}
                  onClick={start}
                >
                  {t('modelingTitle')}
                </Button>
                <Button
                  className={css.secondary}
                  variant="outline"
                  disabled={!selectedModel?.alignmentReady || reserved(selectedModel?.feature.id) || !result?.modelingMaxConcurrency || busy}
                  onClick={() => selectedModel && submitBatch(selectedModel)}
                >
                  {t('testcaseOnly')}
                </Button>
                <Button
                  className={css.secondary}
                  variant="outline"
                  disabled={selected.length !== 1 || !result?.available || busy}
                  onClick={() => startRelations(selected[0]!.id)}
                >
                  {t('modelingStage_relations')}
                </Button>
                <Button
                  className={css.secondary}
                  variant="outline"
                  disabled={!canAlignSelected || !result?.available || busy}
                  onClick={() => startAlignment(selectedModel!.feature.id, {
                    modelRunId: selectedModel!.id, revisionId: selectedModel!.currentEditorRevision ?? null,
                  })}
                >
                  {t('modelingStage_alignment')}
                </Button>
                {!!result?.runs?.length && (
                  <Button
                    className={css.secondary}
                    variant="outline"
                    onClick={() => change({ page: 'modeling-run', modelingRun: run?.id })}
                  >
                    {t('run')}
                  </Button>
                )}
              </div>
              {preview && baseline && (
                <section
                  className={css.card}
                  aria-label={t('batchPreview')}
                >
                  <h3>
                    {t('batchPreview')}
                  </h3>
                  <p>
                    {t('batchVersion', { version: baseline.label })}{' · '}{t('batchLimit', { count: preview.limit })}
                  </p>
                  <ul>
                    {preview.rows.map(row => (
                      <li key={row.featureId}>
                        {row.name}{' · '}{row.detail === 'executor' || row.detail === 'unsettled' ? t(`modelingError_${row.detail}`) : t('batchRunnable')}
                      </li>
                    ))}
                  </ul>
                  <Button
                    variant="primary"
                    disabled={busy || preview.rows.every(row => row.detail)}
                    onClick={() => submitBatch()}
                  >
                    {t('batchStart')}
                  </Button>
                </section>
              )}
            </div>
          )}
        </div>
      )}
      {view.page === 'models' && result?.ok && (
        <FeatureModels
          t={t}
          result={result}
          runs={runs}
          view={view}
          change={change}
          remote={remote}
          openFile={openFile}
          startRelations={startRelations}
          startAlignment={startAlignment}
          busy={busy}
        />
      )}
      {view.page === 'tests' && result?.ok && (
        <TestcasePanel
          t={t}
          view={view}
          change={change}
          result={result}
          runs={runs}
          remote={remote}
          openFile={openFile}
          busy={busy}
          start={submitBatch}
          blocked={reserved(view.modelingFeature ?? result.features?.[0]?.id)}
        />
      )}
      {view.page === 'features' && batch && (
        <>
          {workflowBatches.length > 1 && (
            <label>
              {t('batchQueue')}
              <select
                value={batch.id}
                onChange={event => change({ modelingBatch: event.target.value, modelingRun: undefined })}
              >
                {workflowBatches.map(row => (
                  <option
                    key={row.id}
                    value={row.id}
                  >
                    {row.materialLabel}{' · '}{t(row.operation === 'full' ? 'batchFull' : 'testcaseOnly')}{' · '}{row.id.slice(0, 8)}
                  </option>
                ))}
              </select>
            </label>
          )}
          <BatchQueue
            t={t}
            batch={batch}
            busy={busy}
            current={batch.baselineId === baseline?.id}
            control={controlBatch}
            navigate={id => change({ page: 'modeling-run', modelingRun: id, modelingBatch: batch.id })}
          />
        </>
      )}
      {view.page === 'modeling-run' && (
        <>
          {result?.ok && !run && (
            <p className={css.empty}>
              {t('modelingEmpty')}
            </p>
          )}
          {run && details && (
            <>
              <div className={css.runPicker}>
                <span className={css.caption}>
                  {t('run')}
                </span>
                <Menu
                  className={css.runPickerControl}
                  listClassName={css.historyMenu}
                  open={historyOpen}
                  onClose={() => setHistoryOpen(false)}
                  portal
                  autoFocus
                  anchor={
                    <Button
                      className={css.runPickerTrigger}
                      variant="outline"
                      aria-label={t('run')}
                      aria-description={run.repairKind ? t(repairDescriptions[run.repairKind].hint) : runTitle}
                      aria-haspopup="menu"
                      aria-expanded={historyOpen}
                      disabled={busy}
                      onClick={() => setHistoryOpen(open => !open)}
                    >
                      <span className={css.runPickerValue}>
                        <span>
                          {runTitle}{' · '}{run.feature.name}
                        </span>
                        {run.repairKind && (
                          <span className={css.caption}>
                            {t(repairDescriptions[run.repairKind].hint)}
                          </span>
                        )}
                        <span className={css.caption}>
                          {run.materialLabel}{' · '}{t(runStateLabel(run))}{' · '}{run.updatedAt.slice(0, 19).replace('T', ' ')}
                        </span>
                      </span>
                      <IconChevronDownOutlineRegular aria-hidden="true" />
                    </Button>
                  }
                >
                  <section
                    className={`${css.panel} ${css.historyOptions}`}
                    aria-label={t('run')}
                  >
                    <ul className={css.list}>
                      {visibleRuns.map(item => (
                        <li
                          key={item.id}
                          className={css.historyRow}
                          data-state={item.state}
                          data-selected={run.id === item.id}
                        >
                          <Button
                            className={css.historyButton}
                            variant="ghost"
                            role="menuitem"
                            aria-label={t('modelingSelectRun', { name: item.feature.name, id: item.id })}
                            aria-description={item.repairKind ? `${t(runHistoryTitle(item))} · ${t(repairDescriptions[item.repairKind].hint)}` : t(runHistoryTitle(item))}
                            aria-current={run.id === item.id ? 'true' : undefined}
                            disabled={busy}
                            onClick={() => {
                              change({ modelingRun: item.id, modelingBatch: undefined, modelingFeature: item.feature.id })
                              setHistoryOpen(false)
                              setDeleteTarget(undefined)
                              setDeleteError(undefined)
                            }}
                          >
                            <span className={css.historyHeader}>
                              <strong title={item.feature.name}>
                                {item.feature.name}
                              </strong>
                              <span className={css.badge}>
                                {t(runStateLabel(item))}
                              </span>
                            </span>
                            <span className={css.historyMeta}>
                              <span
                                className={css.taskType}
                                data-operation={item.operation ?? 'dsl'}
                              >
                                {t(runHistoryTitle(item))}
                              </span>
                              <span className={css.caption}>
                                {item.materialLabel}{' · '}
                                <time dateTime={item.updatedAt}>
                                  {item.updatedAt.slice(0, 19).replace('T', ' ')}
                                </time>
                              </span>
                              <RunHistoryStatus
                                t={t}
                                run={item}
                              />
                            </span>
                            {item.repairKind && (
                              <span className={css.caption}>
                                {t(repairDescriptions[item.repairKind].hint)}
                              </span>
                            )}
                            {item.stale && (
                              <span className={css.caption}>
                                {t('modelingStale')}
                              </span>
                            )}
                          </Button>
                          {!item.batchId && modelRunDeletable(item.state) && (
                            <div className={css.historyActions}>
                              <Button
                                className={css.deleteRecord}
                                variant="outline"
                                disabled={busy || !remote}
                                aria-label={t('modelingDeleteRunLabel', { name: item.feature.name, id: item.id })}
                                aria-expanded={deleteTarget === item.id}
                                onClick={() => {
                                  setDeleteError(undefined)
                                  setDeleteTarget(current => current === item.id ? undefined : item.id)
                                }}
                              >
                                {t('modelingDeleteRun')}
                              </Button>
                            </div>
                          )}
                          {deleteTarget === item.id && modelRunDeletable(item.state) && (
                            <div className={css.deleteConfirmation}>
                              <p>
                                {t('modelingDeleteRunHint')}
                              </p>
                              {deleteError && (
                                <div
                                  className={css.error}
                                  role="alert"
                                >
                                  <strong>
                                    {t(`modelingError_${deleteError.problem ?? 'unavailable'}`)}
                                  </strong>
                                  {deleteError.detail && (
                                    <span>
                                      {deleteError.detail}
                                    </span>
                                  )}
                                </div>
                              )}
                              <div className={css.actions}>
                                <Button
                                  className={css.secondary}
                                  variant="outline"
                                  disabled={busy}
                                  onClick={() => {
                                    setDeleteTarget(undefined)
                                    setDeleteError(undefined)
                                  }}
                                >
                                  {t('modelingKeepRun')}
                                </Button>
                                <Button
                                  className={css.deleteRecord}
                                  variant="outline"
                                  disabled={busy || !remote}
                                  onClick={() => void deleteRun(item.id)}
                                >
                                  {t('modelingConfirmDeleteRun')}
                                </Button>
                              </div>
                            </div>
                          )}
                        </li>
                      ))}
                    </ul>
                    {runs.length > RECENT_RUN_COUNT && (
                      <Button
                        className={css.secondary}
                        variant="outline"
                        aria-expanded={view.modelingShowOlderRuns ?? false}
                        onClick={() => change({ modelingShowOlderRuns: !view.modelingShowOlderRuns })}
                      >
                        {view.modelingShowOlderRuns
                          ? t('modelingRecentRuns')
                          : t('modelingOlderRuns', { count: runs.length - RECENT_RUN_COUNT })}
                      </Button>
                    )}
                  </section>
                </Menu>
                {activeCount > 0 && (
                  <p className={css.caption}>
                    {t('modelingActiveCount', { count: activeCount })}
                  </p>
                )}
              </div>
              {(queuedHere || retryHere) && (
                <div className={css.actions}>
                  {queuedHere && (
                    <span
                      className={css.caption}
                      role="status"
                    >
                      {t('modelingState_queued')}
                    </span>
                  )}
                  <Button
                    variant="outline"
                    disabled={busy}
                    onClick={() => controlRunBatch(queuedHere ? 'cancel-batch-feature' : 'retry-batch-feature')}
                  >
                    {t(queuedHere ? 'cancel' : 'batchRetry')}
                  </Button>
                </div>
              )}
              {run.operation === 'relations' && (
                <RelationRunDetails
                  key={run.id}
                  {...details}
                  remote={remote}
                  repeat={checkRelations}
                  merge={publication => void call({ action: 'apply-relations', runId: run.id, publication })}
                />
              )}
              {run.operation === 'alignment' && (
                <AlignmentRunDetails
                  key={run.id}
                  {...details}
                  remote={remote}
                  repeat={run.alignmentInput ? retryAlignment : undefined}
                  showModels={showModels}
                  repairWithAgent={repairWithAgent}
                  repairModel={repairModel}
                  generate={publication => void mutate(async (send, isCurrent) => {
                    const response = await send({ action: 'apply-alignment', runId: run.id, publication, generateTests: true })
                    if (!isCurrent()) return
                    if (!response.ok) return setError(response)
                    setResult(response)
                    change({ page: 'modeling-run', modelingBatch: response.acceptedBatchId, modelingFeature: run.feature.id, modelingRun: undefined })
                  })}
                  adopt={publication => void call({ action: 'apply-alignment', runId: run.id, publication })}
                />
              )}
              {run.operation === 'tests' && (
                <RunTaskFrame
                  {...details}
                  actions={run.testcase && (
                    <Button
                      variant="outline"
                      onClick={() => change({ page: 'tests', modelingFeature: run.feature.id, testcaseRun: run.id })}
                    >
                      {t('tests')}
                    </Button>
                  )}
                />
              )}
              {run.operation === undefined && (
                <DslRunDetails
                  key={run.id}
                  {...details}
                  remote={remote}
                  recoverPublication={ids => void mutate(async (send, isCurrent) => {
                    const response = await send({ action: 'recover-publication', runId: run.id, requestKey: crypto.randomUUID(), acceptIdentities: ids })
                    if (!isCurrent()) return
                    if (!response.ok) return setError(response)
                    setResult(response)
                    change({ page: 'modeling-run', modelingRun: response.acceptedRunId, modelingBatch: undefined })
                  })}
                  showModels={showModels}
                  checkRelations={checkRelations}
                  revalidate={run.currentModel ? retryAlignment : undefined}
                />
              )}
            </>
          )}
        </>
      )}
    </section>
  )
}

function RunHistoryStatus({ t, run }: { t: Props['t']; run: ModelingRunView }) {
  const { stages } = runPresentation(run.operation)
  const stage = t(stages.find(([id]) => id === run.stage)?.[1] ?? `modelingStage_${run.stage}`)
  switch (run.state) {
    case 'queued':
      return (
        <span className={css.caption}>
          {t('modelingRunQueued')}
        </span>
      )
    case 'running':
      return (
        <span className={css.historyProgress}>
          <span>
            {stage}
          </span>
          <progress
            aria-label={t('modelingProgress')}
            max={stages.length}
            value={stages.filter(([id]) => run.completed.includes(id)).length}
          />
        </span>
      )
    case 'cancelling':
      return (
        <span className={css.historyNotice}>
          {t('modelingRunCancelling')}
        </span>
      )
    case 'succeeded': {
      let summary: string
      if (run.operation === 'relations') summary = t(relationReviewStatus(run))
      else if (run.operation === 'alignment') summary = t(run.alignmentReady ? 'modelingReviewReady' : alignmentReviewStatus(run))
      else if (run.validationIssues) summary = t('modelingValidationIssues', { count: run.validationIssues })
      else summary = t('modelingIssuesSummary', { gaps: run.gaps ?? 0, relations: run.relationIssues ?? 0 })
      return (
        <span className={css.historyOutcome}>
          {summary}
        </span>
      )
    }
    case 'failed':
      return (
        <span
          className={css.historyFailure}
          title={run.detail}
        >
          {stage}{' · '}
          {run.problem ? t(`modelingError_${run.problem}`) : t('modelingState_failed')}
        </span>
      )
    case 'cancelled':
      return (
        <span className={css.caption}>
          {t('modelingRunCancelled', { stage })}
        </span>
      )
    case 'interrupted':
      return (
        <span className={css.historyNotice}>
          {t('modelingReconcile')}
        </span>
      )
  }
}

function FeatureModels({ t, result, runs, view, change, remote, openFile, startRelations, startAlignment, busy }: Pick<Props, 't' | 'view' | 'change' | 'remote' | 'openFile'> & {
  result: ModelingResult; runs: ModelingRunView[]
  startRelations: StartRelations; startAlignment: StartAlignment; busy: boolean
}) {
  const features = new Map(result.features?.map(feature => [feature.id, feature]))
  for (const run of runs) {
    if (!features.has(run.feature.id)) features.set(run.feature.id, run.feature)
  }
  const requested = runs.find(item => item.id === view.modelingRun)
  const feature = features.get(view.modelingFeature ?? '') ?? features.get(requested?.feature.id ?? '') ?? features.values().next().value
  if (!feature) {
    return (
      <p className={css.empty}>
        {t('modelingEmpty')}
      </p>
    )
  }
  const history = runs.filter(item => item.feature.id === feature.id && (item.operation === undefined || item.operation === 'alignment' && item.reviewApplied))
  const run = history.find(item => item.id === requested?.id)
    ?? history.find(item => item.currentModel) ?? history.find(item => item.state === 'succeeded' && !item.stale)
    ?? history.find(item => item.state === 'succeeded') ?? history[0]
  const review = runs.find(item => item.feature.id === feature.id && item.operation === 'alignment' && item.baselineId === result.baseline?.id)
  const unsettled = runs.some(item => item.feature.id === feature.id && !item.stale && modelRunUnsettled(item.state))
  return (
    <>
      <div className={css.card}>
        <label className={css.labeledField}>
          <span>
            {t('modelingSubfunction')}
          </span>
          <select
            aria-label={t('modelingSubfunction')}
            value={feature.id}
            onChange={event => change({ modelingFeature: event.target.value, modelingRun: undefined })}
          >
            {[...features.values()].map(item => (
              <option
                key={item.id}
                value={item.id}
              >
                {[item.section, item.name].filter(Boolean).join(' · ')}
              </option>
            ))}
          </select>
        </label>
        {run && history.length > 1 && (
          <label className={css.labeledField}>
            <span>
              {t('run')}
            </span>
            <select
              value={run.id}
              onChange={event => change({ modelingRun: event.target.value })}
            >
              {history.map(item => (
                <option
                  key={item.id}
                  value={item.id}
                >
                  {[item.materialLabel, item.updatedAt.slice(0, 19).replace('T', ' '), t(runStateLabel(item)), item.id.slice(0, 8)].join(' · ')}
                </option>
              ))}
            </select>
          </label>
        )}
        {run?.stale && (
          <span className={css.caption}>
            {t('modelingStale')}
          </span>
        )}
        <div className={css.actions}>
          <Button
            className={css.secondary}
            variant="outline"
            disabled={busy || unsettled || !result.available || !result.baseline || !result.features?.some(item => item.id === feature.id)}
            onClick={() => startRelations(feature.id)}
          >
            {t('modelingStage_relations')}
          </Button>
          {review && (
            <Button
              className={css.secondary}
              variant="outline"
              onClick={() => change({ page: 'modeling-run', modelingRun: review.id })}
            >
              {t('modelingReviewOpen')}
            </Button>
          )}
        </div>
      </div>
      {run ? (
        <ModelPreview
          key={run.id}
          t={t}
          run={run}
          baselineId={result.baseline?.id}
          view={view}
          change={change}
          remote={remote}
          openFile={openFile}
          reviewEnabled={!!result.available && !unsettled && !busy && (!history.some(item => item.currentModel) || !!run.currentModel)}
          startAlignment={startAlignment}
        />
      ) : (
        <p className={css.empty}>
          {t('modelingNoRequirements')}
        </p>
      )}
    </>
  )
}

function ModelPreview({ t, run, baselineId, view, change, remote, openFile, reviewEnabled, startAlignment }: {
  t: Props['t']; run: ModelingRunView; baselineId?: string; view: View; change: Props['change']; remote: Props['remote']; openFile: Props['openFile']
  reviewEnabled: boolean; startAlignment: StartAlignment
}) {
  const [traceInput, setTraceInput] = useState<{ requirements: Requirement[]; sourceHash?: string; loaded?: boolean }>({ requirements: [] })
  const [focus, setFocus] = useState<{ key: string; element: string }>()
  const [loaded, setLoaded] = useState<{ key: string; result: ModelingResult }>()
  const [index, setIndex] = useState<{ revision: string | null; result: ModelingResult }>()
  const [traceError, setTraceError] = useState(false)
  const [savedMessage, setSavedMessage] = useState('')
  const directory = `workbench-runs/${run.id}/model/`
  const selection = view.modelingEditors?.[run.id]
  const revisionId = selection ? selection.revisionId : run.currentEditorRevision ?? null
  const reviewKey = `${run.id}:${revisionId ?? 'original'}`
  const instruction = view.modelingReviewRequests?.[reviewKey] ?? ''
  const mode = selection?.mode ?? 'dsl'
  const editable = run.state === 'succeeded' || run.state === 'failed'
  const indexResult = index?.revision === revisionId ? index.result : undefined
  const catalog = indexResult?.editor
  const coverage = useMemo((): Mapped[] | undefined => {
    if (!catalog?.map) return
    try {
      const rows = JSON.parse(catalog.map).coverage
      const strings = (value: unknown) => Array.isArray(value) && value.every(item => typeof item === 'string')
      if (Array.isArray(rows) && rows.every(row => typeof row?.requirement_id === 'string' &&
        typeof row.reason === 'string' && ['covered', 'partial', 'missing', 'non_testable', 'external_dependency', 'deferred'].includes(row.status) &&
        strings(row.artifacts) && strings(row.assertions) && strings(row.uncovered_assertions))) return rows
    } catch { /* Display the missing map state for unreadable legacy output. */ }
  }, [catalog?.map])
  const requirementsPath = run.artifacts.find(item => item.path === `${directory}requirements.json`)?.path
  const { requirements } = traceInput
  const source = run.artifacts.find(item => item.sha256 === traceInput.sourceHash && item.path.startsWith(`workbench-runs/${run.id}/input/project/`) && item.path.endsWith('.md'))
  const current = requirements.find(item => item.requirement_id === selection?.requirementId) ?? requirements[0]
  const requirementId = current?.requirement_id
  const mapping = coverage?.find(item => item.requirement_id === requirementId)
  const fileKinds = useMemo(() => {
    const files = new Map<string, ModelKind>()
    for (const path of catalog?.files ?? []) {
      const kind = modelKinds.find(item => item === 'Environment' ? path === modelLocation.Environment : path.startsWith(modelLocation[item]))
      if (kind) files.set(path, kind)
    }
    return files
  }, [catalog?.files])
  const linkedIds = useMemo(() => {
    if (!coverage || !catalog?.files) return
    return new Set(coverage.filter(row => row.artifacts.some(ref => fileKinds.has(ref.split('#')[0]!)))
      .map(row => row.requirement_id))
  }, [coverage, catalog?.files, fileKinds])
  const repairFile = view.modelingRepairFile?.runId === run.id ? view.modelingRepairFile.file : undefined
  const groups = useMemo(() => {
    const groups = new Map<ModelKind, Map<string, Set<string>>>()
    for (const ref of mapping?.artifacts ?? []) {
      const [path, anchor] = ref.split('#')
      if (!path) continue
      const kind = fileKinds.get(path)
      if (!kind) continue
      const models = groups.get(kind) ?? new Map<string, Set<string>>()
      const elements = models.get(path) ?? new Set<string>()
      if (anchor) elements.add(anchor)
      models.set(path, elements)
      groups.set(kind, models)
    }
    const repairKind = repairFile && fileKinds.get(repairFile)
    if (repairFile && repairKind) {
      const models = groups.get(repairKind) ?? new Map<string, Set<string>>()
      if (!models.has(repairFile)) models.set(repairFile, new Set())
      groups.set(repairKind, models)
    }
    return groups
  }, [fileKinds, mapping, repairFile])
  const kind = modelKinds.find(item => selection?.file && groups.get(item)?.has(selection.file))
    ?? modelKinds.find(item => item === view.model && groups.has(item)) ?? modelKinds.find(item => groups.has(item))
  const models = kind && groups.get(kind)
  const file = selection?.file && models?.has(selection.file) ? selection.file : models?.keys().next().value ?? ''
  const key = JSON.stringify([run.id, revisionId, file])
  const elements = models?.get(file)
  const focusKey = JSON.stringify([key, requirementId])
  const element = focus?.key === focusKey ? focus.element : elements?.values().next().value ?? ''
  const result = loaded?.key === key ? loaded.result : undefined
  const opened = result?.editor
  const review = !!requirementId && catalog?.review?.includes(requirementId)
  const related = element ? coverage?.filter(item => item.artifacts.includes(`${file}#${element}`)) ?? [] : []
  useEffect(() => {
    if (!remote || !editable) return
    let cancelled = false
    void remote({ action: 'editor-index', runId: run.id, revisionId }).then(result => {
      if (!cancelled) setIndex({ revision: revisionId, result })
    }).catch(() => {
      if (!cancelled) setIndex({ revision: revisionId, result: { ok: false, problem: 'unavailable' } })
    })
    return () => { cancelled = true }
  }, [remote, run.id, revisionId, editable])
  useEffect(() => {
    if (!remote || !requirementsPath) return
    let cancelled = false
    void remote({ action: 'artifact', runId: run.id, path: requirementsPath }).then(response => {
      if (!response.ok || response.content === undefined) throw new Error('Requirements are unavailable')
      const content = JSON.parse(response.content)
      if (!Array.isArray(content.requirements) || !content.requirements.every((item: Requirement) =>
        typeof item?.requirement_id === 'string' && typeof item.source_text === 'string' &&
        typeof item.source_location?.section === 'string' && typeof item.source_location.start_line === 'number' &&
        typeof item.source_location.end_line === 'number')) throw new Error('Invalid requirements')
      if (!cancelled) setTraceInput({ loaded: true, requirements: content.requirements, sourceHash: content.source?.sha256 })
    }).catch(() => { if (!cancelled) setTraceError(true) })
    return () => { cancelled = true }
  }, [remote, run.id, requirementsPath])
  useEffect(() => {
    if (!remote || !file || !editable) return
    let cancelled = false
    void remote({ action: 'editor-open', runId: run.id, revisionId, file }).then(response => {
      if (!cancelled) setLoaded({ key, result: response })
    }).catch(() => {
      if (!cancelled) setLoaded({ key, result: { ok: false, problem: 'unavailable' } })
    })
    return () => { cancelled = true }
  }, [remote, run.id, key, file, revisionId, editable])
  const editSelection = (next: Partial<NonNullable<View['modelingEditors']>[string]>) =>
    ({ ...view.modelingEditors, [run.id]: { file, revisionId, mode, requirementId, ...next } })
  const selectRequirement = (id: string, nextFile = '') => {
    setSavedMessage('')
    setFocus(undefined)
    change({ modelingEditors: editSelection({ requirementId: id, file: nextFile }), modelingRepairFile: undefined })
  }
  const show = (model: ModelKind, nextFile: string) => {
    setSavedMessage('')
    setFocus(undefined)
    change({ model, modelingEditors: editSelection({ file: nextFile }) })
  }
  const setElement = (element: string) => setFocus({ key: focusKey, element })
  const withoutDraft = () => {
    const drafts = { ...view.modelingDrafts }
    delete drafts[key]
    return drafts
  }
  const save = (editor: EditorResult) => {
    const id = editor.revision?.id
    if (!id) return
    setSavedMessage(editor.revision!.path)
    setLoaded({ key: JSON.stringify([run.id, id, file]), result: { ok: true, editor } })
    change({ modelingDrafts: withoutDraft(), modelingEditors: editSelection({ file, revisionId: id, mode }) })
  }
  const diskPath = revisionId ? `workbench-runs/${run.id}/revisions/${revisionId}/model/${file}` : directory + file
  return (
    <>
      <div className={css.card}>
        {run.alignmentReady && revisionId === (run.currentEditorRevision ?? null) && (
          <p className={css.notice}>
            {t('modelingReviewReady')}
          </p>
        )}
        {catalog && !!catalog.revisions?.length && (
          <label className={css.labeledField}>
            <span>
              {t('modelEditorRevision')}
            </span>
            <select
              aria-label={t('modelEditorRevision')}
              value={revisionId ?? ''}
              onChange={event => {
                setFocus(undefined)
                setSavedMessage('')
                change({ modelingEditors: editSelection({ file, revisionId: event.target.value || null, mode }) })
              }}
            >
              <option value="">
                {t('modelEditorOriginal')}
              </option>
              {catalog.revisions?.map(item => (
                <option
                  key={item.id}
                  value={item.id}
                >
                  {`${item.createdAt.slice(0, 19)} · ${item.id.slice(0, 8)}${item.id === catalog.adopted ? ` · ${t('modelEditorAdopted')}` : ''}`}
                </option>
              ))}
            </select>
          </label>
        )}
        {editable && run.baselineId === baselineId && catalog && !!catalog.files?.length && (
          <div className={css.actions}>
            <Input
              className={css.field}
              aria-label={t('modelingReviewInstruction')}
              placeholder={t('modelingReviewInstruction')}
              value={instruction}
              maxLength={3000}
              onChange={event => change({ modelingReviewRequests: { ...view.modelingReviewRequests, [reviewKey]: event.target.value } })}
            />
            <Button
              className={css.secondary}
              variant="outline"
              disabled={!reviewEnabled}
              onClick={() => startAlignment(run.feature.id, { modelRunId: run.id, revisionId, instruction: instruction.trim() || undefined })}
            >
              {t('modelingStage_alignment')}
            </Button>
          </div>
        )}
        {requirements.length > 0 && (
          <label className={css.labeledField}>
            <span>
              {t('modelingRequirement')}
            </span>
            <select
              aria-label={t('modelingRequirement')}
              data-unlinked={linkedIds && !linkedIds.has(requirementId ?? '')}
              value={requirementId}
              onChange={event => selectRequirement(event.target.value)}
            >
              {requirements.map(item => (
                <option
                  key={item.requirement_id}
                  value={item.requirement_id}
                  data-unlinked={linkedIds && !linkedIds.has(item.requirement_id)}
                  data-note={linkedIds && !linkedIds.has(item.requirement_id) ? t('modelingUnlinkedLabel') : undefined}
                  aria-description={linkedIds && !linkedIds.has(item.requirement_id) ? t('modelingUnlinkedLabel') : undefined}
                >
                  {item.requirement_id}
                </option>
              ))}
            </select>
          </label>
        )}
        {!current && (
          <p
            className={traceError ? css.error : css.caption}
            role="status"
          >
            {traceError ? t('modelingNoLocation') : requirementsPath && !traceInput.loaded ? t('modelingLoading') : t('modelingNoRequirements')}
          </p>
        )}
        {current && (
          <div className={css.trace}>
            <p className={css.location}>
              {current.source_location.section}{' · '}{current.source_location.start_line}–{current.source_location.end_line}
            </p>
            <blockquote className={css.quote}>
              {current.source_text}
            </blockquote>
            {source && (
              <div className={css.actions}>
                <Button
                  className={css.secondary}
                  variant="outline"
                  onClick={() => openFile(source.path)}
                >
                  {t('modelingOpenSource')}
                </Button>
              </div>
            )}
            <p
              className={css.badge}
              data-state={review ? 'partial' : mapping?.status ?? 'pending'}
            >
              {review ? t('modelEditorReview') : mapping ? t(`modelingCoverage_${mapping.status}`) : t('modelEditorNoMap')}
            </p>
            {mapping?.reason && (
              <p className={css.caption}>
                {mapping.reason}
              </p>
            )}
            {mapping && (mapping.assertions.length > 0 || mapping.uncovered_assertions.length > 0) && (
              <details key={requirementId}>
                <summary>
                  {t('modelingAssertion')}{' ('}{mapping.assertions.length}{') · '}{t('modelingGap')}{' ('}{mapping.uncovered_assertions.length}{')'}
                </summary>
                {mapping.assertions.map(assertion => (
                  <p
                    key={assertion}
                    className={css.assertion}
                  >
                    <strong>
                      {t('modelingAssertion')}
                    </strong>
                    <span>
                      {assertion}
                    </span>
                  </p>
                ))}
                {mapping.uncovered_assertions.map(assertion => (
                  <p
                    key={assertion}
                    className={css.assertion}
                    data-state="partial"
                  >
                    <strong>
                      {t('modelingGap')}
                    </strong>
                    <span>
                      {assertion}
                    </span>
                  </p>
                ))}
              </details>
            )}
          </div>
        )}
      </div>
      {indexResult?.ok === false && (
        <p
          className={css.error}
          role="alert"
        >
          {t(`modelingError_${indexResult.problem ?? 'unavailable'}`)}
          {revisionId && (
            <Button
              variant="outline"
              onClick={() => change({ modelingEditors: editSelection({ file: '', revisionId: null }) })}
            >
              {t('modelEditorOriginal')}
            </Button>
          )}
        </p>
      )}
      {(current || repairFile) && (
        <div className={css.card}>
          <h3>
            {t('modelingLinkedModels')}
          </h3>
          {groups.size > 0 ? (
            <>
              <div
                className={css.modelKinds}
                role="group"
                aria-label={t('modelingLinkedModels')}
              >
                {modelKinds.map(item => (
                  <Button
                    key={item}
                    variant={kind === item ? 'primary' : 'outline'}
                    className={kind === item ? css.primary : css.secondary}
                    aria-pressed={kind === item}
                    disabled={!groups.has(item)}
                    onClick={() => show(item, '')}
                  >
                    {item}{' ('}{groups.get(item)?.size ?? 0}{')'}
                  </Button>
                ))}
              </div>
              <label className={css.labeledField}>
                <span>
                  {t('artifacts')}
                </span>
                <select
                  aria-label={t('artifacts')}
                  value={file}
                  onChange={event => kind && show(kind, event.target.value)}
                >
                  {[...models?.keys() ?? []].map(path => (
                    <option
                      key={path}
                      value={path}
                    >
                      {path}
                    </option>
                  ))}
                </select>
              </label>
              {elements && elements.size > 1 && (
                <label className={css.labeledField}>
                  <span>
                    {t('modelingElement')}
                  </span>
                  <select
                    value={elements.has(element) ? element : ''}
                    onChange={event => setElement(event.target.value)}
                  >
                    {!elements.has(element) && (
                      <option value="">
                        {element}
                      </option>
                    )}
                    {[...elements].map(name => (
                      <option
                        key={name}
                        value={name}
                      >
                        {name}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </>
          ) : (
            <p className={css.empty}>
              {editable && !indexResult ? t('modelingLoading') : coverage ? t('modelingNoLinkedModels') : t('modelEditorNoMap')}
            </p>
          )}
          {opened && kind && remote && (
            <>
              <div className={css.previewHeader}>
                <Button
                  className={css.secondary}
                  variant="outline"
                  onClick={() => openFile(diskPath)}
                >
                  {t('modelingOpenFile')}
                </Button>
              </div>
              <ModelFileEditor
                key={key}
                t={t}
                runId={run.id}
                file={file}
                kind={kind}
                revisionId={revisionId}
                opened={opened}
                draft={view.modelingDrafts?.[key]}
                changeDraft={value => change({ modelingDrafts: { ...view.modelingDrafts, [key]: value } })}
                discard={() => change({ modelingDrafts: withoutDraft() })}
                mode={mode}
                setMode={nextMode => change({ modelingEditors: editSelection({ file, revisionId, mode: nextMode }) })}
                element={element}
                selectElement={setElement}
                remote={remote}
                stale={run.baselineId !== baselineId}
                saved={save}
                adopted={editor => {
                  setLoaded({ key, result: { ok: true, editor: { ...opened, ...editor } } })
                  setIndex({ revision: revisionId, result: { ok: true, editor: { ...catalog, ...editor } } })
                }}
              />
              {savedMessage && (
                <p
                  className={css.notice}
                  role="status"
                >
                  {t('modelEditorSaved')}{' · '}{savedMessage}
                </p>
              )}
            </>
          )}
          {!result && file && editable && (
            <p
              className={css.caption}
              role="status"
            >
              {t('modelEditorLoading')}
            </p>
          )}
          {result?.ok === false && (
            <div
              className={css.error}
              role="alert"
            >
              <strong>
                {t(`modelingError_${result.problem ?? 'unavailable'}`)}
              </strong>
              {result.detail && (
                <span>
                  {result.detail}
                </span>
              )}
            </div>
          )}
          {element && opened && related.length > 0 && (
            <div className={css.trace}>
              <strong>
                {t('modelEditorRelated')}
              </strong>
              <div className={css.links}>
                {related.map(item => (
                  <Button
                    key={item.requirement_id}
                    className={css.fileButton}
                    variant="ghost"
                    onClick={() => selectRequirement(item.requirement_id, file)}
                  >
                    {item.requirement_id}
                  </Button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </>
  )
}
