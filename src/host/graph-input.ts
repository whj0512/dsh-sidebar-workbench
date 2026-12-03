import { posix } from 'node:path'
import { z } from 'zod'
import type { GraphFeature, GraphPreview, GraphRelation } from '../shared/graph-api.ts'
import { modelArtifactSchema } from '../shared/modeling-api.ts'
import type { ProjectBinding } from '../shared/project.ts'
import { candidateIndexSchema, sha256 } from './itemization-files.ts'
import { ItemizationStore } from './itemization-store.ts'
import { featureRelationsHash, relationSeedSchema } from './modeling-relations.ts'
import { ModelingStore, type ModelPublication } from './modeling-store.ts'
import type { ProjectService } from './project-service.ts'

type Artifact = z.infer<typeof modelArtifactSchema>
type Published = ModelPublication['models'][number]
const json = (bytes: Buffer): unknown => JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''))
const receipt = z.object({ passed: z.literal(true),
  files: z.array(z.object({ path: z.string(), sha256: z.string() })).optional(),
  results: z.array(z.object({ file: z.string(), sha256: z.string(), passed: z.literal(true) })).optional(),
})
const chunksSchema = z.object({ document_info: z.object({
  project_name: z.string().optional(), title: z.string().optional(), name: z.string().optional(),
}).optional() })
const evidence = z.object({ section_id: z.string().optional(), text: z.string().trim().min(1), source_file: z.string().optional() })
const relation = z.object({
  source: z.string(), target: z.string(), relation_type: z.string(),
  subtype: z.string().nullish(), is_inferred: z.boolean().optional(), evidence: z.array(z.unknown()).optional(),
})
export class GraphProblem extends Error {
  constructor(readonly code: 'unbound' | 'missing' | 'changed' | 'busy' | 'invalid' | 'unavailable' | 'permission', message: string = code) { super(message) }
}

export async function graphBinding(projects: ProjectService, request: { sessionId: string; workspaceId: string }) {
  const result = await projects.execute({ action: 'inspect', sessionId: request.sessionId, workspaceId: request.workspaceId })
  if (!result.ok || !result.binding || result.binding.status !== 'active' || !result.project) throw new GraphProblem('unbound')
  return { binding: result.binding, project: result.project }
}

function safeName(value: string) {
  if (!value || value === '.' || value === '..' || /[<>:"/\\|?*\x00-\x1f]|[. ]$/.test(value) ||
    /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value)) {
    throw new GraphProblem('invalid', `Invalid original project or function directory name: ${value}`)
  }
  return value
}

function registered(artifacts: Artifact[], path: string) {
  const ref = artifacts.find(item => item.path === path)
  if (!ref) throw new GraphProblem('invalid', `Missing registered input: ${path}`)
  return ref
}

async function modelInputs(store: ModelingStore, model: Published) {
  const base = `workbench-runs/${model.runId}/`
  const editor = model.editorRevisionId
  const prefix = editor ? `${base}revisions/${editor}/model/` : `${base}model/`
  const isDsl = (file: string) => /^(?:Environment\.dsl|(?:ExternalScenarios|Statecharts|DialogMaps)\/[^/\\]+\.dsl)$/.test(file)
  const files = model.artifacts.filter(ref => ref.path.startsWith(prefix) && isDsl(ref.path.slice(prefix.length)))
  const relative = (path: string) => path.slice(prefix.length)
  if (!files.some(ref => relative(ref.path) === 'Environment.dsl') ||
    !files.some(ref => relative(ref.path).startsWith('ExternalScenarios/')) ||
    !files.some(ref => relative(ref.path).startsWith('Statecharts/'))) throw new GraphProblem('invalid')
  const registry = registered(model.artifacts, `${base}model/entity_registry.json`)
  let checks: Artifact[]
  if (editor) {
    checks = [model.artifacts.find(ref => ref.path.includes(`/${editor}/adoptions/`) && ref.path.endsWith('/validation.json')) ??
      (() => { throw new GraphProblem('invalid') })()]
  } else {
    checks = (model.alignmentRunId
      ? ['alignment_result.json', 'alignment_grammar_validation.json'] : ['validation.json'])
      .map(name => registered(model.artifacts, base + name))
  }
  const reports = await Promise.all(checks.map(ref => store.verified(ref).then(bytes => receipt.parse(json(bytes)))))
  const records = reports.at(-1)?.results?.map(row => ({ path: row.file, sha256: row.sha256 })) ?? reports.at(-1)?.files
  if (!records || files.some(ref => !records.some(row =>
    (row.path === relative(ref.path) || row.path === ref.path) && row.sha256 === ref.sha256))) throw new GraphProblem('invalid')
  await Promise.all([registry, ...files].map(ref => store.verified(ref)))
  return { files: [registry, ...files].map(ref => ({ ref, destination: ref === registry ? 'entity_registry.json' : relative(ref.path) })), checks }
}

export async function graphInput(scope: Awaited<ReturnType<typeof graphBinding>>, limit: number, requested?: readonly string[]) {
  const { binding, project } = scope
  const store = new ModelingStore(binding.root, binding.projectId, limit)
  const [state, latest] = await Promise.all([new ItemizationStore(binding.root, binding.projectId).read(), store.read()])
  const candidate = state?.candidates.find(row => row.id === state.baseline)
  const material = state?.materials.find(row => row.id === candidate?.materialId)
  if (!candidate || !material) throw new GraphProblem('missing', 'Adopt a project baseline first')
  const publication = latest?.baselineId === candidate.id ? latest : undefined
  const folder = `workbench-runs/${candidate.runId}/candidate/`
  const indexRef = registered(candidate.artifacts, folder + 'index.json')
  const index = candidateIndexSchema.parse(json(await store.verified(indexRef)))
  const chunksRef = registered(candidate.artifacts, index.sourceChunks ?? folder + 'chunks.json')
  const relationRef = publication?.relations ?? registered(candidate.artifacts, index.relationPath ?? folder + 'requirement_relations.json')
  const original = { path: material.original, sha256: material.originalSha256 }
  const markdown = { path: material.markdown, sha256: material.markdownSha256 }
  const [relationBytes, chunksBytes] = await Promise.all([store.verified(relationRef), store.verified(chunksRef),
    store.verified(original), store.verified(markdown)])
  const seed = relationSeedSchema.parse(json(relationBytes))
  const chunks = chunksSchema.parse(json(chunksBytes)).document_info
  const rootNames = seed.requirements.filter(row => row.source_relative_path == null).map(row => row.name)
  const projectName = safeName(chunks?.project_name || chunks?.title || (rootNames.length === 1 ? rootNames[0]! : ''))
  const document = material.label === project.materials?.version && project.materials.original
  const documentName = (document ? posix.parse(document.replaceAll('\\', '/')).name : chunks?.title || chunks?.name) || projectName
  const selected = requested && new Set(requested)
  if (requested?.some(id => !index.functions.some(item => item.id === id))) throw new GraphProblem('changed')
  const rows = await Promise.all(index.functions.map(async (item) => {
    if (!item.path.startsWith(folder)) throw new GraphProblem('invalid', 'Invalid original feature path')
    const directory = posix.dirname(item.path.slice(folder.length))
    directory.split('/').forEach(safeName)
    const source = registered(candidate.artifacts, item.path)
    const model = publication?.models.find(row => row.featureId === item.id)
    const feature: GraphFeature = { id: item.id, name: item.name, source: item.path, directory, aligned: !!model?.alignmentRunId,
      runId: model?.runId, revisionId: model?.editorRevisionId, models: [] }
    if (!model) return { feature: { ...feature, excluded: 'unpublished' as const }, source }
    if (source.sha256 !== item.contentSha256 || model.sourceSha256 !== source.sha256 ||
      model.relationSha256 !== featureRelationsHash(seed, item.name)) return { feature: { ...feature, excluded: 'changed' as const }, source }
    try {
      const input = await modelInputs(store, model)
      await store.verified(source)
      feature.models = input.files.filter(file => file.destination.endsWith('.dsl')).map(file => file.ref)
      if (selected && !selected.has(item.id)) feature.excluded = 'outside'
      return { feature, source, input }
    } catch (error) {
      return { feature: { ...feature, excluded: error instanceof GraphProblem || error instanceof z.ZodError ? 'validation' as const : 'changed' as const }, source }
    }
  }))
  for (const { feature } of rows) if (!feature.excluded && rows.some(row =>
    !row.feature.excluded && row.feature.directory.toLowerCase().startsWith(feature.directory.toLowerCase() + '/'))) {
    feature.excluded = 'ancestor'
  }
  const features = rows.map(row => row.feature)
  const included = rows.filter(row => !row.feature.excluded)
  const names = new Map<string, Set<string>>()
  const root = '$root'
  const key = (name: string) => name.trim().replaceAll('／', '/')
  const add = (name: string, id: string) => {
    const ids = names.get(key(name)) ?? new Set<string>()
    ids.add(id)
    names.set(key(name), ids)
  }
  features.forEach(feature => add(feature.name, feature.id))
  const issues = seed.consistency_issues.map(value => typeof value === 'string' ? value : JSON.stringify(value))
  for (const requirement of seed.requirements) {
    const feature = requirement.source_relative_path && features.find(item => item.source.slice(folder.length) === requirement.source_relative_path)
    const id = feature ? feature.id : requirement.source_relative_path == null ? root : undefined
    if (!id) continue
    add(requirement.name, id)
    if (Array.isArray(requirement.aliases)) for (const alias of requirement.aliases) if (typeof alias === 'string') add(alias, id)
  }
  const byId = new Map(features.map(feature => [feature.id, feature]))
  const external = new Map(seed.external_candidates.map(item => [item.id, item.name]))
  const toRelation = (value: unknown): GraphRelation | undefined => {
    const parsed = relation.safeParse(value)
    if (!parsed.success) {
      issues.push(`Invalid relation record: ${JSON.stringify(value)}`)
      return
    }
    const row = parsed.data
    const left = [...names.get(key(row.source)) ?? []], right = [...names.get(key(row.target)) ?? []]
    const [a] = left, [b] = right
    const source = a && byId.get(a) || undefined, target = b && byId.get(b) || undefined
    const citations = (row.evidence ?? []).flatMap(raw => {
      const parsed = evidence.safeParse(raw)
      if (!parsed.success) return []
      const { text, section_id: section, source_file: file } = parsed.data
      const ref = file && candidate.artifacts.find(item => item.path === file || item.path === folder + file)
      return [{ text, section, file: ref ? ref.path : markdown.path }]
    })
    const disposition = row.is_inferred === true ? 'inferred'
      : !['inclusion', 'dependency', 'conflict'].includes(row.relation_type) ? 'unsupported'
      : external.has(row.source) || external.has(row.target) || row.source.startsWith('external:') || row.target.startsWith('external:') ? 'external'
      : left.length !== 1 || right.length !== 1 || row.is_inferred !== false ? 'unresolved'
      : source?.excluded || target?.excluded ? 'outside' : !citations.length ? 'missing-evidence' : 'included'
    return { source: external.get(row.source) ?? row.source, target: external.get(row.target) ?? row.target, type: row.relation_type,
      subtype: row.subtype ?? undefined, sourceId: source?.id, targetId: target?.id, evidence: citations, disposition }
  }
  const relations = [...seed.relations, ...seed.resource_artifact_relations, ...seed.external_references]
    .map(toRelation).filter(row => row !== undefined)
  const fingerprint = sha256(JSON.stringify([binding.projectId, binding.revision, candidate.id, publication?.revision,
    relationRef, indexRef, original, markdown, chunksRef, rows.map(row => [row.feature, row.source, row.input?.checks])]))
  const preview: GraphPreview = { baselineId: candidate.id, materialVersion: material.label,
    publication: publication?.revision ?? 0, fingerprint, features, relations, issues, original: original.path, markdown: markdown.path }
  return { preview, included, projectName, documentName, relationRef, relationBytes, store }
}

export function belongsToGraph(run: Pick<ProjectBinding, 'workspaceId' | 'projectId' | 'root'> & { bindingRevision: number }, binding: ProjectBinding) {
  return run.projectId === binding.projectId && run.workspaceId === binding.workspaceId && run.root === binding.root && run.bindingRevision === binding.revision
}
