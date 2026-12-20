export type PermissionEffect = "ask" | "allow" | "deny"

export type Permission = {
  edit?: PermissionEffect
  bash?: PermissionEffect
  webfetch?: PermissionEffect
  doom_loop?: PermissionEffect
  external_directory?: PermissionEffect
  [action: string]: PermissionEffect | undefined
}

export type TeamMemberRole = "member" | "leader"

export type TeamMemberConfig = {
  id: string
  /** Relative agent file path or short name (e.g., "builder" or ".opencode/agents/builder.md"). */
  agent: string
  /** Defaults to "member"; at most one "leader" per team. */
  role?: TeamMemberRole
  /** Additional first-turn instructions for this member. */
  prompt?: string
  permission?: Permission
  /** Optional isolated working directory to avoid parallel task collisions. */
  workdir?: string
  timeoutMs?: number
  /** Max rework attempts per worker node (used only on the leader; default 2). */
  maxReworks?: number
}

export type Workflow =
  | { type: "sequential"; steps: string[] }
  | { type: "parallel"; steps: string[] }
  | { type: "graph"; edges: [string, string][] }

export type MailboxLimits = {
  maxMessageBytes?: number   // Default: 32 KB
  maxUnreadBytes?: number    // Default: 256 KB
  maxMessagesPerRun?: number // Default: 500
  deliveringTtlMs?: number   // Default: 10 minutes
}

export type TeamConfig = {
  name: string
  description?: string
  /** Optional shared space name; teams in the same group sync via their leaders. */
  group?: string
  concurrency?: number
  members: TeamMemberConfig[]
  workflow?: Workflow
  mailbox?: MailboxLimits
}

export type TeamSummary = {
  name: string
  description?: string
  group?: string
  members: { id: string; agent: string; role: TeamMemberRole }[]
}

export type AgentInfo = {
  model?: string
  prompt: string
  permission?: Permission
}

export type SessionIdentity = {
  sessionId: string
  teamName: string
  role: TeamMemberRole
  /** Actual member.id from TeamMemberConfig (including the leader). */
  memberId: string
  group?: string
}

export type NodeStatus = "pending" | "running" | "completed" | "failed" | "skipped"

export type NodeState = {
  id: string
  status: NodeStatus
  attempts: number
  lastSummary?: string
  lastError?: string
  artifacts?: string[]
  updatedAt: string
}

export type RunStatus = "running" | "completed" | "failed" | "cancelled"

export type RunState = {
  runId: string
  teamName: string
  task: string
  status: RunStatus
  nodes: Record<string, NodeState>
  createdAt: string
  updatedAt: string
}

export type MailboxMessage = {
  id: string
  runId?: string
  from: string
  /** Target member.id or "*" to broadcast to everyone except the sender. */
  to: string
  topic?: string
  body: string
  createdAt: string
}

export type CoreGroupEntryType = "issue" | "blocker" | "change" | "decision" | "milestone" | "note"
export type GroupEntryType = CoreGroupEntryType | (string & {})
export type GroupEntryStatus = "open" | "in_progress" | "resolved" | "archived"

export type GroupEntry = {
  id: string
  group: string
  team: string
  type: GroupEntryType
  title: string
  summary: string
  /** Cross-team lookup/dedup key (e.g., error signature, endpoint, module, ticket ID). */
  matchKey?: string
  tags: string[]
  status: GroupEntryStatus
  artifacts?: string[]
  createdAt: string
  updatedAt: string
}

export type TeamMemberResult = {
  id: string
  agent: string
  role?: TeamMemberRole
  sessionId?: string
  output?: string
  error?: string
  durationMs?: number
}
