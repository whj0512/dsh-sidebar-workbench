import { createHash } from 'node:crypto'

// This patch targets the registered generator's exact bytes. Keep its CLI, workbook
// writer and self-checks, and replace the provenance decisions in formal mode.
const supportedSha256 = '93992b1cd14fd4e873ca3d649f743063a1d412ee38b3700da86a8aa65f9f08d1'

const formalTraces = String.raw`
def build_formal_traces(cases, source_file, source_text, requirements_by_id, alignment):
    requirements_by_origin = {}
    for row in alignment["coverage"]:
        for origin in row["artifacts"]:
            requirements_by_origin.setdefault(origin, set()).add(row["requirement_id"])
    traces = []
    for case in cases:
        origin = getattr(case, "dsl_origin", None)
        ids = case.requirement_ids if origin is None else requirements_by_origin.get(origin, set())
        if not ids:
            raise ValueError(f"{case.case_id}: no adopted source evidence for {origin}")
        for requirement_id in sorted(ids):
            requirement = requirements_by_id[requirement_id]
            section = requirement["source_location"]["section"]
            quote = requirement["source_text"]
            if not quote or quote not in source_text:
                raise ValueError(f"{requirement_id}: original quote not found for {case.case_id} ({origin})")
            traces.append(TraceRecord(len(traces) + 1, case.case_id, case.purpose,
                                      f"{source_file.name} §{section}", quote))
    return traces


`

export function adaptTestcaseGenerator(bytes: Buffer): string {
  const digest = createHash('sha256').update(bytes).digest('hex')
  if (digest !== supportedSha256) {
    throw new Error(`requirement-to-testcase/scripts/main.py: incompatible version (SHA-256 ${digest})`)
  }
  let source = bytes.toString('utf8').replace(/\r\n/g, '\n')
  const replace = (anchor: string, replacement: string) => {
    if (source.indexOf(anchor) < 0 || source.indexOf(anchor) !== source.lastIndexOf(anchor)) {
      throw new Error('Unable to adapt the registered testcase generator')
    }
    source = source.replace(anchor, () => replacement)
  }

  for (const [boundary, directory, element] of [
    ['\n    covered = set().union', 'ExternalScenarios', 'scenario'],
    ['        covered.update(state', 'Statecharts', 'chart'],
    ['\n    if not cases:\n        pairs', 'DialogMaps', 'dialogmap'],
  ] as const) {
    replace(`        ))\n${boundary}`,
      `        ))\n        cases[-1].dsl_origin = f"${directory}/{${element}['path'].name}#{${element}['name']}"\n${boundary}`)
  }

  replace(`        existing_results = [result for case in cases for result in case.results]
        missing_results = [
            expected for expected in expected_results
            if not any(result_matches(expected, actual) for actual in existing_results)
        ]
        if not missing_results:
            continue
`, '')
  replace('        for expected in missing_results:\n            steps.append(f"在“{trigger}”条件下执行需求规定的操作并观察系统响应")',
    '        for index, expected in enumerate(expected_results, 1):\n            steps.append(f"按用例触发条件执行，观察第 {index} 项结果")')
  replace('f"{project}需求行为验证{requirement_case_index:02d}"', 'f"需求验证 [{requirement_id}]"')
  replace('numbered(preconditions or ["系统正常运行"]),',
    'numbered(preconditions + [f"触发条件：{trigger}"]),')
  replace(`            for expected in expected_results:
                match = next(
                    (
                        (case, result_index, actual)
                        for case in cases
                        for result_index, actual in enumerate(case.results, 1)
                        if result_matches(expected, actual)
                    ),
                    None,
                )
                if match is None:
                    uncovered.append(expected)
                    continue
                case, result_index, actual = match`, `            case = cases_by_requirement.get(requirement_id)
            for result_index, expected in enumerate(expected_results, 2):
                if case is None or result_index > len(case.results) or case.results[result_index - 1] != expected:
                    uncovered.append(expected)
                    continue
                actual = case.results[result_index - 1]`)
  replace('def build_requirement_map(requirement_data, cases, workbook_name):\n    coverage = []',
    'def build_requirement_map(requirement_data, cases, workbook_name):\n    cases_by_requirement = {key: case for case in cases for key in case.requirement_ids}\n    coverage = []')
  replace('def main():', formalTraces.trimStart() + 'def main():')
  replace('    if formal_mode:\n        ensure_requirement_assertions(requirement_data, function, cases)',
    `    if formal_mode:
        # Fallback logic cases have no DSL origin. Formal coverage comes from the atomic cases.
        cases = [case for case in cases if getattr(case, "dsl_origin", None)]
        ensure_requirement_assertions(requirement_data, function, cases)`)
  replace('    traces = build_traces(cases, source, source_text, requirements_by_id)',
    '    traces = [] if formal_mode else build_traces(cases, source, source_text, requirements_by_id)')
  replace('        repair_cases(cases, traces)\n        testcase_map',
    `        repair_cases(cases, [] if formal_mode else traces)
        if formal_mode:
            traces = build_formal_traces(cases, source, source_text, requirements_by_id, alignment_data)
        testcase_map`)
  return source
}
