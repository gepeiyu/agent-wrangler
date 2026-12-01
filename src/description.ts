import type {
  DescriptionLintHint,
  PluginConfig,
  RawPluginConfig,
  WrangleOutput,
} from './types.js'

const NL = '\n'

export function buildWrangleDescription(config: Pick<PluginConfig, 'tools' | 'roles'>): string {
  const toolsByName = new Map(config.tools.map((t) => [t.name, t]))
  const roleList = config.roles
    .map((r) => {
      const toolDesc = toolsByName.get(r.tool)?.description ?? '未填写工具描述'
      const accessLabel = r.access === 'write' ? '可写' : '只读'
      return `- ${r.name}（${r.tool}：${toolDesc}，${accessLabel}）：${r.description}`
    })
    .join(NL)

  return [
    '将规划、编码执行、审查、针对性整改或跨模型交叉复核等任务按需委派给本机已配置的外部编码 CLI Agent（如 Antigravity、Codex、Claude Code、Cursor、Qoder 或自定义 CLI）。',
    '',
    '【使用前必须判断】',
    '1. 简单改动（改配置、修明显 bug、回答概念问题）由当前主代理自行完成，不要过度调用本工具。',
    '2. 仅在任务契合下方某个已配置角色的「适用」场景，或用户明确要求委派给外部 Agent 时才调用；若主代理自身与目标工具相同，除非需隔离上下文或特定只读模式，否则避免无意义自调用。',
    '3. 阶段组合按需选择：可写角色改完代码后由主代理自行检查 git diff 并运行测试；若发现问题优先调同槽位整改角色（如 rework）复用原执行会话。',
    '4. 只读角色不会修改文件；需要改代码请选择可写角色。',
    '',
    '【可用角色】',
    roleList,
    '',
    '【会话行为】',
    '槽位已有会话且工具、权限匹配时默认恢复；恢复失败会自动新建并在返回中标注。传 resetSession=true 可强制新建。',
    '外部 Agent 看不到当前对话历史，prompt 必须自包含，且严禁在 prompt 中拼接密钥或敏感凭证。workdir 必须位于配置允许的根目录内。',
  ].join(NL)
}

export function lintDescriptions(raw: Pick<RawPluginConfig, 'tools' | 'roles'>): DescriptionLintHint[] {
  const hints: DescriptionLintHint[] = []
  for (let i = 0; i < raw.tools.length; i++) {
    const tool = raw.tools[i]!
    const desc = (tool.description ?? '').trim()
    if (!desc) {
      hints.push({
        path: `tools[${i}].description`,
        level: 'warning',
        message: `工具 "${tool.name || `#${i}`}" 缺少描述`,
      })
    } else if (desc.length > 200) {
      hints.push({
        path: `tools[${i}].description`,
        level: 'warning',
        message: `工具 "${tool.name}" 描述共 ${desc.length} 字（超过 200 字上限建议精简）`,
      })
    } else if (desc.length > 40) {
      hints.push({
        path: `tools[${i}].description`,
        level: 'info',
        message: `工具 "${tool.name}" 描述共 ${desc.length} 字（规范建议不超过 40 字）`,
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
        message: `角色 "${role.name || `#${i}`}" 缺少描述`,
      })
      continue
    }
    if (desc.length > 200) {
      hints.push({
        path: `roles[${i}].description`,
        level: 'warning',
        message: `角色 "${role.name}" 描述共 ${desc.length} 字（超过 200 字上限建议精简）`,
      })
    }
    const missingParts: string[] = []
    if (!/(适用|用于|when|use for)/i.test(desc)) missingParts.push('适用')
    if (!/(不适用|不要|勿用于|avoid|not for)/i.test(desc)) missingParts.push('不适用')
    if (!/(前置|前提|已有|require|before)/i.test(desc)) missingParts.push('前置')
    if (!/(产出|返回|输出|output|return)/i.test(desc)) missingParts.push('产出')
    if (missingParts.length > 0) {
      hints.push({
        path: `roles[${i}].description`,
        level: 'info',
        message: `角色 "${role.name}" 描述建议补充段落：${missingParts.join(' / ')}`,
      })
    }
  }

  return hints
}

export function formatHeader(v: WrangleOutput): string {
  const sid = v.sessionId || '(none)'
  return `[wrangle role=${v.role} tool=${v.tool} access=${v.access} slot=${v.sessionSlot} session=${sid} reused=${v.reusedSession} fallback=${v.resumeFallback} truncated=${v.truncated} durationMs=${v.durationMs}]`
}
