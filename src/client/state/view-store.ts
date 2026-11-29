/** Plugin-lifetime navigation, selections and drafts keyed by Session, tab and workspace. */
import { defineStore } from '@deepseek-ai/dsh-client-store'
import type { EditorDraft, EditorLayout } from '../../shared/model-editor.ts'

export type ModelFileDraft = { draft: EditorDraft; layout: EditorLayout; hash: string; expectedLatest: string | null }

export type Page = 'flow' | 'review' | 'features' | 'run' | 'modeling-run' | 'models' | 'tests' | 'graph' | 'graph-run' | 'settings' | 'artifacts'
export interface View {
  page: Page
  draft: string
  itemizationFeedback: string
  model: string
  original: string
  markdown: string
  version: string
  sameVersion: boolean
  graphSelection?: { fingerprint: string; ids: string[] }
  graphFeature?: string
  graphType?: string
  graphRun?: string
  modelingSelection?: { baselineId: string; featureIds: string[] }
  modelingFeature?: string
  modelingRun?: string
  modelingBatch?: string
  testcaseRun?: string
  modelingShowOlderRuns?: boolean
  modelingSearch?: string
  modelingFilter?: 'all' | 'current' | 'attention'
  modelingDrafts?: Record<string, ModelFileDraft>
  modelingReviewRequests?: Record<string, string>
  modelingEditors?: Record<string, { file: string; revisionId: string | null; mode: 'dsl' | 'flow'; requirementId?: string }>
  modelingRepairFile?: { runId: string; file: string }
}
export const initialView: View = { page: 'flow', draft: '', itemizationFeedback: '', model: 'Environment', original: '', markdown: '', version: '', sameVersion: false }

/** @returns Root-scoped state with a separate bucket for each Session/tab/workspace tuple. */
export function createViewStore() {
  return defineStore({
    init: (): { views: Record<string, View> } => ({ views: {} }),
    actions: {
      change(draft: { views: Record<string, View> }, key: string, patch: Partial<View>, fallback = initialView) {
        draft.views[key] = { ...(draft.views[key] ?? fallback), ...patch }
      },
    },
  })
}
export type ViewStore = ReturnType<typeof createViewStore>
