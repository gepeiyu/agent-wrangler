# Agent Wrangler SDD Specifications (`v0.4.2` -> `v0.6.0`)

This directory contains the **Spec-Driven Development (SDD)** specifications for `agent-wrangler`, decomposing [ROADMAP.md](../ROADMAP.md) into normative, independently verifiable contracts before implementation.

## Normative Conventions

- Requirement keywords **`MUST`**, **`MUST NOT`**, **`SHOULD`**, **`SHOULD NOT`**, and **`MAY`** are interpreted as described in RFC 2119.
- Every functional and non-functional requirement carries a stable Requirement ID (`REQ-<DOMAIN>-<NN>`) traceable to implementation files and automated tests.
- Code changes MUST satisfy the corresponding spec's invariants and acceptance scenarios (`GIVEN / WHEN / THEN`), and any intentional deviation MUST update the spec first.
- Follow the step-by-step execution rules in [SDD.md](./SDD.md) when implementing any specification in a new session.

---

## Global System Invariants (Cross-Cutting)

The following invariants apply to **all** specifications in this directory without exception:

| ID | Invariant | Enforcement Surface |
| --- | --- | --- |
| `INV-01` | **Zero-Shell Subprocess Execution**: Every external CLI and `git` invocation MUST run with `shell: false` (including safe Windows `.cmd` shim resolution). | `src/process.ts`, `src/worktree.ts` |
| `INV-02` | **Canonical Directory Sandboxing**: Every `workdir` MUST pass `realpath` validation against `security.allowedRoots`; symlink and sibling-prefix escapes MUST be rejected. | `src/workdir.ts` |
| `INV-03` | **Zero Resident Daemon**: No long-lived background server or HTTP daemon. Async jobs use short-lived per-job detached wrapper processes that exit immediately when their single worker terminates. | `src/job-store.ts`, `src/cli.ts` |
| `INV-04` | **No Privilege Escalation from Repo Files**: Repository-tracked files (`WRANGLER.md`, git metadata) MUST NEVER override `security.allowedRoots`, tool commands, `env`, or `writePolicy` / `accessArgs`. | `src/protocol.ts`, `src/config.ts` |
| `INV-05` | **No Silent Git Mutations**: Isolated worktree runs MUST NOT silently auto-commit or auto-merge into the main branch or working tree. | `src/worktree.ts`, `src/wrangler.ts` |
| `INV-06` | **Lean MCP Surface**: Total exposed MCP tools stayed capped at **6** through `v0.5.x`, and expands by 1 focused tool (`wrangle_task`) to **7** in `v0.6.0` (`wrangle_agent`, `wrangle_list_roles`, `wrangle_check`, `wrangle_reset_slot`, `wrangle_worktree`, `wrangle_job`, `wrangle_task`). | `src/mcp.ts` |
| `INV-07` | **Minimal Runtime Dependencies**: Production `dependencies` in `package.json` MUST remain strictly `@modelcontextprotocol/sdk` only (use Node.js `>=20` built-ins for locking, git, files, and processes). | `package.json` |

---

## Specification Index & Traceability Matrix

| Spec | Milestone | Title | Requirement IDs | Target Modules | Status |
| --- | --- | --- | --- | --- | --- |
| [001-worktree-isolation.md](./001-worktree-isolation.md) | `v0.4.2` | Lightweight Git Worktree Isolation & Verification Summaries | `REQ-WT-01` ~ `REQ-WT-06` | `src/worktree.ts`, `src/wrangler.ts`, `src/run-tool.ts`, `src/description.ts`, `src/mcp.ts`, `src/cli.ts` | Implemented |
| [002-markdown-protocol.md](./002-markdown-protocol.md) | `v0.4.3` | Markdown Orchestration Protocol (`WRANGLER.md` & Reports) | `REQ-MD-01` ~ `REQ-MD-06` | `src/protocol.ts`, `src/reports.ts`, `src/run-tool.ts`, `src/wrangler.ts`, `src/config.ts`, `skills/agent-wrangler/SKILL.md` | Implemented |
| [003-daemonless-async-jobs.md](./003-daemonless-async-jobs.md) | `v0.4.4` | Cross-Process File Locking & Daemonless Async Parallel Jobs | `REQ-JOB-01` ~ `REQ-JOB-06` | `src/file-lock.ts`, `src/session-store.ts`, `src/job-store.ts`, `src/job-runner.ts`, `src/mcp.ts`, `src/cli.ts` | Implemented |
| [004-bootstrap-ecosystem-release.md](./004-bootstrap-ecosystem-release.md) | `v0.4.5` & `v0.5.0` | Project Bootstrap, Ecosystem Presets, Metrics & Release Automation | `REQ-OPS-01` ~ `REQ-OPS-04`, `REQ-REL-01` ~ `REQ-REL-02` | `src/bootstrap.ts`, `src/cli.ts`, `src/presets.ts`, `src/integrations.ts`, `src/job-store.ts`, `config.schema.json`, `.github/workflows/release.yml`, `README*.md` | Implemented |
| [005-interactive-onboarding-and-roles.md](./005-interactive-onboarding-and-roles.md) | `v0.5.1` | Interactive Onboarding Wizard, Per-CLI Role Configuration & `roles` CLI | `REQ-CFG-01` ~ `REQ-CFG-06` | `src/roles.ts`, `src/wizard.ts`, `src/config.ts`, `src/cli.ts`, `src/index.ts`, `skills/agent-wrangler/SKILL.md`, `README*.md` | Implemented |
| [006-hardening-reliability-and-opencode-worker.md](./006-hardening-reliability-and-opencode-worker.md) | `v0.5.2` | Sandbox-Audited Hardening, Reliability, `opencode` Worker Preset & CLI Observability | `REQ-HRD-01` ~ `REQ-HRD-08` | `src/presets.ts`, `src/probe.ts`, `src/config.ts`, `src/worktree.ts`, `src/run-tool.ts`, `src/reports.ts`, `src/wrangler.ts`, `src/job-runner.ts`, `src/session-store.ts`, `src/mcp.ts`, `src/cli.ts`, `config.schema.json` | Implemented |
| [007-task-workspace-and-markdown-handoff.md](./007-task-workspace-and-markdown-handoff.md) | `v0.6.0` | File-Backed Task Workspace & Markdown Handoff Protocol (`tasks/` & `wrangle_task`) | `REQ-TSK-01` ~ `REQ-TSK-08` | `src/task-store.ts`, `src/handoff.ts`, `src/types.ts`, `src/config.ts`, `src/reports.ts`, `src/wrangler.ts`, `src/job-store.ts`, `src/job-runner.ts`, `src/description.ts`, `src/mcp.ts`, `src/cli.ts`, `skills/agent-wrangler/SKILL.md` | Implemented |

---

## Dependency & Delivery Graph

```mermaid
flowchart LR
  S001["SPEC-001 (v0.4.2)\nWorktree Isolation &\nVerification Summaries"]
  S002["SPEC-002 (v0.4.3)\nWRANGLER.md &\nAlways-Persisted Reports"]
  S003["SPEC-003 (v0.4.4)\nCross-Process Locks &\nDaemonless Async Jobs"]
  S004["SPEC-004 (v0.4.5 / v0.5.0)\nBootstrap, Presets,\nSchema & npm Release"]
  S005["SPEC-005 (v0.5.1)\nInteractive Wizard,\nPer-CLI Roles & roles CLI"]
  S006["SPEC-006 (v0.5.2)\nHardening, Reliability,\nopencode Worker & CLI UX"]
  S007["SPEC-007 (v0.6.0)\nTask Workspace &\nMarkdown Handoff"]

  S001 --> S002
  S001 --> S003
  S002 --> S003
  S003 --> S004
  S004 --> S005
  S005 --> S006
  S006 --> S007
```

- **Why `SPEC-001` first**: Establishes isolated worktree directories and the standardized `verification` metadata envelope that both report persistence (`SPEC-002`) and parallel async jobs (`SPEC-003`) depend on.
- **Why `SPEC-002` before `SPEC-003`**: Async jobs (`SPEC-003`) persist their completed output directly via the deterministic `.agent-wrangler/reports/<id>.md` pipeline defined in `SPEC-002`.
- **Why `SPEC-004` before `SPEC-005`**: Finalizes `agent-wrangler init --project` (scaffolding `.agent-wrangler/` + `WRANGLER.md`), locks `config.schema.json` across all `v0.5.0` fields, and automates GitHub Release + npm publishing for `v0.5.0`.
- **Why `SPEC-005` builds on `SPEC-004`**: Layers a zero-dependency interactive setup wizard (`init`, first-time `setup <host>`, `configure`), per-CLI role configuration, scriptable `roles` subcommands, and conversational `SKILL.md` guidance cleanly on top of the finalized `v0.5.0` config schema and multi-host integrations.
- **Why `SPEC-006` builds on `SPEC-005`**: Closes all 8 gaps (`G1`–`G8`) empirically surfaced by the black-box sandbox audit (`scripts/sandbox/`) — adding the built-in `opencode` worker preset, Unicode Git path fidelity, failure diagnostic report persistence, unified cross-process sync+async concurrency leases, `codex` resume policy parity, composite MCP hot-reload fingerprinting, report retention pruning, and CLI `--version`/`--json` parity.

---

## Local State Directory Layout & Anchor Rules (Target `v0.5.0`)

All project-local runtime state lives under `<stateDir>`:

```text
<stateRoot>/
├── WRANGLER.md                      # Optional Git-tracked project conventions (or .agent-wrangler/WRANGLER.md)
└── .agent-wrangler/                 # Ignored in .gitignore (runtime state)
    ├── sessions.json                # Per-slot & per-worktree external CLI session mappings
    ├── worktrees.json               # Managed worktree metadata: baseRef, baseSha, sessionKey (SPEC-001)
    ├── locks/                       # Cross-process advisory lock files (SPEC-003)
    │   └── <key-hash>.lock
    ├── reports/                     # Always-persisted full Markdown worker reports for standalone runs (SPEC-002)
    │   └── <timestamp>-<role>-<id>.md
    ├── tasks/                       # File-backed per-task full-lifecycle Markdown workspaces (SPEC-007)
    │   └── <taskId>/
    │       ├── task.json            # Atomic task ledger & step DAG metadata
    │       ├── BRIEF.md             # Task goal, scope, constraints, acceptance criteria
    │       ├── HANDOFF.md           # Auto-updated rolling baton summary
    │       ├── TIMELINE.md          # Auto-rendered chronological execution audit log
    │       └── steps/               # Immutable numbered per-step reports (001-<role>-<tool>.md)
    ├── jobs/                        # File-backed async job records & raw logs (SPEC-003)
    │   ├── <jobId>.json
    │   └── <jobId>.log
    └── worktrees/                   # Native git worktree checkouts (SPEC-001)
        ├── slot-<sessionSlot>/      # Default slot-bound worktrees
        └── <worktreeName>/          # Explicit or parallel job-scoped worktrees
```

### Normative `resolveStateDir(workdir, allowedRoots)` Anchor Rule

1. If `workdir` is inside a Git repository AND the canonical `<repoRoot>` is within `security.allowedRoots`, `<stateRoot>` MUST resolve to `<repoRoot>` (so `sessions.json`, `worktrees.json`, `locks/`, `reports/`, `jobs/`, and `worktrees/` share a single `<repoRoot>/.agent-wrangler/`).
2. If `workdir` is NOT inside a Git repository, OR `<repoRoot>` is outside `security.allowedRoots` (e.g., only a monorepo subdirectory is allowlisted), `<stateRoot>` MUST remain `<workdir>` (strictly preserving `INV-02`; `isolation: "worktree"` still requires `<repoRoot>` to be within `security.allowedRoots`).
3. **Monorepo Subdirectory Scoping**: When `<stateRoot>` resolves to `<repoRoot>` and `workdir !== repoRoot`, session keys MUST be prefixed with `sub:<posixRelativeWorkdir>#` (e.g. `sub:packages/api#execution` or `sub:packages/api#execution@wt:slot-execution`) so distinct subdirectories never collide on the same `sessionSlot`.
