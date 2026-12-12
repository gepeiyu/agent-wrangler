<div align="center">

<img src="./assets/logo.svg" alt="Agent Wrangler Logo" width="108" height="108" />

# Agent Wrangler

**面向任意 Agent / Harness 的轻量级多 Agent 编排 MCP Server + Agent Skill + CLI**

从**任意支持 MCP 的主控 Agent 或 Harness**出发，按角色调度本机的 **Antigravity (`agy`)**、**Codex**、**Claude Code**、**Cursor (`agent`)**、**Qoder (`qodercli`)**、**Gemini CLI (`gemini`)** 或任意自定义无头编码 CLI，具备 Git Worktree 隔离、`WRANGLER.md` 项目约定协议、全量 Markdown 报告持久化与无守护进程并发异步任务能力。

[![CI](https://github.com/gepeiyu/agent-wrangler/actions/workflows/ci.yml/badge.svg)](https://github.com/gepeiyu/agent-wrangler/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/Node.js-%3E%3D20-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![MCP](https://img.shields.io/badge/MCP-7%20stdio%20Tools-6366F1)](https://modelcontextprotocol.io/)
[![Agent Skills](https://img.shields.io/badge/Agent%20Skills-SKILL.md-0EA5E9)](./skills/agent-wrangler/SKILL.md)

[English](./README.md) | **简体中文**

</div>

---

> **刚接触 Agent Wrangler？先看交互式新手入门教程**：通过 GitHub Pages 在线浏览 —— [**简体中文**](https://gepeiyu.github.io/agent-wrangler/tutorial.zh-CN.html) | [**English**](https://gepeiyu.github.io/agent-wrangler/tutorial.html)（克隆仓库后也可本地离线打开 [`docs/tutorial.zh-CN.html`](./docs/tutorial.zh-CN.html) / [`docs/tutorial.html`](./docs/tutorial.html)）。面向 `v0.6.0` 的零黑话单页教程，内置 3 张交互式图表、8 大宿主一键接入命令、体检输出样例、全链路任务交接口令与可勾选 5 分钟通关清单。

## 核心特性

- **真正宿主平权（Host-Agnostic）**：同一套标准 stdio MCP Server（仅 1 个运行时依赖 `@modelcontextprotocol/sdk`）+ 通用 Skill 可平等接入 **Antigravity**、**Claude Code**、**Codex CLI**、**Cursor**、**Qoder**、**Gemini CLI**、**OpenCode** 或任意自定义 MCP 客户端。
- **Git Worktree 隔离（绝不静默提交或合并）**：传入 `isolation: "worktree"` 在 `.agent-wrangler/worktrees/` 下按分支隔离写任务，默认绑定槽位以便 `execution` -> `rework` 无缝续接，结合 `git status` + `git diff --stat` 返回准确变更统计（含未跟踪文件与主工作区脏提醒）。
- **Markdown 编排与全链路任务交接协议（`WRANGLER.md` + `tasks/`）**：首次新建会话自动注入只读 `WRANGLER.md` 项目约定并持久化完整输出；针对多步跨 Agent 协作，通过 `wrangle_task` 在 `.agent-wrangler/tasks/<taskId>/` 维护 `BRIEF.md`、自动更新的 `HANDOFF.md`、`TIMELINE.md` 与编号步骤 `steps/NNN-*.md`，以受控摘要 + 绝对路径指针（支持 `argv` 超长自动降级）接力，彻底摆脱纯 `prompt` 限制与历史不可追踪痛点。
- **无守护进程并发异步任务**：通过 `wrangle_job` 或 `agent-wrangler run --async` 启动并发任务，依托跨进程文件锁（`.agent-wrangler/locks/`）与短生命周期每任务独立包装进程，支持按任务自动隔离 worktree（`job-<shortId>`）、状态巡检、等待收集与进程树取消，全程零常驻后台守护进程。
- **交互式引导向导、逐 CLI 角色配置与写权限策略**：在交互式终端（TTY）下，`init`、首次 `setup <host>` 与 `configure` 默认提供零外部依赖的交互式配置向导（自动原子备份 `config.json.bak`），支持按 CLI 勾选启用、配置 `full`/`safe` 写策略及角色/槽位分工；传入 `--yes`、`--non-interactive`、`--presets` 或处于非 TTY 环境时自动保持全自动静默初始化，并配套可脚本化的 `agent-wrangler roles <list|add|edit|remove>` 子命令。
- **零 Shell 注入与目录安全加固**：全部外部 CLI 与 `git` 调用均以 `shell: false` 启动（内置 Windows `.cmd` 垫片安全解析）；`workdir` 与 `WRANGLER.md` 均经 `realpath` 严格校验 `security.allowedRoots`。

---

## 整体架构

```mermaid
flowchart TB
  L1["1. Skill 与 Markdown 协议层\nskills/agent-wrangler/SKILL.md · WRANGLER.md（只读）· .agent-wrangler/reports/*.md"]
  L2["2. stdio MCP（6 工具）+ CLI 编排内核\nagent-wrangler-mcp · agent-wrangler CLI · 角色路由 · Worktree 引擎 · 每任务短生命周期包装器"]
  L3["3. 本地文件状态、跨进程文件锁与 Git Worktree\n.agent-wrangler/{sessions.json, worktrees.json, locks/, jobs/*.json, worktrees/}"]

  L1 --> L2 --> L3
```

---

## 快速安装与多宿主一键接入

### 1. 通过 `npx` 直接运行或全局安装

```powershell
# 零克隆直接运行
npx agent-wrangler --help

# 或全局安装
npm install -g agent-wrangler
```

或从源码构建：

```powershell
git clone https://github.com/gepeiyu/agent-wrangler.git
cd agent-wrangler
npm install
npm run build
```

### 2. 按主控宿主一键接入（交互向导 / 自动探测 + 注册 MCP + 安装通用 Skill）

在交互式终端（TTY）下，首次运行 `setup <host>`（或 `init`）会自动进入交互式配置向导，引导确认工作区白名单、勾选已探测到的本机 CLI（自动排除宿主自身）、逐 CLI 选择 `full`/`safe` 写策略并自定义角色与槽位，随后自动注册/合并 MCP 并安装通用 `SKILL.md`；在 CI、脚本、非 TTY 环境或传入 `--yes` / `--presets` 时则保持 100% 静默自动初始化：

```powershell
# 1. Antigravity (agy) 作为主控
agent-wrangler setup agy --root C:\git

# 2. Claude Code 作为主控
agent-wrangler setup claude --root C:\git

# 3. Codex CLI 作为主控
agent-wrangler setup codex --root C:\git

# 4. Cursor 作为主控（自动安全合并 ~/.cursor/mcp.json 并安装 ~/.cursor/skills/agent-wrangler/SKILL.md）
agent-wrangler setup cursor --root C:\git

# 5. Qoder（CLI 或 IDE）作为主控（调用 qodercli mcp add 或输出 Qoder IDE JSON，并安装 ~/.qoder/skills/）
agent-wrangler setup qoder --root C:\git

# 6. Gemini CLI 作为主控（自动安全合并 ~/.gemini/settings.json 并安装 ~/.gemini/skills/agent-wrangler/SKILL.md）
agent-wrangler setup gemini --root C:\git

# 7. OpenCode 作为主控（自动安全合并 ~/.config/opencode/opencode.json 并配置 600s 超时与 ~/.agents/skills/）
agent-wrangler setup opencode --root C:\git

# 8. 任意其他 MCP 宿主（Cline / Windsurf / 自定义 harness）
agent-wrangler setup generic --root C:\git
```

> **常用参数**：
> - `--yes`（`-y`）/ `--non-interactive` 跳过交互向导直接自动初始化（CI / 脚本 / 非 TTY 终端自动跳过交互）
> - `--interactive`（`-i`）在 TTY 下强制进入交互向导（即便同时指定了 `--presets`）
> - `setup <host> --reconfigure` 在已有 `config.json` 时重新进入交互向导编辑（默认完整保留已有配置不动）
> - `--presets antigravity,codex,claude,cursor,qoder,gemini`（或 `--presets all`）显式指定预设
> - `--write-policy full|safe|tool=policy,...`（例如 `--write-policy safe,codex=full`）逐工具控制写权限策略
> - `--scope user|project|local`、`--print-only`、`--no-skill`、`--use-global-bin`
>
> **开放 Skill CLI 安装**：也可以直接执行 `npx skills add gepeiyu/agent-wrangler -g`。

### 3. 随时调整角色分工与重新配置（可选）

无需手改 `config.json`，可随时通过交互向导、`roles` 命令或直接向主控 Agent 对话（通过 `SKILL.md`）调整各 CLI 的角色分工，MCP 侧自动按文件变更热重载（无需重启宿主）：

```powershell
# 重新进入交互式向导编辑配置（覆盖前自动原子备份 config.json.bak）
agent-wrangler configure

# 通过 CLI 非交互管理角色
agent-wrangler roles list
agent-wrangler roles add api_dev --tool codex --access write --slot execution `
  --use-for "Backend APIs" --avoid "UI styling" --precondition "Clear spec" --output "Code and tests"
agent-wrangler roles edit api_dev --desc "Use for: REST/GraphQL APIs. Avoid: CSS. Precondition: spec. Output: code and tests."
agent-wrangler roles remove api_dev
```

### 4. 一键初始化单仓库脚手架（可选）

在任意项目仓库中幂等创建 `.agent-wrangler/`、初始 `WRANGLER.md` 约定模板，并自动补全 `.gitignore`（不改动全局 `~/.agent-wrangler/config.json`）：

```powershell
agent-wrangler init --project --workdir C:\git\my-repo
```

---

## 兼容性、条款边界与写权限策略

本工具仅通过 `shell: false` 调用**未修改的官方本地 CLI** 受支持的无头接口：

| 工具 / CLI | 可做宿主 | 可做执行器 | `full` 写策略（默认） | `safe` 写策略 | 合规与使用边界说明 |
| --- | :---: | :---: | --- | --- | --- |
| **Antigravity (`agy`)** | `setup agy` | `agy -p` | `--dangerously-skip-permissions` | `--mode accept-edits` | 通过受支持接口调用未修改官方 `agy` 无头模式作为工具/子代理；严禁抽离 OAuth 凭据直连、改造成纯模型代理或账号拼车。 |
| **Codex CLI (`codex`)** | `setup codex` | `codex exec` | `--dangerously-bypass-approvals-and-sandbox` | `--full-auto` | 只读角色使用 `-c sandbox_mode="read-only"`（同时兼容 `exec` 与 `exec resume`），通过 stdin 传 prompt、`--output-last-message` 抽结果。 |
| **Claude Code (`claude`)** | `setup claude` | `claude -p` | `--dangerously-skip-permissions` | `--permission-mode acceptEdits` | 作为被调执行器时，**要求使用按量计费 API Key 或第三方兼容 API Key**，避免套用受限消费级订阅 OAuth。 |
| **Cursor (`agent`)** | `setup cursor` | `agent -p --trust` | `--force` | `[]` | 宿主侧自动合并 `~/.cursor/mcp.json`（或 `.cursor/mcp.json`）并安装 `.cursor/skills/`；只读角色使用 `--mode plan`。 |
| **Qoder (`qodercli` / IDE)** | `setup qoder` | `qodercli -p` | `--yolo` | `--permission-mode accept_edits` | 宿主侧支持 `qodercli mcp add` / Qoder IDE MCP JSON 与 `.qoder/skills/`；只读角色使用 `--permission-mode dont_ask`。 |
| **Gemini CLI (`gemini`)** | `setup gemini` | `gemini -p` | `--approval-mode yolo` | `--approval-mode auto_edit` | 宿主侧自动合并 `~/.gemini/settings.json`（或 `.gemini/settings.json`）并安装 `.gemini/skills/`；只读角色使用 `--approval-mode plan`。 |
| **OpenCode (`opencode`)** | `setup opencode` | `opencode run --format json` | `--auto` | `[]` | 已内置 Worker 预设（只读角色使用 `--agent plan`，stdin 传 prompt，解析 JSONL `sessionID`/`part.text`）；宿主侧自动合并 `~/.config/opencode/opencode.json`（或 `./opencode.json`），设置 `type: "local"`、600s 超时与 `.agents/skills`。 |
| **其他 MCP Harness** | `setup generic` / `mcp-config` | 自定义 `tools[]` | 自定义 `accessArgs.write` | 自定义 `accessArgs.write` | 任何支持标准 stdio MCP 与 Agent Skills 的客户端（Cline、Windsurf 等）均可直接接入。 |

初始化后可随时用 `policy` 命令一键切换单个或全部内置工具的写策略：

```powershell
agent-wrangler policy codex safe
agent-wrangler policy gemini safe
agent-wrangler policy all full
```

---

## MCP 工具（共 7 个）与内置角色

### MCP 工具一览

| MCP 工具 | 用途 |
| --- | --- |
| `wrangle_agent` | 按配置角色同步调度外部 CLI，支持槽位续接、可选 `isolation: "worktree"`、首轮 `WRANGLER.md` 注入、可选 `taskId`/`fromSteps`/`contextFiles` Markdown 交接及全量报告落盘（`reportPath`）；描述与角色枚举随 `config.json` 热更新。 |
| `wrangle_list_roles` | 返回当前配置路径、所有工具与角色定义、权限与默认参数；传 `workdir` 可查看已保存会话槽位、`WRANGLER.md` 摘要（`projectConventions`）及进行中的任务（`activeTasks`）。 |
| `wrangle_check` | 校验配置并对全部已配置 CLI 工具执行二进制探测（解析路径、Windows `.cmd` 垫片目标与 `--version`）。 |
| `wrangle_reset_slot` | 经 `security.allowedRoots` 白名单校验后清空指定项目的某个会话槽位，使下次委派从全新会话开始。 |
| `wrangle_worktree` | 列出、查看 diff（`action: "diff"`）或安全清理（`action: "cleanup"`）`.agent-wrangler/worktrees/` 下的隔离工作树，默认保护脏改动与未合并提交（需显式 `force: true` 才会强删）。 |
| `wrangle_job` | 无守护进程并发异步任务工具（`action: "start" | "status" | "collect" | "cancel" | "list"`），支持按任务自动隔离 worktree（`job-<shortId>`）、任务 DAG 交接（`taskId`/`fromSteps`）、跨进程锁与进程树终止。 |
| `wrangle_task` | 管理基于本地 Markdown 的全链路任务工作区 `.agent-wrangler/tasks/<taskId>/`（`action: "create" | "list" | "get" | "update" | "close"`），自动维护 `BRIEF.md`、`HANDOFF.md`、`TIMELINE.md` 与编号步骤产物 `steps/*.md`。 |

### 内置角色与槽位映射

| 角色 | 绑定工具 | 会话槽位 | 权限 | 适用场景 |
| --- | --- | --- | --- | --- |
| `planning` | `antigravity` | `planning` | `readonly` | 复杂需求拆解、架构权衡与实现方案规划 |
| `review` | `antigravity` | `planning` | `readonly` | 对代码改动或方案做深度只读审查（自动续接 `planning` 会话） |
| `agy_exec` | `antigravity` | `agy_exec` | `write` | 多文件代码实现、重构与修改（经 `agy`） |
| `execution` | `codex` | `execution` | `write` | 方案明确后的跨文件代码实现 |
| `rework` | `codex` | `execution` | `write` | 按审查意见进行针对性整改（自动续接 `execution` 会话） |
| `claude_exec` | `claude` | `claude_exec` | `write` | 复杂重构、棘手排障或高难度实现（API Key） |
| `second_opinion` | `claude` | `second_opinion` | `readonly` | 对关键架构方案或代码改动做跨模型只读交叉审查 |
| `cursor_exec` | `cursor` | `cursor_exec` | `write` | 仓库级检索与局部快速编码修改 |
| `qoder_exec` | `qoder` | `qoder_exec` | `write` | 工程级上下文理解、多文件开发与重构 |
| `gemini_exec` | `gemini` | `gemini_exec` | `write` | 长上下文代码分析、多文件修改与重构 |
| `opencode_exec` | `opencode` | `opencode_exec` | `write` | 多模型代码修改、重构与排障（经 OpenCode CLI） |

---

## 常用 CLI 命令

```powershell
# 全局初始化、交互式重新配置与项目级脚手架
agent-wrangler init --root C:\git [--presets <list|all>] [--host <host>] [--write-policy <spec>] [--yes|-y] [--interactive|-i]
agent-wrangler configure [--config <path>]                           # 交互式编辑启用 CLI、写策略、逐 CLI 角色与高级默认项（自动备份 config.json.bak）
agent-wrangler init --project [--workdir C:\git\my-repo] [--force]   # 脚手架生成 .agent-wrangler/、WRANGLER.md 与 .gitignore

# 可脚本化角色管理（MCP 侧按 mtime 自动热重载，无需重启宿主）
agent-wrangler roles list [--json]
agent-wrangler roles add <name> --tool <tool> --access <readonly|write> [--slot <slot>] --use-for "..." [--avoid "..."] [--precondition "..."] [--output "..."]
agent-wrangler roles edit <name> [--tool <tool>] [--access <readonly|write>] [--slot <slot>] [--desc "..." | --use-for "..." ...]
agent-wrangler roles remove <name>

# 写策略、诊断与端到端探测
agent-wrangler --version                                             # 打印当前 CLI 版本（无需 config.json）
agent-wrangler policy <tool|all> <full|safe>                         # 随时切换单个或全部工具的写权限策略
agent-wrangler check [--json]                                        # 校验配置并探测本机 CLI 与版本
agent-wrangler test <antigravity|codex|claude|cursor|qoder|gemini|opencode>  # 隔离 4 步新建 + 恢复记忆端到端测试
agent-wrangler preview                                               # 预览主代理实际看到的 wrangle_agent 描述

# 同步与异步执行
agent-wrangler run --role execution --workdir C:\git\my-repo --prompt "Implement feature" --isolation worktree
agent-wrangler run --role execution --workdir C:\git\my-repo --prompt "Parallel task" --isolation worktree --async

# 任务工作区与全链路 Markdown 交接
agent-wrangler tasks create --workdir C:\git\my-repo --title "实现 OAuth 登录" --brief "目标与验收标准"
agent-wrangler run --role planning --workdir C:\git\my-repo --task <taskId> --prompt "拆解实现方案"
agent-wrangler run --role execution --workdir C:\git\my-repo --task <taskId> --isolation worktree --prompt "按方案实现"
agent-wrangler tasks show <taskId> --workdir C:\git\my-repo [--timeline] [--step <n>] [--json]
agent-wrangler tasks close <taskId> --workdir C:\git\my-repo [--status completed|archived]
agent-wrangler tasks export <taskId> --workdir C:\git\my-repo --out C:\git\my-repo\docs\oauth-task
agent-wrangler tasks prune --workdir C:\git\my-repo [--older-than <hours>] [--all-closed] [--json]

# Worktree、报告与异步任务管理
agent-wrangler worktree list --workdir C:\git\my-repo [--json]
agent-wrangler worktree diff <name> --workdir C:\git\my-repo [--max-chars <n>]
agent-wrangler worktree cleanup <name> --workdir C:\git\my-repo [--force] [--keep-branch]
agent-wrangler jobs list --workdir C:\git\my-repo [--active|--terminal] [--json]
agent-wrangler jobs show <jobId> --workdir C:\git\my-repo [--json]
agent-wrangler jobs wait <jobId> --workdir C:\git\my-repo [--timeout-ms <n>]
agent-wrangler jobs cancel <jobId> --workdir C:\git\my-repo
agent-wrangler jobs prune --workdir C:\git\my-repo [--older-than <hours>] [--all-terminal] [--include-reports]
agent-wrangler reports prune --workdir C:\git\my-repo [--older-than <hours>] [--all] [--json]

# 多宿主集成
agent-wrangler mcp-config --format all                               # 导出 JSON / OpenCode JSON / Codex TOML / CLI 注册命令
agent-wrangler install-skill --target all --scope user               # 安装通用 Skill 到全部宿主目录
agent-wrangler setup <agy|claude|codex|cursor|qoder|gemini|opencode|generic> --root C:\git [--yes|--reconfigure]
```

---

## 配置、安全模型与开发

- **配置查找优先级**：`--config <path>` → `AGENT_WRANGLER_CONFIG` → `~/.agent-wrangler/config.json`（Schema 见 [`config.schema.json`](./config.schema.json)，100% 向下兼容 `v0.4.0` 配置）。
- **`v0.5.0` 新增可选 `defaults` 字段**：
  - `defaultIsolation`：`"none" | "worktree"`（默认 `"none"`）
  - `injectWranglerMd`：`boolean`（默认 `true`）
  - `maxWranglerMdChars`：整数 `>= 200`（默认 `4000`）
  - `maxSummaryChars`：整数 `>= 200` 且 `<= maxOutputChars`（默认 `4000`）
  - `jobRetentionHours`：整数 `>= 1`（默认 `168`）
  - `reportRetentionHours`：整数 `>= 1`（默认 `168`）
  - `defaultHandoffMode`：`"excerpt" | "pointer" | "none"`（默认 `"excerpt"`）
  - `maxHandoffChars`：整数 `>= 200` 且 `<= maxOutputChars`（默认 `3000`）
  - `taskRetentionHours`：整数 `>= 1`（默认 `720`）
- **项目级状态目录**：统一存放在 `<repoRoot>/.agent-wrangler/`（非 Git 目录或父仓库不在白名单内时回退到 `<workdir>/.agent-wrangler/`），包含 `sessions.json`、`worktrees.json`、`locks/`、`reports/`、`tasks/`、`jobs/` 与 `worktrees/`。
- **安全边界**：`security.allowedRoots` 必填且对 `workdir` 与 `WRANGLER.md` 均执行 `realpath` 校验；全部外部 CLI 与 `git` 以 `shell: false` 启动；`WRANGLER.md` 仅为只读约定绝不能越权覆盖配置；严禁在 `prompt` 中写入 API Key、Token 或密码。
- **开发校验**：

```powershell
npm run typecheck
npm run build
npm test
```

更多说明见 [交互式新手入门教程](https://gepeiyu.github.io/agent-wrangler/tutorial.zh-CN.html)、[ROADMAP.md](./ROADMAP.md)、[specs/README.md](./specs/README.md)、[CONTRIBUTING.md](./CONTRIBUTING.md) 与 [CHANGELOG.md](./CHANGELOG.md)。

## License

[MIT](./LICENSE) © 2026 gepeiyu
