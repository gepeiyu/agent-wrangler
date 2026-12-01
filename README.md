# Agent Wrangler (`agent-wrangler`)

面向**任意支持 MCP 的 Agent / Harness**（Antigravity、Claude Code、Codex、Cursor、Qoder、OpenCode、DSH 或自定义客户端）的纯 Node.js **通用 MCP Server + 开放标准 Agent Skill + CLI 工具**。

无论你使用哪一款主控 Agent / Harness，都可以加载同一个 `agent-wrangler` MCP Server 与 `skills/agent-wrangler/SKILL.md`，按角色调度本机已安装的任意无头编码 CLI Agent——包括 **Antigravity (`agy`)**、**Codex (`codex`)**、**Claude Code (`claude`)**、**Cursor (`agent`)**、**Qoder (`qodercli`)** 或任意自定义 CLI。

- **标准 stdio MCP Server（`@modelcontextprotocol/sdk`）**：提供 `wrangle_agent`、`wrangle_list_roles`、`wrangle_check`、`wrangle_reset_slot` 四个工具；按 `config.json` mtime 自动热重载角色与描述，透传 MCP `notifications/cancelled` 取消信号中断外部子进程树。
- **开放标准通用 Agent Skill（`skills/agent-wrangler/SKILL.md`）**：宿主无关的渐进披露编排 SOP，原生兼容 `npx skills add`、`~/.agents/skills/`、`.agents/skills/` 以及 Claude Code / Codex / Antigravity / Cursor / Qoder 各家技能目录。
- **多宿主一键接入（`setup` / `mcp-config` / `install-skill`）**：一等支持 `agy`、`claude`、`codex`、`cursor`、`qoder` 与 `generic`（任意 MCP 宿主）；同时保留 `antigravity-plugin/` 作为可选的 `agy plugin install` 打包层（与根目录 `SKILL.md` 逐字节同步）。
- **按角色映射与会话连续性**：同槽位角色自动复用外部会话上下文（例如 `review` 复用 `planning` 的 `agy` 会话、`rework` 复用 `execution` 的 `codex` 会话）；会话失效时精准识别并降级为新建会话，同时在元数据头中如实标注 `fallback=true`。
- **目录安全与只读防护**：强制 `security.allowedRoots` 白名单 + `realpath` 防符号链接/兄弟前缀目录逃逸；角色级 `readonly` / `write` 权限映射 + 只读角色 Git 工作区前后变更告警；全程 `shell: false`（内置 Windows `.cmd` 垫片安全解析，兼容 `.exe` 与 Node 脚本垫片）。
- **零宿主框架依赖且平滑兼容旧配置**：新建配置默认写入 `~/.agent-wrangler/config.json`，项目会话默认存于 `<workdir>/.agent-wrangler/sessions.json`，同时自动兼容读取历史 `~/.dsh/plugins/dsh-agent-wrangler/config.json` 与 `<workdir>/.dsh-agent-wrangler/sessions.json`。

---

## 快速安装与多宿主一键接入

先拉取并构建仓库（或执行 `npm link` 将 `agent-wrangler` / `agent-wrangler-mcp` 暴露到 `PATH`）：

```powershell
git clone https://github.com/gepeiyu/agent-wrangler.git
cd agent-wrangler
npm install
npm run build
```

### 方式一：按主控宿主一键接入（初始化配置 + 注册 MCP + 安装通用 Skill）

`setup <host>` 在尚未创建配置文件时会自动按宿主挑选**互补预设**（避免主控默认调用自己），随时可通过 `--presets` 显式覆盖：

```powershell
# 1. Antigravity (agy) 作为主控（默认互补预设：codex,claude）
node dist/cli.js setup agy --root C:\git
# （兼容别名：setup-agy；可选叠加原生打包插件：agy plugin install ./antigravity-plugin）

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

> 所有 `setup` 命令均支持 `--scope user|project|local`、`--presets <list|all>`、`--no-skill`、`--print-only`（仅预览不落盘/不执行注册）、`--use-global-bin`（配合 `npm link` 使用全局命令名 `agent-wrangler-mcp`）。

### 方式二：单独导出 MCP 配置片段 + 安装通用 Skill

```powershell
# 1. 初始化通用配置（默认 antigravity,codex,claude；传 --presets all 一键启用全部 5 家）
node dist/cli.js init --root C:\git --presets antigravity,codex,claude

# 2. 导出 MCP 配置片段（支持 json / toml / cli / all）
node dist/cli.js mcp-config --format all

# 3. 安装开放标准通用 Skill 到任意目标（agents / agy / claude / codex / cursor / qoder / all / --dir <path>）
node dist/cli.js install-skill --target agents --scope user
node dist/cli.js install-skill --target all --scope user

# 或直接通过开放 Agent Skills CLI 安装：
npx skills add gepeiyu/agent-wrangler -g
```

---

## 合规架构与各家条款边界说明

本工具遵循**「仅调用未修改的官方本地 CLI + 尊重各家服务条款与权限边界」**原则，支持任意合法宿主与任意合规本地执行器自由组合：

| 工具 / CLI | 可做宿主 | 可做执行器 | 合规与使用边界说明 |
| --- | --- | --- | --- |
| **Antigravity (`agy`)** | 支持（`setup agy` / 可选 `antigravity-plugin`） | 支持（`agy -p`） | Google 最新条款明确允许其他 harness 通过受支持接口调用**未修改的官方 `agy` 无头模式**作为工具/子代理；严禁抽离 OAuth 凭据直连、改造成纯模型代理（raw model proxy）或账号拼车。 |
| **Codex CLI (`codex`)** | 支持（`setup codex`） | 支持（`codex exec`） | 适合个人自用场景，在授权工作区内通过 `--sandbox read-only / workspace-write` 区分权限执行代码修改与整改。 |
| **Claude Code (`claude`)** | 支持（`setup claude`） | 支持（`claude -p`） | 作为被调执行器时，**要求使用用户自备的按量计费 API Key 或第三方兼容 API Key**，避免在外部编排器中套用受限消费级订阅 OAuth。 |
| **Cursor (`agent`)** | 支持（`setup cursor`） | 支持（`agent -p --trust`） | 宿主侧自动合并 `~/.cursor/mcp.json`（或 `.cursor/mcp.json`）并安装 `.cursor/skills/`；执行器侧使用 `--mode plan`（只读）与 `--force`（可写）。 |
| **Qoder (`qodercli` / IDE)** | 支持（`setup qoder`） | 支持（`qodercli -p`） | 宿主侧支持 `qodercli mcp add` / Qoder IDE MCP JSON 与 `.qoder/skills/`；执行器侧使用 `--permission-mode dont_ask`（只读）与 `--permission-mode accept_edits`（可写，按需可在配置中改为 `--yolo`）。 |
| **其他 MCP Harness** | 支持（`setup generic` / `mcp-config`） | 支持自定义 `tools[]` | 任何支持标准 stdio MCP 与 Agent Skills 的客户端（OpenCode、DSH、Cline、Windsurf、自定义框架等）均可直接接入。 |

---

## 配置与状态路径（平滑兼容）

### 配置文件查找优先级

1. 命令行显式传入 `--config <path>`
2. 环境变量 `AGENT_WRANGLER_CONFIG`
3. 兼容环境变量 `DSH_AGENT_WRANGLER_CONFIG`
4. 默认路径 `~/.agent-wrangler/config.json`（读取时若不存在，自动兼容读取 `$DSH_HOME/plugins/dsh-agent-wrangler/config.json` 或 `~/.dsh/plugins/dsh-agent-wrangler/config.json`；`init` 新建默认写入 `~/.agent-wrangler/config.json`）

### 项目级会话目录

- 新项目默认创建 `<workdir>/.agent-wrangler/sessions.json`（建议将 `.agent-wrangler/` 加入项目 `.gitignore`）。
- 若老项目已存在 `<workdir>/.dsh-agent-wrangler/sessions.json` 且尚未创建新目录，则自动沿用旧目录，避免迁移丢会话。

---

## MCP 工具一览

启动 `agent-wrangler-mcp` 后向任意 MCP 宿主暴露以下 4 个标准工具：

| MCP 工具 | 用途 |
| --- | --- |
| `wrangle_agent` | 按配置的角色调度外部 CLI，自动维护槽位会话与权限，返回带元数据头的结果及 `structuredContent`；`tools/list` 描述与 `role` 枚举随 `config.json` 热更新。 |
| `wrangle_list_roles` | 返回当前配置路径、所有工具与角色定义、权限与默认参数；可选传 `workdir` 同时查看该项目已保存的会话槽位。 |
| `wrangle_check` | 校验配置并对全部已配置 CLI 工具执行二进制探测（解析路径、Windows 垫片目标与 `--version`）。 |
| `wrangle_reset_slot` | 经 `security.allowedRoots` 白名单校验后清空指定项目的某个会话槽位，使下一次委派从全新会话开始。 |

---

## 常用 CLI 命令

```powershell
# 1. 初始化配置（默认 antigravity,codex,claude；支持 --host <host> 或 --presets all）
agent-wrangler init --root C:\git
agent-wrangler init --root C:\git --presets all

# 2. 校验配置并探测本机外部 CLI 路径、Windows 垫片与版本
agent-wrangler check

# 3. 在隔离临时目录执行 4 步端到端测试（新建会话记口令 → 提取 sessionId → 恢复会话 → 校验记忆）
agent-wrangler test antigravity
agent-wrangler test codex
agent-wrangler test claude
agent-wrangler test cursor
agent-wrangler test qoder

# 4. 预览主代理实际看到的 wrangle_agent 工具描述与描述质量检查提示
agent-wrangler preview

# 5. 从命令行直接调试一次角色委派
agent-wrangler run --role planning --workdir C:\git\my-repo --prompt "请只读分析 README.md 并给出结构改进建议"

# 6. 输出任意宿主可用的 MCP 配置（JSON / Codex TOML / 各家 CLI 命令）
agent-wrangler mcp-config --format all

# 7. 安装通用 Skill 到标准目录或指定宿主
agent-wrangler install-skill --target all --scope user

# 8. 一键接入指定宿主（agy / claude / codex / cursor / qoder / generic）
agent-wrangler setup claude --root C:\git
```

*(兼容别名 `dsh-agent-wrangler` 与 `setup-agy` 均完整保留。)*

---

## 内置角色与槽位映射

按启用的预设自动生成对应开箱角色：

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

## CLI 适配一览

| 工具 | 命令 | Windows 垫片支持 | 只读 / 可写预设 | 会话 ID 与结果提取 |
| --- | --- | --- | --- | --- |
| Antigravity | `agy` | 原生 `.exe` | `--mode plan` / `--dangerously-skip-permissions` | JSON `conversation_id` + `response`（带 stdout 兜底），`--conversation` 恢复 |
| Codex | `codex` | `.cmd` → `node codex.js`（`shell: false`） | `--sandbox read-only` / `--sandbox workspace-write` | JSONL `thread_id` + 正则兜底，`--output-last-message` 抽结果，stdin 传 prompt |
| Claude Code | `claude` | `.cmd` → `claude.exe`（`shell: false`） | `--permission-mode plan` / `--permission-mode acceptEdits` | JSON `session_id` + `result`，stdin 传 prompt，`--resume` 恢复 |
| Cursor | `agent` | 原生 / 垫片 | `--mode plan` / `--force`（含 `--trust`） | JSON `session_id`（正则兼容 `chatId`）+ `result`，`--resume` 恢复 |
| Qoder | `qodercli` | 原生 / 垫片 | `--permission-mode dont_ask` / `--permission-mode accept_edits` | JSON `session_id` + `result`，`--resume` 恢复 |

---

## 开发与校验

```powershell
npm install
npm run typecheck         # TypeScript 严格类型检查
npm run build             # 编译输出到 dist/
npm test                  # 运行全部 Vitest 单元、集成、预设与 MCP 测试
npm run validate:plugin   # 执行 agy plugin validate ./antigravity-plugin --strict
```

---

## 安全须知

1. `security.allowedRoots` 为必填项，不存在“允许任意目录”的默认配置；每次委派与槽位重置均通过 `realpath` 校验防止符号链接逃逸与兄弟前缀目录穿透。
2. 严禁在 `prompt` 中传递 API Key、Token 或密码；所有 CLI 子进程均以 `shell: false` 启动，杜绝命令注入。
3. 绕过权限参数（如 `--dangerously-skip-permissions`、`--force`、`--yolo`）仅应谨慎用于 `accessArgs.write`，配置加载器会对危险参数输出显式告警。
4. 同一 `sessionSlot` 下的所有角色必须绑定相同的 `tool` 与 `access`，防止只读/可写角色混用或污染会话上下文。

## License

MIT
