export * from './types.js'

export {
  ConfigNotFoundError,
  ConfigValidationError,
  getConfigMtimeMs,
  getLegacyConfigPath,
  getPrimaryConfigPath,
  loadConfig,
  resolveConfigPath,
  saveConfig,
  validateConfig,
  type ResolveConfigPathOptions,
  type ValidateConfigOptions,
} from './config.js'

export { executeWrangle, type WrangleArgs } from './wrangler.js'

export { diffGitStatus, runTool } from './run-tool.js'

export { probeAllBinaries, probeToolBinary, testToolRoundtrip } from './probe.js'

export { buildWrangleDescription, formatHeader, lintDescriptions } from './description.js'

export {
  ALL_PRESET_NAMES,
  clonePreset,
  createStarterConfig,
  DEFAULT_ROLES,
  expandPresetNames,
  getDefaultPresetsForHost,
  normalizePresetName,
  TOOL_PRESETS,
  type HostTarget,
} from './presets.js'

export {
  buildMcpRegisterCommand,
  buildMcpServerEntry,
  formatShellArg,
  formatShellCommand,
  getBundledSkillFilePath,
  hostToSkillTarget,
  installSkillFiles,
  MCP_SERVER_NAME,
  normalizeHostTarget,
  normalizeSkillTarget,
  renderMcpConfigSnippets,
  resolveCursorMcpConfigPath,
  resolveSkillInstallDirs,
  SKILL_NAME,
  upsertMcpJsonFile,
  type CliMcpHost,
  type InstallScope,
  type McpConfigSnippets,
  type McpRegisterCommandSpec,
  type McpRegisterScope,
  type McpServerEntry,
  type McpSnippetOptions,
  type SkillInstallPathOptions,
  type SkillInstallResult,
  type SkillTarget,
  type UpsertMcpJsonResult,
} from './integrations.js'

export {
  canonicalizeExistingDir,
  isPathWithinRoot,
  normalizePathForCompare,
  resolveWorkdir,
} from './workdir.js'

export {
  clearSlot,
  commitSlot,
  LEGACY_STATE_DIR,
  listSlots,
  PRIMARY_STATE_DIR,
  readSlot,
  resolveStateDir,
  SESSIONS_FILE_NAME,
  STATE_DIR_NAME,
  withSlotLock,
  withWorkdirSemaphore,
  type ResolvedStateDir,
} from './session-store.js'

export {
  assertArgLengthWithinLimit,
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
  startWranglerMcpServer,
  type CreateMcpServerOptions,
} from './mcp.js'
