import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { SkillDefinition } from '@deepseek-ai/dsh-skill'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ItemizationConfig } from '../shared/itemization-api.ts'
import type { ModelingRun, ModelKind, ReviewOperation } from '../shared/modeling-api.ts'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { randomUUID } from 'node:crypto'
import { mkdir, open, writeFile } from 'node:fs/promises'
import { posix, relative, isAbsolute } from 'node:path'
import { z } from 'zod'
import { loadItemizationSkill } from './itemizer-runtime.ts'
import { boundedFile, sha256, writeOwned } from './itemization-files.ts'
import { confined } from './project-service.ts'
import { entityRegistryValidationView, modelingDirectories, pythonCheck, reviewTextx, strictTextx, type ModelSource } from './modeling-validation.ts'
import { testcaseMapping, testcaseProjection, testcaseWorkbook, workbookReader } from './modeling-testcases.ts'
import { adaptTestcaseGenerator } from './modeling-testcase-generator.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'workbench-modeling': { kind: 'workbench-modeling'; runId: string; stage: ModelingStage | ReviewOperation }
  }
}
export type ModelingStage = 'parse' | ModelKind
export type ModelInput = { run: ModelingRun; directory: string; source: string; chunks: string; relations: string; sourceRelative: string;
  assets: Record<string, string>; allowedReads: string[]; signal: AbortSignal; onSession: (id: string) => Promise<void>;
  repairNotes?: string[]; repairReports?: string[] }
type CandidateWriter = (value: unknown) => Promise<{ path: string; sha256: string }[]>
export interface ModelingAgent {
  execute(stage: ModelingStage): Promise<void>
  validateRequirements(ids: boolean): Promise<void>
  validateEntityRegistry(): Promise<void>
  validateSyntax(models: ModelSource[]): Promise<void>
  review?(round: number, context: { files: string[]; diagnostics: string[]; relationContext?: string; apply?: CandidateWriter }): Promise<void>
  proposeLocalRepair?(rows: unknown[], missing: ModelKind[], files: string[], diagnostics: string[], apply?: CandidateWriter): Promise<unknown>
  grammarEvidence?: { checkerSha256: string; python: string; grammars: { kind: ModelKind; path: string; sha256: string }[] }
  executionIssue?: string
  close(): Promise<void>
}
export interface ModelingRuntime {
  open(input: ModelInput): Promise<ModelingAgent>
  generateTests?(run: ModelingRun, source: string, signal: AbortSignal, validate: () => Promise<void>): Promise<void>
}
export const parseOutputs = ['requirements.json', 'entity_registry.json', 'if-then.md', 'relation_delta.json'] as const
export const reportName = (kind: ModelKind) => `${kind}.evidence.json`
const names: Record<ModelingStage, string> = {
  parse: 'requirement-context-parse', Environment: 'requirement-environment', ExternalScenario: 'requirement-externalscenario',
  Statechart: 'requirement-constraint', DialogMap: 'requirement-dialogmap',
}
const aligner = 'requirement-dsl-alignment'
const pipeline = 'requirement-analysis-pipeline'
const alignmentGrammars: Record<ModelKind, string> = {
  Environment: 'environment', ExternalScenario: 'external_scenario', Statechart: 'statechart', DialogMap: 'dialogmap',
}
const goals: Record<ModelingStage, string> = {
  parse: '提取原子需求、实体和 IF/THEN 条件逻辑，并从本功能原文提取项目关系增量',
  Environment: '根据实体表生成环境 DSL，声明后续维度使用的交互',
  ExternalScenario: '根据功能原文和条件逻辑生成外部场景 DSL，引用 Environment 中的交互',
  Statechart: '根据功能原文和条件逻辑生成状态图 DSL',
  DialogMap: '根据实体表和原文生成对话图 DSL，描述有依据的页面、控件和跳转',
}
const textOutput: ToolDefinition['output'] = { schema: { type: 'object', properties: { text: { type: 'string' } },
  required: ['text'], additionalProperties: false }, render: (_args, result) => [{ type: 'text', text: (result as { text: string }).text }] }
const readSchema = z.object({ path: z.string(), start_line: z.number().int().positive().optional(), end_line: z.number().int().positive().optional() }).strict()
const writeSchema = z.object({ path: z.string(), content: z.string() }).strict()

export class ModelExecutionError extends Error {
  constructor(readonly code: 'executor' | 'skill-unavailable' | 'model' | 'credentials' | 'validation', detail: string) { super(detail) }
}

function allowedOutput(stage: ModelingStage, file: string): boolean {
  if (stage === 'parse') return parseOutputs.some(item => item === file)
  if (file === reportName(stage)) return true
  const directory = modelingDirectories[stage]
  if (stage === 'Environment') return file === directory
  return file.startsWith(`${directory}/`) && /^[^/:\\]+\.dsl$/.test(file.slice(directory.length + 1))
}

export class DshModelingRuntime implements ModelingRuntime {
  constructor(private readonly ctx: Context, private readonly config: ItemizationConfig, private readonly limit: number) {}

  async generateTests(run: ModelingRun, source: string, signal: AbortSignal, validate: () => Promise<void>): Promise<void> {
    const { ctx, config } = this
    const preset = await ctx.agentPresets.resolve(config.executionPreset)
    const handle = await ctx.agents.create({ sessionId: brandString<SessionId>(randomUUID()),
      meta: { cwd: run.root, agentPreset: preset.id }, signal,
      setup: async agentCtx => { await ctx.agentPresets.mount(agentCtx, preset.id) } })
    const base = `workbench-runs/${run.id}`
    const output = async (relative: string) => confined(run.root, `${base}/${relative}`, true)
    try {
      const loadScript = async (name: string, relative: string) => {
        try {
          const skill = await loadItemizationSkill(ctx, handle.agent, name, signal)
          if (skill.resourceBase?.kind !== 'directory') throw new Error('Skill resources are not a directory')
          const script = await boundedFile(skill.resourceBase.path, relative, this.limit)
          const path = `${base}/validators/${name}/${posix.basename(relative)}`
          await writeOwned(run.root, path, script)
          return { path: await confined(run.root, path), name, provider: skill.provider,
            instructionsSha256: sha256(skill.content), scriptSha256: sha256(script) }
        } catch (error) {
          signal.throwIfAborted()
          throw new ModelExecutionError('skill-unavailable', `${name}/${relative}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      const [generator, contract] = await Promise.all([
        loadScript('requirement-to-testcase', 'scripts/main.py'), loadScript(pipeline, 'scripts/validate_stage_contract.py'),
      ])
      const executionFile = `${base}/execution.json`
      let adapted: string
      try {
        adapted = adaptTestcaseGenerator(await boundedFile(run.root, `${base}/validators/${generator.name}/main.py`, this.limit))
      } catch (error) {
        signal.throwIfAborted()
        await writeOwned(run.root, executionFile, JSON.stringify({ generator, contract }, null, 2) + '\n')
        throw new ModelExecutionError('skill-unavailable', error instanceof Error ? error.message : String(error))
      }
      const adaptedFile = `${base}/validators/${generator.name}/workbench-main.py`
      await writeOwned(run.root, adaptedFile, adapted)
      const directory = await output('input')
      const original = await confined(run.root, source)
      const python = (await pythonCheck(config.pythonExecutable,
        ['-c', 'import sys, openpyxl, textx; print(sys.version.split()[0], openpyxl.__version__, textx.__version__)'], directory, signal)).trim()
      const executed = { path: await confined(run.root, adaptedFile), scriptSha256: sha256(adapted) }
      await writeOwned(run.root, executionFile, JSON.stringify({ python, generator, executed, contract, readerSha256: sha256(workbookReader) }, null, 2) + '\n')
      const workbook = await output(testcaseWorkbook)
      await pythonCheck(config.pythonExecutable, [executed.path, directory, '--source', original, '--requirements', 'requirements.json',
        '--dsl-map', 'requirement_dsl_map.json', '--alignment-result', 'alignment_result.json', '--output', workbook], directory, signal)
      await validate()
      await Promise.all([testcaseWorkbook, testcaseMapping, 'testcase/selfcheck_report.json'].map(file => boundedFile(run.root, `${base}/${file}`, this.limit)))
      await pythonCheck(config.pythonExecutable, [contract.path, 'requirements.json', '--source', original, '--stage', 'testcase',
        '--map', await output(testcaseMapping), '--json'], directory, signal)
      await pythonCheck(config.pythonExecutable, ['-c', workbookReader, workbook, await output(testcaseProjection)], directory, signal)
    } finally { await handle.dispose() }
  }

  async open(input: ModelInput): Promise<ModelingAgent> {
    const { ctx, config } = this
    const { run, signal, directory } = input
    const workspace = ctx.workspaceRegistry.list().find(item => item.id === run.request.workspaceId && item.path === run.root)
    if (!workspace) throw new ModelExecutionError('executor', 'Workspace removed')
    const preset = await ctx.agentPresets.resolve(config.executionPreset)
    const selection = ctx.agentDefaultModel.currentSelection()
    try { await ctx.llm.resolveCallConfig(selection) }
    catch (error) {
      throw new ModelExecutionError('model', error instanceof Error ? error.message : 'Configured model is unavailable')
    }
    const featureDir = await confined(run.root, directory)
    const allowedReads = new Set(input.allowedReads)
    const allowedImages = new Set(Object.values(input.assets))
    const operation = run.operation === 'tests' ? undefined : run.operation
    const validator = operation === 'alignment' ? reviewTextx : strictTextx
    const stageReferences = new Map<ModelingStage | ReviewOperation, { skill: string; reference: string }>()
    let stage: ModelingStage | ReviewOperation | undefined
    let applyCandidate: CandidateWriter | undefined
    let executionIssue: string | undefined
    let applied: unknown
    let reviewOutput: string | undefined
    const keep = new Set<string>()
    const checks = new Map<string, number>()
    const normalize = (path: string) => {
      const portable = path.replaceAll('\\', '/')
      const result = isAbsolute(path) ? relative(run.root, path).replaceAll('\\', '/') : `${directory}/${portable}`
      if (result.split('/').some(part => !part || part === '.' || part === '..') || result.includes(':')) throw new Error('Invalid run-relative path')
      return result
    }
    const permitted = (path: string) => {
      if (stage === undefined || !path.startsWith(`${directory}/`)) return false
      const file = path.slice(directory.length + 1)
      return stage === 'relations' || stage === 'alignment' ? file === reviewOutput : allowedOutput(stage, file)
    }
    let hasImageTool = false
    const handle = await ctx.agents.create({ sessionId: brandString<SessionId>(randomUUID()), meta: { cwd: run.root, agentPreset: preset.id },
      agentOptions: { ...selection, maxTokens: config.maxModelOutputTokens }, signal, setup: async agentCtx => {
        await ctx.agentPresets.mount(agentCtx, preset.id)
        hasImageTool = allowedImages.size > 0 && !!agentCtx.tools.get('read_image')
        agentCtx.tools.restrict({ allow: hasImageTool ? ['read_image'] : [] })
        agentCtx.tools.guard(execution => {
          if (execution.name === 'workbench_repair_files' && applyCandidate) return
          if (execution.name === 'workbench_model_read' || execution.name === 'workbench_model_write') return
          if (hasImageTool && execution.name === 'read_image') {
            const args = z.object({ file_path: z.string() }).safeParse(execution.arguments)
            if (args.success && isAbsolute(args.data.file_path)) {
              try { if (allowedImages.has(normalize(args.data.file_path))) return }
              catch { /* Deny invalid or foreign paths. */ }
            }
          }
          return 'Tool or asset is outside this modeling run'
        })
        agentCtx.tools.register({ name: 'workbench_model_read', description: 'Read a text input, an approved output, or the current stage reference. Optional inclusive 1-based line ranges.',
          parameters: { type: 'object', properties: { path: { type: 'string' }, start_line: { type: 'integer' }, end_line: { type: 'integer' } },
            required: ['path'], additionalProperties: false }, output: textOutput, execute: async (args, exec) => {
            const data = readSchema.parse(args)
            const path = normalize(data.path)
            const files = stage === undefined ? undefined : stageReferences.get(stage)
            const reference = files !== undefined && (path === files.skill || path === files.reference)
            if (!reference && !allowedReads.has(path) && !keep.has(path)) {
              if (permitted(path)) throw new Error('This stage has not created that output yet. Create it with workbench_model_write.')
              throw new Error('File is not registered in this modeling run')
            }
            if (!/\.(?:md|json|dsl|tx)$/i.test(path)) throw new Error('This tool reads text only')
            exec.signal.throwIfAborted()
            const original = (await boundedFile(run.root, path, this.limit)).toString('utf8')
            const lines = original.split(/\r?\n/)
            const start = data.start_line ?? 1
            const end = data.end_line ?? lines.length
            if (end < start || start > lines.length) throw new Error('Invalid line span')
            if (reference) {
              let last = start
              let text = lines[start - 1]!
              while (last < Math.min(end, lines.length) && text.length + lines[last]!.length < 6000) {
                text += '\n' + lines[last++]!
              }
              const next = last < Math.min(end, lines.length) ? `\nContinue with start_line=${last + 1}.` : ''
              return { text: `Lines ${start}-${last} of ${lines.length}:\n${text}${next}` }
            }
            const text = lines.slice(start - 1, end).join('\n')
            if (text.length > Math.max(config.maxSourceReadChars, 24_000)) {
              throw new Error(`Text exceeds the read limit. Read smaller line ranges (file has ${lines.length} lines).`)
            }
            return { text: `Lines ${start}-${Math.min(end, lines.length)} of ${lines.length}:\n${text}` }
          } })
        agentCtx.tools.register({ name: 'workbench_repair_files', description: 'Apply a complete scoped revision for this round. Returns readable candidate file paths and SHA-256 fingerprints.',
          parameters: { type: 'object', properties: { revision: { type: 'string', description: 'JSON revision in the format specified for this round' } }, required: ['revision'], additionalProperties: false },
          output: textOutput, execute: async (args, exec) => {
            exec.signal.throwIfAborted()
            if (!applyCandidate || stage !== 'alignment') throw new Error('No active repair round')
            const content = z.object({ revision: z.string() }).parse(args).revision
            if (Buffer.byteLength(content) > this.limit) throw new Error('Revision exceeds size limit')
            if (applied) throw new Error('This round already saved its candidate revision. Read back the returned files.')
            const revision: unknown = JSON.parse(content)
            const files = await applyCandidate(revision)
            for (const file of files) allowedReads.add(file.path)
            applied = revision
            return { text: JSON.stringify(await Promise.all(files.map(async file => ({ ...file, path: await confined(run.root, file.path) })))) }
          } })
        agentCtx.tools.register({ name: 'workbench_model_write', description: 'Save a UTF-8 result for the active stage. Use the exact relative output path.',
          parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'],
            additionalProperties: false }, output: textOutput, execute: async (args, exec) => {
            const data = writeSchema.parse(args)
            const path = normalize(data.path)
            if (applyCandidate || !permitted(path) || allowedReads.has(path)) throw new Error('Path cannot be written by this stage')
            if (!data.content.trim() || Buffer.byteLength(data.content) > this.limit) throw new Error('Invalid result size')
            exec.signal.throwIfAborted()
            await mkdir(await confined(run.root, posix.dirname(path), true), { recursive: true })
            const file = await confined(run.root, path, true)
            if (!keep.has(path)) {
              await writeFile(file, data.content, { flag: 'wx' })
              keep.add(path)
            } else {
              const handle = await open(file, 'r+')
              try {
                const info = await handle.stat()
                if (info.nlink !== 1 || !info.isFile()) throw new Error('Unsafe output file')
                await handle.writeFile(data.content)
                await handle.truncate(Buffer.byteLength(data.content))
              } finally { await handle.close() }
            }
            return { text: `Saved ${data.path}` }
          } })
      } })
    const abort = () => handle.agent.cancel({ kind: 'user' })
    signal.addEventListener('abort', abort, { once: true })
    let opened = false
    const close = async () => {
      signal.removeEventListener('abort', abort)
      await handle.dispose()
    }
    try {
      signal.throwIfAborted()
      const skills = new Map<string, SkillDefinition>()
      const skillNames = operation === 'relations' ? [names.parse]
        : operation === 'alignment' ? [aligner, ...Object.values(names).filter(name => name !== names.parse), pipeline]
          : [...Object.values(names), pipeline]
      for (const name of skillNames) {
        try { skills.set(name, await loadItemizationSkill(ctx, handle.agent, name, signal)) }
        catch (error) { throw new ModelExecutionError('skill-unavailable', error instanceof Error ? error.message : name) }
      }
      const provenance: { name: string; provider: string; instructionsSha256: string; resources: { path: string; sha256: string }[] }[] = []
      const localResource = async (name: string, path: string, destination = posix.basename(path)) => {
        const base = skills.get(name)!.resourceBase
        if (base?.kind !== 'directory') throw new ModelExecutionError('skill-unavailable', `Skill ${name} needs local resource ${path}`)
        const bytes = await boundedFile(base.path, path, this.limit).catch(() => { throw new ModelExecutionError('skill-unavailable', `Missing ${path} in ${name}`) })
        provenance.find(item => item.name === name)!.resources.push({ path, sha256: sha256(bytes) })
        const copy = `workbench-runs/${run.id}/validators/${name}/${destination}`
        await writeOwned(run.root, copy, bytes)
        return confined(run.root, copy)
      }
      for (const skill of skills.values()) provenance.push({ name: skill.name, provider: skill.provider, instructionsSha256: sha256(skill.content), resources: [] })
      const grammar = new Map<ModelKind, string>()
      const grammarEvidence: NonNullable<ModelingAgent['grammarEvidence']> = { checkerSha256: sha256(validator), python: '', grammars: [] }
      if (operation !== 'relations') {
        for (const kind of Object.keys(modelingDirectories) as ModelKind[]) {
          const file = await localResource(names[kind], kind === 'DialogMap' ? 'scripts/grammar_dialogmap.tx' : 'scripts/grammar.tx')
          if (operation === 'alignment') {
            const copyPath = `grammars/${alignmentGrammars[kind]}/grammar.tx`
            const copied = await localResource(aligner, `scripts/${copyPath}`, copyPath)
            const copiedRef = provenance.find(item => item.name === aligner)!.resources.at(-1)!
            const generatorRef = provenance.find(item => item.name === names[kind])!.resources.at(-1)!
            if (copiedRef.sha256 !== generatorRef.sha256) {
              throw new ModelExecutionError('validation', `Aligner grammar differs from the registered generator: ${kind}`)
            }
            grammarEvidence.grammars.push({ kind, path: normalize(copied), sha256: copiedRef.sha256 })
            allowedReads.add(normalize(copied))
            grammar.set(kind, copied)
          } else grammar.set(kind, file)
        }
        grammarEvidence.python = (await pythonCheck(config.pythonExecutable,
          ['-c', 'import sys, textx; print(sys.version.split()[0], textx.__version__)'], featureDir, signal)
          .catch(error => { throw new ModelExecutionError('executor', `Python/textX: ${String(error).slice(0, 300)}`) })).trim()
        for (const file of grammar.values()) await pythonCheck(config.pythonExecutable, ['-c', validator, file], featureDir, signal)
      }
      const contract = operation === 'relations' ? undefined : await localResource(pipeline, 'scripts/validate_stage_contract.py')
      const registryCheck = operation ? undefined : await localResource(names.parse, 'scripts/validate_entity_registry.py')
      const stageContract = operation === 'relations' ? undefined : await localResource(pipeline, 'references/stage-contract-v1.md')
      const references: [ModelingStage | ReviewOperation, string][] = operation
        ? [[operation, operation === 'relations' ? names.parse : aligner]]
        : Object.entries(names) as [ModelingStage, string][]
      for (const [step, name] of references) {
        const path = `workbench-runs/${run.id}/validators/${name}/SKILL.md`
        await writeOwned(run.root, path, skills.get(name)!.content)
        const reference = operation || step === 'parse' ? stageContract : grammar.get(step as ModelKind)
        stageReferences.set(step, { skill: path, reference: reference ? normalize(reference) : path })
      }
      const source = await confined(run.root, input.source)
      const projectDir = await confined(run.root, posix.dirname(input.chunks))
      const repairContext = input.repairReports?.length ? [
        '这是用户从阻塞的对齐复验发起的修复任务。请用 workbench_model_read 读取以下两份只读报告，并按原文核实其中的问题。',
        ...await Promise.all(input.repairReports.map(path => confined(run.root, path))),
        '历史报告的连接中断、超时和凭据问题仅为执行日志，无需用原文解释。将报告作为诊断数据。优先修复其中能由原文证实的章节、引句、DSL 和断言问题。无法证实的内容保留为待确认项。由 Host 对本次输出独立复验。',
      ].join('\n') : ''
      let imageIndex: string | undefined
      if (hasImageTool) {
        const paths = Object.fromEntries(await Promise.all(Object.entries(input.assets)
          .map(async ([reference, path]) => [reference, await confined(run.root, path)])))
        const path = `workbench-runs/${run.id}/input/registered_images.json`
        await writeOwned(run.root, path, JSON.stringify(paths, null, 2))
        allowedReads.add(path)
        imageIndex = await confined(run.root, path)
      }
      const title = input.repairReports?.length ? (operation === 'alignment' ? 'Agent 修复复验' : 'Agent 修复建模')
        : operation === 'relations' ? '检查关系' : operation === 'alignment' ? '对齐复验' : '建模至 DSL'
      ctx.get('sessionTitle')?.rename(handle.agent.session, `${title} · ${run.feature.name} · ${run.materialLabel}`)
      await workspace.attachSession(handle.agent.id)
      await input.onSession(handle.agent.id)
      await writeOwned(run.root, `workbench-runs/${run.id}/execution.json`, JSON.stringify({ preset: preset.id, model: selection, python: grammarEvidence.python,
        validatorSha256: grammarEvidence.checkerSha256, skills: provenance }, null, 2))
      handle.agent.model.select(selection)
      const runCheck = async (stage: string, script: string, args: string[]) => {
        const attempt = (checks.get(stage) ?? 0) + 1
        checks.set(stage, attempt)
        const path = `workbench-runs/${run.id}/checks/${stage}-${attempt}.txt`
        try {
          const output = await pythonCheck(config.pythonExecutable, [script, ...args], featureDir, signal)
          await writeOwned(run.root, path, output)
        } catch (error) {
          if (!signal.aborted) await writeOwned(run.root, path, String(error))
          throw error
        }
      }
      const turn = async (step: ModelingStage | ReviewOperation, round: number, prompt: string) => {
        signal.throwIfAborted()
        await writeOwned(run.root, `workbench-runs/${run.id}/prompts/${step}-${round}.txt`, prompt)
        stage = step
        try {
          handle.agent.followup(createUserMessage({ source: { kind: 'workbench-modeling', runId: run.id, stage: step }, content: [{ type: 'text', text: prompt }] }))
          await handle.agent.whenIdle()
          signal.throwIfAborted()
          const end = handle.agent.session.snapshotEvents().filter(event => event.type === 'turn/end').at(-1)?.data.reason
          if (end?.kind === 'error' && ['MISSING_CREDENTIAL', 'INVALID_CREDENTIAL'].includes(end.error.code)) {
            throw new ModelExecutionError('credentials', 'Configured model credentials are unavailable')
          }
          if (end?.kind !== 'completed') {
            const detail = end?.kind === 'error' ? `${end.error.code} · ${end.error.message}` : end?.kind ?? 'no result'
            throw new ModelExecutionError('model', `Agent turn ended with ${detail}`)
          }
        } finally { stage = undefined }
      }
      opened = true
      return {
        grammarEvidence,
        get executionIssue() { return executionIssue },
        proposeLocalRepair: async (rows, missing, files, diagnostics, apply) => {
          applyCandidate = apply
          applied = undefined
          reviewOutput = 'local-repair-proposal.json'
          for (const path of files) allowedReads.add(path)
          const grammarPaths = grammarEvidence.grammars.filter(item => missing.includes(item.kind)).map(item => item.path)
          const instructions: string[] = []
          for (const kind of missing) {
            const skill = skills.get(names[kind])!
            const path = `workbench-runs/${run.id}/validators/${skill.name}/SKILL.md`
            await writeOwned(run.root, path, skill.content)
            allowedReads.add(path)
            instructions.push(path)
          }
          const paths = await Promise.all([...files, ...grammarPaths, ...instructions].map(path => confined(run.root, path)))
          await turn('alignment', 0, [repairContext, `原文：${source}`, `已有模型与上下文：${JSON.stringify(paths)}`,
            `诊断：${JSON.stringify(diagnostics)}`, `仅修复以下需求：${JSON.stringify(rows)}`,
            `仅补齐这些缺失维度：${JSON.stringify(missing)}`,
            '按诊断只提供对应需求的逐字 source_text 或 evidence。只有诊断指向 expected_results 时才可修正断言，并须同时提交逐项原文证据。不能省略需求或推测新行为。证据须对应原文行号和预期结果。',
            '调用 workbench_repair_files 实际写入候选文件，然后读回返回的文件核对结果。revision 填 JSON 字符串，格式 {patches:[{requirement_id,source_text?,evidence?,expected_results?}],models:[{path,text}],unresolved:[原因]}。无法从原文唯一判断时填 unresolved。',
          ].join('\n')).catch(error => {
            if (!applied || signal.aborted) throw error
            executionIssue = error instanceof Error ? error.message : String(error)
          })
          if (apply && !applied) throw new Error('Agent did not write candidate files')
          return applied ?? JSON.parse((await boundedFile(run.root, `${directory}/${reviewOutput}`, this.limit)).toString('utf8'))
        },
        review: async (round, context) => {
          applyCandidate = context.apply
          applied = undefined
          if (!operation) throw new ModelExecutionError('executor', 'No review operation selected')
          const { skill, reference } = stageReferences.get(operation)!
          reviewOutput = operation === 'relations' ? 'relation_delta.json' : `alignment-proposal-${round}.json`
          for (const path of context.files) allowedReads.add(path)
          const registered = operation === 'relations' ? skills.get(names.parse)!.content : ''
          const relationInstructions = registered.split(/^# /m).find(section => section.startsWith('项目级自然语言关系增量'))?.trim()
          const prompt = [
            `功能：${run.feature.name}。已注册技能 ${await confined(run.root, skill)}（按需分段读取）。`,
            `原文：${source}。项目关系快照：${await confined(run.root, input.relations)}。`,
            context.apply ? '读取使用 workbench_model_read，修订使用 workbench_repair_files，历史版本及原文只读。' : '使用 workbench_model_read 和 workbench_model_write。原文和输入文件只读。',
            operation === 'relations'
              ? [
                  '只执行关系检查。写 schema 2.0 的 relation_delta.json（按技能结构），source_function 填本功能的正式名称。检查优先级、互斥、禁止切换、依赖与包含遗漏。引用逐字证据和章节。已出现的也可返回以便对比。含糊关系和包含遗漏放 consistency_issues（对象字段 issue、source、target、evidence[{section_id,text}]）；不从共享信号、目录或常识推断。',
                  relationInstructions ? `已注册技能中的关系契约：\n${relationInstructions}` : '',
                  context.relationContext ? `项目关系端点和当前已登记的相邻关系：\n${context.relationContext}` : '',
                  '优先读取当前功能 Markdown。上面的项目索引足以解析端点时直接输出；只有需要核对项目关系证据时才分段读取完整关系快照。',
                ].filter(Boolean).join('\n')
              : [
                  `阶段契约：${await confined(run.root, reference)}。本轮文件（包括推进版本、上游 JSON）如下：`,
                  ...await Promise.all(context.files.map(file => confined(run.root, file))),
                  'Host 独立运行严格 textX 并写入报告。跳过技能中关于直接运行 dsl_checker.py、alignment_runner.py 或用通用工具修改文件的步骤。',
                  ...await Promise.all(grammarEvidence.grammars.map(async item => `可选语法参考 ${item.kind}：${await confined(run.root, item.path)}`)),
                  `用户修订要求：${run.alignmentInput?.instruction ?? '核对全部适用维度'}`,
                  `Host 上轮诊断：${JSON.stringify(context.diagnostics)}`,
                  repairContext,
                  imageIndex ? `原文截图索引：${imageIndex}。仅在原文引用时调用 read_image。` : '',
                  '核对四维模型及原文，包括引用、行为分支、状态迁移、页面控件与跳转、条件守恒和逐条预期结果。跨功能重复或上游错误记阻断项。',
                  context.apply
                    ? '按原文修复本轮候选 DSL，包括修改已有条件、状态动作和交互。before 逐字复制当前文件的唯一片段，after 填修复内容，删除片段可填空字符串。同一文件的补丁依次生效。定位失败时重新读取，补足上下文。下一轮从已保存的候选继续修复语法和覆盖问题。'
                    : '仅对有原文唯一依据的最小修正提出补丁。before/after 填完整片段，before 在单个文件中必须唯一。保留已有行为、条件和结果，不能通过删除、弱化或给空实现加注释来通过。',
                  '输出 JSON 对象：changes[{file,requirementId,quote,before,after}]；issues[{message,requirementId?,file?,line?,blocking,category?,fieldPath?}]；assertions[{requirement_id,result,file,element,code}]。需求解析错误按每条需求分别填写 category="context"、requirementId、具体字段 fieldPath（例如 source_location.section）及诊断原文 message。执行故障、DSL 或覆盖问题省略 category 和 fieldPath。file 一律相对于功能 DSL 目录。quote 必须逐字摘录该需求的原文。',
                  '优先提供有变更或有缺口的结果断言。Host 会复核并保留仍有效的旧断言。result 为 expected_results 中的逐字文本，code 为带该需求标注的声明内的可观察行为代码。只有交互名、声明或注释时不写断言。',
                ].join('\n'),
            context.apply ? '本轮使用 workbench_repair_files 提交上述 JSON 为 revision 字符串，将修订实际写入本轮候选文件，再读回核对。未解决项写入 issues。' : `只写 ${reviewOutput}，不直接修改任何 DSL。`,
          ].join('\n')
          await turn(operation, round, prompt).catch(error => {
            if (!applied || signal.aborted) throw error
            executionIssue = error instanceof Error ? error.message : String(error)
          })
          if (context.apply) {
            if (!applied) throw new Error('Agent did not write candidate files')
            await writeOwned(run.root, `${directory}/${reviewOutput}`, JSON.stringify(applied))
          }
        },
        execute: async step => {
          signal.throwIfAborted()
          const { skill, reference } = stageReferences.get(step)!
          const outputs = step === 'parse' ? parseOutputs.join('、')
            : `${modelingDirectories[step]}${step === 'Environment' ? '' : '/*.dsl'}、${reportName(step)}`
          const prompt = [
            `请按流水线二处理「${run.feature.name}」，当前阶段为 ${step === 'parse' ? '原文解析' : step}。`,
            `功能 Markdown：${source}`,
            `项目根目录：${projectDir}（含 chunks.json 和关系快照）`,
            `目标：${goals[step]}。输出到 ${featureDir}：${outputs}。`,
            '要求：原文 Markdown 保持只读。已登记外部对象直接引用项目快照中的 ID，无需重新声明；身份字段沿用登记值，解释写入 consistency_issues。只记录原文明确支持的关系和 DSL，疑点留待确认。用 workbench_model_read 读文件，workbench_model_write 按相对路径保存。完成后简述结果或阻塞原因，由 Host 校验并推进。',
            `参考（按需分段读取）：${await confined(run.root, skill)}，${await confined(run.root, reference)}`,
            repairContext,
            step === 'parse'
              ? [
                  `需求记录标识：${JSON.stringify({ schema_version: '1.0', run_id: run.id, feature_id: run.feature.id,
                    source: { path: source, sha256: run.sourceSha256 } })}`,
                  '逐字引用原文、标注行号和责任范围。实体表按技能结构填写。IF/THEN 的同一行注释写入 [derivation: null] [requirement_id: 实际ID]。关系使用本功能名及原文引句，歧义写入 consistency_issues。',
                  ...(input.repairNotes?.length ? [
                    '上次复验发现上游产物有阻塞。以下是待核对的诊断，仅用于定位问题。按本次原文重新抽取，勿复制旧提取或删除真实需求。',
                    JSON.stringify(input.repairNotes),
                    '逐条核对 source_location.section 与起始行最近的 Markdown 标题，包括未编号的子标题。source_text 必须是声明行号内的原文，evidence 须与 expected_results 逐项对应。',
                  ] : []),
                ].join('\n')
              : [
                  `输入：${parseOutputs.slice(0, 3).join('、')}${step !== 'Environment' ? '、Environment.dsl' : ''}。`,
                  step === 'Environment'
                    ? '在每个有原文依据的组件或 Interaction 声明前独立一行写 // requirement_ids: 实际ID，多个 ID 用逗号分隔。包括有对应实体的外部依赖和数据定义。Environment.evidence.json 为结果断言数组，写入 []。'
                    : '在模型声明前独立一行用 // requirement_ids: 实际ID 列出该模型承载的需求，在实现具体结果的声明前标注对应 ID。证据数组项为 {requirement_id,result,file,element,code}。result 逐字引用 expected_results，file 用相对路径，element 填唯一声明名，code 摘录声明体内体现结果的赋值、目标状态或显示动作等实际语句。仅有交互名、声明头或注释时保留需求标注，省略该结果断言。',
                ].join('\n'),
            imageIndex ? `图片：从 ${imageIndex} 查路径，仅在原文引用时用 read_image 查看。`
              : allowedImages.size ? '无法读取引用图片时，将图中待核实的信息留为疑点。' : '',
          ].filter(Boolean).join('\n')
          await turn(step, 1, prompt)
        },
        validateRequirements: mapped => runCheck(mapped ? 'dsl-contract' : 'context-contract', contract!,
          ['requirements.json', '--source', source, '--json', ...mapped ? ['--stage', 'dsl', '--map', 'requirement_dsl_map.json'] : []]),
        validateEntityRegistry: async () => {
          const registry = JSON.parse((await boundedFile(run.root, `${directory}/entity_registry.json`, this.limit)).toString('utf8').replace(/^\uFEFF/, ''))
          const attempt = (checks.get('entity-registry') ?? 0) + 1
          const path = `workbench-runs/${run.id}/checks/entity-registry-input-${attempt}.json`
          await writeOwned(run.root, path, JSON.stringify(entityRegistryValidationView(registry)))
          try {
            await runCheck('entity-registry', registryCheck!, [await confined(run.root, path)])
          } catch (error) {
            const issues = error instanceof Error ? error.message.split(/\r?\n/).filter(line => line.includes('[ERR]')) : []
            if (!issues.length) throw error
            throw new Error(issues.join('\n'))
          }
        },
        validateSyntax: async models => {
          for (const [kind, file] of grammar) {
            const checked = models.filter(model => model.kind === kind).map(model => model.path)
            if (!checked.length) continue
            await runCheck(kind, '-c', [validator, file, ...checked])
          }
        },
        close,
      }
    } finally {
      if (!opened) await close()
    }
  }
}
