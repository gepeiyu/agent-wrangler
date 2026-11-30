# Agent Wrangler (`dsh-agent-wrangler`)

面向 **Antigravity**（App / IDE / `agy` CLI）的纯 Node.js **MCP Server + 原生 Plugin + CLI 工具**，由 Antigravity 作为第一方合规主控大脑负责**规划（Planning）、审查（Review）与调度决策**，按需通过标准 stdio MCP 委派本机的 **Codex CLI**、**Claude Code CLI（第三方 API Key）**、**Cursor CLI (`agent`)** 执行编码、针对性整改与跨模型交叉复核。

- **标准 stdio MCP Server（`@modelcontextprotocol/sdk`）**：提供 `wrangle_agent`、`wrangle_list_roles`、`wrangle_check`、`wrangle_reset_slot` 四个工具；按 `config.json` mtime 自动热重载角色与描述，透传 MCP `notifications/cancelled` 取消信号中断外部子进程树。
- **Antigravity 原生 Plugin（`antigravity-plugin/`）**：开箱打包 `plugin.json`、`mcp_config.json`、精简护栏 `rules/AGENTS.md` 与渐进披露工作流 `skills/agent-wrangler/SKILL.md`，通过 `agy plugin validate --strict` 严格校验。
- **按角色映射与会话连续性**：同槽位角色自动复用外部会话上下文（例如 `rework` 自动复用 `execution` 的 Codex 会话）；会话失效时精准识别并降级为新建会话，同时在元数据头中如实标注 `fallback=true`。
- **目录安全与只读防护**：强制 `security.allowedRoots` 白名单 + `realpath` 防符号链接/兄弟前缀目录逃逸；角色级 `readonly` / `write` 权限映射 + 只读角色 Git 工作区前后变更告警；全程 `shell: false`（内置 Windows `.cmd` 垫片安全解析，兼容 `.exe` 与 Node 脚本垫片）。
- **零 DSH 依赖且平滑兼容旧配置**：已彻底移除 DSH Host/Client/Cordis/React/esbuild 耦合；新建配置默认写入 `~/.agent-wrangler/config.json`，项目会话默认存于 `<workdir>/.agent-wrangler/sessions.json`，同时自动兼容读取历史 `~/.dsh/plugins/dsh-agent-wrangler/config.json` 与 `<workdir>/.dsh-agent-wrangler/sessions.json`。

---

## 快速安装与一键接入 Antigravity

### 方式一：源码构建 + 一键注册到 `agy`（推荐）

```powershell
git clone https://github.com/gepeiyu/dsh-agent-wrangler.git
cd dsh-agent-wrangler
npm install
npm run build

# 一键初始化 ~/.agent-wrangler/config.json（如不存在）并注册本地 MCP 到 agy
node dist/cli.js setup-agy --root C:\git --presets codex,claude

# 检查 MCP 注册状态
agy mcp list
```

### 方式二：全局链接 + 安装 Antigravity 原生 Plugin

如果你希望在 Antigravity 中同时自动加载 MCP 配置、精简护栏规则与编排 Skill：

```powershell
npm install
npm run build
npm link

# 初始化配置并自检
agent-wrangler init --root C:\git --presets codex,claude
agent-wrangler check

# 安装原生 Antigravity Plugin（打包 mcp_config.json + rules/AGENTS.md + skills/agent-wrangler/SKILL.md）
agy plugin install ./antigravity-plugin
```

> `antigravity-plugin/mcp_config.json` 使用全局命令 `agent-wrangler-mcp`，通过 `npm link`（或全局安装）将其暴露到 `PATH` 后即可直接生效；若未执行 `npm link`，请优先使用方式一的 `setup-agy` 注册绝对路径。

---

## 合规架构与四家条款边界说明

本仓库已从早期的「DSH 主控调用 Antigravity 无头 CLI」彻底演进为 **「Antigravity 原生第一方主控 + 合规外部执行器」** 架构，以尊重各厂商服务条款边界：

| 角色 / 工具 | 使用方式 | 合规边界说明 |
| --- | --- | --- |
| **Antigravity**（主控大脑） | 用户直接在 Antigravity App / IDE / `agy` CLI 中交互 | 第一方原生入口；负责需求澄清、方案规划（Planning）、常规代码审查（Review）与调度决策。**默认不作为外部无头子代理被第三方外壳驱动**；仓库中保留的 `antigravity` 预设仅作可选扩展，注明需配合 `GEMINI_API_KEY` 或 Vertex AI 合规凭证使用。 |
| **Codex CLI**（默认执行 / 整改） | 本机 `codex exec` 无头执行（`execution` / `rework`） | 适合个人自用场景，在授权工作区内执行方案明确的代码修改与审查整改，通过 `--sandbox read-only / workspace-write` 区分权限。 |
| **Claude Code CLI**（默认复杂实现 / 交叉复核） | 本机 `claude -p` 无头执行（`claude_exec` / `second_opinion`） | **要求使用用户自备的第三方 API Key / 兼容接口或按量计费 API Key**，避免在外部编排器中套用受限消费级订阅 OAuth。 |
| **Cursor CLI (`agent`)**（可选） | 本机 `agent -p` 无头执行 | 保留在 `TOOL_PRESETS` 中供已安装并合规授权的用户按需启用。 |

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

启动 `agent-wrangler-mcp` 后向 Antigravity 暴露以下 4 个标准 MCP 工具：

| MCP 工具 | 用途 |
| --- | --- |
| `wrangle_agent` | 按配置的角色调度外部 CLI，自动维护槽位会话与权限，返回带元数据头的结果及 `structuredContent`；`tools/list` 描述与 `role` 枚举随 `config.json` 热更新。 |
| `wrangle_list_roles` | 返回当前配置路径、所有工具与角色定义、权限与默认参数；可选传 `workdir` 同时查看该项目已保存的会话槽位。 |
| `wrangle_check` | 校验配置并对全部已配置 CLI 工具执行二进制探测（解析路径、Windows 垫片目标与 `--version`）。 |
| `wrangle_reset_slot` | 经 `security.allowedRoots` 白名单校验后清空指定项目的某个会话槽位，使下一次委派从全新会话开始。 |

---

## 常用 CLI 命令

```powershell
# 1. 生成默认预设（codex + claude）配置文件到 ~/.agent-wrangler/config.json
agent-wrangler init --root C:\git --presets codex,claude

# 2. 校验配置并探测本机外部 CLI 路径、Windows 垫片与版本
agent-wrangler check

# 3. 在隔离临时目录执行 4 步端到端测试（新建会话记口令 → 提取 sessionId → 恢复会话 → 校验记忆）
agent-wrangler test codex
agent-wrangler test claude

# 4. 预览 Antigravity 实际看到的 wrangle_agent 工具描述与描述质量检查提示
agent-wrangler preview

# 5. 从命令行直接调试一次角色委派
agent-wrangler run --role second_opinion --workdir C:\git\my-repo --prompt "请只读审查 README.md"

# 6. 初始化配置（如缺失）并向 agy CLI 注册 agent-wrangler MCP Server
agent-wrangler setup-agy --root C:\git --presets codex,claude
```

*(兼容别名 `dsh-agent-wrangler` 同样保留并指向 `dist/cli.js`。)*

---

## 默认角色与推荐工作流

默认预设（`codex` + `claude`）提供 4 个开箱角色：

| 角色 | 绑定工具 | 会话槽位 | 权限 | 适用场景 |
| --- | --- | --- | --- | --- |
| `execution` | `codex` | `execution` | `write` | Antigravity 规划完成后，执行跨文件代码修改 |
| `rework` | `codex` | `execution` | `write` | 按 Antigravity 审查意见整改（自动续接 `execution` 会话） |
| `claude_exec` | `claude` | `claude_exec` | `write` | 复杂重构、棘手排障或高难度实现（第三方 Key） |
| `second_opinion` | `claude` | `second_opinion` | `readonly` | 对关键架构方案或代码改动做跨模型只读交叉审查 |

---

## CLI 适配与实测状态

| 工具 | 命令 | Windows 垫片支持 | 只读 / 可写预设 | 会话 ID 与结果提取 |
| --- | --- | --- | --- | --- |
| Codex | `codex` | `.cmd` → `node codex.js`（`shell: false`） | `--sandbox read-only` / `--sandbox workspace-write` | JSONL `thread_id` + 正则兜底，`--output-last-message` 抽结果，stdin 传 prompt |
| Claude Code | `claude` | `.cmd` → `claude.exe`（`shell: false`） | `--permission-mode plan` / `--permission-mode acceptEdits` | JSON `session_id`，结果路径 `result`，stdin 传 prompt |
| Cursor | `agent` | 原生 / 垫片 | `[]` / `--force` | JSON `chatId`，stdout 抽结果 |
| Antigravity（可选） | `agy` | 原生 `.exe` | `--mode plan` / `--dangerously-skip-permissions` | JSON `conversation_id`（仅在合规使用 `GEMINI_API_KEY` / Vertex AI 时按需选用） |

---

## 开发与校验

```powershell
npm install
npm run typecheck         # TypeScript 严格类型检查
npm run build             # 编译输出到 dist/
npm test                  # 运行全部 Vitest 单元、流程与 MCP stdio 集成测试
npm run validate:plugin   # 执行 agy plugin validate ./antigravity-plugin --strict
```

---

## 安全须知

1. `security.allowedRoots` 为必填项，不存在“允许任意目录”的默认配置；每次委派与槽位重置均通过 `realpath` 校验防止符号链接逃逸与兄弟前缀目录穿透。
2. 严禁在 `prompt` 中传递 API Key、Token 或密码；所有 CLI 子进程均以 `shell: false` 启动，杜绝命令注入。
3. 绕过权限参数（如 `--dangerously-skip-permissions`、`--force`）仅应谨慎用于 `accessArgs.write`，配置加载器会对危险参数输出显式告警。
4. 同一 `sessionSlot` 下的所有角色必须绑定相同的 `tool` 与 `access`，防止只读/可写角色混用或污染会话上下文。

## License

MIT
