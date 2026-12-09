<div align="center">

<img src="./assets/logo.svg" alt="Agent Wrangler Logo" width="108" height="108" />

# Agent Wrangler

**面向任意 Agent / Harness 的轻量级多 Agent 编排 MCP Server + Agent Skill + CLI**

从**任意支持 MCP 的主控 Agent 或 Harness**出发，按角色调度本机的 **Antigravity (`agy`)**、**Codex**、**Claude Code**、**Cursor (`agent`)**、**Qoder (`qodercli`)**、**Gemini CLI (`gemini`)** 或任意自定义无头编码 CLI，具备 Git Worktree 隔离、`WRANGLER.md` 项目约定协议、全量 Markdown 报告持久化与无守护进程并发异步任务能力。

[![CI](https://github.com/gepeiyu/agent-wrangler/actions/workflows/ci.yml/badge.svg)](https://github.com/gepeiyu/agent-wrangler/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/Node.js-%3E%3D20-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![MCP](https://img.shields.io/badge/MCP-6%20stdio%20Tools-6366F1)](https://modelcontextprotocol.io/)
[![Agent Skills](https://img.shields.io/badge/Agent%20Skills-SKILL.md-0EA5E9)](./skills/agent-wrangler/SKILL.md)

[English](./README.md) | **简体中文**

</div>

---

## 核心特性

- **真正宿主平权（Host-Agnostic）**：同一套标准 stdio MCP Server（仅 1 个运行时依赖 `@modelcontextprotocol/sdk`）+ 通用 Skill 可平等接入 **Antigravity**、**Claude Code**、**Codex CLI**、**Cursor**、**Qoder**、**Gemini CLI**、**OpenCode** 或任意自定义 MCP 客户端。
- **Git Worktree 隔离（绝不静默提交或合并）**：传入 `isolation: "worktree"` 在 `.agent-wrangler/worktrees/` 下按分支隔离写任务，默认绑定槽位以便 `execution` -> `rework` 无缝续接，结合 `git status` + `git diff --stat` 返回准确变更统计（含未跟踪文件与主工作区脏提醒）。
- **Markdown 编排协议（`WRANGLER.md` + 全量报告）**：首次新建会话自动注入只读 `WRANGLER.md` 项目约定（续接会话不重复注入，绝不越权）；每次执行均将完整无截断输出原子写入 `.agent-wrangler/reports/<id>.md`，同时向主代理返回定长摘要以节省上下文 Token。
- **无守护进程并发异步任务**：通过 `wrangle_job` 或 `agent-wrangler run --async` 启动并发任务，依托跨进程文件锁（`.agent-wrangler/locks/`）与短生命周期每任务独立包装进程，支持按任务自动隔离 worktree（`job-<shortId>`）、状态巡检、等待收集与进程树取消，全程零常驻后台守护进程。
- **本机 CLI 自动探测与逐 Agent 写权限策略**：`init` 与 `setup <host>` 自动探测 `PATH` 中已安装的 CLI（排除宿主自身）；支持通过 `--write-policy` 或 `agent-wrangler policy <tool|all> <full|safe>` 随时在全自动 `full` 与沙箱 `safe` 模式间切换。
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

> **交互式完整架构与使用指南**：通过 GitHub Pages 在线浏览 —— [**简体中文**](https://gepeiyu.github.io/agent-wrangler/architecture-guide.zh-CN.html) | [**English**](https://gepeiyu.github.io/agent-wrangler/architecture-guide.html)（克隆仓库后也可本地离线打开 [`docs/architecture-guide.zh-CN.html`](./docs/architecture-guide.zh-CN.html)）。内置 4 张交互式 Archify 图表（三层系统架构、22 个源码模块目录树、同步委派与 Worktree 隔离时序、完整使用与异步并发流程——在 Viewer 中单击任意节点即可展开源码职责、参数、锁序与安全边界详解），以及 8 宿主/6 执行器对照表、MCP 与 CLI 命令速查和上手验收清单。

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

### 2. 按主控宿主一键接入（自动探测 + 注册 MCP + 安装通用 Skill）

`setup <host>` 在尚未创建配置文件时会自动探测本机 `PATH` 已安装的 CLI 并排除宿主自身，随时可用 `--presets` 与 `--write-policy` 覆盖：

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
> - `--presets antigravity,codex,claude,cursor,qoder,gemini`（或 `--presets all`）显式指定预设
> - `--write-policy full|safe|tool=policy,...`（例如 `--write-policy safe,codex=full`）逐工具控制写权限策略
> - `--scope user|project|local`、`--print-only`、`--no-skill`、`--use-global-bin`
>
> **开放 Skill CLI 安装**：也可以直接执行 `npx skills add gepeiyu/agent-wrangler -g`。

### 3. 一键初始化单仓库脚手架（可选）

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
| **Codex CLI (`codex`)** | `setup codex` | `codex exec` | `--dangerously-bypass-approvals-and-sandbox` | `--full-auto` | 只读角色使用 `--sandbox read-only`，通过 stdin 传 prompt、`--output-last-message` 抽结果。 |
| **Claude Code (`claude`)** | `setup claude` | `claude -p` | `--dangerously-skip-permissions` | `--permission-mode acceptEdits` | 作为被调执行器时，**要求使用按量计费 API Key 或第三方兼容 API Key**，避免套用受限消费级订阅 OAuth。 |
| **Cursor (`agent`)** | `setup cursor` | `agent -p --trust` | `--force` | `[]` | 宿主侧自动合并 `~/.cursor/mcp.json`（或 `.cursor/mcp.json`）并安装 `.cursor/skills/`；只读角色使用 `--mode plan`。 |
| **Qoder (`qodercli` / IDE)** | `setup qoder` | `qodercli -p` | `--yolo` | `--permission-mode accept_edits` | 宿主侧支持 `qodercli mcp add` / Qoder IDE MCP JSON 与 `.qoder/skills/`；只读角色使用 `--permission-mode dont_ask`。 |
| **Gemini CLI (`gemini`)** | `setup gemini` | `gemini -p` | `--approval-mode yolo` | `--approval-mode auto_edit` | 宿主侧自动合并 `~/.gemini/settings.json`（或 `.gemini/settings.json`）并安装 `.gemini/skills/`；只读角色使用 `--approval-mode plan`。 |
| **OpenCode (`opencode`)** | `setup opencode` | 自定义 `tools[]` | — | — | 宿主侧自动合并 `~/.config/opencode/opencode.json`（或 `./opencode.json`），自动设置 `type: "local"`、600s MCP 超时与 `.agents/skills`（避免创建 `.opencode/` 触发插件安装）。 |
| **其他 MCP Harness** | `setup generic` / `mcp-config` | 自定义 `tools[]` | 自定义 `accessArgs.write` | 自定义 `accessArgs.write` | 任何支持标准 stdio MCP 与 Agent Skills 的客户端（Cline、Windsurf 等）均可直接接入。 |

初始化后可随时用 `policy` 命令一键切换单个或全部内置工具的写策略：

```powershell
agent-wrangler policy codex safe
agent-wrangler policy gemini safe
agent-wrangler policy all full
```

---

## MCP 工具（共 6 个）与内置角色

### MCP 工具一览

| MCP 工具 | 用途 |
| --- | --- |
| `wrangle_agent` | 按配置角色同步调度外部 CLI，支持槽位续接、可选 `isolation: "worktree"`、首轮 `WRANGLER.md` 注入及全量 Markdown 报告落盘（`reportPath`）；描述与角色枚举随 `config.json` 热更新。 |
| `wrangle_list_roles` | 返回当前配置路径、所有工具与角色定义、权限与默认参数；传 `workdir` 可查看已保存会话槽位及探测到的 `WRANGLER.md` 摘要（`projectConventions`）。 |
| `wrangle_check` | 校验配置并对全部已配置 CLI 工具执行二进制探测（解析路径、Windows `.cmd` 垫片目标与 `--version`）。 |
| `wrangle_reset_slot` | 经 `security.allowedRoots` 白名单校验后清空指定项目的某个会话槽位，使下次委派从全新会话开始。 |
| `wrangle_worktree` | 列出、查看 diff（`action: "diff"`）或安全清理（`action: "cleanup"`）`.agent-wrangler/worktrees/` 下的隔离工作树，默认保护脏改动与未合并提交（需显式 `force: true` 才会强删）。 |
| `wrangle_job` | 无守护进程并发异步任务工具（`action: "start" | "status" | "collect" | "cancel" | "list"`），支持按任务自动隔离 worktree（`job-<shortId>`）、跨进程锁与进程树终止。 |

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

---

## 常用 CLI 命令

```powershell
# 全局与项目级初始化
agent-wrangler init --root C:\git [--presets <list|all>] [--host <host>] [--write-policy <spec>]
agent-wrangler init --project [--workdir C:\git\my-repo] [--force]   # 脚手架生成 .agent-wrangler/、WRANGLER.md 与 .gitignore

# 写策略、诊断与端到端探测
agent-wrangler policy <tool|all> <full|safe>                         # 随时切换单个或全部工具的写权限策略
agent-wrangler check                                                 # 校验配置并探测本机 CLI 与版本
agent-wrangler test <antigravity|codex|claude|cursor|qoder|gemini>   # 隔离 4 步新建 + 恢复记忆端到端测试
agent-wrangler preview                                               # 预览主代理实际看到的 wrangle_agent 描述

# 同步与异步执行
agent-wrangler run --role execution --workdir C:\git\my-repo --prompt "Implement feature" --isolation worktree
agent-wrangler run --role execution --workdir C:\git\my-repo --prompt "Parallel task" --isolation worktree --async

# Worktree 与异步任务管理
agent-wrangler worktree list --workdir C:\git\my-repo
agent-wrangler worktree diff <name> --workdir C:\git\my-repo [--max-chars <n>]
agent-wrangler worktree cleanup <name> --workdir C:\git\my-repo [--force] [--keep-branch]
agent-wrangler jobs list --workdir C:\git\my-repo [--active|--terminal]
agent-wrangler jobs show <jobId> --workdir C:\git\my-repo
agent-wrangler jobs wait <jobId> --workdir C:\git\my-repo [--timeout-ms <n>]
agent-wrangler jobs cancel <jobId> --workdir C:\git\my-repo
agent-wrangler jobs prune --workdir C:\git\my-repo [--older-than <hours>] [--all-terminal]

# 多宿主集成
agent-wrangler mcp-config --format all                               # 导出 JSON / OpenCode JSON / Codex TOML / CLI 注册命令
agent-wrangler install-skill --target all --scope user               # 安装通用 Skill 到全部宿主目录
agent-wrangler setup <agy|claude|codex|cursor|qoder|gemini|opencode|generic> --root C:\git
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
- **项目级状态目录**：统一存放在 `<repoRoot>/.agent-wrangler/`（非 Git 目录或父仓库不在白名单内时回退到 `<workdir>/.agent-wrangler/`），包含 `sessions.json`、`worktrees.json`、`locks/`、`reports/`、`jobs/` 与 `worktrees/`。
- **安全边界**：`security.allowedRoots` 必填且对 `workdir` 与 `WRANGLER.md` 均执行 `realpath` 校验；全部外部 CLI 与 `git` 以 `shell: false` 启动；`WRANGLER.md` 仅为只读约定绝不能越权覆盖配置；严禁在 `prompt` 中写入 API Key、Token 或密码。
- **开发校验**：

```powershell
npm run typecheck
npm run build
npm test
```

更多说明见 [交互式架构与使用指南](https://gepeiyu.github.io/agent-wrangler/architecture-guide.zh-CN.html)、[ROADMAP.md](./ROADMAP.md)、[specs/README.md](./specs/README.md)、[CONTRIBUTING.md](./CONTRIBUTING.md) 与 [CHANGELOG.md](./CHANGELOG.md)。

## License

[MIT](./LICENSE) © 2026 gepeiyu
