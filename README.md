# 右侧栏工作台插件

接续开发请先阅读 [分阶段实施计划](docs/剩余任务分阶段实施计划.md)，按页面完成真实业务接入；代码线索和历史限制见 [Agent 交接文档](docs/Agent交接文档.md)。

每阶段须同时交付可操作页面、真实执行与可核验产物，并经人工审核通过后才能继续；测试适配器不能替代真实业务验收。

阶段 1–3 已获人工审核通过。2026-11-14 用户确认阶段 4 主功能「条目化文档」已完成。「测试009」V1 已正式采用，采用记录保留已知原文冲突。V2 比较和采用待验收。 [阶段 4 验收记录](docs/阶段验收/阶段04-P01-P02-P04.md)

独立的 DeepSeek Harness Web 插件。在右侧栏“开始”页提供“我的工作台”，通过原生 React 页面准备项目材料、运行条目化并审核候选版本。

兼容目标：DSH **0.2.1-rc.3**、Node **24.9.0 或更新版本**、pnpm **11.28.5**。当前开发依赖链接同级 `deepseek-harness` checkout；安装预构建 tarball 不需要插件源码、开发依赖或相邻 checkout。

## 安装预构建包

在已构建的 `E:\deepseek-harness` 中运行以下 PowerShell 命令。已安装 npm CLI 的用户可以将 `pnpm dsh` 替换为 `dsh`。

```powershell
Set-Location E:\deepseek-harness
node --version

# 仅在目标 profile 不存在时从 web 模板初始化，避免覆盖已安装插件或用户配置。
$workbenchHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }
$workbenchProfile = Join-Path $workbenchHome 'profiles\sidebar-workbench-dev'
if (-not (Test-Path -LiteralPath $workbenchProfile)) {
  pnpm dsh --profile sidebar-workbench-dev --from-default-profile web --dump-config
}

pnpm dsh plugin --profile sidebar-workbench-dev add E:/dsh-sidebar-workbench/dsh-plugin-sidebar-workbench-0.1.0.tgz
pnpm dsh --profile sidebar-workbench-dev --dump-config
pnpm dsh --profile sidebar-workbench-dev --port 3081
```

使用启动日志给出的本地链接打开应用。该链接可能包含本机访问令牌，请勿分享令牌。打开一个会话，展开右侧栏，点击“我的工作台”。若侧栏已有内容，先点击 tab 条的“新标签页”回到开始页。

`--from-default-profile` 会重置目标 profile，因此不要在后续启动命令中保留它。页面需要已选中的会话；不提供独立网页 URL。

## 开发与验证

目录布局：

```text
dsh-sidebar-workbench/
  src/index.ts                 Host 发现入口
  src/client/index.ts          注册与清理
  src/client/app/Workbench.tsx     工作台页面协调
  src/client/app/workbench-types.ts Slot 注入类型
  src/client/components/            tab 定义、标题、导航与流程入口
  src/client/features/project/          项目信息与材料初始化表单
  src/client/features/models/           模型选择与预览
  src/client/state/            数据投影、视图状态与草稿保护
  src/client/i18n/             typed locale 中英文文案
  src/client/styles/           工作台 CSS Modules
  cordis.patch.yml             profile 安装层
  tsdown.config.ts             独立 Host/Client 构建
  tests/                      组件、生命周期和产物测试
  scripts/browser-smoke.mjs    真实 Web 冒烟测试
```

首次准备时，先在相邻的 DSH checkout 按其 README 完成依赖安装与 `pnpm run build:artifacts`、`pnpm run build:check`。插件使用该 checkout 的已生成类型声明和共享 UI 组件。

```powershell
Set-Location E:\dsh-sidebar-workbench
pnpm install --frozen-lockfile
pnpm run build
pnpm run build:check
pnpm test
pnpm run test:artifact
pnpm pack
```

`pnpm pack` 打包 `lib/` 和插件配置。用户在目标 DSH profile 中自行下载并注册条目化技能。源码变更后请按上述顺序重建与检查，再打包新产物。Client 使用宿主的 React、JSX runtime 和 UI primitives。独立构建脚本实现当前 DSH 的模块 factory 协议。升级 DSH 后需要重新验证，`engines.dsh` 默认拒绝其他版本。

需要链接源码目录开发时，在 DSH checkout 运行：

```powershell
pnpm dsh plugin --profile sidebar-workbench-dev add E:/dsh-sidebar-workbench
```

然后在插件目录运行 `pnpm watch`。重建后重启开发 Host 并刷新网页。pnpm 可能提示 linked peer dependency；Cordis 的开发副本来自相邻 checkout，发布代码不携带自己的 Cordis 或 React 实例。

### 浏览器冒烟

自动化只使用独立 home/profile；会创建工作区和 Session、登记夹具材料并改变测试语言。不要指向日常使用的 profile。隔离初始化和本阶段现有环境见 [T01 验收报告](docs/阶段验收/阶段02-T01.md)。启动时使用项目指定的目录选择器 overlay：

```powershell
Set-Location E:\deepseek-harness
$env:DSH_HOME = '<独立测试 home 的绝对路径>'
pnpm dsh --profile sidebar-workbench-acceptance --patch apps/web/tests/pin-browse-picker.overlay.yml --port 3097 --no-open
```

在另一终端运行下列命令。`DSH_TEST_URL` 使用该次启动日志中的完整 URL；测试不调用模型。两个脚本顺序执行，输出分别放在新的独立目录，避免覆盖证据或并行改变语言。

```powershell
Set-Location E:\dsh-sidebar-workbench
$env:DSH_TEST_URL = '<启动日志中的本地 URL>'
$env:DSH_TEST_OUTPUT_DIR = '<本次冒烟证据的独立目录>'
pnpm run test:browser
$env:DSH_TEST_OUTPUT_DIR = '<本次生命周期证据的独立目录>'
pnpm run test:browser:lifecycle
Remove-Item Env:DSH_TEST_URL
Remove-Item Env:DSH_TEST_OUTPUT_DIR
```

脚本优先使用本机已安装的 Edge 或 Chrome。非标准安装位置可通过 `DSH_BROWSER_PATH` 指定可执行文件。脚本自行创建独立夹具工作区并导航空会话，不发送消息。`DSH_TEST_OUTPUT_DIR` 缺省为当前工作目录的 `artifacts/`；审核时使用独立目录保留结果。截图和 JSON 不进入 tarball。

## 页面行为与扩展

- 每个 pane 采用宿主默认的单页行为；分栏、浮动和关闭由宿主控制。插件不访问内部 dockkit 布局数据。
- `guide` 是入口数组；tab、正文和标题使用同一实现 id。业务入口通过 `ctx.sidebarRightTabs.register()` 注册，slot 使用 `ctx.slots.inject()` 等待宿主声明。
- 注册、字典和样式都随插件卸载释放。已保存布局中的工作台记录由宿主显示缺失实现提示；重装后可再次呈现。
- 添加业务功能时优先扩展本包组件和局部状态。跨重挂载状态需要 Slot store；涉及 Host 数据时再设计独立服务与 Remote API。

## 更新与卸载

更新前构建并验证新版本，再使用同一 `plugin add` 命令安装新 tarball，重启 Host 并刷新页面。更新前保留工作区 `.workbench/`、`workbench-runs/` 和 Host 存储备份。旧版本不保证识别新的条目化状态，不能把降级后缺少展示当作数据已删除。

```powershell
Set-Location E:\deepseek-harness
pnpm dsh plugin --profile sidebar-workbench-dev remove dsh-plugin-sidebar-workbench
```

停止并重新启动该 profile 后，开始页不再显示工作台。卸载不删除其他插件、会话或工作区。

更新 `DSH_TEST_URL` 为重启后的地址，再运行 `pnpm run test:browser -- --uninstalled`，可检查中英文开始页均没有工作台入口，也没有残留的插件样式。

## 模型体验

面板创建执行会话时使用「操作 · 材料版本 · 工作区」命名，例如「文档条目化 · V1 · 测试009」。调整和新版本分别使用「条目化调整」和「新版本条目化」作为操作名称。

在「运行记录」对已完成、失败或已取消的任务点击「删除记录」，再点击「确认删除」。Host 持久保存移除状态，候选、产物和执行会话继续可用。中断记录需先核对结果。新增的可选 `deletedAt` 字段兼容已有记录，早于此改动的插件版本无法读取已标记删除的记录。

真实条目化创建独立执行 Session，使用用户在 DSH 注册的 `requirement-itemizer`。面板任务正文套用 `docs/使用手册.pdf` 模板，技能正文、资源位置和调整意见写入 Session。Agent 使用 profile 的文件、Shell 和子 Agent 能力。执行 Session、源材料、候选与日志关联，关闭页面后 Host 继续执行作业。

## 工作台控件样式

工作台采用蓝白主色：蓝色主操作与选中导航、浅蓝内容背景、白色项目和流程卡片；暗色模式继续跟随宿主主题。三条流水线以编号步骤和连接线展示。控件复用宿主 Button、Input、Menu 与 SegmentedTabs，视觉覆盖限制在页面 CSS Modules 内，保留禁用行为与键盘操作。源码修改后执行 `pnpm run build` 和 `pnpm run build:check`，重启链接此目录的 Host 并刷新页面。

本次控件样式验证见 [样式验证记录](docs/控件样式验证记录.md)。

初始化表单支持逐字段错误定位；项目和运行状态使用辅助技术播报。非空修订草稿会启用浏览器离开提醒，草稿仍只保存在原有内存视图状态中；强制退出及不支持 beforeunload 的环境不能保证提醒。关闭侧边栏不会自动清空草稿。

## React 组件结构

`Workbench.tsx` 负责 Slot 数据接入、工作区视图选择和命令协调；各功能按 `components` 和 `features` 分组，数据和视图状态集中在 `state`。Slot 注入类型集中在 `app/workbench-types.ts`。逐文件职责、阅读顺序和修改位置见 [Client 代码导航](src/client/README.md)。

展示组件通过 props 接收数据，使用稳定回调与 `memo` 隔离无关草稿输入。产物列表和待授权运行只在对应页面中派生；草稿离开保护仅在草稿是否为空发生变化时更新。状态仍由原有 Slot store 和 WorkbenchData 持有，未改变状态字段、存储方式或执行授权。检查结果与人工核验步骤见 [React 结构优化记录](docs/React结构优化记录.md)。

## 阶段 3 项目准备

P00 支持真实 PDF/DOCX 与 Markdown 的基本结构检查、材料版本登记、SHA-256 资源快照、显式重新关联及部分绑定失败恢复。P01 显示真实项目与资源摘要；文件链接交给宿主预览。P00 不导入既有成果；条目化候选审核见阶段 4。完整范围、兼容说明和人工核验见[阶段 3 报告](docs/阶段验收/阶段03-P00.md)与[能力核验清单](docs/阶段验收/阶段03-能力核验清单.md)。

插件 config 支持正整数 `maxMaterialBytes`（默认 67108864）、`maxDocumentXmlBytes`（默认 16777216）和 `maxProjectScanEntries`（默认 100000）。超过限制会拒绝相关检查或初始化；配置错误在启动时报错。新增生产依赖安装后需重新构建、重启 Host 并刷新 Client。新清单包含可选 resources 字段，新版可读旧清单，旧版降级读取不保证兼容；不得自动改写已有空材料项目。

## 阶段 4 实施状态

阶段 4 已交付 P01 发起真实条目化、P02 查看和审核候选、P04 查看运行及产物。整体审核待补 V2 比较与采用证据。 [DSH 技能配置与验证](docs/阶段04-原始技能接入与验证交接.md)

真实任务使用 DSH 技能注册表。请在执行任务的 preset 中提供允许模型使用的 `requirement-itemizer`，以及原技能委派所需的 `requirement-chunk-segment`、`requirement-chunk-extract`。工作台在执行会话中按项目目录和 preset 读取技能正文及资源位置。

运行需要 profile 提供 Agent、Preset、Default Model、LLM、Tools、Skill、Subagents 和 WorkingDirectory 服务以及有效模型凭据。Windows `standard` preset 使用 `pwsh`，可通过 `shellToolName` 指定。原技能所需的 Python 和文档解析工具由实际执行环境提供。

原技能自行完成分块、拆分、目录组织、关系生成和校验，并可继续调用工具修正。Host 在 Agent 结束后导入实际产物，保留原始 chunks.json、Markdown 和关系文件，只另建面板读取索引与视图；不再重跑旧的严格分块提交校验。运行级 validation.json 仅报告产物导入情况，原技能校验见执行 Session 及原始报告，导入成功不代表业务或原技能校验全部通过。

审核报告保留原始产物中的问题和 `reviewHolds` 里的暂缓决定。经用户明确授权，可在 `candidateApprovals` 中登记项目 ID、候选 ID 和采用原因，允许该候选在产物检查通过后带着已记录的问题采用。比较结果会显示授权原因，采用时仍检查当前修订、影响清单及文件指纹。采用记录会保存授权原因。

材料、候选和采用分别保存；`.workbench/itemization/` 递增代次发布，`workbench-runs/<runId>/` 保留输入、报告和候选。候选不自动成为基线，采用前重新检查材料/产物指纹和当前影响清单。比较支持唯一原文编号、精确名称和显式一对一匹配，报告内容/关系变化及新增删除；拆分合并由人工确认未匹配项。整个候选原子采用，不混用多个候选的功能。最新状态损坏时明确失败，不自动回退旧基线。

插件 config 的 `itemization` 支持 `shellToolName`（默认 bash，Windows profile 配置 pwsh）、`subagentProvider`（spawn）、`maxSubagentDepth`（4）、`agentSkillAliases` 与 `reviewHolds`。`agentSkillAliases` 将原技能委派角色映射到 DSH 注册名。本机目标 profile 总时限为 3600000ms。旧配置中的 `originalSkillsDirectory`、`maxOutputBytes`、`maxCandidateSubmissions` 和 `maxSourceReadChars` 仅为兼容现有 profile 而接受。主技能不可用时任务在调用模型前失败，并提示在 DSH 中注册技能。

新增 run.operation 和候选索引中的可选读取路径，当前代码兼容读取既有记录，不改写历史 Session；旧构建降级读取新记录不作保证。更新后须重新构建插件、重启 Host 并刷新页面，不能只刷新浏览器。

受控模型和历史会话快照的适用范围见 [tests/expected/README.md](tests/expected/README.md)。后续接入和剩余工作见[阶段 4 执行记录](docs/阶段04-执行记录.md)。

## 阶段 5 功能建模至 DSL

在流程页打开功能列表，从已采用基线勾选一个或多个功能，点击「建模至 DSL」。Host 为每个功能创建独立运行和 DSH 执行会话，各自生成及校验 DSL。同一功能已有未结运行时不能重复启动。在运行详情切换功能、打开关联对话或单独取消一项任务。模型页可按需求 ID 查看原文、模型定位、断言及待对齐项。缺少页面或交互依据的功能显示 DialogMap 不适用。

执行 preset 需提供可用模型和可调用的 DSH 技能 `requirement-context-parse`、`requirement-environment`、`requirement-externalscenario`、`requirement-constraint`、`requirement-dialogmap` 和 `requirement-analysis-pipeline`。从技能提供方的本地资源获取 grammar 与校验脚本。按 DSH 的小写连字符规则注册原包，保留其资源目录。使用 `itemization.pythonExecutable` 指定已安装 textX 的 Python。

`itemization.modelingStageTimeoutMs` 默认 3600000 毫秒。建模从输入快照开始按阶段独立计时，阶段内的模型调用和校验共享该阶段的时限。每阶段只生成、校验一次，校验失败后记录问题并继续，不自动发送修正请求。四类 DSL 分别进行一次语法校验，跨文件引用和需求映射在统一验证阶段检查一次。条目化整次运行仍使用 `itemization.operationTimeoutMs`。

运行产物保存在 `workbench-runs/<runId>/`。Host 按项目串行发布，执行完成的运行在 `.workbench/modeling/` 追加模型及项目关系记录。校验失败也可完成发布；`validation.json` 的 `passed: false`、分阶段 `checks/*-artifacts-1.json` 和界面提示保留问题。无效的映射证据不计为覆盖，关系增量无效时保留该功能上次有效贡献，没有历史贡献时不增加关系。执行错误、取消、超时和项目身份、指纹或修订冲突仍停止运行。并行任务合并已发布的其他功能增量。若新增关系影响某项模型的输入，该模型标为过期。旧模型、失败产物和条目化种子保留可查。对齐及测试生成见后续阶段。升级后重建并重启相应 Host。若要回退，先备份 `sidebar_workbench` 存储及工作区成果，旧版本不会显示新增的建模记录。

`requirement_dsl_map.json` 的 `coverage[].artifacts` 保存需求在本次运行中的实际 DSL 定位。场景、状态机和对话图按声明名定位，Environment 按带需求标注的组件或交互定位。外部依赖和数据定义也可以关联模型。对于可测试需求，`status`、`assertions` 和 `uncovered_assertions` 逐项记录结果断言的核验情况，因此有模型定位的需求仍可能是 `partial` 或 `missing`。

## P05 模型编辑器

在「模型」页先选择子功能和需求，再按 Environment、ExternalScenario、Statechart、DialogMap 查看该需求关联的模型文件和元素。数字表示当前需求在该维度关联的文件数。可在子功能内切换历史运行，并查看原始版本或已保存修订的映射。「DSL 代码」使用 Monaco 编辑，
「Flow」显示 BAIC 四类模型画布。拖动只调整修订布局，模型内容通过 DSL 编辑。
Flow 工具栏可导出当前画布 JSON。保存修订后，使用「采用修订」校验并发布。

Monaco 由浏览器直连 BAIC 语言服务。默认端口为 Environment 3001、
ExternalScenario 3002、Statechart 3000、DialogMap 3004，地址均为
`ws://127.0.0.1`。可在 profile 的插件配置中覆盖对应地址，例如：

```yaml
- id: sidebar-workbench
  config:
    modelEditor:
      languageServiceUrls:
        Environment: wss://baic.example.org/lsp/environment
```

Flow 仍使用 Host 的 `modelEditor.converterBaseUrl` 转换 DSL，默认
`http://127.0.0.1:8000`。语言服务离线时可以继续编辑。

## 阶段 6 关系检查与对齐复验

在功能列表勾选一个功能，选择「检查关系」或「对齐复验」。模型页可针对当前模型或已保存修订填写修订要求，再运行复验。运行详情可打开关联执行会话、原文和复验产物。检查完关系后，查看已存在、可新增和待确认的条目，点击「合并已核实关系」才发布新关系。对齐通过时，先展开修改前后对比，再点击「采用通过复验的修订」。

对齐需要在执行 preset 中额外注册 `requirement-dsl-alignment` 及其四份 grammar。Host 核对其与阶段 5 生成技能的 grammar 指纹，使用 `itemization.pythonExecutable` 指定的 Python/textX 执行严格复验。Host 保存实际检查器和输入版本、原文证据、差异、覆盖结果及待办。模型页只对仍有效的已采用对齐版本显示「可生成测试」。基线或相关关系变化后，旧结果可从运行记录查看。

复验阻塞时，在运行详情点击「让 Agent 修复」。Host 为新运行保存两份复验报告 `alignment_result.json` 和 `alignment_report.md` 的只读副本。Host 对照报告绑定的需求快照，按稳定需求 ID 定位问题。能唯一定位的章节、行号和引用由 Host 修正，语义证据交给 Agent 逐条处理，缺少的模型按维度补建。运行详情提供局部修订差异和独立的「完整重建该功能」操作。语义修复使用 `workbench_repair_files` 写入本轮候选文件，工具返回可读路径和指纹。运行详情分别统计需求和 DSL 的实际改动，支持打开候选文件。严格复验通过后，可在详情选择「采用并生成测试用例」，由 Host 将该版本的输入快照交给测试批次。原有完整建模批次在采用后继续测试生成。

建模在发布步骤失败时，从该运行详情检查恢复条件。Host 核对已登记产物及输入指纹，在项目锁内比较本功能模型、相关关系和引用对象身份。其他功能独立推进时可合入最新发布。历史对象身份存在差异时，先核对登记值、提议值及出处，再明确选择是否沿用登记对象。成功恢复会创建关联运行并接回原批次的严格复验。

不同功能的 Agent 修复可同时运行，各自使用 DSH 的独立执行会话。在「运行记录」切换功能并打开对应会话。一个功能同一时间只执行一项修复。

## 阶段 7 完整建模与测试用例

在功能列表选择条目，点击「完整建模」，核对版本和运行范围后提交。批次进度及失败项重跑入口在功能列表。通过「运行记录」打开单项详情，核对通过的复验并点击「采用通过复验的修订」，对应功能随后进入测试队列。侧栏收起或切换会话后，可按批次和运行 ID 恢复查看。

在「测试用例」选择功能，可查看最近有效的测试、覆盖映射、未覆盖项、历史版本和 Excel。点击「重新生成测试」复用当前已采用且有效的对齐模型。运行目录中的 `testcase/` 保存工作簿、断言映射和校验依据。

测试执行需要在 DSH 执行 preset 中注册 `requirement-to-testcase` 与 `requirement-analysis-pipeline`，并保留各技能的正式脚本。`itemization.pythonExecutable` 指定同时安装 textX 和 `openpyxl` 的解释器。`itemization.modelingMaxConcurrency` 控制 Host 上阶段 7 的执行并发，默认为 1。配置或源码更新后重建插件并重启对应 Host。 [实施与验收记录](docs/阶段验收/阶段07-P03-P04-P06.md)

## 阶段 8 本地关系与 TTL 校验

从「图谱」按功能或关系类型查看本地关系和原文证据。选择功能，点击「预检转换范围」，核对纳入、排除及其原因后，点击「生成并校验 TTL」。当前发布且通过语法和统一校验的模型可纳入。已采用对齐状态单独显示。

执行 preset 需注册 `dsl-to-ttl` 并保留转换脚本及 grammar。`itemization.pythonExecutable` 指定已安装 `textX` 和 `rdflib` 的 Python。工作台在 `workbench-runs/<runId>/graph/` 保存 ABox、名称映射、校验报告和交付清单。通过校验后可下载 TTL，「更多 → 运行记录」可进入同一运行的详情。 [阶段 8 验收记录](docs/阶段验收/阶段08-P07.md)

## 阶段 9.1 追加上传与验证

在 DSH profile 的插件配置中用 `graphDbTargets` 登记 GraphDB 服务。在「图谱」打开当前发布的已验证 TTL，选择服务并从仓库列表选择目标。具备建库权限且配置了正式规则文件时，可选择「创建工作区同名库」，一次确认后由 Host 建库、装载规则并上传。图谱和运行记录显示目标与结果。上传结果待核实时使用「只读核对上传结果」。 [配置与验收记录](docs/阶段验收/阶段09-1-P07-P08.md)
