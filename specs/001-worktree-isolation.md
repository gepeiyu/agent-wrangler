# SPEC-001: Lightweight Git Worktree Isolation & Verification Summaries

- **Spec ID**: `SPEC-001`
- **Target Milestone**: `v0.4.2`
- **Status**: Implemented
- **Depends On**: `v0.4.0` baseline
- **Primary Modules**: `src/worktree.ts` (new), `src/types.ts`, `src/wrangler.ts`, `src/run-tool.ts`, `src/description.ts`, `src/mcp.ts`, `src/cli.ts`

---

## 1. Problem Statement & Goals

Today, write-capable roles (`execution`, `rework`, `claude_exec`, `cursor_exec`, `qoder_exec`) edit files directly in the user's primary `workdir`. This creates three risks:
1. Unverified worker edits can collide with the host agent's or user's uncommitted changes.
2. Parallel write workers cannot safely operate on the same working tree.
3. Host agents receive raw worker prose without standardized, machine-readable Git change summaries (`changedFilesCount`, `diffStat`, `branch`, `worktreePath`).

**Goal**: Provide opt-in native `git worktree` isolation with seamless `execution -> rework` session continuity, zero silent commits/merges, explicit inspection/cleanup commands (`wrangle_worktree` + CLI), and accurate verification metadata (including newly created untracked files).

### Non-Goals
- No automatic `git commit`, `git merge`, `git rebase`, or `git cherry-pick` into the main branch (`INV-05`).
- No custom Git implementation or external Git libraries (`INV-07`); wrap system `git` binary with `shell: false` (`INV-01`).
- No cross-repository multi-root worktrees.

---

## 2. Normative Requirements

### `REQ-WT-01`: Git Repository Inspection & Hygiene
- When `isolation === "worktree"` or any `wrangle_worktree` / `agent-wrangler worktree` command is invoked, `agent-wrangler` MUST validate `workdir` against `security.allowedRoots` (`INV-02`) before running any `git` command.
- `inspectGitRepo(workdir)` MUST execute `git rev-parse --show-toplevel` with `shell: false` and `windowsHide: true`. If `workdir` is not inside a Git repository, it MUST fail with an actionable error stating that `isolation: "worktree"` requires a Git repository.
- `inspectGitRepo(workdir)` MUST verify that the resolved Git repository root itself is within `security.allowedRoots` (preventing a subdirectory workdir from creating worktrees in an unapproved parent repo root).
- `inspectGitRepo(workdir)` MUST detect whether the main working tree has uncommitted changes (ignoring `.agent-wrangler/`) and expose `mainWorktreeDirty: boolean`.
- When `mainWorktreeDirty === true` and a new worktree is created, `executeWrangle` MUST prepend a `[notice]` warning explaining that the worktree branched from `<baseRef>` and does NOT contain uncommitted edits from the main working tree.
- `inspectGitRepo(workdir)` SHOULD check via `git check-ignore -q .agent-wrangler` whether `.agent-wrangler/` is ignored; if not ignored, `executeWrangle` MUST emit at most one deduplicated `[notice]` reminding the user to add `.agent-wrangler/` to `.gitignore` (or run `agent-wrangler init --project`), suppressing the legacy `createdDir` duplicate notice when this notice is emitted.

### `REQ-WT-02`: Safe Worktree Naming, Layout, Metadata & Branching
- All managed worktrees MUST be created under `<repoRoot>/.agent-wrangler/worktrees/<name>` (staying naturally within `security.allowedRoots`).
- Every managed worktree MUST be checked out onto a dedicated branch named `wrangler/<name>`.
- `<name>` MUST be strictly validated against `/^[a-z0-9][a-z0-9._-]{0,63}$/i` and MUST NOT contain `..`, path separators (`/`, `\`), leading `.` or `-`, or `.lock` suffix. Invalid names MUST be rejected before invoking `git`.
- Managed worktree creation MUST persist lightweight metadata (`{ name, branch, baseRef, baseSha, sessionKey, createdAt }`) atomically in `<stateDir>/worktrees.json` (never inside the worktree checkout itself, so `git status` stays clean). This metadata enables `keepWorktree: false`, `wrangle_worktree list/diff/cleanup`, and `commitsAhead` checks to know the exact `baseSha` and associated `sessionKey` without caller-supplied `baseRef`.
- All Git worktree paths returned in API responses MUST be normalized via `realpath` / `path.resolve` consistently across Windows and POSIX.

### `REQ-WT-03`: Hybrid Slot-Bound vs. Explicit Worktree Lifecycle
- `wrangle_agent` and `agent-wrangler run` MUST accept optional parameters:
  - `isolation?: 'none' | 'worktree'` (defaults to `config.defaults.defaultIsolation ?? 'none'`)
  - `worktreeName?: string` (only valid when effective `isolation === 'worktree'`)
  - `baseRef?: string` (default: `'HEAD'`; only used when creating a new worktree)
  - `keepWorktree?: boolean` (default: `true`; only valid when effective `isolation === 'worktree'`)
- Passing `worktreeName`, `baseRef`, or `keepWorktree` when effective isolation (`args.isolation ?? config.defaults.defaultIsolation ?? 'none'`) is not `'worktree'` MUST return a validation error (avoiding silent ignored parameters).
- **Default slot-bound mode** (effective `isolation === 'worktree'` and `worktreeName` omitted):
  - Effective worktree name MUST default to `slot-<sanitizedSessionSlot>`.
  - Session storage key MUST be scoped as `<role.sessionSlot>@wt:slot-<sanitizedSessionSlot>` (prefixed with `sub:<posixRelativeWorkdir>#` when `workdir !== repoRoot`, per `specs/README.md`). Roles sharing a `sessionSlot` (e.g. `execution` -> `rework`) automatically map to the exact same key and reuse both the same worktree directory AND the same `cwd`-bound external CLI session, while NEVER colliding with or overwriting `isolation: "none"` sessions stored under `<role.sessionSlot>`.
  - If the slot-bound worktree already exists and `resetSession !== true`, `agent-wrangler` MUST reuse it without overwriting uncommitted edits.
  - If `resetSession === true` and the slot-bound worktree already exists:
    - If the worktree is clean (0 changed/untracked files and 0 commits ahead of `baseSha`), `agent-wrangler` MUST recreate it freshly from `baseRef`.
    - If the worktree has uncommitted changes or commits ahead of `baseSha`, `agent-wrangler` MUST fail with an actionable error instructing the caller to inspect/cleanup via `wrangle_worktree` first (preventing accidental silent data loss on `resetSession: true`).
- **Explicit / parallel mode** (effective `isolation === 'worktree'` and `worktreeName` provided):
  - Effective worktree name MUST be the validated `worktreeName`.
  - Session storage key MUST be scoped as `<role.sessionSlot>@wt:<worktreeName>` (plus `sub:<posixRelativeWorkdir>#` prefix when `workdir !== repoRoot`) so parallel workers using the same role/slot do NOT serialize on the same slot lock or overwrite each other's `sessionId`.
  - If `<repoRoot>/.agent-wrangler/worktrees/<worktreeName>` already exists, it MUST be reused (preserving edits and its scoped session) unless `resetSession === true` on a clean worktree.
- If `workdir` is a subdirectory of `<repoRoot>` (e.g. `<repoRoot>/packages/api`), the worker's execution `cwd` inside the worktree MUST map to the corresponding relative subdirectory `<worktreePath>/packages/api` (if it exists in the checkout; otherwise fail clearly).

### `REQ-WT-04`: Non-Destructive Retention & Explicit Cleanup
- By default (`keepWorktree: true`), managed worktrees MUST remain on disk after `executeWrangle` completes so the host agent or developer can review diffs, run tests, cherry-pick/apply changes, or invoke `rework`.
- When `keepWorktree === false`:
  - If the role is `readonly` OR the worktree has 0 changed/untracked files and 0 commits ahead of recorded `baseSha`, `agent-wrangler` MUST automatically remove the worktree, delete its temporary `wrangler/<name>` branch, and remove its metadata entry from `worktrees.json`.
  - If the worktree has uncommitted changes or commits ahead of `baseSha`, `agent-wrangler` MUST NOT silently destroy work; it MUST retain the worktree and append a `[warning]` notice explaining that changes were preserved and require explicit `wrangle_worktree cleanup --force`.
- Cleanup (`wrangle_worktree action="cleanup"` / `agent-wrangler worktree cleanup <name>`):
  - MUST refuse to remove a worktree with uncommitted changes unless `force: true` is passed.
  - MUST run `git worktree remove [--force] <path>` and prune stale metadata (`git worktree prune`).
  - When `deleteBranch` is true (default `true` when branch has no unmerged commits or when `force: true`), MUST delete `wrangler/<name>` via `git branch -d` (or `-D` when `force: true`).
  - MUST also remove the matching worktree entry from `<stateDir>/worktrees.json` and clear any matching worktree-scoped session record(s) (`*@wt:<name>`) in `<stateDir>/sessions.json` without affecting `isolation: "none"` session slots.

### `REQ-WT-05`: Standardized Verification Metadata Envelope
- Every `executeWrangle` run inside a Git repository (both `isolation: "none"` and `isolation: "worktree"`) SHOULD compute a lightweight `verification` metadata object after the worker completes:
  ```ts
  export interface VerificationSummary {
    isGitRepo: boolean
    isolation: 'none' | 'worktree'
    worktreeName?: string
    worktreePath?: string
    branch?: string
    baseRef?: string
    commitsAhead?: number
    changedFilesCount: number
    untrackedFilesCount: number
    diffStat: string
    mainWorktreeDirty?: boolean
  }
  ```
- `changedFilesCount` MUST be computed from `git status --porcelain=v1` (excluding `.agent-wrangler/`), counting modified, added, deleted, renamed, AND untracked (`??`) files in the working tree.
- `untrackedFilesCount` MUST count `??` entries separately so callers can immediately see new files not shown in `git diff --stat`.
- For isolated worktrees, `commitsAhead` MUST be computed via `git rev-list --count <baseSha>..HEAD` (0 when no worker commits occurred), so callers can detect changes even if the worker ran `git commit` inside the worktree (where `changedFilesCount` would be `0`).
- `diffStat` MUST combine `git diff --stat` (against `HEAD`, or against `<baseSha>` when `commitsAhead > 0` in an isolated worktree) plus a concise summary line for untracked files when `untrackedFilesCount > 0` (e.g. `(+3 untracked files)`), bounded to at most 4,000 chars.
- `formatHeader(output)` in `src/description.ts` MUST append concise tokens when relevant:
  - Always when `isolation === 'worktree'`: `worktree=<name> branch=<branch> changed=<changedFilesCount>` (plus `commits=<commitsAhead>` when `commitsAhead > 0`)
  - When `isolation === 'none'` and `access === 'write'` and `isGitRepo`: `changed=<changedFilesCount>`
- Full `verification` object MUST be included in `WrangleOutput` and MCP `structuredContent`.

### `REQ-WT-06`: MCP Tool `wrangle_worktree` & CLI Parity
- **MCP Tool #5: `wrangle_worktree`**
  - `inputSchema`:
    ```json
    {
      "type": "object",
      "properties": {
        "workdir": { "type": "string", "description": "Absolute project directory path within security.allowedRoots" },
        "action": { "type": "string", "enum": ["list", "diff", "cleanup"] },
        "worktreeName": { "type": "string", "description": "Managed worktree name (required for diff and cleanup)" },
        "force": { "type": "boolean", "description": "Force removal of dirty worktree or unmerged branch (cleanup only, default false)" },
        "deleteBranch": { "type": "boolean", "description": "Delete associated wrangler/<name> branch on cleanup (default true)" },
        "maxDiffChars": { "type": "integer", "minimum": 200, "description": "Optional max characters for diff output (default 20000)" }
      },
      "required": ["workdir", "action"],
      "additionalProperties": false
    }
    ```
  - `action: "list"` returns all managed worktrees under `<repoRoot>/.agent-wrangler/worktrees/` with `{ name, path, branch, baseRef, headSha, commitsAhead, changedFilesCount, untrackedFilesCount, dirty }`.
  - `action: "diff"` returns `{ name, path, branch, baseRef, commitsAhead, changedFilesCount, untrackedFilesCount, statusLines, diffStat, patch, truncated }` (including untracked file list in `statusLines`, diffing against `baseSha` when `commitsAhead > 0`).
  - `action: "cleanup"` removes the specified worktree per `REQ-WT-04` and returns `{ name, path, removedWorktree, deletedBranch, clearedSessionSlots }`.
- **CLI Subcommands**:
  - `agent-wrangler run ... [--isolation none|worktree] [--worktree <name>] [--base-ref <ref>] [--no-keep-worktree]`
  - `agent-wrangler worktree list --workdir <dir> [--config <path>]`
  - `agent-wrangler worktree diff <name> --workdir <dir> [--max-chars <n>] [--config <path>]`
  - `agent-wrangler worktree cleanup <name> --workdir <dir> [--force] [--keep-branch] [--config <path>]`

---

## 3. Edge Cases & Failure Modes

| Edge Case | Required Behavior |
| --- | --- |
| Empty Git repo (no commits yet, `HEAD` unborn) | Fail clearly: `"Cannot create git worktree from ref 'HEAD': repository has no commits yet."` |
| Invalid `baseRef` (non-existent branch/tag/SHA) | Validate via `git rev-parse --verify <baseRef>^{commit}` before creating worktree; fail with clear error. |
| `wrangler/<name>` branch already exists but worktree dir was manually deleted | If branch points to a commit and no worktree is attached, `git worktree prune` then attach existing branch or fail clearly if `--base-ref` conflicts. |
| `worktreeName` contains `../evil` or `; rm -rf` | Rejected by strict regex in `REQ-WT-02` before any filesystem or git call. |
| Readonly role run with `isolation: "worktree"` | Permitted; readonly git violation check still runs inside the worktree; `keepWorktree: false` cleanly deletes it. |
| Windows path casing & CRLF | Normalize paths via `normalizePathForCompare`; parse `git status --porcelain=v1` handling both `\r\n` and `\n`. |

---

## 4. Acceptance Scenarios (`GIVEN / WHEN / THEN`)

### Scenario WT-A: Slot-Bound `execution -> rework` Continuity
- **GIVEN** a clean Git repo inside `security.allowedRoots` with `execution` and `rework` sharing `sessionSlot: "execution"` (and an existing `isolation: "none"` session stored under `execution`)
- **WHEN** the host calls `wrangle_agent(role="execution", isolation="worktree", prompt="Create file a.ts")`
- **THEN** `.agent-wrangler/worktrees/slot-execution` is created on branch `wrangler/slot-execution`, the main working tree and `isolation: "none"` `execution` session remain untouched, the worktree session is saved under `execution@wt:slot-execution`, and `verification` reports `changedFilesCount: 1`, `untrackedFilesCount: 1`, `commitsAhead: 0`, `branch: "wrangler/slot-execution"`.
- **WHEN** the host subsequently calls `wrangle_agent(role="rework", isolation="worktree", prompt="Modify a.ts")`
- **THEN** `rework` runs in the SAME `.agent-wrangler/worktrees/slot-execution` directory, sees `a.ts`, and resumes `execution@wt:slot-execution` (`reusedSession: true`).

### Scenario WT-B: Explicit `worktreeName` Isolation
- **GIVEN** a Git repo with an active `slot-execution` worktree
- **WHEN** the host calls `wrangle_agent(role="execution", isolation="worktree", worktreeName="feat-auth", prompt="...")`
- **THEN** `.agent-wrangler/worktrees/feat-auth` is created on branch `wrangler/feat-auth` without modifying `slot-execution` or overwriting `sessions.json`'s `execution@wt:slot-execution` or `execution` slots (stores under `execution@wt:feat-auth`).

### Scenario WT-C: Dirty Main Worktree Warning
- **GIVEN** a Git repo whose main working tree has an uncommitted edit to `src/app.ts`
- **WHEN** `wrangle_agent(role="execution", isolation="worktree", ...)` creates a new worktree
- **THEN** the response includes `verification.mainWorktreeDirty === true` and a `[notice]` warning that uncommitted edits in the main working tree are not present in the worktree.

### Scenario WT-D: Safe Cleanup Protection
- **GIVEN** a managed worktree `feat-auth` with an uncommitted new file `auth.ts`
- **WHEN** `wrangle_worktree(action="cleanup", worktreeName="feat-auth")` is called without `force: true`
- **THEN** cleanup fails with an error refusing to discard uncommitted changes and leaves the worktree intact.
- **WHEN** called again with `force: true`
- **THEN** the worktree directory, branch `wrangler/feat-auth`, and `execution@wt:feat-auth` session record are all cleanly removed.

---

## 5. Verification Test Plan

- `tests/worktree.test.ts`: Unit & real-git integration tests covering `REQ-WT-01` through `REQ-WT-06` and Scenarios WT-A..D on both Linux and Windows.
- `tests/mcp.test.ts`: Verify `ListTools` exposes exactly 5 tools (after `v0.4.2`), `wrangle_agent` schema includes isolation fields, and `wrangle_worktree` `list/diff/cleanup` work end-to-end.
- `tests/wrangle-flow.test.ts`: Verify `execution -> rework` worktree reuse, `keepWorktree: false` retention guard, and `formatHeader` output.
