<div align="center">

<img src="./assets/logo.svg" alt="Agent Wrangler Logo" width="108" height="108" />

# Agent Wrangler

**面向任意 Agent / Harness 的通用多 Agent 编排 MCP Server + Agent Skill + CLI**

从**任意支持 MCP 的主控 Agent 或 Harness**出发，按角色调度本机的 **Antigravity (`agy`)**、**Codex**、**Claude Code**、**Cursor (`agent`)**、**Qoder (`qodercli`)** 或任意自定义无头编码 CLI，具备会话槽位连续性、目录白名单与只读防护。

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

- **真正宿主无关（Host-Agnostic）**：同一套标准 stdio MCP Server（`@modelcontextprotocol/sdk`）+ 通用 Skill 可直接接入 **Antigravity**、**Claude Code**、**Codex CLI**、**Cursor**、**Qoder**、**OpenCode**、**DSH** 或任意自定义 MCP 宿主。
- **开放标准通用 Agent Skill（`skills/agent-wrangler/SKILL.md`）**：渐进披露的宿主中立编排 SOP，原生兼容 `npx skills add`、`~/.agents/skills/`、`.agents/skills/` 及各家客户端技能目录。
- **多宿主一键接入（`setup` / `mcp-config` / `install-skill`）**：一等支持 `agy`、`claude`、`codex`、`cursor`、`qoder` 与 `generic`；同时保留 `antigravity-plugin/` 作为可选的 `agy plugin install` 打包层（与根目录 `SKILL.md` 逐字节同步）。
- **按角色映射与会话连续性**：同槽位角色自动复用外部会话上下文（例如 `review` 自动续接 `planning` 的 `agy` 会话、`rework` 自动续接 `execution` 的 `codex` 会话）；上游会话失效时精准识别并降级为新建会话，同时在元数据头中如实标注 `fallback=true`。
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
    H4["OpenCode / DSH / 任意 MCP 宿主"]
  end

  subgraph Core["agent-wrangler (通用 MCP + Skill)"]
    SK["skills/agent-wrangler/SKILL.md\n(通用编排 SOP)"]
    MCP["agent-wrangler-mcp\n(标准 stdio MCP Server)"]
    CFG["~/.agent-wrangler/config.json\n(工具 · 角色 · 目录白名单)"]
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

### 2. 按主控宿主一键接入（初始化配置 + 注册 MCP + 安装通用 Skill）

`setup <host>` 在尚未创建配置文件时会自动按宿主挑选**互补预设**（避免主控默认调用自己），随时可通过 `--presets` 显式覆盖：

```powershell
# 1. Antigravity (agy) 作为主控（默认互补预设：codex,claude；兼容别名 setup-agy）
node dist/cli.js setup agy --root C:\git

# 2. Claude Code 作为主控（默认互补预设：antigravity,codex）
node dist/cli.js setup claude --root C:\git

# 3. Codex CLI 作为主控（默认互补预设：antigravity,claude）
node dist/cli.js setup codex --root C:\git

# 4. Cursor 作为主控（自动安全合并 ~/.cursor/mcp.json 并安装 ~/.cursor/skills/agent-wrangler/SKILL.md）
node dist/cli.js setup cursor --root C:\git

# 5. Qoder（CLI 或 IDE）作为主控（调用 qodercli mcp add，未装 qodercli 时自动输出 Qoder IDE 可用 JSON，并安装 ~/.qoder/skills/）
node dist/cli.js setup qoder --root C:\git

# 6. 任意其他 MCP 宿主（OpenCode / DSH / Cline / Windsurf / 自定义 harness）
node dist/cli.js setup generic --root C:\git
```

> 常用选项：`--presets antigravity,codex,claude,cursor,qoder`（或 `--presets all`）、`--scope user|project|local`、`--print-only`、`--no-skill`、`--use-global-bin`。
>
> **开放 Skill CLI 安装**：也可以直接执行 `npx skills add gepeiyu/agent-wrangler -g`。
>
> **可选 Antigravity 打包插件**：Antigravity 用户还可按需执行 `agy plugin install ./antigravity-plugin`。

---

## 兼容性与各家条款边界说明

本工具遵循**「仅调用未修改的官方本地 CLI + 尊重各家服务条款与权限边界」**原则：

| 工具 / CLI | 可做宿主 | 可做执行器 | 合规与使用边界说明 |
| --- | --- | --- | --- |
| **Antigravity (`agy`)** | `setup agy` / 可选 `antigravity-plugin` | `agy -p` | Google 最新条款明确允许其他 harness 通过受支持接口调用**未修改的官方 `agy` 无头模式**作为工具/子代理；严禁抽离 OAuth 凭据直连、改造成纯模型代理（raw model proxy）或账号拼车。 |
| **Codex CLI (`codex`)** | `setup codex` | `codex exec` | 适合个人自用场景，在授权工作区内通过 `--sandbox read-only / workspace-write` 区分权限执行代码修改与整改。 |
| **Claude Code (`claude`)** | `setup claude` | `claude -p` | 作为被调执行器时，**要求使用用户自备的按量计费 API Key 或第三方兼容 API Key**，避免在外部编排器中套用受限消费级订阅 OAuth。 |
| **Cursor (`agent`)** | `setup cursor` | `agent -p --trust` | 宿主侧自动合并 `~/.cursor/mcp.json`（或 `.cursor/mcp.json`）并安装 `.cursor/skills/`；执行器侧使用 `--mode plan`（只读）与 `--force`（可写）。 |
| **Qoder (`qodercli` / IDE)** | `setup qoder` | `qodercli -p` | 宿主侧支持 `qodercli mcp add` / Qoder IDE MCP JSON 与 `.qoder/skills/`；执行器侧使用 `--permission-mode dont_ask`（只读）与 `--permission-mode accept_edits`（可写）。 |
| **其他 MCP Harness** | `setup generic` / `mcp-config` | 自定义 `tools[]` | 任何支持标准 stdio MCP 与 Agent Skills 的客户端（OpenCode、DSH、Cline、Windsurf 等）均可直接接入。 |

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
| `claude_exec` | `claude` | `claude_exec` | `write` | 复杂重构、棘手排障或高难度实现（第三方 Key） |
| `second_opinion` | `claude` | `second_opinion` | `readonly` | 对关键架构方案或代码改动做跨模型只读交叉审查 |
| `cursor_exec` | `cursor` | `cursor_exec` | `write` | 仓库级检索与局部快速编码修改 |
| `qoder_exec` | `qoder` | `qoder_exec` | `write` | 工程级上下文理解、多文件开发与重构 |

---

## 常用 CLI 命令

```powershell
agent-wrangler init --root C:\git [--presets antigravity,codex,claude | all] [--host <host>]
agent-wrangler check                                      # 校验配置并探测本机 CLI 与版本
agent-wrangler test <antigravity|codex|claude|cursor|qoder>  # 隔离 4 步新建 + 恢复记忆端到端测试
agent-wrangler preview                                    # 预览主代理实际看到的 wrangle_agent 描述
agent-wrangler run --role planning --workdir C:\git\my-repo --prompt "请只读分析项目架构"
agent-wrangler mcp-config --format all                    # 导出 JSON / Codex TOML / 各家 CLI 注册命令
agent-wrangler install-skill --target all --scope user    # 安装通用 Skill 到全部宿主目录
agent-wrangler setup <agy|claude|codex|cursor|qoder|generic> --root C:\git
```

---

## 配置路径、安全与开发

- **配置查找优先级**：`--config <path>` → `AGENT_WRANGLER_CONFIG` → `DSH_AGENT_WRANGLER_CONFIG` → `~/.agent-wrangler/config.json`（自动兼容读取历史 `~/.dsh/plugins/dsh-agent-wrangler/config.json`）。
- **项目级会话目录**：默认 `<workdir>/.agent-wrangler/sessions.json`（建议加入 `.gitignore`；兼容已有 `.dsh-agent-wrangler/`）。
- **安全边界**：`security.allowedRoots` 必填且经 `realpath` 校验；全部外部 CLI 以 `shell: false` 启动；严禁在 `prompt` 中写入 API Key、Token 或密码；同槽位角色强制绑定相同 `tool` 与 `access`。
- **开发校验**：

```powershell
npm run typecheck
npm run build
npm test
npm run validate:plugin
```

更多说明见 [CONTRIBUTING.md](./CONTRIBUTING.md)、[CHANGELOG.md](./CHANGELOG.md) 以及早期 DSH 阶段设计归档 [`docs/archive/dsh-agent-wrangler-design.md`](./docs/archive/dsh-agent-wrangler-design.md)。

## License

[MIT](./LICENSE) © 2026 gepeiyu
