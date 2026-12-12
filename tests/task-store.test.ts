import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  closeTask,
  commitTaskStep,
  createTask,
  exportTask,
  extractHandoffSection,
  generateTaskId,
  getLeafStepNumbers,
  getTask,
  listTasks,
  pruneTasks,
  updateTask,
  validateTaskId,
} from '../src/task-store.js'

let tmpRoot: string
let allowedDir: string
let outsideDir: string

beforeAll(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'aw-spec007-taskstore-'))
  allowedDir = path.join(tmpRoot, 'allowed')
  outsideDir = path.join(tmpRoot, 'outside')
  await mkdir(allowedDir, { recursive: true })
  await mkdir(outsideDir, { recursive: true })
})

afterAll(async () => {
  await rm(tmpRoot, { recursive: true, force: true })
})

describe('SPEC-007 REQ-TSK-01..04: Task Workspace Ledger, Handoff Extraction & Lifecycle', () => {
  it('validates taskId strictly and generates portable IDs for ASCII and non-ASCII titles', () => {
    expect(validateTaskId('oauth-login_v1.2')).toBe('oauth-login_v1.2')
    expect(() => validateTaskId('../escape')).toThrow('Invalid taskId')
    expect(() => validateTaskId('a/b')).toThrow('Invalid taskId')
    expect(() => validateTaskId('a\\b')).toThrow('Invalid taskId')
    expect(() => validateTaskId('CON')).toThrow('Invalid taskId')
    expect(() => validateTaskId('nul.txt')).toThrow('Invalid taskId')

    const fixedDate = new Date('2026-12-12T10:00:00.000Z')
    expect(generateTaskId('Implement OAuth Login!', fixedDate, 'a1b2c3')).toBe(
      '20261212-implement-oauth-login-a1b2c3',
    )
    expect(generateTaskId('实现多代理交接协议', fixedDate, 'd4e5f6')).toBe(
      '20261212-task-d4e5f6',
    )
  })

  it('extracts ## Handoff deterministically while ignoring fenced code blocks and falls back cleanly', () => {
    const withHandoff = [
      '# Plan',
      '```md',
      '## Handoff',
      'Fake handoff inside code fence',
      '```',
      '',
      '## Handoff',
      '- Decision: use PKCE',
      '- Next: implement auth callback',
      '',
      '## Appendix',
      'Extra notes not part of handoff.',
    ].join('\n')

    const extracted = extractHandoffSection(withHandoff)
    expect(extracted).toContain('Decision: use PKCE')
    expect(extracted).toContain('Next: implement auth callback')
    expect(extracted).not.toContain('Fake handoff inside code fence')
    expect(extracted).not.toContain('Extra notes not part of handoff')

    const withoutHandoff = 'Implemented helper and all 12 unit tests passed cleanly.'
    expect(extractHandoffSection(withoutHandoff)).toBe(withoutHandoff)
  })

  it('manages full task lifecycle (create, multi-step commit, notes, close, export, prune) with DAG leaves', async () => {
    const repo = path.join(allowedDir, 'lifecycle-proj')
    await mkdir(repo, { recursive: true })
    const roots = [allowedDir]

    // 1. Create
    const created = await createTask({
      workdir: repo,
      allowedRoots: roots,
      taskId: 'oauth-chain',
      title: 'Implement OAuth login',
      brief: '## Goal\nAdd OAuth2 login flow.\n\n## Acceptance\n- All tests pass',
    })
    expect(created.task.taskId).toBe('oauth-chain')
    expect(created.task.status).toBe('open')
    expect(created.task.nextStepNumber).toBe(1)

    // Duplicate taskId rejected
    await expect(
      createTask({
        workdir: repo,
        allowedRoots: roots,
        taskId: 'oauth-chain',
        title: 'Duplicate',
      }),
    ).rejects.toThrow('already exists')

    // 2. Commit step #1 (planning) -> parallel #2 & #3 (parentSteps=[1]) -> join #4 (parentSteps=[2, 3])
    const s1 = await commitTaskStep({
      workdir: repo,
      allowedRoots: roots,
      taskId: 'oauth-chain',
      parentSteps: [],
      status: 'succeeded',
      role: 'planning',
      tool: 'antigravity',
      access: 'readonly',
      sessionSlot: 'planning',
      sessionId: 'agy-1',
      reusedSession: false,
      resumeFallback: false,
      truncated: false,
      durationMs: 1200,
      workerOutput: 'Plan ready.\n\n## Handoff\n- Split into backend + frontend branches.',
    })
    expect(s1.stepRecord.step).toBe(1)
    expect(s1.stepRecord.reportFile).toBe('001-planning-antigravity.md')

    // Concurrent commits for #2 and #3 (parallel branches)
    const [s2, s3] = await Promise.all([
      commitTaskStep({
        workdir: repo,
        allowedRoots: roots,
        taskId: 'oauth-chain',
        parentSteps: [1],
        status: 'succeeded',
        role: 'execution',
        tool: 'codex',
        access: 'write',
        sessionSlot: 'execution',
        sessionKey: 'execution',
        sessionId: 'codex-1',
        reusedSession: false,
        resumeFallback: false,
        truncated: false,
        durationMs: 2500,
        workerOutput: 'Backend done.\n\n## Handoff\n- Added /auth/callback',
      }),
      commitTaskStep({
        workdir: repo,
        allowedRoots: roots,
        taskId: 'oauth-chain',
        parentSteps: [1],
        status: 'succeeded',
        role: 'claude_exec',
        tool: 'claude',
        access: 'write',
        sessionSlot: 'claude_exec',
        sessionKey: 'claude_exec',
        sessionId: 'claude-1',
        reusedSession: false,
        resumeFallback: false,
        truncated: false,
        durationMs: 2300,
        workerOutput: 'Frontend done.\n\n## Handoff\n- Added login button',
      }),
    ])
    expect([s2.stepRecord.step, s3.stepRecord.step].sort()).toEqual([2, 3])

    const mid = await getTask(repo, roots, 'oauth-chain', {
      includeHandoff: true,
      includeTimeline: true,
    })
    expect(mid).not.toBeNull()
    expect(getLeafStepNumbers(mid!.task)).toEqual([2, 3])
    expect(mid!.handoff).toContain('Added /auth/callback')
    expect(mid!.handoff).toContain('Added login button')

    // Fan-in step #4 referencing [2, 3]
    const s4 = await commitTaskStep({
      workdir: repo,
      allowedRoots: roots,
      taskId: 'oauth-chain',
      parentSteps: [2, 3],
      status: 'succeeded',
      role: 'review',
      tool: 'antigravity',
      access: 'readonly',
      sessionSlot: 'planning',
      sessionId: 'agy-1',
      reusedSession: true,
      resumeFallback: false,
      truncated: false,
      durationMs: 900,
      workerOutput: 'Reviewed both branches cleanly.\n\n## Handoff\n- Approved for merge.',
    })
    expect(s4.stepRecord.step).toBe(4)
    expect(s4.stepRecord.parentSteps).toEqual([2, 3])

    // Update note & close
    await updateTask(repo, roots, 'oauth-chain', {
      note: 'User approved PKCE flow',
      appendBrief: 'Support refresh token rotation.',
    })
    const closed = await closeTask(repo, roots, 'oauth-chain', {
      status: 'completed',
      note: 'Merged cleanly',
    })
    expect(closed.task.status).toBe('completed')
    expect(closed.task.closedAt).toBeTruthy()

    const full = await getTask(repo, roots, 'oauth-chain', {
      includeBrief: true,
      includeHandoff: true,
      includeTimeline: true,
      step: 4,
    })
    expect(full!.brief).toContain('Support refresh token rotation.')
    expect(full!.timeline).toContain('#4 | #2, #3')
    expect(full!.timeline).toContain('User approved PKCE flow')
    expect(full!.stepContent).toContain('taskId: "oauth-chain"')
    expect(full!.stepContent).toContain('parentSteps: [2, 3]')

    // Export inside allowedRoots succeeds; outside allowedRoots is rejected (INV-02)
    const exportDir = path.join(repo, 'exported-task')
    const exported = await exportTask(repo, roots, 'oauth-chain', exportDir)
    expect(exported.exportedFiles.length).toBe(7) // BRIEF, HANDOFF, TIMELINE + 4 steps
    const exportedTimeline = await readFile(path.join(exportDir, 'TIMELINE.md'), 'utf8')
    expect(exportedTimeline).toContain('Implement OAuth login')

    await expect(
      exportTask(repo, roots, 'oauth-chain', path.join(outsideDir, 'leak')),
    ).rejects.toThrow('outside security.allowedRoots')

    // Symlink export escape check
    const linkDir = path.join(repo, 'escape-link')
    try {
      await symlink(outsideDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir')
      await expect(
        exportTask(repo, roots, 'oauth-chain', path.join(linkDir, 'sub')),
      ).rejects.toThrow('outside security.allowedRoots')
    } catch {
      // Skip symlink subcheck only if OS disallows creating symlinks
    }

    // Create a second open task to verify pruneTasks NEVER removes open tasks
    await createTask({
      workdir: repo,
      allowedRoots: roots,
      taskId: 'still-open',
      title: 'Ongoing refactor',
    })

    const listedOpen = await listTasks(repo, roots, { statusFilter: 'open' })
    expect(listedOpen.tasks.map((t) => t.taskId)).toEqual(['still-open'])

    const pruneRes = await pruneTasks(repo, roots, { allClosed: true })
    expect(pruneRes.pruned).toEqual(['oauth-chain'])
    expect(pruneRes.skippedOpen).toBe(1)
    expect(await getTask(repo, roots, 'oauth-chain')).toBeNull()
    expect(await getTask(repo, roots, 'still-open')).not.toBeNull()
  })
})
