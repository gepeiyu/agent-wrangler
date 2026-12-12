import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { isPidAlive, killPidBestEffort } from '../sandbox-env.mjs'
import {
  buildMockToolsConfig,
  readJsonFile,
  readJsonlFile,
  writeJsonFile,
} from './harness-utils.mjs'

const execFileAsync = promisify(execFile)

function extractJobId(output) {
  const m = output.match(/job-\d{8}-\d{6}-[a-f0-9]+/i)
  return m ? m[0] : null
}

async function probeHostCliReadOnly(cmdName, args, timeoutMs = 15_000) {
  const t0 = Date.now()
  try {
    const res = await execFileAsync(cmdName, args, {
      windowsHide: true,
      shell: process.platform === 'win32',
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
    })
    return {
      ok: true,
      code: 0,
      durationMs: Date.now() - t0,
      stdout: res.stdout,
      stderr: res.stderr,
    }
  } catch (err) {
    return {
      ok: false,
      code: typeof err?.code === 'number' ? err.code : null,
      durationMs: Date.now() - t0,
      stdout: typeof err?.stdout === 'string' ? err.stdout : '',
      stderr: typeof err?.stderr === 'string' ? err.stderr : String(err?.message ?? err),
    }
  }
}

/**
 * S10: Capability Gap & Improvement Discovery Probes (G1 - G8).
 *
 * Unlike pass/fail regression suites, each probe actively tests a suspected
 * architectural, cross-platform, or UX gap and returns structured evidence
 * classifying it as CONFIRMED_GAP, WARN, or NO_GAP.
 */
export async function runS10GapProbes(sandbox, options = {}) {
  const probes = []

  async function runProbe(id, title, severity, fn) {
    const t0 = Date.now()
    try {
      const outcome = await fn()
      probes.push({
        id,
        title,
        severity: outcome.severity ?? severity,
        status: outcome.status, // 'CONFIRMED_GAP' | 'WARN' | 'NO_GAP' | 'SKIPPED'
        durationMs: Date.now() - t0,
        evidence: outcome.evidence,
        sourceHint: outcome.sourceHint ?? '',
        recommendation: outcome.recommendation ?? '',
      })
    } catch (err) {
      probes.push({
        id,
        title,
        severity,
        status: 'ERROR',
        durationMs: Date.now() - t0,
        evidence: err instanceof Error ? err.message : String(err),
        sourceHint: '',
        recommendation: 'Investigate probe runtime error.',
      })
    }
  }

  // ── G1: Failed / Timed-Out / Cancelled Run Report Persistence ──
  await runProbe(
    'G1',
    '失败 / 超时 / 取消运行的 Markdown 报告持久化缺口',
    'P1',
    async () => {
      const repoDir = await sandbox.initGitRepo(path.join(sandbox.workspacesDir, 's10-g1-repo'), {
        gitignore: '.agent-wrangler/\n',
      })
      const cfgPath = path.join(sandbox.root, 'configs', 's10-g1.json')
      await writeJsonFile(
        cfgPath,
        buildMockToolsConfig({
          allowedRoots: [sandbox.workspacesDir],
          defaults: { timeoutMs: 800 },
        }),
      )

      // Trigger sync failure (exit 2) + sync timeout
      await sandbox.runCli(
        ['run', '--role', 'execution', '--workdir', repoDir, '--prompt', 'Fail run', '--config', cfgPath],
        { env: { MOCK_FAIL_EXIT: '2' } },
      )
      await sandbox.runCli(
        ['run', '--role', 'planning', '--workdir', repoDir, '--prompt', 'Timeout run', '--config', cfgPath],
        { env: { MOCK_SLEEP_MS: '3000' } },
      )

      // Trigger async failure
      const aStart = await sandbox.runCli(
        [
          'run',
          '--role',
          'execution',
          '--workdir',
          repoDir,
          '--prompt',
          'Async fail run',
          '--async',
          '--config',
          cfgPath,
        ],
        { env: { MOCK_FAIL_EXIT: '2' } },
      )
      const jobId = extractJobId(aStart.stdout)
      if (jobId) {
        await sandbox.runCli([
          'jobs',
          'wait',
          jobId,
          '--workdir',
          repoDir,
          '--timeout-ms',
          '8000',
          '--config',
          cfgPath,
        ])
      }

      const reportsDir = path.join(repoDir, '.agent-wrangler', 'reports')
      const files = existsSync(reportsDir) ? await readdir(reportsDir) : []
      if (files.length === 0) {
        return {
          status: 'CONFIRMED_GAP',
          evidence:
            '触发了同步非零退出、同步超时、异步失败 3 次异常运行后，.agent-wrangler/reports/ 下生成报告数为 0。虽然 src/reports.ts 的 ReportStatus 已定义 failed/timed_out/cancelled，但实际失败路径未调用 persistWorkerReport。',
          sourceHint: 'src/wrangler.ts (executeWrangle), src/job-runner.ts (runDetachedJob catch), src/reports.ts',
          recommendation:
            '在 executeWrangle 与 runDetachedJob 的异常分支中持久化失败/超时/取消报告（记录截断前完整 stderr/stdout 与部分 worktree diff），并在错误信息及 JobRecord.reportPath 中返回路径，提升故障排障体验。',
        }
      }
      return {
        status: 'NO_GAP',
        evidence: `异常运行已生成 ${files.length} 份报告: ${files.join(', ')}`,
      }
    },
  )

  // ── G2: Cross-Process Sync + Async Concurrency Accounting ──
  await runProbe(
    'G2',
    '跨进程同步 run 与异步 --async 并发配额未统一计数',
    'P1',
    async () => {
      const repoDir = await sandbox.initGitRepo(path.join(sandbox.workspacesDir, 's10-g2-repo'), {
        gitignore: '.agent-wrangler/\n',
      })
      const cfgPath = path.join(sandbox.root, 'configs', 's10-g2.json')
      await writeJsonFile(
        cfgPath,
        buildMockToolsConfig({
          allowedRoots: [sandbox.workspacesDir],
          defaults: { maxConcurrentPerWorkdir: 1, timeoutMs: 10_000 },
        }),
      )

      // Process A: start a synchronous run on slot 'planning' lasting 2.5s
      const syncPromise = sandbox.runCli(
        [
          'run',
          '--role',
          'planning',
          '--workdir',
          repoDir,
          '--prompt',
          'Sync process A',
          '--config',
          cfgPath,
        ],
        { env: { MOCK_SLEEP_MS: '2500' } },
      )

      // Wait briefly so Process A is actively executing
      await new Promise((r) => setTimeout(r, 500))

      // Process B (separate OS process): launch async job on different slot 'execution' while maxConcurrentPerWorkdir=1
      const asyncStart = await sandbox.runCli(
        [
          'run',
          '--role',
          'execution',
          '--workdir',
          repoDir,
          '--prompt',
          'Async process B',
          '--async',
          '--config',
          cfgPath,
        ],
        { env: { MOCK_SLEEP_MS: '300' } },
      )

      await syncPromise
      const jobId = extractJobId(asyncStart.stdout)
      if (jobId) {
        await sandbox.runCli([
          'jobs',
          'wait',
          jobId,
          '--workdir',
          repoDir,
          '--timeout-ms',
          '8000',
          '--config',
          cfgPath,
        ])
      }

      if (asyncStart.code === 0) {
        return {
          status: 'CONFIRMED_GAP',
          evidence: `maxConcurrentPerWorkdir=1 时，进程 A 正在运行同步任务期间，独立进程 B 发起的 run --async 仍成功启动 (${jobId})。原因：同步任务仅使用进程内内存信号量 (getInProcessActiveCount)，跨进程不可见；且同步执行也不检查 .agent-wrangler/jobs/ 活跃异步任务数。`,
          sourceHint: 'src/session-store.ts (withWorkdirSemaphore / getInProcessActiveCount), src/job-runner.ts (startJob)',
          recommendation:
            '如需跨多宿主/CLI 进程严格执行 maxConcurrentPerWorkdir，可在 .agent-wrangler/locks/ 下引入带 PID 探活的文件计数租约（active-sync-<pid>-<id>.lease），使同步与异步共享同一跨进程并发上限。',
        }
      }
      return {
        status: 'NO_GAP',
        evidence: `进程 B 被正确拦截: ${asyncStart.stderr.trim()}`,
      }
    },
  )

  // ── G3: Built-in codex Preset Resume accessArgs Missing ──
  await runProbe(
    'G3',
    '内置 codex 预设的 resumeTemplate 缺少 {{accessArgs}}',
    'P1',
    async () => {
      const repoDir = await sandbox.initGitRepo(path.join(sandbox.workspacesDir, 's10-g3-repo'), {
        gitignore: '.agent-wrangler/\n',
      })
      const cfgPath = path.join(sandbox.root, 'configs', 's10-g3-codex.json')
      const traceFile = path.join(sandbox.tracesDir, 's10-g3-codex.jsonl')

      const initRes = await sandbox.runCli([
        'init',
        '--yes',
        '--root',
        sandbox.workspacesDir,
        '--presets',
        'codex',
        '--write-policy',
        'safe',
        '--config',
        cfgPath,
      ])
      if (initRes.code !== 0) {
        throw new Error(`init codex failed: ${initRes.stderr}`)
      }

      // Turn 1 (create) & Turn 2 (resume via rework)
      const r1 = await sandbox.runCli(
        ['run', '--role', 'execution', '--workdir', repoDir, '--prompt', 'Turn 1', '--config', cfgPath],
        { env: { MOCK_TRACE_FILE: traceFile } },
      )
      const r2 = await sandbox.runCli(
        ['run', '--role', 'rework', '--workdir', repoDir, '--prompt', 'Turn 2', '--config', cfgPath],
        { env: { MOCK_TRACE_FILE: traceFile } },
      )
      if (r1.code !== 0 || r2.code !== 0) {
        throw new Error(`codex turns failed: ${r1.stderr} ${r2.stderr}`)
      }

      const starts = (await readJsonlFile(traceFile)).filter((e) => e.event === 'start')
      const turn1Argv = starts[0]?.argv ?? []
      const turn2Argv = starts[1]?.argv ?? []
      const hasPolicyOnTurn1 = turn1Argv.includes('--full-auto')
      const hasPolicyOnTurn2 = turn2Argv.includes('--full-auto')

      if (hasPolicyOnTurn1 && !hasPolicyOnTurn2) {
        return {
          status: 'CONFIRMED_GAP',
          evidence: `Codex safe 策略下，首轮 argv 包含 "--full-auto" (${JSON.stringify(turn1Argv)})，但 resume 轮次完全丢失策略参数 (${JSON.stringify(turn2Argv)})；若通过 codex 配置 readonly 角色，resume 时同样不会传 "--sandbox read-only"。`,
          sourceHint: 'src/presets.ts (TOOL_PRESETS.codex.resumeTemplate)',
          recommendation:
            '核实目标版本 `codex exec resume` 支持的审批/沙盒参数（如 `--full-auto` / `--dangerously-bypass-approvals-and-sandbox` / `-s read-only`），在 resumeTemplate 中补齐 {{accessArgs}} 或在配置校验/文档中显式提示限制。',
        }
      }
      return {
        status: 'NO_GAP',
        evidence: `Turn 1 argv=${JSON.stringify(turn1Argv)}, Turn 2 argv=${JSON.stringify(turn2Argv)}`,
      }
    },
  )

  // ── G4: MCP Hot-Reload Same-mtimeMs Cache Blind Spot ──
  await runProbe(
    'G4',
    'MCP 热重载仅依赖 mtimeMs 存在同时间戳漏刷风险',
    'P2',
    async () => {
      const cfgPath = path.join(sandbox.root, 'configs', 's10-g4.json')
      const baseCfg = buildMockToolsConfig({ allowedRoots: [sandbox.workspacesDir] })
      await writeJsonFile(cfgPath, baseCfg)

      const sdkClientUrl = pathToFileURL(
        path.join(
          sandbox.installed.installDir,
          'node_modules',
          '@modelcontextprotocol',
          'sdk',
          'dist',
          'esm',
          'client',
          'index.js',
        ),
      ).href
      const sdkStdioUrl = pathToFileURL(
        path.join(
          sandbox.installed.installDir,
          'node_modules',
          '@modelcontextprotocol',
          'sdk',
          'dist',
          'esm',
          'client',
          'stdio.js',
        ),
      ).href
      const { Client } = await import(sdkClientUrl)
      const { StdioClientTransport } = await import(sdkStdioUrl)

      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [sandbox.installed.mcpEntry],
        env: { ...sandbox.baseEnv, AGENT_WRANGLER_CONFIG: cfgPath },
        cwd: sandbox.workspacesDir,
        stderr: 'pipe',
      })
      const client = new Client({ name: 'g4-client', version: '1.0.0' })
      await client.connect(transport)
      try {
        const fixedTime = new Date(Date.now() - 5_000)
        await utimes(cfgPath, fixedTime, fixedTime)
        await client.listTools()

        // Mutate config content (add a role) while preserving exact same mtime (simulating same-tick edit / coarse FS mtime)
        const mutated = structuredClone(baseCfg)
        mutated.roles.push({
          name: 'same_tick_role',
          tool: 'mock_json',
          sessionSlot: 'same_tick_slot',
          access: 'readonly',
          description: 'Use for: same mtime tick probe',
        })
        await writeJsonFile(cfgPath, mutated)
        await utimes(cfgPath, fixedTime, fixedTime)

        const tAfter = await client.listTools()
        const rolesAfter =
          tAfter.tools.find((t) => t.name === 'wrangle_agent')?.inputSchema?.properties?.role?.enum ??
          []

        if (!rolesAfter.includes('same_tick_role')) {
          return {
            status: 'CONFIRMED_GAP',
            evidence:
              '当 config.json 内容与文件大小均发生变化但 mtimeMs 落入同一文件系统时间戳刻度时，MCP Server 命中缓存返回了旧角色列表（缺少 same_tick_role）。',
            sourceHint: 'src/mcp.ts (getFreshConfig cache key) & src/config.ts (getConfigMtimeMs)',
            recommendation:
              '将缓存键由单一 `mtimeMs` 升级为 `mtimeMs + size + ino`（或直接校验短内容指纹），彻底消除快速连续 CLI 编辑或粗粒度文件系统下的热重载漏刷。',
          }
        }
        return { status: 'NO_GAP', evidence: '同 mtimeMs 修改已正确热重载。' }
      } finally {
        await client.close().catch(() => undefined)
      }
    },
  )

  // ── G5: Real Local CLI Read-Only Compatibility & PATH Auto-Detection UX Audit ──
  await runProbe(
    'G5',
    '本机可用 CLI (agy / opencode) 只读兼容性 + PATH 自动探测误纳不可用 CLI 体验审计',
    'P1',
    async () => {
      if (options.skipHostCliProbe) {
        return {
          status: 'SKIPPED',
          severity: 'INFO',
          evidence: '已通过 --skip-host-cli-probe 跳过本机只读 CLI 检查。',
        }
      }

      const findings = []
      let hasGap = false
      let probeTimeoutRisk = false

      // 1. Check agy & opencode read-only (--version & --help)
      const agyVer = await probeHostCliReadOnly('agy', ['--version'], 15_000)
      const agyHelp = await probeHostCliReadOnly('agy', ['--help'], 15_000)
      findings.push(
        `agy --version: ok=${agyVer.ok} (${agyVer.durationMs}ms) "${agyVer.stdout.trim().split(/\r?\n/)[0] || agyVer.stderr.trim().slice(0, 80)}"`,
      )
      if (agyVer.durationMs > 3_500) probeTimeoutRisk = true

      // Check expected TOOL_PRESETS.antigravity flags against `agy --help` (Go flag outputs to stderr)
      const agyHelpText = `${agyHelp.stdout}\n${agyHelp.stderr}`
      const expectedAgyFlags = [
        '-p',
        '--output-format',
        '--print-timeout',
        '--conversation',
        '--mode',
        '--dangerously-skip-permissions',
      ]
      const missingAgyFlags =
        agyHelpText.trim().length > 0
          ? expectedAgyFlags.filter((flag) => !agyHelpText.includes(flag))
          : ['(--help empty)']
      findings.push(
        missingAgyFlags.length === 0
          ? `agy --help: 全部 ${expectedAgyFlags.length} 个预设参数均完全匹配`
          : `agy --help 缺失/漂移参数: ${missingAgyFlags.join(', ')}`,
      )
      if (missingAgyFlags.length > 0) hasGap = true

      const ocVer = await probeHostCliReadOnly('opencode', ['--version'], 15_000)
      const ocRunHelp = await probeHostCliReadOnly('opencode', ['run', '--help'], 15_000)
      const ocRunText = `${ocRunHelp.stdout}\n${ocRunHelp.stderr}`
      const ocHasHeadlessRun = ocRunText.includes('--format') || ocRunText.includes('--session')
      findings.push(
        `opencode --version: ok=${ocVer.ok} (${ocVer.durationMs}ms) "${ocVer.stdout.trim().split(/\r?\n/)[0] || ocVer.stderr.trim().slice(0, 80)}"` +
          (ocHasHeadlessRun ? '（支持无头 opencode run）' : ''),
      )
      if (ocVer.durationMs > 3_500) probeTimeoutRisk = true

      // Check if `opencode` is supported as a worker preset and passes isolated roundtrip
      const pkgPresetsFile = path.join(sandbox.installed.pkgDir, 'dist', 'presets.js')
      const presetsContent = await readFile(pkgPresetsFile, 'utf8')
      const hasOpenCodeWorkerPreset = /opencode\s*:\s*\{/.test(presetsContent)
      findings.push(
        `opencode 作为 worker 预设: ${hasOpenCodeWorkerPreset ? '已内置' : '未内置（仅支持作为 Host，需手写 custom tools[]）'}`,
      )
      if (!hasOpenCodeWorkerPreset) {
        hasGap = true
      }

      // Check probe timeout headroom (PROBE_TIMEOUT_MS >= 10000 and configurable)
      const pkgProbeFile = path.join(sandbox.installed.pkgDir, 'dist', 'probe.js')
      const probeContent = await readFile(pkgProbeFile, 'utf8')
      const probeTimeoutMatch = probeContent.match(/PROBE_TIMEOUT_MS\s*=\s*([\d_]+)/)
      const configuredProbeTimeoutMs = probeTimeoutMatch
        ? Number(probeTimeoutMatch[1].replace(/_/g, ''))
        : 5000
      const hasConfigurableProbeTimeout =
        configuredProbeTimeoutMs >= 10_000 && probeContent.includes('AGENT_WRANGLER_PROBE_TIMEOUT_MS')
      findings.push(
        `PROBE_TIMEOUT_MS=${configuredProbeTimeoutMs}ms (${hasConfigurableProbeTimeout ? '已放宽且支持环境变量配置' : '偏紧或不可配置'})`,
      )
      if (!hasConfigurableProbeTimeout) {
        hasGap = true
      }
      if (agyVer.durationMs > configuredProbeTimeoutMs || ocVer.durationMs > configuredProbeTimeoutMs) {
        probeTimeoutRisk = true
        hasGap = true
        findings.push(
          `冷启动探针超时风险: agy=${agyVer.durationMs}ms, opencode=${ocVer.durationMs}ms 超出 ${configuredProbeTimeoutMs}ms`,
        )
      }

      // Verify sandboxed `init --yes` PATH auto-detection clarity note + `opencode` roundtrip & policy
      const g5CfgPath = path.join(sandbox.root, 'configs', 's10-g5-opencode.json')
      const initG5 = await sandbox.runCli([
        'init',
        '--yes',
        '--host',
        'agy',
        '--root',
        sandbox.workspacesDir,
        '--config',
        g5CfgPath,
      ])
      const hasPathHint = /binary presence only/i.test(initG5.stdout)
      findings.push(
        `init --yes PATH 探测登录态提示: ${hasPathHint ? '已明确提示' : '缺失'}`,
      )
      if (!hasPathHint) {
        hasGap = true
      }

      const policyRes = await sandbox.runCli(['policy', 'opencode', 'safe', '--config', g5CfgPath])
      const roundtripRes = await sandbox.runCli(['test', 'opencode', '--config', g5CfgPath])
      const opencodeRoundtripOk = policyRes.code === 0 && roundtripRes.code === 0
      findings.push(
        `opencode policy safe + roundtrip 4步测试: ${opencodeRoundtripOk ? 'PASSED' : `FAILED (policy=${policyRes.code}, test=${roundtripRes.code})`}`,
      )
      if (!opencodeRoundtripOk) {
        hasGap = true
      }

      return {
        status: hasGap ? 'CONFIRMED_GAP' : 'NO_GAP',
        evidence: findings.join(' | '),
        sourceHint: 'src/presets.ts (detectInstalledPresets, TOOL_PRESETS), src/probe.ts (PROBE_TIMEOUT_MS = 5000)',
        recommendation:
          '1) 考虑内置 `opencode` 作为 worker 预设（`opencode run --format json`），让仅有 opencode + agy 的用户可双向编排；2) 在 `init`/`setup` 阶段对探测到的 CLI 增加快速健康/鉴权提示或允许 `wrangle_check` 区分“未安装 / 未登录 / 探针超时”，并将 `PROBE_TIMEOUT_MS` 设为可配置（或默认放宽至 10000ms 以兼容 Windows Node CLI 冷启动）。',
      }
    },
  )

  // ── G6: Unicode / Chinese Filename Handling in Git Porcelain (core.quotepath) ──
  await runProbe(
    'G6',
    'Git 默认 core.quotepath 下中文/Unicode 文件名解析与展示缺陷',
    'P1',
    async () => {
      const repoDir = await sandbox.initGitRepo(path.join(sandbox.workspacesDir, 's10-g6-unicode'), {
        gitignore: '.agent-wrangler/\n',
      })
      const cfgPath = path.join(sandbox.root, 'configs', 's10-g6.json')
      await writeJsonFile(
        cfgPath,
        buildMockToolsConfig({ allowedRoots: [sandbox.workspacesDir] }),
      )

      const cnFile = '测试报告.md'
      // Test readonly violation warning with a Chinese filename
      const roRes = await sandbox.runCli(
        [
          'run',
          '--role',
          'planning',
          '--workdir',
          repoDir,
          '--prompt',
          'Create Chinese filename in readonly mode',
          '--config',
          cfgPath,
        ],
        { env: { MOCK_WRITE_FILE: cnFile, MOCK_FORCE_WRITE: '1' } },
      )

      // Test worktree diff with Chinese filename
      const wtRes = await sandbox.runCli(
        [
          'run',
          '--role',
          'execution',
          '--workdir',
          repoDir,
          '--prompt',
          'Create Chinese file in worktree',
          '--isolation',
          'worktree',
          '--worktree',
          'cn-wt',
          '--config',
          cfgPath,
        ],
        { env: { MOCK_WRITE_FILE: cnFile, MOCK_WRITE_CONTENT: '你好世界\n' } },
      )
      const diffRes = await sandbox.runCli([
        'worktree',
        'diff',
        'cn-wt',
        '--workdir',
        repoDir,
        '--config',
        cfgPath,
      ])

      const hasOctalEscaping =
        /\\[0-7]{3}/.test(roRes.stdout) || /\\[0-7]{3}/.test(diffRes.stdout)
      const showsReadableChinese =
        roRes.stdout.includes(cnFile) && diffRes.stdout.includes(cnFile)

      if (hasOctalEscaping || !showsReadableChinese) {
        return {
          status: 'CONFIRMED_GAP',
          evidence: `创建中文文件 "${cnFile}" 后，Git 默认 core.quotepath=true 导致输出被八进制转义（含 \\346\\265...）。readonly 警告输出片段: "${roRes.stdout.split(/\r?\n/).find((l) => l.includes('Readonly role')) || '(none)'}"；worktree diff 是否包含原始中文文件名: ${diffRes.stdout.includes(cnFile)}。`,
          sourceHint: 'src/worktree.ts (runGit / getGitStatus / diffWorktree), src/run-tool.ts (captureGitStatusMap)',
          recommendation:
            '在内部调用 `git status` / `git diff` 时统一前置 `-c core.quotepath=false`（保持 `shell: false`），确保中文及非 ASCII 路径在 `readonlyViolations`、`diffStat` 与 `wrangle_worktree diff` 中可读且路径比对准确。',
        }
      }
      return {
        status: 'NO_GAP',
        evidence: `中文文件名 "${cnFile}" 在 readonly 告警与 worktree diff 中均正常显示。`,
      }
    },
  )

  // ── G7: Post-Crash Worktree Lock & Reports Directory Retention Lifecycle ──
  await runProbe(
    'G7',
    '崩溃后 Worktree 清理体验与 .agent-wrangler/reports/ 无限增长缺口',
    'P2',
    async () => {
      const repoDir = await sandbox.initGitRepo(path.join(sandbox.workspacesDir, 's10-g7-lifecycle'), {
        gitignore: '.agent-wrangler/\n',
      })
      const cfgPath = path.join(sandbox.root, 'configs', 's10-g7.json')
      await writeJsonFile(
        cfgPath,
        buildMockToolsConfig({ allowedRoots: [sandbox.workspacesDir] }),
      )

      // Start an async worktree job, wait until running, then forcibly kill wrapper + worker
      const start = await sandbox.runCli(
        [
          'run',
          '--role',
          'execution',
          '--workdir',
          repoDir,
          '--prompt',
          'Crash mid-worktree',
          '--isolation',
          'worktree',
          '--async',
          '--config',
          cfgPath,
        ],
        { env: { MOCK_SLEEP_MS: '10000' } },
      )
      const jobId = extractJobId(start.stdout)
      const jobJson = path.join(repoDir, '.agent-wrangler', 'jobs', `${jobId}.json`)
      let rec = null
      const deadline = Date.now() + 8_000
      while (Date.now() < deadline) {
        if (existsSync(jobJson)) {
          const cur = await readJsonFile(jobJson)
          if (cur.status === 'running' && cur.wrapperPid && cur.workerPid) {
            rec = cur
            break
          }
        }
        await new Promise((r) => setTimeout(r, 100))
      }
      if (rec) {
        killPidBestEffort(rec.workerPid)
        killPidBestEffort(rec.wrapperPid)
        await new Promise((r) => setTimeout(r, 300))
      }

      // Try cleaning up the crashed job's worktree
      const wtName = rec?.worktreeName
      let cleanupResult = null
      if (wtName) {
        cleanupResult = await sandbox.runCli([
          'worktree',
          'cleanup',
          wtName,
          '--workdir',
          repoDir,
          '--force',
          '--config',
          cfgPath,
        ])
      }

      // Check whether CLI has any `reports` prune / retention command
      const helpRes = await sandbox.runCli(['--help'])
      const hasReportsPrune = /reports\s+prune|reportRetention/i.test(helpRes.stdout)
      const cleanupFailed = cleanupResult && cleanupResult.code !== 0

      const notes = []
      if (cleanupFailed) {
        notes.push(`崩溃后 worktree cleanup ${wtName} 失败: ${cleanupResult.stderr.trim()}`)
      } else {
        notes.push(`崩溃后 worktree cleanup ${wtName || '(none)'} 成功回收死 PID 锁并清理`)
      }
      if (!hasReportsPrune) {
        notes.push(
          'CLI 与配置中仅有 `jobs prune` / `jobRetentionHours`，缺少 `.agent-wrangler/reports/` 清理命令或保留天数配置，高频使用会导致 reports 目录无限增长。',
        )
      }

      return {
        status: cleanupFailed || !hasReportsPrune ? 'CONFIRMED_GAP' : 'NO_GAP',
        severity: cleanupFailed ? 'P1' : 'P2',
        evidence: notes.join(' | '),
        sourceHint: 'src/cli.ts (help / jobs prune), src/reports.ts',
        recommendation:
          '增加 `agent-wrangler reports prune --older-than <hours>` 或在 `jobs prune` 中提供 `--include-reports` 选项（以及可选 `defaults.reportRetentionHours`），补齐状态目录磁盘生命周期闭环。',
      }
    },
  )

  // ── G8: Operational Observability & Windows Security Hygiene Audit ──
  await runProbe(
    'G8',
    '运维可观测性与 Windows 平台细节打磨项审计',
    'P2',
    async () => {
      const checks = []
      // 1. Check if `agent-wrangler --version` / `-V` top-level flag exists
      const verRes = await sandbox.runCli(['--version'])
      const hasCliVersionFlag = verRes.code === 0 && /\d+\.\d+\.\d+/.test(verRes.stdout)
      checks.push(
        hasCliVersionFlag
          ? `CLI --version 可用 (${verRes.stdout.trim()})`
          : `CLI 缺少顶层 --version/-V 参数（运行 agent-wrangler --version 返回退出码 ${verRes.code}: ${verRes.stderr.trim() || verRes.stdout.trim().slice(0, 60)}）`,
      )

      // 2. Check if `agent-wrangler check --json` exists for automation/scripts
      const cfgPath = path.join(sandbox.root, 'configs', 's10-g8.json')
      await writeJsonFile(
        cfgPath,
        buildMockToolsConfig({ allowedRoots: [sandbox.workspacesDir] }),
      )
      const checkJsonRes = await sandbox.runCli(['check', '--json', '--config', cfgPath])
      let checkOutputsJson = false
      try {
        JSON.parse(checkJsonRes.stdout)
        checkOutputsJson = true
      } catch {
        checkOutputsJson = false
      }
      checks.push(
        checkOutputsJson
          ? 'check --json 输出合法 JSON'
          : '`agent-wrangler check --json` 未输出 JSON（仅 `roles list --json` 支持 JSON 输出，自动化脚本难以解析 check/jobs/worktree 结果）',
      )

      // 3. Check `jobs list` / `worktree list` `--json` parity
      const repoDir = await sandbox.initGitRepo(path.join(sandbox.workspacesDir, 's10-g8-repo'), {
        gitignore: '.agent-wrangler/\n',
      })
      const wtJson = await sandbox.runCli(['worktree', 'list', '--json', '--workdir', repoDir, '--config', cfgPath])
      let wtOutputsJson = false
      try {
        JSON.parse(wtJson.stdout)
        wtOutputsJson = true
      } catch {
        wtOutputsJson = false
      }
      checks.push(wtOutputsJson ? 'worktree list --json 输出合法 JSON' : '`worktree list --json` 未输出 JSON')

      const hasAnyGap = !hasCliVersionFlag || !checkOutputsJson || !wtOutputsJson
      return {
        status: hasAnyGap ? 'CONFIRMED_GAP' : 'NO_GAP',
        evidence: checks.join(' | '),
        sourceHint: 'src/cli.ts (parseFlags / cmdCheck / cmdWorktree / cmdJobs)',
        recommendation:
          '补充 `agent-wrangler --version` / `-V` 顶层标志，并将 `--json` 输出支持扩展到 `check`、`jobs list/show`、`worktree list`，提升 CI 与自动化脚本可集成度。',
      }
    },
  )

  return {
    suiteId: 'S10',
    title: 'Capability Gap & Improvement Discovery Probes (G1-G8)',
    probes,
    confirmedGaps: probes.filter((p) => p.status === 'CONFIRMED_GAP').length,
    warnings: probes.filter((p) => p.status === 'WARN').length,
    noGaps: probes.filter((p) => p.status === 'NO_GAP').length,
    skipped: probes.filter((p) => p.status === 'SKIPPED').length,
    errors: probes.filter((p) => p.status === 'ERROR').length,
    durationMs: probes.reduce((sum, p) => sum + p.durationMs, 0),
  }
}
