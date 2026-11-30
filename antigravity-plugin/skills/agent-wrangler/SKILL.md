---
name: agent-wrangler
description: >-
  Orchestrate local headless coding CLI agents (Codex, Claude Code with
  third-party API key, Cursor) from Antigravity via agent-wrangler MCP tools.
  Activate when delegating cross-file coding execution, review-driven rework,
  complex refactoring, or read-only cross-model second opinions, or when
  inspecting/checking/resetting external agent session slots.
---

# Agent Wrangler 编排工作流

本 Skill 指导 Antigravity 作为第一方合规主控大脑，按需通过 `agent-wrangler` MCP 工具调度本机外部编码 CLI Agent（Codex / Claude Code / Cursor），形成 **「Antigravity 规划 → 外部 Agent 执行 → Antigravity 审查验证 → 针对性整改（rework）」** 闭环。

## 可用 MCP 工具

- `wrangle_agent`：按角色委派任务，自动维护项目级会话槽位（`.agent-wrangler/sessions.json`）与只读/可写权限。
- `wrangle_list_roles`：查看当前配置路径、可用角色、工具、权限；传 `workdir` 可查看该项目已有槽位。
- `wrangle_check`：校验配置并对本机外部 CLI 执行 `--version` 与 Windows 垫片探测。
- `wrangle_reset_slot`：经 `allowedRoots` 白名单校验后清空指定项目的会话槽位。

## 标准编排 SOP

### 1. 先评估是否需要委派（避免过度调度）

- **主代理自行完成**：简单单文件改动、改配置、修明显 bug、概念问答、需求分析、方案规划（Planning）与常规代码审查（Review）。
- **按需委派外部 Agent**：
  - `execution`（Codex，可写）：方案已明确后的跨文件代码实现。
  - `rework`（Codex，可写，共享 `execution` 槽位）：根据 Antigravity 审查意见做针对性整改。
  - `claude_exec`（Claude Code 第三方 Key，可写）：复杂重构、棘手排障或高难度实现。
  - `second_opinion`（Claude Code 第三方 Key，只读）：关键架构方案或大改动的跨模型只读交叉复核。

### 2. 环境不明确时先自检

首次在当前项目委派或怀疑环境异常时，先调用 `wrangle_list_roles(workdir)` 确认可用角色与槽位状态，或调用 `wrangle_check()` 检查本机 CLI 路径与版本。

### 3. 构造自包含 Prompt 并调用 `wrangle_agent`

外部 Agent 看不到当前 Antigravity 对话历史。调用 `wrangle_agent` 时：

- `workdir` 必须是项目绝对路径且位于 `security.allowedRoots` 内。
- `prompt` 必须自包含，建议包含 4 项：
  1. **明确目标**：要实现或修改什么。
  2. **涉及文件与边界**：具体文件路径、禁止改动的范围。
  3. **约束与规范**：类型要求、兼容性、代码风格。
  4. **验收标准**：需要跑哪些命令/测试以及期望输出。
- **严禁**在 `prompt` 中写入 API Key、Token、私钥或密码。

### 4. 主代理审查与闭环整改

1. 可写角色返回后，Antigravity 须自行检查 `git diff` 并运行构建/测试，不盲信外部 Agent 自述。
2. 若测试失败或审查发现缺陷，整理清晰的问题清单后调用 `wrangle_agent(role="rework", ...)`；因 `rework` 与 `execution` 共享同一槽位，Codex 会自动续接原会话上下文。
3. 涉及关键安全/架构变更时，可调用只读角色 `second_opinion` 获取跨模型独立审查意见。
4. 需要彻底切换思路或上下文污染时，调用 `wrangle_reset_slot` 或在 `wrangle_agent` 中传 `resetSession: true`。

### 5. 必须关注的返回元数据头

每次 `wrangle_agent` 返回首行均包含元数据头，例如：

```text
[wrangle role=execution tool=codex access=write slot=execution session=thr-xxx reused=true fallback=false truncated=false durationMs=12450]
```

- **`fallback=true`**：原外部会话失效并已自动新建会话，外部 Agent 丢失了历史上下文；若后续需要依赖前文细节，须在下次 `prompt` 中主动补齐背景。
- **`truncated=true`**：输出超过 `maxOutputChars` 已截断，建议直接读取项目文件或跑测试查看完整信息。
- **`[warning] Readonly role ... modified workspace files`**：只读角色意外改动了工作区文件，须立即检查 `git status` / `git diff` 决定保留或回滚。
