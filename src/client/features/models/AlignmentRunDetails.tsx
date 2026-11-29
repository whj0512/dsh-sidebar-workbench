import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import { useId } from 'react'
import { z } from 'zod'
import { contextDiagnostics, contextTarget, needsModelingRestart } from '../../../shared/alignment-diagnostics.ts'
import { RunTaskFrame, type RunDetailsProps } from './RunTaskFrame.tsx'
import { alignmentReviewStatus } from './modeling-run-presentation.ts'
import { useModelReviewReport, type ReviewRemote } from './useModelReviewReport.ts'
import css from './ModelingPanel.module.css'

const issue = z.object({
  message: z.string(), requirementId: z.string().optional(), file: z.string().optional(), line: z.number().optional(),
})
const reportSchema = z.object({
  source: z.string(),
  issues: z.array(z.unknown()),
  changes: z.array(z.object({
    requirementId: z.string(), quote: z.string(), file: z.string(), line: z.number(),
    before: z.string(), after: z.string(), round: z.number(), rolledBack: z.boolean(),
  })).default([]),
  sourceLocations: z.record(z.string(), z.object({ section: z.string(), start_line: z.number(), end_line: z.number() })).optional(),
})

type Props = RunDetailsProps & {
  remote?: ReviewRemote
  repeat?: () => void
  showModels: () => void
  repairWithAgent?: (rebuild?: boolean) => void
  repairModel?: (issue?: { requirementId?: string; file?: string }) => void
  generate?: (publication: number) => void
  adopt: (publication: number) => void
}

function AlignmentInput({ t, run }: Pick<RunDetailsProps, 't' | 'run'>) {
  const input = run.alignmentInput
  return (
    <>
      {input && (
        <dl className={css.reviewInput}>
          <dt>
            {t('modelingAlignmentInputRun')}
          </dt>
          <dd className={css.path}>
            {input.modelRunId}
          </dd>
          <dt>
            {t('modelEditorRevision')}
          </dt>
          <dd className={css.path}>
            {input.revisionId ?? t('modelEditorOriginal')}
          </dd>
          {input.instruction && (
            <>
              <dt>
                {t('modelingAlignmentRequest')}
              </dt>
              <dd>
                {input.instruction}
              </dd>
            </>
          )}
        </dl>
      )}
      {run.alignmentReady && (
        <p className={css.notice}>
          {t('modelingReviewReady')}
        </p>
      )}
    </>
  )
}

function AlignmentIssues({ t, run, openFile, report, repairModel }: Pick<RunDetailsProps, 't' | 'run' | 'openFile'> & {
  report: z.infer<typeof reportSchema>; repairModel?: Props['repairModel']
}) {
  if (!report.issues.length) return null
  const paths = new Set(run.artifacts.map(artifact => artifact.path))
  return (
    <div className={css.reviewGroup}>
      <h4>
        {t('modelingAlignmentIssues')}{' ('}{report.issues.length}{')'}
      </h4>
      <ul className={css.list}>
        {report.issues.map((raw, index) => {
          const item = issue.safeParse(raw).data
          const location = item?.requirementId ? report.sourceLocations?.[item.requirementId] : undefined
          const file = item?.file ? `workbench-runs/${run.id}/model/${item.file}` : undefined
          const context = item && contextDiagnostics(item.message)
          return (
            <li
              className={css.reviewEntry}
              key={index}
            >
              {item?.requirementId && (
                <strong>
                  {item.requirementId}
                </strong>
              )}
              {context ? (
                <details open>
                  <summary>
                    {t('modelingRepairContext')}
                  </summary>
                  <ul className={css.list}>
                    {context.map((diagnostic, index) => (
                      <li key={index}>
                        {diagnostic}
                      </li>
                    ))}
                  </ul>
                </details>
              ) : (
                <p>
                  {item?.message ?? (typeof raw === 'string' ? raw : JSON.stringify(raw))}
                  {location ? ` · ${location.section}:${location.start_line}–${location.end_line}` : ''}
                </p>
              )}
              {item?.file && (
                file && paths.has(file) ? (
                  <Button
                    className={css.fileButton}
                    variant="ghost"
                    onClick={() => openFile(file)}
                  >
                    {item.file}{item.line ? `:${item.line}` : ''}
                  </Button>
                ) : (
                  <p className={css.caption}>
                    {item.file}{item.line ? `:${item.line}` : ''}
                  </p>
                )
              )}
              {repairModel && (item?.file || item?.requirementId) && (
                <Button
                  className={css.fileButton}
                  variant="ghost"
                  onClick={() => repairModel(item)}
                >
                  {t('modelingRepairDsl')}
                </Button>
              )}
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function AlignmentChanges({ t, changes }: { t: RunDetailsProps['t']; changes: z.infer<typeof reportSchema>['changes'] }) {
  if (!changes.length) return null
  return (
    <div className={css.reviewGroup}>
      <h4>
        {t('modelingAlignmentChanges')}{' ('}{changes.length}{')'}
      </h4>
      <ul className={css.list}>
        {changes.map((item, index) => (
          <li
            className={css.reviewEntry}
            key={`${item.file}:${item.round}:${item.line}:${index}`}
          >
            <details>
              <summary>
                {item.requirementId}{' · '}{item.file}{':'}{item.line}
                {item.rolledBack ? ` · ${t('modelingReviewRolledBack')}` : ''}
              </summary>
              <p>
                {item.quote}
              </p>
              <p className={css.caption}>
                {t('modelingReviewBefore')}
              </p>
              <pre className={css.reviewDiff}>
                {item.before}
              </pre>
              <p className={css.caption}>
                {t('modelingReviewAfter')}
              </p>
              <pre className={css.reviewDiff}>
                {item.after}
              </pre>
            </details>
          </li>
        ))}
      </ul>
    </div>
  )
}

export function AlignmentRunDetails({ remote, repeat, showModels, repairWithAgent, repairModel, generate, adopt, ...props }: Props) {
  const { t, run, busy, openFile } = props
  const hintId = useId()
  const review = run.review
  const loaded = useModelReviewReport(run, remote, reportSchema)
  const report = loaded?.report
  const restart = !!report && needsModelingRestart(report.issues)
  const base = `workbench-runs/${run.id}`
  const requirementsPath = run.artifacts.find(item => item.path === `${base}/model/requirements.json`)?.path
  const hasRepairReports = review?.report === `${base}/alignment_result.json` && ['alignment_result.json', 'alignment_report.md']
    .every(name => run.artifacts.some(item => item.path === `${base}/${name}`))
  return (
    <RunTaskFrame
      {...props}
      context={(
        <AlignmentInput
          t={t}
          run={run}
        />
      )}
      actions={(
        <>
          {repeat && (!review || review.passed || !!loaded && !hasRepairReports) && (
            <Button
              className={css.secondary}
              variant="outline"
              disabled={busy}
              onClick={repeat}
            >
              {t('modelingAlignmentRepeat')}
            </Button>
          )}
          {run.reviewApplied && run.artifacts.some(artifact => artifact.path.endsWith('.dsl')) && (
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
      outcome={review && (
        <section
          className={css.card}
          aria-label={t('modelingAlignmentResults')}
        >
          <h3>
            {t('modelingAlignmentResults')}
          </h3>
          <p
            className={css.notice}
            role="status"
          >
            {t(alignmentReviewStatus(run))}
          </p>
          {review.requirementChanges !== undefined && (
            <p>
              {t('modelingSavedFiles', { requirements: review.requirementChanges, models: review.dslChanges ?? 0 })}
            </p>
          )}
          {loaded?.failed && (
            <p
              className={css.error}
              role="alert"
            >
              {t('modelingError_validation')}
            </p>
          )}
          {!loaded && (
            <p className={css.notice}>
              {t('modelingLoading')}
            </p>
          )}
          {report && (
            <>
              <Button
                className={css.fileButton}
                variant="ghost"
                onClick={() => openFile(report.source)}
              >
                {t('modelingOpenSource')}
              </Button>
              {run.artifacts.some(item => item.path === `${base}/local-repair.json`) && (
                <Button
                  variant="outline"
                  onClick={() => openFile(`${base}/local-repair.json`)}
                >
                  {t('modelingLocalRepairDiff')}
                </Button>
              )}
              {run.artifacts.filter(item => item.path.startsWith(`${base}/model/`) && (item.path.endsWith('.dsl') || item.path.endsWith('/requirements.json'))).map(item => (
                <Button
                  key={item.path}
                  variant="ghost"
                  onClick={() => openFile(item.path)}
                >
                  {item.path.slice(base.length + 7)}
                </Button>
              ))}
              {!review.passed && (
                <div className={css.reviewGroup}>
                  <h4>
                    {t('modelingRepairTitle')}
                  </h4>
                  {(!hasRepairReports || !repairWithAgent) && (
                    <p>
                      {t(hasRepairReports ? (restart ? 'modelingRepairContextHint' : 'modelingRepairDslHint') : 'modelingRepairReportsMissing')}
                    </p>
                  )}
                  {repairWithAgent && (
                    <div className={css.repairAction}>
                      <Button
                        variant="primary"
                        aria-describedby={`${hintId}-repair`}
                        disabled={busy || !hasRepairReports}
                        onClick={() => repairWithAgent()}
                      >
                        {t('modelingRepairAgent')}
                      </Button>
                      <p
                        id={`${hintId}-repair`}
                        className={css.caption}
                      >
                        {t('modelingRepairDslHint')}
                      </p>
                    </div>
                  )}
                  {restart && repairWithAgent && (
                    <div className={css.repairAction}>
                      <Button
                        variant="outline"
                        aria-describedby={`${hintId}-rebuild`}
                        disabled={busy || !hasRepairReports}
                        onClick={() => repairWithAgent(true)}
                      >
                        {t('modelingFullRebuild')}
                      </Button>
                      <p
                        id={`${hintId}-rebuild`}
                        className={css.caption}
                      >
                        {t('modelingFullRebuildHint')}
                      </p>
                      <details>
                        <summary>
                          {t('modelingRebuildReasons')}
                        </summary>
                        <ul>
                          {report.issues.filter(raw => needsModelingRestart([raw])).map((raw, index) => {
                            const target = contextTarget(raw)
                            const item = issue.safeParse(raw).data
                            if (!item) return null
                            return (
                              <li key={index}>
                                {[target?.id ?? target?.namedId, target?.field, item.message].filter(Boolean).join(' · ')}
                              </li>
                            )
                          })}
                        </ul>
                      </details>
                    </div>
                  )}
                  <div className={css.actions}>
                    {restart && requirementsPath && (
                      <Button
                        variant="outline"
                        onClick={() => openFile(requirementsPath)}
                      >
                        {t('modelingRepairRequirements')}
                      </Button>
                    )}
                    {!restart && repairModel && (
                      <Button
                        variant="outline"
                        onClick={() => repairModel()}
                      >
                        {t('modelingRepairDsl')}
                      </Button>
                    )}
                  </div>
                </div>
              )}
              <AlignmentIssues
                t={t}
                run={run}
                openFile={openFile}
                report={report}
                repairModel={!review.passed && !restart ? repairModel : undefined}
              />
              <AlignmentChanges
                t={t}
                changes={report.changes}
              />
            </>
          )}
          {review.passed && !run.stale && generate && (
            <Button
              variant="primary"
              disabled={busy || !report}
              onClick={() => generate(review.publication)}
            >
              {t(run.reviewApplied ? 'testcaseOnly' : 'modelingAdoptGenerate')}
            </Button>
          )}
          {review.passed && !run.reviewApplied && !run.stale && (
            <Button
              className={css.primary}
              variant="primary"
              disabled={busy || !report}
              onClick={() => adopt(review.publication)}
            >
              {t('modelingReviewAlignmentApply')}
            </Button>
          )}
        </section>
      )}
    />
  )
}
