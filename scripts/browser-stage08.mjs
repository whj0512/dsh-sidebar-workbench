/** S07 verification in a fresh DSH profile using a copy of a real published workspace. */
import { strict as assert } from 'node:assert'
import { createHash, randomUUID } from 'node:crypto'
import { cp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { dismissStartup, launchBrowser, rpc, setLanguage } from './browser-harness.mjs'

const { DSH_TEST_URL: url, DSH_TEST_OUTPUT_DIR, DSH_MODEL_SOURCE } = process.env
assert.ok(url && DSH_TEST_OUTPUT_DIR && DSH_MODEL_SOURCE)
const output = resolve(DSH_TEST_OUTPUT_DIR)
await mkdir(output, { recursive: true })
const root = resolve(output, 'workspace-' + randomUUID().slice(0, 8))
await cp(resolve(DSH_MODEL_SOURCE), root, { recursive: true, errorOnExist: true, force: false })
const read = async path => JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''))
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const projectId = randomUUID()
const projectPath = resolve(root, '.workbench/project.json')
const manifest = await read(projectPath)
await writeFile(projectPath, JSON.stringify({ ...manifest, projectId }))
for (const name of ['itemization', 'modeling']) {
  const directory = resolve(root, '.workbench', name)
  for (const file of (await readdir(directory)).filter(file => /^\d{12}\.json$/.test(file))) {
    const path = resolve(directory, file)
    await writeFile(path, JSON.stringify({ ...await read(path), projectId }))
  }
}

const browser = await launchBrowser()
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } })
page.setDefaultTimeout(20_000)
const report = { root, projectId, errors: [], nonHostRequests: [] }
page.on('pageerror', error => report.errors.push(error.message))
const origin = new URL(url).origin
const external = address => {
  const target = new URL(address)
  if ((target.protocol === 'https:' || target.protocol === 'http:' || target.protocol === 'ws:' || target.protocol === 'wss:') &&
    target.host !== new URL(origin).host) report.nonHostRequests.push(target.origin)
}
page.on('request', request => external(request.url()))
page.on('websocket', socket => external(socket.url()))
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
  assert.ok((await rpc(page, 'workbench/command', { ...scope, action: 'initialize', materials: manifest.materials })).ok)
  const graph = action => rpc(page, 'workbench/graph', { ...scope, ...action })
  const state = await graph({ action: 'inspect' })
  assert.equal(state.ok, true, JSON.stringify(state))
  assert.equal(state.available, true)
  report.preflight = {
    publication: state.preview.publication,
    features: state.preview.features.map(({ name, aligned, excluded }) => ({ name, aligned, excluded })),
  }
  assert.ok(report.preflight.features.some(feature => !feature.excluded))
  const open = page.getByRole('button', { name: '打开右侧边栏', exact: true })
  if (await open.isVisible()) await open.click()
  await page.getByRole('button', { name: /^需求建模工作台 材料/ }).click()
  const workbench = page.getByRole('region', { name: '需求建模工作台' })
  await workbench.getByRole('tab', { name: '图谱', exact: true }).click()
  const panel = workbench.getByRole('region', { name: '图谱', exact: true })
  await panel.getByRole('combobox').first().selectOption({ label: '轮端扭矩限制' })
  const firstRelation = panel.locator('summary').filter({ hasText: /包含|inclusion/ }).first()
  await firstRelation.click()
  await panel.getByRole('button', { name: '打开原始文档', exact: true }).first().click()
  await page.getByRole('tab', { name: /original\.pdf/ }).waitFor()
  const workbenchTab = page.getByRole('tab', { name: /^需求建模工作台 / })
  await workbenchTab.click()
  if (!await panel.getByRole('button', { name: '打开原始文档', exact: true }).first().isVisible()) await firstRelation.click()
  const relationCard = firstRelation.locator('xpath=..')
  await relationCard.locator('summary').filter({ hasText: /^轮端扭矩限制$/ }).click()
  await relationCard.getByRole('button', { name: 'Environment.dsl', exact: true }).click()
  await page.getByRole('tab', { name: /Environment\.dsl/ }).waitFor()
  await workbenchTab.click()
  report.sourceAndModelPreviews = true
  await panel.getByRole('combobox').first().selectOption('')
  await panel.getByRole('button', { name: '预检转换范围', exact: true }).press('Enter')
  const confirmation = panel.getByRole('region', { name: '确认 TTL 范围' })
  await confirmation.waitFor()
  await page.screenshot({ path: resolve(output, 'p07-preview.png') })
  await confirmation.getByRole('button', { name: '生成并校验 TTL' }).press('Enter')
  const deadline = Date.now() + 60_000
  let run
  do {
    const history = await graph({ action: 'history' })
    run = history.runs[0]
    if (run && ['succeeded', 'failed', 'cancelled', 'interrupted'].includes(run.state)) break
    await new Promise(resolve => setTimeout(resolve, 350))
  } while (Date.now() < deadline)
  assert.ok(run, 'No TTL run was persisted')
  report.run = await graph({ action: 'detail', runId: run.id })
  assert.equal(run.state, 'succeeded', JSON.stringify(report.run))
  assert.equal(report.run.run.current, true)
  assert.deepEqual(report.run.report.networkAttempts, [])
  assert.ok(report.run.report.triples > 0)
  const downloadButton = panel.getByRole('button', { name: '下载 TTL', exact: true })
  await downloadButton.waitFor()
  const [download] = await Promise.all([page.waitForEvent('download'), downloadButton.click()])
  const bytes = await readFile(await download.path())
  const ttl = report.run.manifest.artifacts.find(file => file.path.endsWith('.ttl'))
  assert.equal(digest(bytes), ttl.sha256)
  assert.equal(digest(await readFile(resolve(root, ttl.path))), ttl.sha256)
  await page.screenshot({ path: resolve(output, 'p07-result.png') })
  await page.reload()
  await dismissStartup(page)
  await workbench.getByRole('tab', { name: '图谱', exact: true }).click()
  await downloadButton.waitFor()
  await workbench.getByRole('button', { name: '更多', exact: true }).click()
  await page.getByRole('menuitem', { name: '运行记录', exact: true }).click()
  await workbench.getByRole('button', { name: new RegExp('^' + run.id.slice(0, 8)) }).click()
  await workbench.getByRole('region', { name: 'TTL 运行详情' }).getByText(run.id, { exact: false }).waitFor()
  await setLanguage(page, 'English')
  await page.setViewportSize({ width: 390, height: 844 })
  await page.getByRole('region', { name: 'Requirements workbench' }).getByRole('button', { name: 'Graph', exact: true }).click()
  const narrow = page.getByRole('region', { name: 'Graph', exact: true })
  await narrow.getByRole('button', { name: 'Download TTL' }).waitFor()
  await narrow.getByRole('heading', { name: 'Local project relations', exact: true }).waitFor()
  await narrow.getByRole('button', { name: 'Preview conversion scope', exact: true }).scrollIntoViewIfNeeded()
  report.narrow = await narrow.evaluate(element => ({ width: element.clientWidth, scroll: element.scrollWidth }))
  assert.ok(report.narrow.scroll <= report.narrow.width + 2, JSON.stringify(report.narrow))
  await page.screenshot({ path: resolve(output, 'p07-narrow.png') })
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.waitForFunction(() => document.body.hasAttribute('data-ds-dark-theme'))
  report.darkTheme = true
  await page.screenshot({ path: resolve(output, 'p07-dark.png') })
  assert.deepEqual(report.errors, [])
  assert.deepEqual(report.nonHostRequests, [])
  report.title = await page.title()
  report.passed = true
} catch (error) {
  report.visible = (await page.locator('body').ariaSnapshot()).slice(0, 12000)
  await page.screenshot({ path: resolve(output, 'p07-failure.png') })
  throw error
} finally {
  await writeFile(resolve(output, 'browser.json'), JSON.stringify(report, null, 2) + '\n')
  await browser.close()
}
