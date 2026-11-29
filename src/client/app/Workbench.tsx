/** Native sidebar presentation; all execution facts arrive from the injected domain object. */
import { useCallback, useEffect, useId, useMemo, useRef, type ReactNode } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import { sessionFileAddress } from '@deepseek-ai/dsh-util-workspace-path'
import { initialView, type Page, type View } from '../state/view-store.ts'
import type { } from '../i18n/locales.ts'
import css from '../styles/Workbench.module.css'
import { MaterialsForm } from '../features/project/MaterialsForm.tsx'
import { WorkbenchChrome } from '../components/WorkbenchChrome.tsx'
import type { WorkbenchProps } from './workbench-types.ts'
export type { WorkbenchProps, WorkbenchInjected } from './workbench-types.ts'
import { ProjectPanel } from '../features/project/ProjectPanel.tsx'
import { ProjectSummary } from '../features/project/ProjectSummary.tsx'
import { WorkflowOverview } from '../components/WorkflowOverview.tsx'
import { ItemizationPanel } from '../features/project/ItemizationPanel.tsx'
import { GraphHistory, GraphPanel } from '../features/graph/GraphPanel.tsx'
import { ModelingPanel } from '../features/models/ModelingPanel.tsx'

/** @param props - Framework-bound hooks, view state and commands. @returns Workspace-following workbench. */
export function Workbench({ t, sessionId, tab, data, useStore, actions, project, draftChanged, listFiles, itemization, modeling, graph, openModelSession }: WorkbenchProps): ReactNode {
  const bucket = `${sessionId}:${tab.id}:${data.workspace?.workspaceId ?? 'unbound'}`
  const executionRunId = data.phase === 'ready'
    ? data.projectResult?.modelingSessions?.find(session => session.sessionId === sessionId)?.runId
    : undefined
  const fallback = useMemo<View>(() => executionRunId
    ? { ...initialView, page: 'modeling-run', modelingRun: executionRunId }
    : initialView, [executionRunId])
  const view = useStore(s => s.views[bucket]) ?? fallback
  const change = useCallback((patch: Partial<View>) => actions.change(bucket, patch, fallback), [actions, bucket, fallback])
  const hasDraft = view.draft.length > 0 || view.itemizationFeedback.length > 0 || Object.keys(view.modelingDrafts ?? {}).length > 0
  useEffect(() => { draftChanged(bucket, hasDraft, tab.signal) }, [draftChanged, bucket, hasDraft, tab.signal])
  const go = useCallback((page: Page) => change({ page }), [change])
  const materialFields = useMemo(() => ({ original: view.original, markdown: view.markdown, version: view.version, sameVersion: view.sameVersion }), [view.original, view.markdown, view.version, view.sameVersion])
  const initializing = useRef<string>()
  const initialize = useCallback(() => {
    initializing.current = bucket
    project('initialize', { materials: { ...materialFields, sameVersion: true } })
  }, [project, materialFields, bucket])
  useEffect(() => {
    if (initializing.current !== bucket) { initializing.current = undefined; return }
    if (!data.projectLoading && data.projectResult?.ok && data.projectResult.binding && data.projectResult.project?.materials) {
      initializing.current = undefined
      go('flow')
    }
  }, [bucket, data.projectLoading, data.projectResult, go])
  const openMaterial = useCallback((path: string) => tab.actions.openResource(sessionFileAddress(sessionId, path)), [tab.actions, sessionId])
  const uid = useId()
  const primary = ['models', 'tests', 'graph'].includes(view.page) ? view.page : 'flow'
  return (
    <section
      className={css.root}
      aria-label={t('title')}
    >
      {view.draft.length > 0 && (
        <p className={css.draftNotice}>
          {t('unsavedDraft')}
        </p>
      )}
      <WorkbenchChrome
        t={t}
        workspace={data.workspace}
        phase={data.phase}
        primary={primary}
        uid={uid}
        go={go}
      />
      <div
        className={css.body}
        role="tabpanel"
        id={`${uid}-body`}
        aria-labelledby={`${uid}-${primary}`}
        data-page={view.page}
      >
        {/* 非主 tab -> 返回流程按钮 */}
        {!['flow', 'models', 'tests', 'graph'].includes(view.page) && (
          <Button
            className={`${css.secondaryButton} ${css.backButton}`}
            variant="outline"
            onClick={() => go('flow')}
          >
            {t('back')}
          </Button>
        )}
        <ProjectPanel
          t={t}
          phase={data.phase}
          loading={data.projectLoading}
          result={data.projectResult}
          project={project}
          go={go}
        />
        {['flow', 'settings', 'artifacts'].includes(view.page) && data.projectResult && (data.projectResult.project || data.projectResult.resources) && (
          <ProjectSummary
            t={t}
            result={data.projectResult}
            openFile={openMaterial}
            unavailable={data.phase !== 'ready' || !data.projectResult.ok}
          />
        )}
        {view.page === 'flow' && (
          <WorkflowOverview
            t={t}
            go={go}
          />
        )}
        {view.page === 'review' && (
          <h2>
            {t('review')}
          </h2>
        )}
        {view.page === 'run' && (
          <h2>
            {t('run')}
          </h2>
        )}
        {view.page === 'artifacts' && (
          <h2>
            {t('artifacts')}
          </h2>
        )}
        {data.projectResult?.project && ['review', 'run', 'artifacts'].includes(view.page) && (
          <ItemizationPanel
            key={bucket}
            t={t}
            remote={itemization}
            unavailable={data.phase !== 'ready' || !data.projectResult.ok}
            fields={materialFields}
            change={change}
            feedback={view.itemizationFeedback}
            listFiles={listFiles}
            openFile={openMaterial}
          />
        )}
        {view.page === 'settings' && (
          <>
            <h2>
              {t('settings')}
            </h2>
            <p>
              {t('materialHelp')}
            </p>
            {!data.projectResult?.project && (
              <MaterialsForm
                key={bucket}
                t={t}
                listFiles={listFiles}
                openFile={openMaterial}
                fields={materialFields}
                change={change}
                unavailable={data.phase !== 'ready'}
                loading={data.projectLoading}
                problem={data.projectResult?.problem}
                initialize={initialize}
              />
            )}
            <label>
              {t('draft')}
              <textarea
                value={view.draft}
                onChange={e => change({ draft: e.target.value })}
              />
            </label>
          </>
        )}
        {['features', 'modeling-run', 'models', 'tests'].includes(view.page) && (
          <ModelingPanel
            key={bucket}
            t={t}
            view={view}
            change={change}
            remote={modeling}
            openFile={openMaterial}
            openSession={openModelSession}
          />
        )}
        {view.page === 'run' && data.projectResult?.project && (
          <GraphHistory
            key={bucket}
            t={t}
            remote={graph}
            openRun={graphRun => change({ page: 'graph-run', graphRun })}
          />
        )}
        {(view.page === 'graph' || view.page === 'graph-run') && (
          <GraphPanel
            key={bucket}
            t={t}
            view={view}
            change={change}
            remote={graph}
            openFile={openMaterial}
          />
        )}
      </div>
    </section>
  )
}
