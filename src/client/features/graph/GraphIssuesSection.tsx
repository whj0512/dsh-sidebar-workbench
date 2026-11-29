import type { GraphTone } from './graph-issue-format.ts'
import { GraphIssueCard } from './GraphIssueCard.tsx'
import ui from './GraphPanel.module.css'

export interface GraphIssuesSectionProps {
  title: string
  items: readonly string[]
  tone: GraphTone
  defaultOpen?: boolean
  openFile?: (path: string) => void
  openEvidenceLabel?: string
}

/**
 * Collapsible disclosure section rendering a list of graph issues or conversion warnings.
 */
export function GraphIssuesSection({
  title,
  items,
  tone,
  defaultOpen,
  openFile,
  openEvidenceLabel,
}: GraphIssuesSectionProps) {
  return (
    <details
      className={ui.issueDisclosure}
      data-tone={tone}
      open={defaultOpen}
    >
      <summary className={ui.issueSummary}>
        <span>
          {title}
        </span>
        {' '}
        <span className={ui.issueCount}>
          {items.length}
        </span>
      </summary>
      {items.length > 0 && (
        <ul className={ui.issueList}>
          {items.map((raw, index) => (
            <li
              key={index}
              className={ui.issueListItem}
            >
              <GraphIssueCard
                raw={raw}
                index={index}
                tone={tone}
                openFile={openFile}
                openEvidenceLabel={openEvidenceLabel}
              />
            </li>
          ))}
        </ul>
      )}
    </details>
  )
}
