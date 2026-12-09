export * from './types.js'

export {
  GITIGNORE_FILE_NAME,
  GITIGNORE_RUNTIME_COMMENT,
  GITIGNORE_RUNTIME_ENTRY,
  STARTER_WRANGLER_MD_TEMPLATE,
  appendAgentWranglerGitignore,
  bootstrapProject,
  hasAgentWranglerGitignoreEntry,
  type BootstrapFileAction,
  type BootstrapProjectOptions,
  type BootstrapProjectResult,
} from './bootstrap.js'

export {
  ConfigNotFoundError,
  ConfigValidationError,
  getConfigMtimeMs,
  getPrimaryConfigPath,
  loadConfig,
  resolveConfigPath,
  saveConfig,
  validateConfig,
  type SaveConfigOptions,
  type ValidateConfigOptions,
} from './config.js'

export {
  addRoleToConfig,
  assertSlotCompatible,
  composeRoleDescription,
  editRoleInConfig,
  findCompatibleSlots,
  findSlotOwner,
  removeRoleFromConfig,
  type RoleDescriptionParts,
  type RoleEditPatch,
  type SlotOwner,
} from './roles.js'

export {
  WizardCancelledError,
  createReadlineWizardIO,
  runConfigWizard,
  shouldRunInteractiveWizard,
  type RunConfigWizardOptions,
  type RunConfigWizardResult,
  type ShouldRunWizardParams,
  type WizardCommand,
  type WizardIO,
} from './wizard.js'

export { executeWrangle, type ExecuteWrangleOptions, type WrangleArgs } from './wrangler.js'

export {
  DEFAULT_METADATA_LOCK_STALE_MS,
  LOCKS_DIR_NAME,
  acquireFileLock,
  getLockFilePath,
  isPidAlive,
  sanitizeLockName,
  withFileLock,
  type AcquireFileLockOptions,
  type FileLockHandle,
  type LockFilePayload,
} from './file-lock.js'

export {
  ACTIVE_JOB_STATUSES,
  DEFAULT_JOB_RETENTION_HOURS,
  JOBS_DIR_NAME,
  QUEUED_STALE_RECONCILE_MS,
  TERMINAL_JOB_STATUSES,
  consumeJobPromptHandoff,
  extractShortJobId,
  generateJobId,
  getJobCancelPath,
  getJobLogPath,
  getJobPromptPath,
  getJobRecord,
  getJobRecordPath,
  getJobsDirPath,
  hasJobCancelMarker,
  isActiveJobStatus,
  isTerminalJobStatus,
  listJobRecordsAtStateDir,
  listJobs,
  pruneJobs,
  readJobRecordAtStateDir,
  reconcileJobRecordAtStateDir,
  removeJobCancelMarker,
  removeJobPromptHandoff,
  summarizeJobMetrics,
  updateJobRecord,
  validateJobId,
  writeJobCancelMarker,
  writeJobPromptHandoff,
  writeJobRecordAtomic,
  type JobMetricsSummary,
  type JobPromptHandoff,
  type JobStatusFilter,
  type PruneJobsOptions,
  type PruneJobsResult,
  type ReconcileJobOptions,
} from './job-store.js'

export {
  cancelJob,
  resolveDefaultCliEntrypoint,
  runDetachedJob,
  startJob,
  waitForJob,
  type CancelJobResult,
  type StartJobArgs,
  type StartJobOptions,
  type StartJobResult,
  type WaitForJobOptions,
} from './job-runner.js'

export {
  WRANGLER_MD_BOUNDARY_BEGIN,
  WRANGLER_MD_BOUNDARY_END,
  WRANGLER_MD_FILE_NAME,
  WRANGLER_MD_PREVIEW_MAX_CHARS,
  discoverWranglerMd,
  formatBoundedWranglerMdContent,
  formatWranglerMdRelativePath,
  prependWranglerMd,
  summarizeProjectConventions,
  type DiscoverWranglerMdOptions,
  type DiscoveredWranglerMd,
} from './protocol.js'

export {
  REPORTS_DIR_NAME,
  buildBoundedSummary,
  buildReportId,
  formatReportMarkdown,
  formatReportTimestamp,
  persistWorkerReport,
  sanitizeRoleForFilename,
  type PersistWorkerReportParams,
  type PersistedWorkerReport,
  type ReportStatus,
  type WorkerReportInput,
} from './reports.js'

export { diffGitStatus, runTool } from './run-tool.js'

export { probeAllBinaries, probeToolBinary, testToolRoundtrip } from './probe.js'

export { buildWrangleDescription, formatHeader, lintDescriptions } from './description.js'

export {
  ALL_PRESET_NAMES,
  CONFIG_SCHEMA_URL,
  DEFAULT_ROLES,
  TOOL_PRESETS,
  WRITE_POLICY_ARGS,
  applyWritePolicy,
  clonePreset,
  createStarterConfig,
  detectInstalledPresets,
  expandPresetNames,
  getDefaultPresetsForHost,
  getWritePolicyArgs,
  hostToPresetName,
  isPresetName,
  normalizePresetName,
  parseWritePolicySpec,
  type HostTarget,
  type PresetName,
  type WritePolicy,
  type WritePolicyMap,
} from './presets.js'

export {
  buildMcpRegisterCommand,
  buildMcpServerEntry,
  buildOpenCodeMcpEntry,
  DEFAULT_OPENCODE_MCP_TIMEOUT_MS,
  formatShellArg,
  formatShellCommand,
  getBundledSkillFilePath,
  hostToSkillTarget,
  installSkillFiles,
  MCP_SERVER_NAME,
  normalizeHostTarget,
  normalizeSkillTarget,
  OPENCODE_SCHEMA_URL,
  renderMcpConfigSnippets,
  renderOpenCodeConfigJson,
  resolveCursorMcpConfigPath,
  resolveGeminiMcpConfigPath,
  resolveOpenCodeMcpConfigPath,
  resolveSkillInstallDirs,
  SKILL_NAME,
  upsertMcpJsonFile,
  upsertOpenCodeConfigFile,
  type CliMcpHost,
  type InstallScope,
  type McpConfigSnippets,
  type McpRegisterCommandSpec,
  type McpRegisterScope,
  type McpServerEntry,
  type McpSnippetOptions,
  type OpenCodeMcpServerEntry,
  type SkillInstallPathOptions,
  type SkillInstallResult,
  type SkillTarget,
  type UpsertMcpJsonResult,
  type UpsertOpenCodeConfigOptions,
} from './integrations.js'

export {
  canonicalizeExistingDir,
  isPathWithinRoot,
  normalizePathForCompare,
  resolveWorkdir,
  tryResolveGitRepoRoot,
} from './workdir.js'

export {
  atomicRenameWithRetry,
  buildSessionKey,
  clearSlot,
  clearWorktreeSlots,
  commitSlot,
  getInProcessActiveCount,
  listSlots,
  readSlot,
  resolveStateDir,
  SESSIONS_FILE_NAME,
  STATE_DIR_NAME,
  WorktreeBusyError,
  isWorktreeLockActive,
  withSlotLock,
  withWorktreeLock,
  withWorkdirSemaphore,
  type ResolvedStateDir,
  type SessionKeyOptions,
} from './session-store.js'

export {
  cleanupWorktree,
  computeVerificationSummary,
  DEFAULT_MAX_DIFF_CHARS,
  deleteWorktreeMetadata,
  diffWorktree,
  inspectGitRepo,
  isIgnoredStatePath,
  listWorktrees,
  MAX_DIFF_STAT_CHARS,
  MIN_MAX_DIFF_CHARS,
  parseGitStatusPorcelain,
  prepareWorktree,
  readWorktreeMetadataStore,
  runGit,
  sanitizeSessionSlotForWorktree,
  tryInspectGitRepo,
  upsertWorktreeMetadata,
  validateWorktreeName,
  WORKTREE_BRANCH_PREFIX,
  WORKTREES_DIR_NAME,
  WORKTREES_META_FILE_NAME,
  type GitCommandResult,
  type GitRepoInspection,
  type GitStatusEntry,
  type ParsedGitStatus,
  type PreparedWorktree,
} from './worktree.js'

export {
  assertArgLengthWithinLimit,
  killPidTree,
  killProcessTree,
  parseWindowsCmdShim,
  resolveExecutable,
  spawnCli,
  type ResolvedExecutable,
  type SpawnCliOptions,
  type SpawnCliOutcome,
} from './process.js'

export {
  ALLOWED_PLACEHOLDERS,
  extractResult,
  extractSessionId,
  findPlaceholders,
  getByPath,
  looksLikeResumeFailure,
  parseJsonObjects,
  renderTemplate,
  truncate,
  type TemplateVars,
} from './utils.js'

export {
  createWranglerMcpServer,
  SERVER_VERSION,
  startWranglerMcpServer,
  type CreateMcpServerOptions,
} from './mcp.js'
