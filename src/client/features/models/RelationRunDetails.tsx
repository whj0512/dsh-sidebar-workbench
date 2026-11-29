import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import { z } from 'zod'
import { RunTaskFrame, type RunDetailsProps } from './RunTaskFrame.tsx'
import { relationReviewStatus } from './modeling-run-presentation.ts'
import { useModelReviewReport, type ReviewRemote } from './useModelReviewReport.ts'
import css from './ModelingPanel.module.css'

const quote = z.object({ text: z.string(), section_id: z.string(), line: z.number().nullable().optional() })
const finding = z.object({
  status: z.enum(['new', 'existing']),
  edge: z.object({ source: z.string(), target: z.string(), relation_type: z.string(), subtype: z.string().nullish(), evidence: z.array(quote) }),
})
const reportSchema = z.object({ source: z.string(), findings: z.array(finding).default([]), issues: z.array(z.unknown()) })
const issueSchema = z.object({
  message: z.string().optional(), issue: z.string().optional(), target: z.string().optional(), evidence: z.array(quote).optional(),
})

function RelationEvidence({ quotes }: { quotes: z.infer<typeof quote>[] }) {
  return (
    <>
      {quotes.map((item, index) => (
        <p key={`${item.section_id}:${item.line ?? ''}:${index}`}>
          {item.section_id}{item.line ? `:${item.line}` : ''}{' · '}{item.text}
        </p>
      ))}
    </>
  )
}

function RelationFindings({ t, findings }: { t: RunDetailsProps['t']; findings: z.infer<typeof finding>[] }) {
  const groups = [
    { status: 'new', label: 'modelingReviewNew' },
    { status: 'existing', label: 'modelingReviewExisting' },
  ] as const
  return (
    <>
      {groups.map(({ status, label }) => {
        const matches = findings.filter(item => item.status === status)
        if (!matches.length) return null
        return (
          <div
            className={css.reviewGroup}
            key={status}
          >
            <h4>
              {t(label)}{' ('}{matches.length}{')'}
            </h4>
            <ul className={css.list}>
              {matches.map(({ edge }, index) => (
                <li
                  className={css.reviewEntry}
                  key={`${edge.source}:${edge.target}:${edge.relation_type}:${index}`}
                >
                  <strong>
                    {edge.source}{' → '}{edge.target}
                  </strong>
                  <p className={css.caption}>
                    {edge.subtype ?? edge.relation_type}
                  </p>
                  <RelationEvidence quotes={edge.evidence} />
                </li>
              ))}
            </ul>
          </div>
        )
      })}
    </>
  )
}

type Props = RunDetailsProps & {
  remote?: ReviewRemote
  repeat?: () => void
  merge: (publication: number) => void
}

export function RelationRunDetails({ remote, repeat, merge, ...props }: Props) {
  const { t, run, busy, openFile } = props
  const review = run.review
  const loaded = useModelReviewReport(run, remote, reportSchema)
  const report = loaded?.report
  return (
    <RunTaskFrame
      {...props}
      actions={repeat && (
        <Button
          className={css.secondary}
          variant="outline"
          disabled={busy}
          onClick={repeat}
        >
          {t('modelingRelationRepeat')}
        </Button>
      )}
      outcome={review && (
        <section
          className={css.card}
          aria-label={t('modelingRelationResults')}
        >
          <h3>
            {t('modelingRelationResults')}
          </h3>
          <p
            className={css.notice}
            role="status"
          >
            {t(relationReviewStatus(run))}
          </p>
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
              <RelationFindings
                t={t}
                findings={report.findings}
              />
              {report.issues.length > 0 && (
                <div className={css.reviewGroup}>
                  <h4>
                    {t('modelingReviewToConfirm')}{' ('}{report.issues.length}{')'}
                  </h4>
                  <ul className={css.list}>
                    {report.issues.map((raw, index) => {
                      const item = issueSchema.safeParse(raw).data
                      return (
                        <li
                          className={css.reviewEntry}
                          key={index}
                        >
                          <p>
                            {item?.message ?? item?.issue ?? (typeof raw === 'string' ? raw : JSON.stringify(raw))}
                            {item?.target ? ` · ${item.target}` : ''}
                          </p>
                          {item?.evidence && (
                            <RelationEvidence quotes={item.evidence} />
                          )}
                        </li>
                      )
                    })}
                  </ul>
                </div>
              )}
            </>
          )}
          {review.passed && !run.reviewApplied && !run.stale && (
            <Button
              className={css.primary}
              variant="primary"
              disabled={busy || !report}
              onClick={() => merge(review.publication)}
            >
              {t('modelingReviewRelationsApply')}
            </Button>
          )}
        </section>
      )}
    />
  )
}
