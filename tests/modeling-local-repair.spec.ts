// @vitest-environment node
import { expect, it, vi } from 'vitest'
import { reviewRelations } from '../src/host/modeling-review.ts'
import { contextIssues, localRepair, repairTargets } from '../src/host/modeling-local-repair.ts'
import { needsModelingRestart } from '../src/shared/alignment-diagnostics.ts'
import { checkedDelta, externalIdentityDifferences, registeredDelta, relationDeltaSchema, relationSeedSchema } from '../src/host/modeling-relations.ts'
import type { Requirements } from '../src/host/modeling-validation.ts'

const text = '# A\nBrake\n# B\nBrake\n<td>页码</td><td>3/26</td>'
const row = (id: string, quote: string, start: number) => ({
  requirement_id: id, source_location: { section: 'A', start_line: start, end_line: start },
  source_text: quote, requirement_type: 'state', responsibility_scope: 'current_system',
  expected_results: ['Brake'], testability: 'testable' as const, reason: '',
})
const req: Requirements = { schema_version: '1.0', feature_id: 'drive', run_id: 'r',
  source: { path: 'drive.md', sha256: 's' }, requirements: [row('first', 'Brake', 2), row('second', 'Brake', 4),
    row('page', '<td>页码</td><td colspan="2">3/26</td>', 5)] }
const diagnostics = (...errors: string[]) => [{ message: 'Context parsing needs review: ' + JSON.stringify({ errors }), blocking: true }]

it('resolves historical Context callbacks against the bound rows, including abbreviated ID ranges', () => {
  const ids = ['REQ_UserReq002_525_01', 'REQ_UserReq002_525_02', 'REQ_UserReq002_525_03']
  const snapshot = { ...req, requirements: req.requirements.map((r, i) => ({ ...r, requirement_id: ids[i]! })) }
  const range = { blocking: true, category: 'validation', requirementId: ids[0],
    message: '上游 requirements.json 将 REQ_UserReq002_525_01~525_03 的 source_location.section 填错，需回调 requirement_context_parse 修复。' }
  const indexed = { ...range, requirementId: ids[1], message: 'requirements[1].source_location.section 不一致；需 Context 回调修正。' }
  expect([...repairTargets([range], snapshot).keys()]).toEqual(ids)
  expect([...repairTargets([indexed], snapshot).keys()]).toEqual([ids[1]])
  expect(() => repairTargets([{ ...indexed, requirementId: ids[2] }], snapshot)).toThrow('Cannot uniquely map')
  expect(() => repairTargets([range], { ...snapshot, requirements: snapshot.requirements.slice(0, 2) })).toThrow('Cannot uniquely map')
  for (const negative of [{ ...range, blocking: false }, { ...range, category: 'execution' },
    { ...range, message: 'requirements[1].source_text 已校验，Context 无需回调' },
    { ...range, message: 'Unverified DSL location or assertion' }]) expect(needsModelingRestart([negative])).toBe(false)
  expect(needsModelingRestart([{ category: 'dsl', blocking: true, message: 'Invalid DSL' }, indexed])).toBe(true)
})

it('repairs only anchored locations including repeated quotes and PDF table spans', async () => {
  const propose = vi.fn()
  const issues = diagnostics('requirements[1].source_location.section invalid', 'requirements[2].source_text invalid')
  const result = await localRepair(req, text, issues, [], propose)
  expect(result.changes.map(change => change.requirementId)).toEqual(['second', 'page'])
  expect(result.rows[1]?.source_location).toEqual({ section: 'B', start_line: 4, end_line: 4 })
  expect(result.rows[2]?.source_text).toBe('<td>页码</td><td>3/26</td>')
  expect(propose).not.toHaveBeenCalled()
  const mapped = contextIssues(issues[0]!.message, req, [{ requirement_id: 'second', artifacts: ['Statecharts/b.dsl#stop'] }])
  expect(mapped[0]).toMatchObject({ requirementId: 'second', field: 'source_location', affectedModels: ['Statecharts/b.dsl#stop'] })
})

it('scopes proposals to the reported ID and rejects edits to a different dimension or requirement', async () => {
  const issues = diagnostics('requirements[0].evidence invalid')
  const valid = { requirement_id: 'first', evidence: [{ expected_result: 'Brake', source_quote: 'Brake', start_line: 2, end_line: 2 }] }
  const propose = vi.fn(async () => ({ patches: [valid], models: [], unresolved: [] }))
  expect((await localRepair(req, text, issues, [], propose)).changes.map(change => change.requirementId)).toEqual(['first'])
  expect(propose.mock.calls[0]).toEqual([[req.requirements[0]], []])
  await expect(localRepair(req, text, issues, [], async () => ({ patches: [{ ...valid, requirement_id: 'second' }], models: [], unresolved: [] }))).rejects.toThrow('outside repair scope')
  await expect(localRepair(req, text, [], ['Statechart'], async () => ({ patches: [], models: [{ path: 'Environment.dsl', text: 'unexpected' }], unresolved: [] }))).rejects.toThrow('outside missing dimension')
  const model = { path: 'Statecharts/drive.dsl', text: 'Statechart Drive {}' }
  expect((await localRepair(req, text, [], ['Statechart'], async () => ({ patches: [], models: [model], unresolved: [] }))).additions).toEqual([{ ...model, kind: 'Statechart' }])
})

it('applies verified evidence alongside an unresolved requirement and ignores an identical quote', async () => {
  const issues = diagnostics('requirements[0].evidence invalid', 'requirements[1].evidence invalid')
  const evidence = [{ expected_result: 'Brake', source_quote: 'Brake', start_line: 2, end_line: 2 }]
  const result = await localRepair(req, text, issues, [], async () => ({
    patches: [{ requirement_id: 'first', source_text: 'Brake', evidence }], models: [],
    unresolved: ['Previous Agent turn ended with TRANSPORT · Connection error.', 'second needs evidence'],
  }))
  expect(result.changes.map(row => row.requirementId)).toEqual(['first'])
  expect(result.rows[0]?.evidence).toEqual(evidence)
  expect(result.blockers.join(' ')).toContain('second')
  expect(result.blockers.join(' ')).not.toContain('TRANSPORT')
  expect(req.requirements[0]?.evidence).toBeUndefined()
})

it('retains a registered external identity, records the evidence and blocks reuse by another object', () => {
  const evidence = [{ section_id: '2', text: 'Brake' }]
  const node = { id: 'external:req:brake', kind: 'external_requirement' as const, name: 'Brake', system_name: 'Chassis', evidence }
  const seed = relationSeedSchema.parse({ schema_version: '2.0', requirements: [], relations: [], external_candidates: [node] })
  const delta = relationDeltaSchema.parse({ schema_version: '2.0', source_function: 'Drive', relations: [], external_candidates: [{ ...node, system_name: 'Explanation' }] })
  expect(externalIdentityDifferences(delta, seed)[0]).toMatchObject({ compatible: true, proposed: { system_name: 'Explanation' } })
  expect(() => registeredDelta(delta, seed, [])).toThrow('requires review')
  const checked = checkedDelta(delta, seed, 'Drive', 'Brake', 'drive.md')
  expect(checked.external_candidates[0]).toMatchObject({ system_name: 'Chassis', evidence: [{ source_file: 'drive.md' }] })
  expect(checked.consistency_issues).toHaveLength(1)
  const nodeWithEvidence = { ...node, system_name: 'Other chassis', evidence: [{ section_id: '2', text: 'Other chassis controls Brake.' }] }
  expect(() => registeredDelta({ ...delta, external_candidates: [nodeWithEvidence] }, seed, [node.id])).toThrow('Conflicting external relation identity')
  delta.external_candidates[0]!.name = 'Another system'
  expect(() => registeredDelta(delta, seed, [node.id])).toThrow('Conflicting external relation identity')
  const review = reviewRelations({ ...delta, relations: [{ source: 'Drive', target: node.id, relation_type: 'dependency',
    is_inferred: false, evidence }] }, { ...seed, requirements: [{ name: 'Drive' }] }, 'Drive', 'Brake', 'drive.md')
  expect(review.delta.relations).toHaveLength(0)
  expect(review.issues.length).toBeGreaterThan(0)
})
