// @vitest-environment node
import { readFile } from 'node:fs/promises'
import { afterEach, expect, it, vi } from 'vitest'
import { ModelEditorConverter } from '../src/host/model-editor-converter.ts'
import { pythonCheck } from '../src/host/modeling-validation.ts'

vi.mock('../src/host/modeling-validation.ts', () => ({ pythonCheck: vi.fn() }))

const grammar = Buffer.from('registered grammar')
const signature = 'a'.repeat(64)
const action = '{pre_think: 0, post_think: 0, express: "limit(a, b), post_think: 7", type: "action"}'
const canonicalAction = '{pre_think: 0  post_think: 0  express: "limit(a, b), post_think: 7"  type: "action"}'
const model = (item: string) => `// requirement_ids: REQ-1
Statechart Drive {
  Start Initial;
  State Active {
    during_actions: [ ${item}, ${item} ]
  };
  Transition Enter { condition: "ready, set" from: Initial to: Active };
}`

function validationInputs() {
  const inputs: string[] = []
  vi.mocked(pythonCheck).mockImplementation(async (_python, args) => {
    inputs.push(await readFile(args.at(-1)!, 'utf8'))
    return signature
  })
  return inputs
}

afterEach(() => vi.resetAllMocks())

it('converts legacy comma-separated actions and returns DSL that can be saved with the registered grammar', async () => {
  const inputs = validationInputs()
  const text = model(action)
  const canonical = model(canonicalAction)
  const requests: { path: string; body: string }[] = []
  const request = vi.fn<typeof fetch>(async (url, options) => {
    const path = new URL(String(url)).pathname
    requests.push({ path, body: String(options?.body) })
    return new Response(path === '/dsl-to-rbg' ? JSON.stringify({ nodes: [], transitions: [] }) : text)
  })
  const converter = new ModelEditorConverter('http://127.0.0.1:8000', 'python', request)
  const draft = { text, changes: [] }
  const result = await converter.sync('Statechart', grammar, draft)
  expect(requests.map(item => item.path)).toEqual(['/dsl-to-rbg', '/rbg-to-dsl'])
  expect(requests[0]!.body).toBe(canonical)
  expect(result.text).toBe(canonical)
  expect(inputs).toEqual([canonical, canonical])
  expect(draft.text).toBe(text)
})

it('validates historical revisions without altering comments, quoted text or separators between actions and parameters', async () => {
  const inputs = validationInputs()
  const comments = '// example {pre_think: 0, post_think: 0, express: "x", type: "action"}\n'
  const escaped = String.raw`{pre_think: 2, /* keep, comment */ post_think: 3, express: "say \"hello, world\"", type: "action"}`
  const canonical = String.raw`{pre_think: 2  /* keep, comment */ post_think: 3  express: "say \"hello, world\""  type: "action"}`
  const params = '\nCall C { params: [{label: "speed" value: 2}, {label: "limit" value: 3}] };\n'
  const converter = new ModelEditorConverter('http://127.0.0.1:8000', 'python')
  await converter.validate('Statechart', grammar, comments + model(escaped).replace(/}$/, params + '}'))
  expect(inputs).toEqual([comments + model(canonical).replace(/}$/, params + '}')])
})

it('continues to reject lost requirement markers after normalizing legacy actions', async () => {
  validationInputs()
  const request = vi.fn<typeof fetch>(async url => new Response(new URL(String(url)).pathname === '/dsl-to-rbg'
    ? JSON.stringify({ nodes: [], transitions: [] }) : model(canonicalAction).replace('// requirement_ids: REQ-1\n', '')))
  const converter = new ModelEditorConverter('http://127.0.0.1:8000', 'python', request)
  await expect(converter.sync('Statechart', grammar, { text: model(action), changes: [] }))
    .rejects.toMatchObject({ code: 'converter-loss' })
})

it('leaves grammar errors and DSL for other model kinds to their validators', async () => {
  const inputs = validationInputs()
  const converter = new ModelEditorConverter('http://127.0.0.1:8000', 'python')
  for (const invalid of [action.replace('post_think: 0', 'post_think: missing'), action.replace('type:', 'unknown:'), action.replace('0,', '0,,')]) {
    await converter.validate('Statechart', grammar, model(invalid))
    expect(inputs.at(-1)).toBe(model(invalid))
  }
  await converter.validate('Environment', grammar, model(action))
  expect(inputs.at(-1)).toBe(model(action))
  vi.mocked(pythonCheck).mockRejectedValueOnce(new Error("Expected 'post_think'"))
  await expect(converter.validate('Statechart', grammar, 'Statechart broken {'))
    .rejects.toMatchObject({ code: 'validation', message: "Statechart textX: Expected 'post_think'" })
})
