/** P03/P06 browser verification using a copy of an adopted real itemization baseline. */
import { strict as assert } from 'node:assert'
import { createHash, randomUUID } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { dismissStartup, launchBrowser, rpc, setLanguage } from './browser-harness.mjs'

const { DSH_TEST_URL: url, DSH_TEST_OUTPUT_DIR, DSH_MODEL_SOURCE, DSH_STAGE07_START } = process.env
assert.ok(url && DSH_TEST_OUTPUT_DIR && DSH_MODEL_SOURCE)
const output = resolve(DSH_TEST_OUTPUT_DIR)
await mkdir(output, { recursive: true })
const root = await mkdtemp(resolve(output, 'stage07-workspace-'))
const source = resolve(DSH_MODEL_SOURCE)
const read = async path => JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''))
const hash = async path => createHash('sha256').update(await readFile(path)).digest('hex')
const manifest = await read(resolve(source, '.workbench/project.json'))
const versions = (await readdir(resolve(source, '.workbench/itemization'))).filter(name => /^\d{12}\.json$/.test(name)).sort()
const state = await read(resolve(source, '.workbench/itemization', versions.at(-1)))
const candidate = state.candidates.find(item => item.id === state.baseline)
assert.ok(candidate && state.adoption?.candidateId === state.baseline)
const projectId = randomUUID()
const materialHashes = new Map()
await cp(resolve(source, '.workbench/itemization'), resolve(root, '.workbench/itemization'), { recursive: true })
await cp(resolve(source, 'workbench-runs', candidate.runId), resolve(root, 'workbench-runs', candidate.runId), { recursive: true })
await writeFile(resolve(root, '.workbench/project.json'), JSON.stringify({ ...manifest, projectId }))
for (const version of versions) {
  const path = resolve(root, '.workbench/itemization', version)
  await writeFile(path, JSON.stringify({ ...await read(path), projectId }))
}
for (const file of new Set([manifest.materials.original, manifest.materials.markdown, ...state.materials.flatMap(item => [item.original, item.markdown])])) {
  const dest = resolve(root, file)
  materialHashes.set(file, await hash(resolve(source, file)))
  await mkdir(dirname(dest), { recursive: true })
  await cp(resolve(source, file), dest)
}
for (const artifact of candidate.artifacts) assert.equal(await hash(resolve(root, artifact.path)), artifact.sha256)

const browser = await launchBrowser()
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } })
page.setDefaultTimeout(20_000)
const report = { root, projectId, baselineId: candidate.id, origin: new URL(url).origin, errors: [] }
const save = () => writeFile(resolve(output, 'stage07-browser.json'), JSON.stringify(report, null, 2) + '\n')
page.on('pageerror', error => report.errors.push(error.message))
try {
  await page.goto(url)
  await dismissStartup(page)
  await setLanguage(page, '中文')
  const { workspace } = await rpc(page, 'workspace/create', { path: root })
  await page.getByRole('button', { name: '选择工作区', exact: true }).click()
  const [created] = await Promise.all([
    page.waitForResponse(response => response.url().includes('/api/session/create') && response.status() === 200),
    page.getByRole('menuitem', { name: workspace.title, exact: true }).click(),
  ])
  const scope = { workspaceId: workspace.workspaceId, sessionId: (await created.json()).result.value.sessionId }
  report.scope = scope
  assert.equal((await rpc(page, 'workbench/command', { ...scope, action: 'initialize', materials: manifest.materials })).ok, true)
  const request = action => rpc(page, 'workbench/modeling', { ...scope, ...action })
  const inspection = await request({ action: 'inspect' })
  assert.ok(inspection.available && inspection.modelingMaxConcurrency)
  assert.equal(inspection.baseline.id, candidate.id)
  const open = page.getByRole('button', { name: '打开右侧边栏', exact: true })
  if (await open.isVisible()) await open.click()
  await page.getByRole('button', { name: /^需求建模工作台 材料/ }).click()
  const workbench = page.getByRole('region', { name: '需求建模工作台' })
  await workbench.getByRole('tab', { name: '测试', exact: true }).click()
  await workbench.getByText('生成测试需要已采用且仍有效的对齐结果').waitFor()
  assert.equal(await workbench.getByRole('button', { name: '重新生成测试', exact: true }).isDisabled(), true)
  await page.screenshot({ path: resolve(output, 'p06-desktop.png') })
  await workbench.getByRole('tab', { name: '流程', exact: true }).click()
  await workbench.getByRole('button', { name: /功能.*批量|功能列表/ }).click()
  const panel = workbench.getByRole('region', { name: '建模至 DSL' })
  for (const name of ['轮端扭矩限制', '转毂模式']) await panel.getByRole('button', { name, exact: true }).click()
  await panel.getByRole('button', { name: '完整建模', exact: true }).press('Enter')
  const preview = panel.getByRole('region', { name: '确认运行范围' })
  await preview.getByText(`并发上限 ${inspection.modelingMaxConcurrency}`, { exact: false }).waitFor()
  assert.equal(await preview.getByText(/可运行/).count(), 2)
  await page.screenshot({ path: resolve(output, 'p03-preview.png') })
  if (DSH_STAGE07_START === '1') {
    await preview.getByRole('button', { name: '提交批次', exact: true }).click()
    await panel.getByRole('heading', { name: '建模队列', exact: true }).waitFor()
    report.batch = (await request({ action: 'inspect' })).batches[0]
    assert.equal(report.batch.items.length, 2)
  }
  await setLanguage(page, 'English')
  await page.setViewportSize({ width: 390, height: 844 })
  const english = page.getByRole('region', { name: 'Requirements workbench' })
  await english.getByRole('tab', { name: 'Tests', exact: true }).click()
  await english.getByText('Generating tests requires a current, adopted alignment result').waitFor()
  const size = await english.getByRole('region', { name: 'Tests' }).evaluate(element => ({ width: element.clientWidth, scroll: element.scrollWidth }))
  assert.ok(size.scroll <= size.width + 2, JSON.stringify(size))
  report.narrow = size
  await page.screenshot({ path: resolve(output, 'p06-narrow.png') })
  for (const [file, digest] of materialHashes) assert.equal(await hash(resolve(source, file)), digest)
  assert.deepEqual(report.errors, [])
  report.passed = true
} finally {
  await save()
  await browser.close()
}
