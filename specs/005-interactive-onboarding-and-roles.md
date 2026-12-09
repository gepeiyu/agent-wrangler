# SPEC-005: Interactive Onboarding Wizard, Per-CLI Role Configuration & `roles` CLI

- **Spec ID**: `SPEC-005`
- **Target Milestone**: `v0.5.1`
- **Status**: Implemented
- **Depends On**: `SPEC-004` (`v0.5.0`)
- **Primary Modules**: `src/roles.ts` (new), `src/wizard.ts` (new), `src/config.ts`, `src/cli.ts`, `src/index.ts`, `skills/agent-wrangler/SKILL.md`, `README.md`, `README.zh-CN.md`, `CHANGELOG.md`

---

## 1. Problem Statement & Goals

Currently, `agent-wrangler init` and `agent-wrangler setup <host>` operate exclusively in non-interactive automatic mode: they enable every built-in CLI discovered on `PATH` and attach the static `DEFAULT_ROLES`. This creates three onboarding gaps:
1. Users cannot selectively disable installed CLIs they do not intend to use (for example, a CLI installed locally without an active API key).
2. Users cannot interactively assign domain-specific roles, read/write boundaries, session slot reuse, or routing descriptions (`Use for / Avoid / Precondition / Output`) to each enabled CLI without hand-editing `~/.agent-wrangler/config.json`.
3. Users and host agents lack a scriptable, validated CLI surface to add, edit, or remove roles after initial setup without editing raw JSON.

**Goal**: Provide a zero-dependency interactive setup wizard (`init`, first-time `setup <host>`, and standalone `configure`) that configures enabled CLIs and per-CLI roles step by step, paired with non-interactive `agent-wrangler roles <list|add|edit|remove>` subcommands and conversational setup guidance in `skills/agent-wrangler/SKILL.md`.

### Non-Goals
- No third-party TUI/prompt packages (`inquirer`, `prompts`, `clack`, `chalk`, etc.) — MUST strictly preserve `INV-07` (only `@modelcontextprotocol/sdk` in production `dependencies`).
- No new MCP tools — MUST strictly preserve `INV-06` (6 MCP tools total).
- No breaking changes to `config.schema.json`, existing `v0.4.0`/`v0.5.0` `config.json` files, or existing non-interactive CLI invocations in scripts/CI.
- No hardcoded domain-specific roles (such as UI/UX or frontend specialties) in built-in presets; domain roles belong solely to user configuration created via the wizard, `roles` CLI, or `config.json`.

---

## 2. Normative Requirements

### `REQ-CFG-01`: Interactive Triggering & Non-Interactive Bypass Contract
- A deterministic helper `shouldRunInteractiveWizard(params)` MUST decide whether `init`, `setup`, or `configure` launches the interactive wizard:
  1. **Always non-interactive (`false`)** when ANY of the following holds:
     - `!isTTY` (either `process.stdin.isTTY` or `process.stdout.isTTY` is falsy)
     - `--yes` (`-y`) or `--non-interactive` is passed
     - `--print-only` is passed
     - `init --project` is invoked (project scaffolding remains strictly non-interactive)
  2. **Explicit `--interactive` (`-i`)**:
     - If `--interactive` is passed on a TTY, the wizard MUST run (even if `--presets` was also provided, using those presets as initial selections).
     - If `--interactive` is passed on a non-TTY stream, the CLI MUST exit non-zero (`1`) with an actionable error instead of hanging on `stdin`.
  3. **Default TTY behavior**:
     - `agent-wrangler configure` MUST require an interactive TTY (exiting `1` on non-TTY with a hint pointing to `init --yes`, `roles`, and `policy`).
     - `agent-wrangler init` (without `--project`) on a TTY MUST launch the wizard by default UNLESS explicit `--presets` were passed (in which case existing non-interactive behavior runs unless `--interactive` is also set).
     - `agent-wrangler setup <host>` on a TTY MUST launch the wizard when `config.json` does not yet exist (unless `--yes`, `--non-interactive`, `--print-only`, or explicit `--presets` without `--interactive` is passed).
- All interactive prompts MUST use Node.js built-in `node:readline/promises` wrapped behind an injectable `WizardIO` interface (`print`, `ask`, `confirm`, `close`) so every prompt path is deterministically testable without a PTY (`INV-07`).

### `REQ-CFG-02`: Per-CLI Onboarding & Role Assignment Flow
When the interactive wizard runs, it MUST guide the user through the following ordered steps:
1. **Step 1 — Workspace Allowlist (`security.allowedRoots`)**:
   - Default to `--root` values if provided, else existing `config.security.allowedRoots` (in reconfigure mode), else `[process.cwd()]`.
   - Accept comma-separated absolute directory paths (or Enter to keep defaults).
   - Validate every entered path immediately via `canonicalizeExistingDir` (`INV-02`); re-prompt cleanly on invalid or non-existent directories instead of failing at the end.
2. **Step 2 — Detect & Select CLIs (`tools[]`)**:
   - Probe all built-in presets on `PATH` (`shell: false`, `INV-01`), displaying each preset's installed/not-found status and marking the active `host` preset (when known) as excluded by default.
   - Default selection: existing configured presets (when editing an existing config) or detected installed presets (excluding `host`), falling back to `getDefaultPresetsForHost(host)`.
   - Accept comma-separated indices or preset names (or Enter for defaults).
   - When reconfiguring an existing config containing custom (non-preset) `tools[]`, preserve those custom tools by default and include them in the per-CLI loop.
3. **Step 3 — Per-CLI Policy & Role Loop**:
   - Iterate sequentially through **each enabled CLI one by one**:
     a. **Write policy** (for built-in presets): display current policy (`full` vs `safe`) and let the user choose `full` or `safe` (Enter keeps current/default `full`; apply `--write-policy` flag as initial default when provided).
     b. **Current/default roles for this CLI**: seed from existing roles bound to this tool (in reconfigure mode) or `DEFAULT_ROLES` matching this tool (in fresh mode), and print a numbered table (`name`, `access`, `sessionSlot`, `description`).
     c. **Per-CLI action loop**:
        - `Enter` / `k` — Keep current role(s) for this CLI and move to the next CLI.
        - `a` — Add a role bound to this CLI:
          - Prompt for unique `name`.
          - Prompt for `access` (`readonly` | `write`).
          - Prompt for `sessionSlot` (default: same as `name`; display compatible existing slots on the same `(tool, access)` pair via `findCompatibleSlots` to make context reuse obvious; reject conflicting slot bindings immediately).
          - Prompt for routing description via guided 4-part inputs (`Use for`, `Avoid`, `Precondition`, `Output`, composed with `composeRoleDescription`) OR a direct single-line description.
        - `e <n>` — Edit role `#n` (Enter keeps each existing field; validates slot compatibility).
        - `r <n>` — Remove role `#n` from this CLI.
        - `d` — Finish configuring this CLI.
   - **Non-empty roles invariant**: Before advancing past Step 3, verify at least one role exists across all enabled tools; if zero roles remain, prompt the user to add at least one role.

### `REQ-CFG-03`: Minimal Global Rules with Optional Advanced Defaults
- By default, the wizard MUST NOT prompt for individual `defaults.*` fields; it MUST apply standard defaults (`resume: true`, `timeoutMs: 1800000`, `maxOutputChars: 20000`, `maxConcurrentPerWorkdir: 4`, plus preserving any existing `defaults.*` fields when reconfiguring).
- After Step 3, the wizard MUST display a single opt-in confirmation:
  `Configure advanced defaults (worktree isolation, WRANGLER.md injection, timeout, concurrency)? [y/N]` (default `N`).
- Only when the user answers `y` MAY the wizard prompt for:
  - `defaults.defaultIsolation` (`none` | `worktree`)
  - `defaults.injectWranglerMd` (`true` | `false`)
  - `defaults.maxConcurrentPerWorkdir` (positive integer)
  - `defaults.timeoutMs` (positive integer)
  - `defaults.maxSummaryChars` (integer `>= 200` and `<= maxOutputChars`)
  - `defaults.jobRetentionHours` (integer `>= 1`)

### `REQ-CFG-04`: Existing Config Safety, Atomic Backup & Post-Save Verification
- **`setup <host>` with existing `config.json`**:
  - MUST continue preserving the existing `config.json` untouched by default (printing `Using existing config: <path>`).
  - MUST re-enter the wizard (loading the existing config for incremental editing) ONLY when `--reconfigure` is explicitly passed.
- **`configure` & backup safety**:
  - `saveConfig(raw, explicitPath, options?)` in `src/config.ts` MUST support an optional `{ backup?: boolean }` option.
  - When `backup: true` and `configPath` already exists on disk, `saveConfig` MUST copy the existing file atomically to `${configPath}.bak` before replacing `configPath`, and return `backupPath` in its result.
  - Before writing, the wizard MUST run `validateConfig(draft)` and `lintDescriptions(draft)`, print a concise summary of enabled CLIs, write policies, roles, warnings, and lint hints, and ask `Save configuration to <configPath>? [Y/n]`.
- **Post-save feedback**:
  - After saving, the wizard MUST print the live `buildWrangleDescription(saved.config)` summary (`preview`) so the user sees the exact routing rules visible to host agents.
  - The wizard MUST then ask `Run CLI binary probe (check) now? [Y/n]`; if confirmed, run `probeToolBinary` across all enabled tools and print `[OK]` / `[FAIL]` results.
  - If the user cancels (`Ctrl+C`, `AbortError`, or EOF) at any point before final confirmation, the wizard MUST exit cleanly without creating or modifying `config.json`.

### `REQ-CFG-05`: Scriptable `roles` CLI Subcommands & Pure Helpers (`src/roles.ts`)
- Extract pure role-management utilities into `src/roles.ts`:
  - `composeRoleDescription(parts)`: builds `Use for: ... Avoid: ... Precondition: ... Output: ...` while keeping output clean and `lintDescriptions()`-compliant.
  - `findCompatibleSlots(raw, tool, access)`: returns existing slot names compatible with `(tool, access)`.
  - `addRoleToConfig(raw, role)`, `editRoleInConfig(raw, roleName, patch)`, `removeRoleFromConfig(raw, roleName)`: immutable mutators enforcing unique role names, valid tool references, `sessionSlot` `(tool, access)` consistency, and `roles.length >= 1`.
- Expose full CLI subcommands under `agent-wrangler roles`:
  - `agent-wrangler roles list [--json] [--config <path>]`
  - `agent-wrangler roles add <name> --tool <tool> --access <readonly|write> [--slot <slot>] (--desc <text> | --use-for <text> [--avoid <text>] [--precondition <text>] [--output <text>]) [--config <path>]`
  - `agent-wrangler roles edit <name> [--tool <tool>] [--access <readonly|write>] [--slot <slot>] [--desc <text> | --use-for <text> ...] [--config <path>]`
  - `agent-wrangler roles remove <name> [--config <path>]`
- All mutating `roles` commands MUST validate via `saveConfig(nextRaw, loaded.configPath)` atomically, print any `lintDescriptions` hints, and reject unknown or missing-value CLI flags strictly.
- Because `src/mcp.ts` hot-reloads `config.json` by `mtime`, any `roles` or `configure` update takes effect on the next MCP call without restarting the host.

### `REQ-CFG-06`: Conversational Configuration Protocol in `SKILL.md`
- Add a concise `## Guided Role Configuration (Conversational Setup)` section to `skills/agent-wrangler/SKILL.md` (without adding any new MCP tool, preserving `INV-06`).
- Instruct host agents (OpenCode, Antigravity, Claude Code, Cursor, Qoder, Gemini CLI, etc.) that when a user asks to set up or customize which CLI handles what work:
  1. Call `wrangle_list_roles` to inspect active tools and roles.
  2. Ask the user which enabled CLIs to use, what each role should handle/avoid, whether each role is `readonly` or `write`, and whether follow-up roles should share a `sessionSlot`.
  3. Apply updates using `agent-wrangler roles add|edit|remove`, `agent-wrangler policy`, or `agent-wrangler configure`, then verify with `wrangle_check` / `agent-wrangler preview`.
- Keep `README.md`, `README.zh-CN.md`, and `CHANGELOG.md` synced with `configure`, interactive `init`/`setup`, `--yes` / `--reconfigure`, and `roles <list|add|edit|remove>`.

---

## 3. Edge Cases & Failure Modes

| Edge Case | Required Behavior |
| --- | --- |
| Non-TTY environment (CI, piped stdin, subagent shell) running `init` or `setup` | MUST NOT block waiting for input; automatically executes non-interactive flow. |
| `--interactive` passed in non-TTY environment, or `configure` run in non-TTY | MUST exit `1` immediately with a clear message recommending `--yes`, `roles`, or `policy`. |
| User presses `Ctrl+C` or sends EOF mid-wizard | MUST close readline cleanly, print a cancellation notice, exit non-zero (`1`), and MUST NOT create or modify `config.json` or `config.json.bak`. |
| User enters a non-existent path or file path for `security.allowedRoots` | MUST catch `canonicalizeExistingDir` error inline and re-prompt without losing prior progress. |
| Existing `config.json` contains a custom (non-preset) tool when running `configure` | MUST preserve the custom tool and its custom `accessArgs` / templates, skipping the built-in `full`/`safe` policy prompt for custom tools while still allowing role editing for it. |
| User removes all roles across all CLIs during the wizard | MUST block advancing past Step 3 until at least one valid role is defined. |
| User binds a new or edited role to an existing `sessionSlot` with a different `(tool, access)` | MUST reject immediately with a clear conflict message (both in wizard and in `roles add`/`edit`) showing the existing slot owner. |
| `roles remove <name>` targets the only remaining role in `config.json` | MUST refuse with a clear error (`Cannot remove the last remaining role`) and leave `config.json` untouched. |
| `setup <host>` run when `config.json` already exists (without `--reconfigure`) | MUST preserve existing `config.json` untouched and proceed directly to MCP registration + Skill installation. |
| `roles add` supplies both `--desc` and `--use-for` (or neither) | MUST reject ambiguous/missing description flags with explicit usage guidance. |

---

## 4. Acceptance Scenarios (`GIVEN / WHEN / THEN`)

### Scenario CFG-A: Fresh TTY Onboarding with Per-CLI Customization
- **GIVEN** no `config.json` exists and `codex` + `antigravity` are detected on `PATH`
- **WHEN** the user runs the interactive wizard (`init` or first-time `setup opencode` on a TTY), confirms `allowedRoots`, enables both CLIs, sets `codex` to `safe`, adds a custom write role `ui_design` under `antigravity` with 4-part rules, keeps defaults collapsed (`N`), confirms save, and skips `check`
- **THEN** `config.json` is written atomically with `codex` using `safe` flags, `antigravity` carrying `ui_design`, standard `defaults.*`, passing `loadConfig()` and `lintDescriptions()` with zero errors, and `preview` output is printed.

### Scenario CFG-B: Non-Interactive Bypass & Existing Config Preservation
- **GIVEN** a non-TTY environment OR explicit `--yes` / `--presets codex` flags
- **WHEN** `agent-wrangler init` or `agent-wrangler setup opencode` runs
- **THEN** zero prompts are issued and config initializes automatically with exit code `0`.
- **WHEN** `agent-wrangler setup opencode` runs a second time without `--reconfigure` on a TTY
- **THEN** the existing `config.json` is preserved untouched.

### Scenario CFG-C: Incremental `configure` with Atomic `.bak` Backup
- **GIVEN** an existing `config.json` containing a custom tool `my-cli` and role `execution`
- **WHEN** the user runs `agent-wrangler configure`, expands advanced defaults (`y`) to set `defaultIsolation: "worktree"`, and saves
- **THEN** the previous file bytes are backed up to `config.json.bak`, `my-cli` is preserved intact, and the updated `config.json` has `defaults.defaultIsolation === "worktree"`.

### Scenario CFG-D: Cancellation Safety
- **GIVEN** an existing `config.json`
- **WHEN** the user aborts mid-wizard via EOF / cancel
- **THEN** the command exits non-zero and neither `config.json` nor `config.json.bak` is modified.

### Scenario CFG-E: Scriptable `roles` CRUD & Guardrails
- **GIVEN** a valid `config.json` with tools `antigravity` and `codex`
- **WHEN** running `agent-wrangler roles add api_dev --tool codex --access write --slot execution --use-for "Backend APIs" --avoid "UI styling" --precondition "Clear spec" --output "Code and tests"`
- **THEN** `api_dev` is persisted with a 4-part description sharing slot `execution`, `roles list --json` returns it, `roles edit api_dev --desc "..."` updates it, and `roles remove api_dev` removes it.
- **WHEN** attempting `roles add bad --tool antigravity --access readonly --slot execution --desc "..."` (slot bound to `codex`/`write`) OR removing the last role
- **THEN** the command exits `1` with an actionable error and leaves `config.json` unchanged.

---

## 5. Verification Test Plan

1. **New Unit & CLI Tests — `tests/roles.test.ts`**:
   - `composeRoleDescription`, `findCompatibleSlots`, `addRoleToConfig`, `editRoleInConfig`, `removeRoleFromConfig` (including duplicate name, unknown tool, slot conflict, last-role guard).
   - `saveConfig(..., { backup: true })` atomic `.bak` verification.
   - End-to-end CLI tests against `dist/cli.js roles <list|add|edit|remove>` including `--json` and invalid/ambiguous flag rejection.
2. **New Wizard Tests — `tests/wizard.test.ts`**:
   - Scripted `WizardIO` tests covering Scenarios `CFG-A` through `CFG-D` (fresh per-CLI loop, custom tool preservation, advanced defaults collapsed vs expanded, invalid root re-prompt, empty-role guard, EOF cancellation safety, `shouldRunInteractiveWizard` decision matrix).
   - End-to-end CLI test confirming `setup <host>` preserves existing `config.json` without `--reconfigure`, and `init --yes` / non-TTY bypasses prompts cleanly.
3. **Full Quality Gate**:
   ```bash
   npm run typecheck
   npm run build
   npm test
   node scripts/verify-release.mjs --check-tag v0.5.0
   ```
   Confirm `INV-06` (6 MCP tools) and `INV-07` (`@modelcontextprotocol/sdk` only) remain green across all test suites.
