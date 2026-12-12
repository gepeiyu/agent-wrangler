import { execFile, spawn } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  LOCKS_DIR_NAME,
  SYNC_LEASE_PREFIX,
  SYNC_LEASE_SUFFIX,
  acquireFileLock,
  createSyncLease,
  getLockFilePath,
  isPidAlive,
  listActiveSyncLeases,
  withFileLock,
  withWorkdirSyncLease,
} from '../src/file-lock.js'
import { STATE_DIR_NAME, listSlots } from '../src/session-store.js'
import { ToolRunError } from '../src/types.js'

const execFileAsync = promisify(execFile)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')
const distFileLockUrl = pathToFileURL(path.join(repoRoot, 'dist', 'file-lock.js')).href
const distSessionStoreUrl = pathToFileURL(path.join(repoRoot, 'dist', 'session-store.js')).href

let tmpRoot: string

async function getGuaranteedDeadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', 'process.exit(0)'], {
    stdio: 'ignore',
    windowsHide: true,
  })
  const pid = child.pid!
  await new Promise<void>((resolve) => {
    child.once('close', () => resolve())
  })
  // Wait briefly on Windows for OS process handle cleanup
  for (let i = 0; i < 20; i++) {
    if (!isPidAlive(pid)) return pid
    await new Promise((r) => setTimeout(r, 25))
  }
  return pid
}

beforeAll(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'aw-flock-test-'))
})

afterAll(async () => {
  await rm(tmpRoot, { recursive: true, force: true })
})

describe('SPEC-003 Cross-Process File Locking (REQ-JOB-01 & Scenario JOB-D)', () => {
  it('enforces mutual exclusion across multiple OS child processes with zero lost updates', async () => {
    const stateDir = path.join(tmpRoot, 'contention-state', STATE_DIR_NAME)
    await mkdir(stateDir, { recursive: true })
    const counterPath = path.join(tmpRoot, 'contention-state', 'counter.txt')
    await writeFile(counterPath, '0', 'utf8')

    const workerScript = `
      import { readFile, writeFile } from 'node:fs/promises';
      import { withFileLock } from ${JSON.stringify(distFileLockUrl)};
      const [stateDir, counterPath, iterations] = process.argv.slice(2);
      for (let i = 0; i < Number(iterations); i++) {
        await withFileLock(stateDir, 'counter', { waitTimeoutMs: 15000, staleMs: 30000 }, async () => {
          const cur = Number((await readFile(counterPath, 'utf8')).trim());
          await new Promise((r) => setTimeout(r, 25));
          await writeFile(counterPath, String(cur + 1), 'utf8');
        });
      }
    `
    const scriptPath = path.join(tmpRoot, 'counter-worker.mjs')
    await writeFile(scriptPath, workerScript, 'utf8')

    const workerCount = 4
    const iterationsPerWorker = 3
    await Promise.all(
      Array.from({ length: workerCount }, () =>
        execFileAsync(
          process.execPath,
          [scriptPath, stateDir, counterPath, String(iterationsPerWorker)],
          { windowsHide: true, timeout: 20_000 },
        ),
      ),
    )

    const finalCount = Number((await readFile(counterPath, 'utf8')).trim())
    expect(finalCount).toBe(workerCount * iterationsPerWorker)

    const lockPath = getLockFilePath(stateDir, 'counter')
    await expect(access(lockPath)).rejects.toThrow()
  }, 25_000)

  it('Scenario JOB-D: 4 separate OS processes concurrently committing distinct slots preserve all 4 in sessions.json', async () => {
    const projDir = path.join(tmpRoot, 'sessions-integrity')
    await mkdir(projDir, { recursive: true })

    const workerScript = `
      import { commitSlot } from ${JSON.stringify(distSessionStoreUrl)};
      const [projDir, slotName, sessionId] = process.argv.slice(2);
      const now = new Date().toISOString();
      await commitSlot(projDir, slotName, {
        tool: 'codex-mock',
        access: 'write',
        sessionId,
        createdAt: now,
        lastUsedAt: now,
      }, [projDir]);
    `
    const scriptPath = path.join(tmpRoot, 'commit-slot-worker.mjs')
    await writeFile(scriptPath, workerScript, 'utf8')

    const slots = ['slot_alpha', 'slot_beta', 'slot_gamma', 'slot_delta']
    await Promise.all(
      slots.map((slot, idx) =>
        execFileAsync(process.execPath, [scriptPath, projDir, slot, `sess-${idx}-${slot}`], {
          windowsHide: true,
          timeout: 15_000,
        }),
      ),
    )

    const listed = await listSlots(projDir, [projDir])
    expect(listed.corruptedRecovered).toBe(false)
    for (let i = 0; i < slots.length; i++) {
      expect(listed.slots[slots[i]!]?.sessionId).toBe(`sess-${i}-${slots[i]!}`)
    }

    const rawSessions = JSON.parse(
      await readFile(path.join(projDir, STATE_DIR_NAME, 'sessions.json'), 'utf8'),
    ) as { version: number; slots: Record<string, { sessionId: string }> }
    expect(rawSessions.version).toBe(1)
    expect(Object.keys(rawSessions.slots).sort()).toEqual([...slots].sort())
  }, 20_000)

  it('reclaims stale lock left behind by a dead PID automatically', async () => {
    const stateDir = path.join(tmpRoot, 'stale-dead-pid', STATE_DIR_NAME)
    const deadPid = await getGuaranteedDeadPid()
    expect(isPidAlive(deadPid)).toBe(false)

    const lockPath = getLockFilePath(stateDir, 'dead-owner')
    await mkdir(path.dirname(lockPath), { recursive: true })
    await writeFile(
      lockPath,
      JSON.stringify({
        pid: deadPid,
        token: 'dead-owner-token',
        createdAt: new Date().toISOString(),
        key: 'dead-owner',
      }),
      'utf8',
    )

    const handle = await acquireFileLock(stateDir, 'dead-owner', {
      staleMs: null, // Pure dead-PID recovery
      waitTimeoutMs: 5_000,
    })
    try {
      const payload = JSON.parse(await readFile(lockPath, 'utf8')) as {
        pid: number
        token: string
        key: string
      }
      expect(payload.pid).toBe(process.pid)
      expect(payload.token).toBe(handle.token)
      expect(payload.token).not.toBe('dead-owner-token')
      expect(payload.key).toBe('dead-owner')
    } finally {
      await handle.release()
    }

    await expect(access(lockPath)).rejects.toThrow()
  })

  it('reclaims stale metadata lock when age exceeds staleMs even if PID is alive', async () => {
    const stateDir = path.join(tmpRoot, 'stale-age', STATE_DIR_NAME)
    const lockPath = getLockFilePath(stateDir, 'old-metadata')
    await mkdir(path.dirname(lockPath), { recursive: true })
    await writeFile(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        token: 'old-token',
        createdAt: new Date(Date.now() - 60_000).toISOString(),
        key: 'old-metadata',
      }),
      'utf8',
    )

    const res = await withFileLock(
      stateDir,
      'old-metadata',
      { staleMs: 50, waitTimeoutMs: 2_000 },
      async () => 'reclaimed',
    )
    expect(res).toBe('reclaimed')
    await expect(access(lockPath)).rejects.toThrow()
  })

  it('verifies owner token before unlinking so a slow holder never deletes another process lock', async () => {
    const stateDir = path.join(tmpRoot, 'owner-token', STATE_DIR_NAME)
    const handleA = await acquireFileLock(stateDir, 'shared-resource', { staleMs: 30_000 })

    // Simulate another process having reclaimed and overwritten the lock with its own token.
    const foreignPayload = {
      pid: process.pid,
      token: 'foreign-new-owner-token',
      createdAt: new Date().toISOString(),
      key: 'shared-resource',
    }
    await writeFile(handleA.lockPath, JSON.stringify(foreignPayload) + '\n', 'utf8')

    // Original holder releases -> MUST NOT delete foreign owner's lock file.
    await handleA.release()
    const remaining = JSON.parse(await readFile(handleA.lockPath, 'utf8')) as { token: string }
    expect(remaining.token).toBe('foreign-new-owner-token')

    // Cleanup foreign lock manually.
    await rm(handleA.lockPath, { force: true })
  })

  it('aborts immediately when AbortSignal fires while waiting and enforces waitTimeoutMs', async () => {
    const stateDir = path.join(tmpRoot, 'abort-wait', STATE_DIR_NAME)
    const holder = await acquireFileLock(stateDir, 'busy-key', { staleMs: null })

    try {
      // 1. Abort while waiting
      const ac = new AbortController()
      const t0 = Date.now()
      const timer = setTimeout(() => ac.abort(new Error('caller-abort')), 100)
      try {
        await acquireFileLock(stateDir, 'busy-key', {
          signal: ac.signal,
          staleMs: null,
          waitTimeoutMs: 10_000,
        })
        expect.unreachable('should have aborted')
      } catch (err) {
        expect(err).toBeInstanceOf(ToolRunError)
        expect((err as ToolRunError).kind).toBe('aborted')
        expect(Date.now() - t0).toBeLessThan(2000)
      } finally {
        clearTimeout(timer)
      }

      // 2. waitTimeoutMs expiration
      const t1 = Date.now()
      await expect(
        acquireFileLock(stateDir, 'busy-key', {
          staleMs: null,
          waitTimeoutMs: 120,
        }),
      ).rejects.toThrow(/Timed out/)
      expect(Date.now() - t1).toBeLessThan(2000)
    } finally {
      await holder.release()
    }
  })

  it('SPEC-006 REQ-HRD-04: reclaims dead-PID sync concurrency leases and aborts waiting sync lease without leaking files', async () => {
    const stateDir = path.join(tmpRoot, 'sync-lease-state', STATE_DIR_NAME)
    const locksDir = path.join(stateDir, LOCKS_DIR_NAME)
    await mkdir(locksDir, { recursive: true })

    // 1. Seed a stale lease owned by a guaranteed-dead PID
    const deadPid = await getGuaranteedDeadPid()
    const deadLeasePath = path.join(
      locksDir,
      `${SYNC_LEASE_PREFIX}${deadPid}-deadbeef${SYNC_LEASE_SUFFIX}`,
    )
    await writeFile(
      deadLeasePath,
      JSON.stringify({
        pid: deadPid,
        token: 'deadbeef',
        createdAt: new Date().toISOString(),
        role: 'execution',
      }),
      'utf8',
    )

    // listActiveSyncLeases reclaims the dead lease automatically
    const afterDead = await listActiveSyncLeases(stateDir)
    expect(afterDead).toEqual([])
    await expect(access(deadLeasePath)).rejects.toThrow()

    // 2. Hold an active lease (limit=1) and verify waiter aborts cleanly with zero lease leaks
    const holder = await createSyncLease(stateDir, 'planning')
    try {
      const active = await listActiveSyncLeases(stateDir)
      expect(active).toHaveLength(1)
      expect(active[0]?.token).toBe(holder.token)

      const ac = new AbortController()
      const timer = setTimeout(() => ac.abort(new Error('abort-waiter')), 120)
      try {
        await withWorkdirSyncLease(
          stateDir,
          1,
          { role: 'execution', signal: ac.signal },
          async () => 'should-not-run',
        )
        expect.unreachable('should abort while waiting for concurrency lease')
      } catch (err) {
        expect(err).toBeInstanceOf(ToolRunError)
        expect((err as ToolRunError).kind).toBe('aborted')
      } finally {
        clearTimeout(timer)
      }

      // Only holder's lease remains; waiter leaked nothing
      const activeAfterAbort = await listActiveSyncLeases(stateDir)
      expect(activeAfterAbort).toHaveLength(1)
      expect(activeAfterAbort[0]?.token).toBe(holder.token)
    } finally {
      await holder.release()
    }

    expect(await listActiveSyncLeases(stateDir)).toEqual([])
  })
})
