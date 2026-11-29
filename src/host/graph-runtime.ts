import { randomUUID } from 'node:crypto'
import { posix } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ItemizationConfig } from '../shared/itemization-api.ts'
import { graphReportSchema } from '../shared/graph-api.ts'
import { boundedFile, sha256, writeOwned } from './itemization-files.ts'
import { loadItemizationSkill } from './itemizer-runtime.ts'
import { pythonCheck } from './modeling-validation.ts'
import { confined } from './project-service.ts'

const skillFiles = ['dsl2ttl.py', 'discovery.py', 'models.py', 'normalize.py', 'parsers.py', 'uri_mapper.py',
  'grammar/dialogmap.tx', 'grammar/environment.tx', 'grammar/expression.tx', 'grammar/scenario.tx', 'grammar/statechart.tx']

// Execute the registered CLI, then independently verify the emitted RDF and the declared scope.
export const graphVerifier = String.raw`
import contextlib
import io
import json
import os
from pathlib import Path
import sys

network_attempts = []
def offline(event, args):
    if event.startswith("socket.") or event in ("subprocess.Popen", "os.system"):
        network_attempts.append(event)
        raise RuntimeError("Offline graph conversion blocked " + event)
sys.addaudithook(offline)

script, tree, output, name_map, doc_name, expectations = sys.argv[1:]
sys.path.insert(0, str(Path(script).parent))
import dsl2ttl
import textx
import rdflib
from rdflib import Graph, Literal, Namespace, RDF

input_data = json.loads(Path(expectations).read_text(encoding="utf-8"))
ro = Namespace("http://example.org/requirement-ontology#")
report = dict(passed=False, issues=[], warnings=[], triples=0, entities=0, relations=0, declaredRelations=0,
              networkAttempts=network_attempts, python=sys.version.split()[0], textx=textx.__version__, rdflib=rdflib.__version__)
issues, warnings = report["issues"], report["warnings"]
output_log = io.StringIO()
try:
    with contextlib.redirect_stdout(output_log), contextlib.redirect_stderr(output_log):
        discovered = dsl2ttl.discover_user_req_dirs(tree)
        paths = {os.path.relpath(path, tree).replace(os.sep, "/"): (name, path) for name, path, _ in discovered}
        expected = {feature["directory"]: feature for feature in input_data["features"]}
        if len(discovered) != len(expected) or paths.keys() != expected.keys():
            raise ValueError("Discovered feature directories differ from the confirmed scope")
        project = dsl2ttl.derive_project_key(tree)
        converter = dsl2ttl.DSL2TTL(project, doc_name)
        feature_uris = {}
        project_uri = ro[converter.emitter._sanitize_name(project)]
        for directory, feature in expected.items():
            name, path = paths[directory]
            found = dsl2ttl.discover_files(path)
            names = [os.path.relpath(file, path).replace(os.sep, "/") for files in found.values() for file in files]
            if sorted(names) != sorted(feature["files"]):
                raise ValueError("Unexpected model discovery: " + directory)
            label = converter._derive_func_name(name, path)
            feature_uris[feature["id"]] = ro[converter.emitter._sanitize_name(project) + "_" + converter.emitter._sanitize_name(label)]
        if len(set(feature_uris.values())) != len(feature_uris):
            raise ValueError("Multiple features resolve to the same ontology URI")
        class WorkbenchProcessor(dsl2ttl.DSLProcessor):
            def process_dialogmaps(self, texts):
                result = super().process_dialogmaps(texts)
                if not result or len(texts) != 1 or not result.get("entry"):
                    return result
                # An explicit synthetic Entry is emitted as a UIPage, but older
                # converters reference it by the raw UI alias in transitions.
                model = self.parser.parse_dialogmap(next(iter(texts.values())))
                entry = result["entry"]
                if not model.entry_name or entry["name"] != model.entry_name:
                    return result
                alias = self.uri.make_uri("UI", f"{model.name}-{model.entry_name}")
                if any(page["_uri"] == alias for page in result["pages"]):
                    return result
                for transition in result["redirects"]:
                    for key in ("redirectsFrom", "redirectsTo"):
                        if transition[key] == alias and alias != entry["_uri"]:
                            transition[key] = entry["_uri"]
                            warnings.append("Resolved explicit DialogMap entry endpoint: " + model.name)
                return result
        dsl2ttl.DSLProcessor = WorkbenchProcessor
        class ObservedConverter(dsl2ttl.DSL2TTL):
            def convert(self, *args, **kwargs):
                result = super().convert(*args, **kwargs)
                warnings.extend(self.processor.validation_warnings())
                return result
        dsl2ttl.DSL2TTL = ObservedConverter
        sys.argv = [script, "--input", tree, "--output", output, "--name-map", name_map, "--doc-name", doc_name, "--validate"]
        dsl2ttl.main()
    lines = output_log.getvalue().splitlines()
    issues.extend(line.strip() for line in lines if "[FAIL]" in line or "Traceback (most recent" in line)
    warnings.extend(line.strip() for line in lines if "[WARN]" in line and "数据实体/表达式校验问题" not in line)
    mapping = json.loads(Path(name_map).read_text(encoding="utf-8"))
    expected_mapping = dsl2ttl.build_name_map(tree, project, discovered)
    if mapping != expected_mapping:
        issues.append("Published name map differs from the discovered original paths")
    graph = Graph().parse(data=Path(output).read_text(encoding="utf-8"), format="turtle")
    report["triples"] = len(graph)
    type_nodes = set(graph.subjects(RDF.type, None))
    relation_nodes = set(graph.subjects(ro.relationSource, None)) | set(graph.subjects(ro.relationTarget, None))
    report["entities"] = len(type_nodes - relation_nodes)
    report["relations"] = len(relation_nodes)
    if set(graph.subjects(RDF.type, ro.SystemRequirement)) != set(feature_uris.values()) | {project_uri}:
        issues.append("Generated system requirements differ from the confirmed scope")
    kinds = {"Environment.dsl": ro.EnvironmentCompositionModel, "Statecharts": ro.StatechartModel,
             "ExternalScenarios": ro.ExternalInteractionScenarioModel, "DialogMaps": ro.DialogMapModel}
    for feature in expected.values():
        uri = feature_uris[feature["id"]]
        models = set(graph.subjects(ro.describesRequirement, uri))
        for folder, kind in kinds.items():
            count = sum(file.split("/")[0] == folder for file in feature["files"])
            if folder == "DialogMaps":
                count = min(count, 1)
            actual = sum((model, RDF.type, kind) in graph for model in models)
            if actual < count or (count == 0 and actual):
                issues.append("Missing or unexpected model output: " + feature["directory"] + "/" + folder)
    classes = {"inclusion": ro.InclusionRelation, "dependency": ro.DependencyRelation, "conflict": ro.ConflictRelation}
    wanted = {}
    for edge in input_data["relations"]:
        if edge["disposition"] in ("unresolved", "missing-evidence"):
            issues.append("Unresolved declared relation: " + edge["source"] + " → " + edge["target"])
        if edge["disposition"] != "included":
            continue
        key = (classes[edge["type"]], feature_uris.get(edge.get("sourceId"), project_uri),
               feature_uris.get(edge.get("targetId"), project_uri), edge.get("subtype", ""))
        wanted.setdefault(key, set()).update(row["text"] for row in edge["evidence"])
    actual = {}
    for subject in relation_nodes:
        sources, targets = set(graph.objects(subject, ro.relationSource)), set(graph.objects(subject, ro.relationTarget))
        flags, evidence = set(graph.objects(subject, ro.isInferred)), set(graph.objects(subject, ro.evidence))
        if not sources or not targets or not (sources | targets) <= type_nodes or len(flags) != 1 or not evidence:
            issues.append("Relation is missing valid endpoints, source flags or evidence: " + str(subject))
        for cls in classes.values():
            if (subject, RDF.type, cls) not in graph:
                continue
            if len(sources) != 1 or len(targets) != 1 or flags != {Literal(False)}:
                issues.append("Ambiguous declared relation: " + str(subject))
                continue
            subtypes = set(graph.objects(subject, ro.subtype))
            if len(subtypes) > 1:
                issues.append("Conflicting relation subtypes: " + str(subject))
            key = (cls, next(iter(sources)), next(iter(targets)), str(next(iter(subtypes), "")))
            if key in actual:
                issues.append("Duplicate declared relation: " + str(subject))
            actual[key] = {str(item) for item in evidence}
    report["declaredRelations"] = len(actual)
    if actual != wanted:
        for key in actual.keys() | wanted.keys():
            if actual.get(key) != wanted.get(key):
                issues.append("Declared relation or evidence mismatch: " + " → ".join(map(str, key)))
except (Exception, SystemExit) as error:
    issues.append(str(error))
if network_attempts:
    issues.append("The converter attempted a network or child-process operation")
report["passed"] = bool(report["triples"]) and not issues
print(json.dumps(report, ensure_ascii=False))
`

export interface GraphRuntime {
  prepare(input: { root: string; output: string }, signal: AbortSignal): Promise<string>
  convert(script: string, input: { root: string; tree: string; output: string; document: string }, signal: AbortSignal): Promise<ReturnType<typeof graphReportSchema.parse>>
}

export function createGraphRuntime(ctx: Context, config: ItemizationConfig, limit: number): GraphRuntime {
  return {
    async prepare({ root, output }, signal) {
      const preset = await ctx.agentPresets.resolve(config.executionPreset)
      const handle = await ctx.agents.create({ sessionId: brandString<SessionId>(randomUUID()),
        meta: { cwd: root, agentPreset: preset.id }, signal,
        setup: async agentCtx => { await ctx.agentPresets.mount(agentCtx, preset.id) } })
      try {
        const skill = await loadItemizationSkill(ctx, handle.agent, 'dsl-to-ttl', signal)
        if (skill.resourceBase?.kind !== 'directory') throw new Error('dsl-to-ttl requires local script resources')
        const source = skill.resourceBase.path
        const resources = await Promise.all(skillFiles.map(async file => {
          const bytes = await boundedFile(source, posix.join('scripts', file), limit)
          await writeOwned(root, `${output}/converter/${file}`, bytes)
          return { file, sha256: sha256(bytes) }
        }))
        await writeOwned(root, `${output}/execution.json`, JSON.stringify({
          skill: skill.name, provider: skill.provider, instructionsSha256: sha256(skill.content), resources,
          verifierSha256: sha256(graphVerifier),
        }) + '\n')
        return confined(root, `${output}/converter/dsl2ttl.py`)
      } finally {
        await handle.dispose()
      }
    },
    async convert(script, { root, tree, output, document }, signal) {
      const path = (file: string) => confined(root, `${output}/${file}`, true)
      const [cwd, ttl, map, expected] = await Promise.all([confined(root, output),
        path('project.abox.ttl'), path('name-map.json'), path('inputs.json')])
      const result = await pythonCheck(config.pythonExecutable, ['-c', graphVerifier, script, tree, ttl, map, document, expected], cwd, signal)
      return graphReportSchema.parse(JSON.parse(result))
    },
  }
}
