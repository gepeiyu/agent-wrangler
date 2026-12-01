---
name: agent-wrangler
description: >-
  Orchestrate local headless coding CLI agents (Antigravity/agy, Codex, Claude
  Code, Cursor, Qoder, or custom CLIs) from any MCP-compatible host agent or
  harness via agent-wrangler MCP tools. Activate when delegating planning,
  cross-file coding execution, code review, review-driven rework, complex
  refactoring, or read-only cross-model second opinions, or when
  inspecting/checking/resetting external agent session slots.
---

# Agent Wrangler 通用多 Agent 编排工作流

本 Skill 适用于**任意支持 MCP 的主代理 / Harness**（如 Antigravity、Claude Code、Codex、Cursor、Qoder、OpenCode、DSH 或自定义客户端），指导主代理按需通过 `agent-wrangler` MCP 工具调度本机已配置的外部无头编码 CLI Agent（如 `agy`、`codex`、`claude`、`agent`、`qodercli` 或自定义 CLI），形成 **「主代理决策 → 按角色委派外部 Agent → 主代理独立审查与验证 → 同槽位针对性整改」** 闭环。

## 可用 MCP 工具

- `wrangle_agent`：按配置的角色委派任务，自动维护项目级会话槽位（`.agent-wrangler/sessions.json`）与 `readonly` / `write` 权限。
- `wrangle_list_roles`：查看当前配置路径、全部可用角色、绑定工具、会话槽位与权限；传 `workdir` 可查看该项目已保存的会话槽位状态。
- `wrangle_check`：校验配置并对本机外部 CLI 执行 `--version` 与 Windows 垫片探测。
- `wrangle_reset_slot`：经 `security.allowedRoots` 白名单校验后清空指定项目的会话槽位，使下次调用从全新会话开始。

## 标准编排 SOP

### 1. 先动态确认可用角色，再评估是否需要委派

- **先看实际配置**：以 `wrangle_agent` 工具描述或 `wrangle_list_roles(workdir)` 返回的真实角色列表为准，不要假设固定只有某几个角色或某家工具。
- **主代理自行完成**：简单单文件改动、改配置、修明显 bug、概念问答等低成本任务由当前主代理直接完成，避免过度调度。
- **避免无意义自调用**：如果主代理自身与某个角色绑定的工具/模型完全相同，除非明确需要隔离上下文、强制只读模式或独立会话槽位，否则优先自行完成或选择互补工具。
- **常见按需委派模式**（依用户实际配置而定）：
  - **规划 / 深度只读审查**（如 `planning` / `review` 共享 `planning` 槽位）：复杂需求拆解、架构权衡与代码改动审查。
  - **跨文件实现 / 整改**（如 `execution` / `rework` 共享 `execution` 槽位，或 `claude_exec` / `cursor_exec` / `qoder_exec`）：方案明确后的代码修改与按审查意见的针对性修复。
  - **跨模型交叉复核**（如只读角色 `second_opinion`）：对关键架构、安全边界或高风险改动引入不同模型独立把关。

### 2. 环境不明确时先自检

首次在当前项目委派或怀疑环境异常时，先调用 `wrangle_list_roles(workdir)` 确认可用角色、权限与已有槽位，或调用 `wrangle_check()` 检查本机外部 CLI 路径与版本。

### 3. 构造自包含 Prompt 并调用 `wrangle_agent`

外部 Agent 看不到当前主代理的对话历史。调用 `wrangle_agent` 时：

- `workdir` 必须是项目绝对路径且位于 `security.allowedRoots` 白名单内。
- `prompt` 必须自包含，建议包含 4 项：
  1. **明确目标**：要设计、实现或审查什么。
  2. **涉及文件与边界**：具体文件路径、禁止改动的范围。
  3. **约束与规范**：类型要求、兼容性、代码风格、安全边界。
  4. **验收标准**：需要跑哪些命令/测试以及期望输出（只读角色则明确期望的审查产出格式）。
- **严禁**在 `prompt` 中写入 API Key、Token、私钥或密码。

### 4. 主代理独立审查与闭环整改

1. 可写角色返回后，主代理须自行检查 `git diff` 并运行构建/测试，不盲信外部 Agent 自述。
2. 若测试失败或审查发现缺陷，整理清晰的问题清单后优先调用与执行角色共享槽位的整改角色（如 `rework`），自动续接原外部会话上下文。
3. 涉及关键架构或高风险变更时，可调用只读交叉审查角色（如 `review` 或 `second_opinion`）获取独立视角。
4. 需要彻底切换思路或上下文污染时，调用 `wrangle_reset_slot` 或在 `wrangle_agent` 中传 `resetSession: true`。

### 5. 必须关注的返回元数据头

每次 `wrangle_agent` 返回首行均包含元数据头，例如：

```text
[wrangle role=execution tool=codex access=write slot=execution session=thr-xxx reused=true fallback=false truncated=false durationMs=12450]
```

- **`fallback=true`**：原外部会话失效并已自动新建会话，外部 Agent 丢失了历史上下文；若后续依赖前文细节，须在下次 `prompt` 中主动补齐背景。
- **`truncated=true`**：输出超过 `maxOutputChars` 已截断，建议直接读取项目文件或运行测试查看完整信息。
- **`[warning] Readonly role ... modified workspace files`**：只读角色意外改动了工作区文件，须立即检查 `git status` / `git diff` 决定保留或回滚。
