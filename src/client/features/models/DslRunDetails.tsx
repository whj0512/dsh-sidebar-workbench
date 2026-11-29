import { useState } from 'react'
import type { ModelingResult } from '../../../shared/modeling-api.ts'
import type { ReviewRemote } from './useModelReviewReport.ts'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import { RunTaskFrame, type RunDetailsProps } from './RunTaskFrame.tsx'
import css from './ModelingPanel.module.css'

export function DslRunDetails({ showModels, checkRelations, revalidate, remote, recoverPublication, ...props }: RunDetailsProps & {
  remote?: ReviewRemote
  recoverPublication: (ids: string[]) => void
  showModels: () => void
  checkRelations?: () => void
  revalidate?: () => void
}) {
  const { t, run, busy } = props
  const [preview, setPreview] = useState<ModelingResult>()
  const recoverable = run.stage === 'publish' && run.state === 'failed' && !run.recoveredFrom && run.completed.includes('validate')
  const gaps = run.gaps ?? 0
  const relations = run.relationIssues ?? 0
  const validationIssues = run.validationIssues ?? 0
  return (
    <RunTaskFrame
      {...props}
      skipped={run.dialogApplicable === false ? { stage: 'DialogMap', label: 'modelingNoDialog' } : undefined}
      context={(
        <>
          {validationIssues > 0 && (
            <p className={css.notice}>
              {t('modelingValidationIssues', { count: validationIssues })}
            </p>
          )}
          {(gaps > 0 || relations > 0) && (
            <p className={css.notice}>
              {t('modelingIssuesSummary', { gaps, relations })}
            </p>
          )}
        </>
      )}
      actions={(
        <>
          {recoverable && !preview?.recovery && (
            <Button
              variant="outline"
              disabled={busy || !remote}
              onClick={() => void remote?.({ action: 'preview-recovery', runId: run.id }).then(setPreview).catch(() => setPreview({ ok: false, problem: 'unavailable' }))}
            >
              {t('modelingRecoveryPreview')}
            </Button>
          )}
          {preview && !preview.ok && (
            <p role="alert">
              {preview.detail ?? t('modelingError_validation')}
            </p>
          )}
          {preview?.recovery && (
            <>
              {preview.recovery.map(row => (
                <div key={row.id}>
                  <p>
                    {row.id}
                  </p>
                  <p>
                    {t('modelingRegisteredIdentity')} {JSON.stringify(row.registered)}
                  </p>
                  <p>
                    {t('modelingProposedIdentity')} {JSON.stringify(row.proposed)}
                  </p>
                  <p>
                    {row.evidence.join(' / ')}
                  </p>
                  {!row.compatible && (
                    <p role="alert">
                      {t('modelingIdentityConflict')}
                    </p>
                  )}
                </div>
              ))}
              <Button
                variant="primary"
                disabled={busy || preview.recovery.some(row => !row.compatible)}
                onClick={() => recoverPublication(preview.recovery!.map(row => row.id))}
              >
                {t(preview.recovery.length ? 'modelingRecoveryUseIdentity' : 'modelingRecoveryStart')}
              </Button>
            </>
          )}
          {checkRelations && (
            <Button
              className={css.secondary}
              variant="outline"
              disabled={busy}
              onClick={checkRelations}
            >
              {t('modelingStage_relations')}
            </Button>
          )}
          {revalidate && (
            <Button
              className={css.secondary}
              variant="outline"
              disabled={busy}
              onClick={revalidate}
            >
              {t('modelingStage_alignment')}
            </Button>
          )}
          {run.artifacts.some(artifact => artifact.path.endsWith('.dsl')) && (
            <Button
              className={css.primary}
              variant="primary"
              onClick={showModels}
            >
              {t('models')}
            </Button>
          )}
        </>
      )}
    />
  )
}
