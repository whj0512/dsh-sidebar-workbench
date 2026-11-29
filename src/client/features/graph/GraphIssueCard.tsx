import { memo, useMemo } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import { parseGraphIssue, type GraphIssueEvidence, type GraphTone } from './graph-issue-format.ts'
import ui from './GraphPanel.module.css'

export interface GraphIssueCardProps {
  raw: string
  index: number
  tone: GraphTone
  openFile?: (path: string) => void
  openEvidenceLabel?: string
}

function EvidenceItem({
  item,
  openFile,
  openEvidenceLabel,
}: {
  item: GraphIssueEvidence
  openFile?: (path: string) => void
  openEvidenceLabel?: string
}) {
  const hasMeta = Boolean(item.section || item.title || item.position !== undefined)
  return (
    <blockquote className={ui.issueEvidenceItem}>
      {hasMeta && (
        <div className={ui.issueEvidenceMeta}>
          {item.section && (
            <span className={ui.issueSectionChip}>
              {item.section}
            </span>
          )}
          {item.title && (
            <span className={ui.issueEvidenceTitle}>
              {item.title}
            </span>
          )}
          {item.position !== undefined && (
            <span className={ui.codePill}>
              {`#${item.position}`}
            </span>
          )}
        </div>
      )}
      <p className={ui.issueEvidenceText}>
        {item.text}
      </p>
      {item.file && openFile && openEvidenceLabel && (
        <div className={ui.evidenceFooter}>
          <Button
            className={ui.secondaryButton}
            variant="outline"
            onClick={() => openFile(item.file!)}
          >
            {openEvidenceLabel}
          </Button>
        </div>
      )}
    </blockquote>
  )
}

/**
 * Render a single graph issue or conversion warning in the workbench blue-white style.
 * Supports structured JSON consistency issues (with evidence & metadata), prefixed JSON,
 * and plain-text diagnostics.
 */
export const GraphIssueCard = memo(function GraphIssueCard({
  raw,
  index,
  tone,
  openFile,
  openEvidenceLabel,
}: GraphIssueCardProps) {
  const parsed = useMemo(() => parseGraphIssue(raw), [raw])
  return (
    <article
      className={ui.issueCard}
      data-tone={tone}
    >
      <div className={ui.issueCardHeader}>
        <span className={ui.issueIndex}>
          {`#${index + 1}`}
        </span>
        {parsed.kind === 'text' && parsed.tag && (
          <span
            className={ui.badge}
            data-tone={tone}
          >
            {parsed.tag}
          </span>
        )}
        {parsed.kind === 'structured' && parsed.badges.map((badge, badgeIndex) => (
          <span
            key={badgeIndex}
            className={ui.codePill}
          >
            {badge}
          </span>
        ))}
        {parsed.kind === 'structured' && parsed.endpoint && (
          <span className={ui.issueEndpoint}>
            <span className={ui.relationEndpoint}>
              {parsed.endpoint.source}
            </span>
            <span
              className={ui.relationArrow}
              aria-hidden="true"
            >
              {'→'}
            </span>
            <span className={ui.relationEndpoint}>
              {parsed.endpoint.target}
            </span>
          </span>
        )}
      </div>
      {parsed.title && (
        <p className={ui.issueCardTitle}>
          {parsed.title}
        </p>
      )}
      {parsed.kind === 'text' && parsed.detail && (
        <p className={ui.issueDetailCode}>
          {parsed.detail}
        </p>
      )}
      {parsed.kind === 'prefixed-json' && (
        <pre className={ui.issuePayload}>
          {parsed.payload}
        </pre>
      )}
      {parsed.kind === 'structured' && parsed.evidence.length > 0 && (
        <div className={ui.issueEvidenceList}>
          {parsed.evidence.map((item, evidenceIndex) => (
            <EvidenceItem
              key={evidenceIndex}
              item={item}
              openFile={openFile}
              openEvidenceLabel={openEvidenceLabel}
            />
          ))}
        </div>
      )}
      {parsed.kind === 'structured' && parsed.metadata.length > 0 && (
        <dl className={ui.issueMetaList}>
          {parsed.metadata.map(entry => (
            <div
              key={entry.key}
              className={ui.issueMetaRow}
            >
              <dt className={ui.issueMetaKey}>
                {entry.key}
              </dt>
              <dd className={ui.issueMetaValue}>
                {entry.value}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </article>
  )
})
