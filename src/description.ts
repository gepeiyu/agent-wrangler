import path from 'node:path'
import { REPORTS_DIR_NAME } from './reports.js'
import { STATE_DIR_NAME } from './session-store.js'
import { TASKS_DIR_NAME } from './task-store.js'
import type {
  DescriptionLintHint,
  RawWranglerConfig,
  WrangleOutput,
  WranglerConfig,
} from './types.js'

const NL = '\n'

export function buildWrangleDescription(config: Pick<WranglerConfig, 'tools' | 'roles'>): string {
  const toolsByName = new Map(config.tools.map((t) => [t.name, t]))
  const roleList = config.roles
    .map((r) => {
      const toolDesc = toolsByName.get(r.tool)?.description ?? 'No tool description provided'
      const accessLabel = r.access === 'write' ? 'write' : 'readonly'
      return `- ${r.name} (${r.tool}: ${toolDesc}; ${accessLabel}): ${r.description}`
    })
    .join(NL)

  return [
    'Delegate planning, code implementation, review, targeted rework, or cross-model verification on demand to configured local headless CLI agents (such as Antigravity, Codex, Claude Code, Cursor, Qoder, Gemini CLI, or custom CLIs).',
    '',
    'Decision rules before calling:',
    '1. Handle trivial edits (config tweaks, obvious single-line fixes, conceptual Q&A) directly in the host agent — do not over-delegate.',
    '2. Call this tool only when the task matches an available role below or the user explicitly asks to delegate. If the host agent uses the same underlying CLI/model as a role, avoid redundant self-delegation unless isolating context or enforcing readonly mode.',
    '3. Verify outputs independently: after any write role returns, inspect git diff and run builds/tests yourself. If issues remain, prefer a rework role sharing the same session slot to preserve context.',
    '4. Readonly roles are not permitted to modify files; pick a write role when code changes are required.',
    '',
    'Available roles:',
    roleList,
    '',
    'Session & security behavior:',
    'Existing sessions on the same slot resume automatically when tool and access match; failed resumes fall back to a fresh session (marked fallback=true). Pass resetSession=true to force a new session.',
    'External agents cannot see the current host conversation — make prompt fully self-contained, never include API keys/tokens/secrets in prompt, and keep workdir within security.allowedRoots.',
  ].join(NL)
}

export function lintDescriptions(
  raw: Pick<RawWranglerConfig, 'tools' | 'roles'>,
): DescriptionLintHint[] {
  const hints: DescriptionLintHint[] = []
  for (let i = 0; i < raw.tools.length; i++) {
    const tool = raw.tools[i]!
    const desc = (tool.description ?? '').trim()
    if (!desc) {
      hints.push({
        path: `tools[${i}].description`,
        level: 'warning',
        message: `Tool "${tool.name || `#${i}`}" is missing a description`,
      })
    } else if (desc.length > 200) {
      hints.push({
        path: `tools[${i}].description`,
        level: 'warning',
        message: `Tool "${tool.name}" description is ${desc.length} chars (exceeds 200-char recommended maximum)`,
      })
    } else if (desc.length > 100) {
      hints.push({
        path: `tools[${i}].description`,
        level: 'info',
        message: `Tool "${tool.name}" description is ${desc.length} chars (recommended <= 100 chars for conciseness)`,
      })
    }
  }

  for (let i = 0; i < raw.roles.length; i++) {
    const role = raw.roles[i]!
    const desc = (role.description ?? '').trim()
    if (!desc) {
      hints.push({
        path: `roles[${i}].description`,
        level: 'warning',
        message: `Role "${role.name || `#${i}`}" is missing a description`,
      })
      continue
    }
    if (desc.length > 240) {
      hints.push({
        path: `roles[${i}].description`,
        level: 'warning',
        message: `Role "${role.name}" description is ${desc.length} chars (consider keeping it concise)`,
      })
    }
    const missingParts: string[] = []
    if (!/(适用|用于|when|use for)/i.test(desc)) missingParts.push('Use for')
    if (!/(不适用|不要|勿用于|avoid|not for)/i.test(desc)) missingParts.push('Avoid')
    if (!/(前置|前提|已有|require|before|precondition)/i.test(desc)) missingParts.push('Precondition')
    if (!/(产出|返回|输出|output|return)/i.test(desc)) missingParts.push('Output')
    if (missingParts.length > 0) {
      hints.push({
        path: `roles[${i}].description`,
        level: 'info',
        message: `Role "${role.name}" description is missing recommended section(s): ${missingParts.join(' / ')}`,
      })
    }
  }

  return hints
}

function formatReportTokenValue(reportPath: string): string {
  const normalized = reportPath.replace(/\\/g, '/')
  for (const dirName of [REPORTS_DIR_NAME, TASKS_DIR_NAME]) {
    const marker = `/${STATE_DIR_NAME}/${dirName}/`
    const idx = normalized.lastIndexOf(marker)
    if (idx >= 0) {
      return normalized.slice(idx + 1)
    }
  }
  return path.basename(reportPath)
}

export function formatHeader(v: WrangleOutput): string {
  const sid = v.sessionId || '(none)'
  const tokens = [
    `role=${v.role}`,
    `tool=${v.tool}`,
    `access=${v.access}`,
    `slot=${v.sessionSlot}`,
    `session=${sid}`,
    `reused=${v.reusedSession}`,
    `fallback=${v.resumeFallback}`,
    `truncated=${v.truncated}`,
    `durationMs=${v.durationMs}`,
  ]
  if (v.taskId && v.taskStep !== undefined) {
    tokens.push(`task=${v.taskId}#${v.taskStep}`)
  } else if (v.taskId) {
    tokens.push(`task=${v.taskId}`)
  }
  const ver = v.verification
  if (ver) {
    if (ver.isolation === 'worktree') {
      if (ver.worktreeName) tokens.push(`worktree=${ver.worktreeName}`)
      if (ver.branch) tokens.push(`branch=${ver.branch}`)
      tokens.push(`changed=${ver.changedFilesCount}`)
      if (ver.commitsAhead && ver.commitsAhead > 0) {
        tokens.push(`commits=${ver.commitsAhead}`)
      }
    } else if (ver.isolation === 'none' && v.access === 'write' && ver.isGitRepo) {
      tokens.push(`changed=${ver.changedFilesCount}`)
    }
  }
  if (v.reportPath) {
    tokens.push(`report=${formatReportTokenValue(v.reportPath)}`)
  }
  return `[wrangle ${tokens.join(' ')}]`
}
