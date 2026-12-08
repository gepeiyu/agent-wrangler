# SPEC-004: Project Bootstrap, Ecosystem Presets, Metrics & `v0.5.0` Release Automation

- **Spec ID**: `SPEC-004`
- **Target Milestones**: `v0.4.5` & `v0.5.0`
- **Status**: Implemented
- **Depends On**: `SPEC-001` (`v0.4.2`), `SPEC-002` (`v0.4.3`), `SPEC-003` (`v0.4.4`)
- **Primary Modules**: `src/bootstrap.ts` (new), `src/cli.ts`, `src/presets.ts`, `src/integrations.ts`, `src/config.ts`, `src/job-store.ts`, `src/job-runner.ts`, `config.schema.json`, `scripts/verify-release.mjs` (new), `.github/workflows/release.yml` (new), `skills/agent-wrangler/SKILL.md`, `README.md`, `README.zh-CN.md`, `CHANGELOG.md`

---

## 1. Problem Statement & Goals

Once worktree isolation (`SPEC-001`), Markdown conventions/reports (`SPEC-002`), and daemonless async jobs (`SPEC-003`) are complete, onboarding a new repository and distributing new versions still require manual steps:
1. Users must manually create `.agent-wrangler/`, draft `WRANGLER.md`, and edit `.gitignore`.
2. Users currently clone and build from source instead of installing/running directly from npm (`npx agent-wrangler`).
3. New configuration fields introduced across `v0.4.2`–`v0.4.4` must be consolidated cleanly in `config.schema.json`, verified end-to-end on both Ubuntu and Windows, and documented bilingually for the official `v0.5.0` milestone.

**Goal**: Streamline per-project onboarding (`init --project`), define the preset expansion contract (with Gemini CLI / OpenCode as candidates), expose lightweight local run stats, automate GitHub Release + npm publishing, and define the `v0.5.0` consolidation release gate.

### Non-Goals
- No telemetry, analytics, or external metric reporting (all stats stay strictly local in `.agent-wrangler/`).
- No breaking changes to existing `v0.4.0` `config.json` files.

---

## 2. Normative Requirements

### `REQ-OPS-01`: Project Bootstrap (`agent-wrangler init --project`)
- `agent-wrangler init --project [--workdir <dir>] [--force]` MUST scaffold project-local orchestration files in `<targetDir>` (default: `process.cwd()`):
  1. Ensure `<targetDir>/.agent-wrangler/` directory exists.
  2. Create `<targetDir>/WRANGLER.md` from a clean, concise starter template (sections: Project Overview, Build & Test Commands, Architecture & Boundaries, Review Checklist) if it does not already exist (or overwrite only when `--force` is passed).
  3. Update `<targetDir>/.gitignore` idempotently:
     - If `.gitignore` already contains `.agent-wrangler` or `.agent-wrangler/`, leave it unchanged.
     - Otherwise append `\n# Agent Wrangler runtime state (sessions, locks, reports, jobs, worktrees)\n.agent-wrangler/\n` (creating `.gitignore` if absent).
- `init --project` MUST NOT modify the user's global `~/.agent-wrangler/config.json` (keeping global tool setup and per-repo scaffolding cleanly separated), and MUST print a clear summary of created/updated/skipped files.

### `REQ-OPS-02`: Ecosystem Preset Extension Contract & Candidate Presets
- Any new built-in CLI preset added in `src/presets.ts` MUST satisfy the complete preset contract:
  1. Unmodified official CLI binary invoked with `shell: false` (`INV-01`).
  2. Verified headless/non-interactive flags for `createTemplate`, `resumeTemplate`, `result` extraction, and `sessionIdPath` / `sessionIdRegex`.
  3. Explicit `WRITE_POLICY_ARGS[preset]` mapping for both `full` (non-blocking headless) and `safe` (sandboxed/accept-edits), plus `accessArgs.readonly`.
  4. Default role(s) in `DEFAULT_ROLES` passing `lintDescriptions()` with zero warnings.
  5. Unit test coverage in `tests/presets-and-integrations.test.ts` and compliance/policy row in `README.md` / `README.zh-CN.md`.
- **Candidate presets for `v0.4.5`** (implemented only after verifying current upstream CLI headless flags):
  - **Gemini CLI (`gemini`)**: Worker preset + optional host integration (`setup gemini`).
  - **OpenCode (`opencode`)**: Worker preset + optional host integration (`setup opencode`).

### `REQ-OPS-03`: Lightweight Local Run Metrics
- Every report frontmatter (`SPEC-002`) and job record (`SPEC-003`) MUST record lightweight local metrics: `durationMs`, `status`, `role`, `tool`, `access`, `reusedSession`, `resumeFallback`, `truncated`, `changedFilesCount`.
- `agent-wrangler jobs list --workdir <dir>` SHOULD print a concise footer summary (e.g., total jobs, active/succeeded/failed counts, median/total duration) derived purely by scanning `.agent-wrangler/jobs/*.json` on demand (no separate metrics DB or daemon).

### `REQ-OPS-04`: Tag-Triggered GitHub Release & npm Publish Workflow
- Add `.github/workflows/release.yml` triggered on semver tags (`v*.*.*`):
  1. **Verify tag parity**: Assert tag version (`vX.Y.Z`) exactly matches `package.json` `version` (`X.Y.Z`); abort immediately on mismatch.
  2. **Cross-platform verification gate**: Run `npm ci`, `npm run typecheck`, `npm run build`, and `npm test` on both `ubuntu-latest` and `windows-latest` (Node 20 & 22).
  3. **Package integrity check**: Run `npm pack --dry-run` and verify `dist/`, `skills/`, `config.schema.json`, `README.md`, `README.zh-CN.md`, and both bins (`agent-wrangler`, `agent-wrangler-mcp`) are included and executable.
  4. **Publish**:
     - Publish to npm via `npm publish --provenance --access public` using `NPM_TOKEN` (or trusted publishing OIDC when configured), with `id-token: write` permission.
     - Create a GitHub Release with generated release notes / `CHANGELOG.md` excerpt.
- Keep `package.json` `"files"` lean (`dist`, `skills`, `assets`, `config.schema.json`, `README.md`, `README.zh-CN.md`), explicitly excluding `ROADMAP.md`, `specs/`, `tests/`, `.github/`, and `.agent-wrangler/` from the published npm tarball.

### `REQ-REL-01`: `v0.5.0` Config Schema Consolidation
- Finalize `config.schema.json` and `src/config.ts` validation covering all fields introduced in `v0.4.2`–`v0.4.4`:
  - `defaults.injectWranglerMd` (boolean, default `true`)
  - `defaults.maxWranglerMdChars` (integer >= 200, default `4000`)
  - `defaults.maxSummaryChars` (integer >= 200, default `4000`)
  - `defaults.defaultIsolation` (enum `'none' | 'worktree'`, default `'none'` — honored by `SPEC-001` `REQ-WT-03`)
  - `defaults.jobRetentionHours` (integer >= 1, default `168` — default `--older-than` threshold for `SPEC-003` `REQ-JOB-06` `jobs prune`)
- `config.schema.json` MUST keep `additionalProperties: false` on all objects while making every post-`v0.4.0` field optional with documented defaults so `v0.4.0` configs remain 100% valid.

### `REQ-REL-02`: `v0.5.0` Cross-Platform E2E Verification & Documentation Parity
- Before cutting `v0.5.0`, CI MUST pass green on both `ubuntu-latest` and `windows-latest` (Node 20 and Node 22), covering:
  - All 6 MCP tools (`wrangle_agent`, `wrangle_list_roles`, `wrangle_check`, `wrangle_reset_slot`, `wrangle_worktree`, `wrangle_job`)
  - Full CLI parity (`init --project`, `worktree`, `jobs`, `run --isolation worktree`, `run --async`)
  - Cross-process file locking under real multi-process contention
  - Windows `.cmd` shim resolution + `taskkill /T /F` process tree cleanup
- Update `README.md`, `README.zh-CN.md`, `CHANGELOG.md`, `ROADMAP.md` (check off completed milestones), and `skills/agent-wrangler/SKILL.md` so documentation matches shipped behavior 1:1.

---

## 3. Acceptance Scenarios (`GIVEN / WHEN / THEN`)

### Scenario OPS-A: Idempotent Project Bootstrap
- **GIVEN** a repository without `WRANGLER.md` and with an existing `.gitignore` containing `node_modules/`
- **WHEN** `agent-wrangler init --project --workdir <repo>` is run
- **THEN** `<repo>/.agent-wrangler/` and `<repo>/WRANGLER.md` are created, and `.agent-wrangler/` is appended to `.gitignore`.
- **WHEN** the user edits `WRANGLER.md` and runs `agent-wrangler init --project --workdir <repo>` a second time without `--force`
- **THEN** the user's `WRANGLER.md` edits are preserved untouched and `.gitignore` does NOT receive a duplicate `.agent-wrangler/` entry.

### Scenario OPS-B: Backward-Compatible `v0.5.0` Config Validation
- **GIVEN** a valid `v0.4.0` `config.json` containing none of the new `defaults.*` fields
- **WHEN** loaded by `v0.5.0` `loadConfig()`
- **THEN** validation succeeds with zero errors and resolves all new defaults cleanly.

### Scenario OPS-C: Release Tag Mismatch Guard
- **GIVEN** `package.json` is at `0.4.5`
- **WHEN** a workflow runs for tag `v0.5.0`
- **THEN** the release workflow fails at the tag parity check before attempting `npm publish`.

---

## 4. `v0.5.0` Release Gate Checklist

- [x] `SPEC-001` (`v0.4.2`) implemented & all acceptance scenarios passing
- [x] `SPEC-002` (`v0.4.3`) implemented & all acceptance scenarios passing
- [x] `SPEC-003` (`v0.4.4`) implemented & all acceptance scenarios passing
- [x] `SPEC-004` (`v0.4.5`) implemented & all acceptance scenarios passing
- [x] `package.json` `dependencies` still contains ONLY `@modelcontextprotocol/sdk` (`INV-07`)
- [x] `ListTools` returns exactly 6 MCP tools (`INV-06`)
- [ ] GitHub Actions CI passes on Ubuntu + Windows (Node 20 & 22) (workflow configured; verified on push)
- [x] `README.md`, `README.zh-CN.md`, `CHANGELOG.md`, `ROADMAP.md`, and `SKILL.md` synced
- [ ] Tag `v0.5.0` pushed -> GitHub Release + npm publish verified via `npx agent-wrangler --help`
