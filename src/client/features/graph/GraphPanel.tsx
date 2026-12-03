import { useEffect, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { GraphAction, GraphFeature, GraphPreview, GraphRelation, GraphResult, GraphRun } from '../../../shared/graph-api.ts'
import type { View } from '../../state/view-store.ts'
import type { GraphTone } from './graph-issue-format.ts'
import { GraphIssuesSection } from './GraphIssuesSection.tsx'
import { UploadConfirmation, UploadReceipt, UploadTargetPicker, uploadStatus } from './UploadPanel.tsx'
import ui from './GraphPanel.module.css'

type T = TranslateNS<'sidebarWorkbench'>
type Remote = (request: GraphAction) => Promise<GraphResult>
type FileOpener = (path: string) => void
const active = (state: GraphRun['state']) => state === 'queued' || state === 'running' || state === 'cancelling'
const relationTone = (disposition: GraphRelation['disposition']): GraphTone =>
  disposition === 'included' ? 'active' : disposition === 'outside' || disposition === 'external' ? 'neutral' : 'warning'
const featureTone = (feature: GraphFeature): GraphTone =>
  feature.excluded && feature.excluded !== 'ancestor' ? 'warning' : feature.aligned ? 'success' : 'active'
const runStateTone = (state: GraphRun['state']): GraphTone =>
  state === 'succeeded' ? 'success' : state === 'failed' ? 'error' : state === 'running' ? 'active'
    : state === 'cancelling' || state === 'interrupted' ? 'warning' : 'neutral'

function Failure({ t, result }: { t: T; result?: GraphResult }) {
  if (!result || result.ok) return null
  return (
    <p
      className={ui.errorNotice}
      role="alert"
    >
      {t(`graphProblem_${result.problem ?? 'unavailable'}`)}
      {result.detail ? ` · ${result.detail}` : ''}
    </p>
  )
}

export function GraphHistory({ t, remote, openRun }: { t: T; remote?: Remote; openRun: (id: string) => void }) {
  const [runs, setRuns] = useState<GraphRun[]>([])
  useEffect(() => {
    let live = true
    void remote?.({ action: 'history' }).then(result => {
      if (live && result.ok) setRuns(result.runs ?? [])
    }).catch(() => {})
    return () => { live = false }
  }, [remote])
  if (!runs.length) return null
  return (
    <section className={ui.historyCard}>
      <div className={ui.cardHeader}>
        <h3>
          {t('graphRuns')}
        </h3>
        <span className={ui.countBadge}>
          {runs.length}
        </span>
      </div>
      <div className={ui.actions}>
        {runs.map(run => (
          <Button
            key={run.id}
            className={ui.secondaryButton}
            variant="outline"
            onClick={() => openRun(run.id)}
          >
            {run.upload ? run.upload.repository + ' · ' + t(uploadStatus(run)) : `${run.id.slice(0, 8)} · ${t(`graphState_${run.state}`)}`}
          </Button>
        ))}
      </div>
    </section>
  )
}

function Relations({ t, data, view, change, openFile }: { t: T; data: GraphPreview; view: View; change: (patch: Partial<View>) => void; openFile: FileOpener }) {
  const kinds = [...new Set(data.relations.map(row => row.type))]
  const rows = data.relations.map((row, index) => ({ row, index })).filter(({ row }) =>
    (!view.graphType || row.type === view.graphType) &&
    (!view.graphFeature || row.sourceId === view.graphFeature || row.targetId === view.graphFeature))
  return (
    <section className={ui.card}>
      <div className={ui.cardHeader}>
        <h3>
          {t('graphLocalRelations')}
        </h3>
        <span className={ui.countBadge}>
          {`${rows.length} / ${data.relations.length}`}
        </span>
      </div>
      <div className={ui.filterGrid}>
        <label className={ui.selectField}>
          <span>
            {t('graphByFeature')}
          </span>
          <select
            className={ui.select}
            aria-label={t('graphByFeature')}
            value={view.graphFeature ?? ''}
            onChange={event => change({ graphFeature: event.target.value })}
          >
            <option value="">
              {t('graphAll')}
            </option>
            {data.features.map(feature => (
              <option
                key={feature.id}
                value={feature.id}
              >
                {feature.name}
              </option>
            ))}
          </select>
        </label>
        <label className={ui.selectField}>
          <span>
            {t('graphByType')}
          </span>
          <select
            className={ui.select}
            aria-label={t('graphByType')}
            value={view.graphType ?? ''}
            onChange={event => change({ graphType: event.target.value })}
          >
            <option value="">
              {t('graphAll')}
            </option>
            {kinds.map(kind => (
              <option
                key={kind}
                value={kind}
              >
                {kind}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className={ui.relationList}>
        {rows.map(({ row, index }) => (
          <details
            key={index}
            className={ui.relationItem}
            data-tone={relationTone(row.disposition)}
          >
            <summary className={ui.relationSummary}>
              <span className={ui.relationEndpoint}>
                {row.source}
              </span>
              <span
                className={ui.relationArrow}
                aria-hidden="true"
              >
                {'→'}
              </span>
              <span className={ui.relationTypePill}>
                {`${row.type}${row.subtype ? ` · ${row.subtype}` : ''}`}
              </span>
              <span
                className={ui.relationArrow}
                aria-hidden="true"
              >
                {'→'}
              </span>
              <span className={ui.relationEndpoint}>
                {row.target}
              </span>
            </summary>
            <div className={ui.relationBody}>
              <div className={ui.relationBadges}>
                <span
                  className={ui.badge}
                  data-tone={relationTone(row.disposition)}
                >
                  {t(`graphRelation_${row.disposition}`)}
                </span>
                {!row.evidence.length && (
                  <span
                    className={ui.badge}
                    data-tone="warning"
                  >
                    {t('graphRelation_missing-evidence')}
                  </span>
                )}
              </div>
              {row.evidence.length > 0 && (
                <div className={ui.evidenceList}>
                  {row.evidence.map((item, evidenceIndex) => (
                    <blockquote
                      key={evidenceIndex}
                      className={ui.evidenceQuote}
                    >
                      <div className={ui.evidenceText}>
                        {item.section && (
                          <strong className={ui.evidenceSection}>
                            {item.section}
                            {' '}
                          </strong>
                        )}
                        {item.text}
                      </div>
                      {item.file && (
                        <div className={ui.evidenceFooter}>
                          <Button
                            className={ui.secondaryButton}
                            variant="outline"
                            onClick={() => openFile(item.file!)}
                          >
                            {t('graphOpenEvidence')}
                          </Button>
                        </div>
                      )}
                    </blockquote>
                  ))}
                </div>
              )}
              <div className={ui.subActions}>
                <Button
                  className={ui.secondaryButton}
                  variant="outline"
                  onClick={() => openFile(data.original)}
                >
                  {t('graphOriginal')}
                </Button>
              </div>
              <div className={ui.featureDetailsList}>
                {data.features.filter(feature => feature.id === row.sourceId || feature.id === row.targetId).map(feature => (
                  <details
                    key={feature.id}
                    className={ui.featureSubDetails}
                  >
                    <summary className={ui.featureSubSummary}>
                      {feature.name}
                    </summary>
                    <div className={ui.featureSubBody}>
                      <Button
                        className={ui.secondaryButton}
                        variant="outline"
                        onClick={() => openFile(feature.source)}
                      >
                        {t('graphOpenEvidence')}
                      </Button>
                      {feature.models.map(file => (
                        <Button
                          key={file.path}
                          className={ui.fileButton}
                          variant="outline"
                          onClick={() => openFile(file.path)}
                        >
                          {file.path.split('/').at(-1)}
                        </Button>
                      ))}
                    </div>
                  </details>
                ))}
              </div>
            </div>
          </details>
        ))}
      </div>
      {data.issues.length > 0 && (
        <GraphIssuesSection
          title={t('graphIssues')}
          items={data.issues}
          tone="warning"
          openFile={openFile}
          openEvidenceLabel={t('graphOpenEvidence')}
        />
      )}
    </section>
  )
}

function RunResult({ t, result, send, openFile, busy }: { t: T; result?: GraphResult; send: (action: GraphAction) => void; openFile: FileOpener; busy: boolean }) {
  const { run, report, manifest } = result ?? {}
  if (!run) {
    return (
      <Failure
        t={t}
        result={result}
      />
    )
  }
  return (
    <section className={ui.card}>
      <div className={ui.cardHeader}>
        <h3>
          {t('graphRunDetail')}
        </h3>
        <span
          className={ui.badge}
          data-tone={runStateTone(run.state)}
        >
          {t(`graphState_${run.state}`)}
        </span>
      </div>
      <p
        className={ui.runStatusRow}
        role="status"
      >
        <code className={ui.runId}>
          {run.id}
        </code>
        {' · '}
        <span>
          {t(`graphState_${run.state}`)}
        </span>
      </p>
      {manifest && (
        <div className={ui.manifestMeta}>
          <span className={ui.metaPill}>
            {`${manifest.materialVersion} · #${manifest.publication}`}
          </span>
          <span>
            {manifest.features.map(feature => feature.name).join(' / ')}
          </span>
          {run.current === false && (
            <span
              className={ui.badge}
              data-tone="warning"
            >
              {t('graphHistorical')}
            </span>
          )}
        </div>
      )}
      {report && (
        <>
          <div className={ui.metricsGrid}>
            <div className={ui.metricTile}>
              <span className={ui.metricLabel}>
                {t('graphTriples')}
              </span>
              <strong className={ui.metricValue}>
                {report.triples}
              </strong>
            </div>
            <div className={ui.metricTile}>
              <span className={ui.metricLabel}>
                {t('graphEntities')}
              </span>
              <strong className={ui.metricValue}>
                {report.entities}
              </strong>
            </div>
            <div className={ui.metricTile}>
              <span className={ui.metricLabel}>
                {t('graphRelationCount')}
              </span>
              <strong className={ui.metricValue}>
                {report.relations}
              </strong>
            </div>
            <div className={ui.metricTile}>
              <span className={ui.metricLabel}>
                {t('graphDeclared')}
              </span>
              <strong className={ui.metricValue}>
                {report.declaredRelations}
              </strong>
            </div>
          </div>
          <div className={ui.issueGroup}>
            {[{ label: 'graphIssues' as const, rows: report.issues }, { label: 'graphWarnings' as const, rows: report.warnings }].map(group => (
              <GraphIssuesSection
                key={group.label}
                title={t(group.label)}
                items={group.rows}
                tone={group.rows.length === 0 ? 'neutral' : group.label === 'graphIssues' ? 'error' : 'warning'}
                defaultOpen={group.label === 'graphIssues' && group.rows.length > 0}
              />
            ))}
          </div>
        </>
      )}
      <div className={ui.artifactActions}>
        {active(run.state) && (
          <Button
            className={ui.secondaryButton}
            variant="outline"
            disabled={busy || run.state === 'cancelling'}
            onClick={() => send({ action: 'cancel', runId: run.id })}
          >
            {t('graphCancel')}
          </Button>
        )}
        {run.state === 'succeeded' && (
          <Button
            className={ui.primaryButton}
            variant="primary"
            disabled={busy}
            onClick={() => send({ action: 'download', runId: run.id })}
          >
            {t('graphDownload')}
          </Button>
        )}
        {run.artifacts.filter(path => !path.endsWith('.ttl')).map(path => (
          <Button
            key={path}
            className={ui.fileButton}
            variant="outline"
            onClick={() => openFile(path)}
          >
            {path.split('/').at(-1)}
          </Button>
        ))}
      </div>
    </section>
  )
}

export function GraphPanel({ t, view, change, remote, openFile }: { t: T; view: View; change: (patch: Partial<View>) => void; remote?: Remote; openFile: FileOpener }) {
  const [inspection, setInspection] = useState<GraphResult>()
  const [runs, setRuns] = useState<GraphRun[]>([])
  const [result, setResult] = useState<GraphResult>()
  const [detail, setDetail] = useState<GraphResult>()
  const [confirmation, setConfirmation] = useState<{ data: GraphPreview; requestKey: string }>()
  const [uploadPreview, setUploadPreview] = useState<GraphResult['uploadPreview']>()
  const [uploadCatalog, setUploadCatalog] = useState<GraphResult['uploadCatalog']>()
  const [busy, setBusy] = useState(false)
  const [reload, setReload] = useState(0)
  const detailsOnly = view.page === 'graph-run'
  const runId = view.graphRun ?? runs[0]?.id
  const polling = runs.some(run => active(run.state))
  const preview = inspection?.preview
  const featureIds = view.graphSelection?.fingerprint === preview?.fingerprint
    ? view.graphSelection?.ids ?? [] : preview?.features.filter(feature => !feature.excluded || feature.excluded === 'ancestor').map(feature => feature.id) ?? []
  useEffect(() => {
    let live = true
    if (!remote) return
    void remote({ action: detailsOnly ? 'history' : 'inspect' }).then(value => {
      if (!live) return
      setInspection(value)
      setRuns(value.runs ?? [])
    }).catch(() => { if (live) setInspection({ ok: false, problem: 'unavailable' }) })
    return () => { live = false }
  }, [remote, reload, detailsOnly])
  useEffect(() => {
    if (!remote || !runId) return
    let live = true
    let timer: ReturnType<typeof setTimeout>
    const refresh = async () => {
      try {
        const next = await remote({ action: 'detail', runId })
        if (live) setDetail(next)
        if (live && polling) {
          const history = await remote({ action: 'history' })
          if (live && history.ok) setRuns(history.runs ?? [])
        }
      } catch {
        if (live) setDetail({ ok: false, problem: 'unavailable' })
      }
      if (live && polling) timer = setTimeout(() => void refresh(), 900)
    }
    void refresh()
    return () => { live = false; clearTimeout(timer) }
  }, [remote, runId, reload, polling])
  const send = async (action: GraphAction) => {
    if (!remote || busy) return
    setBusy(true)
    setResult(undefined)
    try {
      const next = await remote(action)
      setResult(next)
      if (action.action === 'upload-repositories') {
        setUploadPreview(undefined)
        setUploadCatalog(next.uploadCatalog)
      }
      if (action.action === 'upload-preview') {
        setUploadPreview(next.uploadPreview)
        if (next.problem === 'changed') {
          const catalog = await remote({ action: 'upload-repositories', serviceId: action.serviceId })
          setUploadCatalog(catalog.uploadCatalog)
        }
      }
      if (action.action === 'upload-confirm') {
        setUploadPreview(undefined)
        if (next.acceptedRunId) change({ graphRun: next.acceptedRunId })
        setReload(value => value + 1)
      }
      if (action.action === 'upload-check') setReload(value => value + 1)
      if (action.action === 'preview' && next.ok && next.preview) setConfirmation({ data: next.preview, requestKey: crypto.randomUUID() })
      if (action.action === 'start') {
        if (next.ok && next.acceptedRunId) {
          setConfirmation(undefined)
          change({ graphRun: next.acceptedRunId })
        }
        if (next.ok || next.problem === 'changed') {
          setConfirmation(undefined)
          setReload(value => value + 1)
        }
      }
      if (action.action === 'cancel') setReload(value => value + 1)
      if (action.action === 'download' && next.ok && next.data) {
        const bytes = Uint8Array.from(atob(next.data), char => char.charCodeAt(0))
        const url = URL.createObjectURL(new Blob([bytes], { type: 'text/turtle' }))
        const anchor = document.createElement('a')
        anchor.href = url
        anchor.download = `project-${action.runId.slice(0, 8)}.abox.ttl`
        anchor.click()
        setTimeout(() => URL.revokeObjectURL(url), 1000)
      }
    } catch {
      setResult({ ok: false, problem: 'unavailable' })
    } finally {
      setBusy(false)
    }
  }
  return (
    <section
      className={ui.panel}
      aria-label={t(detailsOnly ? 'graphRunDetail' : 'graph')}
    >
      <header className={ui.header}>
        <h2>
          {t(detailsOnly ? 'graphRuns' : 'graph')}
        </h2>
        <div className={ui.headerActions}>
          <Button
            className={ui.secondaryButton}
            variant="outline"
            onClick={() => {
              setConfirmation(undefined)
              setUploadPreview(undefined)
              setUploadCatalog(undefined)
              setReload(value => value + 1)
            }}
          >
            {t('graphRefresh')}
          </Button>
          {detailsOnly && (
            <Button
              className={ui.secondaryButton}
              variant="outline"
              onClick={() => change({ page: 'graph' })}
            >
              {t('graph')}
            </Button>
          )}
        </div>
      </header>
      {!inspection && (
        <p
          className={ui.statusBanner}
          role="status"
        >
          {t(remote ? 'graphLoading' : 'graphProblem_unavailable')}
        </p>
      )}
      <Failure
        t={t}
        result={inspection}
      />
      <Failure
        t={t}
        result={result}
      />
      {!detailsOnly && preview && (
        <>
          <section className={ui.card}>
            <div className={ui.cardHeader}>
              <h3>
                {t('ttl')}
              </h3>
              <span className={ui.metaPill}>
                {`${preview.materialVersion} · ${t('graphPublication')} ${preview.publication || '—'}`}
              </span>
            </div>
            {!inspection?.available && (
              <p
                className={ui.statusBanner}
                role="status"
              >
                {t('graphProblem_unavailable')}
              </p>
            )}
            <fieldset className={ui.selectionGroup}>
              <legend className={ui.selectionLegend}>
                {t('graphSelectFeatures')}
              </legend>
              {preview.features.map(feature => {
                const disabled = !!feature.excluded && feature.excluded !== 'ancestor'
                const selected = featureIds.includes(feature.id)
                return (
                  <label
                    key={feature.id}
                    className={ui.featureOption}
                    data-selected={selected ? 'true' : 'false'}
                    data-disabled={disabled ? 'true' : 'false'}
                  >
                    <input
                      type="checkbox"
                      checked={selected}
                      disabled={disabled}
                      onChange={event => {
                        const ids = event.target.checked ? [...featureIds, feature.id] : featureIds.filter(id => id !== feature.id)
                        change({ graphSelection: { fingerprint: preview.fingerprint, ids } })
                        setConfirmation(undefined)
                      }}
                    />
                    <span className={ui.featureBody}>
                      <span className={ui.featureName}>
                        {feature.name}
                      </span>
                      <span className={ui.featureMeta}>
                        <span
                          className={ui.badge}
                          data-tone={featureTone(feature)}
                        >
                          {t(feature.excluded && feature.excluded !== 'ancestor' ? `graphExclude_${feature.excluded}` : feature.aligned ? 'graphAligned' : 'graphUnified')}
                        </span>
                        {feature.runId && (
                          <code className={ui.codePill}>
                            {feature.runId.slice(0, 8)}
                          </code>
                        )}
                      </span>
                    </span>
                  </label>
                )
              })}
            </fieldset>
            <div className={ui.actions}>
              <Button
                className={ui.secondaryButton}
                variant="outline"
                disabled={!inspection?.available || !featureIds.length || polling || busy}
                onClick={() => void send({ action: 'preview', featureIds })}
              >
                {t('graphPreview')}
              </Button>
            </div>
            {confirmation && (
              <section
                className={ui.confirmCard}
                aria-label={t('graphConfirmScope')}
              >
                <div className={ui.cardHeader}>
                  <h4>
                    {t('graphConfirmScope')}
                  </h4>
                  <span className={ui.countBadge}>
                    {`${t('graphDeclared')} ${confirmation.data.relations.filter(row => row.disposition === 'included').length} / ${confirmation.data.relations.length}`}
                  </span>
                </div>
                <ul className={ui.scopeList}>
                  {confirmation.data.features.map(feature => (
                    <li
                      key={feature.id}
                      className={ui.scopeItem}
                    >
                      <span className={ui.scopeItemName}>
                        {feature.name}
                      </span>
                      <span
                        className={ui.badge}
                        data-tone={feature.excluded ? 'warning' : 'success'}
                      >
                        {t(feature.excluded ? `graphExclude_${feature.excluded}` : 'graphRelation_included')}
                      </span>
                    </li>
                  ))}
                </ul>
                <details
                  className={ui.issueDisclosure}
                  data-tone="neutral"
                >
                  <summary className={ui.issueSummary}>
                    <span>
                      {t('graphExcludedRelations')}
                    </span>
                    {' '}
                    <span className={ui.issueCount}>
                      {confirmation.data.relations.filter(row => row.disposition !== 'included').length}
                    </span>
                  </summary>
                  {confirmation.data.relations.some(row => row.disposition !== 'included') && (
                    <ul className={ui.issueList}>
                      {confirmation.data.relations.filter(row => row.disposition !== 'included').map((row, index) => (
                        <li
                          key={index}
                          className={ui.issueItem}
                        >
                          {`${row.source} → ${row.target} · ${t(`graphRelation_${row.disposition}`)}`}
                        </li>
                      ))}
                    </ul>
                  )}
                </details>
                <div className={ui.actions}>
                  <Button
                    className={ui.primaryButton}
                    variant="primary"
                    disabled={busy || !confirmation.data.features.some(feature => !feature.excluded)}
                    onClick={() => void send({ action: 'start', featureIds, fingerprint: confirmation.data.fingerprint, requestKey: confirmation.requestKey })}
                  >
                    {t('graphStart')}
                  </Button>
                </div>
              </section>
            )}
          </section>
          <Relations
            t={t}
            data={preview}
            view={view}
            change={change}
            openFile={openFile}
          />
        </>
      )}
      {runs.length > 0 && (
        <div className={ui.selectorBar}>
          <label className={ui.selectField}>
            <span>
              {t('graphRuns')}
            </span>
            <select
              className={ui.select}
              aria-label={t('graphRuns')}
              value={runId}
              onChange={event => {
                setUploadPreview(undefined)
                setUploadCatalog(undefined)
                change({ graphRun: event.target.value })
              }}
            >
              {runs.map(run => (
                <option
                  key={run.id}
                  value={run.id}
                >
                  {run.upload ? run.upload.repository + ' · ' + t(uploadStatus(run)) : `${run.id.slice(0, 8)} · ${t(`graphState_${run.state}`)}`}
                </option>
              ))}
            </select>
          </label>
        </div>
      )}
      {detail?.run?.id === runId && detail?.run?.upload ? (
        <UploadReceipt
          t={t}
          run={detail.run}
          busy={busy}
          send={action => void send(action)}
          reselect={sourceRunId => {
            setUploadCatalog(undefined)
            change({ graphRun: sourceRunId })
          }}
        />
      ) : (
        <RunResult
          t={t}
          result={detail?.run && detail.run.id !== runId ? undefined : detail}
          busy={busy}
          send={action => void send(action)}
          openFile={openFile}
        />
      )}
      {detail?.run?.id === runId && detail?.run?.current && detail.manifest && (
        <UploadTargetPicker
          key={detail.manifest.runId}
          t={t}
          runId={detail.manifest.runId}
          services={inspection?.uploadServices ?? []}
          catalog={uploadCatalog}
          busy={busy}
          send={action => void send(action)}
          reset={() => {
            setUploadPreview(undefined)
            setResult(undefined)
          }}
        />
      )}
      {uploadPreview?.sourceRunId === runId && uploadPreview && (
        <UploadConfirmation
          key={uploadPreview.confirmation}
          t={t}
          preview={uploadPreview}
          busy={busy}
          send={action => void send(action)}
          cancel={() => setUploadPreview(undefined)}
        />
      )}
    </section>
  )
}
