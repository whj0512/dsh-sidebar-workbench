import { spawn } from 'node:child_process'
import { isAbsolute } from 'node:path'
import { z } from 'zod'
import { repositoryIdSchema } from '../shared/graph-api.ts'
import { GraphProblem } from './graph-input.ts'
import { boundedFile, sha256 } from './itemization-files.ts'

const digest = z.string().regex(/^[a-f0-9]{64}$/)
const endpoint = z.object({
  address: z.url().refine(value => {
    const url = new URL(value)
    return !url.username && !url.password && !url.search && !url.hash &&
      (url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)))
  }),
  authorizationRef: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).optional(),
  shapesDigest: digest,
  ontologyDigest: digest,
  rulesDirectory: z.string().refine(isAbsolute).optional(),
})
export const graphDbConfigSchema = endpoint.extend({ repository: repositoryIdSchema }).strict()
export const graphDbTargetsSchema = z.array(endpoint.extend({
  id: z.string().regex(/^[a-zA-Z0-9_-]+$/),
  label: z.string().min(1),
}).strict()).refine(targets => new Set(targets.map(target => target.id)).size === targets.length, 'Duplicate GraphDB service ID')
type Config = z.infer<typeof endpoint> & { repository?: string }

export const shapesContext = 'urn:dsh-workbench:rules:shacl'
export const ontologyContext = 'urn:dsh-workbench:rules:tbox'

const inspectRdf = String.raw`
import hashlib, json, sys

def offline(event, args):
    if event.startswith("socket.") or event in ("subprocess.Popen", "os.system"):
        raise RuntimeError("Offline RDF inspection")
sys.addaudithook(offline)
from rdflib import Graph, RDF, XSD
from rdflib.compare import to_canonical_graph
from rdflib.namespace import SH

document, mode = json.load(sys.stdin)
graph = Graph().parse(data=document, format="turtle", publicID="urn:dsh-workbench:rdf:")
if mode == "report":
    roots = list(graph.subjects(RDF.type, SH.ValidationReport))
    if len(roots) != 1:
        raise ValueError("Missing or ambiguous SHACL report")
    root = roots[0]
    values = list(graph.objects(root, SH.conforms))
    if len(values) != 1 or values[0].datatype != XSD.boolean or not isinstance(values[0].toPython(), bool):
        raise ValueError("Missing SHACL conformance")
    results = set(graph.objects(root, SH.result))
    if values[0].toPython() and results:
        raise ValueError("Conflicting SHACL report")
    print(json.dumps(dict(conforms=values[0].toPython(), violations=len(results))))
else:
    terms = sorted(" ".join(term.n3() for term in triple) for triple in to_canonical_graph(graph))
    print(json.dumps(dict(digest=hashlib.sha256("\n".join(terms).encode()).hexdigest(),
                          triples=len(graph))))
`

const rdfSummary = z.object({ digest, triples: z.number().int().nonnegative() })
const shaclSummary = z.object({ conforms: z.boolean(), violations: z.number().int().nonnegative() })
const repositoriesSchema = z.array(z.object({
  id: z.string(), readable: z.boolean(), writable: z.boolean(),
}))
const repositorySchema = z.object({ id: z.string(), params: z.record(z.string(), z.object({ value: z.unknown() })) })

export class GraphRepositoryConflict extends GraphProblem {
  constructor() { super('changed', 'Repository already exists. Refresh the list and select a repository.') }
}

export class GraphDb {
  readonly address: string
  constructor(readonly config: Config, private readonly python: string, private readonly limit: number,
    private readonly resolve: (ref: string) => Promise<string | undefined>) {
    this.address = new URL(config.address).href.replace(/\/+$/, '')
  }

  targetDigest(repository: string) {
    return sha256(JSON.stringify([this.address, repository, this.config.shapesDigest,
      this.config.ontologyDigest, this.config.authorizationRef]))
  }

  permits(repository: string) { return !this.config.repository || this.config.repository === repository }

  private async request(path: string, signal: AbortSignal, options: RequestInit = {}, dispatch?: () => Promise<void>) {
    const headers = new Headers(options.headers)
    if (this.config.authorizationRef) {
      const value = await this.resolve(this.config.authorizationRef)
      if (!value || !/^(Basic|Bearer|GDB) [\x21-\x7e]+$/i.test(value)) {
        throw new GraphProblem('unavailable', 'GraphDB credential is unavailable')
      }
      headers.set('Authorization', value)
    }
    await dispatch?.()
    return fetch(this.address + path, { ...options, headers, signal, redirect: 'error' })
      .catch(() => { throw new GraphProblem('unavailable', 'GraphDB connection failed or timed out') })
  }

  private async content(response: Response) {
    if (!response.ok) {
      await response.body?.cancel()
      throw new GraphProblem('unavailable', 'GraphDB HTTP ' + response.status)
    }
    if (!response.body) return Buffer.alloc(0)
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let length = 0
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) return Buffer.concat(chunks)
        length += value.length
        if (length > this.limit) throw new GraphProblem('invalid', 'GraphDB response exceeds size limit')
        chunks.push(value)
      }
    } finally {
      await reader.cancel().catch(() => {})
    }
  }

  private rdf(bytes: Buffer, mode: 'graph' | 'report', signal: AbortSignal): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const invalid = () => new GraphProblem('invalid', 'GraphDB RDF inspection failed')
      const child = spawn(this.python, ['-B', '-X', 'utf8', '-c', inspectRdf], { signal, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
      let output = ''
      child.stdout.setEncoding('utf8').on('data', chunk => {
        output += chunk
        if (output.length > 16_384) child.kill()
      })
      child.on('error', () => reject(invalid()))
      child.stdin.on('error', () => reject(invalid()))
      child.once('close', code => {
        if (code !== 0) return reject(invalid())
        try { resolve(JSON.parse(output)) } catch { reject(invalid()) }
      })
      child.stdin.end(JSON.stringify([bytes.toString('utf8'), mode]))
    })
  }

  async summarize(bytes: Buffer, signal: AbortSignal) {
    return rdfSummary.parse(await this.rdf(bytes, 'graph', signal))
  }

  private repositoryPath(repository: string) {
    return '/repositories/' + encodeURIComponent(repositoryIdSchema.parse(repository))
  }

  private statements(repository: string, graph: string) {
    return this.repositoryPath(repository) + '/statements?' + new URLSearchParams({ context: '<' + graph + '>', infer: 'false' })
  }

  private async json(response: Response): Promise<unknown> {
    const content = await this.content(response)
    try { return JSON.parse(content.toString('utf8')) } catch {
      throw new GraphProblem('invalid', 'Invalid GraphDB response')
    }
  }

  async repositories(signal: AbortSignal) {
    const list = repositoriesSchema.safeParse(await this.json(await this.request('/rest/repositories', signal, {
      headers: { Accept: 'application/json' },
    })))
    if (!list.success) throw new GraphProblem('invalid', 'Invalid GraphDB repository list')
    return list.data.filter(row => repositoryIdSchema.safeParse(row.id).success)
  }

  async repository(repository: string, signal: AbortSignal) {
    const response = await this.request('/rest' + this.repositoryPath(repository), signal, { headers: { Accept: 'application/json' } })
    if (response.status === 404) {
      await response.body?.cancel()
      return undefined
    }
    const info = repositorySchema.safeParse(await this.json(response))
    const ruleset = info.success ? info.data.params.ruleset?.value : undefined
    const readOnly = info.success ? String(info.data.params.readOnly?.value) : undefined
    if (!info.success || info.data.id !== repository || typeof ruleset !== 'string' || !ruleset || !['true', 'false'].includes(readOnly ?? '')) {
      throw new GraphProblem('invalid', 'Invalid GraphDB repository configuration')
    }
    return { ruleset, readOnly: readOnly === 'true' }
  }

  async read(repository: string, graph: string, signal: AbortSignal) {
    return this.content(await this.request(this.statements(repository, graph), signal, { headers: { Accept: 'text/turtle' } }))
  }

  private async verifyRules(shapes: Buffer, ontology: Buffer, signal: AbortSignal) {
    const [shapeSummary, ontologySummary] = await Promise.all([this.summarize(shapes, signal), this.summarize(ontology, signal)])
    if (!shapeSummary.triples || !ontologySummary.triples) {
      throw new GraphProblem('unavailable', 'Repository needs TBox and SHACL rules before uploading')
    }
    if (!shapeSummary.triples || !ontologySummary.triples || shapeSummary.digest !== this.config.shapesDigest ||
      ontologySummary.digest !== this.config.ontologyDigest) {
      throw new GraphProblem('changed', 'GraphDB TBox or SHACL rules differ from the configured fingerprints')
    }
  }

  async ready(repository: string, signal: AbortSignal) {
    const info = await this.repository(repository, signal)
    if (!info || info.readOnly) throw new GraphProblem('unavailable', 'GraphDB repository is missing or read-only')
    const [shapes, ontology] = await Promise.all([
      this.read(repository, shapesContext, signal),
      this.read(repository, ontologyContext, signal),
    ])
    await this.verifyRules(shapes, ontology, signal)
    return { shapes, ruleset: info.ruleset }
  }

  async localRules(signal: AbortSignal) {
    const directory = this.config.rulesDirectory
    if (!directory || this.config.repository) throw new GraphProblem('permission', 'Repository creation is unavailable for this service')
    const [shapes, ontology] = await Promise.all([
      boundedFile(directory, 'requirement-shapes.ttl', this.limit),
      boundedFile(directory, 'requirement-ontology.ttl', this.limit),
    ]).catch(() => { throw new GraphProblem('unavailable', 'GraphDB rule files are unavailable') })
    await this.verifyRules(shapes, ontology, signal)
    return { shapes, ontology }
  }

  async create(repository: string, signal: AbortSignal, dispatch: () => Promise<void>) {
    if (await this.repository(repository, signal)) throw new GraphRepositoryConflict()
    const name = JSON.stringify(repositoryIdSchema.parse(repository))
    const config = `
@prefix rep: <http://www.openrdf.org/config/repository#>.
@prefix sr: <http://www.openrdf.org/config/repository/sail#>.
@prefix sail: <http://www.openrdf.org/config/sail#>.
@prefix gdb: <http://www.ontotext.com/config/graphdb#>.
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#>.
[] a rep:Repository ; rep:repositoryID ${name} ; rdfs:label ${name} ;
   rep:repositoryImpl [ rep:repositoryType "graphdb:SailRepository" ;
     sr:sailImpl [ sail:sailType "graphdb:Sail" ; gdb:ruleset "empty" ; gdb:enable-context-index "true" ] ] .
`
    // The RDF4J creation endpoint accepts Unicode IDs and rejects an occupied ID.
    const response = await this.request(this.repositoryPath(repository), signal, {
      method: 'PUT', headers: { 'Content-Type': 'text/turtle; charset=utf-8' }, body: config,
    }, dispatch)
    void response.body?.cancel().catch(() => {})
    return response.status
  }

  async seed(repository: string, rules: Awaited<ReturnType<GraphDb['localRules']>>, signal: AbortSignal,
    check: () => Promise<void>) {
    for (const [context, bytes] of [[ontologyContext, rules.ontology], [shapesContext, rules.shapes]] as const) {
      const observed = await this.summarize(await this.read(repository, context, signal), signal)
      const expected = await this.summarize(bytes, signal)
      if (observed.digest === expected.digest) continue
      if (observed.triples) throw new GraphProblem('changed', 'Repository rule graph already contains different rules')
      const status = await this.append(repository, context, bytes, signal, check)
      if (status < 200 || status >= 300) throw new GraphProblem('unavailable', 'Could not initialize GraphDB rules (HTTP ' + status + ')')
    }
  }

  async append(repository: string, graph: string, ttl: Buffer, signal: AbortSignal, dispatch: () => Promise<void>) {
    const response = await this.request(this.statements(repository, graph), signal, {
      method: 'POST', headers: { 'Content-Type': 'text/turtle; charset=utf-8' }, body: new Uint8Array(ttl),
    }, dispatch)
    void response.body?.cancel().catch(() => {})
    return response.status
  }

  async validate(repository: string, shapes: Buffer, signal: AbortSignal) {
    const response = await this.request('/rest' + this.repositoryPath(repository) + '/validate/text', signal, {
      method: 'POST', body: new Uint8Array(shapes), headers: { Accept: 'text/turtle', 'Content-Type': 'text/turtle; charset=utf-8' },
    })
    const bytes = await this.content(response)
    return { bytes, ...shaclSummary.parse(await this.rdf(bytes, 'report', signal)) }
  }
}
