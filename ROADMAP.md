# Roadmap

This document outlines the product vision, scope guardrails, target architecture, architectural contracts, and incremental release milestones for `agent-wrangler` from `v0.4.x` to `v0.5.0`.

---

## Vision: Lightweight, Host-Agnostic Orchestration

**Agent Wrangler** is a minimalist alternative to heavy standalone multi-agent orchestrator applications. Rather than asking developers to move into another desktop app or manage a persistent background server, it lives directly inside any MCP- and Skill-capable host — **Antigravity**, **Claude Code**, **Codex CLI**, **Cursor**, **Qoder**, **OpenCode**, or custom harnesses — using four portable primitives:

- **MCP (stdio)** for universal, host-agnostic tool dispatch
- **Open Agent Skill (`SKILL.md`)** for portable orchestration SOPs
- **Markdown** for human-readable, Git-friendly project rules, reports, and handoffs
- **Git** for isolated worktrees, auditable diffs, and safe review boundaries

Zero heavy desktop shell, zero resident background daemon, and zero vendor lock-in.

---

## Non-Goals (Scope Guardrails)

To keep `agent-wrangler` fast, auditable, and easy to maintain, the following are explicitly **out of scope**:

- **No resident background daemon or always-on HTTP server** — commands run on demand via stdio MCP or CLI and inspect local file state when invoked. Async jobs (`v0.4.4`) use short-lived per-job detached wrapper processes that exit immediately when their single worker finishes — never a long-lived background service.
- **No standalone desktop GUI or custom chat application** — the user's existing IDE or CLI harness remains the primary interface.
- **No 24/7 external event listeners** — no always-on webhook receivers for Slack, Linear, GitHub, or other SaaS triggers.
- **No cross-machine remote pairing or cloud sync** — state stays local to the machine and repository.
- **No privilege escalation from repo-local files** — repository-tracked files such as `WRANGLER.md` are strictly read-only conventions and may **never** override `security.allowedRoots`, tool commands, or `writePolicy` / `accessArgs`.
- **No silent auto-commit or auto-merge** — isolated worktree changes remain inspectable on their own branch/directory until the host agent or developer explicitly accepts and cleans them up.
- **Lean MCP surface & minimal dependencies** — keep production dependencies strictly minimal (stay on `@modelcontextprotocol/sdk` only) and keep the MCP tool surface compact (**6 tools total** in `v0.5.0`) to avoid unnecessary host context token bloat.

---

## Target Architecture

The `v0.5.0` architecture preserves a strict three-layer daemonless design:

```mermaid
flowchart TB
  L1["1. Skill & Markdown Protocol Layer\nskills/agent-wrangler/SKILL.md · WRANGLER.md (read-only) · .agent-wrangler/reports/*.md"]
  L2["2. stdio MCP (6 Tools) + CLI Orchestration Core\nagent-wrangler-mcp · agent-wrangler CLI · Role Routing · Worktree Engine · Per-Job Detached Wrapper"]
  L3["3. Local File-Backed State, Cross-Process Locks & Git Worktrees\n.agent-wrangler/{sessions.json, locks/, jobs/*.json, worktrees/}"]

  L1 --> L2 --> L3
```

1. **Skill & Markdown Protocol Layer**: Defines the host-agnostic orchestration SOP (`skills/agent-wrangler/SKILL.md`), read-only project conventions (`WRANGLER.md`), and always-persisted Markdown worker reports (`.agent-wrangler/reports/<id>.md`) paired with bounded summaries so host context stays concise and auditable.
2. **stdio MCP + CLI Orchestration Core**: Exposes full parity across `agent-wrangler-mcp` (**6 tools**: `wrangle_agent`, `wrangle_list_roles`, `wrangle_check`, `wrangle_reset_slot`, `wrangle_worktree`, `wrangle_job`) and the `agent-wrangler` CLI, with `shell: false` execution, `realpath`-hardened `security.allowedRoots`, per-agent write policies, worktree isolation, and short-lived per-job detached wrappers for parallel runs.
3. **Local File-Backed State, Cross-Process Locks & Git Worktrees**: Stores per-project sessions, cross-process lock files, job ledgers, full Markdown reports, and native `git worktree` checkouts under `<repo>/.agent-wrangler/` (naturally within `security.allowedRoots`) with on-demand PID liveness and stale-lock reconciliation.

### Key Architectural Contracts

- **Worktree & Session Slot Binding**:
  - Default `isolation: "worktree"` (without explicit `worktreeName`) binds the worktree to the role's `sessionSlot` (e.g. `.agent-wrangler/worktrees/slot-<sessionSlot>` on branch `wrangler/slot-<sessionSlot>`), so follow-up roles sharing a slot (such as `execution` -> `rework`) automatically reuse both uncommitted changes and `cwd`-bound upstream CLI sessions.
  - Passing an explicit `worktreeName` (or launching parallel async jobs with `isolation: "worktree"`) allocates an isolated worktree per task so concurrent write workers never collide.
  - Worktrees are retained on disk by default (no silent auto-commit/auto-merge) and cleaned up explicitly via `wrangle_worktree` / `agent-wrangler worktree cleanup`.
- **Verification Metadata Accuracy**: Diff summaries combine `git status --porcelain` and `git diff --stat` so newly created untracked files are always counted, and surface `mainWorktreeDirty` warnings whenever a worktree is branched from `HEAD` while the main working tree has uncommitted edits.
- **Deterministic Report Persistence**: Every worker run writes its full output to `.agent-wrangler/reports/<id>.md` for uniform handoff/auditing, while returning a bounded concise excerpt + `reportPath` + verification metadata (zero extra LLM calls or dependencies).
- **Daemonless Async Reliability**: `wrangle_job` (`action: "start"`) spawns a short-lived detached wrapper process per job that exits as soon as its worker finishes. The wrapper enforces `timeoutMs`, handles `resumeFailed` fallback, commits `sessionId`, persists the report, and updates `.agent-wrangler/jobs/<jobId>.json` under cross-process file locks.

---

## Release Strategy

Under pre-`1.0` SemVer, features land in small, independently testable and shippable incremental milestones (`v0.4.1` -> `v0.4.5`). The minor version bumps to **`v0.5.0`** once all core milestones are complete, documented, and verified cross-platform on Ubuntu and Windows, targeting both GitHub Releases and npm (`npx agent-wrangler`).

---

## Incremental Milestones (`v0.4.x` -> `v0.5.0`)

### `v0.4.1` — Baseline Hygiene & Roadmap

Establish a clean post-`v0.4.0` baseline and lock down the tracked product roadmap and architectural contracts.

- [x] Create tracked `ROADMAP.md` at repository root and link from `README.md` and `README.zh-CN.md`
- [x] Sync `package-lock.json` root metadata (`version` and `bin`) with `package.json` (`0.4.0`)
- [x] Finalize `v0.4.2` -> `v0.5.0` architectural contracts (slot-bound/parallel worktree lifecycle, lean 6-tool MCP surface, read-only `WRANGLER.md` boundary, always-persisted reports, cross-process file locking)
- [ ] *(Optional)* Cut the `v0.4.1` baseline git tag and release if publishing ahead of `v0.4.2`

### `v0.4.2` — Lightweight Git Worktree Isolation & Verification Summaries

Give write-capable workers safe, inspectable Git isolation without silent commits or merges, and standardize accurate diff verification metadata.

- [x] Add `src/worktree.ts` wrapping native `git worktree` (`shell: false`) under `<repo>/.agent-wrangler/worktrees/` with `.gitignore` / `.git/info/exclude` hygiene checks
- [x] Add optional `isolation: "worktree"`, `worktreeName`, `baseRef`, and `keepWorktree` options to `wrangle_agent` and `agent-wrangler run`:
  - Default (no `worktreeName`): bind to `sessionSlot` so `execution` -> `rework` preserves both worktree state and `cwd`-scoped CLI sessions; `resetSession: true` resets cleanly
  - Explicit `worktreeName`: isolate parallel/independent worktrees on dedicated `wrangler/<name>` branches
  - Default retention keeps worktrees on disk until explicitly cleaned up (no silent auto-commit or auto-merge)
- [x] Add `wrangle_worktree` MCP tool (`list`, `diff`, `cleanup`) and `agent-wrangler worktree <list|diff|cleanup>` CLI parity
- [x] Standardize verification metadata envelope (`branch`, `worktreePath`, `changedFilesCount`, `diffStat`, `mainWorktreeDirty`) in `src/run-tool.ts` and `src/description.ts`, combining `git status --porcelain` and `git diff --stat` so untracked files are accurately counted and dirty main working trees emit a clear notice

### `v0.4.3` — Markdown Orchestration Protocol

Establish Git-tracked read-only project conventions and always-persisted file-backed worker reports to keep host context clean and reproducible.

- [x] Support project-level `.agent-wrangler/WRANGLER.md` (or root `WRANGLER.md`) as **read-only project conventions**:
  - Expose discovered path/summary via `wrangle_list_roles` and `SKILL.md`
  - Inject bounded-length project conventions into worker prompts **only on fresh session creation** (never duplicated on resume)
  - Strictly enforce that `WRANGLER.md` can never override `security.allowedRoots`, tool commands, or `writePolicy` / `accessArgs`
- [x] Always persist full worker outputs to `.agent-wrangler/reports/<id>.md` (with run metadata header) and return a deterministic bounded summary + `reportPath` + diff stat to minimize host token burn
- [x] Upgrade `skills/agent-wrangler/SKILL.md` SOP for the full lifecycle: inspect roles & `WRANGLER.md` -> decompose -> isolate in worktree -> verify diff/tests & report -> rework or clean up

### `v0.4.4` — Daemonless Async Parallel Jobs & Cross-Process Locking

Enable reliable concurrent multi-worker runs across isolated worktrees without introducing a resident daemon.

- [x] Upgrade `.agent-wrangler/` concurrency from in-process memory locks to **cross-process file locking** (`.agent-wrangler/locks/` with PID metadata and stale-lock recovery) for `sessions.json` and `jobs/`
- [x] Add file-backed `src/job-store.ts` persisting `.agent-wrangler/jobs/<jobId>.json` (wrapper PID, worker PID, role, slot, worktree, status, exitCode, durationMs, log/report paths) with on-demand PID liveness and stale-job reconciliation
- [x] Implement a per-job short-lived detached runner wrapper (exits immediately upon worker completion) handling `timeoutMs`, `resumeFailed` fallback, `sessionId` commit, report persistence, and final job status writeback
- [x] Expose a single consolidated `wrangle_job` MCP tool (`action: "start" | "status" | "collect" | "cancel" | "list"`) — keeping the full MCP server at **6 tools** — with per-job isolated worktree allocation for concurrent runs
- [x] Add full CLI parity via `agent-wrangler jobs <list|show|wait|cancel|prune>` and `agent-wrangler run --async`

### `v0.4.5` — Project Bootstrap, Ecosystem Presets & Release Automation

Streamline per-repository onboarding, expand presets on demand, and automate GitHub + npm releases.

- [x] Add `agent-wrangler init --project` to scaffold `.agent-wrangler/`, a starter `WRANGLER.md`, and `.gitignore` entries
- [x] Add additional CLI presets and host integrations as ecosystem demand warrants (shipped Gemini CLI `gemini` worker preset + `setup gemini`, plus `setup opencode` host integration)
- [x] Record lightweight local run duration and summary metrics in the job/report ledger
- [x] Add tag-triggered GitHub Release and **npm publish** workflow (enabling zero-clone `npx agent-wrangler` / `npx agent-wrangler-mcp`)

### `v0.5.0` — Complete Lightweight Orchestrator Milestone

Consolidate all `v0.4.x` milestones into a polished, cross-platform verified milestone release.

- [x] Complete end-to-end integration polish across all 6 MCP tools, CLI commands, and the upgraded `SKILL.md` SOP
- [x] Finalize `config.schema.json` covering all `v0.5.0` configuration fields (worktree defaults, `WRANGLER.md` injection budget, report summary limits, job retention)
- [x] Verify full cross-platform E2E test coverage on Ubuntu and Windows (Git worktrees, cross-process file locks, detached job wrappers, and Windows `.cmd` shim execution)
- [x] Update bilingual documentation (`README.md` / `README.zh-CN.md`) and `CHANGELOG.md`
- [ ] Publish official `v0.5.0` milestone release on GitHub Releases and npm (ready for `v0.5.0` tag push)

### `v0.5.1` — Interactive Onboarding Wizard, Per-CLI Role Configuration & `roles` CLI

Add a zero-dependency interactive setup wizard and scriptable role management without expanding the 6-tool MCP surface or runtime dependencies (`SPEC-005`).

- [x] Add `shouldRunInteractiveWizard` and `--yes` / `-y`, `--non-interactive`, `--interactive` / `-i`, `--reconfigure` flags so non-TTY/CI flows stay automatic while TTY `init`, first-time `setup <host>`, and `configure` guide users interactively (`REQ-CFG-01`)
- [x] Implement zero-dependency `src/wizard.ts` (`node:readline/promises` behind injectable `WizardIO`) for workspace allowlist validation, CLI detection/selection (preserving custom tools), per-CLI write policy & role/slot assignment, optional advanced defaults, live `preview`, and optional `check` probe (`REQ-CFG-02`, `REQ-CFG-03`, `REQ-CFG-04`)
- [x] Add atomic `${configPath}.bak` backup option to `saveConfig` and preserve existing `config.json` on `setup <host>` unless `--reconfigure` is passed (`REQ-CFG-04`)
- [x] Add pure role helpers (`src/roles.ts`) and scriptable `agent-wrangler roles <list|add|edit|remove>` subcommands with `--json`, 4-part description flags, slot conflict checks, and last-role guard (`REQ-CFG-05`)
- [x] Add conversational role-configuration protocol to `skills/agent-wrangler/SKILL.md` and sync bilingual docs & `CHANGELOG.md` (`REQ-CFG-06`)

### `v0.5.2` — Sandbox-Audited Hardening, Reliability, `opencode` Worker Preset & CLI Observability

Close the 8 reliability, cross-platform, and usability gaps (`G1`–`G8`) identified by the black-box sandbox audit (`SPEC-006`) while strictly preserving `INV-01` ~ `INV-07`.

- [x] Add built-in `opencode` worker preset (`opencode run --format json`), configurable `PROBE_TIMEOUT_MS` headroom, and clearer PATH auto-detection onboarding hints (`REQ-HRD-01`)
- [x] Enforce `-c core.quotepath=false` on internal `git status` / `git diff` calls for readable Unicode/CJK filenames in diffs and readonly violation alerts (`REQ-HRD-02`)
- [x] Persist diagnostic Markdown reports on failed, timed-out, and cancelled runs (sync + async) without leaking raw prompts (`REQ-HRD-03`)
- [x] Unify cross-process synchronous and asynchronous `maxConcurrentPerWorkdir` enforcement via daemonless PID-checked lease files (`REQ-HRD-04`)
- [x] Align `codex` preset `resumeTemplate` with `{{accessArgs}}` using create+resume-compatible flags (`REQ-HRD-05`)
- [x] Upgrade MCP hot-reload cache from `mtimeMs`-only to composite stat fingerprinting (`mtimeMs + size + ino + ctimeMs`) (`REQ-HRD-06`)
- [x] Add optional `defaults.reportRetentionHours` and `agent-wrangler reports prune` (`REQ-HRD-07`)
- [x] Add top-level `--version` / `-V` and machine-readable `--json` output parity across `check`, `worktree list`, and `jobs list/show` (`REQ-HRD-08`)

### `v0.6.0` — File-Backed Task Workspace & Full-Chain Markdown Handoff Protocol

Replace prompt-only cross-agent handoffs with durable, lock-safe per-task Markdown workspaces and full execution lineage (`SPEC-007`).

- [x] Introduce `.agent-wrangler/tasks/<taskId>/` workspaces (`BRIEF.md`, auto-updated `HANDOFF.md`, `TIMELINE.md`, `steps/NNN-*.md`, `task.json`) with deterministic `## Handoff` extraction and DAG leaf tracking (`REQ-TSK-01` ~ `REQ-TSK-04`)
- [x] Implement bounded read-only Markdown handoff envelopes (`excerpt` / `pointer` / `none`) with `realpath`-validated `contextFiles`, resumed-slot delta deduplication, unknown-`taskId` guard, and automatic `argv`-safe downgrade (`REQ-TSK-05`)
- [x] Integrate lock-safe task step persistence across sync `executeWrangle` and parallel async `wrangle_job` fork/join branches, including failure/timeout/cancel diagnostics (`REQ-TSK-06`)
- [x] Expose 7th MCP tool `wrangle_task` (`create/list/get/update/close`), extend `wrangle_agent` / `wrangle_job` / `wrangle_list_roles`, and add CLI parity (`agent-wrangler tasks ...` and `run --task ...`) (`REQ-TSK-07`)
- [x] Add backward-compatible config defaults (`defaultHandoffMode`, `maxHandoffChars`, `taskRetentionHours`), upgrade `SKILL.md` SOP, and refresh bilingual READMEs & interactive tutorials (`REQ-TSK-08`)

---

## Contributing & Changelog

- Interested in helping with a milestone? See [CONTRIBUTING.md](./CONTRIBUTING.md) for setup instructions and security expectations.
- For shipped changes by version, see [CHANGELOG.md](./CHANGELOG.md).
