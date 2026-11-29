import { useCallback, useEffect, useMemo, useState } from 'react'
import type {
  Access,
  ProbeResult,
  RawPluginConfig,
  RoleConfig,
  RoundtripTestResult,
  ToolConfig,
  ValidationIssue,
  WranglerPreviewResponse,
  WranglerRpcStateResponse,
} from '../types.js'
import type { WranglerRpcClient } from './rpc-client.js'
import { ensureStylesInjected } from './styles.js'

export interface WranglerSettingsProps {
  rpc: WranglerRpcClient
  t: (key: string) => string
}

const SLOT_COLORS = ['#0969da', '#8250df', '#1a7f37', '#bf3989', '#bc4c00', '#0550ae']

const DANGEROUS_FLAG_RE =
  /^(--dangerously-skip-permissions|--dangerously-bypass-approvals-and-sandbox|--force|--yolo|--no-sandbox)$/i

function slotColor(slot: string): string {
  let hash = 0
  for (let i = 0; i < slot.length; i++) {
    hash = (hash * 31 + slot.charCodeAt(i)) | 0
  }
  return SLOT_COLORS[Math.abs(hash) % SLOT_COLORS.length]!
}

function linesToArray(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
}

function arrayToLines(arr?: string[]): string {
  return (arr ?? []).join('\n')
}

function computeSlotConflicts(roles: RoleConfig[]): Set<number> {
  const conflicts = new Set<number>()
  const firstBySlot = new Map<string, { idx: number; tool: string; access: Access }>()
  for (let i = 0; i < roles.length; i++) {
    const r = roles[i]!
    const slot = r.sessionSlot.trim()
    if (!slot) continue
    const prev = firstBySlot.get(slot)
    if (!prev) {
      firstBySlot.set(slot, { idx: i, tool: r.tool, access: r.access })
    } else if (prev.tool !== r.tool || prev.access !== r.access) {
      conflicts.add(prev.idx)
      conflicts.add(i)
    }
  }
  return conflicts
}

function collectDangerFlags(tools: ToolConfig[]): string[] {
  const found: string[] = []
  for (const tool of tools) {
    for (const flag of tool.accessArgs?.write ?? []) {
      if (DANGEROUS_FLAG_RE.test(flag)) {
        found.push(`${tool.name} (write): ${flag}`)
      }
    }
    for (const flag of [
      ...tool.createTemplate,
      ...tool.resumeTemplate,
      ...(tool.accessArgs?.readonly ?? []),
    ]) {
      if (DANGEROUS_FLAG_RE.test(flag)) {
        found.push(`${tool.name} (non-write!): ${flag}`)
      }
    }
  }
  return found
}

export function WranglerSettingsSection({ rpc, t }: WranglerSettingsProps) {
  ensureStylesInjected()

  const [loading, setLoading] = useState(true)
  const [loadErr, setLoadErr] = useState<string | null>(null)
  const [serverState, setServerState] = useState<WranglerRpcStateResponse | null>(null)
  const [draft, setDraft] = useState<RawPluginConfig | null>(null)
  const [dirty, setDirty] = useState(false)

  const [initRoot, setInitRoot] = useState('')
  const [newRoot, setNewRoot] = useState('')
  const [expandedTools, setExpandedTools] = useState<Record<number, boolean>>({})

  const [saving, setSaving] = useState(false)
  const [saveMessage, setSaveMessage] = useState<string | null>(null)
  const [saveIssues, setSaveIssues] = useState<ValidationIssue[]>([])
  const [saveError, setSaveError] = useState<string | null>(null)

  const [probeBusy, setProbeBusy] = useState<Record<number, boolean>>({})
  const [probeResults, setProbeResults] = useState<Record<number, ProbeResult>>({})
  const [testBusy, setTestBusy] = useState<Record<number, boolean>>({})
  const [testResults, setTestResults] = useState<Record<number, RoundtripTestResult>>({})

  const [previewState, setPreviewState] = useState<WranglerPreviewResponse | null>(null)

  const loadState = useCallback(async () => {
    setLoading(true)
    setLoadErr(null)
    try {
      const state = await rpc.getState()
      setServerState(state)
      setDraft(state.config ? structuredClone(state.config) : null)
      setDirty(false)
      setSaveIssues(state.issues)
      setSaveError(null)
      setSaveMessage(null)
      setPreviewState({
        valid: state.status === 'ready',
        issues: state.issues,
        warnings: state.warnings,
        descriptionPreview: state.descriptionPreview,
        descriptionHints: state.descriptionHints,
      })
    } catch (err) {
      setLoadErr(err instanceof Error ? err.message : t('loadError'))
    } finally {
      setLoading(false)
    }
  }, [rpc, t])

  useEffect(() => {
    void loadState()
  }, [loadState])

  const refreshPreview = useCallback(
    async (cfg: RawPluginConfig) => {
      try {
        const res = await rpc.preview(cfg)
        setPreviewState(res)
      } catch {
        // Ignore transient preview errors while typing.
      }
    },
    [rpc],
  )

  useEffect(() => {
    if (!draft) return
    const timer = setTimeout(() => {
      void refreshPreview(draft)
    }, 350)
    return () => clearTimeout(timer)
  }, [draft, refreshPreview])

  const updateDraft = useCallback((updater: (prev: RawPluginConfig) => RawPluginConfig) => {
    setDraft((prev) => {
      if (!prev) return prev
      const next = updater(structuredClone(prev))
      return next
    })
    setDirty(true)
    setSaveMessage(null)
  }, [])

  const handleInitPresets = () => {
    if (!serverState) return
    const root = initRoot.trim() || (serverState.platform === 'win32' ? 'C:\\git' : '/tmp')
    const starterTools = ['antigravity', 'codex', 'claude']
      .map((k) => serverState.presets[k])
      .filter((x): x is ToolConfig => !!x)
      .map((x) => structuredClone(x))
    const starterRoles = serverState.defaultRoles.map((r) => structuredClone(r))
    setDraft({
      $schema: './config.schema.json',
      tools: starterTools,
      roles: starterRoles,
      defaults: {
        resume: true,
        timeoutMs: 1_800_000,
        maxOutputChars: 20_000,
        maxConcurrentPerWorkdir: 4,
      },
      security: { allowedRoots: [root] },
    })
    setDirty(true)
    setSaveMessage(null)
  }

  const handleSave = async () => {
    if (!draft) return
    setSaving(true)
    setSaveError(null)
    setSaveIssues([])
    setSaveMessage(null)
    try {
      const updated = await rpc.saveConfig(draft)
      setServerState(updated)
      setDraft(updated.config ? structuredClone(updated.config) : null)
      setDirty(false)
      setSaveMessage(t('savedOk'))
      setPreviewState({
        valid: true,
        issues: [],
        warnings: updated.warnings,
        descriptionPreview: updated.descriptionPreview,
        descriptionHints: updated.descriptionHints,
      })
    } catch (err) {
      const e = err as Error & { details?: { issues?: ValidationIssue[] } }
      if (Array.isArray(e.details?.issues) && e.details.issues.length > 0) {
        setSaveIssues(e.details.issues)
      } else {
        setSaveError(e.message)
      }
    } finally {
      setSaving(false)
    }
  }

  const handleDiscard = () => {
    if (!serverState) return
    setDraft(serverState.config ? structuredClone(serverState.config) : null)
    setDirty(false)
    setSaveIssues(serverState.issues)
    setSaveError(null)
    setSaveMessage(null)
  }

  const handleAddPreset = (presetKey: string) => {
    const preset = serverState?.presets[presetKey]
    if (!preset) return
    updateDraft((prev) => {
      const copy = structuredClone(preset)
      const existingNames = new Set(prev.tools.map((x) => x.name))
      if (existingNames.has(copy.name)) {
        let n = 2
        while (existingNames.has(`${copy.name}-${n}`)) n++
        copy.name = `${copy.name}-${n}`
      }
      prev.tools.push(copy)
      return prev
    })
  }

  const handleAddCustomTool = () => {
    updateDraft((prev) => {
      prev.tools.push({
        name: `custom-${prev.tools.length + 1}`,
        description: '自定义本地 CLI Agent',
        command: '',
        promptVia: 'argv',
        createTemplate: ['{{accessArgs}}', '{{prompt}}'],
        resumeTemplate: ['{{accessArgs}}', '--resume', '{{sessionId}}', '{{prompt}}'],
        accessArgs: { readonly: [], write: [] },
        result: { from: 'stdout' },
        sessionIdPath: 'session_id',
      })
      return prev
    })
  }

  const handleProbeTool = async (idx: number, tool: ToolConfig) => {
    setProbeBusy((prev) => ({ ...prev, [idx]: true }))
    try {
      const res = await rpc.probeTool(tool)
      setProbeResults((prev) => ({ ...prev, [idx]: res }))
    } catch (err) {
      setProbeResults((prev) => ({
        ...prev,
        [idx]: {
          ok: false,
          command: tool.command,
          error: err instanceof Error ? err.message : String(err),
          durationMs: 0,
        },
      }))
    } finally {
      setProbeBusy((prev) => ({ ...prev, [idx]: false }))
    }
  }

  const handleTestTool = async (idx: number, tool: ToolConfig) => {
    setTestBusy((prev) => ({ ...prev, [idx]: true }))
    try {
      const res = await rpc.testTool(tool)
      setTestResults((prev) => ({ ...prev, [idx]: res }))
    } catch (err) {
      setTestResults((prev) => ({
        ...prev,
        [idx]: {
          ok: false,
          toolName: tool.name,
          accessUsed: 'readonly',
          steps: [
            {
              name: 'create',
              ok: false,
              detail: err instanceof Error ? err.message : String(err),
              durationMs: 0,
            },
          ],
          totalDurationMs: 0,
        },
      }))
    } finally {
      setTestBusy((prev) => ({ ...prev, [idx]: false }))
    }
  }

  const slotConflicts = useMemo(() => (draft ? computeSlotConflicts(draft.roles) : new Set<number>()), [draft])
  const dangerFlags = useMemo(() => (draft ? collectDangerFlags(draft.tools) : []), [draft])

  if (loading) {
    return (
      <div className="daw-root">
        <p>{t('loading')}</p>
      </div>
    )
  }

  if (loadErr || !serverState) {
    return (
      <div className="daw-root">
        <div className="daw-alert" data-tone="err">
          <strong>{t('loadError')}</strong>
          {loadErr ? <p>{loadErr}</p> : null}
          <button type="button" className="daw-btn" onClick={() => void loadState()}>
            {t('retry')}
          </button>
        </div>
      </div>
    )
  }

  const statusTone =
    serverState.status === 'ready' ? 'ok' : serverState.status === 'unconfigured' ? 'warn' : 'err'
  const statusLabel =
    serverState.status === 'ready'
      ? t('statusReady')
      : serverState.status === 'unconfigured'
        ? t('statusUnconfigured')
        : t('statusInvalid')

  const displayedIssues = saveIssues.length > 0 ? saveIssues : (previewState?.issues ?? [])

  return (
    <div className="daw-root">
      <div className="daw-header">
        <div>
          <h2 className="daw-title">{t('title')}</h2>
          <p className="daw-subtitle">{t('subtitle')}</p>
        </div>
        {draft ? (
          <div className="daw-actions">
            {dirty ? (
              <span className="daw-badge" data-tone="warn">
                {t('unsavedChanges')}
              </span>
            ) : null}
            <button
              type="button"
              className="daw-btn"
              disabled={!dirty || saving}
              onClick={handleDiscard}
            >
              {t('discard')}
            </button>
            <button
              type="button"
              className="daw-btn daw-btn-primary"
              disabled={saving}
              onClick={() => void handleSave()}
            >
              {saving ? t('saving') : t('save')}
            </button>
          </div>
        ) : null}
      </div>

      <div className="daw-meta-row">
        <span className="daw-badge" data-tone={statusTone}>
          {statusLabel}
        </span>
        <span>
          {t('configPath')}: <code className="daw-code">{serverState.configPath}</code>
        </span>
      </div>

      {saveMessage ? (
        <div className="daw-alert" data-tone="ok">
          {saveMessage}
        </div>
      ) : null}

      {saveError ? (
        <div className="daw-alert" data-tone="err">
          {saveError}
        </div>
      ) : null}

      {displayedIssues.length > 0 ? (
        <div className="daw-alert" data-tone="err">
          <strong>{t('validationErrors')}</strong>
          <ul>
            {displayedIssues.map((issue, idx) => (
              <li key={idx}>
                <code className="daw-code">{issue.path}</code>: {issue.message}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {!draft ? (
        <div className="daw-card">
          <h3 className="daw-section-title">{t('initTitle')}</h3>
          <p style={{ margin: 0 }}>{t('initDesc')}</p>
          <div className="daw-row">
            <input
              type="text"
              className="daw-input"
              style={{ flex: 1, minWidth: 240 }}
              value={initRoot}
              onChange={(e) => setInitRoot(e.target.value)}
              placeholder={t('initRootPlaceholder')}
            />
            <button type="button" className="daw-btn daw-btn-primary" onClick={handleInitPresets}>
              {t('initButton')}
            </button>
          </div>
        </div>
      ) : (
        <>
          {/* ── Tools Section ── */}
          <div className="daw-card">
            <div className="daw-card-head">
              <h3 className="daw-section-title">{t('sectionTools')}</h3>
              <div className="daw-row">
                <span className="daw-label">{t('addPreset')}</span>
                {Object.keys(serverState.presets).map((key) => (
                  <button
                    key={key}
                    type="button"
                    className="daw-btn"
                    onClick={() => handleAddPreset(key)}
                  >
                    + {key}
                  </button>
                ))}
                <button type="button" className="daw-btn" onClick={handleAddCustomTool}>
                  {t('addCustomTool')}
                </button>
              </div>
            </div>

            {draft.tools.map((tool, idx) => {
              const expanded = !!expandedTools[idx]
              const probe = probeResults[idx]
              const testRes = testResults[idx]
              return (
                <div key={idx} className="daw-item">
                  <div className="daw-grid-2">
                    <label className="daw-field">
                      <span className="daw-label">{t('toolName')}</span>
                      <input
                        type="text"
                        className="daw-input"
                        value={tool.name}
                        onChange={(e) =>
                          updateDraft((prev) => {
                            prev.tools[idx]!.name = e.target.value
                            return prev
                          })
                        }
                      />
                    </label>
                    <label className="daw-field">
                      <span className="daw-label">{t('toolCommand')}</span>
                      <input
                        type="text"
                        className="daw-input daw-code"
                        value={tool.command}
                        onChange={(e) =>
                          updateDraft((prev) => {
                            prev.tools[idx]!.command = e.target.value
                            return prev
                          })
                        }
                      />
                    </label>
                  </div>

                  <label className="daw-field">
                    <span className="daw-label">
                      {t('toolDesc')} ({tool.description.length} chars)
                    </span>
                    <input
                      type="text"
                      className="daw-input"
                      value={tool.description}
                      onChange={(e) =>
                        updateDraft((prev) => {
                          prev.tools[idx]!.description = e.target.value
                          return prev
                        })
                      }
                    />
                  </label>

                  <div className="daw-row">
                    <button
                      type="button"
                      className="daw-btn"
                      disabled={!!probeBusy[idx]}
                      onClick={() => void handleProbeTool(idx, tool)}
                    >
                      {probeBusy[idx] ? t('btnProbing') : t('btnProbe')}
                    </button>
                    <button
                      type="button"
                      className="daw-btn"
                      disabled={!!testBusy[idx]}
                      onClick={() => void handleTestTool(idx, tool)}
                    >
                      {testBusy[idx] ? t('btnTesting') : t('btnTest')}
                    </button>
                    <button
                      type="button"
                      className="daw-btn"
                      onClick={() =>
                        setExpandedTools((prev) => ({ ...prev, [idx]: !prev[idx] }))
                      }
                    >
                      {expanded ? t('advancedHide') : t('advancedShow')}
                    </button>
                    <button
                      type="button"
                      className="daw-btn daw-btn-danger"
                      onClick={() =>
                        updateDraft((prev) => {
                          prev.tools.splice(idx, 1)
                          return prev
                        })
                      }
                    >
                      {t('btnDelete')}
                    </button>
                  </div>

                  {probe ? (
                    <div className="daw-alert" data-tone={probe.ok ? 'ok' : 'err'}>
                      {probe.ok
                        ? `OK: ${probe.version} (${probe.resolvedPath}${probe.viaNodeScript ? ` -> node ${probe.viaNodeScript}` : ''})`
                        : `FAIL: ${probe.error}`}
                    </div>
                  ) : null}

                  {testRes ? (
                    <div className="daw-alert" data-tone={testRes.ok ? 'ok' : 'err'}>
                      <strong>
                        {testRes.ok ? 'PASS' : 'FAIL'} ({testRes.totalDurationMs}ms)
                      </strong>
                      <ul className="daw-steps">
                        {testRes.steps.map((s, sIdx) => (
                          <li key={sIdx}>
                            [{s.ok ? 'OK' : 'FAIL'}] <code>{s.name}</code> ({s.durationMs}ms):{' '}
                            {s.detail}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}

                  {expanded ? (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 10, paddingTop: 4 }}>
                      <div className="daw-grid-3">
                        <label className="daw-field">
                          <span className="daw-label">{t('promptVia')}</span>
                          <select
                            className="daw-select"
                            value={tool.promptVia ?? 'argv'}
                            onChange={(e) =>
                              updateDraft((prev) => {
                                prev.tools[idx]!.promptVia = e.target.value as 'argv' | 'stdin'
                                return prev
                              })
                            }
                          >
                            <option value="argv">argv</option>
                            <option value="stdin">stdin</option>
                          </select>
                        </label>
                        <label className="daw-field">
                          <span className="daw-label">{t('resultFrom')}</span>
                          <select
                            className="daw-select"
                            value={tool.result.from}
                            onChange={(e) =>
                              updateDraft((prev) => {
                                const nextFrom = e.target.value as 'stdout' | 'json' | 'file'
                                prev.tools[idx]!.result =
                                  nextFrom === 'json'
                                    ? { from: 'json', path: 'result' }
                                    : { from: nextFrom }
                                return prev
                              })
                            }
                          >
                            <option value="stdout">stdout</option>
                            <option value="json">json</option>
                            <option value="file">file</option>
                          </select>
                        </label>
                        {tool.result.from === 'json' ? (
                          <label className="daw-field">
                            <span className="daw-label">{t('resultPath')}</span>
                            <input
                              type="text"
                              className="daw-input daw-code"
                              value={tool.result.path}
                              onChange={(e) =>
                                updateDraft((prev) => {
                                  prev.tools[idx]!.result = { from: 'json', path: e.target.value }
                                  return prev
                                })
                              }
                            />
                          </label>
                        ) : (
                          <label className="daw-field">
                            <span className="daw-label">{t('timeoutOverride')}</span>
                            <input
                              type="number"
                              className="daw-input"
                              value={tool.timeoutMs ?? ''}
                              onChange={(e) =>
                                updateDraft((prev) => {
                                  const n = Number(e.target.value)
                                  if (e.target.value === '') delete prev.tools[idx]!.timeoutMs
                                  else if (!Number.isNaN(n)) prev.tools[idx]!.timeoutMs = n
                                  return prev
                                })
                              }
                            />
                          </label>
                        )}
                      </div>

                      <div className="daw-grid-2">
                        <label className="daw-field">
                          <span className="daw-label">{t('createTemplate')}</span>
                          <textarea
                            className="daw-textarea"
                            value={arrayToLines(tool.createTemplate)}
                            onChange={(e) =>
                              updateDraft((prev) => {
                                prev.tools[idx]!.createTemplate = linesToArray(e.target.value)
                                return prev
                              })
                            }
                          />
                        </label>
                        <label className="daw-field">
                          <span className="daw-label">{t('resumeTemplate')}</span>
                          <textarea
                            className="daw-textarea"
                            value={arrayToLines(tool.resumeTemplate)}
                            onChange={(e) =>
                              updateDraft((prev) => {
                                prev.tools[idx]!.resumeTemplate = linesToArray(e.target.value)
                                return prev
                              })
                            }
                          />
                        </label>
                      </div>

                      <div className="daw-grid-2">
                        <label className="daw-field">
                          <span className="daw-label">{t('accessReadonly')}</span>
                          <textarea
                            className="daw-textarea"
                            value={arrayToLines(tool.accessArgs?.readonly)}
                            onChange={(e) =>
                              updateDraft((prev) => {
                                const cur = prev.tools[idx]!.accessArgs ?? {
                                  readonly: [],
                                  write: [],
                                }
                                prev.tools[idx]!.accessArgs = {
                                  readonly: linesToArray(e.target.value),
                                  write: cur.write,
                                }
                                return prev
                              })
                            }
                          />
                        </label>
                        <label className="daw-field">
                          <span className="daw-label">{t('accessWrite')}</span>
                          <textarea
                            className="daw-textarea"
                            value={arrayToLines(tool.accessArgs?.write)}
                            onChange={(e) =>
                              updateDraft((prev) => {
                                const cur = prev.tools[idx]!.accessArgs ?? {
                                  readonly: [],
                                  write: [],
                                }
                                prev.tools[idx]!.accessArgs = {
                                  readonly: cur.readonly,
                                  write: linesToArray(e.target.value),
                                }
                                return prev
                              })
                            }
                          />
                        </label>
                      </div>

                      <div className="daw-grid-3">
                        <label className="daw-field">
                          <span className="daw-label">{t('sessionIdPath')}</span>
                          <input
                            type="text"
                            className="daw-input daw-code"
                            value={tool.sessionIdPath ?? ''}
                            onChange={(e) =>
                              updateDraft((prev) => {
                                const val = e.target.value.trim()
                                if (val) prev.tools[idx]!.sessionIdPath = val
                                else delete prev.tools[idx]!.sessionIdPath
                                return prev
                              })
                            }
                          />
                        </label>
                        <label className="daw-field">
                          <span className="daw-label">{t('sessionIdRegex')}</span>
                          <input
                            type="text"
                            className="daw-input daw-code"
                            value={tool.sessionIdRegex ?? ''}
                            onChange={(e) =>
                              updateDraft((prev) => {
                                const val = e.target.value
                                if (val.trim()) prev.tools[idx]!.sessionIdRegex = val
                                else delete prev.tools[idx]!.sessionIdRegex
                                return prev
                              })
                            }
                          />
                        </label>
                        <label className="daw-field">
                          <span className="daw-label">{t('resumeFailurePattern')}</span>
                          <input
                            type="text"
                            className="daw-input daw-code"
                            value={tool.resumeFailurePattern ?? ''}
                            onChange={(e) =>
                              updateDraft((prev) => {
                                const val = e.target.value
                                if (val.trim()) prev.tools[idx]!.resumeFailurePattern = val
                                else delete prev.tools[idx]!.resumeFailurePattern
                                return prev
                              })
                            }
                          />
                        </label>
                      </div>
                    </div>
                  ) : null}
                </div>
              )
            })}
          </div>

          {/* ── Roles Section ── */}
          <div className="daw-card">
            <div className="daw-card-head">
              <h3 className="daw-section-title">{t('sectionRoles')}</h3>
              <button
                type="button"
                className="daw-btn"
                onClick={() =>
                  updateDraft((prev) => {
                    prev.roles.push({
                      name: `role_${prev.roles.length + 1}`,
                      tool: prev.tools[0]?.name ?? '',
                      sessionSlot: `slot_${prev.roles.length + 1}`,
                      access: 'readonly',
                      description: '适用：... 不适用：... 前置：... 产出：...',
                    })
                    return prev
                  })
                }
              >
                {t('addRole')}
              </button>
            </div>

            {slotConflicts.size > 0 ? (
              <div className="daw-alert" data-tone="err">
                {t('slotConflict')}
              </div>
            ) : null}

            {draft.roles.map((role, idx) => {
              const hasConflict = slotConflicts.has(idx)
              return (
                <div
                  key={idx}
                  className="daw-item"
                  style={
                    hasConflict
                      ? { borderColor: 'var(--dsw-alias-state-error-primary, #cf222e)' }
                      : undefined
                  }
                >
                  <div className="daw-grid-3">
                    <label className="daw-field">
                      <span className="daw-label">{t('roleName')}</span>
                      <input
                        type="text"
                        className="daw-input"
                        value={role.name}
                        onChange={(e) =>
                          updateDraft((prev) => {
                            prev.roles[idx]!.name = e.target.value
                            return prev
                          })
                        }
                      />
                    </label>
                    <label className="daw-field">
                      <span className="daw-label">{t('roleTool')}</span>
                      <select
                        className="daw-select"
                        value={role.tool}
                        onChange={(e) =>
                          updateDraft((prev) => {
                            prev.roles[idx]!.tool = e.target.value
                            return prev
                          })
                        }
                      >
                        {draft.tools.map((tl) => (
                          <option key={tl.name} value={tl.name}>
                            {tl.name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="daw-field">
                      <span className="daw-label">
                        {t('roleSlot')}{' '}
                        {role.sessionSlot ? (
                          <span
                            className="daw-slot-pill"
                            style={{ background: slotColor(role.sessionSlot) }}
                          >
                            {role.sessionSlot}
                          </span>
                        ) : null}
                      </span>
                      <input
                        type="text"
                        className="daw-input"
                        value={role.sessionSlot}
                        onChange={(e) =>
                          updateDraft((prev) => {
                            prev.roles[idx]!.sessionSlot = e.target.value
                            return prev
                          })
                        }
                      />
                    </label>
                  </div>

                  <div className="daw-grid-3">
                    <label className="daw-field">
                      <span className="daw-label">{t('roleAccess')}</span>
                      <select
                        className="daw-select"
                        value={role.access}
                        onChange={(e) =>
                          updateDraft((prev) => {
                            prev.roles[idx]!.access = e.target.value as Access
                            return prev
                          })
                        }
                      >
                        <option value="readonly">{t('accessRoLabel')} (readonly)</option>
                        <option value="write">{t('accessWrLabel')} (write)</option>
                      </select>
                    </label>
                    <label className="daw-field" style={{ gridColumn: 'span 2' }}>
                      <span className="daw-label">
                        {t('roleDesc')} ({role.description.length} chars)
                      </span>
                      <input
                        type="text"
                        className="daw-input"
                        value={role.description}
                        onChange={(e) =>
                          updateDraft((prev) => {
                            prev.roles[idx]!.description = e.target.value
                            return prev
                          })
                        }
                      />
                    </label>
                  </div>

                  <div className="daw-row">
                    <button
                      type="button"
                      className="daw-btn daw-btn-danger"
                      onClick={() =>
                        updateDraft((prev) => {
                          prev.roles.splice(idx, 1)
                          return prev
                        })
                      }
                    >
                      {t('btnDelete')}
                    </button>
                  </div>
                </div>
              )
            })}
          </div>

          {/* ── Security & Defaults Section ── */}
          <div className="daw-card">
            <h3 className="daw-section-title">{t('sectionSecurity')}</h3>

            {dangerFlags.length > 0 ? (
              <div className="daw-alert" data-tone="warn">
                <strong>{t('dangerWarnTitle')}</strong>
                <ul>
                  {dangerFlags.map((f, i) => (
                    <li key={i}>
                      <code className="daw-code">{f}</code>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            <div className="daw-field">
              <span className="daw-label">{t('allowedRoots')}</span>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {draft.security.allowedRoots.map((root, idx) => (
                  <div key={idx} className="daw-row">
                    <input
                      type="text"
                      className="daw-input daw-code"
                      style={{ flex: 1 }}
                      value={root}
                      onChange={(e) =>
                        updateDraft((prev) => {
                          prev.security.allowedRoots[idx] = e.target.value
                          return prev
                        })
                      }
                    />
                    <button
                      type="button"
                      className="daw-btn daw-btn-danger"
                      onClick={() =>
                        updateDraft((prev) => {
                          prev.security.allowedRoots.splice(idx, 1)
                          return prev
                        })
                      }
                    >
                      {t('btnDelete')}
                    </button>
                  </div>
                ))}
                <div className="daw-row">
                  <input
                    type="text"
                    className="daw-input daw-code"
                    style={{ flex: 1 }}
                    value={newRoot}
                    onChange={(e) => setNewRoot(e.target.value)}
                    placeholder={t('addRootPlaceholder')}
                  />
                  <button
                    type="button"
                    className="daw-btn"
                    onClick={() => {
                      const trimmed = newRoot.trim()
                      if (!trimmed) return
                      updateDraft((prev) => {
                        prev.security.allowedRoots.push(trimmed)
                        return prev
                      })
                      setNewRoot('')
                    }}
                  >
                    {t('addRoot')}
                  </button>
                </div>
              </div>
            </div>

            <div className="daw-grid-3">
              <label className="daw-field">
                <span className="daw-label">{t('defaultTimeout')}</span>
                <input
                  type="number"
                  className="daw-input"
                  value={draft.defaults.timeoutMs}
                  onChange={(e) =>
                    updateDraft((prev) => {
                      prev.defaults.timeoutMs = Number(e.target.value) || 0
                      return prev
                    })
                  }
                />
              </label>
              <label className="daw-field">
                <span className="daw-label">{t('defaultMaxChars')}</span>
                <input
                  type="number"
                  className="daw-input"
                  value={draft.defaults.maxOutputChars}
                  onChange={(e) =>
                    updateDraft((prev) => {
                      prev.defaults.maxOutputChars = Number(e.target.value) || 0
                      return prev
                    })
                  }
                />
              </label>
              <label className="daw-field">
                <span className="daw-label">{t('defaultMaxConcurrent')}</span>
                <input
                  type="number"
                  className="daw-input"
                  value={draft.defaults.maxConcurrentPerWorkdir ?? 4}
                  onChange={(e) =>
                    updateDraft((prev) => {
                      prev.defaults.maxConcurrentPerWorkdir = Number(e.target.value) || 1
                      return prev
                    })
                  }
                />
              </label>
            </div>

            <label className="daw-row" style={{ cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={draft.defaults.resume}
                onChange={(e) =>
                  updateDraft((prev) => {
                    prev.defaults.resume = e.target.checked
                    return prev
                  })
                }
              />
              <span>{t('defaultResume')}</span>
            </label>
          </div>

          {/* ── Description Preview Section ── */}
          <div className="daw-card">
            <div className="daw-card-head">
              <h3 className="daw-section-title">{t('sectionPreview')}</h3>
              <button
                type="button"
                className="daw-btn"
                onClick={() => void refreshPreview(draft)}
              >
                {t('refreshPreview')}
              </button>
            </div>
            <p className="daw-label" style={{ margin: 0 }}>
              {t('previewHint')}
            </p>
            <pre className="daw-preview-box">{previewState?.descriptionPreview || ''}</pre>
            {previewState && previewState.descriptionHints.length > 0 ? (
              <div className="daw-alert" data-tone="warn">
                <strong>{t('warningsTitle')}</strong>
                <ul>
                  {previewState.descriptionHints.map((h, i) => (
                    <li key={i}>
                      <code className="daw-code">{h.path}</code>: {h.message}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        </>
      )}
    </div>
  )
}
