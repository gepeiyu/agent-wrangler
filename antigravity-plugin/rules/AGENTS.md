# Agent Wrangler Guardrails

- 简单改动（改配置、修明显 bug、问答）、方案规划（Planning）与常规代码审查（Review）由 Antigravity 直接完成，不要过度调度外部 Agent。
- 调用 `wrangle_agent` 时 `prompt` 必须完全自包含（外部 Agent 看不到当前对话），且严禁在 `prompt` 中拼接任何 API Key、Token、密码或敏感凭证。
- 可写角色修改代码返回后，Antigravity 必须自行检查 `git diff` 并运行测试；若发现问题，优先调用 `rework` 复用原执行会话进行针对性整改。
- 收到 `resumeFallback=true` 时主动补充必要背景；收到只读角色修改工作区告警时立刻检查 `git status` 与 `git diff`。
