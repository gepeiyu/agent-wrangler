import {
  runS01PackageAndColdStart,
  runS02MultiHostSetupAndBootstrap,
  runS03RolesPolicyAndWizard,
} from './s01-s03-install-setup-config.mjs'
import {
  runS04CoreOrchestration,
  runS05GitWorktreeAndEdgeCases,
  runS06MarkdownProtocolAndReports,
} from './s04-s06-orchestration-worktree-protocol.mjs'
import {
  runS07AsyncJobsAndLocks,
  runS08StdioMcpE2E,
  runS09SecurityRedTeam,
} from './s07-s09-async-mcp-security.mjs'
import { runS10GapProbes } from './s10-gap-probes.mjs'

export const CAPABILITY_SUITES = [
  { id: 'S01', fn: runS01PackageAndColdStart },
  { id: 'S02', fn: runS02MultiHostSetupAndBootstrap },
  { id: 'S03', fn: runS03RolesPolicyAndWizard },
  { id: 'S04', fn: runS04CoreOrchestration },
  { id: 'S05', fn: runS05GitWorktreeAndEdgeCases },
  { id: 'S06', fn: runS06MarkdownProtocolAndReports },
  { id: 'S07', fn: runS07AsyncJobsAndLocks },
  { id: 'S08', fn: runS08StdioMcpE2E },
  { id: 'S09', fn: runS09SecurityRedTeam },
]

export { runS10GapProbes }
