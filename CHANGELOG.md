# Changelog

All notable changes to `agent-wrangler` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.3.0] - 2026-12-01

### Added
- **Universal Agent Skill (`skills/agent-wrangler/SKILL.md`)** following the open Agent Skills specification (`npx skills add`, `~/.agents/skills/`, `.agents/skills/`, plus per-client skill dirs).
- **Multi-harness integration module (`src/integrations.ts`)** and new CLI commands:
  - `agent-wrangler setup <agy|claude|codex|cursor|qoder|generic>` with host-complementary default presets and automatic Skill installation.
  - `agent-wrangler mcp-config` outputting universal `mcpServers` JSON, Codex TOML, and native CLI registration commands.
  - `agent-wrangler install-skill` installing `SKILL.md` into standard, per-host, `all`, or custom directories (`user` / `project` scope).
- **First-class Qoder support** as both Host (`qodercli mcp add` / Qoder IDE JSON fallback + `.qoder/skills/`) and Worker (`TOOL_PRESETS.qoder` + `qoder_exec` role).
- **First-class Cursor Host support** via safe atomic JSON merge into `~/.cursor/mcp.json` / `.cursor/mcp.json` and `.cursor/skills/`.
- Full built-in role mappings for all 5 presets (`planning`, `review`, `execution`, `rework`, `claude_exec`, `second_opinion`, `cursor_exec`, `qoder_exec`) and `--presets all` shorthand.
- Dedicated vector logo (`assets/logo.svg` & `antigravity-plugin/assets/logo.svg`), bilingual README (`README.md` / `README.zh-CN.md`), MIT `LICENSE`, and GitHub Actions CI.

### Changed
- Made `wrangle_agent` tool descriptions, MCP guidance, and Skill SOP 100% host-agnostic (no longer hardcoded to Antigravity as sole host).
- Upgraded `TOOL_PRESETS.antigravity` to reflect Google's updated Antigravity terms permitting unmodified `agy -p` subagent calls, with clean JSON `response` extraction.
- Fixed `TOOL_PRESETS.cursor` headless flags (`--trust`, `--resume {{sessionId}}`, `--mode plan`, `session_id` + `result` extraction with legacy `chatId` regex fallback).
- Kept `setup-agy` as a backward-compatible alias for `setup agy` and synchronized `antigravity-plugin/skills/agent-wrangler/SKILL.md` byte-for-byte with `skills/agent-wrangler/SKILL.md`.

## [0.2.0] - 2026-11-30

### Changed
- Renamed package and repository from `dsh-agent-wrangler` to `agent-wrangler`.
- Refactored from a DSH-coupled Host/Client/Cordis plugin into a pure Node.js stdio MCP Server (`@modelcontextprotocol/sdk`), native Antigravity plugin, and standalone CLI with seamless legacy config/session fallback.

## [0.1.0] - 2026-11-29

### Added
- Initial implementation of core orchestration engine: config validator, `realpath`-hardened `allowedRoots` workdir isolation, per-slot session continuity with file locks & concurrency semaphores, `shell: false` Windows `.cmd` shim resolution, readonly Git mutation detection, and roundtrip CLI testing.
