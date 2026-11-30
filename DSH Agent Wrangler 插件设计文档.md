# DSH Agent Wrangler 插件设计文档

> [!NOTE]
> **架构演进说明（v0.6 / 2026-11-30）**：本仓库已完成架构精简与角色反转，演进为 **纯 Antigravity 主控 MCP Server + 原生 Plugin + CLI**（零 DSH/Cordis/React/esbuild 依赖）。由 Antigravity 原生入口负责规划、审查与调度决策，通过 `@modelcontextprotocol/sdk` 标准 stdio MCP 按需调度本机 Codex CLI / Claude Code CLI（第三方 API Key）/ Cursor CLI。最新用法与架构请以 [README.md](./README.md) 为准，本文档作为早期 DSH 插件阶段的完整设计历史档案保留（其中配置校验、目录白名单、会话槽位锁、Windows `.cmd` 垫片解析、只读 Git 变更告警等核心引擎设计均被完整继承）。

**版本**：v0.5（实现定案版，历史归档）｜**插件名**：`dsh-agent-wrangler`｜**更新日期**：2026-11-29 **状态**：已演进至 Antigravity MCP + Plugin 架构

**目标**：在不依赖任何第三方插件的前提下，基于 DSH 官方能力，实现“用户自定义本地编码 Agent + 按角色调度 + 会话连续性 + 权限可控 + 原生设置页”的自研插件。

## 0. 修订摘要（v0.2 → v0.3）

| 类别 | 变更 | 原因 |
| --- | --- | --- |
| 正确性 | 修正 `sessionId` 回写：仅在确实恢复了会话时才沿用旧 ID | `resetSession` 或换工具后，旧 ID 不应被写回 |
| 正确性 | 恢复失败自动降级为新建会话，并如实回显 | CLI 侧会话被清理后，不应让整次调度失败 |
| 正确性 | 槽位记录 `tool + access`；同槽位的角色必须同工具、同权限 | 防止 review 覆盖 planning 槽位，防止权限不一致的恢复 |
| 可用性 | 新增 `accessArgs`（只读/可写）、`{{outputFile}}`、stdin 传 prompt、结果抽取与截断 | 外部 Agent 默认可能改不了文件；原始 JSON 事件流过长 |
| 并发 | 同 workdir 同槽位串行，状态文件原子写 | 并行工具调用会丢更新 |
| 安全 | `allowedRoots` 白名单、`realpath` 校验、规划/审查角色默认只读 | 模型传入的 `workdir` 不可信 |
| 可观测 | `render` 输出带元数据头 | 保证模型与日志都能看到 `sessionId / reused` |
| 验证 | 新增 M0 接口 PoC 与 CLI 实测清单；验收区分“确定性”与“采样” | 核心接口假设尚未验证；LLM 行为不能做硬性通过/不通过判定 |
| 其他 | 状态目录统一为 `.dsh-agent-wrangler/`；删除“40% 工程量 / 90% 价值”表述 | 命名一致；该数字无依据 |

### v0.4 新增

- **描述规范**：新增 `tools[].description` 与描述编写规范（§6.5）。主模型只能靠描述做调度，补上工具的能力与边界说明。
- **设置页**：新增可视化配置（§6.6）：配置表单、预设、检测/测试按钮、描述预览；配置文件仍是唯一数据源。
- **联动调整**：§2 范围、§14 验收、§15 里程碑同步更新。

### v0.5 定案（基于 `@deepseek-ai/dsh@0.1.1-rc.2` 实证修订）

- **纯 direct 模式**：M0 实证 `SubagentProvider` 真实契约返回 `SubagentRun` 且请求不含 `cwd`/`sessionId`/`access`，原生 `subagent` 工具也不会自动发现动态 Provider；砍掉 `SubagentProvider` 注册层，专注 `wrangle_agent` 直调 `runTool()`，避免与官方 `dsh-subagent-*` 包重名冲突。
- **原生设置页插槽**：M0 实证 DSH 不支持 Schema 自动表单，但原生支持单包双端（`exports["."]` + `exports["./client"]`）；设置页通过 `settings.section` 插槽在设置左侧新增独立一级菜单「Agent Wrangler」，经 `/wrangler` loopback RPC 与 Host 通信，保存即热重载 `wrangle_agent`；首次未配置或配置有误时不崩溃，可在设置页初始化或修复。
- **DSH 规范对齐**：配置路径统一为 `$DSH_HOME/plugins/dsh-agent-wrangler/config.json`（`@deepseek-ai/dsh-home-paths`）；补齐 `dsh.bundle`（`cordis.patch.yml`）；`defineTool` 显式声明 `additionalProperties: false` 与 `isConcurrencySafe: () => true`。
- **兼容性与健壮性加固**：内置 Windows `.cmd` shim 安全解析（保持 `shell: false`）；JSON/JSONL 双兼容提取；收敛 `looksLikeResumeFailure` 避免断网/鉴权错误误重跑；补齐同 workdir 并发上限（`maxConcurrentPerWorkdir`，默认 4）与排队取消；补全 §6.2 示例的 `tools[].description` 与 §6.3 字段表。

## 1. 背景与目标

### 1.1 背景

DSH 已支持将外部 Agent 作为子代理接入，但现成方案多依赖第三方插件。本插件要满足：

1. **用户自定义**：在配置中声明本机有哪些外部 Agent（Antigravity / Claude Code / Codex / Cursor 等）及其调用方式。
2. **规则驱动**：用户定义“角色 → 工具”的映射，例如“规划用 Antigravity、执行用 Codex、审查回到 Antigravity 的规划会话”。
3. **会话连续性**：同一角色在多次调度之间恢复既有会话，避免每次重新喂上下文。
4. **调用可见**：能从 DSH 原生日志中看到每次调度的工具、角色、会话 ID、是否复用。
5. **按需调度**：由主代理先判断任务是否需要外部 Agent，简单任务自行处理，不走固定流水线。
6. **权限可控**：不同角色可配置不同权限（规划/审查只读，执行/整改可写），并限制可操作的目录范围。

### 1.2 命名说明

`wrangler` 取“驾驭者 / 牧马人”之意，表达“在 DSH 中驾驭多个外部 Agent”。插件**不提供 Agent 运行时（harness）**，只负责连接与调度外部 CLI Agent。

### 1.3 非目标（MVP 不做）

- 自定义 Slot 监控面板 / React 组件。
- Token 消耗归因、额度轮询、用量趋势图。
- 跨会话的聚合履历视图。
- 内置固定的多阶段流水线（规划→执行→审查→整改是否触发，由主代理按任务决定，而非插件强制）。

以上能力可在 MVP 稳定后按需追加，不影响核心架构。

## 2. 范围与边界

| 维度 | MVP 范围 | 暂缓 |
| --- | --- | --- |
| 工具接入 | 任意可通过 headless CLI 调用的外部 Agent | GUI/CDP 通道 |
| 配置 | JSON 配置文件 + 加载期校验 + 原生 `settings.section` 设置页 + 配套 CLI | 图形化流程图编辑器 |
| 调度 | 按角色单次调度 + 会话恢复 + 恢复失败降级（direct 模式） | 插件内置的自动化多步流水线 |
| 调度决策 | 主代理基于工具描述与任务复杂度判断 | 硬编码的复杂度分类器 |
| 权限与安全 | 目录白名单、角色级只读/可写、只读 git 变更告警 | 细粒度命令白名单、审计告警 |
| 可观测 | 结构化回显 + 元数据头 + Tool 卡片展示，依赖 DSH 原生日志 | 自定义监控面板、用量采集 |
| 会话持久化 | 项目目录作用域 | 跨项目共享 / 云端同步 |

## 3. 术语

- **工具（Tool / External Agent）**：配置中声明的外部编码 CLI Agent（如 `antigravity`、`codex`、`claude`、`cursor`）。
- **角色（Role）**：用户定义的语义标签（如 `planning` / `execution` / `review` / `rework`），绑定一个工具、一个会话槽位和一个权限模式。
- **会话槽位（Session Slot）**：状态文件中的一个键，记录“哪个工具 + 哪种权限 + 哪个 sessionId”。多个角色可指向同一槽位（例如 review 复用 planning 的会话）。
- **权限模式（Access）**：`readonly` 或 `write`，通过各工具的 `accessArgs` 映射到具体 CLI 参数。
- **会话 ID**：外部 CLI 自身的会话标识（Antigravity 的 `conversation_id`、Codex 的 `thread_id`、Cursor 的 `chatId`、Claude 的 `session_id`）。
- **调度决策（Dispatch Decision）**：主代理在调用 `wrangle_agent` 之前，对“是否需要外部 Agent、需要哪几个阶段”的判断。

## 4. 架构总览

```
DSH 主代理 / Web & Desktop 设置页
  │
  ├── 设置页（exports["./client"] → settings.section 一级菜单「Agent Wrangler」）
  │     └── /wrangler loopback RPC（getState / saveConfig / probeTool / testTool / preview）
  │           └── 校验 → 原子写 config.json → 热重载 wrangle_agent
  │
  └── wrangle_agent（唯一调度入口，direct 模式，isConcurrencySafe=true）
        ├── 校验 role / workdir（白名单 + realpath）
        ├── 获取 workdir 并发信号量（默认 4）+ workdir+slot 互斥锁（可取消）
        ├── 读取 .dsh-agent-wrangler/sessions.json
        ├── 判定是否恢复（工具、权限、ID 均匹配）
        ├── 调用外部 CLI（Windows shim 安全解析 + shell:false；恢复失败 → 降级新建）
        ├── 捕获并持久化 sessionId（原子写）
        ├── 只读角色可选 git status 前后比对告警
        └── 返回结构化结果 + 元数据头
```

**核心设计原则**：

- **插件不预设流程**：只提供“按角色调度一次”的原子能力，阶段组合由主代理决定。
- **单次执行与编排分离**：CLI 执行、Windows shim 解析、结果抽取、会话 ID 解析在 `runTool` 完成；角色映射与槽位状态在 `wrangle_agent` 完成。
- **编排工具无长久内存状态**：会话状态落在项目目录的状态文件；进程内只持有并发信号量与槽位互斥锁。
- **调用过程依赖 DSH 原生日志**：插件不订阅 hook，不另写日志。

## 5. 调度决策模型

**插件本身不决定是否走规划→执行→审查，决策权在主代理。**

### 5.1 三层决策

**第一层：是否需要外部 Agent？** 简单任务（改一个配置、回答概念问题、修一行明显 bug）由主代理直接完成；跨文件、多步骤、需要方案设计的复杂改动，或用户显式要求（“让 Codex 来做”）时才调度。

**第二层：需要哪几个阶段？**

| 场景 | 调度组合 |
| --- | --- |
| 需求明确、改动局部 | 只调 `execution` |
| 需求模糊、涉及架构 | `planning` → `execution` |
| 高风险改动、需要复核 | `planning` → `execution` → `review` |
| 审查不通过 | 追加 `rework`（回到执行会话整改） |
| 只需要专家意见、不动代码 | 只调 `planning` 或 `review` |

**第三层：是否复用会话？** 槽位已有会话且工具、权限匹配时默认复用；主代理可传 `resetSession: true` 强制新建（如用户说“换个思路重新来”）。

### 5.2 决策如何落地

决策逻辑**不写在插件代码里**，通过两个载体交给主代理：

1. **工具描述（description）**：写明“先评估任务复杂度；简单任务自行处理；阶段组合按需选择”。
2. **角色描述（`roles[].description`）**：例如 planning 的“用于需要方案设计的复杂需求”。

### 5.3 为什么不做成硬编码流水线

- 简单任务也要付出三轮外部调用的成本，违背效率原则。
- 不同任务的最优阶段组合差异很大，固定流程覆盖不了。
- 用户可用自然语言干预（“这次不用出方案，直接改”），无需改配置或代码。

## 6. 配置模型

### 6.1 配置文件位置

```
$DSH_HOME/plugins/dsh-agent-wrangler/config.json   # 默认 ~/.dsh/plugins/dsh-agent-wrangler/config.json
```

通过 `@deepseek-ai/dsh-home-paths` 的 `dshHomePath('plugins', 'dsh-agent-wrangler', 'config.json')` 解析，并支持通过环境变量 `DSH_AGENT_WRANGLER_CONFIG` 覆盖路径（便于测试）。

### 6.2 配置示例

> 各 CLI 的参数名与输出字段以 §12 的实测结果为准，下列配置符合 v0.5 全量校验规范。

```json
{
  "$schema": "./config.schema.json",
  "tools": [
    {
      "name": "antigravity",
      "description": "长上下文架构规划与代码审查强，改代码偏慢",
      "command": "agy",
      "createTemplate": ["{{accessArgs}}", "-p", "{{prompt}}", "--output-format", "json", "--print-timeout", "30m"],
      "resumeTemplate": ["{{accessArgs}}", "--conversation", "{{sessionId}}", "-p", "{{prompt}}", "--output-format", "json", "--print-timeout", "30m"],
      "accessArgs": { "readonly": ["--mode", "plan"], "write": ["--dangerously-skip-permissions"] },
      "result": { "from": "stdout" },
      "sessionIdPath": "conversation_id"
    },
    {
      "name": "codex",
      "description": "代码修改执行快、工程落地准确，适合明确方案后的实现",
      "command": "codex",
      "promptVia": "stdin",
      "createTemplate": ["exec", "--json", "{{accessArgs}}", "--output-last-message", "{{outputFile}}", "-"],
      "resumeTemplate": ["exec", "resume", "{{sessionId}}", "--json", "--output-last-message", "{{outputFile}}", "-"],
      "accessArgs": { "readonly": ["--sandbox", "read-only"], "write": ["--sandbox", "workspace-write"] },
      "result": { "from": "file" },
      "sessionIdPath": "thread_id",
      "sessionIdRegex": "thread_id[^A-Za-z0-9]+([A-Za-z0-9-]+)"
    },
    {
      "name": "cursor",
      "description": "仓库级检索与局部编辑响应快，需先安装 Cursor CLI Agent",
      "command": "agent",
      "createTemplate": ["-p", "{{accessArgs}}", "--output-format", "json", "{{prompt}}"],
      "resumeTemplate": ["resume", "{{sessionId}}", "-p", "{{accessArgs}}", "--output-format", "json", "{{prompt}}"],
      "accessArgs": { "readonly": [], "write": ["--force"] },
      "result": { "from": "stdout" },
      "sessionIdPath": "chatId"
    },
    {
      "name": "claude",
      "description": "复杂重构与推理稳健，适合高难度代码实现与排障",
      "command": "claude",
      "promptVia": "stdin",
      "createTemplate": ["-p", "--output-format", "json", "{{accessArgs}}"],
      "resumeTemplate": ["-p", "--resume", "{{sessionId}}", "--output-format", "json", "{{accessArgs}}"],
      "accessArgs": { "readonly": ["--permission-mode", "plan"], "write": ["--permission-mode", "acceptEdits"] },
      "result": { "from": "json", "path": "result" },
      "sessionIdPath": "session_id"
    }
  ],
  "roles": [
    { "name": "planning",  "tool": "antigravity", "sessionSlot": "planning",  "access": "readonly",
      "description": "适用：需要方案设计、架构权衡的复杂需求。不适用：简单改动或直接改代码。前置：无。产出：设计方案与实施步骤。" },
    { "name": "execution", "tool": "codex",       "sessionSlot": "execution", "access": "write",
      "description": "适用：方案已明确、需要实际修改代码的任务。不适用：需求尚未明确时。前置：已有明确目标或规划结论。产出：代码改动与验证摘要。" },
    { "name": "review",    "tool": "antigravity", "sessionSlot": "planning",  "access": "readonly",
      "description": "适用：对已完成改动做审查并给整改意见。不适用：直接改代码或尚无改动时。前置：工作区已有改动。产出：问题清单，需整改时再调 rework。" },
    { "name": "rework",    "tool": "codex",       "sessionSlot": "execution", "access": "write",
      "description": "适用：根据审查意见进行针对性整改。不适用：首次开发或纯只读审查。前置：已有审查意见清单。产出：整改后的代码改动与复验结果。" }
  ],
  "defaults": { "resume": true, "timeoutMs": 1800000, "maxOutputChars": 20000, "maxConcurrentPerWorkdir": 4 },
  "security": { "allowedRoots": ["/path/to/projects"] }
}
```

### 6.3 字段说明

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `tools[].name` | string | 工具唯一名，角色引用此名 |
| `tools[].description` | string | 工具能力、短板与速度/成本档位说明（必填，见 §6.5） |
| `tools[].command` | string | 可执行文件名或绝对路径（Windows 自动安全解析 `.cmd` 垫片） |
| `tools[].createTemplate` | string\[\] | 新建会话的参数模板 |
| `tools[].resumeTemplate` | string\[\] | 恢复会话的参数模板，必须含 `{{sessionId}}` |
| `tools[].accessArgs` | object | `readonly` / `write` 两种模式对应的参数数组，由 `{{accessArgs}}` 展开 |
| `tools[].promptVia` | `argv` \| `stdin` | prompt 传递方式，缺省 `argv`；`stdin` 时模板不含 `{{prompt}}` |
| `tools[].result` | object | 结果抽取：`from` 为 `json`（配 `path`）、`file`（读 `{{outputFile}}`）或 `stdout` |
| `tools[].sessionIdPath` | string | JSON/JSONL 输出中会话 ID 的字段路径（点号分隔），优先于正则 |
| `tools[].sessionIdRegex` | string | 非 JSON 输出时用正则捕获（第 1 个捕获组） |
| `tools[].resumeFailurePattern` | string | 可选正则：stderr 命中该模式时判定为恢复失败并降级新建 |
| `tools[].env` | object | 附加环境变量（可选） |
| `tools[].timeoutMs` | number | 覆盖 `defaults.timeoutMs`（可选） |
| `roles[].name` | string | 角色名，由模型在调度时引用 |
| `roles[].tool` | string | 该角色使用的工具名 |
| `roles[].sessionSlot` | string | 该角色读写的会话槽位 |
| `roles[].access` | `readonly` \| `write` | 该角色的权限模式 |
| `roles[].description` | string | 供主代理做调度决策参考（必填，见 §6.5） |
| `defaults.resume` | boolean | 缺省是否尝试恢复会话 |
| `defaults.timeoutMs` | number | 单次调用超时 |
| `defaults.maxOutputChars` | number | 回传给主代理的结果最大字符数，超出截断 |
| `defaults.maxConcurrentPerWorkdir` | number | 同一 workdir 允许的最大并发数（可选，缺省 4） |
| `security.allowedRoots` | string\[\] | 允许作为 `workdir` 的根目录白名单 |

**关键点**：`review` 与 `planning` 共用槽位，且同为 Antigravity、同为只读，因此审查时自动恢复规划会话；`rework` 与 `execution` 同理。

### 6.4 模板占位符

| 占位符 | 含义 |
| --- | --- |
| `{{prompt}}` | 发给外部 Agent 的指令，作为**独立 argv 元素**传递，不经 shell |
| `{{sessionId}}` | 待恢复的会话 ID，仅在 `resumeTemplate` 中可用 |
| `{{outputFile}}` | 插件创建的临时文件路径，用于 `--output-last-message` 一类参数；调用后读取并删除 |
| `{{accessArgs}}` | 展开为当前角色权限对应的参数数组，**必须独占模板中的一个元素** |

出现未知占位符时，加载阶段直接报错。

### 6.5 描述字段与编写规范

主模型调度时只能看到工具描述、参数说明和拼进去的角色清单（§7.4），看不到模板与槽位。描述质量因此直接决定它能否在对的时候选对角色。v0.4 起 `tools[].description` 与 `roles[].description` 均为必填。

**渲染方式**：角色清单每行形如 `- review（antigravity：<工具描述>，只读）：<角色描述>`，工具描述与角色描述一起进入主模型的上下文。

**角色描述固定四段**：

| 段落 | 回答的问题 | 示例（review） |
| --- | --- | --- |
| 适用 | 什么情况下该选它 | 对已完成的改动做审查并给出整改意见 |
| 不适用 | 什么情况下不要选它 | 不用于改代码；尚无规划或改动时不要调用 |
| 前置 | 调用前必须满足什么 | 已有规划会话，或工作区已有改动 |
| 产出 | 返回什么，下一步怎么用 | 返回问题清单；需要整改时再调 `rework` |

**工具描述**：一句话写能力、短板和速度/成本档位（示例：“长上下文规划强，改代码偏慢”）。具体内容由用户按自己的实际体验填写，插件预设只给占位提示，不替用户下结论。

**编写规范**：

- 每条不超过两句，工具描述不超过 40 字：它们随每轮对话进入上下文。
- 只写主模型做决策需要的信息，不写 CLI 参数、模板和路径。
- 角色之间不得写成近义词，差异写进“不适用”。
- 外部 Agent 看不到当前对话，`prompt` 必须自包含（已写入参数说明）。
- 描述属于配置的一部分：每次修改后重跑 §14-B 评估。

**校验**：两类描述均不得为空；单条超过 200 字给出警告（不报错）。

### 6.6 设置页（可视化配置）

目标：安装后无需手写 JSON，即可在 DSH 设置面板中配置本地 Agent、角色与目录白名单。**配置文件仍是唯一数据源**：设置页只通过 Host RPC 读写 `config.json`，保存时走与加载期相同的校验（附录 A），同时提供 `config.schema.json` 与配套 CLI（`init / check / test / preview`）满足编辑器补全与无头运维。

**DSH 原生插槽实现（M0 实证定案）**：

- DSH 0.1.1-rc.2 不支持“声明 Schema 自动渲染表单”，但原生支持单包双端（`exports["."]` Host + `exports["./client"]` lazy-CJS 浏览器模块）。
- 设置页注册到 **`settings.section`** 插槽（`id: "agent-wrangler"`，`order: 20`），在 DSH 设置弹窗左侧直接呈现独立一级菜单「Agent Wrangler」；复用宿主 `react` 与主题 CSS 变量（`--dsw-alias-*`）。
- 前后端通过 DSH 内置的 **`ctx.connection.rpc.handle('/wrangler', ..., { authority: 'loopback' })`** 通信（Web 与 Desktop 通用），提供 `getState / saveConfig / probeTool / testTool / preview` 接口。
- **冷启动零阻断**：首次安装尚无 `config.json` 或配置被改坏时，Host 不崩溃而是保持 `/wrangler` RPC 正常挂载，方便用户在设置页一键使用预设初始化或查看精确字段错误并修复。

**页面构成**：

| 区块 | 内容 |
| --- | --- |
| 工具 | 预设一键添加（Claude Code / Codex / Cursor / Antigravity，模板、`accessArgs`、结果抽取预填）；名称、命令路径、描述；模板等放进“高级”折叠区 |
| 角色 | 表格：角色 → 工具 → 槽位 → 权限 → 描述；实时校验“同槽位须同工具同权限”（附录 A #9），同槽位的角色用同一色标标记 |
| 目录与安全 | 增删 `allowedRoots`；默认超时/截断/并发配置；`write` 模式含绕过权限参数时给出显著警告 |
| 描述预览 | 调用 `preview` RPC 展示主模型实际会看到的 `wrangle_agent` 工具描述；与运行时用同一个生成函数，保证一致；缺段或超长时提示 |

**两个按钮**：

- **检测**：检查命令路径是否存在（含 Windows `.cmd` shim 解析），运行 `--version` 并显示版本；不判断登录态。
- **测试**：在插件管理的临时目录中依次执行“新建会话 → 确认拿到会话 ID → 恢复会话 → 确认上下文延续”（先让它记住一个口令再追问），逐步显示通过或失败的原因。优先使用只读模式，不触碰用户项目；该工具无只读开关时，只在临时空目录中运行。对应 §12 实测清单的第 1、2 项。

**保存与生效**：保存 → 校验 → 原子写入 `config.json` → **当场注销并重新注册 `wrangle_agent` 工具（热生效，无需重启 DSH）**。

## 7. 调度层设计

### 7.1 M0：接口假设实证结论（基于 `@deepseek-ai/dsh@0.1.1-rc.2`）

| # | 原假设 | 实证结论 | 最终方案 |
| --- | --- | --- | --- |
| 1 | `ctx.subagents.start` 透传 `resumeSessionId`、`access`、`cwd` 给 Provider | **不成立**：`SubagentStartRequest` 必填 `parent`/`signal`，`prompt` 为 `ContentBlock[]` 且无 `cwd` | 采用 **direct 模式**，`wrangle_agent` 直接调用 `runTool()`，砍掉 `SubagentProvider` 层 |
| 2 | Provider 返回 `{ output: string, structured }` 原样回传 | **不成立**：`provider.start()` 返回 `Promise<SubagentRun>`（含 `result` 与 `dispose()`），`output` 为 `ContentBlock[]`，`structured` 绑定 `outputSchema` 能力 | 同上，纯 **direct 模式** |
| 3 | `registerProvider` 签名、重名行为、热重载反注册 | **已证实**：`ctx.tools.register` 与 `registerProvider` 均绑定 Cordis Fiber `ctx.effect`，卸载自动清理 | `ctx.tools.register` 返回的 disposer 亦用于保存配置时热重载 |
| 4 | Session log 记录结构化返回值还是 `render` 文本 | **已证实**：`value` 仅执行期有效不回放，`tool/result` 持久化 `render()` 文本与 `presentationMeta` | 坚持 `render` 首行输出元数据头 |
| 5 | DSH 自身工具调用超时是否短于 `defaults.timeoutMs` | **已证实**：`dsh-tool-call-timeout-policy` 无全局默认超时，仅对声明了 `ToolDefinition.timeoutMs` 的工具生效 | `wrangle_agent` 不设 `ToolDefinition.timeoutMs`，由 `runTool` 精确控制 |
| 6 | 用户取消时 `exec.signal` 触发 | **已证实**：`dsh-tools` 传递合作式 `exec.signal` | `runTool` 与 `withSlotLock` / 并发信号量均监听 `exec.signal` |
| 7 | 设置页支持 Schema 自动生成表单 | **不成立**：DSH 未注册前端 card 的 settings namespace 不渲染任何内容，但原生支持 `settings.section` 插槽 | 采用单包双端 + `settings.section` 原生 React 设置页 + `/wrangler` loopback RPC |

**定案为纯 direct 模式**：`wrangle_agent` 直接调用 `runTool()`，不再注册 `SubagentProvider`（避免与官方 `dsh-subagent-codex` / `dsh-subagent-claude-code` 重名冲突，且原生 `subagent` 工具也不会自动发现动态 Provider）。并发限流由插件自身的 `maxConcurrentPerWorkdir`（默认 4）与 `withSlotLock` 共同保证。

### 7.2 单次调用：`runTool`

```typescript
// run-tool.ts —— 单次 CLI 调用：渲染参数、执行、抽取结果与会话 ID
export type Access = 'readonly' | 'write'

export interface ToolRunRequest {
  prompt: string
  cwd: string               // 已通过 resolveWorkdir 校验
  access: Access
  sessionId?: string        // 有值 = 恢复会话
  signal?: AbortSignal
}

export interface ToolRunResult {
  text: string              // 已抽取并截断的结果文本
  sessionId?: string
  truncated: boolean
  resumeFailed: boolean     // 恢复阶段失败，调用方应降级为新建
}

export class ToolRunError extends Error {
  constructor(public kind: 'timeout' | 'aborted' | 'exit', message: string) { super(message) }
}

export async function runTool(cfg: ToolConfig, d: Defaults, req: ToolRunRequest): Promise<ToolRunResult> {
  const resuming = !!req.sessionId
  const outputFile = cfg.result.from === 'file' ? await makeTempFile() : undefined
  const args = renderTemplate(resuming ? cfg.resumeTemplate : cfg.createTemplate, {
    prompt: cfg.promptVia === 'stdin' ? undefined : req.prompt,
    sessionId: req.sessionId,
    outputFile,
    accessArgs: cfg.accessArgs?.[req.access] ?? [],
  })

  try {
    const r = await spawnCli({
      command: cfg.command,
      args,
      cwd: req.cwd,
      env: { ...process.env, ...cfg.env },
      stdin: cfg.promptVia === 'stdin' ? req.prompt : undefined,
      timeoutMs: cfg.timeoutMs ?? d.timeoutMs,
      signal: req.signal,
    })

    if (r.aborted) throw new ToolRunError('aborted', `[${cfg.name}] aborted`)
    if (r.timedOut) throw new ToolRunError('timeout', `[${cfg.name}] timed out`)
    if (r.code !== 0) {
      if (resuming && looksLikeResumeFailure(cfg, r)) {
        return { text: '', truncated: false, resumeFailed: true }
      }
      throw new ToolRunError('exit', `[${cfg.name}] exit ${r.code}: ${r.stderr.slice(0, 2000)}`)
    }

    const raw = await extractResult(cfg, r.stdout, outputFile)
    const { text, truncated } = truncate(raw, d.maxOutputChars)
    return { text, sessionId: extractSessionId(cfg, r.stdout), truncated, resumeFailed: false }
  } finally {
    if (outputFile) await rm(outputFile, { force: true })
  }
}
```

**实现要点**：

- **进程**：`shell: false`（Windows 下自动安全解析 npm `.cmd` 垫片至 `node.exe + 入口脚本` 或直接定位 `.exe`，全程零 shell 注入）；POSIX 上 `detached: true`，超时或取消时向整个进程组发 SIGTERM，宽限 5 秒后 SIGKILL；Windows 用 `taskkill /PID <pid> /T /F`。
- **恢复失败判定**：非零退出且满足其一才算“恢复失败”——配置了 `tools[].resumeFailurePattern` 时仅 stderr（或合并输出）命中该正则；未配置时必须同时满足 `stdout` 为空且 stderr 命中通用会话失效关键字（如 `session|conversation|thread` + `not found|invalid|expired`）且排除明显网络/认证/限流错误。**其余非零退出一律按真实失败抛错，不自动重跑**，避免误降级或重复修改代码。
- **结果抽取**：`json` 解析单 JSON 或 JSONL 流，取最后一个包含目标 `path` 的 JSON 对象并取值；`file` 读取 `{{outputFile}}`（为空时回退 stdout）；`stdout` 直接使用。JSON 解析失败时退回原始 stdout。
- **会话 ID**：`sessionIdPath` 优先（遍历所有解析出的 JSON/JSONL 对象，优先取最后一次命中的非空字符串，兼容首行事件输出 `thread_id` 的 Codex），其次 `sessionIdRegex`（取最后一次匹配）；都失败则返回 `undefined`，不阻塞调用。
- **截断**：超过 `maxOutputChars` 时保留头部 60% 与尾部 40%，扣减截断标记长度严格保证结果 `<= maxOutputChars`，并置 `truncated: true`。
- **缓冲上限**：stdout 最多缓冲 10 MB（超限后继续 drain 防止写管道阻塞），防止事件流类输出撑爆内存。

### 7.3 编排工具 `wrangle_agent`（direct 模式）

> v0.5 已移除 `SubagentProvider` 注册层，`wrangle_agent` 直接调用 `runTool()`，同时声明 `isConcurrencySafe: () => true` 与 `output.schema.additionalProperties: false` 以完整满足 `@deepseek-ai/dsh-tools@0.1.1-rc.2` 契约。

```typescript
// wrangle-tool.ts（核心结构示意）
import { defineTool } from '@deepseek-ai/dsh-tools'

export function registerWrangleTool(ctx: Context, config: PluginConfig): () => void {
  return ctx.tools.register(defineTool({
    name: 'wrangle_agent',
    description: buildWrangleDescription(config),
    isConcurrencySafe: () => true,   // 允许 DSH 并行派发；同槽位由 withSlotLock 串行化
    parameters: {
      role:         { type: 'string', required: true, description: '角色名，须在配置中存在' },
      workdir:      { type: 'string', required: true, description: '项目目录绝对路径' },
      prompt:       { type: 'string', required: true, description: '发给外部 Agent 的指令，需自包含' },
      resume:       { type: 'boolean', description: '是否尝试恢复会话，缺省遵循 defaults.resume' },
      resetSession: { type: 'boolean', description: '强制开启新会话并覆盖槽位' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          output: { type: 'string', required: true },
          tool: { type: 'string', required: true },
          role: { type: 'string', required: true },
          access: { type: 'string', required: true },
          sessionSlot: { type: 'string', required: true },
          sessionId: { type: 'string', required: true },
          reusedSession: { type: 'boolean', required: true },
          resumeFallback: { type: 'boolean', required: true },
          truncated: { type: 'boolean', required: true },
          durationMs: { type: 'number', required: true },
        },
      },
      render: (_args, v) => [{ type: 'text', text: formatHeader(v) + '\n\n' + v.output }],
    },
    async execute(args, exec) {
      // 1. 校验 role 与 resolveWorkdir
      // 2. withWorkdirSemaphore (默认 4) → withSlotLock (排队支持 exec.signal 取消)
      // 3. readSlot → canResume → runTool（恢复失败降级新建一次）
      // 4. commitSlot（拿到新 ID 写新 ID；没拿到且确实恢复过保留旧 ID；否则清空）
      // 5. readonly 角色做 git status 前后比对告警
    },
  }))
}
```

`formatHeader` 生成形如 `[wrangle role=review tool=antigravity slot=planning session=055a398f reused=true fallback=false]` 的单行头部。

**设计要点**：

- 工具描述显式写入“先判断复杂度”“阶段组合按需选择”，这是把调度决策交给主代理的关键；描述文本参与模型决策，比代码里的 if-else 更灵活。
- 回写规则只有一条：**拿到新 ID 就写新 ID；没拿到且确实恢复过，就保留旧 ID；其余情况清空槽位**，下次自动新建。
- 恢复条件是**工具、权限、ID 三者同时匹配**。角色配置变更（换工具或改权限）后，旧会话不会被误用。
- 失败（超时、取消、真实非零退出）直接抛错，不修改槽位。

### 7.5 会话状态持久化

**位置**：`<workdir>/.dsh-agent-wrangler/sessions.json`（首次写入时创建目录，并提示用户把该目录加入 `.gitignore`）。

```json
{
  "version": 1,
  "slots": {
    "planning":  { "tool": "antigravity", "access": "readonly", "sessionId": "055a398f-...",
                   "createdAt": "2026-11-29T08:00:00Z", "lastUsedAt": "2026-11-29T08:20:00Z" },
    "execution": { "tool": "codex", "access": "write", "sessionId": "thread-uuid-...",
                   "createdAt": "2026-11-29T08:30:00Z", "lastUsedAt": "2026-11-29T08:45:00Z" }
  }
}
```

**规则**：

- 按项目目录隔离：A 项目的会话属于 A 项目，删除 `.dsh-agent-wrangler/` 即可重置。
- 槽位绑定 `tool + access`：任一变化即视为不可恢复，调度时新建并覆盖。
- 写入时机：调度成功后；读取时机：`wrangle_agent` 获得槽位锁之后。
- 文件损坏（JSON 解析失败）：备份为 `sessions.json.bak`，按空状态处理，并在回显中提示。

### 7.6 并发与互斥

主代理可能并行发起多个工具调用，因此需要两层互斥：

- **槽位锁** `withSlotLock(workdir, slot, fn)`：key 为 `realpath(workdir) + slot`，进程内用 Promise 链实现队列。同槽位串行（避免同一外部会话被并发恢复），不同槽位可并行（如 planning 与 execution）。
- **状态锁**：`commitSlot` 在短临界区内**重新读取**状态、只改动目标槽位、写临时文件后 `rename` 原子替换。这样即使两个槽位的长任务交错结束，也不会用过期的整份状态覆盖对方的更新。
- **跨进程**：多个 DSH 实例同时操作同一项目不在 MVP 保证范围，`rename` 保证文件不损坏，但可能丢失一次更新（见 §13）。

## 8. 可观测层（最小版）

### 8.1 依赖 DSH 原生日志

每次 `wrangle_agent` 的调用与结果出现在：

- **Session log**（`session.jsonl`）：通过 `callId` 关联 `tool/call` 与 `tool/result`。
- **Trajectory 视图**：在 TOOL 段中按顺序展示。

插件不订阅 hook，不写额外日志文件。

### 8.2 结构化回显

| 字段 | 用途 |
| --- | --- |
| `tool` / `role` | 本次使用的外部 Agent 与对应角色 |
| `access` | 本次权限模式 |
| `sessionSlot` / `sessionId` | 读写的槽位与实际会话 ID |
| `reusedSession` | 是否复用了既有会话 |
| `resumeFallback` | 恢复失败后是否降级为新建 |
| `truncated` / `durationMs` | 结果是否被截断；本次耗时 |

### 8.3 元数据头

`render` 输出的第一行固定为元数据头（见 §7.4）。原因：日志与模型看到的可能是渲染后的文本而非结构化对象（M0 #4 验证），把关键字段放进文本，验收项“Session log 中可检索到 `tool / role / sessionId / reusedSession`”才与具体日志实现无关。用户在 Session log 中搜索 `wrangle role=` 即可还原完整调度轨迹。

### 8.4 暂缓项

自定义 Slot 面板、Token 消耗归因与趋势图、额度查询与轮询、跨会话聚合履历。**触发条件**：用户明确反馈“翻日志太麻烦”或“需要按 CLI 汇总 token”时再立项。

## 9. 安全设计

外部 Agent 以用户本人权限在本机运行，`workdir` 与 `prompt` 均来自模型，必须按不可信输入处理。

### 9.1 目录约束

- `security.allowedRoots` 为必填白名单；未配置时插件加载失败，不提供“允许任意目录”的缺省。
- `resolveWorkdir` 对输入做 `realpath`，要求目标存在、是目录，且位于某个白名单根目录之内（比较时补路径分隔符，避免 `/a/proj` 误匹配 `/a/proj-evil`）。符号链接逃逸因 `realpath` 而失效。
- 原生 subagent 通道的 `cwd` 同样走该校验（§7.3）。

### 9.2 角色级权限

- `planning` / `review` 默认配置为 `readonly`，`execution` / `rework` 为 `write`；权限映射到各工具的 `accessArgs`。
- 某个 CLI 若没有可靠的只读开关（如 Antigravity 待实测），`readonly` 角色只能依赖提示词约束。此时建议：调用前后对 `git status` / `git diff --stat` 做比对，发现只读角色改动了文件就在回显中告警（列入 M2）。

### 9.3 危险参数

- `--dangerously-skip-permissions`、`--dangerously-bypass-approvals-and-sandbox`、`--force` 一类绕过权限参数只允许出现在 `accessArgs.write` 中；若出现在 `createTemplate`、`resumeTemplate` 或 `accessArgs.readonly`，加载与保存时给出显著警告。
- 配置文件首次加载或在设置页编辑时，对 `write` 模式下的绕过权限参数打印一次醒目提示。

### 9.4 prompt 传递

- 不经 shell；`{{prompt}}` 作为独立 argv 元素传递，不做字符串拼接。
- 以 `-` 开头的 prompt 可能被 CLI 当成选项：模板里在 `{{prompt}}` 前加 `--`（CLI 支持时），或改用 `promptVia: stdin`。
- 长 prompt 会撞 `ARG_MAX`（Windows 约 32K）：超过阈值的 prompt 要求使用 stdin，否则明确报错而不是静默截断。

### 9.5 环境变量与日志

- 默认继承 DSH 进程环境（各 CLI 的登录态依赖它）；`tools[].env` 仅用于追加。
- 回显中的 stderr 截断为 2000 字符；不回显环境变量内容。

### 9.6 提示词注入

外部 Agent 读取的仓库内容可能包含指令。缓解措施：只读角色不改文件；`write` 角色的产出必须由主代理复核（如调用 `review`）；高风险改动建议由用户确认后再调度可写角色。

## 10. 工程结构

```
dsh-agent-wrangler/
├── src/
│   ├── host.ts                 # Host 入口：apply(ctx) 加载/热重载配置、挂载 /wrangler RPC、注册工具
│   ├── types.ts                # 配置、运行、槽位与 RPC 共享类型
│   ├── presets.ts              # Antigravity / Codex / Claude / Cursor 内置预设
│   ├── config.ts               # 配置加载、原子保存、校验（附录 A + §6.5）
│   ├── workdir.ts              # resolveWorkdir（白名单 + realpath + Windows 大小写）
│   ├── process.ts              # Windows .cmd shim 安全解析、shell:false spawn、进程树终止
│   ├── utils.ts                # 模板渲染、JSON/JSONL 抽取、ID 提取、截断、恢复失败判定
│   ├── run-tool.ts             # runTool：单次 CLI 调用 + 只读 git status 变更检测
│   ├── session-store.ts        # sessions.json 读写、可取消槽位锁、workdir 并发信号量、原子替换
│   ├── description.ts          # buildWrangleDescription & formatHeader（运行时与预览共用）
│   ├── wrangle-tool.ts         # defineTool('wrangle_agent')
│   ├── probe.ts                # 二进制 --version 探测 + 临时目录新建/恢复端到端自测
│   ├── rpc.ts                  # /wrangler loopback RPC 服务（供设置页调用）
│   ├── cli.ts                  # 独立 CLI（init / check / test / preview）
│   └── client/
│       ├── index.tsx           # Client 入口：注册 settings.section（一级菜单「Agent Wrangler」）
│       ├── WranglerSettingsSection.tsx  # 设置页 UI（工具/角色/安全/检测/测试/描述预览）
│       └── styles.ts           # DSH 主题变量样式注入
├── scripts/
│   └── build-client.mjs        # esbuild 打包 Client 为 DSH lazy-CJS 工厂格式
├── tests/                      # 自动化测试套件（覆盖 §14-A 全项 + RPC 热重载）
├── cordis.patch.yml            # DSH Profile Bundle 补丁声明
├── config.schema.json          # 配置 JSON Schema
├── package.json                # 含 dsh.bundle + dsh.client 声明
└── README.md
```

### 10.1 宿主入口

```typescript
// host.ts（核心行为）
export const name = 'dsh-agent-wrangler'
export const inject = ['tools']

export async function apply(ctx: Context) {
  // 1. 尝试加载并校验 config.json；若首次未配置或配置无效，记录状态与日志但不崩溃
  // 2. 配置有效时注册 wrangle_agent，并异步非阻塞执行 probeAllBinaries
  // 3. 若挂载了 ctx.connection，注册 /wrangler loopback RPC，保存配置后当场热重载 wrangle_agent
}
```

### 10.2 依赖

| 包 | 用途 | 声明方式 |
| --- | --- | --- |
| `@deepseek-ai/dsh-tools` | `defineTool`、`ctx.tools` | `peerDependencies` |
| `@deepseek-ai/cordis` | 插件上下文类型 | `peerDependencies` |
| `@deepseek-ai/dsh-home-paths` | `$DSH_HOME` 路径解析 | `peerDependencies`（可选） |
| `@deepseek-ai/dsh-client-connection` | `/wrangler` loopback RPC | `peerDependencies`（可选） |
| Node 内置 `node:child_process` / `node:fs/promises` / `node:os` / `node:path` | 执行、持久化、临时文件 | 内置 |

不引入任何第三方运行时插件依赖。

## 11. 关键工程决策

### 11.1 为什么采用纯 direct 模式而不注册 `SubagentProvider`？

- M0 实证 `@deepseek-ai/dsh-subagent@0.1.1-rc.2` 的 `SubagentStartRequest` 必填 `parent`/`signal`、无 `cwd` 字段、`provider.start()` 返回 `SubagentRun`，不适合透传角色权限与恢复会话 ID；
- DSH 原生 `subagent` 工具绑定固定 Provider，不会自动发现动态注册的外部 CLI Provider，且注册同名 Provider（如 `codex` / `claude-code`）会与官方包产生 `DUPLICATE_PROVIDER` 冲突；
- 因此采用纯 direct 模式，职责单一、零冲突、类型安全。

### 11.2 为什么调度决策放在主代理，不放在插件？

- 任务复杂度判断本质是语义判断，适合交给 LLM，不适合硬编码启发式规则。
- 用户可以用自然语言干预调度行为，无需改配置。
- 插件保持“原子能力提供者”定位，流程可被不同用户按不同习惯使用。

### 11.3 为什么会话状态放项目目录？

- 与用户心智一致：A 项目的会话属于 A 项目，避免跨项目串线。
- 便于手动检查与清理（删除 `.dsh-agent-wrangler/` 即可重置）。

### 11.4 为什么审查复用规划槽位，又为什么要加约束？

- Antigravity 出方案后，审查需要方案上下文；新建会话要重新粘贴方案，浪费 token 且可能丢细节。
- 但共享槽位有前提：**同槽位的角色必须同工具、同权限**。否则 `review` 会因工具或权限不一致而新建会话，并覆盖 `planning` 槽位，规划上下文随之丢失。这条约束在加载期强制校验（附录 A #9）。

### 11.5 为什么 `runTool` 与编排层解耦？

把单次 CLI 调用（Windows shim 解析、模板展开、进程树终止、JSON/JSONL 提取与截断）收敛在独立的 `runTool`，编排层 `wrangle_agent` 只管角色、权限、并发锁与会话槽位，自测模块 `probe.ts` 也可以直接复用 `runTool` 做新建+恢复端到端验证。

### 11.6 恢复失败降级的边界

降级重跑有副作用风险：若外部 Agent 已部分修改代码后失败，整体重做可能重复改动。因此只在“恢复阶段就失败”（命中失败特征或尚无任何输出）时降级；真实任务失败一律抛错，由主代理决定下一步。

### 11.7 为什么 MVP 不做用量采集？

- 四个 CLI 的 usage 暴露方式差异大，工程量大且不稳定。
- 核心价值在于调度与会话连续性；原生日志已记录每次调用结果，可离线分析。

## 12. CLI 适配矩阵与实测清单

下表来自 v0.2 草稿中的约束，**本版未经实测**；“待实测”项在 M2 逐一确认，并把确认后的版本号记录在 README。

| 工具 | 已知约束与 `--help` 核对结果 | 待端到端实测 |
| --- | --- | --- |
| Antigravity | 原生支持 `--mode plan`（只读规划）与 `--sandbox`；`--print-timeout` 默认 `0s`（显式传 `30m` 兜底）；恢复用 `--conversation <id>` | `--mode plan` 是否完全阻止写文件；`--output-format json` 的结果字段名 |
| Codex | 交互式 `resume` 非 TTY 失败，必须 `codex exec resume`；`exec`/`exec resume` 均支持 `-` 从 stdin 读 prompt 与 `-o`/`--output-last-message`；`exec resume` 无 `--sandbox` 选项；非 Git 目录需 `--skip-git-repo-check` | 恢复时沙箱继承行为；`thread_id` 与最终消息提取；无效 ID 的 stderr 特征 |
| Cursor | print 模式默认只读，写入需 `--force`（本机未安装 `agent` CLI，预设保留） | 恢复形式与字段名（待安装后验证） |
| Claude | `--output-format json` 含 `session_id` 与 `result`；支持 stdin 传 prompt、`--permission-mode plan / acceptEdits` | 无头模式写文件与命令权限边界；无效 ID 的 stderr 特征 |

**每个工具都要过的实测清单**：

1. 新建会话后能拿到会话 ID。
2. 恢复会话后上下文确实延续（例如先让它记住一个口令，再追问）。
3. `write` 模式能改文件，`readonly` 模式改不了（或确认无法强制）。
4. 非 TTY 下不会因交互提示而挂起。
5. 超时终止后无残留子进程。
6. 用无效或已清理的会话 ID 恢复：记录退出码与 stderr 特征，填入 `resumeFailurePattern`。
7. 特殊 prompt：引号、换行、前导 `-`、中文、超长文本。
8. 结果字段或结果文件抽取正确。

## 13. 风险与注意事项

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| 调度决策偏差 | 主代理可能“过度调度”（简单任务也调外部 Agent）或“欠调度”（复杂任务自己硬扛） | 属提示词层面调优：强化工具描述与角色描述；README 建议用户显式说“让 Codex 来做”；按 §14-B 采样评估 |
| 认证前置 | 四个 CLI 的 headless 模式依赖本地登录态；`--version` 只能证明二进制存在 | 加载期只检查二进制并记录版本；登录失败在首次调用时给出明确报错并提示先交互式登录 |
| 超时与进程残留 | 子进程树未清理会占用资源 | §7.2 的进程组终止；M2 实测 |
| 并发配额 | 原生子代理有 `maxDepth`（默认 1）与 `maxActiveSubagents`（默认 8）；direct 模式不受其约束 | direct 模式下对同一 workdir 设置并发上限（缺省 4） |
| 会话 ID 解析脆弱 | 解析失败会让会话无法复用 | 优先 JSON 路径；失败不阻塞，槽位按 §7.4 规则处理；实测固定字段名 |
| 跨进程并发 | 多个 DSH 实例同时操作同项目可能丢一次状态更新 | MVP 接受；需要时加文件锁（§16） |
| Windows 兼容 | `.cmd` 垫片需 `shell: true`，会引入注入风险；`ARG_MAX` 更低 | 配置中使用 `.exe` 绝对路径或 node 入口脚本；长 prompt 强制 stdin |
| CLI 版本漂移 | 参数与输出格式随版本变化 | 加载期记录 `--version`；模板失败时错误信息带命令与版本 |
| 只读无法强制 | 无只读开关的 CLI 在 `readonly` 角色下可能改文件 | §9.2 的前后 `git diff` 比对告警（M2） |
| 额度消耗 | 外部调用消耗各 CLI 自身额度，MVP 不采集 | 依赖各工具自带用量页；见 §16 |

## 14. 验收标准

验收分三类，**不再把 LLM 的行为当作确定性断言**。

### 14-A 确定性验收（自动化测试，通过/不通过）

可使用 mock CLI（按模板回显固定 JSON 与会话 ID）覆盖逻辑，再用真实 CLI 做冒烟。

1. **配置校验**：附录 A 每条规则都有负例，错误信息包含字段路径。
2. **目录白名单**：白名单外目录、符号链接逃逸、`/a/proj-evil`（前缀相同的兄弟目录）均被拒绝。
3. **会话连续性**（A 项目）：`planning` 新建会话并返回 `sessionId` → 再次 `planning` 恢复且 `reusedSession: true` → `execution` 新建 → `review` 恢复 **planning 槽位** → `rework` 恢复 **execution 槽位**。
4. **重置**：`resetSession=true` 且新 ID 解析失败时，槽位被清空，下次调度新建。
5. **配置变更**：角色换工具或换权限后，不恢复旧会话。
6. **恢复失败降级**：向槽位写入无效 ID，调度后返回 `reusedSession: false`、`resumeFallback: true`，槽位更新为新 ID。
7. **真实失败不重跑**：非恢复类的非零退出直接抛错，槽位不变。
8. **并发**：并行调度 planning 与 execution，结束后 `sessions.json` 同时含两个槽位；同槽位的两次并行调用串行执行。
9. **项目隔离**：B 项目与 A 项目会话互不影响；删除 `.dsh-agent-wrangler/` 后下一次调度自动新建。
10. **超时**：超时后子进程树被终止并返回错误。
11. **权限**：`write` 角色能改文件；`readonly` 角色在支持只读开关的 CLI 上改不了文件。
12. **可观测**：Session log 中能检索到元数据头，包含 `role / tool / session / reused`。

### 14-B 调度行为评估（采样，非硬性通过/不通过）

准备不少于 20 条标注任务，覆盖：简单改动、需求明确的局部改动、需求模糊的架构类、只要专家意见、用户显式指定工具。每条重复 5 次，统计与预期阶段组合一致的比例。例如“简单任务不调度”“只要意见只调 `planning`”“需求明确的小改动只调 `execution`”。比例目标（如简单任务不调度 ≥ 90%）作为提示词调优的基线，由人工评审结论决定是否达标。角色或工具描述每次改动后都重跑本评估。

### 14-C 人工验收

README 中的示例指令（如“让 Codex 来做”）可用；配置错误的提示信息可读、能定位到字段；设置页的检测/测试按钮能给出可操作的失败原因；描述预览与实际注入主模型的工具描述一致。

## 15. 里程碑

| 阶段 | 内容 | 退出条件 |
| --- | --- | --- |
| M0 接口 PoC | 完成 §7.1 六项验证，确定使用 subagent 还是 direct 模式；确认设置页机制（§6.6） | 六项均有结论并记录 |
| M1 核心链路 | 配置加载与校验、`runTool`、`wrangle_agent`、会话状态（含降级与锁），先用一个工具（Codex 或 Claude）跑通 | 14-A 的 3–9 项通过 |
| M2 多工具与加固 | 四个工具适配并完成 §12 实测、目录白名单、只读告警、超时与进程树终止、设置页（Schema 表单、检测/测试按钮、描述预览） | 14-A 全部通过 |
| M3 评估与文档 | 14-B 基线评估；README（配置示例、如何显式触发、安全提示） | 评审通过 |

## 16. 未来扩展（按需）

| 能力 | 触发条件 | 预计改动范围 |
| --- | --- | --- |
| 自定义 Slot 面板 | 用户反馈“翻日志太麻烦” | 新增 `client/` 目录 |
| Token 用量采集 | 用户需要按 CLI 归因 | 新增 `usage-collectors/` |
| 额度轮询 | 用户需要余额预警 | 依赖各工具外部命令 |
| 自定义 React 设置面板与图形化规则编辑（基础表单已在 §6.6 纳入 MVP） | 配置文件维护成本上升 | 新增设置页组件 |
| 多步流水线模板 | 用户希望“一键执行标准流程” | 新增高层 Tool，内部循环调用 `wrangle_agent`；**默认不启用，需用户显式选择** |
| 跨进程文件锁 | 出现多实例并发操作同一项目 | `session-store.ts` |
| 只读违规自动处置 | 只读告警被频繁触发 | 回滚或阻断策略 |

以上扩展均不改变 MVP 的核心架构，可增量叠加。

## 附录 A：配置校验规则

1. `tools[].name` 全局唯一。
2. `createTemplate` 必须包含 `{{prompt}}`，除非 `promptVia` 为 `stdin`（此时不得包含）。
3. `resumeTemplate` 必须包含 `{{sessionId}}`，并遵守同样的 prompt 规则。
4. 模板只允许使用 §6.4 列出的占位符；`{{accessArgs}}` 必须独占一个元素；`{{sessionId}}` 不得出现在 `createTemplate`；`{{outputFile}}` 仅当 `result.from` 为 `file` 时允许，且此时必须出现。
5. `result.from` 为 `json` 时必须提供 `path`。
6. `sessionIdPath` 与 `sessionIdRegex` 至少提供其一；同时提供时路径优先、正则兜底；正则必须可编译且至少含一个捕获组。
7. 模板使用了 `{{accessArgs}}` 时，`accessArgs` 必须同时含 `readonly` 与 `write` 键（可为空数组）。
8. `roles[].name` 全局唯一；`roles[].tool` 必须存在于 `tools[].name`；`roles[].sessionSlot` 非空；`roles[].access` 为 `readonly` 或 `write`。
9. **同一 `sessionSlot` 的所有角色必须使用同一工具、同一 `access`。**
10. `defaults.timeoutMs`、`defaults.maxOutputChars`、`tools[].timeoutMs` 必须为正整数。
11. `security.allowedRoots` 非空，每项为存在的绝对路径目录。
12. 绕过权限类参数（如 `--dangerously-skip-permissions`）出现在 `accessArgs.write` 之外时给出警告（不报错）。
13. `tools[].resumeFailurePattern` 若提供，必须是可编译的正则。

描述类字段的校验见 §6.5（非空；超长仅警告）。校验失败时，插件加载阶段直接报错并输出具体字段路径。

## 附录 B：调用时序示例

### 场景一：简单任务——不调度

```
用户：帮我把 A 项目 .env.example 里的 API_PORT 改成 8080
  │
  ▼
主代理判断：单文件、单行改动、需求明确 → 无需外部 Agent
  │
  ▼
主代理直接完成修改 → 结束（无任何 wrangle_agent 调用）
```

### 场景二：复杂任务——按需调度，阶段组合不固定

```
用户：帮我给 A 项目加一个导出功能，要支持 CSV 和 JSON
  │
  ▼
主代理判断：跨文件、涉及接口设计 → 需要调度
  │
  ▼
wrangle_agent(role=planning, workdir=/path/A, prompt=设计导出功能的实现方案)
  ├─ workdir 通过白名单校验；planning → antigravity，只读
  ├─ 槽位 planning 为空 → 新建会话
  └─ 写入 sessions.json.planning        [reused=false]
  ▼
主代理评估方案，需要补充 → 再次 role=planning
  └─ 槽位匹配 → 恢复规划会话           [reused=true]
  ▼
wrangle_agent(role=execution, ...) → codex，可写，新建会话并写入 execution 槽位
  ▼
主代理判断改动涉及公共接口，需要复核 → role=review
  └─ review 的槽位 = planning，工具与权限匹配 → 恢复规划会话
  ▼
Antigravity 给出整改意见 → role=rework
  └─ rework 的槽位 = execution → 恢复 Codex 执行会话
  ▼
主代理确认整改完成 → 结束
```

若主代理判断风险低，会跳过 review；若用户说“不用出方案，直接改”，会跳过 planning。**插件不强制任何阶段组合。**

### 场景三：会话已失效——自动降级

```
wrangle_agent(role=rework, ...)
  ├─ execution 槽位有 sessionId，工具与权限匹配 → 尝试恢复
  ├─ Codex 因会话已被清理而退出，stdout 为空 → 判定为恢复失败
  ├─ 自动以新建会话重跑，成功后覆盖 execution 槽位
  └─ 返回 reused=false, fallback=true，主代理据此知道上下文已丢失，会在 prompt 中补足背景
```

## 附录 C：与历史版本的关系

| 能力 | 原方案 | v0.2 | v0.3 | 说明 |
| --- | --- | --- | --- | --- |
| 配置层 | ✅ | ✅ | ✅ | 新增权限模式、结果抽取、stdin |
| 调度层 | ✅ | ✅ | ✅ | 新增恢复降级与槽位绑定 |
| 会话连续性 | ✅ | ✅ | ✅ | 回写逻辑修正，并发安全 |
| 调度决策 | 未明确 | ✅ | ✅ | 交给主代理，插件不预设流程 |
| 目录与权限控制 | — | 仅有警告 | ✅ | 白名单 + 角色级只读/可写 |
| 事件钩子履历 | ✅ | ❌ | ❌ | DSH 原生日志已覆盖 |
| Slot 监控面板 | ✅ | ❌ | ❌ | 非核心，原生日志可替代 |
| Token 用量归因 | ✅ | ❌ | ❌ | 工程量大，收益延后 |
| 额度轮询 | ✅ | ❌ | ❌ | 依赖外部工具，不稳定 |

裁剪的取舍标准是“核心价值 + 风险收敛”：保留调度、会话连续性与权限控制，延后需要大量外部适配的采集类能力。
