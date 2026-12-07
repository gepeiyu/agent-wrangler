<div align="center">

<img src="./assets/logo.svg" alt="Agent Wrangler Logo" width="108" height="108" />

# Agent Wrangler

**Universal MCP Server, Open Agent Skill & CLI for Multi-Agent Orchestration**

Orchestrate local headless coding CLI agents — **Antigravity (`agy`)**, **Codex**, **Claude Code**, **Cursor (`agent`)**, **Qoder (`qodercli`)**, or any custom CLI — from **any** MCP-compatible agent or harness, with role-based routing, session continuity, configurable write policies, and strict directory sandboxing.

[![CI](https://github.com/gepeiyu/agent-wrangler/actions/workflows/ci.yml/badge.svg)](https://github.com/gepeiyu/agent-wrangler/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/Node.js-%3E%3D20-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![MCP](https://img.shields.io/badge/MCP-stdio%20Server-6366F1)](https://modelcontextprotocol.io/)
[![Agent Skills](https://img.shields.io/badge/Agent%20Skills-SKILL.md-0EA5E9)](./skills/agent-wrangler/SKILL.md)

**English** | [简体中文](./README.zh-CN.md)

</div>

---

## Why Agent Wrangler?

Every coding agent excels at different tasks — long-context architecture planning, fast cross-file code execution, independent cross-model code review, or repo-scale refactoring. Instead of locking you into one harness or hardcoding brittle pipelines, **Agent Wrangler** exposes a clean, host-agnostic **MCP Server + Agent Skill** layer so **any host agent** can delegate to **any local headless CLI worker** on demand:

- **Truly Host-Agnostic**: Works identically from **Antigravity**, **Claude Code**, **Codex CLI**, **Cursor**, **Qoder**, **OpenCode**, or any MCP-compatible client — zero host-specific plugin boilerplate.
- **Open Agent Skill Included**: Ships [`skills/agent-wrangler/SKILL.md`](./skills/agent-wrangler/SKILL.md) following the open Agent Skills specification (`npx skills add`, `~/.agents/skills/`, `.agents/skills/`, plus per-client skill directories).
- **Automatic Local CLI Detection**: `init` and `setup <host>` automatically detect which CLIs are installed on your `PATH` (and exclude the host itself during `setup <host>`), so `check` passes cleanly out of the box.
- **Configurable Per-Agent Write Policies (`full` / `safe`)**: Defaults to autonomous non-blocking `full` write flags (since headless MCP subprocesses cannot prompt for interactive approval), while letting you switch any or all tools to sandboxed `safe` mode via `--write-policy` or `agent-wrangler policy <tool|all> <full|safe>`.
- **Session Continuity by Slot**: Roles sharing a `sessionSlot` automatically resume the same external session (e.g. `review` resumes `planning`'s `agy` conversation; `rework` resumes `execution`'s `codex` thread), with automatic fallback + explicit `fallback=true` metadata if an upstream session expires.
- **Zero-Shell & Directory Hardening**: Every subprocess runs with `shell: false` (including safe Windows `.cmd` shim resolution), `workdir` is enforced via `realpath` against `security.allowedRoots`, and readonly roles automatically diff `git status` before/after execution to alert on unexpected file mutations.
- **Hot Reload & Cancellation**: Reloads `config.json` automatically on mtime changes and propagates MCP `notifications/cancelled` signals to terminate running child process trees cleanly.

---

## Architecture

```mermaid
flowchart LR
  subgraph Hosts["Any MCP-Compatible Host Agent / Harness"]
    H1["Antigravity (App / IDE / agy)"]
    H2["Claude Code / Codex CLI"]
    H3["Cursor / Qoder (IDE & CLI)"]
    H4["OpenCode / Any MCP Client"]
  end

  subgraph Core["agent-wrangler (Universal MCP + Skill)"]
    SK["skills/agent-wrangler/SKILL.md\n(Orchestration SOP)"]
    MCP["agent-wrangler-mcp\n(stdio MCP Server)"]
    CFG["~/.agent-wrangler/config.json\n(Tools · Roles · Policies · allowedRoots)"]
  end

  subgraph Workers["Local Headless CLI Workers"]
    W1["agy -p (Antigravity)"]
    W2["codex exec / claude -p"]
    W3["agent -p (Cursor) / qodercli -p (Qoder)"]
    W4["Any Custom Headless CLI"]
  end

  H1 & H2 & H3 & H4 -->|"Loads Skill"| SK
  H1 & H2 & H3 & H4 -->|"MCP stdio Tools"| MCP
  MCP --- CFG
  MCP -->|"role -> tool + sessionSlot + access"| W1 & W2 & W3 & W4
```

---

## Quick Start

### 1. Clone & Build

```bash
git clone https://github.com/gepeiyu/agent-wrangler.git
cd agent-wrangler
npm install
npm run build
```

*(Optional: run `npm link` to expose `agent-wrangler` and `agent-wrangler-mcp` on your `PATH`.)*

### 2. One-Step Setup for Your Host

`setup <host>` auto-detects installed worker CLIs on your `PATH` (excluding the host itself), creates `~/.agent-wrangler/config.json` if missing, registers (or prints) the MCP server, and installs the universal `SKILL.md`:

```bash
# Antigravity (registers via agy mcp add + installs skill)
node dist/cli.js setup agy --root /path/to/projects

# Claude Code (registers via claude mcp add + installs skill)
node dist/cli.js setup claude --root /path/to/projects

# Codex CLI (registers via codex mcp add + installs skill)
node dist/cli.js setup codex --root /path/to/projects

# Cursor (auto-merges ~/.cursor/mcp.json + installs ~/.cursor/skills/agent-wrangler/SKILL.md)
node dist/cli.js setup cursor --root /path/to/projects

# Qoder CLI / IDE (runs qodercli mcp add or prints Qoder IDE JSON fallback + installs ~/.qoder/skills/)
node dist/cli.js setup qoder --root /path/to/projects

# Any other MCP host (OpenCode, Cline, Windsurf, custom harness)
node dist/cli.js setup generic --root /path/to/projects
```

> **Useful flags**:
> - `--presets antigravity,codex,claude,cursor,qoder` (or `--presets all`) to override auto-detection
> - `--write-policy full|safe|tool=policy,...` (e.g. `--write-policy safe,codex=full`)
> - `--scope user|project|local`, `--print-only`, `--no-skill`, `--use-global-bin`
>
> **Open Agent Skills CLI**: You can also install the skill directly into all detected agents with `npx skills add gepeiyu/agent-wrangler -g`.

---

## Compatibility, Compliance & Write Policies

Agent Wrangler only invokes **unmodified official local CLIs** through their supported headless interfaces:

| Agent / CLI | As Host | As Worker | `full` Write Policy (Default) | `safe` Write Policy | Notes & Terms Boundaries |
| --- | :---: | :---: | --- | --- | --- |
| **Antigravity (`agy`)** | `setup agy` | `agy -p` | `--dangerously-skip-permissions` | `--mode accept-edits` | Google's Antigravity terms permit calling the unmodified `agy` harness as a tool/subagent from other harnesses. Never extract OAuth tokens, repurpose as a raw model proxy, or pool accounts. |
| **Codex (`codex`)** | `setup codex` | `codex exec` | `--dangerously-bypass-approvals-and-sandbox` | `--full-auto` | Uses `--sandbox read-only` for readonly roles, stdin prompts, and `--output-last-message`. |
| **Claude Code (`claude`)** | `setup claude` | `claude -p` | `--dangerously-skip-permissions` | `--permission-mode acceptEdits` | When invoked as a headless worker from external orchestrators, use a standard pay-as-you-go or third-party compatible API key rather than restricted consumer subscription OAuth. |
| **Cursor (`agent`)** | `setup cursor` | `agent -p --trust` | `--force` | `[]` | Host setup safely merges `~/.cursor/mcp.json` (or `.cursor/mcp.json`) and installs `.cursor/skills/`. Readonly uses `--mode plan`. |
| **Qoder (`qodercli` / IDE)** | `setup qoder` | `qodercli -p` | `--yolo` | `--permission-mode accept_edits` | Host setup uses `qodercli mcp add` (or prints Qoder IDE JSON) and installs `.qoder/skills/`. Readonly uses `--permission-mode dont_ask`. |
| **Any MCP Harness** | `setup generic` / `mcp-config` | Custom `tools[]` | Custom `accessArgs.write` | Custom `accessArgs.write` | Supports OpenCode, Cline, Windsurf, Roo Code, Claude Desktop, or any custom CLI in `config.json`. |

Switch write policies for any built-in tool (or all configured built-in tools) at any time:

```bash
agent-wrangler policy codex safe
agent-wrangler policy claude full
agent-wrangler policy all safe
```

---

## MCP Tools

`agent-wrangler-mcp` exposes 4 focused stdio MCP tools:

| Tool | Description |
| --- | --- |
| `wrangle_agent` | Dispatches a task by configured `role`, manages per-project session slots & permissions, and returns a metadata header + `structuredContent`. Tool description and `role` enum hot-reload automatically when `config.json` changes. |
| `wrangle_list_roles` | Lists the active config path, tools, roles, slots, and permissions; pass `workdir` to inspect active saved sessions for a project. |
| `wrangle_check` | Validates `config.json` and probes every configured CLI binary (resolved path, Windows shim target, `--version`). |
| `wrangle_reset_slot` | Validates `workdir` against `security.allowedRoots` and clears a project's session slot so the next call starts fresh. |

---

## Built-In Roles & CLI Reference

### Default Roles (auto-selected for enabled presets)

| Role | Tool | Session Slot | Access | Typical Use |
| --- | --- | --- | --- | --- |
| `planning` | `antigravity` | `planning` | `readonly` | Architecture design, trade-off analysis, and implementation planning |
| `review` | `antigravity` | `planning` | `readonly` | Deep readonly code/plan review (resumes `planning` context) |
| `execution` | `codex` | `execution` | `write` | Cross-file code implementation from a clear plan |
| `rework` | `codex` | `execution` | `write` | Targeted fixes from review feedback (resumes `execution` context) |
| `claude_exec` | `claude` | `claude_exec` | `write` | Complex refactoring or tricky debugging (API key) |
| `second_opinion` | `claude` | `second_opinion` | `readonly` | Independent cross-model readonly architecture/diff review |
| `cursor_exec` | `cursor` | `cursor_exec` | `write` | Fast repo-level search and localized edits |
| `qoder_exec` | `qoder` | `qoder_exec` | `write` | Project-wide code understanding and multi-file refactoring |

### CLI Reference

```bash
agent-wrangler init --root /path/to/projects [--presets <list|all>] [--host <host>] [--write-policy <spec>]
agent-wrangler policy <tool|all> <full|safe>      # Switch write policy without hand-editing flags
agent-wrangler check                              # Validate config & probe CLI binaries
agent-wrangler test <toolName>                    # Isolated 4-step create -> resume memory roundtrip test
agent-wrangler preview                            # Preview exact wrangle_agent tool description & lint hints
agent-wrangler run --role planning --workdir /path/to/repo --prompt "Review architecture"
agent-wrangler mcp-config --format all            # Print JSON, Codex TOML, and CLI registration snippets
agent-wrangler install-skill --target all         # Install SKILL.md into standard & client skill dirs
agent-wrangler setup <agy|claude|codex|cursor|qoder|generic> --root /path/to/projects
```

---

## Configuration & Security Model

- **Config lookup order**: `--config <path>` → `AGENT_WRANGLER_CONFIG` → `~/.agent-wrangler/config.json`.
- **Project sessions**: Stored per project in `<workdir>/.agent-wrangler/sessions.json` (add `.agent-wrangler/` to `.gitignore`).
- **Hardened execution**:
  1. `security.allowedRoots` is mandatory — there is no "allow any directory" default; `realpath` prevents symlink and sibling-prefix escapes.
  2. All CLIs spawn with `shell: false` (preventing shell injection), with built-in Windows `.cmd` npm shim resolution.
  3. Roles sharing a `sessionSlot` must share the same `tool` and `access` level, enforced at config validation time.
  4. Never include API keys, OAuth tokens, or passwords inside `prompt`.

---

## Development & Contributing

```bash
npm run typecheck         # Strict TypeScript checks
npm run build             # Compile to dist/
npm test                  # Run full Vitest unit, workflow, preset & MCP integration suite
```

See [ROADMAP.md](./ROADMAP.md), [CONTRIBUTING.md](./CONTRIBUTING.md), and [CHANGELOG.md](./CHANGELOG.md).

## License

[MIT](./LICENSE) © 2026 gepeiyu
