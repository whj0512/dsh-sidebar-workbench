/** React-free projection. Async results remain keyed to their initiating Session and workspace. */
import type { IWorkspaces, WorkspaceSnapshot, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import { resultSchema, type ProjectCommand, type ProjectResult } from '../../shared/project.ts'

export interface DataSnapshot {
  readonly workspace?: WorkspaceView
  readonly phase: 'loading' | 'unbound' | 'ready' | 'error' | 'removed'
  readonly projectResult?: ProjectResult
  readonly projectLoading: boolean
}
/** @param source - Host snapshot. @param sessionId - Slot Session identity. @returns Exact member match, never a cwd guess. */
export function workspaceFor(source: WorkspaceSnapshot, sessionId: string): WorkspaceView | undefined {
  return source.items.find(workspace => workspace.sessionIds.some(id => id === sessionId))
}

export class WorkbenchData {
  private listeners = new Set<() => void>()
  private cache = new Map<string, DataSnapshot>()
  private memberships = new Map<string, WorkspaceView>()
  private results = new Map<string, ProjectResult>()
  private resultRoots = new Map<string, string>()
  private loading = new Set<string>()
  private generations = new Map<string, number>()
  private unsubscribe: () => void
  /** @param workspaces - Authoritative host-owned membership projection. */
  constructor(private readonly workspaces: Pick<IWorkspaces, 'list'>, private readonly remote?: (request: ProjectCommand) => Promise<ProjectResult>) {
    this.unsubscribe = workspaces.list.subscribe(() => this.changed())
  }
  private changed(): void { this.cache.clear(); for (const fn of this.listeners) fn() }
  /** @param sessionId - Slot scope. @returns Stable observable understood by Slot injection. */
  source(sessionId: string) {
    return { subscribe: (fn: () => void) => { this.listeners.add(fn); void this.project(sessionId, 'inspect'); return () => { this.listeners.delete(fn) } },
      getSnapshot: (): DataSnapshot => {
        const cached = this.cache.get(sessionId)
        if (cached) return cached
        const source = this.workspaces.list.getSnapshot()
        const member = workspaceFor(source, sessionId)
        if (member) this.memberships.set(sessionId, member)
        const workspace = member ?? this.memberships.get(sessionId)
        const key = workspace?.workspaceId ?? `unbound:${sessionId}`
        const snapshot: DataSnapshot = { workspace,
          phase: source.state === 'error' ? 'error' : source.phase === 'pending' ? 'loading' : member ? 'ready' : workspace ? 'removed' : 'unbound',
          projectResult: this.resultRoots.get(key) === workspace?.path ? this.results.get(key) : undefined, projectLoading: this.loading.has(key) }
        this.cache.set(sessionId, snapshot); return snapshot
      } }
  }
  /** @param sessionId - Initiating Session. @param action - Explicit project command. @param fields - Materials or reassociation identity. */
  async project(sessionId: string, action: ProjectCommand['action'], fields: Pick<ProjectCommand, 'materials' | 'expectedProjectId' | 'expectedRevision'> = {}): Promise<void> {
    const source = this.workspaces.list.getSnapshot()
    const ws = workspaceFor(source, sessionId)
    if (source.phase !== 'ready' || source.state === 'error' || !ws || !this.remote || this.loading.has(ws.workspaceId)) return
    const key = ws.workspaceId
    const generation = (this.generations.get(key) ?? 0) + 1
    this.generations.set(key, generation); this.loading.add(key); this.changed()
    try {
      const result = resultSchema.parse(await this.remote({ action, sessionId, workspaceId: key, ...fields }))
      const current = workspaceFor(this.workspaces.list.getSnapshot(), sessionId)
      if (current?.workspaceId === key && current.path === ws.path && this.generations.get(key) === generation) {
        this.results.set(key, result); this.resultRoots.set(key, ws.path)
      }
    } catch (error) {
      // Transport and validation failures leave existing project facts visible; no mutation is retried.
      console.warn('Workbench project request failed', error instanceof Error ? error.message : 'Invalid response')
      const current = workspaceFor(this.workspaces.list.getSnapshot(), sessionId)
      if (current?.workspaceId === key && current.path === ws.path && this.generations.get(key) === generation) {
        const previous = this.resultRoots.get(key) === ws.path ? this.results.get(key) : undefined
        this.results.set(key, { ...previous, ok: false, problem: 'unavailable' }); this.resultRoots.set(key, ws.path)
      }
    } finally { this.loading.delete(key); this.changed() }
  }
  dispose(): void { this.unsubscribe(); this.listeners.clear(); this.cache.clear() }
}
