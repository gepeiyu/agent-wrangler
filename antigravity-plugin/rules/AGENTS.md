# Agent Wrangler Guardrails

- 简单改动（改配置、修明显 bug、问答）由当前主代理直接完成，不要过度调度外部 Agent；仅在任务契合已配置角色或用户明确要求时调用 `wrangle_agent`。
- 调用 `wrangle_agent` 时 `prompt` 必须完全自包含（外部 Agent 看不到当前对话），且严禁在 `prompt` 中拼接任何 API Key、Token、密码或敏感凭证。
- 可写角色修改代码返回后，主代理必须自行检查 `git diff` 并运行测试；若发现问题，优先调用共享同一执行槽位的整改角色（如 `rework`）复用原执行会话。
- 收到 `fallback=true` 时主动补充必要背景；收到只读角色修改工作区告警时立刻检查 `git status` 与 `git diff`。
