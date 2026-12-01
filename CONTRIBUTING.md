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

If you have Antigravity CLI (`agy`) installed, you can also validate the optional plugin bundle:

```bash
npm run validate:plugin
```

## Project Structure

- `src/presets.ts` — Built-in CLI tool presets (`antigravity`, `codex`, `claude`, `cursor`, `qoder`) and default role mappings.
- `src/integrations.ts` — Multi-harness MCP snippet generators, safe JSON config upsert, and universal Skill installer.
- `src/mcp.ts` — Stdio MCP Server exposing `wrangle_agent`, `wrangle_list_roles`, `wrangle_check`, and `wrangle_reset_slot`.
- `src/wrangler.ts` & `src/run-tool.ts` — Core execution loop, session slot locking, fallback handling, and readonly Git status diff guard.
- `src/process.ts` — `shell: false` subprocess execution and safe Windows `.cmd` shim resolution.
- `skills/agent-wrangler/SKILL.md` — Canonical universal Agent Skill (must remain byte-for-byte identical to `antigravity-plugin/skills/agent-wrangler/SKILL.md`, enforced by tests).

## Adding a New Agent Preset or Host Target

1. Add the preset to `TOOL_PRESETS` (and optional default role in `DEFAULT_ROLES`) in `src/presets.ts`.
2. Add host/skill path mapping in `src/integrations.ts` if supporting one-step `setup` / `install-skill`.
3. Add unit tests in `tests/presets-and-integrations.test.ts` covering config validation, JSON/session extraction, and setup command generation.
4. Keep `skills/agent-wrangler/SKILL.md` and `antigravity-plugin/skills/agent-wrangler/SKILL.md` in sync if you edit the skill.
5. Run `npm run typecheck`, `npm run build`, and `npm test` before opening a Pull Request.

## Security Expectations

- Never invoke external CLIs through a shell (`shell: true` is forbidden).
- Always validate `workdir` against `security.allowedRoots` via `resolveWorkdir` (`realpath`).
- Never embed API keys, OAuth tokens, or credentials in prompts, fixtures, or committed configs.
