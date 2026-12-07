<div align="center">

<img src="./assets/logo.svg" alt="Agent Wrangler Logo" width="108" height="108" />

# Agent Wrangler

**面向任意 Agent / Harness 的通用多 Agent 编排 MCP Server + Agent Skill + CLI**

从**任意支持 MCP 的主控 Agent 或 Harness**出发，按角色调度本机的 **Antigravity (`agy`)**、**Codex**、**Claude Code**、**Cursor (`agent`)**、**Qoder (`qodercli`)** 或任意自定义无头编码 CLI，具备本机自动探测、可配置写权限策略、会话槽位连续性与目录白名单防护。

[![CI](https://github.com/gepeiyu/agent-wrangler/actions/workflows/ci.yml/badge.svg)](https://github.com/gepeiyu/agent-wrangler/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/Node.js-%3E%3D20-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![MCP](https://img.shields.io/badge/MCP-stdio%20Server-6366F1)](https://modelcontextprotocol.io/)
[![Agent Skills](https://img.shields.io/badge/Agent%20Skills-SKILL.md-0EA5E9)](./skills/agent-wrangler/SKILL.md)

[English](./README.md) | **简体中文**

</div>

---

## 核心特性

- **真正宿主平权（Host-Agnostic）**：同一套标准 stdio MCP Server（`@modelcontextprotocol/sdk`）+ 通用 Skill 可平等接入 **Antigravity**、**Claude Code**、**Codex CLI**、**Cursor**、**Qoder**、**OpenCode** 或任意自定义 MCP 客户端，零宿主专有目录包袱。
- **开放标准通用 Agent Skill（[`skills/agent-wrangler/SKILL.md`](./skills/agent-wrangler/SKILL.md)）**：规范英文渐进披露 SOP，原生兼容 `npx skills add`、`~/.agents/skills/`、`.agents/skills/` 及各家客户端技能目录。
- **本机 CLI 自动探测**：`init` 与 `setup <host>` 在未指定 `--presets` 时毫秒级探测本机 `PATH` 已安装的 CLI（`setup <host>` 自动排除宿主自身），初始化后即可直接通过 `check`。
- **逐 Agent 可选写权限策略（`full` / `safe`）**：默认启用无阻塞全自动 `full` 策略（避免无头 MCP 子进程卡在交互审批），同时支持通过 `--write-policy` 或 `agent-wrangler policy <tool|all> <full|safe>` 随时切换任意工具到 `safe` 沙箱/自动编辑模式。
- **按角色映射与会话连续性**：同槽位角色自动复用外部会话上下文（如 `review` 续接 `planning` 的 `agy` 会话、`rework` 续接 `execution` 的 `codex` 会话）；上游会话失效时精准识别并降级为新建会话，同时在元数据头中标注 `fallback=true`。
- **目录安全与只读防护**：强制 `security.allowedRoots` 白名单 + `realpath` 防符号链接/兄弟前缀逃逸；角色级 `readonly` / `write` 权限映射 + 只读角色 Git 工作区前后变更告警；全程 `shell: false`（内置 Windows `.cmd` 垫片安全解析）。
- **热重载与取消透传**：按 `config.json` mtime 自动热重载工具描述与角色枚举；透传 MCP `notifications/cancelled` 取消信号中断外部子进程树。

---

## 整体架构

```mermaid
flowchart LR
  subgraph Hosts["任意 MCP 兼容 Host Agent / Harness"]
    H1["Antigravity (App / IDE / agy)"]
    H2["Claude Code / Codex CLI"]
    H3["Cursor / Qoder (IDE & CLI)"]
    H4["OpenCode / 任意 MCP 宿主"]
  end

  subgraph Core["agent-wrangler (通用 MCP + Skill)"]
    SK["skills/agent-wrangler/SKILL.md\n(通用编排 SOP)"]
    MCP["agent-wrangler-mcp\n(标准 stdio MCP Server)"]
    CFG["~/.agent-wrangler/config.json\n(工具 · 角色 · 策略 · 目录白名单)"]
  end

  subgraph Workers["本机无头 CLI 执行器"]
    W1["agy -p (Antigravity)"]
    W2["codex exec / claude -p"]
    W3["agent -p (Cursor) / qodercli -p (Qoder)"]
    W4["任意自定义无头 CLI"]
  end

  H1 & H2 & H3 & H4 -->|"加载通用 Skill"| SK
  H1 & H2 & H3 & H4 -->|"标准 MCP stdio 工具"| MCP
  MCP --- CFG
  MCP -->|"role -> tool + sessionSlot + access"| W1 & W2 & W3 & W4
```

---

## 快速安装与多宿主一键接入

### 1. 拉取并构建

```powershell
git clone https://github.com/gepeiyu/agent-wrangler.git
cd agent-wrangler
npm install
npm run build
```

*（可选：执行 `npm link` 将 `agent-wrangler` / `agent-wrangler-mcp` 暴露到全局 `PATH`。）*

### 2. 按主控宿主一键接入（自动探测 + 注册 MCP + 安装通用 Skill）

`setup <host>` 在尚未创建配置文件时会自动探测本机 `PATH` 已安装的 CLI 并排除宿主自身，随时可用 `--presets` 与 `--write-policy` 覆盖：

```powershell
# 1. Antigravity (agy) 作为主控
node dist/cli.js setup agy --root C:\git

# 2. Claude Code 作为主控
node dist/cli.js setup claude --root C:\git

# 3. Codex CLI 作为主控
node dist/cli.js setup codex --root C:\git

# 4. Cursor 作为主控（自动安全合并 ~/.cursor/mcp.json 并安装 ~/.cursor/skills/agent-wrangler/SKILL.md）
node dist/cli.js setup cursor --root C:\git

# 5. Qoder（CLI 或 IDE）作为主控（调用 qodercli mcp add，未装 qodercli 时自动输出 Qoder IDE 可用 JSON，并安装 ~/.qoder/skills/）
node dist/cli.js setup qoder --root C:\git

# 6. 任意其他 MCP 宿主（OpenCode / Cline / Windsurf / 自定义 harness）
node dist/cli.js setup generic --root C:\git
```

> **常用参数**：
> - `--presets antigravity,codex,claude,cursor,qoder`（或 `--presets all`）显式指定预设
> - `--write-policy full|safe|tool=policy,...`（例如 `--write-policy safe,codex=full`）逐工具控制写权限策略
> - `--scope user|project|local`、`--print-only`、`--no-skill`、`--use-global-bin`
>
> **开放 Skill CLI 安装**：也可以直接执行 `npx skills add gepeiyu/agent-wrangler -g`。

---

## 兼容性、条款边界与写权限策略

本工具仅调用**未修改的官方本地 CLI** 受支持的无头接口：

| 工具 / CLI | 可做宿主 | 可做执行器 | `full` 写策略（默认） | `safe` 写策略 | 合规与使用边界说明 |
| --- | :---: | :---: | --- | --- | --- |
| **Antigravity (`agy`)** | `setup agy` | `agy -p` | `--dangerously-skip-permissions` | `--mode accept-edits` | Google 最新条款明确允许其他 harness 通过受支持接口调用未修改的官方 `agy` 无头模式作为工具/子代理；严禁抽离 OAuth 凭据直连、改造成纯模型代理或账号拼车。 |
| **Codex CLI (`codex`)** | `setup codex` | `codex exec` | `--dangerously-bypass-approvals-and-sandbox` | `--full-auto` | 只读角色使用 `--sandbox read-only`，通过 stdin 传 prompt、`--output-last-message` 抽结果。 |
| **Claude Code (`claude`)** | `setup claude` | `claude -p` | `--dangerously-skip-permissions` | `--permission-mode acceptEdits` | 作为被调执行器时，**要求使用按量计费 API Key 或第三方兼容 API Key**，避免套用受限消费级订阅 OAuth。 |
| **Cursor (`agent`)** | `setup cursor` | `agent -p --trust` | `--force` | `[]` | 宿主侧自动合并 `~/.cursor/mcp.json`（或 `.cursor/mcp.json`）并安装 `.cursor/skills/`；只读角色使用 `--mode plan`。 |
| **Qoder (`qodercli` / IDE)** | `setup qoder` | `qodercli -p` | `--yolo` | `--permission-mode accept_edits` | 宿主侧支持 `qodercli mcp add` / Qoder IDE MCP JSON 与 `.qoder/skills/`；只读角色使用 `--permission-mode dont_ask`。 |
| **其他 MCP Harness** | `setup generic` / `mcp-config` | 自定义 `tools[]` | 自定义 `accessArgs.write` | 自定义 `accessArgs.write` | 任何支持标准 stdio MCP 与 Agent Skills 的客户端（OpenCode、Cline、Windsurf 等）均可直接接入。 |

初始化后可随时用 `policy` 命令一键切换单个或全部内置工具的写策略：

```powershell
agent-wrangler policy codex safe
agent-wrangler policy claude full
agent-wrangler policy all safe
```

---

## MCP 工具与内置角色

### MCP 工具一览

| MCP 工具 | 用途 |
| --- | --- |
| `wrangle_agent` | 按配置角色调度外部 CLI，自动维护槽位会话与权限，返回带元数据头的结果及 `structuredContent`；`tools/list` 描述与 `role` 枚举随 `config.json` 热更新。 |
| `wrangle_list_roles` | 返回当前配置路径、所有工具与角色定义、权限与默认参数；可选传 `workdir` 查看该项目已保存的会话槽位。 |
| `wrangle_check` | 校验配置并对全部已配置 CLI 工具执行二进制探测（解析路径、Windows 垫片目标与 `--version`）。 |
| `wrangle_reset_slot` | 经 `security.allowedRoots` 白名单校验后清空指定项目的某个会话槽位，使下次委派从全新会话开始。 |

### 内置角色与槽位映射

| 角色 | 绑定工具 | 会话槽位 | 权限 | 适用场景 |
| --- | --- | --- | --- | --- |
| `planning` | `antigravity` | `planning` | `readonly` | 复杂需求拆解、架构权衡与实现方案规划 |
| `review` | `antigravity` | `planning` | `readonly` | 对代码改动或方案做深度只读审查（自动续接 `planning` 会话） |
| `execution` | `codex` | `execution` | `write` | 方案明确后的跨文件代码实现 |
| `rework` | `codex` | `execution` | `write` | 按审查意见进行针对性整改（自动续接 `execution` 会话） |
| `claude_exec` | `claude` | `claude_exec` | `write` | 复杂重构、棘手排障或高难度实现（API Key） |
| `second_opinion` | `claude` | `second_opinion` | `readonly` | 对关键架构方案或代码改动做跨模型只读交叉审查 |
| `cursor_exec` | `cursor` | `cursor_exec` | `write` | 仓库级检索与局部快速编码修改 |
| `qoder_exec` | `qoder` | `qoder_exec` | `write` | 工程级上下文理解、多文件开发与重构 |

---

## 常用 CLI 命令

```powershell
agent-wrangler init --root C:\git [--presets <list|all>] [--host <host>] [--write-policy <spec>]
agent-wrangler policy <tool|all> <full|safe>              # 随时切换单个或全部工具的写权限策略
agent-wrangler check                                      # 校验配置并探测本机 CLI 与版本
agent-wrangler test <antigravity|codex|claude|cursor|qoder>  # 隔离 4 步新建 + 恢复记忆端到端测试
agent-wrangler preview                                    # 预览主代理实际看到的 wrangle_agent 描述
agent-wrangler run --role planning --workdir C:\git\my-repo --prompt "Review project architecture"
agent-wrangler mcp-config --format all                    # 导出 JSON / Codex TOML / 各家 CLI 注册命令
agent-wrangler install-skill --target all --scope user    # 安装通用 Skill 到全部宿主目录
agent-wrangler setup <agy|claude|codex|cursor|qoder|generic> --root C:\git
```

---

## 配置路径、安全与开发

- **配置查找优先级**：`--config <path>` → `AGENT_WRANGLER_CONFIG` → `~/.agent-wrangler/config.json`。
- **项目级会话目录**：`<workdir>/.agent-wrangler/sessions.json`（建议加入 `.gitignore`）。
- **安全边界**：`security.allowedRoots` 必填且经 `realpath` 校验；全部外部 CLI 以 `shell: false` 启动；严禁在 `prompt` 中写入 API Key、Token 或密码；同槽位角色强制绑定相同 `tool` 与 `access`。
- **开发校验**：

```powershell
npm run typecheck
npm run build
npm test
```

更多说明见 [ROADMAP.md](./ROADMAP.md)、[CONTRIBUTING.md](./CONTRIBUTING.md) 与 [CHANGELOG.md](./CHANGELOG.md)。

## License

[MIT](./LICENSE) © 2026 gepeiyu
