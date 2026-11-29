import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { parseGraphIssue } from '../src/client/features/graph/graph-issue-format.ts'
import { GraphIssuesSection } from '../src/client/features/graph/GraphIssuesSection.tsx'

afterEach(cleanup)

it('parses structured consistency issues, prefixed JSON records, and diagnostic text cleanly', () => {
  const structured = parseGraphIssue(JSON.stringify({
    issue: '功能概述将 UserReq.002 记为轴端扭矩限制',
    source: '轮端扭矩限制',
    target: '前/后电机端扭矩限制',
    evidence: [
      { section_id: '2', text: 'UserReq.002 前/后电机轴端扭矩限制' },
      { section_id: '5.2', text: '5.2. 前/后电机端扭矩限制', source_file: 'workbench-runs/r1/candidate/5.2/feature.md' },
    ],
    source_run_id: 'run-1234',
  }))
  expect(structured).toEqual({
    kind: 'structured',
    title: '功能概述将 UserReq.002 记为轴端扭矩限制',
    badges: [],
    endpoint: { source: '轮端扭矩限制', target: '前/后电机端扭矩限制' },
    evidence: [
      { section: '2', title: undefined, text: 'UserReq.002 前/后电机轴端扭矩限制', position: undefined, file: undefined },
      { section: '5.2', title: undefined, text: '5.2. 前/后电机端扭矩限制', position: undefined, file: 'workbench-runs/r1/candidate/5.2/feature.md' },
    ],
    metadata: [{ key: 'source_run_id', value: 'run-1234' }],
  })

  const prefixed = parseGraphIssue('Invalid relation record: {"source":"A"}')
  expect(prefixed).toEqual({
    kind: 'prefixed-json',
    title: 'Invalid relation record',
    payload: '{\n  "source": "A"\n}',
  })

  const warning = parseGraphIssue('状态图“转毂模式_转毂模式状态机”的条件表达式未命中注册数据实体：系统上电初始化')
  expect(warning).toEqual({
    kind: 'text',
    tag: undefined,
    title: '状态图“转毂模式_转毂模式状态机”的条件表达式未命中注册数据实体',
    detail: '系统上电初始化',
  })

  const tagged = parseGraphIssue('[FAIL] Missing output: Environment.dsl')
  expect(tagged).toEqual({
    kind: 'text',
    tag: 'FAIL',
    title: 'Missing output',
    detail: 'Environment.dsl',
  })

  expect(parseGraphIssue('Partial DSL parse')).toEqual({
    kind: 'text',
    tag: undefined,
    title: 'Partial DSL parse',
    detail: undefined,
  })
})

it('renders structured issues with readable evidence, endpoints, metadata, and file navigation', () => {
  const openFile = vi.fn()
  const items = [
    JSON.stringify({
      issue: '激活持续时间不一致',
      source: '转毂模式',
      target: '轮端扭矩限制',
      evidence: [
        { section_id: '5.3.5', text: '持续一段时间', source_file: 'workbench-runs/r1/candidate/5.3/feature.md' },
        { section_id: '3.1.3', text: '持续 5s 以上' },
      ],
      source_run_id: 'run-9',
    }),
    'Invalid relation record: {"source":"A"}',
    '状态图“转毂模式”条件表达式未命中注册数据实体：系统上电初始化',
  ]
  render(
    <GraphIssuesSection
      title="问题"
      items={items}
      tone="warning"
      defaultOpen
      openFile={openFile}
      openEvidenceLabel="打开原文证据"
    />,
  )
  expect(screen.getByText('问题')).toBeTruthy()
  expect(screen.getByText('3')).toBeTruthy()
  expect(screen.getByText('#1')).toBeTruthy()
  expect(screen.getByText('激活持续时间不一致')).toBeTruthy()
  expect(screen.getByText('5.3.5')).toBeTruthy()
  expect(screen.getByText('持续一段时间')).toBeTruthy()
  expect(screen.getByText('3.1.3')).toBeTruthy()
  expect(screen.getByText('持续 5s 以上')).toBeTruthy()
  expect(screen.getByText('source_run_id')).toBeTruthy()
  expect(screen.getByText('run-9')).toBeTruthy()
  expect(screen.getByText('Invalid relation record')).toBeTruthy()
  expect(screen.getByText('系统上电初始化')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '打开原文证据' }))
  expect(openFile).toHaveBeenCalledWith('workbench-runs/r1/candidate/5.3/feature.md')
})
