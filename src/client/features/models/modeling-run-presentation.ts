import type { ModelingRunView } from '../../../shared/modeling-api.ts'
import type { LocaleKeysOf } from '@deepseek-ai/dsh-client-ui-slots'

type Label = LocaleKeysOf<'sidebarWorkbench'>
type Stage = ModelingRunView['stage']
type RunKind = NonNullable<ModelingRunView['operation']> | 'dsl'

const presentation = {
  dsl: {
    title: 'modelingTitle',
    artifacts: 'modelingDslArtifacts',
    stages: [
      ['snapshot', 'modelingStage_snapshot'], ['parse', 'modelingStage_parse'],
      ['Environment', 'modelingStage_Environment'], ['ExternalScenario', 'modelingStage_ExternalScenario'],
      ['Statechart', 'modelingStage_Statechart'], ['DialogMap', 'modelingStage_DialogMap'],
      ['validate', 'modelingStage_validate'], ['publish', 'modelingStage_publish'],
    ],
  },
  relations: {
    title: 'modelingStage_relations',
    artifacts: 'modelingRelationArtifacts',
    stages: [
      ['snapshot', 'modelingRelationSnapshot'], ['relations', 'modelingRelationExtract'], ['validate', 'modelingRelationValidate'],
    ],
  },
  alignment: {
    title: 'modelingStage_alignment',
    artifacts: 'modelingAlignmentArtifacts',
    stages: [
      ['snapshot', 'modelingAlignmentSnapshot'], ['alignment', 'modelingAlignmentReview'], ['validate', 'modelingAlignmentValidate'],
    ],
  },
  tests: {
    title: 'testcaseOnly',
    artifacts: 'testcaseArtifacts',
    stages: [
      ['snapshot', 'modelingStage_snapshot'], ['tests', 'testcaseOnly'], ['validate', 'modelingStage_validate'], ['publish', 'modelingStage_publish'],
    ],
  },
} as const satisfies Record<RunKind, { title: Label; artifacts: Label; stages: readonly (readonly [Stage, Label])[] }>

export function runPresentation(operation: ModelingRunView['operation']) {
  return presentation[operation ?? 'dsl']
}

export const repairDescriptions = {
  local: { title: 'modelingRepairAgent', hint: 'modelingRepairDslHint' },
  rebuild: { title: 'modelingFullRebuild', hint: 'modelingFullRebuildHint' },
  'rebuild-review': { title: 'modelingRebuildReview', hint: 'modelingRebuildReviewHint' },
} as const satisfies Record<NonNullable<ModelingRunView['repairKind']>, { title: Label; hint: Label }>

export function runHistoryTitle(run: ModelingRunView): Label {
  return run.repairKind ? repairDescriptions[run.repairKind].title : runPresentation(run.operation).title
}

export function runStateLabel(run: ModelingRunView): Label {
  if (run.state === 'succeeded') {
    if (run.operation === 'relations') return 'modelingRelationComplete'
    if (run.operation === 'alignment') return 'modelingAlignmentRunComplete'
    if (run.operation === 'tests') return 'testcasePublished'
  }
  return `modelingState_${run.state}`
}

export function relationReviewStatus(run: ModelingRunView): Label {
  if (run.reviewApplied) return 'modelingRelationMerged'
  if (run.stale) return 'modelingStale'
  return run.review?.passed ? 'modelingRelationPending' : 'modelingReviewNoRelations'
}

export function alignmentReviewStatus(run: ModelingRunView): Label {
  if (run.reviewApplied) return 'modelingReviewApplied'
  if (run.stale) return 'modelingStale'
  return run.review?.passed ? 'modelingReviewPending' : 'modelingReviewBlocked'
}
