# opencode-teamwork v0.1

A general-purpose multi-agent team orchestration plugin for OpenCode, originally built for highly parallel, large-scale chip verification.

It coordinates multiple specialized agents inside a team using a **declarative workflow DAG**, a **Team Leader orchestrator**, an **atomic file-based intra-team mailbox**, and a **leader-only cross-team Group blackboard**.

## Architecture

- **Team Leader (Orchestrator)**: The sole scheduler for a team. Reads the workflow DAG, dispatches ready workers in parallel, synthesizes handoff briefs, reviews results, triggers rework on defects, and syncs with sibling teams via the Group blackboard.
- **Team Members (Workers)**: Isolated sessions executing assigned DAG nodes. Parallel teammates can coordinate asynchronously via the intra-team mailbox. Workers cannot directly access cross-team Groups or spawn nested teams.
- **Group Shared Space (Blackboard)**: Optional cross-team synchronization layer. Teams configured with the same `group` share structured issues, blockers, interface changes, decisions, and milestones strictly through their leaders.

## Features

- **Declarative DAG Workflows**: Supports `sequential`, `parallel`, and arbitrary acyclic `graph` workflows with upfront Kahn topological sorting and cycle detection.
- **Leader-in-Members Configuration**: Configure the leader right alongside workers (`role: "leader"`) or omit it to fall back to the built-in default leader.
- **Strict Runtime RBAC**: Per-session identity registry enforces role and group boundaries (`leader` vs. `member`) on every tool call.
- **Atomic File-Based Mailbox**: Zero-dependency `unread -> .delivering -> processed` delivery state machine with message/inbox/run quotas and corrupt-file quarantine.
- **Cross-Team Group Blackboard**: Structured entries (`issue`, `blocker`, `change`, `decision`, `milestone`, `note`, or custom types) with `matchKey` lookup and status tracking.
- **Concurrency & Reliability**: Incremental session reuse, per-team state locks against concurrent tool writes, lazy first-turn prompt injection, stale-reply detection, and configurable timeouts.

## Directory Structure

```text
src/
├── index.ts            # Public plugin exports
├── storage.ts          # Atomic file I/O, path validation, and in-process key locks
├── teamDefine.ts       # Core TypeScript types
├── teamConfig.ts       # Team config / agent / session persistence and role resolution
├── sessionRegistry.ts  # Per-session identity store and runtime RBAC guards
├── dagScheduler.ts     # DAG compilation, cycle detection, state transitions, archiving
├── teamMailbox.ts      # Intra-team atomic file mailbox
├── groupBoard.ts       # Cross-team Group blackboard storage and queries
├── teamMember.ts       # Single-session dispatch with timeout and stale-reply checks
└── teamMain.ts         # OpenCode tool registration and leader orchestration loop
