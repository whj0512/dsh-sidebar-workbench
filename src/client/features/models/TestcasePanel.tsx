import { useEffect, useRef, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { ModelingAction, ModelingResult, ModelingRunView } from '../../../shared/modeling-api.ts'
import type { BatchView } from '../../../shared/testcase-api.ts'
import type { View } from '../../state/view-store.ts'
import css from './ModelingPanel.module.css'

type Translate = TranslateNS<'sidebarWorkbench'>
type Remote = (request: ModelingAction) => Promise<ModelingResult>

const states = {
  queued: 'modelingState_queued', running: 'modelingState_running', waiting: 'batchReview', blocked: 'batchBlocked',
  succeeded: 'testcasePublished', failed: 'modelingState_failed', cancelled: 'modelingState_cancelled', interrupted: 'modelingState_interrupted',
} as const
const steps = { dsl: 'modelingTitle', alignment: 'modelingStage_alignment', tests: 'testcaseOnly' } as const

export function BatchQueue({ t, batch, busy, navigate, control, current }: {
  t: Translate; batch: BatchView; busy: boolean; navigate: (id: string) => void; current: boolean
  control: (action: 'retry-batch-feature' | 'cancel-batch-feature', featureId: string) => void
}) {
  return (
    <section className={css.card}>
      <h3>
        {t('batchQueue')}
      </h3>
      <p className={`${css.path} ${css.testcaseMeta}`}>
        {t('batchVersion', { version: batch.materialLabel })}{' · '}{batch.id}
      </p>
      <p className={css.caption}>
        {Object.entries(states).flatMap(([state, key]) => {
          const count = batch.items.filter(item => item.state === state).length
          return count ? [`${t(key)} ${count}`] : []
        }).join(' · ')}
      </p>
      <ul className={css.stageList}>
        {batch.items.map(item => {
          const active = item.state === 'running' || item.state === 'queued' || item.state === 'waiting'
          const label = item.state === 'succeeded' && batch.operation === 'full' ? 'batchComplete' : states[item.state]
          return (
            <li
              key={item.featureId}
              className={css.batchItem}
              data-state={item.state}
            >
              <div className={css.batchItemHeader}>
                <strong>
                  {item.name}
                </strong>
                <span
                  className={css.badge}
                  data-state={item.state}
                >
                  {t(label)}
                </span>
              </div>
              <p className={css.caption}>
                {t(steps[item.step])}
              </p>
              {item.detail && (
                <p className={css.path}>
                  {item.detail === 'unsettled' || item.detail === 'executor' || item.detail === 'validation' || item.detail === 'changed'
                    ? t(`modelingError_${item.detail}`) : item.detail}
                </p>
              )}
              <div className={css.actions}>
                {item.runId && (
                  <Button
                    className={css.secondary}
                    variant="outline"
                    onClick={() => navigate(item.runId!)}
                  >
                    {t('run')}
                  </Button>
                )}
                {active && (
                  <Button
                    className={css.secondary}
                    variant="outline"
                    disabled={busy}
                    onClick={() => control('cancel-batch-feature', item.featureId)}
                  >
                    {t('cancel')}
                  </Button>
                )}
                {current && !active && item.state !== 'succeeded' && (
                  <Button
                    className={css.secondary}
                    variant="outline"
                    disabled={busy}
                    onClick={() => control('retry-batch-feature', item.featureId)}
                  >
                    {t('batchRetry')}
                  </Button>
                )}
              </div>
            </li>
          )
        })}
      </ul>
    </section>
  )
}

export function TestcasePanel({ t, view, change, result, runs, remote, openFile, busy, start, blocked }: {
  t: Translate; view: View; change: (patch: Partial<View>) => void; result: ModelingResult; runs: ModelingRunView[];
  remote?: Remote; openFile: (path: string) => void; busy: boolean; start: (model: ModelingRunView) => void; blocked: boolean
}) {
  const features = result.features ?? []
  const feature = features.find(row => row.id === view.modelingFeature) ?? features[0]
  const history = runs.filter(run => run.feature.id === feature?.id && run.operation === 'tests' && run.testcase)
  const model = runs.find(run => run.feature.id === feature?.id && run.currentModel)
  const priorProblem = runs.find(run => run.feature.id === feature?.id && (run.operation === 'tests' || run.operation === 'alignment' && !model?.alignmentReady) &&
    (!!run.problem || run.review?.passed === false))
  const version = history.find(run => run.id === view.testcaseRun) ?? history.find(run => !run.stale) ?? history[0]
  const runId = version?.id
  const workbook = version?.testcase?.workbook
  const [checked, setChecked] = useState<{ id: string; readable: boolean }>()
  const [downloading, setDownloading] = useState(false)
  const [downloadError, setDownloadError] = useState<string>()
  const alive = useRef(false)
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])
  useEffect(() => {
    if (!remote || !runId) return
    let current = true
    void remote({ action: 'testcase-result', runId }).then(result => {
      if (current) setChecked({ id: runId, readable: result.ok && !!result.testcaseReport })
    }).catch(() => { if (current) setChecked({ id: runId, readable: false }) })
    return () => { current = false }
  }, [remote, runId])

  const readable = !!remote && !!workbook && checked?.id === runId && checked?.readable
  const readError = !!runId && ((checked?.id === runId && !checked.readable) || downloadError === runId)
  const download = async () => {
    if (!remote || !version) return
    setDownloadError(undefined)
    setDownloading(true)
    try {
      const response = await remote({ action: 'testcase-download', runId: version.id })
      if (!alive.current) return
      if (!response.ok || !response.workbookBase64) throw new Error('Missing workbook')
      const bytes = Uint8Array.from(atob(response.workbookBase64), char => char.charCodeAt(0))
      const url = URL.createObjectURL(new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }))
      const link = document.createElement('a')
      link.href = url
      link.download = version.stale || history[0]?.id !== version.id ? `测试用例-${version.id.slice(0, 8)}.xlsx` : '测试用例.xlsx'
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch { if (alive.current) setDownloadError(version.id) }
    finally { if (alive.current) setDownloading(false) }
  }

  return (
    <div className={css.card}>
      <label className={css.labeledField}>
        <span>
          {t('modelingFeatures')}
        </span>
        <select
          aria-label={t('modelingFeatures')}
          value={feature?.id ?? ''}
          disabled={!features.length}
          onChange={event => change({ modelingFeature: event.target.value, testcaseRun: undefined })}
        >
          {features.map(row => (
            <option
              key={row.id}
              value={row.id}
            >
              {row.name}
            </option>
          ))}
        </select>
      </label>
      {model && (
        <p className={`${css.path} ${css.testcaseMeta}`}>
          {t('testcaseModel', { id: model.id })}
        </p>
      )}
      <div className={css.actions}>
        <Button
          className={css.primary}
          variant="primary"
          disabled={busy || blocked || !model?.alignmentReady || !result.modelingMaxConcurrency}
          onClick={() => model && start(model)}
        >
          {t('testcaseRegenerate')}
        </Button>
        <Button
          className={css.secondary}
          variant="outline"
          onClick={() => change({ page: 'models', modelingFeature: feature?.id, modelingRun: model?.id })}
        >
          {t('issues')}
        </Button>
      </div>
      {(!model?.alignmentReady || !result.modelingMaxConcurrency) && (
        <p className={`${css.notice} ${css.testcaseNotice}`}>
          {t(result.modelingMaxConcurrency ? 'testcaseBlocked' : 'testcaseUnavailable')}
        </p>
      )}
      {priorProblem && priorProblem.baselineId === result.baseline?.id && (
        <div className={css.actions}>
          <Button
            className={css.secondary}
            variant="outline"
            onClick={() => change({ page: 'modeling-run', modelingRun: priorProblem.id, modelingBatch: priorProblem.batchId })}
          >
            {t(priorProblem.operation === 'alignment' ? 'modelingRepairReview' : 'issues')}
          </Button>
        </div>
      )}
      {!workbook && (
        <p className={css.empty}>
          {t('testcaseNone')}
        </p>
      )}
      {version && workbook && (
        <>
          <label className={`${css.labeledField} ${css.testcaseSection}`}>
            <span>
              {t('testcaseHistory')}
            </span>
            <select
              aria-label={t('testcaseHistory')}
              value={version.id}
              onChange={event => change({ testcaseRun: event.target.value })}
            >
              {history.map((row, index) => (
                <option
                  key={row.id}
                  value={row.id}
                >
                  {row.materialLabel}{' · '}{row.id.slice(0, 8)}{' · '}{t(row.stale || index !== 0 ? 'testcaseHistory' : 'testcaseCurrent')}
                </option>
              ))}
            </select>
          </label>
          <p className={`${css.path} ${css.testcaseMeta}`}>
            {t('testcaseVersion', { id: version.id })}{' · '}{t('testcaseModel', { id: version.testModelRunId ?? '' })}
          </p>
          {readError && (
            <p
              className={css.error}
              role="alert"
            >
              {t('testcaseReadError')}
            </p>
          )}
          <div className={css.actions}>
            <Button
              className={css.secondary}
              variant="outline"
              disabled={!readable}
              onClick={() => openFile(workbook.path)}
            >
              {t('testcaseOpen')}
            </Button>
            <Button
              className={css.secondary}
              variant="outline"
              disabled={!readable || downloading}
              onClick={() => void download()}
            >
              {t('testcaseDownload')}
            </Button>
          </div>
        </>
      )}
    </div>
  )
}
