# SPEC-006: Sandbox-Audited Hardening, Reliability, `opencode` Worker Preset & CLI Observability

- **Spec ID**: `SPEC-006`
- **Target Milestone**: `v0.5.2`
- **Status**: Implemented
- **Depends On**: `SPEC-005` (`v0.5.1`)
- **Audit Baseline**: Derived from black-box sandbox audit suite `scripts/sandbox/` (`S10` probes `G1`–`G8`)
- **Primary Modules**: `src/presets.ts`, `src/probe.ts`, `src/config.ts`, `src/worktree.ts`, `src/run-tool.ts`, `src/reports.ts`, `src/wrangler.ts`, `src/job-runner.ts`, `src/session-store.ts`, `src/mcp.ts`, `src/cli.ts`, `src/types.ts`, `config.schema.json`, `README.md`, `README.zh-CN.md`, `CHANGELOG.md`

---

## 1. Problem Statement & Goals

Black-box sandbox verification (`scripts/sandbox/run-sandbox-suite.mjs`, Suites `S01`–`S10`) confirmed that `agent-wrangler` `v0.5.0` + `SPEC-005` satisfies all core orchestration, worktree, Markdown protocol, async job, stdio MCP, and security contracts (`29/30` capability cases passing on Windows with zero host side effects), while surfacing **8 concrete gaps (`G1`–`G8`)** that affect real-world reliability, cross-platform ergonomics, and automation:

1. **Missing `opencode` Worker Preset & Probe/Auto-Detect Ergonomics (`G5`)**: `opencode` is currently supported only as an MCP host (`setup opencode`), even though `opencode run --format json` supports headless execution and session resumption (`-s/--session`). Users with only `agy` and `opencode` usable cannot orchestrate `agy <-> opencode` out of the box. Additionally, `PROBE_TIMEOUT_MS` is hardcoded to `5000ms` (risking false timeouts on Windows Node CLI cold starts), and non-interactive `init`/`setup` auto-enables every CLI binary found on `PATH` without noting unauthenticated/unused CLIs.
2. **Unicode / Non-ASCII Git Path Escaping (`G6`)**: Internal `git status` and `git diff` calls inherit Git's default `core.quotepath=true`, turning non-ASCII filenames (e.g., `测试报告.md`) into octal escape sequences (`\346\265...`) inside `readonlyViolations`, `diffStat`, and `worktree diff`.
3. **No Persisted Diagnostic Reports on Failure/Timeout/Cancellation (`G1`)**: Although `ReportStatus` in `src/reports.ts` already defines `'failed' | 'timed_out' | 'cancelled'`, neither `executeWrangle` nor `runDetachedJob` persists a Markdown report when a run fails, times out, or is cancelled — losing full diagnostic stderr/stdout and partial worktree verification metadata.
4. **Split Sync vs. Async Cross-Process Concurrency Accounting (`G2`)**: Synchronous runs enforce `defaults.maxConcurrentPerWorkdir` only via an in-process memory semaphore (`getInProcessActiveCount`), so concurrent CLI/MCP processes running synchronous `run` and asynchronous `run --async` can exceed `maxConcurrentPerWorkdir`.
5. **Codex Preset Resume Access-Policy Drift (`G3`)**: `TOOL_PRESETS.codex.resumeTemplate` omits `{{accessArgs}}`, dropping `--full-auto` / `--dangerously-bypass-approvals-and-sandbox` / readonly sandboxing on resumed turns (such as `execution -> rework`).
6. **MCP Hot-Reload `mtimeMs`-Only Cache Blind Spot (`G4`)**: `src/mcp.ts` caches loaded config strictly by `stat.mtimeMs`, missing consecutive config edits that land within the same filesystem timestamp tick.
7. **Unbounded `.agent-wrangler/reports/` Growth (`G7`)**: While `jobs prune` and `defaults.jobRetentionHours` manage async job retention, `.agent-wrangler/reports/` has no pruning command or retention policy.
8. **Missing CLI `--version` & `--json` Automation Parity (`G8`)**: `agent-wrangler --version` / `-V` fails with `Unknown option(s)`, and machine-readable `--json` output is supported only on `roles list`, not on `check`, `worktree list`, or `jobs list/show`.

**Goal**: Resolve all 8 audited gaps cleanly while upholding every global invariant (`INV-01` ~ `INV-07`) and maintaining 100% backward compatibility with existing `v0.4.0` / `v0.5.0` / `v0.5.1` `config.json` files.

### Non-Goals
- No new MCP tools — MUST strictly preserve `INV-06` (6 MCP tools total).
- No new production runtime dependencies — MUST strictly preserve `INV-07` (`@modelcontextprotocol/sdk` only).
- No resident background daemon or HTTP server — MUST strictly preserve `INV-03`.
- No automatic network/LLM login probes during `init` / `setup` / `check` (never spend tokens or touch user credentials during discovery).
- No breaking changes to existing `config.json` files or existing `wrangle_*` MCP tool schemas.

---

## 2. Normative Requirements

### `REQ-HRD-01`: Built-In `opencode` Worker Preset, Probe Timeout Headroom & PATH Onboarding Clarity (`G5`)
- Add `'opencode'` to `ALL_PRESET_NAMES`, `TOOL_PRESETS`, and `WRITE_POLICY_ARGS` in `src/presets.ts`:
  - Command: `'opencode'`.
  - Uses headless `opencode run` with `--format json` and `-s {{sessionId}}` for resume.
  - Before finalizing `sessionIdPath` and `result.path`, implementation MUST verify the exact JSON event schema emitted by `opencode run --format json` (and include deterministic mock fixture coverage in unit tests).
  - `WRITE_POLICY_ARGS.opencode`:
    - `full`: `['--auto']` (auto-approves non-denied permissions for unattended headless execution).
    - `safe`: `[]` (defers to user's OpenCode default permission rules without `--auto`).
  - `accessArgs.readonly`: `['--agent', 'plan']` (or verified read-only OpenCode agent flag).
  - Add `--auto` to `DANGEROUS_FLAG_RE` in `src/config.ts` so `validateConfig` emits the standard permission-bypass warning consistently when `--auto` is used.
  - Add a default `opencode_exec` role in `DEFAULT_ROLES` (`tool: 'opencode'`, `sessionSlot: 'opencode_exec'`, `access: 'write'`) and update `hostToPresetName('opencode')` to return `'opencode'` (so `setup opencode` excludes `opencode` itself from auto-detected workers, while `setup agy` / `init` can auto-detect and enable `opencode` as a worker!).
  - Update `getDefaultPresetsForHost('agy')` or fallback selection cleanly without breaking existing preset tests that explicitly assert default fallbacks (update corresponding tests explicitly if defaults change).
- **Configurable Probe Timeout**:
  - Increase default `PROBE_TIMEOUT_MS` in `src/probe.ts` from `5_000` ms to `10_000` ms to accommodate Windows Node-based CLI cold starts.
  - Allow optional override via `probeToolBinary(tool, signal, { timeoutMs })` and optional `AGENT_WRANGLER_PROBE_TIMEOUT_MS` environment variable (positive integer, clamped to safe bounds).
- **PATH Auto-Detection Onboarding Clarity**:
  - When `init --yes` or `setup <host> --yes` auto-detects multiple CLIs from `PATH`, print a clear one-line note clarifying that `PATH` detection checks binary presence only (not account login/API keys) and reminding users they can prune unused CLIs via `agent-wrangler configure`, `agent-wrangler roles remove`, or `--presets <list>`.

### `REQ-HRD-02`: Non-ASCII / Unicode Git Path Fidelity (`G6`)
- Internal `git status` and `git diff` invocations in `src/worktree.ts` (`getGitStatus`, `computeVerificationSummary`, `diffWorktree`) and `src/run-tool.ts` (`captureGitStatusMap`) MUST pass `-c`, `core.quotepath=false` ahead of the git subcommand while strictly maintaining `shell: false` (`INV-01`).
- `parseGitStatusPorcelain` MUST preserve unquoted UTF-8 non-ASCII filenames verbatim (e.g., `测试报告.md`, accented Latin, spaces) across both Windows and POSIX.
- `readonlyViolations`, `VerificationSummary.diffStat`, and `WorktreeDiffResult` (`statusLines`, `diffStat`, `patch`) MUST display readable UTF-8 filenames rather than octal escape sequences (`\346\265...`).

### `REQ-HRD-03`: Persisted Diagnostic Reports for Failed, Timed-Out & Cancelled Runs (`G1`)
- Extend `ToolRunError` (in `src/types.ts` / `src/run-tool.ts`) to optionally carry bounded diagnostic excerpts (`stdoutExcerpt`, `stderrExcerpt`, `exitCode`) when a CLI exits non-zero, times out, or is aborted.
- **`executeWrangle` (`src/wrangler.ts`)**:
  - When `runTool` throws `ToolRunError` (`exit`, `timeout`, `aborted`, `spawn`, `arg_limit`), attempt best-effort report persistence via `persistWorkerReport` using mapped `ReportStatus`:
    - `timeout` -> `'timed_out'`
    - `aborted` -> `'cancelled'`
    - all other failures -> `'failed'`
  - Include error message, exit code (if any), bounded stderr/stdout diagnostic body, and best-effort `VerificationSummary` (so partial worktree edits remain visible).
  - Never persist raw user `prompt` text (`INV` from `SPEC-002 REQ-MD-04`).
  - Append `(diagnostic report: <reportPath>)` to the thrown error message (and attach `reportPath` property on the error) so both CLI and MCP callers immediately receive the diagnostic report path.
  - Report write failures inside error handling MUST NOT mask the original `ToolRunError`.
- **`runDetachedJob` (`src/job-runner.ts`)**:
  - When the detached job fails, times out, or is cancelled, persist (or reuse from the caught error) the diagnostic report and record `reportPath` on the terminal `JobRecord` so `jobs show` / `wrangle_job(action="collect")` exposes the failure report path uniformly.

### `REQ-HRD-04`: Unified Cross-Process Sync + Async Workdir Concurrency Accounting (`G2`)
- Introduce daemonless (`INV-03`) cross-process synchronous execution leases under `<stateDir>/locks/` (e.g., `active-sync-<pid>-<token>.lease` containing `{ pid, token, createdAt, role }`), managed inside `src/file-lock.ts` / `src/session-store.ts`:
  - Active lease count MUST reconcile dead PIDs lazily via `isPidAlive(pid)` and reclaim stale/dead lease files automatically.
  - Acquisition and release MUST happen under the workdir cross-process metadata lock (`workdir`) to prevent TOCTOU races.
- **Unified Enforcement**:
  - `startJob` (`src/job-runner.ts`) MUST compute total active workdir runs as `activeAsyncJobs.length + activeSyncLeases.length` (replacing memory-only `getInProcessActiveCount`) before reserving a new async job.
  - `executeWrangle` (`src/wrangler.ts`, when `skipWorkdirSemaphore` is falsy) MUST check/acquire a cross-process sync lease against `defaults.maxConcurrentPerWorkdir` (accounting for both active sync leases and active async jobs in `<stateDir>/jobs/`), waiting abortably (respecting `AbortSignal`) or rejecting cleanly on abort, and always removing its lease in `finally`.
- Zero resident daemon (`INV-03`); crashed processes leave at most a dead-PID lease file that is immediately reclaimed on the next check.

### `REQ-HRD-05`: Codex Preset Resume Access-Policy Parity (`G3`)
- Update `TOOL_PRESETS.codex` in `src/presets.ts` so both `createTemplate` and `resumeTemplate` consistently include `{{accessArgs}}` using flags supported by BOTH `codex exec` and `codex exec resume`:
  - `accessArgs.readonly`: `['-c', 'sandbox_mode="read-only"']` (verified supported by `codex exec` and `codex exec resume`, unlike `--sandbox` which `codex exec resume` rejects).
  - `accessArgs.write` (`full`): `['--dangerously-bypass-approvals-and-sandbox']`.
  - `accessArgs.write` (`safe`): `['--full-auto']`.
- Update `src/config.ts` / `src/presets.ts` tests and `applyWritePolicy('codex', ...)` accordingly.
- Existing user `config.json` files already containing `codex` without `{{accessArgs}}` in `resumeTemplate` MUST remain 100% valid (no breaking validation error).

### `REQ-HRD-06`: Composite Stat Fingerprinting for Race-Free MCP Hot-Reload (`G4`)
- Replace `getConfigMtimeMs(configPath)` (or add `getConfigFingerprint(configPath)`) in `src/config.ts` returning a deterministic string fingerprint combining `mtimeMs`, `size`, `ino`, and `ctimeMs` (or `null` on `ENOENT`).
- Update `src/mcp.ts` (`ConfigCache`) to compare the composite fingerprint instead of `mtimeMs` alone, ensuring rapid back-to-back edits within the same filesystem timestamp granularity always invalidate cache and hot-reload immediately.

### `REQ-HRD-07`: Report Retention Lifecycle (`reports prune` & `defaults.reportRetentionHours`) (`G7`)
- Add optional `defaults.reportRetentionHours` (positive integer `>= 1`, default `168`) to `DefaultsConfig`, `ResolvedDefaultsConfig`, `src/config.ts`, and `config.schema.json` (100% backward compatible when omitted).
- Add `pruneReports(workdir, allowedRoots, options?)` in `src/reports.ts`:
  - Deletes `.md` report files under `<stateDir>/reports/` older than `olderThanHours` (default `defaults.reportRetentionHours`), or all `.md` report files when `all: true`.
  - Never deletes non-report files or traverses outside `<stateDir>/reports/` (`INV-02`).
  - Returns `{ pruned: string[], kept: number }`.
- Expose CLI subcommand:
  - `agent-wrangler reports prune --workdir <dir> [--older-than <hours>] [--all] [--json] [--config <path>]`
  - Also support optional `--include-reports` flag on `agent-wrangler jobs prune` to prune terminal job reports alongside pruned jobs.
- Keep MCP surface strictly at 6 tools (`INV-06`).

### `REQ-HRD-08`: Top-Level CLI `--version` & Machine-Readable `--json` Parity (`G8`)
- Add top-level `--version` and `-V` handling in `src/cli.ts` printing the package version from `package.json` (matching `SERVER_VERSION`) and exiting `0` without requiring a `config.json`.
- Extend `--json` output support consistently to:
  - `agent-wrangler check --json` — prints `{ ok, configPath, warnings, tools }` as valid JSON (preserving exit code `0` when `ok` else `1`).
  - `agent-wrangler worktree list --json --workdir <dir>` — prints `{ workdir, worktrees }`.
  - `agent-wrangler jobs list --json --workdir <dir> [--active|--terminal]` — prints `{ workdir, jobs, metrics }`.
  - `agent-wrangler jobs show <jobId> --json --workdir <dir>` — prints the `JobRecord` JSON.
- Update `printHelp()`, `README.md`, `README.zh-CN.md`, and `CHANGELOG.md` to document all new flags and presets.

---

## 3. Edge Cases & Failure Modes

| Edge Case | Required Behavior |
| --- | --- |
| Existing `v0.4.0` / `v0.5.0` `config.json` without `defaults.reportRetentionHours` or without `opencode` | MUST validate and load with zero errors (`reportRetentionHours` defaults to `168`). |
| `opencode` installed as Host (`setup opencode`) vs Worker (`setup agy` / `init`) | `setup opencode` MUST exclude `opencode` from auto-detected worker presets; `setup agy` MUST include `opencode` when detected on `PATH`. |
| Non-ASCII filename with spaces and CJK characters (e.g., `文档/测试 报告.md`) in worktree & readonly mode | MUST appear verbatim in `readonlyViolations`, `diffStat`, `statusLines`, and `patch` without octal escapes on both Windows and Linux. |
| Worker fails AND `.agent-wrangler/reports/` is read-only / unwritable | Original `ToolRunError` MUST still be thrown cleanly with a non-fatal warning; never mask the root cause error. |
| Worker fails with sensitive token in `prompt` | Persisted failure report MUST NOT write the raw `prompt` text to disk. |
| Process holding a sync concurrency lease crashes via `SIGKILL` / `taskkill /F` | Next `executeWrangle` or `startJob` MUST detect dead PID via `isPidAlive`, delete the stale `.lease` file, and proceed without manual intervention. |
| Sync `executeWrangle` waits for cross-process concurrency slot while `AbortSignal` fires | MUST abort immediately without leaking a `.lease` file. |
| Two `config.json` writes occur within the same millisecond (identical `mtimeMs`, different `size` or `ino`) | MCP `listTools` / `callTool` MUST detect fingerprint change and reload immediately. |
| `reports prune` run on a repo with no `.agent-wrangler/reports/` directory | MUST succeed cleanly with `{ pruned: [], kept: 0 }` and exit `0`. |
| `agent-wrangler --version` invoked when no `~/.agent-wrangler/config.json` exists | MUST print `package.json` version and exit `0`. |

---

## 4. Acceptance Scenarios (`GIVEN / WHEN / THEN`)

### Scenario HRD-A: `opencode` Worker Preset & Bidirectional `agy <-> opencode` Setup (`REQ-HRD-01`)
- **GIVEN** a sandbox with `agy` and `opencode` on `PATH`
- **WHEN** running `agent-wrangler setup agy --yes --root <ws>`
- **THEN** `config.json` auto-detects and enables `opencode` (with default role `opencode_exec`) while excluding `antigravity`; `agent-wrangler policy opencode safe` switches `accessArgs.write` from `['--auto']` to `[]`; and `agent-wrangler test opencode` passes all 4 create -> extractSessionId -> resume -> verifyMemory steps.

### Scenario HRD-B: Unicode Filenames Without Octal Escaping (`REQ-HRD-02`)
- **GIVEN** a Git repository where a worker creates `测试报告.md`
- **WHEN** running either a readonly role (triggering mutation alert) or an isolated worktree write run followed by `worktree diff`
- **THEN** `readonlyViolations`, `diffStat`, and `worktree diff` contain literal `测试报告.md` and zero octal `\346` escapes.

### Scenario HRD-C: Diagnostic Report on Failed, Timed-Out & Cancelled Runs (`REQ-HRD-03`)
- **GIVEN** a configured project repo
- **WHEN** a synchronous `run` fails (exit 2) or times out, AND an async job fails or is cancelled
- **THEN** `.agent-wrangler/reports/` receives Markdown reports with `status: "failed" | "timed_out" | "cancelled"`, diagnostic stderr/stdout excerpts, zero raw prompt leakage, and the terminal `JobRecord.reportPath` & thrown error message reference the saved report path.

### Scenario HRD-D: Cross-Process Unified Sync + Async Concurrency Cap (`REQ-HRD-04`)
- **GIVEN** `defaults.maxConcurrentPerWorkdir = 1`
- **WHEN** OS Process A runs a synchronous `agent-wrangler run` for 2s and OS Process B concurrently runs `agent-wrangler run --async` on a different slot in the same workdir
- **THEN** Process B immediately rejects with `Concurrency limit reached (1/1)` while Process A is active, and succeeds once Process A finishes (or if Process A is forcibly killed, the stale lease is automatically reclaimed).

### Scenario HRD-E: Codex Resume Policy Parity (`REQ-HRD-05`)
- **GIVEN** `codex` initialized with `--write-policy safe` (and a readonly role)
- **WHEN** running `execution` (turn 1) followed by `rework` (turn 2 resume)
- **THEN** both turn 1 and turn 2 pass `--full-auto`, and a readonly `codex` role passes `-c sandbox_mode="read-only"` on both create and resume.

### Scenario HRD-F: Same-Tick MCP Hot-Reload, Report Pruning & CLI `--version`/`--json` (`REQ-HRD-06` ~ `REQ-HRD-08`)
- **GIVEN** a live `agent-wrangler-mcp` process
- **WHEN** `config.json` is mutated with identical `mtimeMs` (different `size`), `reports prune --all` is invoked, and `--version` / `check --json` / `worktree list --json` / `jobs list --json` are executed
- **THEN** MCP hot-reloads the new role immediately, `reports prune` clears old reports safely, `--version` prints the exact `package.json` version with exit `0`, and all `--json` commands emit strictly parseable JSON.

---

## 5. Verification Test Plan

1. **Unit & Integration Tests**:
   - `tests/presets-and-integrations.test.ts`: `opencode` worker preset, `WRITE_POLICY_ARGS.opencode`, `hostToPresetName('opencode')`, `codex` create+resume `{{accessArgs}}` parity, `DANGEROUS_FLAG_RE` `--auto` warning.
   - `tests/worktree.test.ts` & `tests/wrangle-flow.test.ts`: Unicode/CJK filename (`测试报告.md`) in `diffWorktree`, `computeVerificationSummary`, and `readonlyViolations`.
   - `tests/reports.test.ts` & `tests/job-store.test.ts`: Failed/timed_out/cancelled report persistence (sync + async), raw prompt non-leakage, unwritable reports dir graceful fallback, `pruneReports` & `reports prune` CLI.
   - `tests/file-lock.test.ts` & `tests/job-store.test.ts`: Cross-process sync + async concurrency lease enforcement and dead-PID lease reclamation.
   - `tests/mcp.test.ts`: Same-`mtimeMs` composite fingerprint hot-reload test, confirming `INV-06` (strictly 6 MCP tools).
   - `tests/bootstrap-and-release.test.ts` (or CLI parity suite): `--version`/`-V`, `check --json`, `worktree list --json`, `jobs list --json`, `jobs show --json`.
2. **Sandbox Audit Regression Gate (`scripts/sandbox/`)**:
   - Re-run `node scripts/sandbox/run-sandbox-suite.mjs --report-dir <tmp>` and verify **all 8 `S10` probes (`G1`–`G8`) transition from `CONFIRMED_GAP` to `NO_GAP`** (with `S01`–`S09` remaining 100% green and Host Integrity Guard passing with zero host mutation).
3. **Full Quality Gate**:
   ```bash
   npm run typecheck
   npm run build
   npm test
   node scripts/verify-release.mjs --check-pack <pack-dry-run.json>
   ```
   Confirm `INV-01` ~ `INV-07` remain green across every suite.
