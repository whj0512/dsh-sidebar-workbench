# 工作区双项目架构认知总结（Gemini.md）

> 形成日期：2026-11-29｜覆盖范围：`E:\deepseek-harness`（宿主平台）与 `E:\dsh-sidebar-workbench`（独立右侧栏业务插件）

---

## 1. 工作区总览与双项目关系

当前工作区包含两个紧密耦合但仓库独立的项目：

| 维度 | `deepseek-harness`（宿主） | `dsh-sidebar-workbench`（插件） |
| --- | --- | --- |
| 仓库定位 | 开源全插件化 Agent Harness 平台（`@deepseek-ai/dsh-root`） | 独立的 DSH Web 右侧栏需求建模工作台插件（`dsh-plugin-sidebar-workbench`） |
| 当前版本与运行时 | `0.2.1-rc.3` · Node `>=24.9.0` · `pnpm@11.28.5` · 全仓 ESM | `0.1.0` · `engines.dsh: "0.2.1-rc.3"` · Node `>=24.9.0` · `pnpm@11.28.5` |
| 规模概览 | 386 个 workspace 包（含 52 个包组共 363 个 `@deepseek-ai/dsh-*` 包、9 个 vendor 包、5 个 apps、原生 addon、Python SDK 等） | 单包双端（Host + Client + 2 个懒加载前端 chunk），含 25 个 Host 模块、10 个 Shared 协议模块、73 个 Client TS/TSX 模块 |
| 协作与依赖边界 | 提供 Cordis 运行时、Agent/Session/Skill/Subagent 能力、Typert Remote 网关、Workspace、StorageDomain 与 Web Client Slot/Primitives 公共 API | 开发态通过 `link:../deepseek-harness/...` 链接相邻宿主 checkout 获取类型与开发依赖；发布态打包为预构建 `.tgz`，不携带自有 React/Cordis 实例，不修改宿主内部实现 |

### 1.1 双项目集成全景

```mermaid
flowchart LR
    subgraph Host["deepseek-harness Host (Node.js / Cordis 4.x)"]
        CLI["dsh CLI / app-boot\nProfile & Patch 分层组合"]
        Core["Agent / AgentLoop / Session v4\nLLM / Tools / Skill / Subagent / Preset"]
        Infra["WorkspaceRegistry / StorageDomain\nTypertRegistry / ApiGateway / RemoteAccess"]
        Modules["ClientModuleRegistry\n/plugins combo & __DSH_BOOT__"]
    end

    subgraph PluginHost["dsh-sidebar-workbench Host (lib/index.js)"]
        WBRemote["WorkbenchProjects (@Remote)\nworkbench/{command,itemization,modeling,graph}"]
        Services["ProjectService / RunService / ItemizationService\nModelingService / GraphService"]
        Runtimes["DshItemizerRuntime & OriginalSkillTools\nDshModelingRuntime / GraphRuntime"]
        Storage[("sidebar_workbench (StorageDomain v1)\n+ 工作区 .workbench/ & workbench-runs/")]
    end

    subgraph Client["deepseek-harness Web Client (Browser / Cordis)"]
        Boot["__ModuleLoader__ & AppWebEntry\n11 个 PLATFORM_MODULES 单例"]
        Bridge["ClientConnection & ctx.remote\nctx.workspaces & ctx.uiWorkspace"]
        Shell["ui-sidebar-right (dockkit)\nui-slots / ui-renderer / locale / primitives"]
    end

    subgraph PluginClient["dsh-sidebar-workbench Client (lib/client*.js)"]
        Entry["client/index.ts\n$mount Remote / 注册 Tab, Slot, Locale, CSS"]
        State["WorkbenchData + root-scoped ViewStore\nDraftGuard (beforeunload)"]
        Pages["P00-P08 页面组件\n项目 / 条目化 / 建模 / 测试 / 图谱"]
        Lazy["懒加载分包\nclient.dsl.js (Monaco+LSP)\nclient.flow.js (AntV X6)"]
    end

    CLI --> Core
    CLI --> Infra
    CLI --> Modules
    CLI -.加载 cordis.patch.yml.-> PluginHost
    WBRemote --> Infra
    Services --> Storage
    Runtimes --> Core
    Modules -- "HTTP /plugins & SSE" --> Boot
    Infra <-- "/api & /api/remote.mux" --> Bridge
    Boot --> Entry
    Entry --> Shell
    Entry --> Bridge
    Entry --> State
    State --> Pages
    Pages -.require.async.-> Lazy
```

---

## 2. 项目一：`deepseek-harness` 深度认知

### 2.1 核心设计哲学

1. **Everything-is-a-plugin（全插件化 Cordis 架构）**：基于自持的 Vendored Cordis 4.x（`vendor/`），不存在需要打补丁的特权核心。模型适配器（`ctx.llm`）、工具注册表（`ctx.tools`）、会话日志（`ctx.sessions`）乃至 Agent 主循环（`ctx.agentLoop`）都是可从配置替换的普通插件。
2. **声明式依赖与可逆生命周期**：插件通过 `inject` 声明所需服务，加载顺序由依赖图而非硬编码启动序列决定；一切注册（服务、事件监听、工具、Prompt 段落、Slot、样式、字典）都封装为 `ctx.effect()` / `ctx.on()`，插件卸载或 HMR 时自动按生命周期逆序释放。
3. **五种类型化事件派发模式**：通过 TypeScript declaration merging 扩展事件表，严格区分 `emit`（同步观察）、`waterfall`（同步洋葱中间件，协作监听器必须调用 `next()`，省略即短路否决）、`parallel`（并行 await）、`serial`（顺序 await 带返回值）和 `bail`（同步短路）。
4. **Capability Seam（能力接缝）三角色原则**：任何可替换能力按 **Service Definition**（接口与事件定义）、**Service Provider**（具体实现）、**Consumer**（模型工具或 UI 消费方）拆分；扩展插件只依赖 Definition，不直接依赖具体 Provider。
5. **Model-visible ⟺ Logged**：任何送入模型请求的内容都必须能从 append-only 的 Session 事件日志重建；新增模型可见输入必须对应 Session 事件或纯消息投影。
6. **唯一受支持的应用启动入口**：受支持的 Node 应用统一通过 `dsh --profile <name>` 启动（由 `verify-application-entrypoints` 强约束），禁止独立包 bin 或直接传 Cordis 树的私有入口。

### 2.2 仓库结构与规模（386 个 workspace 包）

- **`packages/*/*`（52 个包组、363 个 `@deepseek-ai/dsh-*` 包）**：
  - **UI 与远程 API**：`client`（68）、`api`（10）、`host`（9）、`typert`（4）
  - **内核与状态持久化**：`core`（10）、`session`（22）、`session-query`（3）、`workspace`（1）、`storage`（4）、`attachment`（2）、`spill`（3）
  - **模型与执行环境**：`llm`（9）、`shell`（10）、`fs`（7）、`subprocess`（3）、`ssh`（5）、`terminal`（2）、`sandbox`（4）、`ptc-runtime`（2）、`lsp`（3）、`web`（7）、`document`（1）、`computer-use`（1）、`browser-use`（1）
  - **编排、上下文与人机协作**：`subagent`（9）、`context`（7）、`skill`（5）、`compaction`（5）、`interaction`（5）、`goal`（4）、`extensions`（4）、`deliverables`（3）、`jobs`（3）、`preset`（3）、`workflow`（3）、`feedback`（2）、`guard`（2）、`mcp`（2）、`schedule`（2）、`plan`（1）、`todo`（1）
  - **引导、协议与平台**：`boot`（6）、`bundle`（6）、`credentials`（5）、`sdk`（3）、`acp`（1）、`settings`（1）、`identity`（1）、`telemetry`（1）
  - **实验、工具与测试基础设施**：`experimental`（58）、`util`（21）、`test-support`（8）
- **`vendor/*`（9 个重命名自持基础包）**：`@deepseek-ai/cordis`（4.0.5）、`cosmokit`、`schemastery`、`cordis-plugin-loader`、`include`、`group`、`hmr`、`timer`、`logger-console`，附带 24 项已登记的本地加固（涵盖可重入释放安全、惰性 `!!js` 配置求值、`.volatile()` 无重挂载更新、Windows 原子写入重试、解析器缓存归一化等）。
- **`apps/*`（5 个应用）**：`cli`（`@deepseek-ai/dsh`）、`web`（Vite SPA 外壳）、`desktop`（Electron 桌面壳）、`desktop-host`（Electron Node 模式私有 Host）、`plugin-market-generator`。
- **`native/system`（6 个包）**：`@deepseek-ai/node-addon-system` 及 4 个平台可选包，提供 Linux Landlock 启动器与 POSIX `flock` 绑定。
- **`python/`**：`python/sdk`（`deepseek-harness-sdk`，通过 stdio NDJSON-RPC 驱动 `dsh --profile sdk`）与 `python/sdk-runtime`（打包单可执行运行时与原生 sidecar）。
- **`benchmarks/`、`website/`、`scripts/`（341 个脚本）、`docs/`、`snapshots/`**：构成完整的性能门禁、VitePress 双语文档站、自动化代码/文档检查和无密钥快照回放体系。

### 2.3 Profile 组合、运行时解析与外部插件管理

1. **内置 Profile 模板**：`web`（`dsh-base` + `dsh-web-app`，开启配置热重载）、`headless`、`sdk`、`acp`（均基于 `dsh-base` 且关闭 HMR），以及独立的 `sdk-minimal`（不含 `dsh-base`）；Electron 桌面端独占 `$DSH_HOME/profiles/desktop`。
2. **Patch 叠层规则**：每个 profile 从空的根 `cordis.yml` 出发，按顺序叠加：
   `bundle 列表（dsh.profile.bundles）` → `profile 级 cordis.patch.yml` → `全局 $DSH_HOME/cordis.patch.yml` → `CLI --patch 覆盖层`。
   同 id 的 patch 会整体替换 `config`（不做深合并）；`insert` 立即建索引使后续层可覆盖新增行；`!!js` 在 `config`（依赖就绪后对插件 `ctx` 求值）和 `disabled`（挂载判定时对 Loader `ctx` 求值）有效。
3. **进程内运行时解析与版本准入**：
   - 启动器通过 `createRuntimeResolution()` 拦截 Node ESM/CJS 解析器，按安装锚点与 bundle 依赖图确定性解析模块，无需写入回退符号链接。
   - 导入插件前强制校验兼容性：若存在 `engines.dsh`，仅以它为准；否则校验全部 `@deepseek-ai/dsh*` `peerDependencies`。不兼容插件在内存组合中被强制标记 `disabled: true`（不改写用户文件），精确版本豁免存放在 `<profileDir>/compatibility.json`。
   - 启动采用“必需核心失败即整机回滚退出，可选插件失败仅告警继续”策略。
4. **`dsh plugin` 事务管理**：CLI 与 Web Plugin Manager 共用带文件锁的操作引擎，负责兼容性预检、安装/卸载回滚快照（`package.json` + `pnpm-lock.yaml`）及 `dsh.profile.bundles` 维护。

### 2.4 Agent、Session 与核心子系统

- **Turn / Step 主循环（`dsh-agent` + `dsh-agent-loop`）**：
  - 流程：`turn/start` → 认领 inbox 与快照模型选择 → 组装 prompt 与本步准入的 `ResolvedToolSet` → `agent/pre-step`（waterfall，可改写/拒绝/开启新请求序列）→ `step/start` → `llm.prepareCall()` → 对齐 `system/message` 与写入 `user/message` → 冻结 `deriveMessages()` → `llm/stream`（实时 `agent/assistant-stream` 仅本地推送）→ 落盘 `assistant/message`（内嵌压缩时序流）或 `assistant/attempt` → `tools.execute()`（`pre-execute` → 单调 guards → `execute` → `post-execute`）→ `step/end` → `agent/turn-stopping`（serial）→ `turn/end`。
- **事件溯源 Session 与代次迁移（`dsh-session` + `dsh-session-persistence-*`）**：
  - 当前逻辑格式为 `SESSION_FORMAT_VERSION = 4`。JSONL 后端采用不可变版本命名文件（`session.jsonl` 为 v0，`session.vN.jsonl[.zstd]` 为 v1+），永不覆盖或删除已提交旧代次。读取时内存中串接相邻 `vN -> vN+1` 迁移包；写入时排他发布新代次。
  - **Session Projections（`ctx.sessionProjections`）**：增量折叠已提交事件并提供带 `asOfSeq` 的视图快照与冷读缓存，支撑 inbox、modelSelection、workingDirectory、subagentCatalog 等派生状态。
- **核心能力家族**：
  - **Tools & PTC**：支持原生直调（`tool-executor-native`）与沙盒代码执行模式（`tool-executor-ptc` + `ptc-runtime-node`）；支持每 Agent 工具掩码（`restrict`）与单调安全守卫（`guard`）。
  - **Skills（`ctx.skills`）**：跨层级合并本地目录（`skill-filesystem`）、内置与运行时注册技能，按 `modelInvocable` / `userInvocable` 分流。
  - **Subagents（`ctx.subagents`）**：统一托管激活、最大深度 `maxDepth`、活跃槽位池 `maxActiveSubagents`、父子通信与级联清理；后端可切换 `spawn-in-process`、`fork-in-process`、`acp`、`claude-code`、`codex`、`dsh-sdk`。
  - **Agent Presets（`ctx.agentPresets`）**：通过声明式 YAML 与 `cordis:group` 隔离域，在单进程内按 Session 挂载不同工具/提示词/技能集合；更新 preset 时旧修订由存活 Agent 引用直至释放。
  - **Workspace & StorageDomain**：`ctx.workspaceRegistry` 以 `fs.realpath` 唯一归一化目录，仅凭 Session Header 归组会话，不随 `cd`（`ctx.workingDirectory`）改变原始归属；`ctx.storageDomain` 为非 Session 数据提供 Zod 强校验 KV 域、内存同步读与单链串行落盘写。

### 2.5 Web / Desktop 宿主–客户端与插件协议

1. **通信分层**：`WebServer`（HTTP/Upgrade + `webserver/index-inject`）→ `ClientConnection`（`Host`/`Origin`/`sec-fetch-site` 信任检查、启动 token 换签名 `HttpOnly` Cookie、`PeerScope`、`/api` RPC 桥与 multipart 二进制帧）→ `TypertGatewayService`（`POST /api/<ns>/<method>` 单次调用与 `/api/remote.mux` 多路复用流、`$events` 转发）→ `RemoteAccessService`（非 owner 调用方的资源级 RBAC，在解析 lookup 和激活 Agent 之前裁决）。
2. **Typert Remote 编译与运行时机制**：
   - Host 业务类继承 `TypertRemoteService` 并以 `@Remote` / `@RemoteScope` 标记方法；构建期 `scripts/generate-typert.ts` 基于 `tsconfig.host.json` 静态生成 Host 反射与 Client 严格 codec/类型声明；源码启动（`tsx`）时 Host 支持 SRC 回退，但 Client 端 `ctx.remote.$mount()` 强制要求严格 codec。
   - 外部插件（如 `dsh-sidebar-workbench`）可直接通过 `ctx.typert.register()` 注册 Host 严格描述符，并在 Client 侧主动调用 `await ctx.remote.$mount(contribution)` 挂载自定义命名空间。
3. **Client 模块工厂协议与启动链**：
   - 插件在 `package.json` 声明 `dsh.client` 并导出 `./client`。Host `ClientModuleRegistry` 增量扫描，按 `(mtimeMs, ctimeMs, size)` 算修订，打包为 ≤3 KiB URL 的 `/plugins/??...&rev=...` combo 脚本，通过 `window.__DSH_BOOT__` 注入页面并经 `/plugins/events` SSE 推送热更新。
   - Client 产物采用 `window.__ModuleLoader__.load({ id, chunk?, factory })` 惰性 CJS 包装；11 个核心库（`react`、`react/jsx-runtime`、`react-dom`、`react-dom/client`、`@deepseek-ai/cordis`、`zod`、`@tanstack/react-virtual`、`@deepseek-ai/dsh-client-store`、`@deepseek-ai/dsh-client-ui-slots`、`@deepseek-ai/dsh-client-ui-primitives`、`@deepseek-ai/dsh-client-ui-dockkit`）作为宿主平台单例共享，严禁插件重复打包。
   - 卸载或重载时先调用 `tearDownEntryFiber()` 等待 `fiber.inertia` 内所有异步 effect 完成释放，再清理 `style[data-plugin="<id>"]`。
4. **Client UI 组合体系**：
   - `ui-slots` + `ui-renderer` 形成唯一 ctx-to-React 边界（展示组件永远拿不到 `ctx`）：支持 `single`/`list`/`keyed`/`chain` 四种基数和 `root`/`session-maybe`/`session` 三种作用域，将 store、locale、hooks 转为派生 props。
   - `ui-sidebar-right` 基于 `ui-dockkit` 管理每 Session 独立的分栏/浮窗/全屏布局（持久化于 `localStorage`），扩展页通过两阶段注册接入：`ctx.sidebarRightTabs.register()` 声明元信息与 guide 入口，`ctx.slots.register()` 填充 `sidebar.right.pane.tab` 与 `sidebar.right.pane.tab.title`。

### 2.6 工程治理与质量门禁

- **源码平面 vs 产物平面隔离**：测试、静态检查与 `pnpm dsh` 通过 `tsconfig.base.json` 的 `paths` 直连 `src/`；构建产物、发布包校验（`publint`、`verify-node-next-types`）、Web 快照与基准测试显式消费 `lib/`。
- **双编译器面**：`tsconfig.host.json` 与 `tsconfig.client.json` 严格隔离，防止两端同 key 的 Cordis `Context` declaration merging 冲突；当前包含 27 个 Host/Client 拆分包与 3 个共享叶包。
- **七层测试与 47 项静态门禁**：涵盖 Vitest 单元测试、`packages/*/*/src` 单文件 100% 覆盖率门禁（`test:coverage`）、无密钥录制会话快照（`test:snapshot`）、Playwright Web 快照（`test:web`）、真实 API E2E（`test:e2e`）、Plain-Node 性能与内存压测（`test:bench`），以及 47 个 `scripts/verify-*.ts` 与 18 个 `scripts/gen-*.ts` 一致性检查。

---

## 3. 项目二：`dsh-sidebar-workbench` 深度认知

### 3.1 产品定位与三条业务流水线

`dsh-sidebar-workbench` 将工程化需求建模与验证手册（`docs/使用手册.pdf`，涵盖 10 个核心场景 `S01`–`S10` 与 28 项验收标准 `A01`–`A28`）集成到 DSH 右侧栏的原生 React 工作台（“需求建模工作台” / “Requirements workbench”，tab ID `dsh-plugin-sidebar-workbench`，kind `sidebar-workbench`）。用户无需记忆 Agent 名称或手动拼接长提示词，即可在右侧栏完成配置、执行监控、审核比较与产物定位，同时与主聊天区的执行 Session 联动。

| 流水线 | 核心页面（P 编号） | 手册场景 | 真实输入、核心能力与产出 |
| --- | --- | --- | --- |
| **01 文档条目化** | P00（工作区与材料初始化）、P01（流程概览）、P02（划分与差异审核）、P04（运行详情） | `S01` 首次条目化、`S02` 新版本差异与采用 | 检查只读 PDF/DOCX 与同版 MinerU Markdown 并计算 SHA-256 快照；调用 DSH 注册技能生成 `chunks.json`、系统/功能概述、功能 Markdown、`project_relation_seed`、`requirement_relations.json`；支持调整意见重跑、六类差异比较、显式一对一匹配、影响清单确认及原子整体采用 |
| **02 单功能建模与测试** | P03（功能清单与批量队列）、P04（运行详情/恢复/修复）、P05（模型查看与 Flow/DSL 编辑器）、P06（测试用例与覆盖追溯） | `S03` 完整功能建模与批量、`S04` 关系遗漏检查、`S05` DSL 问题对齐复验、`S06` 仅重生测试 | 对已采用基线的功能执行原文解析（`requirements.json`、`entity_registry.json`、`if-then.md`、`relation_delta.json`）→ 四类 DSL（`Environment`、`ExternalScenario`、`Statechart`、`DialogMap`）与 `requirement_dsl_map.json` → textX 语法/统一校验 → 关系检查与受控串行合并 → 严格对齐复验与“Host 位置修复 + Agent 语义修复” → 人工采用后生成 `testcase/测试用例.xlsx`、`requirement_testcase_map.json` 与断言级覆盖校验 |
| **03 本体关系与图谱管理** | P07（本地关系、TTL 校验、查询导出）、P08（远端 GraphDB 授权确认）、P04（TTL 运行详情） | `S07` 本地 TTL 校验、`S08` 追加上传、`S09` 依赖与冲突推理、`S10` 只读查询导出 | 阶段 8 已完成 `S07`：按功能/类型筛选本地项目关系及原文证据，预检纳入/排除范围，在强制离线 Python 审计环境下调用 `dsl-to-ttl`（textX + rdflib）生成并校验 ABox TTL、名称映射与交付清单；阶段 9.1–9.3（`S08`–`S10` GraphDB 远端写入/推理/查询）待后续逐阶段实施 |

### 3.2 目录与代码架构

```text
e:\dsh-sidebar-workbench\
├── package.json                  # 包元信息、engines.dsh、dsh.bundle/client 声明、27 个 linked DSH 开发依赖
├── cordis.patch.yml              # profile 安装插入行（id: sidebar-workbench）
├── tsdown.config.ts              # 独立 Host ESM + Client CJS 工厂 + client.flow.js / client.dsl.js 懒加载编译
├── src/
│   ├── index.ts                  # Host 入口：配置校验、storageDomain、5 大服务装配、strict Typert 注册与 owner-only Remote
│   ├── shared/ (10 文件)          # Host/Client 共用 Zod schema 与纯规则：
│   │                             #   remote.ts, project.ts, itemization.ts, itemization-api.ts, itemization-diff.ts,
│   │                             #   modeling-api.ts, model-editor.ts, alignment-diagnostics.ts, testcase-api.ts, graph-api.ts
│   ├── host/ (25 文件)            # 全部真实业务执行、持久化、安全与校验逻辑：
│   │   ├── project-service.ts    #   一对一绑定、.workbench/project.json 原子发布、confined 路径隔离、反嵌套检查
│   │   ├── material-inspection.ts#   只读结构检查（pdf-lib / fflate+fast-xml-parser / UTF-8 MD）与 SHA-256 指纹
│   │   ├── run-service.ts        #   通用 DurableRun 持久化台账、幂等 requestKey、单调 sequence 与重启恢复
│   │   ├── itemization-*.ts / itemizer-runtime.ts / original-skill-tools.ts / original-itemization-output.ts
│   │   ├── modeling-*.ts / model-editor-*.ts  # 建模/关系合并/对齐/局部修复/批次队列/测试生成验表/BAIC 转换与修订存储
│   │   └── graph-input.ts, graph-runtime.ts, graph-service.ts  # 阶段 8 本地关系预检、离线 TTL 转换与独立 RDF 校验
│   └── client/                   # 浏览器端展示与状态协调：
│       ├── index.ts              #   $mount Remote、装配 WorkbenchData/ViewStore/DraftGuard、注册 locale/CSS/Tab/Slots
│       ├── app/                  #   WorkbenchSeat.tsx（session->root 桥接）、Workbench.tsx（页面协调）、workbench-types.ts
│       ├── components/           #   definition.ts、WorkbenchTitle.tsx、WorkbenchChrome.tsx、WorkflowOverview.tsx
│       ├── state/                #   data.ts（工作区归属与响应代次）、view-store.ts（内存视图分桶）、draft-guard.ts
│       ├── i18n/locales.ts       #   完整中英文 typed locale 字典
│       ├── styles/               #   蓝白主题 CSS Modules（遵循宿主语义变量与暗色模式）
│       └── features/
│           ├── project/          #   ProjectPanel, ProjectSummary, MaterialsForm, MaterialPathInput, ItemizationPanel/Report
│           ├── models/           #   ModelingPanel, TestcasePanel, *RunDetails, ModelFileEditor, ModelFlow,
│           │                     #   dsl/（Monaco + 4 类语法策略 + WebSocket LSP）、flow/（AntV X6 + 20+ BAIC 自定义节点）
│           └── graph/            #   GraphPanel.tsx（本地关系筛选、预检、TTL 运行详情与下载、GraphHistory）
├── tests/                        # 19 个 Vitest 单元/组件/服务测试 + artifact.test.mjs 构建产物协议检查 + fixtures/expected
├── scripts/                      # 9 个 Playwright 真实 Host 浏览器验证脚本 + 1 个会话快照脚本
└── docs/                         # 实施计划、三大设计文档、手册 PDF、阶段验收报告（01–08）与验收证据索引
```

### 3.3 核心架构不变量与实现细节

1. **一对一工作区绑定与文件系统围栏**：
   - 一个 DSH `Workspace` 严格对应一个建模项目，项目根目录直接继承 `Workspace.path`，不另建项目选择器或外部输出路径。
   - Client 侧 `WorkbenchData` 订阅 `ctx.workspaces.list`，仅按 `sessionIds` 精确成员匹配，按代次（generation）丢弃过期异步响应，区分 `loading` / `unbound` / `ready` / `error` / `removed`。
   - Host 侧 `ProjectService` 通过 `confined()` 拒绝绝对路径、盘符、`.`、`..`、符号链接与 Windows junction；初始化前扫描父/子目录拒绝嵌套 `.workbench/project.json`；工作区移除或目录迁移后必须经 `relink` 核对无未决运行与预期修订号方可重新关联。
2. **双层持久化与原子发布**：
   - **Host 存储域**：在 `ctx.storageDomain.open({ name: 'sidebar_workbench', version: 1 })` 下维护 5 张 Zod 强校验表：`bindings`、`runs`、`itemizations`、`modeling`、`modeling_batches`。
   - **工作区文件持久化**：
     - `.workbench/project.json`：初始项目身份、材料声明与指纹（不因后续采用被覆盖）。
     - `.workbench/itemization/<12位递增代次>.json`：追加式条目化材料、候选与正式基线状态。
     - `.workbench/modeling/<12位递增代次>.json`：追加式模型与项目关系发布快照。
     - `workbench-runs/<runId>/`：每次运行的不可变输入快照、原始技能产出、校验回执、编辑器修订（`revisions/<revId>/`）、测试工作簿（`testcase/`）和本地图谱交付物（`graph/`）。
   - 所有关键状态发布采用“写临时文件 + `fsync` + `link()` 硬链接排他发布”并结合进程内 `ModelCommitQueue` 按 `projectId` 串行化，防止并发覆盖或跨 Host 竞争；最新状态损坏时明确失败，绝不静默回退旧基线。
3. **四维状态分离与长任务恢复**：
   - 严格区分 **执行状态**（`queued`/`running`/`cancelling`/`succeeded`/`failed`/`cancelled`/`interrupted`/`unknown`）、**校验状态**、**审核状态** 与 **新鲜度（`current`/`stale`）**，杜绝单一布尔完成标记。
   - 真实任务由 Host 独立持有，关闭侧栏或切换会话不取消任务；任务创建时固化根目录与输入指纹快照，`cd` 不改变任务归属。
   - Host 重启调用各服务的 `recover()` 将未终结任务落为 `interrupted` 或 `unknown`，需显式核对产物指纹或回执后再决定是否收敛/重试，绝不自动重发写操作。
4. **真实 DSH 技能与外部工具链集成**：
   - **条目化适配（`DshItemizerRuntime` + `OriginalSkillTools`）**：在独立执行 Session 中加载用户注册的 `requirement-itemizer`；通过可逆工具别名把原 QwenPaw 工具名 `read_file`/`write_file`/`execute_shell_command`/`chat_with_agent` 转发至 DSH 原生 `ToolExecutionPipeline`（保留审批/沙盒/策略）和托管 `ctx.subagents`（通过 `agentSkillAliases` 映射到 `requirement-chunk-segment`、`requirement-chunk-extract`）。
   - **建模/对齐/修复/测试（`DshModelingRuntime` + `ModelingService`）**：调用 6 个建模技能、严格对齐技能 `requirement-dsl-alignment`（核对 grammar 指纹 + textX 复验）、测试生成技能 `requirement-to-testcase`（适配正式脚本并校验 23+ 项自检、流水线契约和两张 Excel 工作表）。支持确定性章节/行号修复 + Agent 受控局部修复（`workbench_repair_files`）、失败发布隔离恢复（含外部对象身份差异确认）以及受 `modelingMaxConcurrency` 控制的批次队列。
   - **P05 双向模型编辑器（`client.dsl.js` + `client.flow.js` + `ModelEditorConverter`）**：
     - `tsdown.config.ts` 将 `import('./dsl/editor.ts')` 和 `import('./flow/render.ts')` 编译为 `require.async("./client.dsl.js")` 和 `require.async("./client.flow.js")` 独立懒加载 chunk，且将 Monaco Worker 与 codicon 字体内联打包。
     - DSL 代码页基于 Monaco，浏览器直连配置的 BAIC WebSocket LSP（默认 `ws://127.0.0.1` 端口 3001/3002/3000/3004，离线仍可编辑）；Flow 页基于 AntV X6 渲染四类 BAIC 模型并保留独立修订布局；图文转换经 Host 调用仅限 loopback 的 `modelEditor.converterBaseUrl`（默认 `http://127.0.0.1:8000`），并用 textX 语义签名核查往返无损。
   - **本地图谱与离线 TTL（`GraphService` + `graph-runtime.ts`）**：按原始条目化功能树组装隔离目录，调用 `dsl-to-ttl`（需 Python 安装 `textX` 与 `rdflib`），在 Python 执行前注入 `sys.addaudithook` 拦截一切 `socket.*`、`subprocess.Popen`、`os.system` 调用，以运行期可观测证据保证本地转换绝不访问 GraphDB；并对单份 DialogMap 虚拟入口 URI 做兼容归一化及独立 RDF 端点/关系核验。
5. **Client 视图隔离与生命周期安全**：
   - `WorkbenchSeat` 位于宿主 `session` 作用域，内部声明 `root` 作用域子 Slot `sidebar.right.pane.tab.workbench`，使插件级 `ViewStore` 不随 Session 上下文销毁而丢失；视图状态按 `${sessionId}:${tab.id}:${workspaceId}` 分桶。
   - `DraftGuard` 监听 `tab.signal` 与 `window.beforeunload`，仅在存在未保存草稿（项目草稿、条目化调整意见、模型编辑草稿）时挂载离开提醒，并在标签页销毁或插件卸载时精确清理。
   - 四个 owner-only Remote 端点（`workbench/command`、`workbench/itemization`、`workbench/modeling`、`workbench/graph`）全部检查 `this.ctx.invocation?.peer.principal.kind === 'owner'`，拒绝非 owner 访问。

### 3.4 当前实施与验收状态（截至 2026-11-29）

> 重要规则：自动测试通过与代码落地不等于人工业务验收通过；每阶段必须经用户人工审核放行后才能进入下一阶段。

| 阶段 | 页面与核心范围 | 当前状态 | 关键说明与未决项 |
| --- | --- | --- | --- |
| 阶段 1–2 | T00 公共 API 核验、T01 UI/草稿隔离/生命周期 | **人工审核通过** | 已确立 Slot、主题、窄栏、卸载清理与工作区绑定基线 |
| 阶段 3 | P00 项目与材料准备，配套 P01 | **人工审核通过** | PDF/DOCX/MD 只读结构检查、SHA-256 快照与绑定安全已交付 |
| 阶段 4 | P02 真实条目化、调整、版本差异与采用，配套 P01/P04 | **主功能确认完成，待补 V2 验收** | 「测试009」V1 已正式采用（修订 3，保留已知原文冲突）；待真实 V2 材料到位后补差异/采用验收 |
| 阶段 5 | P03/P04/P05 单功能解析与四类 DSL 建模 | **人工审核通过**（2026-11-21） | 另已配套完成 P05 Monaco LSP / AntV X6 Flow 双向编辑器 |
| 阶段 6 | P05 关系检查、修订与严格对齐复验 | **人工审核通过** | 覆盖关系遗漏核查、受控合并、局部修复与失败发布恢复 |
| 阶段 7 | P06 测试生成、覆盖追溯与完整建模批量闭环 | **人工审核通过**（2026-11-29） | 覆盖完整建模批次、人工采用门禁、Excel 验表与仅重生测试 |
| **阶段 8** | **P07 本地关系与 TTL 离线校验，配套 P04** | **已实现，待人工审核（当前未提交改动）** | 当前工作树包含 `src/host/graph-*.ts`、`src/shared/graph-api.ts`、`src/client/features/graph/`、`tests/graph-service.spec.ts`、`scripts/browser-stage08.mjs`、`docs/阶段验收/阶段08-P07.md` 等改动，待用户审核后放行阶段 9.1 |
| 阶段 9.1–9.3 | P07/P08 GraphDB 追加上传、依赖/冲突推理、只读查询导出 | **未开始** | 需分 9.1 → 9.2 → 9.3 三次独立交付与人工审核；上传与推理必须独立显式授权 |
| 阶段 10 | P00–P08 联合验收与交接 | **未开始** | 串联 `S01`–`S10` 与汇总 `A01`–`A28` |

---

## 4. 两个项目的关键耦合点与升级风险清单

| 耦合面 | 具体接口 / 协议 | 影响与维护注意事项 |
| --- | --- | --- |
| **版本准入门禁** | `package.json` 的 `engines.dsh: "0.2.1-rc.3"` 与 11 个 `peerDependencies` | 升级 `deepseek-harness` 版本后，DSH 启动器会默认拒绝不匹配插件，须重新验证类型与协议并更新声明 |
| **开发依赖链接** | `devDependencies` 中 27 个 `link:../deepseek-harness/...` 路径 | 依赖相邻宿主已完成 `pnpm run build:artifacts` 以产出声明文件；源码改动后必须重建插件、**重启对应 Host** 并刷新页面（仅刷新浏览器不会重载 Host） |
| **Client 模块工厂协议** | `tsdown.config.ts` 手写 `window.__ModuleLoader__.load({ id, chunk?, factory })` 与 `require.async("./client.*.js")` | 独立复现 DSH `0.2.1-rc.3` 内部模块加载协议；升级 DSH 若改动 `packages/client/modules` 或 `PLATFORM_MODULES`，必须同步更新 `tsdown.config.ts` 并通过 `pnpm run test:artifact` |
| **Host/Client Remote 契约** | `src/shared/remote.ts` 的 `TypertRemoteContribution` + `ctx.typert.register()` + `ctx.remote.$mount()` | 插件通过 Zod 严格 codec 自注册 `workbench` 命名空间，不经宿主 `api-remotes` 装配；若 DSH 变更 `InvocationDescriptor` 或 `RemoteResult` 协议需同步适配 |
| **Host 服务注入** | 必需：`workspaceRegistry`、`storageDomain`、`typert`、`remoteAccess`；按需条件注入：`agents`、`agentPresets`、`agentDefaultModel`、`tools`、`llm`、`skills`、`subagents`、`workingDirectory`、可选 `sessionTitle` | 条件注入使插件在缺少模型/技能服务时仍可正常查看项目与历史，同时将不可用执行器安全降级为禁用 |
| **Client 服务与 Slot 注入** | `inject`: `slots`、`locale`、`sidebarRightTabs`、`workspaces`、`remote`、`uiWorkspace`；Slot：`sidebar.right.pane.tab`、`sidebar.right.pane.tab.title` | 依赖 `dsh-util-workspace-path` 的 `sessionFileAddress` 与 `tab.actions.openResource` 调用宿主预览器；严禁直接访问内部 `dockkit` 布局状态 |
| **运行期外部依赖（非宿主包）** | DSH 注册的业务技能包（条目化 3 个、建模 6 个、对齐/测试/图谱 3 个）、配置好的 Python（`textX` + `openpyxl` + `rdflib`）、模型 API 凭据、本机 BAIC 转换与 LSP 服务 | 配置位于目标 profile 的 `cordis.patch.yml`（如 Windows 需设 `itemization.shellToolName: pwsh` 及 `itemization.pythonExecutable`） |

---

## 5. 开发、验证与协作规范速查

### 5.1 常用命令

**在 `E:\dsh-sidebar-workbench`（插件侧日常验证）：**

```powershell
pnpm run build          # tsc -b && tsdown，产出 lib/index.js, lib/client.js, lib/client.{flow,dsl}.js 及 lib/types/
pnpm run build:check    # tsc -p tsconfig.check.json（检查源码、测试与构建配置）
pnpm test               # Vitest 单元与组件测试（聚焦单文件：pnpm exec vitest run tests/<file>）
pnpm run test:artifact  # 校验 Host ESM 导出、Client 模块工厂协议、共享 React 单例与懒加载分包
git diff --check        # 检查空白与文件结尾换行
```

**在 `E:\deepseek-harness`（宿主构建与开发运行）：**

```powershell
pnpm run build:artifacts   # 编译 Host/Client 声明与产物及 Web 前端（首次准备或宿主更新时）
pnpm run build:check       # 检查全仓聚合类型
pnpm dsh plugin --profile sidebar-workbench-dev add E:/dsh-sidebar-workbench   # 链接源码目录开发
pnpm dsh --profile sidebar-workbench-dev --port 3081 --no-open                 # 启动开发 Host（勿重复传 --from-default-profile）
```

**隔离浏览器自动化（严禁指向日常 profile）：**

- 启动隔离 Host 时必须使用独立 `$env:DSH_HOME` 与独立 profile，并按宿主规范附加 `--patch apps/web/tests/pin-browse-picker.overlay.yml`。
- 在插件目录依次设置 `$env:DSH_TEST_URL`（含本机 token，切勿写入文档或提交）和独立 `$env:DSH_TEST_OUTPUT_DIR`，顺序运行 `pnpm run test:browser`、`pnpm run test:browser:lifecycle` 或各阶段回归脚本（如 `node scripts/browser-stage08.mjs`）。

### 5.2 关键协作纪律

1. **保留现有未提交工作**：修改前先查看 `git status` / `git diff`，严格保护已有未提交改动（当前仓库正处于阶段 8 待审状态），只修改当前任务所需文件；无明确指令不执行 `git commit` 或 `git push`。
2. **代码与 JSX 风格（`dsh-sidebar-workbench`）**：TypeScript ESM、单引号、两空格缩进、无分号、`import type`、内部导入写具体路径与 `.ts`/`.tsx` 后缀（不建 barrel）；**所有返回 JSX 必须采用传统多行缩进嵌套格式**（`return (...)` / `=> (...)`，节点、属性、条件分支分别占行）；文案统一走 `src/client/i18n/locales.ts` 中英文键，控件复用 `@deepseek-ai/dsh-client-ui-primitives`。
3. **证据诚实性**：明确区分单元/受控夹具/浏览器回归与真实模型业务验收；不伪造材料、不跨阶段提前实现未获准业务、不将测试适配器通过写成真实业务验收结论；不提交 `lib/`、`node_modules/`、`*.tgz`、`artifacts/`、`.dsh-test-home/`、`.history/` 或任何密钥与本地令牌。
