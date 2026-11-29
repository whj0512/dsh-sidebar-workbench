import type { ReactNode } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { LocaleKeysOf, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { modelRunActive, type ModelingRunView } from '../../../shared/modeling-api.ts'
import { runPresentation, runStateLabel } from './modeling-run-presentation.ts'
import css from './ModelingPanel.module.css'

export type RunDetailsProps = {
  t: TranslateNS<'sidebarWorkbench'>
  run: ModelingRunView
  busy: boolean
  act: (action: 'cancel' | 'reconcile') => void
  openFile: (path: string) => void
  openSession?: (id: string) => void
}

export function RunTaskFrame({ t, run, busy, act, openFile, openSession, context, actions, outcome, skipped }: RunDetailsProps & {
  context?: ReactNode
  actions?: ReactNode
  outcome?: ReactNode
  skipped?: { stage: ModelingRunView['stage']; label: LocaleKeysOf<'sidebarWorkbench'> }
}) {
  const execution = run.executionSessionId
  const artifacts = run.artifacts.filter(item => /\.(?:json|txt|md|dsl)$/i.test(item.path))
  const { stages, artifacts: artifactsTitle } = runPresentation(run.operation)
  return (
    <>
      <div
        className={`${css.card} ${css.runOverview}`}
        data-operation={run.operation ?? 'dsl'}
      >
        <div
          className={css.runSummary}
          role="status"
        >
          <strong className={css.runName}>
            {run.feature.name}
          </strong>
          <div className={css.featureMeta}>
            <span className={css.caption}>
              {run.materialLabel}
            </span>
            <span
              className={css.badge}
              data-state={run.state}
            >
              {t(runStateLabel(run))}
            </span>
            {run.stale && (
              <span
                className={css.badge}
                data-state="pending"
              >
                {t('modelingStale')}
              </span>
            )}
          </div>
        </div>
        <p className={css.path}>
          {run.id}
        </p>
        {context}
        {run.problem && (
          <p
            className={css.error}
            role="alert"
          >
            <strong>
              {t(`modelingError_${run.problem}`)}
            </strong>
            {run.detail && (
              <span>
                {run.detail}
              </span>
            )}
          </p>
        )}
        <ol
          className={css.stageList}
          aria-label={t('modelingProgress')}
        >
          {stages.map(([stage, label]) => {
            const completed = run.completed.includes(stage)
            const current = run.stage === stage
            const skipLabel = skipped?.stage === stage ? skipped.label : undefined
            return (
              <li
                key={stage}
                className={css.stage}
                aria-current={current ? 'step' : undefined}
                data-completed={completed}
              >
                <span className={css.stageName}>
                  {t(label)}
                </span>
                <span
                  className={css.badge}
                  data-state={completed ? 'succeeded' : current ? run.state : 'pending'}
                >
                  {completed ? t('modelingSucceeded') : skipLabel ? t(skipLabel)
                    : current ? t(runStateLabel(run)) : t('modelingPending')}
                </span>
              </li>
            )
          })}
        </ol>
        <div className={css.actions}>
          {modelRunActive(run.state) && (
            <Button
              className={css.secondary}
              variant="outline"
              disabled={busy || run.state === 'cancelling'}
              onClick={() => act('cancel')}
            >
              {t('cancel')}
            </Button>
          )}
          {run.state === 'interrupted' && (
            <Button
              className={css.secondary}
              variant="outline"
              disabled={busy}
              onClick={() => act('reconcile')}
            >
              {t('modelingReconcile')}
            </Button>
          )}
          {execution && openSession && (
            <Button
              className={css.secondary}
              variant="outline"
              onClick={() => openSession(execution)}
            >
              {t('modelingOpenSession')}
            </Button>
          )}
          {actions}
        </div>
        {execution && !openSession && (
          <p className={css.path}>
            {t('modelingOpenSession')}{' · '}{execution}
          </p>
        )}
      </div>
      {outcome}
      {artifacts.length > 0 && (
        <div className={css.card}>
          <h3>
            {t(artifactsTitle)}
          </h3>
          <ul className={css.list}>
            {artifacts.map(artifact => (
              <li key={artifact.path}>
                <Button
                  className={css.fileButton}
                  variant="ghost"
                  onClick={() => openFile(artifact.path)}
                >
                  {artifact.path.split('/').slice(2).join('/')}
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  )
}
