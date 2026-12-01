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

# Agent Wrangler Multi-Agent Orchestration SOP

This skill guides **any MCP-compatible host agent or harness** (Antigravity, Claude Code, Codex, Cursor, Qoder, OpenCode, or any custom client) on how to delegate tasks to configured local headless CLI workers (`agy`, `codex`, `claude`, `agent`, `qodercli`, or custom CLIs) using `agent-wrangler` MCP tools.

## Available MCP Tools

- `wrangle_agent` — Dispatch a task by configured role with per-project session continuity (`.agent-wrangler/sessions.json`) and `readonly` / `write` access control.
- `wrangle_list_roles` — Inspect the active config path, configured tools, roles, session slots, and permissions; pass `workdir` to inspect active saved sessions for a project.
- `wrangle_check` — Validate `config.json` and probe all configured CLI binaries (`--version` and Windows `.cmd` shim resolution).
- `wrangle_reset_slot` — Validate `workdir` against `security.allowedRoots` and clear a project session slot so the next call starts from a fresh session.

## Standard Orchestration Workflow

### 1. Discover Configured Roles Before Deciding to Delegate

- **Inspect actual configuration**: Rely on the live `wrangle_agent` tool description or call `wrangle_list_roles(workdir)` rather than assuming a fixed list of roles or tools.
- **Keep trivial work in the host**: Handle small single-file edits, config tweaks, obvious bug fixes, and conceptual Q&A directly without spawning an external agent.
- **Avoid redundant self-delegation**: If the host agent already runs the same CLI/model as a configured role, prefer handling the task directly or picking a complementary tool unless you specifically need isolated context or readonly mode.
- **Common delegation patterns** (depending on user configuration):
  - **Planning & deep readonly review** (e.g., `planning` / `review` sharing the `planning` slot): architecture trade-offs, design specs, and thorough diff review.
  - **Cross-file execution & targeted rework** (e.g., `execution` / `rework` sharing the `execution` slot, or `claude_exec` / `cursor_exec` / `qoder_exec`): concrete implementation and review-driven fixes.
  - **Cross-model verification** (e.g., readonly `second_opinion`): independent sanity checks on high-risk architecture or security changes.

### 2. Probe the Environment When Uncertain

Before the first delegation in a project — or whenever a CLI call fails unexpectedly — call `wrangle_list_roles(workdir)` to confirm available roles and slot states, or `wrangle_check()` to verify local CLI binaries and versions.

### 3. Write a Self-Contained Prompt for `wrangle_agent`

External CLI agents cannot see your current host conversation history. When calling `wrangle_agent`:

- Pass an absolute `workdir` located inside `security.allowedRoots`.
- Make `prompt` fully self-contained with four clear parts:
  1. **Goal**: Exactly what to design, implement, fix, or review.
  2. **Files & Boundaries**: Concrete file paths and what must not be modified.
  3. **Constraints & Conventions**: Types, compatibility, style, and safety requirements.
  4. **Verification Criteria**: Commands/tests to run and expected output (or desired review format for readonly roles).
- **Never** embed API keys, OAuth tokens, private keys, or passwords in `prompt`.

### 4. Independently Verify & Close the Loop

1. After any `write` role returns, inspect `git diff` and run builds/tests yourself — never blindly trust an external agent's self-report.
2. If tests fail or review finds defects, compile a concise issue list and call a rework role sharing the execution slot (such as `rework`) so the worker resumes its prior session context.
3. For critical architectural or security changes, optionally invoke a readonly review role (`review` or `second_opinion`) for an independent second opinion.
4. When changing direction completely or clearing stale context, call `wrangle_reset_slot` or pass `resetSession: true`.

### 5. Interpret the Response Metadata Header

Every `wrangle_agent` response begins with a metadata header, for example:

```text
[wrangle role=execution tool=codex access=write slot=execution session=thr-xxx reused=true fallback=false truncated=false durationMs=12450]
```

- **`fallback=true`**: The previous external session expired or failed to resume and a fresh session was created automatically. Re-supply key background context on the next turn if needed.
- **`truncated=true`**: Output exceeded `maxOutputChars` and was truncated. Inspect files directly or re-run targeted commands to see full details.
- **`[warning] Readonly role ... modified workspace files`**: A readonly role unexpectedly mutated files in the git working tree. Inspect `git status` and `git diff` immediately to decide whether to keep or revert the changes.
