#!/usr/bin/env node
/**
 * Layer 2: Ephemeral Docker Linux Container Sandbox Runner
 *
 * Runs the exact same black-box sandbox audit suite inside a hardened Linux container
 * (`--rm --network=none --cap-drop=ALL --security-opt=no-new-privileges`, non-root `tester`)
 * with POSIX PTY wizard verification, 0o600 permission checks, and -pid process-group kills.
 */
import { execFile, spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { REPO_ROOT } from './sandbox-env.mjs'

const execFileAsync = promisify(execFile)
const IMAGE_TAG = 'agent-wrangler-sandbox:local'

function runStreaming(cmd, args, cwd = REPO_ROOT) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      stdio: 'inherit',
      shell: false,
      windowsHide: true,
    })
    child.once('error', reject)
    child.once('close', (code) => resolve(code ?? 1))
  })
}

async function isDockerDaemonReady() {
  try {
    await execFileAsync('docker', ['info', '--format', '{{.ServerVersion}}'], {
      timeout: 5_000,
      windowsHide: true,
      shell: false,
    })
    return true
  } catch {
    return false
  }
}

async function main() {
  const rawArgs = process.argv.slice(2)
  let reportDir = path.join(os.tmpdir(), 'agent-wrangler-docker-sandbox-reports')
  for (let i = 0; i < rawArgs.length; i++) {
    if (rawArgs[i] === '--report-dir' && rawArgs[i + 1]) {
      reportDir = path.resolve(rawArgs[++i])
    }
  }

  const ready = await isDockerDaemonReady()
  if (!ready) {
    console.log(
      '[docker-sandbox] SKIPPED: Docker daemon is not running on this machine.',
    )
    console.log(
      '[docker-sandbox] Start Docker Desktop, then re-run: node scripts/sandbox/run-docker-sandbox.mjs --report-dir <dir>',
    )
    process.exit(0)
  }

  await mkdir(reportDir, { recursive: true })
  const stageDir = await mkdtemp(path.join(os.tmpdir(), 'aw-docker-stage-'))

  try {
    console.log('[docker-sandbox] Building hardened Linux sandbox image...')
    const buildCode = await runStreaming('docker', [
      'build',
      '-f',
      path.join(REPO_ROOT, 'scripts', 'sandbox', 'Dockerfile'),
      '-t',
      IMAGE_TAG,
      path.join(REPO_ROOT, 'scripts', 'sandbox'),
    ])
    if (buildCode !== 0) {
      process.exit(buildCode)
    }

    // Pack tarball on host into ephemeral stage dir, then mount read-only into container
    const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm'
    const packRes = await execFileAsync(
      npmCmd,
      ['pack', '--pack-destination', stageDir, '--json'],
      {
        cwd: REPO_ROOT,
        windowsHide: true,
        shell: process.platform === 'win32',
        timeout: 60_000,
      },
    )
    const parsed = JSON.parse(packRes.stdout)
    const tarballName = (Array.isArray(parsed) ? parsed[0] : parsed).filename

    console.log(`[docker-sandbox] Running --rm --network=none container against ${tarballName}...`)
    const dockerCode = await runStreaming('docker', [
      'run',
      '--rm',
      '--network=none',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      '-v',
      `${REPO_ROOT}:/mnt:ro`,
      '-v',
      `${stageDir}:/stage:ro`,
      '-v',
      `${reportDir}:/reports:rw`,
      IMAGE_TAG,
      '--tarball',
      `/stage/${tarballName}`,
      '--report-dir',
      '/reports',
      '--skip-host-cli-probe',
      '--layer',
      'Layer 2 (Docker Linux Container --network=none)',
    ])
    process.exit(dockerCode)
  } finally {
    await rm(stageDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
})
