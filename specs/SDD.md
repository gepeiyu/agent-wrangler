# SDD Development Workflow (`agent-wrangler`)

This document defines the standard **Spec-Driven Development (SDD)** execution rules for developing `agent-wrangler` milestones (`SPEC-001` ~ `SPEC-004`). Any AI coding agent or contributor starting a development session on a spec MUST follow this workflow.

---

## Quick Invocation (New Session)

Start a new session with a single line:

```text
请严格按照 specs/SDD.md 的规范驱动开发流程推进 SPEC-001（v0.4.2），先完成调研并给出实现与测试计划，等我确认后再开始编码。
```

---

## Phase 1: Pre-Flight Reading (Read Before Writing)

Before proposing a plan or editing any file, read:
1. [ROADMAP.md](../ROADMAP.md) — product vision, non-goals, architectural contracts, and milestone scope.
2. [specs/README.md](./README.md) — global invariants (`INV-01` ~ `INV-07`), dependency graph, and the normative `resolveStateDir(workdir, allowedRoots)` anchor & monorepo scoping rules.
3. The target specification (`specs/001-*.md` ~ `specs/004-*.md`) — every `REQ-*` requirement, Edge Case, Acceptance Scenario (`GIVEN / WHEN / THEN`), and Verification Test Plan.
4. Existing code in `src/` and `tests/` referenced by the target spec's **Primary Modules**.

---

## Phase 2: Plan & Spec-First Alignment

1. **Present an explicit plan before editing code**:
   - Map every `REQ-*` ID in the target spec 1:1 to: target module(s), key interface/type changes, and planned test cases.
   - Wait for user confirmation before starting implementation (unless the user explicitly asks to execute end-to-end without pausing).
2. **Spec-First Rule (No Silent Deviations)**:
   - If implementation reveals a contradiction, missing edge case, or necessary design change, **stop and propose a Spec update first**.
   - Never silently deviate from normative `MUST` / `MUST NOT` clauses in `specs/`.

---

## Phase 3: Implementation Guardrails

Every change MUST uphold all global invariants in [specs/README.md](./README.md):

| Guardrail | Check |
| --- | --- |
| `INV-01` | Every external CLI and `git` call uses `shell: false` (with safe Windows `.cmd` shim resolution). |
| `INV-02` | Every `workdir`, `repoRoot`, and `WRANGLER.md` path is `realpath`-validated against `security.allowedRoots`. |
| `INV-03` | Zero resident background daemon or HTTP server; async jobs use short-lived per-job detached wrappers. |
| `INV-04` | Repo-tracked files (`WRANGLER.md`, git metadata) never override `allowedRoots`, commands, `env`, or `accessArgs`. |
| `INV-05` | No silent `git commit`, `git merge`, or destructive worktree deletion without explicit user/caller consent. |
| `INV-06` | Total MCP tools exposed by `ListTools` never exceed **6** through `v0.5.0`. |
| `INV-07` | `package.json` runtime `dependencies` remain strictly `@modelcontextprotocol/sdk` only. |

Additional engineering checks:
- **Cross-Platform Parity**: Handle Windows path casing (`normalizePathForCompare`), CRLF (`\r?\n`), `.cmd` shims, atomic rename retries, and `taskkill /PID <pid> /T /F` alongside POSIX equivalents.
- **Backward Compatibility**: Existing `v0.4.0` `config.json` files MUST remain valid with zero breaking changes.
- **Keep Changes Scoped**: Only implement requirements belonging to the current target spec; do not pull forward unrelated milestones.

---

## Phase 4: Verification & Test Gate

A spec is NOT done until all of the following pass cleanly:
1. All test files listed in the spec's **Verification Test Plan** are implemented or updated.
2. Every `GIVEN / WHEN / THEN` Acceptance Scenario and every row in **Edge Cases & Failure Modes** is covered by automated tests.
3. All quality gates exit `0`:
   ```bash
   npm run typecheck
   npm run build
   npm test
   ```

---

## Phase 5: Delivery & Traceability

When reporting completion:
1. Update the target spec's metadata `Status` (`Draft` -> `Implemented`) and the corresponding row in [specs/README.md](./README.md).
2. Check off completed milestone items in [ROADMAP.md](../ROADMAP.md).
3. Provide a **Requirement Traceability Table** in the final summary:

```markdown
| Requirement | Implementation Files | Verification Tests | Status |
| --- | --- | --- | --- |
| REQ-XX-01 | `src/...` | `tests/...` | Verified |
```
