<div align="center">

<img src="./assets/logo.svg" alt="Agent Wrangler Logo" width="108" height="108" />

# Agent Wrangler

**Universal MCP Server, Open Agent Skill & CLI for Lightweight Multi-Agent Orchestration**

Orchestrate local headless coding CLI agents — **Antigravity (`agy`)**, **Codex**, **Claude Code**, **Cursor (`agent`)**, **Qoder (`qodercli`)**, **Gemini CLI (`gemini`)**, or any custom CLI — from **any** MCP-compatible agent or harness, with Git worktree isolation, `WRANGLER.md` project conventions, always-persisted Markdown reports, and daemonless parallel async jobs.

[![CI](https://github.com/gepeiyu/agent-wrangler/actions/workflows/ci.yml/badge.svg)](https://github.com/gepeiyu/agent-wrangler/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/Node.js-%3E%3D20-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![MCP](https://img.shields.io/badge/MCP-7%20stdio%20Tools-6366F1)](https://modelcontextprotocol.io/)
[![Agent Skills](https://img.shields.io/badge/Agent%20Skills-SKILL.md-0EA5E9)](./skills/agent-wrangler/SKILL.md)

**English** | [简体中文](./README.zh-CN.md)

</div>

---

> **New to Agent Wrangler? Start with the Interactive Beginner Tutorial**: Browse online via GitHub Pages — [**English**](https://gepeiyu.github.io/agent-wrangler/tutorial.html) | [**简体中文**](https://gepeiyu.github.io/agent-wrangler/tutorial.zh-CN.html) (or open [`docs/tutorial.html`](./docs/tutorial.html) / [`docs/tutorial.zh-CN.html`](./docs/tutorial.zh-CN.html) locally offline). A zero-jargon single-page guide for `v0.6.0` with 3 interactive diagrams, copy-paste setup for all 8 hosts, health-check outputs, full-chain Markdown task handoff prompts, and a clickable 5-minute checklist.

## Why Agent Wrangler?

Every coding agent excels at different tasks — long-context architecture planning, fast cross-file code execution, independent cross-model code review, or repo-scale refactoring. Instead of moving into a heavy standalone desktop app or running a resident background daemon, **Agent Wrangler** lives inside your existing MCP-compatible IDE or CLI using four portable primitives (**MCP stdio**, **Open Agent Skill**, **Markdown**, and **Git**):

- **Truly Host-Agnostic**: Works identically from **Antigravity**, **Claude Code**, **Codex CLI**, **Cursor**, **Qoder**, **Gemini CLI**, **OpenCode**, or any MCP client — zero host-specific plugin boilerplate and strictly **1 runtime dependency** (`@modelcontextprotocol/sdk`).
- **Git Worktree Isolation (Zero Silent Mutations)**: Pass `isolation: "worktree"` to run write workers in native `.agent-wrangler/worktrees/` checkouts on `wrangler/<name>` branches with accurate `git status` + `git diff --stat` verification summaries — never silently auto-committing or auto-merging.
- **Markdown Orchestration & Full-Chain Task Handoff (`WRANGLER.md` + `tasks/`)**: Automatically injects read-only `WRANGLER.md` repository conventions on fresh sessions and persists full worker outputs. For multi-step cross-agent work, `wrangle_task` creates `.agent-wrangler/tasks/<taskId>/` (`BRIEF.md`, auto-updated `HANDOFF.md`, `TIMELINE.md`, and numbered `steps/NNN-*.md`) so heterogeneous CLIs pass bounded Markdown handoff envelopes and absolute file pointers (with automatic `argv`-safe downgrade) instead of stuffing everything into prompts.
- **Daemonless Async Parallel Jobs**: Launch concurrent workers across isolated per-job worktrees via `wrangle_job` or `agent-wrangler run --async`, backed by cross-process file locks (`.agent-wrangler/locks/`) and short-lived per-job detached wrappers that exit immediately on completion.
- **Interactive Onboarding Wizard, Per-CLI Roles & Write Policies**: On a TTY, `init`, first-time `setup <host>`, and `configure` launch a zero-dependency interactive wizard (with automatic `config.json.bak` backup) to pick installed CLIs, choose `full`/`safe` write policies, and assign per-CLI roles and session slots — while `--yes`, `--non-interactive`, `--presets`, or non-TTY shells stay 100% automatic, and `agent-wrangler roles <list|add|edit|remove>` provides scriptable role CRUD.
- **Zero-Shell & Directory Hardening**: Every subprocess and `git` call runs with `shell: false` (including safe Windows `.cmd` shim resolution), `workdir` and `WRANGLER.md` are `realpath`-validated against `security.allowedRoots`, and readonly roles alert on unexpected Git mutations.

---

## Architecture

```mermaid
flowchart TB
  L1["1. Skill & Markdown Protocol Layer\nskills/agent-wrangler/SKILL.md · WRANGLER.md (read-only) · .agent-wrangler/reports/*.md"]
  L2["2. stdio MCP (6 Tools) + CLI Orchestration Core\nagent-wrangler-mcp · agent-wrangler CLI · Role Routing · Worktree Engine · Per-Job Detached Wrapper"]
  L3["3. Local File-Backed State, Cross-Process Locks & Git Worktrees\n.agent-wrangler/{sessions.json, worktrees.json, locks/, jobs/*.json, worktrees/}"]

  L1 --> L2 --> L3
```

---

## Quick Start

### 1. Install or Run via `npx`

```bash
# Run directly without cloning
npx agent-wrangler --help

# Or install globally
npm install -g agent-wrangler
```

Or build from source:

```bash
git clone https://github.com/gepeiyu/agent-wrangler.git
cd agent-wrangler
npm install
npm run build
```

### 2. One-Step Setup for Your Host

On an interactive terminal (TTY), first-time `setup <host>` (or `init`) launches a step-by-step setup wizard to confirm `security.allowedRoots`, select detected local CLIs (excluding the host itself), choose per-CLI `full`/`safe` write policies, and customize roles/session slots — then registers (or merges) the MCP server and installs the universal `SKILL.md`. In CI, scripts, non-TTY shells, or when passing `--yes` / `--presets`, it runs 100% automatically without prompting:

```bash
# Antigravity (registers via agy mcp add + installs skill)
agent-wrangler setup agy --root /path/to/projects

# Claude Code (registers via claude mcp add + installs skill)
agent-wrangler setup claude --root /path/to/projects

# Codex CLI (registers via codex mcp add + installs skill)
agent-wrangler setup codex --root /path/to/projects

# Cursor (auto-merges ~/.cursor/mcp.json + installs ~/.cursor/skills/agent-wrangler/SKILL.md)
agent-wrangler setup cursor --root /path/to/projects

# Qoder CLI / IDE (runs qodercli mcp add or prints Qoder IDE JSON + installs ~/.qoder/skills/)
agent-wrangler setup qoder --root /path/to/projects

# Gemini CLI (auto-merges ~/.gemini/settings.json + installs ~/.gemini/skills/agent-wrangler/SKILL.md)
agent-wrangler setup gemini --root /path/to/projects

# OpenCode (auto-merges ~/.config/opencode/opencode.json with 600s MCP timeout + installs ~/.agents/skills/)
agent-wrangler setup opencode --root /path/to/projects

# Any other MCP host (Cline, Windsurf, custom harness)
agent-wrangler setup generic --root /path/to/projects
```

> **Useful flags**:
> - `--yes` (`-y`) / `--non-interactive` to skip the interactive wizard and auto-initialize (CI / scripts / non-TTY shells bypass prompts automatically)
> - `--interactive` (`-i`) to force the interactive wizard on a TTY even when `--presets` is supplied
> - `--reconfigure` on `setup <host>` to re-enter the interactive wizard when `config.json` already exists (otherwise existing `config.json` is preserved untouched)
> - `--presets antigravity,codex,claude,cursor,qoder,gemini` (or `--presets all`) to override auto-detection
> - `--write-policy full|safe|tool=policy,...` (e.g. `--write-policy safe,codex=full`)
> - `--scope user|project|local`, `--print-only`, `--no-skill`, `--use-global-bin`
>
> **Open Agent Skills CLI**: You can also install the skill directly into all detected agents with `npx skills add gepeiyu/agent-wrangler -g`.

### 3. Customize Roles & Reconfigure Anytime (Optional)

Edit enabled CLIs, write policies, per-CLI roles, and optional advanced defaults at any time without hand-editing JSON (all updates hot-reload automatically in `agent-wrangler-mcp`):

```bash
# Re-enter the interactive wizard (atomically backs up config.json.bak before saving)
agent-wrangler configure

# Or manage roles non-interactively via CLI (or ask your host agent conversationally via SKILL.md)
agent-wrangler roles list
agent-wrangler roles add api_dev --tool codex --access write --slot execution \
  --use-for "Backend APIs" --avoid "UI styling" --precondition "Clear spec" --output "Code and tests"
agent-wrangler roles edit api_dev --desc "Use for: REST/GraphQL APIs. Avoid: CSS. Precondition: spec. Output: code and tests."
agent-wrangler roles remove api_dev
```

### 4. Bootstrap a Repository (Optional)

Scaffold `.agent-wrangler/`, a starter `WRANGLER.md` conventions file, and an idempotent `.gitignore` entry in any repository without touching your global `~/.agent-wrangler/config.json`:

```bash
agent-wrangler init --project --workdir /path/to/repo
```

---

## Compatibility, Compliance & Write Policies

Agent Wrangler only invokes **unmodified official local CLIs** through their supported headless interfaces (`shell: false`):

| Agent / CLI | As Host | As Worker | `full` Write Policy (Default) | `safe` Write Policy | Notes & Terms Boundaries |
| --- | :---: | :---: | --- | --- | --- |
| **Antigravity (`agy`)** | `setup agy` | `agy -p` | `--dangerously-skip-permissions` | `--mode accept-edits` | Calls unmodified official `agy` harness via supported headless CLI. Never extract OAuth tokens, repurpose as a raw model proxy, or pool accounts. |
| **Codex (`codex`)** | `setup codex` | `codex exec` | `--dangerously-bypass-approvals-and-sandbox` | `--full-auto` | Uses `-c sandbox_mode="read-only"` for readonly roles (compatible with both `exec` and `exec resume`), stdin prompts, and `--output-last-message`. |
| **Claude Code (`claude`)** | `setup claude` | `claude -p` | `--dangerously-skip-permissions` | `--permission-mode acceptEdits` | When invoked as a headless worker from external orchestrators, use a standard pay-as-you-go or third-party compatible API key rather than restricted consumer subscription OAuth. |
| **Cursor (`agent`)** | `setup cursor` | `agent -p --trust` | `--force` | `[]` | Host setup safely merges `~/.cursor/mcp.json` (or `.cursor/mcp.json`) and installs `.cursor/skills/`. Readonly uses `--mode plan`. |
| **Qoder (`qodercli` / IDE)** | `setup qoder` | `qodercli -p` | `--yolo` | `--permission-mode accept_edits` | Host setup uses `qodercli mcp add` (or prints Qoder IDE JSON) and installs `.qoder/skills/`. Readonly uses `--permission-mode dont_ask`. |
| **Gemini CLI (`gemini`)** | `setup gemini` | `gemini -p` | `--approval-mode yolo` | `--approval-mode auto_edit` | Host setup safely merges `~/.gemini/settings.json` (or `.gemini/settings.json`) and installs `.gemini/skills/`. Readonly uses `--approval-mode plan`. |
| **OpenCode (`opencode`)** | `setup opencode` | `opencode run --format json` | `--auto` | `[]` | Built-in worker preset (readonly uses `--agent plan`, stdin prompts, JSONL `sessionID` / `part.text`). Host setup safely merges `~/.config/opencode/opencode.json` (or `./opencode.json`) with `type: "local"`, 600s MCP timeout, and `.agents/skills` (avoids creating `.opencode/`). |
| **Any MCP Harness** | `setup generic` / `mcp-config` | Custom `tools[]` | Custom `accessArgs.write` | Custom `accessArgs.write` | Supports Cline, Windsurf, Roo Code, Claude Desktop, or any custom CLI in `config.json`. |

Switch write policies for any built-in tool (or all configured built-in tools) at any time:

```bash
agent-wrangler policy codex safe
agent-wrangler policy gemini safe
agent-wrangler policy all full
```

---

## MCP Tools (7 Tools Total)

`agent-wrangler-mcp` keeps its surface focused at **7 stdio MCP tools** to keep host context overhead minimal:

| Tool | Description |
| --- | --- |
| `wrangle_agent` | Dispatches a synchronous task by configured `role`, manages per-project session slots, optional `isolation: "worktree"`, first-turn `WRANGLER.md` injection, optional `taskId` / `fromSteps` / `contextFiles` Markdown handoff, and always-persisted Markdown reports (`reportPath`). Tool description and `role` enum hot-reload on `config.json` changes. |
| `wrangle_list_roles` | Lists the active config path, tools, roles, slots, and permissions; pass `workdir` to inspect active saved sessions, discovered `WRANGLER.md` conventions (`projectConventions`), and open tasks (`activeTasks`). |
| `wrangle_check` | Validates `config.json` and probes every configured CLI binary (resolved path, Windows `.cmd` shim target, `--version`). |
| `wrangle_reset_slot` | Validates `workdir` against `security.allowedRoots` and clears a project's session slot so the next call starts fresh. |
| `wrangle_worktree` | Manages isolated Git worktrees under `.agent-wrangler/worktrees/` (`action: "list" | "diff" | "cleanup"`), refusing to discard dirty/unmerged work without explicit `force: true`. |
| `wrangle_job` | Runs daemonless parallel async jobs (`action: "start" | "status" | "collect" | "cancel" | "list"`) with per-job isolated worktrees (`job-<shortId>`), cross-process file locks, task DAG handoff (`taskId`/`fromSteps`), and process-tree cancellation. |
| `wrangle_task` | Manages file-backed Markdown task workspaces under `.agent-wrangler/tasks/<taskId>/` (`action: "create" | "list" | "get" | "update" | "close"`) maintaining `BRIEF.md`, `HANDOFF.md`, `TIMELINE.md`, and numbered `steps/*.md` artifacts. |

---

## Built-In Roles & CLI Reference

### Default Roles (auto-selected for enabled presets)

| Role | Tool | Session Slot | Access | Typical Use |
| --- | --- | --- | --- | --- |
| `planning` | `antigravity` | `planning` | `readonly` | Architecture design, trade-off analysis, and implementation planning |
| `review` | `antigravity` | `planning` | `readonly` | Deep readonly code/plan review (resumes `planning` context) |
| `agy_exec` | `antigravity` | `agy_exec` | `write` | Multi-file code implementation, refactoring, and edits via `agy` |
| `execution` | `codex` | `execution` | `write` | Cross-file code implementation from a clear plan |
| `rework` | `codex` | `execution` | `write` | Targeted fixes from review feedback (resumes `execution` context) |
| `claude_exec` | `claude` | `claude_exec` | `write` | Complex refactoring or tricky debugging (API key) |
| `second_opinion` | `claude` | `second_opinion` | `readonly` | Independent cross-model readonly architecture/diff review |
| `cursor_exec` | `cursor` | `cursor_exec` | `write` | Fast repo-level search and localized edits |
| `qoder_exec` | `qoder` | `qoder_exec` | `write` | Project-wide code understanding and multi-file refactoring |
| `gemini_exec` | `gemini` | `gemini_exec` | `write` | Long-context code analysis, multi-file edits, and refactoring |
| `opencode_exec` | `opencode` | `opencode_exec` | `write` | Multi-model code editing, refactoring, and debugging via OpenCode CLI |

### CLI Reference

```bash
# Global & Project Initialization & Interactive Reconfiguration
agent-wrangler init --root /path/to/projects [--presets <list|all>] [--host <host>] [--write-policy <spec>] [--yes|-y] [--interactive|-i]
agent-wrangler configure [--config <path>]                  # Interactive wizard to edit CLIs, policies, per-CLI roles & defaults (backs up config.json.bak)
agent-wrangler init --project [--workdir <dir>] [--force]   # Scaffold .agent-wrangler/, WRANGLER.md, and .gitignore

# Scriptable Role Management (hot-reloads in MCP without restart)
agent-wrangler roles list [--json]
agent-wrangler roles add <name> --tool <tool> --access <readonly|write> [--slot <slot>] --use-for "..." [--avoid "..."] [--precondition "..."] [--output "..."]
agent-wrangler roles edit <name> [--tool <tool>] [--access <readonly|write>] [--slot <slot>] [--desc "..." | --use-for "..." ...]
agent-wrangler roles remove <name>

# Policies, Diagnostics & Testing
agent-wrangler --version                                    # Print installed CLI version without needing config.json
agent-wrangler policy <tool|all> <full|safe>                # Switch write policy without hand-editing flags
agent-wrangler check [--json]                               # Validate config & probe CLI binaries
agent-wrangler test <toolName>                              # Isolated 4-step create -> resume memory roundtrip test
agent-wrangler preview                                      # Preview exact wrangle_agent tool description & lint hints

# Direct & Async Execution
agent-wrangler run --role execution --workdir /path/to/repo --prompt "Implement feature" --isolation worktree
agent-wrangler run --role execution --workdir /path/to/repo --prompt "Parallel task" --isolation worktree --async

# Task Workspaces & Markdown Handoff Chains
agent-wrangler tasks create --workdir /path/to/repo --title "Implement OAuth" --brief "Goal and criteria"
agent-wrangler run --role planning --workdir /path/to/repo --task <taskId> --prompt "Design implementation plan"
agent-wrangler run --role execution --workdir /path/to/repo --task <taskId> --isolation worktree --prompt "Implement plan"
agent-wrangler tasks show <taskId> --workdir /path/to/repo [--timeline] [--step <n>] [--json]
agent-wrangler tasks close <taskId> --workdir /path/to/repo [--status completed|archived]
agent-wrangler tasks export <taskId> --workdir /path/to/repo --out /path/to/repo/docs/oauth-task
agent-wrangler tasks prune --workdir /path/to/repo [--older-than <hours>] [--all-closed] [--json]

# Worktree, Reports & Async Job Management
agent-wrangler worktree list --workdir /path/to/repo [--json]
agent-wrangler worktree diff <name> --workdir /path/to/repo [--max-chars <n>]
agent-wrangler worktree cleanup <name> --workdir /path/to/repo [--force] [--keep-branch]
agent-wrangler jobs list --workdir /path/to/repo [--active|--terminal] [--json]
agent-wrangler jobs show <jobId> --workdir /path/to/repo [--json]
agent-wrangler jobs wait <jobId> --workdir /path/to/repo [--timeout-ms <n>]
agent-wrangler jobs cancel <jobId> --workdir /path/to/repo
agent-wrangler jobs prune --workdir /path/to/repo [--older-than <hours>] [--all-terminal] [--include-reports]
agent-wrangler reports prune --workdir /path/to/repo [--older-than <hours>] [--all] [--json]

# Multi-Host Integration
agent-wrangler mcp-config --format all                      # Print JSON, OpenCode JSON, Codex TOML, and CLI snippets
agent-wrangler install-skill --target all                   # Install SKILL.md into standard & client skill dirs
agent-wrangler setup <agy|claude|codex|cursor|qoder|gemini|opencode|generic> --root /path/to/projects [--yes|--reconfigure]
```

---

## Configuration & Security Model

- **Config lookup order**: `--config <path>` → `AGENT_WRANGLER_CONFIG` → `~/.agent-wrangler/config.json` (validated against [`config.schema.json`](./config.schema.json); existing `v0.4.0` configs remain 100% compatible).
- **Optional `v0.5.0` `defaults` fields**:
  - `defaultIsolation`: `"none" | "worktree"` (default `"none"`)
  - `injectWranglerMd`: `boolean` (default `true`)
  - `maxWranglerMdChars`: integer `>= 200` (default `4000`)
  - `maxSummaryChars`: integer `>= 200` and `<= maxOutputChars` (default `4000`)
  - `jobRetentionHours`: integer `>= 1` (default `168`)
  - `reportRetentionHours`: integer `>= 1` (default `168`)
  - `defaultHandoffMode`: `"excerpt" | "pointer" | "none"` (default `"excerpt"`)
  - `maxHandoffChars`: integer `>= 200` and `<= maxOutputChars` (default `3000`)
  - `taskRetentionHours`: integer `>= 1` (default `720`)
- **Project state directory**: Stored under `<repoRoot>/.agent-wrangler/` (or `<workdir>/.agent-wrangler/` outside Git / when `repoRoot` is outside `allowedRoots`) containing `sessions.json`, `worktrees.json`, `locks/`, `reports/`, `tasks/`, `jobs/`, and `worktrees/`.
- **Hardened execution**:
  1. `security.allowedRoots` is mandatory — `realpath` prevents symlink and sibling-prefix escapes for both `workdir` and `WRANGLER.md`.
  2. All external CLIs and `git` commands spawn with `shell: false`, with safe Windows `.cmd` shim resolution.
  3. `WRANGLER.md` is strictly read-only project prose and can never override `allowedRoots`, commands, `env`, or `accessArgs`.
  4. Never include API keys, OAuth tokens, or passwords inside `prompt`.

---

## Development & Contributing

```bash
npm run typecheck         # Strict TypeScript checks
npm run build             # Compile to dist/
npm test                  # Run full Vitest unit, worktree, lock, async job & MCP suite
```

See [Interactive Beginner Tutorial](https://gepeiyu.github.io/agent-wrangler/tutorial.html), [ROADMAP.md](./ROADMAP.md), [specs/README.md](./specs/README.md), [CONTRIBUTING.md](./CONTRIBUTING.md), and [CHANGELOG.md](./CHANGELOG.md).

## License

[MIT](./LICENSE) © 2026 gepeiyu
