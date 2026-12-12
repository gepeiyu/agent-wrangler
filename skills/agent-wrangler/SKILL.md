---
name: agent-wrangler
description: >-
  Orchestrate local headless coding CLI agents (Antigravity/agy, Codex, Claude
  Code, Cursor, Qoder, Gemini CLI, or custom CLIs) from any MCP-compatible host
  agent or harness via agent-wrangler MCP tools. Activate when delegating
  planning, cross-file coding execution, code review, review-driven rework,
  complex refactoring, parallel async worker jobs, or read-only cross-model
  second opinions, or when inspecting/checking/resetting external agent session
  slots or managing isolated git worktrees.
---

# Agent Wrangler Multi-Agent Orchestration SOP

This skill guides **any MCP-compatible host agent or harness** (Antigravity, Claude Code, Codex, Cursor, Qoder, Gemini CLI, OpenCode, or any custom client) on how to delegate tasks to configured local headless CLI workers (`agy`, `codex`, `claude`, `agent`, `qodercli`, `gemini`, or custom CLIs) using `agent-wrangler` MCP tools.

## Available MCP Tools (7 Tools)

- `wrangle_agent` — Dispatch a synchronous task by configured role with per-project session continuity (`.agent-wrangler/sessions.json`), `readonly` / `write` access control, optional Git worktree isolation (`isolation: "worktree"`), automatic first-turn `WRANGLER.md` convention injection, optional full-chain task handoff (`taskId`, `fromSteps`, `contextFiles`, `handoffMode`), and always-persisted full Markdown reports.
- `wrangle_list_roles` — Inspect the active config path, configured tools, roles, session slots, and permissions; pass `workdir` to inspect saved project sessions, discovered `WRANGLER.md` project conventions (`projectConventions`), and open tasks (`activeTasks`).
- `wrangle_check` — Validate `config.json` and probe all configured CLI binaries (`--version` and Windows `.cmd` shim resolution).
- `wrangle_reset_slot` — Validate `workdir` against `security.allowedRoots` and clear a project session slot so the next call starts from a fresh session.
- `wrangle_worktree` — List, inspect diffs (`action: "diff"`), or safely clean up (`action: "cleanup"`) managed Git worktrees under `.agent-wrangler/worktrees/`.
- `wrangle_job` — Start, inspect, collect, cancel, or list daemonless parallel async jobs (`action: "start" | "status" | "collect" | "cancel" | "list"`) backed by `.agent-wrangler/jobs/` and short-lived per-job detached wrappers (zero resident daemon), with full `taskId` / `fromSteps` DAG lineage support.
- `wrangle_task` — Create, list, inspect, update, or close file-backed Markdown task workspaces under `.agent-wrangler/tasks/<taskId>/` (`BRIEF.md`, `HANDOFF.md`, `TIMELINE.md`, `steps/NNN-*.md`) so multi-agent, multi-step tasks hand off via structured `.md` files rather than bloated prompts.

## Full-Lifecycle Orchestration Workflow

### 1. Discover Roles, Conventions & Active State

Before deciding to delegate in a repository:

- **Inspect live configuration & conventions**: Call `wrangle_list_roles(workdir)` to inspect available roles, saved session slots, and `projectConventions` (`WRANGLER.md` path, length, and preview). If `projectConventions.truncatedForInjection` is `true` or you need full repository rules, read `WRANGLER.md` directly. (Projects without `WRANGLER.md` can be scaffolded with `agent-wrangler init --project`.)
- **Inspect active worktrees & jobs**: Call `wrangle_worktree(workdir, action="list")` and `wrangle_job(workdir, action="list", statusFilter="active")` before launching new isolated or parallel work so you reuse or clean up existing worktrees and avoid duplicate jobs intentionally.
- **Probe binaries when uncertain**: Call `wrangle_check()` before the first delegation on a new machine or whenever a CLI fails unexpectedly.
- **Keep trivial work in the host**: Handle small single-file edits, config tweaks, obvious bug fixes, and conceptual Q&A directly without spawning an external agent.
- **Avoid redundant self-delegation**: If the host agent already runs the same CLI/model as a configured role, prefer handling the task directly or picking a complementary tool unless you specifically need isolated context, worktree isolation, parallel execution, or readonly mode.
- **Common delegation patterns** (depending on user configuration):
  - **Planning & deep readonly review** (e.g., `planning` / `review` sharing the `planning` slot): architecture trade-offs, design specs, and thorough diff review.
  - **Cross-file execution & targeted rework** (e.g., `execution` / `rework` sharing the `execution` slot, or `agy_exec` / `claude_exec` / `cursor_exec` / `qoder_exec` / `gemini_exec`): concrete multi-file implementation, refactoring, and review-driven fixes.
  - **Cross-model verification** (e.g., readonly `second_opinion`): independent sanity checks on high-risk architecture or security changes.

### 2. Isolate & Dispatch (Task Workspaces, Sync vs Parallel Async)

External CLI agents cannot see your current host conversation history.

- **Use `wrangle_task` for multi-step or cross-agent workflows**:
  1. Call `wrangle_task(action="create", workdir=..., title=..., brief=...)` once to initialize `.agent-wrangler/tasks/<taskId>/` (`BRIEF.md`, `HANDOFF.md`, `TIMELINE.md`, `steps/`).
  2. Pass `taskId` on every subsequent `wrangle_agent` or `wrangle_job(action="start")` call (`planning` -> `execution` -> `review` -> `rework`, or parallel async branches). `agent-wrangler` automatically persists each step to `steps/NNN-<role>-<tool>.md`, refreshes `HANDOFF.md` + `TIMELINE.md`, and injects a bounded read-only handoff envelope (`handoffMode: "excerpt"` by default, auto-downgrading to `"pointer"` on `argv` length pressure) with canonical absolute paths to `BRIEF.md`, `HANDOFF.md`, and parent step `.md` files.
  3. Pass explicit `fromSteps: [2, 3]` to fan-in results from parallel branches, or `contextFiles: [...]` to attach extra read-only Markdown/code pointers within `security.allowedRoots`.
  4. When resuming in a brand-new host chat, call `wrangle_task(action="get", workdir=..., taskId=...)` (or inspect `activeTasks` from `wrangle_list_roles(workdir)`) to pick up directly from `HANDOFF.md` and `TIMELINE.md`.
  5. Close finished tasks with `wrangle_task(action="close", workdir=..., taskId=...)` (optionally export Markdown history via `agent-wrangler tasks export`).
  - Keep single-step ad-hoc calls lightweight: omitting `taskId` continues writing standalone reports to `.agent-wrangler/reports/<id>.md`.

- **Use `wrangle_agent` for single-step synchronous delegation**: Best when you need the worker result immediately before proceeding. Note that some MCP hosts enforce short default tool call timeouts (for example, OpenCode defaults to 30s unless configured higher); for multi-minute tasks such as large refactors or multi-file implementations, prefer `wrangle_job` async (`start` + `collect`) or ensure your host MCP timeout is raised (e.g., `600000` ms).
- **Use `wrangle_job` for independent parallel tasks**:
  - Call `wrangle_job(action="start", role=..., workdir=..., prompt=..., isolation="worktree")` to launch concurrent workers without blocking. When `isolation: "worktree"` is used without an explicit `worktreeName`, each async job automatically allocates its own `job-<shortId>` worktree (`wrangler/job-<shortId>`) so concurrent write workers never collide.
  - Poll or wait via `wrangle_job(action="status", workdir=..., jobId=...)` or `wrangle_job(action="collect", workdir=..., jobId=..., waitMs=...)`.
  - Cancel stalled or obsolete jobs via `wrangle_job(action="cancel", workdir=..., jobId=...)`, which cleanly terminates both the worker and wrapper process trees.
- **Use `isolation: "worktree"` for non-trivial `write` tasks**: Keeps the main working tree clean, creates an auditable `wrangler/<name>` branch under `.agent-wrangler/worktrees/`, and never silently auto-commits or auto-merges.
  - For synchronous `wrangle_agent`, omitting `worktreeName` binds the worktree to the role's `sessionSlot` (`slot-<sessionSlot>`), so follow-up roles sharing the slot (e.g., `execution` -> `rework`) reuse both uncommitted edits and `cwd`-scoped CLI sessions.
  - Pass an explicit `worktreeName` for independent worktrees.
- **Understand `WRANGLER.md` injection**: When `WRANGLER.md` exists, `agent-wrangler` automatically prepends bounded read-only repository conventions on **fresh sessions** (and on `resumeFailed` fallbacks) and skips re-injecting on resumed turns. `WRANGLER.md` is strictly read-only prose and never overrides `security.allowedRoots`, tool commands, `accessArgs`, or role permissions.
- **Pass an absolute `workdir`** located inside `security.allowedRoots`.
- **Make `prompt` fully self-contained** with four clear parts:
  1. **Goal**: Exactly what to design, implement, fix, or review.
  2. **Files & Boundaries**: Concrete file paths and what must not be modified.
  3. **Constraints & Conventions**: Task-specific types, compatibility, style, and safety requirements.
  4. **Verification Criteria**: Commands/tests to run and expected output (or desired review format for readonly roles).
- **Never** embed API keys, OAuth tokens, private keys, or passwords in `prompt`.

### 3. Verify Diffs, Reports & Tests Independently

Never blindly trust an external worker's self-report:

1. **Check verification metadata**: Inspect `verification.diffStat`, `changedFilesCount`, `untrackedFilesCount`, and `commitsAhead` in the response header / structured output.
2. **Read the persisted report when needed**: Every run writes its complete, un-truncated output to `.agent-wrangler/reports/<id>.md` (`reportPath`). Whenever `truncated=true` — or whenever you need full logs/reasoning — read `reportPath` directly instead of re-running the worker.
3. **Inspect worktree diffs before accepting**: For `isolation: "worktree"` runs, call `wrangle_worktree(workdir, action="diff", worktreeName=...)` (or inspect the worktree directory directly) and run builds/tests yourself before integrating changes into the main branch.

### 4. Iterate or Clean Up

1. **Rework in place**: If tests fail or review finds defects, compile a concise issue list and call a rework role sharing the same session slot (and the same `isolation: "worktree"` / `worktreeName` if isolated) so the worker resumes prior context and edits directly on the existing branch.
2. **Cross-model review**: For high-risk architectural or security changes, invoke a readonly review role (`review` or `second_opinion`) for an independent second opinion.
3. **Reset stale context**: When changing direction completely or clearing stale context, call `wrangle_reset_slot` or pass `resetSession: true`.
4. **Explicit worktree cleanup**: Managed worktrees remain on disk by default (`keepWorktree: true`). Once changes are reviewed, cherry-picked/merged, or discarded, explicitly remove the worktree and branch via `wrangle_worktree(workdir, action="cleanup", worktreeName=...)` (pass `force: true` only when intentionally discarding uncommitted edits or unmerged commits).

### 5. Interpret the Response Metadata Header

Every `wrangle_agent` and `wrangle_job` (`collect`) response begins with a metadata header, for example:

```text
[wrangle role=execution tool=codex access=write slot=execution session=thr-xxx reused=true fallback=false truncated=false durationMs=12450 worktree=slot-execution branch=wrangler/slot-execution changed=3 report=.agent-wrangler/reports/20261208-120000-execution-a1b2c3.md]
```

- **`fallback=true`**: The previous external session expired or failed to resume and a fresh session was created automatically (with `WRANGLER.md` re-injected if present). Re-supply key task context on the next turn if needed.
- **`truncated=true`**: Inline output exceeded `defaults.maxSummaryChars` and returned a deterministic head+tail excerpt with an omission marker. Read the full un-truncated output directly from `reportPath` (also shown in `report=...`).
- **`worktree=...` / `branch=...` / `changed=...` / `commits=...`**: Indicates the isolated worktree checkout, branch, changed file count (including untracked files), and commits ahead of `baseRef`.
- **`[notice] Main working tree has uncommitted changes...`**: The new worktree branched from `baseRef` (`HEAD`) and does not include uncommitted edits from your main working tree.
- **`[warning] Readonly role ... modified workspace files`**: A readonly role unexpectedly mutated files in the git working tree. Inspect `git status` and `git diff` immediately to decide whether to keep or revert the changes.

## Guided Role Configuration (Conversational Setup)

When the user asks to configure, customize, or clarify which local CLI handles which kind of work (for example, assigning specialized roles, read/write boundaries, or shared session slots across OpenCode, Antigravity, Claude Code, Cursor, Qoder, Gemini CLI, or custom CLIs), follow this lightweight conversational workflow instead of asking them to hand-edit JSON:

1. **Inspect current configuration**: Call `wrangle_list_roles` to view the active config path, enabled CLIs, existing roles, permissions, and session slots.
2. **Clarify per-CLI intent with the user**:
   - Which enabled CLI(s) should be used (and whether any tool should use `full` vs `safe` write policy).
   - For each role: what it should handle (`Use for`), what it should avoid (`Avoid`), prerequisites (`Precondition`), expected output (`Output`), and whether it needs `readonly` or `write` access.
   - Whether follow-up roles (such as implementation -> rework or planning -> review) should share a `sessionSlot` on the same `(tool, access)` pair to preserve context.
3. **Apply changes safely via CLI & verify**:
   - Add, update, or remove roles non-interactively with:
     - `agent-wrangler roles add <name> --tool <tool> --access <readonly|write> [--slot <slot>] --use-for "..." --avoid "..." --precondition "..." --output "..."`
     - `agent-wrangler roles edit <name> [--tool <tool>] [--access <readonly|write>] [--slot <slot>] [--desc "..." | --use-for "..." ...]`
     - `agent-wrangler roles remove <name>`
   - Adjust write policies with `agent-wrangler policy <tool|all> <full|safe>`, or guide the user to run the interactive wizard (`agent-wrangler configure` or `agent-wrangler setup <host> --reconfigure`) in a TTY terminal.
   - Because `agent-wrangler-mcp` hot-reloads `config.json` automatically on `mtime` changes, no host restart is required — verify immediately with `wrangle_check` and `agent-wrangler preview`.
