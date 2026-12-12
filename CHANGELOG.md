# Changelog

All notable changes to `agent-wrangler` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.6.0] - 2026-12-12

### Added
- **File-Backed Task Workspace & Full-Chain Markdown Handoff Protocol (`SPEC-007`)**:
  - Added per-task Markdown workspaces under `<stateDir>/tasks/<taskId>/` (`src/task-store.ts`) maintaining `task.json` (cross-process locked atomic ledger), `BRIEF.md`, auto-regenerated `HANDOFF.md` (rolling baton with deterministic `## Handoff` extraction and bounded fallback), `TIMELINE.md` (chronological DAG audit log), and numbered immutable `steps/NNN-<role>-<tool>.md` artifacts (`REQ-TSK-01` ~ `REQ-TSK-04`).
  - Added secure Markdown handoff envelope injection (`src/handoff.ts`) supporting `excerpt` (default bounded inline summary + canonical absolute paths), `pointer` (paths only), and `none`, with `realpath`-validated `contextFiles` (`INV-02`), read-only prose boundaries (`INV-04`), resumed-slot delta deduplication, unknown-`taskId` typo guard (with explicit `taskTitle` auto-create), and automatic `argv`-safe downgrade from `excerpt` to `pointer` (`REQ-TSK-05`).
  - Integrated lock-safe task DAG lineage across both synchronous `executeWrangle` and daemonless parallel async `wrangle_job` (`startJob` snapshots `parentSteps` so parallel worktree branches fork from the same upstream step and fan-in via `fromSteps`, while failed/timed-out/cancelled steps also persist cleanly to `steps/` and `TIMELINE.md`) (`REQ-TSK-06`).
  - Added focused 7th MCP tool `wrangle_task` (`action: "create" | "list" | "get" | "update" | "close"`), extended `wrangle_agent` and `wrangle_job(start)` with `taskId` / `taskTitle` / `fromSteps` / `contextFiles` / `handoffMode`, surfaced `activeTasks` on `wrangle_list_roles(workdir)`, and added full CLI parity via `agent-wrangler tasks <create|list|show|note|close|prune|export>` and `run --task / --task-title / --from-step / --context-file / --handoff` (`REQ-TSK-07`).
  - Added backward-compatible `defaults.defaultHandoffMode` (default `"excerpt"`), `defaults.maxHandoffChars` (default `3000`), and `defaults.taskRetentionHours` (default `720`) to `config.schema.json` and `src/config.ts`, upgraded `skills/agent-wrangler/SKILL.md`, synced bilingual READMEs, and published interactive beginner tutorials (`docs/tutorial.html` & `docs/tutorial.zh-CN.html`) (`REQ-TSK-08`).

## [0.5.2] - 2026-12-12

### Added
- **Sandbox-Audited Hardening, Reliability, `opencode` Worker Preset & CLI Observability (`SPEC-006`)**:
  - Added built-in **`opencode`** worker preset (`opencode run --format json`, `-s {{sessionId}}`, stdin prompts, JSONL `sessionID` / `part.text`, `full: ['--auto']`, `safe: []`, `readonly: ['--agent', 'plan']`), default `opencode_exec` role, bidirectional `hostToPresetName('opencode')` exclusion, `--auto` dangerous-flag validation warning, configurable `PROBE_TIMEOUT_MS` (default raised from `5000ms` to `10000ms`, overridable via `AGENT_WRANGLER_PROBE_TIMEOUT_MS` or options), and PATH auto-detection onboarding clarity note (`REQ-HRD-01`).
  - Persisted diagnostic Markdown reports on failed, timed-out, and cancelled runs for both synchronous `executeWrangle` and daemonless async jobs (`runDetachedJob` / `cancelJob`) with bounded stderr/stdout excerpts, exit code, and partial worktree verification metadata — without ever writing raw user prompts (`REQ-HRD-03`).
  - Added optional `defaults.reportRetentionHours` (default `168`, `config.schema.json` synced), `pruneReports()`, `agent-wrangler reports prune --workdir <dir> [--older-than <hours>] [--all] [--json]`, and `--include-reports` on `agent-wrangler jobs prune` (`REQ-HRD-07`).
  - Added top-level `agent-wrangler --version` / `-V` (works without `config.json`) and machine-readable `--json` output parity across `check`, `worktree list`, `jobs list`, `jobs show`, and `reports prune` (`REQ-HRD-08`).

### Fixed
- **Unicode / Non-ASCII Git Path Fidelity (`REQ-HRD-02`)**: Internal `git status` and `git diff` calls now pass `-c core.quotepath=false` (with `shell: false`), preventing octal escaping of CJK/Unicode filenames in `readonlyViolations`, `diffStat`, and `worktree diff`.
- **Unified Cross-Process Sync + Async Concurrency Accounting (`REQ-HRD-04`)**: Introduced daemonless PID-checked synchronous execution leases (`.agent-wrangler/locks/active-sync-<pid>-<token>.lease`) with automatic dead-PID reclamation so synchronous `run` and asynchronous `run --async` share one cross-process `defaults.maxConcurrentPerWorkdir` limit.
- **Codex Preset Resume Access-Policy Parity (`REQ-HRD-05`)**: Added `{{accessArgs}}` to `TOOL_PRESETS.codex.resumeTemplate` and switched `codex.accessArgs.readonly` to `-c sandbox_mode="read-only"` (compatible with both `codex exec` and `codex exec resume`), while remaining 100% backward compatible with existing user `config.json` files.
- **Race-Free MCP Hot-Reload (`REQ-HRD-06`)**: Upgraded `agent-wrangler-mcp` config cache invalidation from `mtimeMs`-only to composite stat fingerprinting (`mtimeMs + size + ino + ctimeMs` via `getConfigFingerprint`), eliminating same-tick reload blind spots while keeping strictly 6 MCP tools (`INV-06`).

## [0.5.1] - 2026-12-10

### Added
- **Interactive Onboarding Wizard, Per-CLI Role Configuration & `roles` CLI (`SPEC-005`)**:
  - Added zero-dependency interactive setup wizard (`src/wizard.ts`, backed by `node:readline/promises` behind an injectable `WizardIO` interface) for `agent-wrangler init`, first-time `agent-wrangler setup <host>`, `agent-wrangler setup <host> --reconfigure`, and standalone `agent-wrangler configure`, preserving `INV-07` (`@modelcontextprotocol/sdk` only) and `INV-06` (6 MCP tools) (`REQ-CFG-01` ~ `REQ-CFG-04`).
  - Added `shouldRunInteractiveWizard` and `--yes` (`-y`), `--non-interactive`, `--interactive` (`-i`), and `--reconfigure` flags so non-TTY shells, CI pipelines, `--yes`, `--print-only`, `init --project`, and explicit `--presets` (without `--interactive`) stay strictly non-interactive, while `setup <host>` preserves existing `config.json` unless `--reconfigure` is passed (`REQ-CFG-01`, `REQ-CFG-04`).
  - Added atomic `.bak` backup option (`saveConfig(raw, explicitPath, { backup: true })`) in `src/config.ts`, copying previous file bytes atomically to `${configPath}.bak` before replacing `config.json` (`REQ-CFG-04`).
  - Added pure role-management helpers (`src/roles.ts`: `composeRoleDescription`, `findCompatibleSlots`, `findSlotOwner`, `addRoleToConfig`, `editRoleInConfig`, `removeRoleFromConfig`) and full scriptable CLI subcommands `agent-wrangler roles <list|add|edit|remove>` with `--json`, 4-part structured description flags (`--use-for`, `--avoid`, `--precondition`, `--output`), slot conflict guards, and last-role removal protection (`REQ-CFG-05`).
  - Added `## Guided Role Configuration (Conversational Setup)` to `skills/agent-wrangler/SKILL.md` and synced `README.md` / `README.zh-CN.md` (`REQ-CFG-06`).

## [0.5.0] - 2026-12-08

### Added
- **Project Bootstrap, Ecosystem Presets, Local Metrics & Release Automation (`SPEC-004`)**:
  - Added `agent-wrangler init --project [--workdir <dir>] [--force]` (`src/bootstrap.ts`) to idempotently scaffold `.agent-wrangler/`, a starter `WRANGLER.md` conventions file, and `.gitignore` entry without touching global `~/.agent-wrangler/config.json` (`REQ-OPS-01`).
  - Added first-class **Gemini CLI (`gemini`)** preset (`gemini -p --output-format json`, `--resume`, `full: --approval-mode yolo`, `safe: --approval-mode auto_edit`, `readonly: --approval-mode plan`), default `gemini_exec` role, and host integration (`agent-wrangler setup gemini` merging `~/.gemini/settings.json` + installing `.gemini/skills/agent-wrangler/SKILL.md`) (`REQ-OPS-02`).
  - Added built-in **`agy_exec`** write role for Antigravity (`antigravity`, slot `agy_exec`, `access: "write"`) alongside readonly `planning`/`review` so external hosts can delegate general multi-file implementation and code edits directly to `agy`.
  - Added first-class **OpenCode (`opencode`)** host integration (`agent-wrangler setup opencode` and `agent-wrangler mcp-config --format opencode`), safely merging `~/.config/opencode/opencode.json` (or `./opencode.json`) with OpenCode's native `mcp` schema (`type: "local"`, `command[]`, `environment`), raising `timeout` / `experimental.mcp_timeout` to `600000` ms, and installing skills to `.agents/skills` (wiring `skills.paths` at project scope to avoid `.opencode/` plugin bootstrap overhead).
  - Added top-level `changedFilesCount` metric on terminal `JobRecord` entries and on-demand `summarizeJobMetrics` (`medianDurationMs`, `totalDurationMs`, and per-status counts) to `agent-wrangler jobs list` (`REQ-OPS-03`).
  - Added tag-triggered `.github/workflows/release.yml` and `scripts/verify-release.mjs` enforcing tag-to-`package.json` parity, `INV-07` single runtime dependency check, Ubuntu + Windows Node 20/22 CI matrix, `npm pack --dry-run` tarball verification, npm provenance publishing, and GitHub Release creation (`REQ-OPS-04`).
  - Consolidated `config.schema.json` across all `v0.5.0` fields with `additionalProperties: false` and verified 100% backward compatibility with `v0.4.0` configs (`REQ-REL-01`).
  - Synced `skills/agent-wrangler/SKILL.md` (all 6 MCP tools including `wrangle_job`), `README.md`, `README.zh-CN.md`, `ROADMAP.md`, and `specs/` to 1:1 parity with `v0.5.0` (`REQ-REL-02`).
- **Lightweight Git Worktree Isolation & Verification Summaries (`SPEC-001`)**:
  - Added `src/worktree.ts` wrapping native `git worktree` (`shell: false`) under `<repo>/.agent-wrangler/worktrees/` with slot-bound default reuse (`slot-<sessionSlot>`) and explicit `worktreeName` isolation, without silent auto-commit or auto-merge.
  - Added `wrangle_worktree` MCP tool (`list`, `diff`, `cleanup`) and `agent-wrangler worktree <list|diff|cleanup>` CLI parity, plus standardized `verification` metadata (`changedFilesCount`, `untrackedFilesCount`, `commitsAhead`, `diffStat`, `mainWorktreeDirty`).
- **Cross-Process File Locking & Daemonless Async Parallel Jobs (`SPEC-003`)**:
  - Added zero-dependency cross-process advisory file locking (`src/file-lock.ts`) under `.agent-wrangler/locks/` using atomic `wx` file creation, PID/token metadata, jittered abortable backoff, dead-PID and stale-age reclamation, and owner-token verification on release (`REQ-JOB-01`).
  - Upgraded `src/session-store.ts` (`commitSlot`, `clearWorktreeSlots`, `withSlotLock`) and `src/worktree.ts` metadata persistence (`worktrees.json`) to use cross-process file locks alongside in-process ordering, and exposed `getInProcessActiveCount` for workdir concurrency accounting.
  - Added file-backed async job ledger (`src/job-store.ts`) persisting `.agent-wrangler/jobs/<jobId>.json` atomically with immutable terminal states (`succeeded`, `failed`, `timed_out`, `cancelled`), private `0o600` `.prompt` handoff files, `.cancel` markers, on-demand PID liveness & crash reconciliation (`REQ-JOB-02`, `REQ-JOB-04`), and safe `pruneJobs`.
  - Added numeric-PID process tree termination `killPidTree(pid)` and `onSpawn` callback hook in `src/process.ts` / `src/run-tool.ts` / `src/wrangler.ts` (`REQ-JOB-03`, `REQ-JOB-04`).
  - Implemented short-lived per-job detached runner (`src/job-runner.ts` + internal `cli.js __job-runner`) with `shell: false`, automatic per-job worktree allocation (`job-<shortId>`) when `isolation: "worktree"` has no explicit `worktreeName` (`REQ-JOB-05`), `timeoutMs` enforcement, `resumeFailed` fallback, report persistence, and immediate exit upon completion (`INV-03`).
  - Exposed consolidated MCP Tool #6 `wrangle_job` (`action: "start" | "status" | "collect" | "cancel" | "list"`) keeping the total MCP surface capped at **6 tools** (`INV-06`), with strict action-specific parameter validation and full CLI parity via `agent-wrangler run --async` and `agent-wrangler jobs <list|show|wait|cancel|prune>` (`REQ-JOB-06`).
  - Added optional `defaults.jobRetentionHours` (default `168`) to config validation and `config.schema.json` (100% backward compatible with `v0.4.0` configs).
- **Markdown Orchestration Protocol (`SPEC-002`)**:
  - Added project-level read-only `WRANGLER.md` discovery (`discoverWranglerMd`) with strict 4-level precedence (`.agent-wrangler/WRANGLER.md` and `WRANGLER.md` in `workdir`, then canonical Git `repoRoot` inside `security.allowedRoots`) and `realpath` symlink escape protection (`INV-02` / `INV-04`).
  - Surfaced `projectConventions` (`found`, `path`, `chars`, `truncatedForInjection`, bounded `preview <= 1500` chars) from `wrangle_list_roles(workdir)`.
  - Added bounded first-turn `WRANGLER.md` prompt injection on fresh sessions and `resumeFailed` fallbacks (skipped on resumed sessions to avoid repeated token burn), configurable via `defaults.injectWranglerMd` (default `true`) and `defaults.maxWranglerMdChars` (default `4000`).
  - Added always-persisted, un-truncated Markdown worker reports written atomically to `.agent-wrangler/reports/<YYYYMMDD-HHMMSS>-<role>-<hex>.md` with YAML 1.2 frontmatter, `## Verification Summary`, and full `## Worker Output` (without persisting raw `prompt` text).
  - Exposed `reportPath` and `wranglerMdInjected` in `WrangleOutput` / MCP `structuredContent` and `report=<relativeOrBasename>` in `formatHeader`.
  - Upgraded `skills/agent-wrangler/SKILL.md` to cover the full Discover -> Isolate -> Verify -> Iterate/Clean Up orchestration lifecycle.

### Changed
- **Tighter Default Inline Summary Length (`defaults.maxSummaryChars`)**: Introduced optional `defaults.maxSummaryChars` (default `4000`, `>= 200`, capped by `defaults.maxOutputChars`), which intentionally shortens the default inline response returned by `wrangle_agent` compared to `v0.4.0` (`20000`) while guaranteeing zero data loss via the always-persisted `reportPath` and deterministic head+tail (`~65% / ~35%`) excerpt. Users who prefer the previous inline size can set `"maxSummaryChars": 20000` under `defaults` in `config.json`.

## [0.4.0] - 2026-12-01

### Added
- **PATH CLI Auto-Detection** (`detectInstalledPresets`): `init` and `setup <host>` now probe `PATH` to enable installed CLIs automatically (excluding the host itself during `setup`), falling back gracefully to default presets if none are found.
- **Per-Agent Write Policies (`full` / `safe`)**:
  - Added `WRITE_POLICY_ARGS`, `parseWritePolicySpec`, and `applyWritePolicy` covering all 5 built-in presets (`antigravity`, `codex`, `claude`, `cursor`, `qoder`).
  - Added `--write-policy <full|safe|tool=policy,...>` to `init` and `setup` (defaulting to autonomous headless `full`).
  - Added `agent-wrangler policy <tool|all> <full|safe>` subcommand to toggle any tool's write flags safely without hand-editing CLI arguments.
- **Dynamic MCP `SERVER_VERSION`**: Reads version directly from `package.json` to eliminate version drift.
- **Valid `$schema` URL**: Generated `config.json` now references `https://raw.githubusercontent.com/gepeiyu/agent-wrangler/main/config.schema.json`.

### Changed
- **Unified English Runtime Surface**: Standardized `skills/agent-wrangler/SKILL.md`, MCP tool/parameter descriptions, built-in tool/role presets, and description lint hints to clean English while keeping `README.md` / `README.zh-CN.md` bilingual.
- Renamed internal config types from `PluginConfig` / `RawPluginConfig` to `WranglerConfig` / `RawWranglerConfig`.

### Removed
- Removed the host-specific `antigravity-plugin/` directory and `validate:plugin` script; all hosts now share the unified MCP Server + `skills/agent-wrangler/SKILL.md` + `setup <host>` workflow.
- Removed legacy DSH compatibility shims (`dsh-agent-wrangler` bin, `DSH_AGENT_WRANGLER_CONFIG`, `DSH_HOME`, `getLegacyConfigPath`, `.dsh-agent-wrangler/` state directory fallback) and the legacy `setup-agy` CLI alias.

## [0.3.0] - 2026-12-01

### Added
- **Universal Agent Skill (`skills/agent-wrangler/SKILL.md`)** following the open Agent Skills specification (`npx skills add`, `~/.agents/skills/`, `.agents/skills/`, plus per-client skill dirs).
- **Multi-harness integration module (`src/integrations.ts`)** and new CLI commands (`setup`, `mcp-config`, `install-skill`).
- **First-class Qoder support** as both Host and Worker (`TOOL_PRESETS.qoder` + `qoder_exec` role).
- **First-class Cursor Host support** via safe atomic JSON merge into `~/.cursor/mcp.json` / `.cursor/mcp.json` and `.cursor/skills/`.
- Full built-in role mappings for all 5 presets (`planning`, `review`, `execution`, `rework`, `claude_exec`, `second_opinion`, `cursor_exec`, `qoder_exec`) and `--presets all` shorthand.
- Dedicated vector logo (`assets/logo.svg`), bilingual README (`README.md` / `README.zh-CN.md`), MIT `LICENSE`, and GitHub Actions CI.

### Changed
- Made `wrangle_agent` tool descriptions, MCP guidance, and Skill SOP host-agnostic.
- Upgraded `TOOL_PRESETS.antigravity` with clean JSON `response` extraction.
- Fixed `TOOL_PRESETS.cursor` headless flags (`--trust`, `--resume {{sessionId}}`, `--mode plan`, `session_id` + `result` extraction with legacy `chatId` regex fallback).

## [0.2.0] - 2026-11-30

### Changed
- Renamed package and repository from `dsh-agent-wrangler` to `agent-wrangler`.
- Refactored into a pure Node.js stdio MCP Server (`@modelcontextprotocol/sdk`) and standalone CLI.

## [0.1.0] - 2026-11-29

### Added
- Initial implementation of core orchestration engine: config validator, `realpath`-hardened `allowedRoots` workdir isolation, per-slot session continuity with file locks & concurrency semaphores, `shell: false` Windows `.cmd` shim resolution, readonly Git mutation detection, and roundtrip CLI testing.
