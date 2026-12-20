import { Plugin } from "@opencode/plugin"
import { registerTeamTools } from "./teamMain"

/**
 * OpenCode v2 server plugin entrypoint.
 * Loads and registers all team orchestration, mailbox, and group blackboard tools.
 */
export default Plugin.define({
  id: "opencode-team",
  async setup(ctx) {
    await registerTeamTools(ctx)
  },
})

// Public tool registration & core APIs
export { registerTeamTools } from "./teamMain"
export {
  DEFAULT_LEADER_AGENT,
  DEFAULT_LEADER_ID,
  DEFAULT_MAX_REWORKS,
  createDefaultTeamConfig,
  resolveTeamRoles,
  teamConfigExists,
  teamConfigRead,
  teamList,
} from "./teamConfig"
export {
  archiveRunState,
  buildDagGraph,
  compileDagGraph,
  createRunState,
  deriveRunStatus,
  getBlockedNodes,
  getDownstreamNodes,
  getReadyNodes,
  loadRunState,
  markNodeRunning,
  resetNodeAndDownstream,
  saveRunState,
  transitionNode,
} from "./dagSchedule"
export { claimUnreadMail, formatMailBlock, sendMail } from "./teamMailbox"
export { publishGroupEntry, queryGroupEntries, updateGroupEntryStatus } from "./groupBoard"
export { dispatchMember, waitWithTimeout } from "./teamMember"
export {
  SessionAuthError,
  assertAccess,
  assertGroupLeader,
  assertLeader,
  assertNotDisallowedRole,
  assertTeamParticipant,
  getSessionIdentity,
  replaceTeamSessionIdentities,
  unregisterTeamSessions,
} from "./sessionRegister"

// Public types (compatible with verbatimModuleSyntax)
export type * from "./teamDefine"
export type { DagGraph } from "./dagSchedule"
export type { GuardOptions } from "./sessionRegister"
export type { DispatchMemberParams } from "./teamMember"
