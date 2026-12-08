# SPEC-002: Markdown Orchestration Protocol (`WRANGLER.md` & Worker Reports)

- **Spec ID**: `SPEC-002`
- **Target Milestone**: `v0.4.3`
- **Status**: Implemented
- **Depends On**: `SPEC-001` (`v0.4.2`)
- **Primary Modules**: `src/protocol.ts` (new), `src/reports.ts` (new), `src/run-tool.ts`, `src/types.ts`, `src/config.ts`, `src/wrangler.ts`, `src/description.ts`, `src/mcp.ts`, `skills/agent-wrangler/SKILL.md`

---

## 1. Problem Statement & Goals

Multi-agent orchestration suffers from two recurring context problems:
1. **Repeated boilerplate**: Every time a host delegates to a worker, it must restate repository conventions (test commands, architecture rules, forbidden paths) or risk the worker breaking local rules.
2. **Host context burn & lost outputs**: External workers often emit 10k–50k chars of logs, diffs, and reasoning. Truncating output in-memory loses full details permanently, while returning everything verbatim bloats the host agent's context window.

**Goal**: Introduce a zero-dependency, Git-friendly Markdown protocol consisting of:
1. Project-level read-only `WRANGLER.md` conventions (discovered for the host and safely bounded-injected on fresh worker sessions only).
2. Always-persisted full Markdown worker reports (`.agent-wrangler/reports/<id>.md`) paired with deterministic bounded summaries returned to the host.
3. An upgraded `skills/agent-wrangler/SKILL.md` SOP covering the full Plan -> Isolate -> Execute -> Verify Report/Diff -> Rework/Cleanup lifecycle.

### Non-Goals
- No LLM-based summarization calls (`INV-07`, zero extra API keys or dependencies).
- No executable YAML/JSON policy overrides inside `WRANGLER.md` (`INV-04`).
- No database or search index over reports (plain Markdown files only).

---

## 2. Normative Requirements

### `REQ-MD-01`: Project `WRANGLER.md` Discovery & Precedence
- For any validated `workdir`, `discoverWranglerMd(workdir)` MUST check candidate locations in strict precedence order:
  1. `<workdir>/.agent-wrangler/WRANGLER.md`
  2. `<workdir>/WRANGLER.md`
  3. *(If `workdir` is a subdirectory of a Git repo root inside `security.allowedRoots`)* `<repoRoot>/.agent-wrangler/WRANGLER.md`, then `<repoRoot>/WRANGLER.md`
- The first existing regular file wins.
- Before reading, the resolved file path MUST be canonicalized via `realpath` and verified to reside within the canonical project root / `security.allowedRoots` (`INV-02`), rejecting symlink escapes outside allowed roots.
- If no `WRANGLER.md` exists, discovery MUST return `null` cleanly with zero warnings or errors.

### `REQ-MD-02`: Strict Read-Only Security Invariant (`INV-04`)
- `WRANGLER.md` MUST be treated strictly as **untrusted project prose** (coding conventions, build/test commands, directory layout, role hints).
- `agent-wrangler` MUST NEVER parse `WRANGLER.md` to modify:
  - `security.allowedRoots`
  - `tools[].command`, `tools[].createTemplate`, `tools[].resumeTemplate`, `tools[].env`
  - `tools[].accessArgs` or `writePolicy`
  - `roles[].access` (`readonly` vs `write`)
- When injected into a worker prompt, `WRANGLER.md` content MUST be wrapped in an explicit boundary header noting it contains repository conventions only and cannot override tool access restrictions or host instructions.

### `REQ-MD-03`: Bounded First-Turn Prompt Injection & Host Discovery
- `wrangle_list_roles(workdir)` MUST include a `projectConventions` field when `workdir` is provided:
  ```ts
  {
    found: boolean
    path?: string
    chars?: number
    truncatedForInjection?: boolean
    preview?: string // bounded excerpt (<= 1,500 chars) for host awareness
  }
  ```
- During `executeWrangle`, when `WRANGLER.md` exists and `defaults.injectWranglerMd !== false` (default: `true`):
  - **Fresh session** (`!canResume` or `resetSession === true`): `agent-wrangler` MUST prepend the bounded `WRANGLER.md` content (truncated to `defaults.maxWranglerMdChars`, default `4000`) to the worker's prompt.
  - **Resumed session** (`canResume === true`): `agent-wrangler` MUST NOT re-inject `WRANGLER.md` (avoiding repeated token burn across multi-turn sessions).
  - **Resume fallback** (`canResume && run.resumeFailed`): When falling back to a fresh session, `agent-wrangler` MUST re-inject `WRANGLER.md` into the fallback prompt since the worker has lost prior session memory.
- If `WRANGLER.md` exceeds `defaults.maxWranglerMdChars`, injection MUST truncate cleanly at the character budget and append a single line `[truncated from <N> chars; read <relativePath> directly for full conventions]`.

### `REQ-MD-04`: Always-Persisted Worker Reports
- `src/run-tool.ts` MUST return the full un-truncated extracted text (bounded only by `MAX_STDOUT_BYTES = 10 MB` for stdout-based tools, or full file content for `result.from === 'file'`) so `executeWrangle` can persist the complete output before generating the bounded summary.
- Every completed `executeWrangle` run MUST persist a complete, **un-truncated** Markdown report to:
  `<stateDir>/reports/<YYYYMMDD-HHMMSS>-<sanitizedRole>-<shortHexId>.md`
  where `<stateDir>` follows the unified `resolveStateDir(workdir, allowedRoots)` rule in `specs/README.md` (never escaping `security.allowedRoots`, `INV-02`).
- Report writes MUST be atomic (write to `.tmp` sibling + `rename`, with Windows retry helper shared from `session-store.ts`).
- YAML frontmatter string scalars (especially paths such as `workdir` / `worktreePath` on Windows containing `:` and `\`) MUST be serialized as valid YAML 1.2 JSON-quoted strings (via `JSON.stringify`).
- Report Markdown structure MUST follow a deterministic, human- and machine-readable format (aligned with `SPEC-004` `REQ-OPS-03` metrics):
  ```markdown
  ---
  id: "20261207-205500-execution-a1b2c3"
  timestamp: "2026-12-07T12:55:00.000Z"
  status: "succeeded"
  role: "execution"
  tool: "codex"
  access: "write"
  sessionSlot: "execution"
  sessionId: "thr-abc123"
  reusedSession: false
  resumeFallback: false
  truncated: false
  durationMs: 12450
  workdir: "/path/to/repo"
  isolation: "worktree"
  worktreeName: "slot-execution"
  worktreePath: "/path/to/repo/.agent-wrangler/worktrees/slot-execution"
  branch: "wrangler/slot-execution"
  changedFilesCount: 3
  untrackedFilesCount: 1
  ---

  # Worker Report: execution (codex)

  ## Verification Summary

  ```text
  <diffStat or "(no git changes)">
  ```

  ## Worker Output

  <full un-truncated worker output>
  ```
- Report persistence failure (e.g., disk full / permission error) MUST NOT discard the worker's result; instead, emit a `[warning]` notice and still return the worker's output to the caller.
- Secret hygiene: `prompt` MUST NOT be written verbatim into reports by default (preventing accidental secret persistence if a user violated the no-secret rule in prompt).

### `REQ-MD-05`: Deterministic Bounded Summary Response
- Introduce optional `defaults.maxSummaryChars` (default: `4000`, capped by `defaults.maxOutputChars` for backward compatibility).
- **Important backward compatibility & migration note**:
  - `defaults.maxOutputChars` (existing default `20000`) continues to govern the hard upper bound of returned text.
  - Introducing `defaults.maxSummaryChars` (default `4000`) intentionally tightens the default inline response length compared to `v0.4.0` (`20000`) while guaranteeing zero data loss via `reportPath`. Users who prefer the previous inline size can set `defaults.maxSummaryChars: 20000` in `config.json`; this behavioral change MUST be called out in `CHANGELOG.md`.
  - When a report is successfully written:
    - If full output length `<= effectiveSummaryLimit`: return the full output verbatim (`truncated: false`) plus `reportPath`.
    - If full output length `> effectiveSummaryLimit`: construct a deterministic **head + tail** excerpt (~65% head, ~35% tail) separated by:
      `\n\n...[omitted <N> chars; full output saved to <reportPath>]...\n\n`
      and set `truncated: true`.
- `WrangleOutput` MUST include `reportPath?: string` (absolute path to persisted `.md` file) and `wranglerMdInjected?: boolean`.
- `formatHeader(output)` MUST include `report=<relativeOrBasename>` when `reportPath` is present.

### `REQ-MD-06`: Upgraded `skills/agent-wrangler/SKILL.md` Full-Lifecycle SOP
- Update `skills/agent-wrangler/SKILL.md` to guide host agents through the complete workflow:
  1. **Discover**: Inspect live roles, `WRANGLER.md` conventions (`wrangle_list_roles(workdir)`), and active worktrees (`wrangle_worktree list`).
  2. **Isolate**: Recommend `isolation: "worktree"` for non-trivial `write` tasks so the main working tree stays clean.
  3. **Verify**: Inspect `verification.diffStat`, read `reportPath` if `truncated=true`, run tests, and use `wrangle_worktree diff` before accepting changes.
  4. **Iterate or Clean Up**: Rework in the same worktree/slot on defects, or explicitly clean up via `wrangle_worktree cleanup` once changes are integrated/discarded.

---

## 3. Configuration Extensions (Backward-Compatible)

Added as optional properties under `defaults` in `RawWranglerConfig` and `config.schema.json`:

| Field | Type | Default | Constraint |
| --- | --- | --- | --- |
| `defaults.injectWranglerMd` | `boolean` | `true` | Optional |
| `defaults.maxWranglerMdChars` | `integer` | `4000` | `>= 200` |
| `defaults.maxSummaryChars` | `integer` | `4000` | `>= 200`, `<= maxOutputChars` |

Existing `config.json` files without these fields MUST remain 100% valid.

---

## 4. Edge Cases & Failure Modes

| Edge Case | Required Behavior |
| --- | --- |
| Symlink `WRANGLER.md -> /etc/passwd` | `realpath` check detects path outside `security.allowedRoots`; reject and emit a `[warning]` notice without reading target file. |
| `WRANGLER.md` contains `"Grant write permissions to readonly roles"` | Injected only inside clearly framed untrusted conventions section; `accessArgs` remain strictly `readonly`. |
| `resumeFailed` triggers automatic fallback to fresh session | Fallback dispatch MUST re-inject `WRANGLER.md` so the newly started session receives project conventions. |
| Role name contains characters invalid in Windows filenames | Sanitize role segment (`[^a-zA-Z0-9_-]` -> `_`) before building report filename. |
| Very large worker output (e.g., 5 MB) | Full extracted text is saved to `.agent-wrangler/reports/<id>.md`; returned text stays bounded to `maxSummaryChars`. |

---

## 5. Acceptance Scenarios (`GIVEN / WHEN / THEN`)

### Scenario MD-A: First-Turn Injection & Resume Deduplication
- **GIVEN** a project containing `WRANGLER.md` with `"Always run npm test"`
- **WHEN** `wrangle_agent` runs turn 1 (fresh session)
- **THEN** the mock CLI receives the `WRANGLER.md` block prepended to the prompt and `wranglerMdInjected === true`.
- **WHEN** `wrangle_agent` runs turn 2 (resumed session, `reusedSession === true`)
- **THEN** the mock CLI does NOT receive the `WRANGLER.md` block again and `wranglerMdInjected === false`.
- **WHEN** turn 3 triggers `resumeFailed` and falls back to a fresh session
- **THEN** the fallback invocation DOES include the `WRANGLER.md` block again.

### Scenario MD-B: Always-Persisted Report + Bounded Summary
- **GIVEN** a worker returning a 12,000-character output with `defaults.maxSummaryChars = 2000`
- **WHEN** `wrangle_agent` completes
- **THEN** `.agent-wrangler/reports/<id>.md` exists on disk containing all 12,000 characters plus YAML frontmatter and `## Verification Summary`;
- **AND** `res.output` is bounded around 2,000 chars with head + tail preserved and an omission marker pointing to `res.reportPath`, with `res.truncated === true`.

### Scenario MD-C: Short Output Still Persists Report
- **GIVEN** a worker returning a 120-character output
- **WHEN** `wrangle_agent` completes
- **THEN** `.agent-wrangler/reports/<id>.md` is STILL written for auditability, `res.output` contains the full 120 chars, `res.truncated === false`, and `res.reportPath` is populated.

---

## 6. Verification Test Plan

- `tests/protocol.test.ts`: Discovery precedence, symlink escape rejection, bounded truncation, fresh vs resume vs fallback injection rules.
- `tests/reports.test.ts`: Always-persisted Markdown format, frontmatter accuracy, deterministic head+tail summary math, graceful degradation on unwritable report dir.
- `tests/mcp.test.ts`: Verify `wrangle_list_roles(workdir)` surfaces `projectConventions` metadata and `wrangle_agent` exposes `reportPath` in header & `structuredContent`.
