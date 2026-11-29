# DSH Agent Wrangler (`dsh-agent-wrangler`)

在不依赖任何第三方插件的前提下，基于 DeepSeek Harness（DSH）官方能力实现本地编码 CLI Agent 调度插件：

- **用户自定义外部 Agent**：通过配置文件或原生设置页接入 Antigravity (`agy`)、Codex (`codex`)、Claude Code (`claude`)、Cursor (`agent`) 或任意支持 headless 模式的 CLI。
- **角色映射与会话连续性**：通过 `wrangle_agent` 按角色（如 `planning` / `execution` / `review` / `rework`）调度外部 Agent，同槽位角色自动复用会话上下文（例如 `review` 复用 `planning` 槽位、`rework` 复用 `execution` 槽位）；会话失效时精准识别并自动降级为新建会话。
- **主代理按需决策**：插件不硬编码流水线，主代理依据工具与角色描述自主决定是否调度及阶段组合。
- **权限与目录安全**：强制 `security.allowedRoots` 白名单 + `realpath` 防符号链接逃逸；角色级 `readonly` / `write` 权限映射 + 只读角色 Git 工作区变更比对告警；全程 `shell: false`（内置 Windows `.cmd` 垫片安全解析，兼容 `.exe` 与 Node 脚本垫片）。
- **原生 DSH 设置页（热重载）**：单包双端（Host + Client），通过 DSH 原生 `settings.section` 插槽在设置左侧新增独立一级菜单「Agent Wrangler」，经 `/wrangler` loopback RPC 实现一键预设、二进制检测、临时目录新建+恢复端到端测试、主模型描述预览，保存即热更新 `wrangle_agent`，无需重启 DSH。

---

## 快速安装

### 方式一：通过 `dsh plugin` 安装（需本机已安装 `pnpm`）

```bash
# 从 GitHub 安装到指定 DSH Profile（如 desktop 或 web）
dsh plugin --profile desktop add github:gepeiyu/dsh-agent-wrangler

# 或从本地克隆目录安装
dsh plugin --profile desktop add ./dsh-agent-wrangler
```

本包已在 `package.json` 中声明 `dsh.bundle.patch`（`./cordis.patch.yml`）与 `dsh.client`，安装后会自动加入 `dsh.profile.bundles` 并挂载 Host 工具与浏览器设置页。

### 方式二：从源码构建并本地挂载（无 `pnpm` 环境）

```bash
git clone https://github.com/gepeiyu/dsh-agent-wrangler.git
cd dsh-agent-wrangler
npm install
npm run build
```

然后将其链接/安装到你的 DSH Profile 目录（例如 `~/.dsh/profiles/desktop/`），并在该 Profile 的 `cordis.patch.yml` 中新增：

```yaml
- insert:
    - id: dsh-agent-wrangler
      name: 'dsh-agent-wrangler'
```

---

## 首次配置

配置文件默认路径为：

```
$DSH_HOME/plugins/dsh-agent-wrangler/config.json   # 默认 ~/.dsh/plugins/dsh-agent-wrangler/config.json
```

也可通过环境变量 `DSH_AGENT_WRANGLER_CONFIG` 指定自定义路径。

### 方式 A：通过 DSH 原生设置页配置（推荐）

1. 启动 DSH Web / Desktop，打开 **设置 → Agent Wrangler**。
2. 首次启动若尚无 `config.json`，页面会显示引导卡片：填入允许外部 Agent 访问的项目根目录（`allowedRoots`），点击 **「使用推荐预设初始化」**。
3. 可分别点击每个工具的 **「检测」**（检查路径与 `--version`）和 **「测试」**（在隔离临时目录执行“新建会话记口令 → 恢复会话验证口令”）。
4. 在底部 **「主模型描述预览」** 核对模型实际看到的工具描述后，点击 **「保存并热生效」**。

### 方式 B：通过内置 CLI 初始化与自检

```bash
# 生成包含预设的初始 config.json
npx dsh-agent-wrangler init --root /path/to/projects --presets agy,codex,claude

# 校验配置并探测本机 CLI 路径与版本
npx dsh-agent-wrangler check

# 在隔离临时目录运行新建 + 恢复端到端测试
npx dsh-agent-wrangler test codex

# 预览主模型看到的 wrangle_agent 工具描述
npx dsh-agent-wrangler preview
```

---

## CLI 适配与实测状态

| 工具 | 命令 | 已验证版本（Windows） | Windows 垫片支持 | 只读 / 可写预设 | 会话 ID 提取 |
| --- | --- | --- | --- | --- | --- |
| Antigravity | `agy` | `1.5.20` | 原生 `.exe` | `--mode plan` / `--dangerously-skip-permissions` | JSON `conversation_id` |
| Codex | `codex` | `codex-cli 0.114.0` | `.cmd` → `node codex.js`（无 shell） | `--sandbox read-only` / `--sandbox workspace-write` | JSONL `thread_id` + 正则兜底，`--output-last-message` 抽结果，stdin 传 prompt |
| Claude Code | `claude` | `2.1.251 (Claude Code)` | `.cmd` → `claude.exe`（无 shell） | `--permission-mode plan` / `--permission-mode acceptEdits` | JSON `session_id`，结果路径 `result`，stdin 传 prompt |
| Cursor | `agent` | 待安装验证 | 原生 / 垫片 | `[]` / `--force` | JSON `chatId` |

> 各外部 CLI 的无头调用依赖本机已完成的交互式登录态（例如分别执行过 `agy` / `codex` / `claude` 登录）。

---

## 使用示例（与主代理对话）

- **简单任务（主代理直接处理，不调度外部 Agent）**：
  > “帮我把 `.env.example` 里的 `API_PORT` 改成 `8080`。”
- **显式指定或复杂任务（按需调度并复用会话）**：
  > “帮我设计导出功能的架构方案，再让 Codex 实现，最后用 Antigravity 审查。”
- **重置槽位会话**：
  > “换个思路重新设计导出方案，重置 planning 会话。”

每个项目的会话槽位保存在 `<workdir>/.dsh-agent-wrangler/sessions.json`，建议将 `.dsh-agent-wrangler/` 加入项目 `.gitignore`。删除该目录即可重置该项目全部槽位。

---

## 开发与测试

```bash
npm install
npm run typecheck   # Host + Client 双端严格类型检查
npm run build       # 构建 dist/host.js、dist/cli.js 与 DSH lazy-CJS dist/client.js
npm test            # 运行全部 Vitest 单元与集成测试（覆盖 §14-A 全部确定性验收项）
```

---

## 安全须知

1. `security.allowedRoots` 为必填项，不存在“允许任意目录”的默认配置；每次调用均通过 `realpath` 校验防止符号链接逃逸与兄弟前缀目录穿透。
2. 绕过权限参数（如 `--dangerously-skip-permissions`、`--force`）仅允许配置在 `accessArgs.write` 中；加载与设置页均会给出显著警告。
3. 同一 `sessionSlot` 下的所有角色必须绑定相同 `tool` 与 `access`，防止只读/可写角色混用或覆盖会话上下文。

## License

MIT
