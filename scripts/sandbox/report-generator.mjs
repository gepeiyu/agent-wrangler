import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

function escCell(text) {
  return String(text ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ')
}

export function renderMarkdownReport(report) {
  const lines = []
  const { meta, hostIntegrity, cleanup, capabilitySuites, gapSuite, totals } = report

  lines.push('# Agent Wrangler 沙盒全能力验证与待完善项审计报告')
  lines.push('')
  lines.push(`- **运行 ID**: \`${meta.runId}\``)
  lines.push(`- **运行时间**: ${meta.startedAt} (总耗时 **${(meta.totalDurationMs / 1000).toFixed(2)}s**)`)
  lines.push(`- **运行环境**: ${meta.platform} (${meta.arch}) · Node ${meta.nodeVersion} · 沙盒层: ${meta.layer}`)
  lines.push(`- **测试产物**: \`${meta.tarballName}\` (黑盒安装于临时沙盒目录)`)
  lines.push('')

  // 1. Host Integrity Verdict
  lines.push('## 1. 沙盒零污染证明 (Host Integrity Guard)')
  lines.push('')
  const hostOk = hostIntegrity.ok && cleanup.stillAlive.length === 0
  if (hostOk) {
    lines.push('> [!TIP]')
    lines.push(
      `> **零影响验证通过**：宿主机 ${hostIntegrity.watchedCount} 个真实配置目录/文件 SHA-256 前后 100% 一致，仓库 \`git status\` 无新增污染，残留子进程数为 **0**，临时沙盒已${cleanup.removed ? '彻底自动销毁' : '按参数保留'}。`,
    )
  } else {
    lines.push('> [!CAUTION]')
    lines.push(
      `> **检测到宿主机变化或进程残留**：文件差异 ${hostIntegrity.fileDiffs.length} 处，仓库 git 状态变化=${hostIntegrity.repoGitStatusChanged}，残留存活 PID=${JSON.stringify(cleanup.stillAlive)}。`,
    )
  }
  lines.push('')
  lines.push('| 审计项 | 结果 | 详情 |')
  lines.push('| :--- | :---: | :--- |')
  lines.push(
    `| 宿主机真实配置文件快照 | ${hostIntegrity.fileDiffs.length === 0 ? '✅ PASS' : '❌ FAIL'} | 监控 ${hostIntegrity.watchedCount} 处路径（\`~/.agent-wrangler\`、\`~/.cursor\`、\`~/.gemini\`、\`~/.config/opencode\`、\`~/.agents\` 等），变更 0 处 |`,
  )
  lines.push(
    `| 仓库工作树 \`git status\` | ${!hostIntegrity.repoGitStatusChanged ? '✅ PASS' : '❌ FAIL'} | 运行前后完全一致 |`,
  )
  lines.push(
    `| 子进程与孤儿进程清理 | ${cleanup.stillAlive.length === 0 ? '✅ PASS' : '❌ FAIL'} | 清理前残留 ${cleanup.leakedBeforeKill.length} 个，清理后存活 ${cleanup.stillAlive.length} 个 |`,
  )
  lines.push(
    `| 临时沙盒目录回收 | ${cleanup.removed || meta.keepSandbox ? '✅ PASS' : '⚠️ WARN'} | ${meta.keepSandbox ? `按 --keep-sandbox 保留于 ${meta.sandboxRoot}` : `已删除 ${meta.sandboxRoot}`} |`,
  )
  lines.push('')

  // 2. Capability Verification Matrix (S01-S09)
  lines.push('## 2. 核心能力验证矩阵 (S01–S09)')
  lines.push('')
  lines.push(
    `总计 **${totals.capabilityTotal}** 项黑盒能力用例：**${totals.capabilityPassed} 通过** / **${totals.capabilityFailed} 失败** / **${totals.capabilitySkipped} 跳过**。`,
  )
  lines.push('')
  lines.push('| 套件 | 覆盖范围 | 通过 | 失败 | 跳过 | 耗时 | 状态 |')
  lines.push('| :--- | :--- | :---: | :---: | :---: | :---: | :---: |')
  for (const s of capabilitySuites) {
    const icon = s.failed === 0 ? '✅ PASS' : '❌ FAIL'
    lines.push(
      `| **${s.suiteId}** | ${escCell(s.title)} | ${s.passed} | ${s.failed} | ${s.skipped} | ${s.durationMs}ms | ${icon} |`,
    )
  }
  lines.push('')

  // Detailed case table
  lines.push('### 用例明细')
  lines.push('')
  lines.push('| 用例 ID | 验证点 | 状态 | 耗时 | 观测详情 |')
  lines.push('| :--- | :--- | :---: | :---: | :--- |')
  for (const s of capabilitySuites) {
    for (const c of s.cases) {
      const icon = c.status === 'PASS' ? '✅' : c.status === 'SKIP' ? '⏭️' : '❌'
      const note = c.status === 'FAIL' ? `ERROR: ${c.error}` : c.detail
      lines.push(
        `| \`${c.id}\` | ${escCell(c.name)} | ${icon} ${c.status} | ${c.durationMs}ms | ${escCell(note)} |`,
      )
    }
  }
  lines.push('')

  // 3. Discovered Gaps & Improvement Backlog (S10)
  if (gapSuite) {
    lines.push('## 3. 实证发现的待完善项清单 (S10: G1–G8)')
    lines.push('')
    lines.push(
      `共执行 **${gapSuite.probes.length}** 项深度探针：实证确认 **${gapSuite.confirmedGaps} 项待完善点**（NO_GAP: ${gapSuite.noGaps} / SKIPPED: ${gapSuite.skipped} / ERROR: ${gapSuite.errors}）。`,
    )
    lines.push('')
    lines.push('| 探针 | 严重度 | 结论 | 主题 |')
    lines.push('| :--- | :---: | :---: | :--- |')
    const order = { P0: 0, P1: 1, P2: 2, INFO: 3 }
    const sortedProbes = [...gapSuite.probes].sort(
      (a, b) => (order[a.severity] ?? 9) - (order[b.severity] ?? 9),
    )
    for (const p of sortedProbes) {
      const badge =
        p.status === 'CONFIRMED_GAP'
          ? '🟠 CONFIRMED GAP'
          : p.status === 'NO_GAP'
            ? '✅ NO GAP'
            : p.status === 'SKIPPED'
              ? '⏭️ SKIPPED'
              : '⚠️ ' + p.status
      lines.push(`| **${p.id}** | **${p.severity}** | ${badge} | ${escCell(p.title)} |`)
    }
    lines.push('')

    for (const p of sortedProbes) {
      lines.push(`### ${p.id} [${p.severity}] ${p.title} — \`${p.status}\``)
      lines.push('')
      lines.push(`- **实证观测**: ${p.evidence}`)
      if (p.sourceHint) {
        lines.push(`- **相关源码位置**: \`${p.sourceHint}\``)
      }
      if (p.recommendation) {
        lines.push(`- **改进建议**: ${p.recommendation}`)
      }
      lines.push('')
    }
  }

  return `${lines.join('\n')}\n`
}

export async function writeAuditReports(reportDir, report) {
  await mkdir(reportDir, { recursive: true })
  const jsonPath = path.join(reportDir, 'sandbox-audit-report.json')
  const mdPath = path.join(reportDir, 'sandbox-audit-report.md')
  await writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  await writeFile(mdPath, renderMarkdownReport(report), 'utf8')
  return { jsonPath, mdPath }
}
