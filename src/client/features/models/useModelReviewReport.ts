import { useEffect, useState } from 'react'
import type { ZodType } from 'zod'
import type { ModelingAction, ModelingResult, ModelingRunView } from '../../../shared/modeling-api.ts'

export type ReviewRemote = (request: ModelingAction) => Promise<ModelingResult>

export function useModelReviewReport<T>(run: ModelingRunView, remote: ReviewRemote | undefined, schema: ZodType<T>) {
  const path = run.review?.report
  const id = run.id
  const [loaded, setLoaded] = useState<{ id: string; path: string; report?: T; failed?: true }>()
  useEffect(() => {
    if (!remote || !path) return
    let current = true
    remote({ action: 'artifact', runId: id, path }).then(result => {
      if (!result.ok || !result.content) throw new Error('Review report unavailable')
      const report = schema.parse(JSON.parse(result.content))
      if (current) setLoaded({ id, path, report })
    }).catch(() => {
      if (current) setLoaded({ id, path, failed: true })
    })
    return () => { current = false }
  }, [remote, id, path, schema])
  return loaded && loaded.id === id && loaded.path === path ? loaded : undefined
}
