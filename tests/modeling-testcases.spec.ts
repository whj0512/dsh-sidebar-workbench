import { expect, test } from 'vitest'
import { adaptTestcaseGenerator } from '../src/host/modeling-testcase-generator.ts'
import { verifyTestcaseOutput } from '../src/host/modeling-testcases.ts'
import { requirementsSchema } from '../src/host/modeling-validation.ts'

function fixture() {
  const requirements = requirementsSchema.parse({
    schema_version: '1.0', run_id: 'run', feature_id: 'feature', source: { path: 'source.md', sha256: 'source' },
    requirements: ['Parking gear', 'Regeneration prohibited'].map((trigger, index) => ({
      requirement_id: `REQ-${index + 1}`, source_location: { section: 'Limits', start_line: index + 1, end_line: index + 1 },
      source_text: `${trigger} sets the limit to zero.`, requirement_type: 'behavior', responsibility_scope: 'current_system',
      trigger, preconditions: ['System active'], expected_results: index === 0 ? ['Limit is zero', 'Display updates'] : ['Limit is zero'],
      testability: 'testable', reason: '',
    })),
  })
  const cases = requirements.requirements.map((row, index) => ({
    id: `TC-${index + 1}`, name: `需求验证 [${row.requirement_id}]`, condition: `1、System active\n2、触发条件：${row.trigger}`,
    steps: ['Check condition', ...row.expected_results.map(() => 'Observe')], results: ['Ready', ...row.expected_results],
    traces: [{ location: 'source.md §Limits', text: row.source_text }],
  }))
  const map = {
    schema_version: '1.0', run_id: 'run', feature_id: 'feature', source_sha256: 'source', stage: 'testcase',
    coverage: requirements.requirements.map((row, index) => ({
      requirement_id: row.requirement_id, status: 'covered', reason: '', assertions: row.expected_results, uncovered_assertions: [],
      artifacts: row.expected_results.map((_, offset) => `测试用例.xlsx#${cases[index]!.id}#预期结果${offset + 2}`),
    })),
  }
  return { requirements, cases, map, source: 'source.md', original: requirements.requirements.map(row => row.source_text).join('\n'),
    selfcheck: { execution_mode: 'formal', total: 23, failed: [] }, dsl: new Map(), files: new Map() }
}

test('keeps identical result text bound to each trigger and parses multiple result positions', () => {
  const { coverage } = verifyTestcaseOutput(fixture())
  expect(coverage.map(row => row.assertions.map(assertion => [assertion.caseId, assertion.index]))).toEqual([
    [['TC-1', 2], ['TC-1', 3]], [['TC-2', 2]],
  ])
})

test('reports a changed quote, result position and trigger across the affected rows', () => {
  const input = fixture()
  input.cases[0]!.traces = input.cases[1]!.traces
  input.cases[0]!.condition = input.cases[1]!.condition
  input.map.coverage[1]!.artifacts[0] = '测试用例.xlsx#TC-2#预期结果1'
  expect(() => verifyTestcaseOutput(input)).toThrow(
    /REQ-1:[^\n]*incorrect requirement ID or conditions[^\n]*incorrect original quote[\s\S]*REQ-2:[^\n]*incorrect expected result/,
  )
})

test('rejects an unrecognized registered generator fingerprint', () => {
  expect(() => adaptTestcaseGenerator(Buffer.from('unrecognized generator'))).toThrow(/incompatible version \(SHA-256 [a-f0-9]{64}\)/)
})
