# Contributing to Agent Wrangler

Thank you for your interest in contributing to `agent-wrangler`!

## Development Setup

Requirements: **Node.js >= 20**

```bash
git clone https://github.com/gepeiyu/agent-wrangler.git
cd agent-wrangler
npm install
npm run typecheck
npm run build
npm test
```

## Project Structure

- `src/presets.ts` — Built-in CLI tool presets (`antigravity`, `codex`, `claude`, `cursor`, `qoder`), `full`/`safe` write policies, PATH auto-detection, and default role mappings.
- `src/integrations.ts` — Multi-harness MCP snippet generators, safe JSON config upsert, and universal Skill installer.
- `src/mcp.ts` — Stdio MCP Server exposing `wrangle_agent`, `wrangle_list_roles`, `wrangle_check`, and `wrangle_reset_slot`.
- `src/wrangler.ts` & `src/run-tool.ts` — Core execution loop, session slot locking, fallback handling, and readonly Git status diff guard.
- `src/process.ts` — `shell: false` subprocess execution and safe Windows `.cmd` shim resolution.
- `skills/agent-wrangler/SKILL.md` — Canonical universal Agent Skill (English, open Agent Skills standard).

## Adding a New Agent Preset or Host Target

1. Add the preset to `TOOL_PRESETS`, its `full`/`safe` flags to `WRITE_POLICY_ARGS`, and an optional default role to `DEFAULT_ROLES` in `src/presets.ts`.
2. Add host/skill path mapping in `src/integrations.ts` if supporting one-step `setup` / `install-skill`.
3. Add unit tests in `tests/presets-and-integrations.test.ts` covering config validation, write policies, JSON/session extraction, and setup command generation.
4. Run `npm run typecheck`, `npm run build`, and `npm test` before opening a Pull Request.

## Security Expectations

- Never invoke external CLIs through a shell (`shell: true` is forbidden).
- Always validate `workdir` against `security.allowedRoots` via `resolveWorkdir` (`realpath`).
- Never embed API keys, OAuth tokens, or credentials in prompts, fixtures, or committed configs.
