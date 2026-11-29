import { z } from 'zod'
import { testcaseCase, type TestcaseReport } from '../shared/testcase-api.ts'
import type { Requirements } from './modeling-validation.ts'

const strings = z.array(z.string())
const mapping = z.object({
  schema_version: z.literal('1.0'), run_id: z.string(), feature_id: z.string(), source_sha256: z.string(), stage: z.string(),
  coverage: z.array(z.object({ requirement_id: z.string(), status: z.string(), artifacts: strings, assertions: strings,
    uncovered_assertions: strings, reason: z.string() })),
})
const verified = mapping.extend({ passed: z.literal(true), issues: z.array(z.object({ blocking: z.boolean() })) })
const grammar = z.object({
  passed: z.literal(true), strict: z.literal(true), backend: z.literal('textX'), sourceSha256: z.string(), requirementsSha256: z.string(),
  results: z.array(z.object({ file: z.string(), sha256: z.string(), passed: z.literal(true) })),
})
const normalize = (value: string) => value.normalize('NFKC').replace(/\s+/g, '').trim()
export const testcaseWorkbook = 'testcase/测试用例.xlsx'
export const testcaseMapping = 'testcase/requirement_testcase_map.json'
export const testcaseReport = 'testcase/validation.json'
export const testcaseProjection = 'testcase/workbook.json'

function readMapping(value: unknown, requirements: Requirements, stage: string) {
  const parsed = mapping.parse(value)
  if (parsed.stage !== stage || parsed.run_id !== requirements.run_id || parsed.feature_id !== requirements.feature_id ||
    parsed.source_sha256 !== requirements.source.sha256) throw new Error(`Mismatched ${stage} requirements identity`)
  const rows = new Map(parsed.coverage.map(row => [row.requirement_id, row]))
  if (rows.size !== parsed.coverage.length || rows.size !== requirements.requirements.length ||
    requirements.requirements.some(item => !rows.has(item.requirement_id))) throw new Error(`Incorrect requirement IDs in ${stage}`)
  return rows
}

export function verifyTestcaseInputs(input: { requirements: Requirements; requirementsSha: string; sourceSha: string;
  alignment: unknown; dsl: unknown; grammar: unknown; files: ReadonlyMap<string, { path: string; sha256: string }> }) {
  const { requirements, sourceSha, requirementsSha, files } = input
  const evidence = grammar.parse(input.grammar)
  if (requirements.source.sha256 !== sourceSha || evidence.sourceSha256 !== sourceSha || evidence.requirementsSha256 !== requirementsSha ||
    !files.size || evidence.results.length !== files.size || new Set(evidence.results.map(row => row.file)).size !== files.size ||
    evidence.results.some(row => files.get(row.file)?.sha256 !== row.sha256)) throw new Error('Syntax evidence does not match the published model')
  const review = verified.parse(input.alignment)
  if (review.issues.some(issue => issue.blocking)) throw new Error('Alignment has unresolved blocking issues')
  const alignment = readMapping(review, requirements, 'alignment')
  const dsl = readMapping(input.dsl, requirements, 'dsl')
  const issues: string[] = []
  for (const item of requirements.requirements) {
    const id = item.requirement_id
    for (const row of [alignment.get(id)!, dsl.get(id)!]) {
      const status = item.testability === 'testable' ? 'covered' : item.testability
      if (row.status !== status || row.uncovered_assertions.length || item.testability === 'testable' && (
        !item.expected_results.length || item.expected_results.some(result => !row.assertions.includes(result)) ||
        !row.artifacts.some(ref => files.has(ref.split('#')[0]!) && !!ref.split('#')[1]))) {
        issues.push(`${id}: ${row.status} ${row.uncovered_assertions.join(' / ')}`.trim())
      }
    }
  }
  if (issues.length) throw new Error([...new Set(issues)].join('\n'))
  return dsl
}

export function verifyTestcaseOutput(input: { requirements: Requirements; cases: unknown; map: unknown; selfcheck: unknown;
  dsl: ReadonlyMap<string, { artifacts: string[] }>; files: ReadonlyMap<string, { path: string }>; source: string; original: string }): TestcaseReport {
  z.object({ execution_mode: z.literal('formal'), total: z.number().int().min(23), failed: z.array(z.never()).length(0) }).parse(input.selfcheck)
  const cases = z.array(testcaseCase).parse(input.cases)
  const workbook = new Map(cases.map(item => [item.id, item]))
  const original = normalize(input.original)
  if (!cases.length || workbook.size !== cases.length) throw new Error('Workbook testcase IDs are empty or duplicated')
  const issues: string[] = []
  for (const item of cases) {
    if (!item.traces.length || item.traces.some(trace => !normalize(trace.text) || !original.includes(normalize(trace.text)))) {
      issues.push(`${item.id}: workbook trace rows do not match the original text`)
    }
  }
  const rows = readMapping(input.map, input.requirements, 'testcase')
  const coverage = input.requirements.requirements.map(requirement => {
    const requirementId = requirement.requirement_id
    const row = rows.get(requirementId)!
    const expected = requirement.expected_results
    const testable = requirement.testability === 'testable'
    if (row.status !== (testable ? 'covered' : requirement.testability) || row.uncovered_assertions.length ||
      row.artifacts.length !== (testable ? expected.length : 0) || row.assertions.length !== row.artifacts.length) {
      issues.push(`${requirementId}: incomplete test coverage`)
    }
    const assertions = row.artifacts.flatMap((artifact, offset) => {
      const match = /^测试用例\.xlsx#([^#]+)#预期结果([1-9]\d*)$/.exec(artifact)
      const caseId = match?.[1] ?? ''
      const index = Number(match?.[2])
      const item = workbook.get(caseId)
      const text = item?.results[index - 1]
      const trigger = typeof requirement.trigger === 'string' ? requirement.trigger.trim() : ''
      const preconditions = Array.isArray(requirement.preconditions) ? requirement.preconditions
        .filter((value): value is string => typeof value === 'string').map(value => value.trim()).filter(Boolean) : []
      const conditions = [...preconditions, `触发条件：${trigger || '执行该需求规定的用户操作'}`]
        .map((value, conditionIndex) => `${conditionIndex + 1}、${value}`).join('\n')
      const details: string[] = []
      if (index !== offset + 2 || !text || text !== row.assertions[offset] || text !== expected[offset]?.trim()) {
        details.push('incorrect expected result at the recorded position')
      }
      if (item?.name !== `需求验证 [${requirementId}]` || normalize(item.condition) !== normalize(conditions) ||
        caseId !== row.artifacts[0]?.split('#')[1]) details.push('incorrect requirement ID or conditions')
      if (!item?.traces.some(trace => normalize(trace.text) === normalize(requirement.source_text) &&
        trace.location.endsWith(` §${requirement.source_location.section}`))) details.push('incorrect original quote or section')
      if (details.length) issues.push(`${requirementId}: ${artifact}: ${details.join(', ')}`)
      return text ? [{ caseId, index, text }] : []
    })
    const dsl = (input.dsl.get(requirementId)?.artifacts ?? []).flatMap(ref => {
      const [file, location] = ref.split('#')
      const path = file && input.files.get(file)?.path
      return path && location ? [{ path, location }] : []
    })
    const { start_line: startLine, end_line: endLine } = requirement.source_location
    return { requirementId, status: testable ? 'covered' as const : requirement.testability as 'non_testable' | 'external_dependency' | 'deferred',
      reason: row.reason || requirement.reason, source: input.source, startLine, endLine, sourceText: requirement.source_text,
      dsl, assertions, uncovered: row.uncovered_assertions }
  })
  if (issues.length) throw new Error(issues.join('\n'))
  return { cases, coverage }
}

// Read the actual cells and numbered result slots independently of the skill's JSON map.
export const workbookReader = `
import json, re, sys
from openpyxl import load_workbook
from pathlib import Path

def cell(item):
    if item.data_type == 'f':
        raise ValueError('Formula in testcase or trace data')
    return str(item.value if item.value is not None else '').strip()

def numbered(text):
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    matched = [re.fullmatch(r'([1-9]\\d*)、\\s*(.+)', line) for line in lines]
    if not matched or any(m is None or int(m[1]) != i for i, m in enumerate(matched, 1)):
        raise ValueError('Missing or unordered steps/results')
    return [m[2] for m in matched]

with Path(sys.argv[1]).open('rb') as stream:
    book = load_workbook(stream, read_only=True, data_only=False)
    try:
        if book.sheetnames != ['测试用例', '追溯关系']:
            raise ValueError('Incorrect testcase workbook sheets')
        cases, traces = book.worksheets
        if not cases.max_row or not traces.max_row or max(cases.max_row, traces.max_row) > 10000 or cases.max_column != 12 or traces.max_column != 5:
            raise ValueError('Incorrect testcase workbook dimensions')
        case_rows, trace_rows = iter(cases.rows), iter(traces.rows)
        if [cell(c) for c in next(case_rows)] != ['序号','测试项目','测试大类','测试小类','测试目的/测试场景','用例编号','用例名称','用例级别','预置条件','测试步骤','预期结果','测试类型']:
            raise ValueError('Incorrect testcase headings')
        if [cell(c) for c in next(trace_rows)] != ['序号','用例编号','测试目的/测试场景','需求来源（报告章节）','对应的原始需求文本']:
            raise ValueError('Incorrect trace headings')
        data = {}
        for row in case_rows:
            values = [cell(c) for c in row]
            if not all(values) or values[5] in data:
                raise ValueError('Empty testcase field or duplicate ID')
            steps, results = numbered(values[9]), numbered(values[10])
            if len(steps) != len(results):
                raise ValueError('Step and result counts differ for ' + values[5])
            data[values[5]] = dict(id=values[5], name=values[6], condition=values[8], steps=steps, results=results, traces=[])
        for row in trace_rows:
            values = [cell(c) for c in row]
            if not all(values) or values[1] not in data:
                raise ValueError('Invalid trace row')
            data[values[1]]['traces'].append(dict(location=values[3], text=values[4]))
    finally:
        book.close()
with Path(sys.argv[2]).open('x', encoding='utf8') as result:
    json.dump(list(data.values()), result, ensure_ascii=False)
`
