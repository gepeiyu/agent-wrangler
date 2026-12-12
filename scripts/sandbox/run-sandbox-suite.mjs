#!/usr/bin/env node
/**
 * Agent Wrangler Black-Box Sandbox Audit Runner (Layer 1: Native Isolated Process Sandbox)
 *
 * Usage:
 *   node scripts/sandbox/run-sandbox-suite.mjs [options]
 *
 * Options:
 *   --only <S01,S08,S10>      Run only selected suites
 *   --report-dir <dir>        Write sandbox-audit-report.{md,json} into <dir>
 *   --keep-sandbox            Preserve ephemeral sandbox directory for inspection
 *   --skip-host-cli-probe     Skip G5 read-only local CLI compatibility audit (strict mock only)
 *   --tarball <path>          Use a pre-packed agent-wrangler-*.tgz instead of running npm pack
 *   --layer <label>           Report layer label (default: "Layer 1 (Windows/Native Isolated)")
 */
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { writeAuditReports } from './report-generator.mjs'
import {
  REPO_ROOT,
  captureHostSnapshot,
  createSandboxEnv,
  verifyHostUnchanged,
} from './sandbox-env.mjs'
import { CAPABILITY_SUITES, runS10GapProbes } from './suites/index.mjs'

function parseArgs(argv) {
  const opts = {
    only: null,
    reportDir: path.join(os.tmpdir(), 'agent-wrangler-sandbox-reports'),
    keepSandbox: false,
    skipHostCliProbe: false,
    tarballPath: undefined,
    layer:
      process.platform === 'win32'
        ? 'Layer 1 (Windows Native Isolated Sandbox)'
        : 'Layer 2 (Linux/POSIX Container Sandbox)',
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--only' && argv[i + 1]) {
      opts.only = new Set(
        argv[++i]
          .split(',')
          .map((s) => s.trim().toUpperCase())
          .filter(Boolean),
      )
    } else if (a === '--report-dir' && argv[i + 1]) {
      opts.reportDir = path.resolve(argv[++i])
    } else if (a === '--keep-sandbox') {
      opts.keepSandbox = true
    } else if (a === '--skip-host-cli-probe') {
      opts.skipHostCliProbe = true
    } else if (a === '--tarball' && argv[i + 1]) {
      opts.tarballPath = path.resolve(argv[++i])
    } else if (a === '--layer' && argv[i + 1]) {
      opts.layer = argv[++i]
    }
  }
  return opts
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const startedAt = new Date().toISOString()
  const t0 = Date.now()

  if (!opts.tarballPath && !existsSync(path.join(REPO_ROOT, 'dist', 'cli.js'))) {
    console.error('dist/cli.js not found. Please run `npm run build` first.')
    process.exit(1)
  }

  console.log(`[sandbox] Capturing Host Integrity Guard pre-run snapshot...`)
  const hostBefore = await captureHostSnapshot(REPO_ROOT)

  console.log(`[sandbox] Provisioning isolated sandbox environment (${opts.layer})...`)
  const sandbox = await createSandboxEnv({
    repoRoot: REPO_ROOT,
    tarballPath: opts.tarballPath,
  })
  console.log(`[sandbox] Sandbox root: ${sandbox.root}`)
  console.log(`[sandbox] Installed tarball: ${path.basename(sandbox.installed.tarballPath)}`)

  let cleanedUp = false
  let cleanupResult = { leakedBeforeKill: [], stillAlive: [], removed: false }
  const ensureCleanup = async () => {
    if (cleanedUp) return cleanupResult
    cleanedUp = true
    cleanupResult = await sandbox.cleanup({ keepSandbox: opts.keepSandbox })
    return cleanupResult
  }

  const onSignal = async (sig) => {
    console.error(`\n[sandbox] Received ${sig}; cleaning up sandbox...`)
    await ensureCleanup()
    process.exit(130)
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)

  const capabilitySuites = []
  let gapSuite = null

  try {
    for (const entry of CAPABILITY_SUITES) {
      if (opts.only && !opts.only.has(entry.id)) continue
      process.stdout.write(`[sandbox] Running ${entry.id}... `)
      const res = await entry.fn(sandbox)
      capabilitySuites.push(res)
      const icon = res.failed === 0 ? 'PASS' : 'FAIL'
      console.log(
        `${icon} (${res.passed}/${res.total} passed, ${res.skipped} skipped, ${res.durationMs}ms)`,
      )
      for (const c of res.cases) {
        if (c.status === 'FAIL') {
          console.error(`    [FAIL] ${c.id} ${c.name}: ${c.error}`)
        }
      }
    }

    if (!opts.only || opts.only.has('S10')) {
      process.stdout.write(`[sandbox] Running S10 (Gap & Improvement Probes G1-G8)... `)
      gapSuite = await runS10GapProbes(sandbox, {
        skipHostCliProbe: opts.skipHostCliProbe,
      })
      console.log(
        `DONE (${gapSuite.confirmedGaps} confirmed gaps, ${gapSuite.noGaps} no-gap, ${gapSuite.durationMs}ms)`,
      )
      for (const p of gapSuite.probes) {
        console.log(`    [${p.status}] ${p.id} (${p.severity}) ${p.title}`)
      }
    }
  } finally {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
    await ensureCleanup()
  }

  console.log(`[sandbox] Verifying Host Integrity Guard post-run snapshot...`)
  const hostAfter = await captureHostSnapshot(REPO_ROOT)
  const hostDiff = verifyHostUnchanged(hostBefore, hostAfter)

  const capabilityPassed = capabilitySuites.reduce((a, s) => a + s.passed, 0)
  const capabilityFailed = capabilitySuites.reduce((a, s) => a + s.failed, 0)
  const capabilitySkipped = capabilitySuites.reduce((a, s) => a + s.skipped, 0)
  const capabilityTotal = capabilitySuites.reduce((a, s) => a + s.total, 0)

  const report = {
    meta: {
      runId: sandbox.runId,
      startedAt,
      totalDurationMs: Date.now() - t0,
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      layer: opts.layer,
      sandboxRoot: sandbox.root,
      keepSandbox: opts.keepSandbox,
      tarballName: path.basename(sandbox.installed.tarballPath),
    },
    hostIntegrity: {
      ...hostDiff,
      watchedCount: Object.keys(hostBefore.files).length,
    },
    cleanup: cleanupResult,
    totals: {
      capabilityPassed,
      capabilityFailed,
      capabilitySkipped,
      capabilityTotal,
      confirmedGaps: gapSuite?.confirmedGaps ?? 0,
    },
    capabilitySuites,
    gapSuite,
  }

  const written = await writeAuditReports(opts.reportDir, report)
  console.log('')
  console.log('================ SANDBOX AUDIT SUMMARY ================')
  console.log(
    `Host Integrity:   ${hostDiff.ok && cleanupResult.stillAlive.length === 0 ? 'ZERO IMPACT VERIFIED' : 'VIOLATION DETECTED'}`,
  )
  console.log(
    `Capability Cases: ${capabilityPassed}/${capabilityTotal} passed (${capabilityFailed} failed, ${capabilitySkipped} skipped)`,
  )
  if (gapSuite) {
    console.log(
      `Gap Probes (S10): ${gapSuite.confirmedGaps} confirmed improvement areas / ${gapSuite.probes.length} probed`,
    )
  }
  console.log(`Markdown Report:  ${written.mdPath}`)
  console.log(`JSON Report:      ${written.jsonPath}`)
  console.log('=======================================================')

  if (!hostDiff.ok || cleanupResult.stillAlive.length > 0 || capabilityFailed > 0) {
    process.exitCode = 1
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack || err.message : String(err))
  process.exitCode = 1
})
