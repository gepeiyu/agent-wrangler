# Changelog

All notable changes to `agent-wrangler` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
