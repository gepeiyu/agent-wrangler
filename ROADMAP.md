# Roadmap

This document outlines the product vision, scope guardrails, target architecture, and incremental release milestones for `agent-wrangler` from `v0.4.x` to `v0.5.0`.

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

- **No resident background daemon or always-on HTTP server** — all commands run on demand via stdio MCP or CLI and inspect local file state when invoked.
- **No standalone desktop GUI or custom chat application** — the user's existing IDE or CLI harness remains the primary interface.
- **No 24/7 external event listeners** — no always-on webhook receivers for Slack, Linear, GitHub, or other SaaS triggers.
- **No cross-machine remote pairing or cloud sync** — state stays local to the machine and repository.
- **Minimal runtime dependencies** — keep production dependencies strictly minimal (stay on `@modelcontextprotocol/sdk` only).

---

## Target Architecture

The `v0.5.0` architecture preserves a strict three-layer daemonless design:

```mermaid
flowchart TB
  L1["1. Skill & Markdown Protocol Layer\nskills/agent-wrangler/SKILL.md · WRANGLER.md · .agent-wrangler/reports/*.md"]
  L2["2. stdio MCP + CLI Orchestration Core\nagent-wrangler-mcp · agent-wrangler CLI · Role Routing · Policies · Worktree & Job Engine"]
  L3["3. Local File-Backed State & Git Worktrees\n.agent-wrangler/sessions.json · .agent-wrangler/jobs/*.json · .agent-wrangler/worktrees/"]

  L1 --> L2 --> L3
```

1. **Skill & Markdown Protocol Layer**: Defines the host-agnostic orchestration SOP (`skills/agent-wrangler/SKILL.md`), project-level Markdown conventions (`WRANGLER.md`), and persisted Markdown worker reports so host agents stay concise and token-efficient.
2. **stdio MCP + CLI Orchestration Core**: Exposes parity across `agent-wrangler-mcp` and the `agent-wrangler` CLI with `shell: false` execution, `realpath`-hardened `security.allowedRoots`, per-agent write policies, session slot locking, worktree lifecycle commands, and async job controls.
3. **Local File-Backed State & Git Worktrees**: Stores per-project sessions, job ledgers, output reports, and native `git worktree` checkouts directly under `.agent-wrangler/` with on-demand PID liveness checks and no background service.

---

## Release Strategy

Features land in small, shippable patch releases (`v0.4.1` -> `v0.4.5`) so every milestone is independently testable and usable. The minor version bumps to **`v0.5.0`** only once all core milestones are complete, documented, and verified cross-platform.

---

## Incremental Milestones (`v0.4.x` -> `v0.5.0`)

### `v0.4.1` — Baseline Hygiene & Roadmap

Establish a clean post-`v0.4.0` baseline and publish the tracked product roadmap.

- [x] Create tracked `ROADMAP.md` at repository root and link from `README.md` and `README.zh-CN.md`
- [x] Sync `package-lock.json` root metadata (`version` and `bin`) with `package.json` (`0.4.0`)
- [ ] Cut the `v0.4.1` baseline git tag and release

### `v0.4.2` — Lightweight Git Worktree Isolation & Verification Summaries

Give write-capable workers safe, inspectable Git isolation without silent merges, and standardize diff verification metadata.

- [ ] Add `src/worktree.ts` wrapping native `git worktree` (`shell: false`) under `.agent-wrangler/worktrees/`
- [ ] Add optional `isolation: "worktree"`, `baseRef`, and `keepWorktree` options to `wrangle_agent` and `agent-wrangler run`
- [ ] Add explicit `wrangle_worktree` MCP tool and `agent-wrangler worktree <list|diff|cleanup>` CLI subcommands (no silent auto-merge)
- [ ] Standardize verification metadata envelope (`branch`, `worktreePath`, `changedFilesCount`, `diffStat`) in `src/run-tool.ts` and `src/description.ts`

### `v0.4.3` — Markdown Orchestration Protocol

Establish Git-tracked project conventions and file-backed worker reports to keep host context clean and reproducible.

- [ ] Support project-level `.agent-wrangler/WRANGLER.md` (or root `WRANGLER.md`) for human-readable, Git-tracked project rules and role conventions
- [ ] Persist verbose worker outputs to `.agent-wrangler/reports/<id>.md` and return concise summary + report path + diff stat to reduce host token burn
- [ ] Upgrade `skills/agent-wrangler/SKILL.md` SOP for the full lifecycle: decompose -> isolate in worktree -> verify diff/tests -> record handoff -> clean up

### `v0.4.4` — Daemonless Async Parallel Jobs

Enable concurrent multi-worker runs across isolated worktrees without introducing a resident daemon.

- [ ] Add file-backed `src/job-store.ts` persisting `.agent-wrangler/jobs/<jobId>.json` (PID, slot, worktree, status, log/report paths) with on-demand liveness checks
- [ ] Expose async MCP tools: `wrangle_start`, `wrangle_status`, `wrangle_collect`, and `wrangle_cancel`
- [ ] Add full CLI parity via `agent-wrangler jobs <list|show|wait|cancel|prune>`

### `v0.4.5` — Project Bootstrap, Ecosystem Presets & Release Automation

Streamline per-repository onboarding, expand presets where needed, and automate releases.

- [ ] Add `agent-wrangler init --project` to scaffold `.agent-wrangler/`, `WRANGLER.md`, and `.gitignore` entries
- [ ] Add additional CLI presets and host integrations as ecosystem demand warrants
- [ ] Record lightweight local run duration and summary stats in the job ledger
- [ ] Add tag-triggered GitHub Release and npm publish automation workflow

### `v0.5.0` — Complete Lightweight Orchestrator Milestone

Consolidate all `v0.4.x` milestones into a polished, cross-platform verified milestone release.

- [ ] Complete end-to-end integration polish across MCP tools, CLI commands, and Skill SOP
- [ ] Finalize `config.schema.json` covering all `v0.5.0` configuration fields
- [ ] Verify full cross-platform E2E test coverage on Ubuntu and Windows
- [ ] Update bilingual documentation (`README.md` / `README.zh-CN.md`) and `CHANGELOG.md`
- [ ] Publish official `v0.5.0` milestone release

---

## Contributing & Changelog

- Interested in helping with a milestone? See [CONTRIBUTING.md](./CONTRIBUTING.md) for setup instructions and security expectations.
- For shipped changes by version, see [CHANGELOG.md](./CHANGELOG.md).
