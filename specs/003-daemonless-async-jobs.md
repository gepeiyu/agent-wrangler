# SPEC-003: Cross-Process File Locking & Daemonless Async Parallel Jobs

- **Spec ID**: `SPEC-003`
- **Target Milestone**: `v0.4.4`
- **Status**: Implemented
- **Depends On**: `SPEC-001` (`v0.4.2`), `SPEC-002` (`v0.4.3`)
- **Primary Modules**: `src/file-lock.ts` (new), `src/job-store.ts` (new), `src/job-runner.ts` (new), `src/session-store.ts`, `src/process.ts`, `src/mcp.ts`, `src/cli.ts`

---

## 1. Problem Statement & Goals

Currently:
1. `wrangle_agent` blocks synchronously until the external CLI finishes (which can take 5–20 minutes on large coding tasks), preventing a host agent from fanning out parallel workers across isolated worktrees or doing other work while waiting.
2. `src/session-store.ts` uses **in-memory** mutexes and semaphores (`AbortableKeyedLock` / `AbortableKeyedSemaphore`). As soon as multiple processes (MCP server, CLI `agent-wrangler jobs`, and background worker wrappers) concurrently access `<repo>/.agent-wrangler/`, in-memory locks provide zero mutual exclusion.

**Goal**:
1. Replace in-memory state locks with **cross-process advisory file locks** under `.agent-wrangler/locks/` (zero external dependencies, Windows + POSIX safe).
2. Enable **daemonless async parallel jobs** using short-lived per-job detached wrapper processes that exit immediately when their single worker completes (`INV-03`).
3. Expose a single consolidated MCP tool (`wrangle_job`, bringing total MCP tools to the cap of **6** per `INV-06`) with full CLI parity (`agent-wrangler jobs <list|show|wait|cancel|prune>` and `agent-wrangler run --async`).

### Non-Goals
- No always-on background daemon, socket server, or IPC broker (`INV-03`).
- No distributed queue across machines.
- No third-party lockfile or queue libraries (`INV-07`).

---

## 2. Normative Requirements

### `REQ-JOB-01`: Cross-Process File Locking (`src/file-lock.ts`)
- Lock files MUST live under `<stateDir>/locks/<sha256-prefix>-<sanitizedName>.lock`.
- Acquisition MUST use atomic file creation (`fs.open(lockPath, 'wx')`), writing JSON metadata:
  ```json
  { "pid": 12345, "token": "random-16-byte-hex", "createdAt": "2026-12-07T12:00:00.000Z", "key": "sessions" }
  ```
- Contention retry MUST use jittered polling (e.g. 25ms -> 150ms capped backoff), MUST respect `AbortSignal` (aborting immediately while waiting), and MUST support configurable `waitTimeoutMs`.
- **Stale lock recovery**:
  - When a lock file already exists, the waiter MUST inspect its payload (`pid`, `createdAt`).
  - If `pid` is provably not alive (`isPidAlive(pid) === false`) OR lock age exceeds `staleMs` (default 30s for short metadata locks like `sessions.json`; per-job locks rely on PID liveness), the waiter MUST attempt atomic stale-lock reclamation (remove only if content/token still matches or rename-then-unlink) before retrying `'wx'`.
- **Safe release**: Release MUST verify the file still contains the caller's `token` before unlinking (preventing a slow process from deleting another process's newly acquired lock).
- `src/session-store.ts` MUST wrap `sessions.json` read-modify-write and per-slot operations with cross-process file locks (while keeping in-process ordering fast and abortable).
- Cross-process concurrency limit (`defaults.maxConcurrentPerWorkdir`):
  - `wrangle_job(action="start")` MUST acquire a workdir-level cross-process lock (`<stateDir>/locks/<hash>-workdir.lock`) around `[reconcile stale jobs -> count active ('queued' + 'running') jobs -> write initial 'queued' JobRecord]` to eliminate TOCTOU races when a host fans out multiple parallel `start` calls simultaneously.
  - Scope boundary: cross-process counting tracks active async jobs in `<stateDir>/jobs/` plus in-process semaphore slots; independent synchronous CLI `agent-wrangler run` processes do not write job records and are governed by their own process-local semaphore.

### `REQ-JOB-02`: File-Backed Job Ledger (`src/job-store.ts`)
- Each async job MUST have a unique, filesystem-safe `jobId` (e.g. `job-<YYYYMMDD-HHMMSS>-<6-hex>`).
- Job state MUST be persisted atomically (temp file + `rename` with Windows retry) to `<stateDir>/jobs/<jobId>.json`.
- Job payload MUST conform to the following schema:
  ```ts
  export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'timed_out' | 'cancelled'

  export interface JobRecord {
    version: 1
    jobId: string
    status: JobStatus
    role: string
    tool: string
    access: Access
    workdir: string
    effectiveCwd: string
    sessionSlot: string
    isolation: 'none' | 'worktree'
    worktreeName?: string
    worktreePath?: string
    branch?: string
    baseRef?: string
    wrapperPid?: number
    workerPid?: number
    createdAt: string
    startedAt?: string
    finishedAt?: string
    durationMs?: number
    exitCode?: number | null
    sessionId?: string
    reusedSession?: boolean
    resumeFallback?: boolean
    truncated?: boolean
    reportPath?: string
    logPath: string
    verification?: VerificationSummary
    summary?: string
    error?: string
  }
  ```
- **State machine**:
  ```mermaid
  stateDiagram-v2
    [*] --> queued: wrangle_job(start) creates job JSON
    queued --> running: detached wrapper starts worker
    queued --> failed: wrapper failed to start / config error
    queued --> cancelled: cancel before worker starts
    running --> succeeded: worker exit 0 + report persisted
    running --> failed: worker non-zero exit / crash reconciled
    running --> timed_out: timeoutMs exceeded & tree killed
    running --> cancelled: wrangle_job(cancel) kills process tree
  ```
- Terminal states (`succeeded`, `failed`, `timed_out`, `cancelled`) MUST be immutable once written (except when deleted by `prune`).

### `REQ-JOB-03`: Per-Job Short-Lived Detached Wrapper (`src/job-runner.ts`)
- `wrangle_job(action="start")` / `agent-wrangler run --async` MUST:
  1. Validate `role`, `workdir` (`allowedRoots`), `isolation` / `worktreeName`, and pass the resolved `configPath` explicitly into `startJob()`.
  2. Under the workdir-level cross-process lock (`REQ-JOB-01`), reconcile stale jobs, verify `activeJobs ('queued' + 'running') + inProcessActive < maxConcurrentPerWorkdir`, and atomically write the initial `JobRecord` (`status: "queued"`) plus a private prompt handoff file `<stateDir>/jobs/<jobId>.prompt` (created with `mode: 0o600` on POSIX, deleted by the runner immediately after reading in a `try/finally`, preventing large prompts from hitting OS argv length limits and avoiding leaving raw prompts on disk permanently).
  3. Spawn the short-lived wrapper using `process.execPath` running the CLI entrypoint (`cli.js __job-runner --workdir <canonicalWorkdir> --job-id <jobId> --config <configPath>`, resolved relative to `dist/` at runtime, with an injectable entrypoint option for unit tests and a built `dist/cli.js` prerequisite for E2E tests) with:
     - `shell: false` (`INV-01`)
     - `detached: true`
     - `windowsHide: true`
     - `stdio: ['ignore', logFd, logFd]` (redirecting wrapper diagnostics to `<stateDir>/jobs/<jobId>.log`)
  4. Record `wrapperPid: child.pid` in `<jobId>.json`, call `child.unref()`, and return immediately to the caller (`{ jobId, status: "queued" | "running", worktreeName, branch, logPath }`).
- Inside `__job-runner`:
  1. Read and immediately unlink `<jobId>.prompt` inside a `try/finally` block.
  2. Acquire the slot lock (cross-process) and transition job to `running` (`startedAt`, `wrapperPid: process.pid`).
  3. Execute the exact same `runTool` + `resumeFailed` fallback + `WRANGLER.md` injection + `verification` + `reportPath` pipeline as synchronous `executeWrangle`, using a new `onSpawn?: (pid: number) => void` hook on `SpawnCliOptions` / `ToolRunRequest` to persist `workerPid` to `<jobId>.json` as soon as the worker spawns.
  4. Handle `SIGTERM` / `SIGINT` (and cancellation marker file `<jobId>.cancel` for reliable Windows cancellation without relying solely on POSIX signals) by calling `killProcessTree(worker)` and marking `status: "cancelled"`.
  5. Enforce `timeoutMs`, write final terminal `JobRecord` atomically, and **exit immediately** (`process.exit(0)`).

### `REQ-JOB-04`: On-Demand PID Liveness & Crash Reconciliation
- Whenever `status`, `list`, `collect`, `wait`, or concurrency checks read a job in `queued` or `running` state:
  - Check `isPidAlive(job.wrapperPid)` (using `process.kill(pid, 0)` where `ESRCH` = dead and `EPERM` = alive).
  - For `queued` jobs older than 15 seconds whose `wrapperPid` is dead (or missing), reconcile to `failed` with `error: "Job wrapper exited before starting worker"`.
  - For `running` jobs whose `wrapperPid` is dead, re-read `<jobId>.json` once (eliminating race window where wrapper finished right between read and liveness check); if still `running`, reconcile to `failed` with `error: "Job wrapper process terminated unexpectedly (PID <pid> not running)"` and set `finishedAt`.
- `cancel`:
  - Add a numeric-PID `killPidTree(pid: number)` helper in `src/process.ts` (distinct from `killProcessTree(child: ChildProcess)`) so cancellation works purely from persisted PIDs.
  - Write `<jobId>.cancel` marker file first.
  - Terminate `workerPid` first (if present and alive), then `wrapperPid` (if alive) via `killPidTree(pid)` (`taskkill /PID <pid> /T /F` on Windows; `process.kill(-pid, 'SIGTERM')` -> grace -> `SIGKILL` on POSIX).
  - Mark job `cancelled` under lock if not already in a terminal state.

### `REQ-JOB-05`: Parallel Worktree Auto-Allocation
- When `wrangle_job(action="start")` (or `run --async`) is called with `isolation: "worktree"` and NO explicit `worktreeName`:
  - Unlike synchronous `wrangle_agent` (which defaults to `slot-<sessionSlot>`), async `start` MUST auto-allocate a unique per-job worktree name `job-<shortJobId>` (e.g. `job-a1b2c3`) so multiple concurrent `execution` jobs can execute in parallel without colliding on the same directory or slot lock.
  - If the caller explicitly provides `worktreeName`, honor it (reusing that worktree and serializing only calls targeting the same `worktreeName`).
- If `isolation: "none"` is used for async jobs sharing the same `sessionSlot`, cross-process slot locking MUST serialize them safely (second job waits or queues cleanly).

### `REQ-JOB-06`: Consolidated MCP Tool `wrangle_job` (#6) & CLI Parity
- **MCP Tool #6: `wrangle_job`** (keeping total MCP tools at exactly **6**, `INV-06`):
  - `inputSchema`:
    ```json
    {
      "type": "object",
      "properties": {
        "action": { "type": "string", "enum": ["start", "status", "collect", "cancel", "list"] },
        "workdir": { "type": "string", "description": "Absolute project directory path within security.allowedRoots" },
        "jobId": { "type": "string", "description": "Job ID (required for status, collect, cancel)" },
        "role": { "type": "string", "description": "Configured role name (required for start)" },
        "prompt": { "type": "string", "description": "Self-contained instructions (required for start)" },
        "resume": { "type": "boolean" },
        "resetSession": { "type": "boolean" },
        "isolation": { "type": "string", "enum": ["none", "worktree"] },
        "worktreeName": { "type": "string" },
        "baseRef": { "type": "string" },
        "keepWorktree": { "type": "boolean" },
        "waitMs": { "type": "integer", "minimum": 0, "maximum": 60000, "description": "Optional short wait window in ms for status/collect before returning current state (default 0)" },
        "statusFilter": { "type": "string", "enum": ["all", "active", "terminal"], "description": "Optional filter for list (default all)" }
      },
      "required": ["action", "workdir"],
      "additionalProperties": false
    }
    ```
  - Action-specific parameter validation MUST reject mismatched fields (e.g. `role`/`prompt`/`isolation`/`worktreeName`/`baseRef`/`keepWorktree`/`resume`/`resetSession` are only valid for `start`; `jobId` is required for `status`/`collect`/`cancel` and rejected on `start`/`list`; `waitMs` is only valid for `status`/`collect`; `statusFilter` is only valid for `list`).
  - `prune` is intentionally CLI-only (omitted from MCP `wrangle_job` to keep MCP operations non-destructive and compact).
  - `action: "collect"`:
    - If job is still `queued` / `running` (after optional `waitMs`), returns `{ ready: false, job }` cleanly (NOT an error) so the host can check back later.
    - If job is terminal (`succeeded`), returns formatted metadata header + bounded `summary` + `reportPath` + `verification` + full `structuredContent`.
    - If job is `failed` / `timed_out` / `cancelled`, returns structured error details, `logPath`, and partial `verification` if worktree exists.
- **CLI Parity**:
  - `agent-wrangler run ... --async` (prints `jobId`, `status`, `worktree`, `logPath` and exits `0` immediately)
  - `agent-wrangler jobs list --workdir <dir> [--active|--terminal] [--config <path>]`
  - `agent-wrangler jobs show <jobId> --workdir <dir> [--config <path>]`
  - `agent-wrangler jobs wait <jobId> --workdir <dir> [--timeout-ms <n>] [--config <path>]`
  - `agent-wrangler jobs cancel <jobId> --workdir <dir> [--config <path>]`
  - `agent-wrangler jobs prune --workdir <dir> [--older-than <hours>] [--all-terminal] [--config <path>]`
    - When neither `--older-than` nor `--all-terminal` is passed, default `--older-than` to `config.defaults.jobRetentionHours` (default `168` hours / 7 days, aligned with `SPEC-004` `REQ-REL-01`).
    - `prune` MUST NEVER delete `queued` or `running` jobs (after liveness check).

---

## 3. Edge Cases & Failure Modes

| Edge Case | Required Behavior |
| --- | --- |
| `wrangle_job(start)` exceeds `maxConcurrentPerWorkdir` | Fail fast with actionable error listing active `jobId`s (do not block MCP call indefinitely). |
| Wrapper crashes via `SIGKILL` / power loss | Reconciled lazily on next `status`/`list`/`collect` via `isPidAlive(wrapperPid)`; stale locks recovered automatically. |
| Windows cancel reliability | Both `.cancel` marker file AND `taskkill /PID <pid> /T /F` are used so worker child trees (e.g. `node -> codex.exe`) terminate cleanly with no orphan processes. |
| Prompt file leaked if wrapper fails to spawn | `start` catches spawn error, immediately unlinks `.prompt` file, marks job `failed`, and surfaces error. |
| `wrangle_job(collect)` called multiple times on succeeded job | Idempotent: always returns the same summary, `reportPath`, and `verification` metadata. |
| Two `wrangle_job(start)` calls fired in the exact same millisecond | Random 6-hex suffix guarantees unique `jobId` and unique `job-<shortId>` worktree name. |

---

## 4. Acceptance Scenarios (`GIVEN / WHEN / THEN`)

### Scenario JOB-A: True Parallel Execution in Isolated Worktrees
- **GIVEN** a Git repo and mock CLI that sleeps 1.5s then writes a file
- **WHEN** the host invokes two `wrangle_job(action="start", role="execution", isolation="worktree", ...)` calls concurrently
- **THEN** both return immediately with distinct `jobId`s and distinct worktrees (`job-<id1>`, `job-<id2>`), run concurrently in parallel (total wall time < 2.5s), and both `collect` as `succeeded` with their respective `reportPath` and `changedFilesCount: 1`.

### Scenario JOB-B: Crash Reconciliation Without Daemon
- **GIVEN** a running job whose wrapper process is forcibly killed externally (`kill -9` / `taskkill /F`)
- **WHEN** `wrangle_job(action="status", jobId=...)` is invoked
- **THEN** the job transitions automatically from `running` to `failed` with a clear unexpected-termination message and releases any stale lock.

### Scenario JOB-C: Cancellation Terminates Process Tree
- **GIVEN** a running job executing a long-running sleep worker
- **WHEN** `wrangle_job(action="cancel", jobId=...)` is invoked
- **THEN** the worker and wrapper processes are terminated, the job reaches `status: "cancelled"`, and `jobs prune --all-terminal` removes its metadata cleanly.

### Scenario JOB-D: Cross-Process `sessions.json` Integrity
- **GIVEN** 4 separate OS processes concurrently committing distinct slots to `.agent-wrangler/sessions.json`
- **WHEN** all 4 finish
- **THEN** `.agent-wrangler/sessions.json` is valid JSON containing all 4 slots with zero lost updates or corruption.

---

## 5. Verification Test Plan

- `tests/file-lock.test.ts`: Cross-process contention (multi-child Node test), stale lock recovery from dead PID, owner-token safe release, abort-while-waiting.
- `tests/job-store.test.ts`: Parallel detached execution (`JOB-A`), timeout enforcement, `resumeFailed` fallback inside wrapper, crash reconciliation (`JOB-B`), cancellation (`JOB-C`), `prune` safety.
- `tests/mcp.test.ts`: Verify `ListTools` exposes **exactly 6 tools** (`INV-06`) and `wrangle_job` covers `start/status/collect/cancel/list` end-to-end.
