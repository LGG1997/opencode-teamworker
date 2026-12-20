import crypto from "node:crypto"
import path from "node:path"
import { assertSafeName, readJsonIfExists, removeIfExists, writeJsonAtomic } from "./storage"
import { resolveTeamRoles } from "./teamConfig"
import type { NodeState, NodeStatus, RunState, RunStatus, TeamConfig, Workflow } from "./teamDefine"

export type DagGraph = {
  nodes: string[]
  dependencies: Map<string, string[]>
  dependents: Map<string, string[]>
  topoOrder: string[]
}

const activeRunFile = (root: string, teamName: string) =>
  path.join(root, ".opencode", "teams", assertSafeName(teamName, "team name"), "active_run.json")

const isDone = (status?: NodeStatus) => status === "completed" || status === "skipped"

/**
 * Compile and validate an acyclic DAG (decoupled from TeamConfig):
 * - No workflow or type="graph": includes all nodeIds.
 * - type="sequential" / "parallel": includes only nodes listed in workflow.steps.
 */
export function compileDagGraph(
  nodeIds: readonly string[],
  workflow?: Workflow,
  opts: { name?: string; excludedIds?: readonly string[] } = {},
): DagGraph {
  const label = opts.name ? `"${opts.name}"` : "workflow"
  const excluded = new Set(opts.excludedIds ?? [])
  const valid = new Set<string>()
  for (const id of nodeIds) {
    if (!id.trim()) throw new Error(`Workflow ${label} has an empty node id.`)
    if (valid.has(id)) throw new Error(`Duplicate node "${id}" in ${label}.`)
    valid.add(id)
  }

  const check = (id: string) => {
    if (excluded.has(id)) throw new Error(`Workflow ${label} cannot schedule leader/excluded node "${id}".`)
    if (!valid.has(id)) throw new Error(`Workflow ${label} references unknown node "${id}".`)
  }

  const depSets = new Map<string, Set<string>>()
  const addNode = (id: string) => { if (!depSets.has(id)) depSets.set(id, new Set()) }

  if (!workflow) {
    for (const id of valid) addNode(id)
  } else if (workflow.type === "parallel" || workflow.type === "sequential") {
    const seen = new Set<string>()
    for (const id of workflow.steps) {
      check(id)
      if (seen.has(id)) throw new Error(`Workflow ${label} repeats step "${id}".`)
      seen.add(id)
      addNode(id)
    }
    if (workflow.type === "sequential") {
      for (let i = 1; i < workflow.steps.length; i++) depSets.get(workflow.steps[i])!.add(workflow.steps[i - 1])
    }
  } else {
    for (const id of valid) addNode(id)
    for (const [from, to] of workflow.edges) {
      check(from)
      check(to)
      if (from === to) throw new Error(`Self-loop on "${from}" in ${label}.`)
      depSets.get(to)!.add(from)
    }
  }

  // O(V + E) Kahn topological sort and cycle detection
  const dependencies = new Map<string, string[]>()
  const childSets = new Map<string, Set<string>>()
  const inDegree = new Map<string, number>()

  for (const id of depSets.keys()) childSets.set(id, new Set())
  for (const [id, prereqs] of depSets) {
    const list = [...prereqs]
    dependencies.set(id, list)
    inDegree.set(id, list.length)
    for (const p of list) childSets.get(p)!.add(id)
  }

  const dependents = new Map([...childSets].map(([id, s]) => [id, [...s]]))
  const queue = [...inDegree.entries()].filter(([, deg]) => deg === 0).map(([id]) => id)
  const topoOrder: string[] = []

  for (let i = 0; i < queue.length; i++) {
    const curr = queue[i]
    topoOrder.push(curr)
    for (const next of dependents.get(curr) ?? []) {
      const rem = inDegree.get(next)! - 1
      inDegree.set(next, rem)
      if (rem === 0) queue.push(next)
    }
  }

  if (topoOrder.length !== depSets.size) {
    const cyclic = [...inDegree.entries()].filter(([, d]) => d > 0).map(([id]) => id)
    throw new Error(`Cycle detected in ${label}: ${cyclic.join(", ")}.`)
  }
  return { nodes: topoOrder, dependencies, dependents, topoOrder }
}

/** Compile a DAG from TeamConfig, automatically excluding the leader node. */
export function buildDagGraph(config: TeamConfig): DagGraph {
  const { leader, workers, isImplicitDefault } = resolveTeamRoles(config)
  return compileDagGraph(workers.map((w) => w.id), config.workflow, {
    name: config.name,
    excludedIds: isImplicitDefault ? [] : [leader.id],
  })
}

const resolveGraph = (target: TeamConfig | DagGraph) => ("topoOrder" in target ? target : buildDagGraph(target))

export function getReadyNodes(target: TeamConfig | DagGraph, state: RunState): string[] {
  const graph = resolveGraph(target)
  return graph.topoOrder.filter((id) => {
    if (state.nodes[id]?.status !== "pending") return false
    return (graph.dependencies.get(id) ?? []).every((p) => isDone(state.nodes[p]?.status))
  })
}

export function getBlockedNodes(target: TeamConfig | DagGraph, state: RunState): Record<string, string[]> {
  const graph = resolveGraph(target)
  const blocked: Record<string, string[]> = {}
  for (const id of graph.topoOrder) {
    if (state.nodes[id]?.status !== "pending") continue
    const missing = (graph.dependencies.get(id) ?? []).filter((p) => !isDone(state.nodes[p]?.status))
    if (missing.length) blocked[id] = missing
  }
  return blocked
}

export function getDownstreamNodes(target: TeamConfig | DagGraph, startId: string, includeStart = false): string[] {
  const graph = resolveGraph(target)
  if (!graph.dependents.has(startId)) throw new Error(`Node "${startId}" is not part of this workflow.`)
  const visited = new Set<string>([startId])
  const queue = [startId]
  for (let i = 0; i < queue.length; i++) {
    for (const child of graph.dependents.get(queue[i]) ?? []) {
      if (!visited.has(child)) {
        visited.add(child)
        queue.push(child)
      }
    }
  }
  if (!includeStart) visited.delete(startId)
  return [...visited]
}

export function deriveRunStatus(state: RunState): RunStatus {
  if (state.status === "cancelled") return "cancelled"
  const nodes = Object.values(state.nodes)
  if (nodes.length === 0) return "completed"
  if (nodes.some((n) => n.status === "running")) return "running"
  if (nodes.some((n) => n.status === "failed")) return "failed"
  return nodes.every((n) => isDone(n.status)) ? "completed" : "running"
}

export function createRunState(config: TeamConfig, task: string, graph = buildDagGraph(config)): RunState {
  const now = new Date().toISOString()
  const nodes: Record<string, NodeState> = {}
  for (const id of graph.nodes) nodes[id] = { id, status: "pending", attempts: 0, updatedAt: now }
  return {
    runId: `run-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`,
    teamName: config.name,
    task,
    status: graph.nodes.length > 0 ? "running" : "completed",
    nodes,
    createdAt: now,
    updatedAt: now,
  }
}

export function transitionNode(
  state: RunState,
  nodeId: string,
  patch: { status: NodeStatus; summary?: string; error?: string; artifacts?: string[]; incrementAttempts?: boolean },
): NodeState {
  const node = state.nodes[nodeId]
  if (!node) throw new Error(`Node "${nodeId}" does not exist in run "${state.runId}".`)
  const now = new Date().toISOString()
  node.status = patch.status
  if (patch.incrementAttempts) node.attempts += 1
  if (patch.summary !== undefined) node.lastSummary = patch.summary
  if (patch.error !== undefined) node.lastError = patch.error
  if (patch.artifacts !== undefined) node.artifacts = patch.artifacts
  node.updatedAt = now
  state.updatedAt = now
  state.status = deriveRunStatus(state)
  return node
}

export function markNodeRunning(target: TeamConfig | DagGraph, state: RunState, nodeId: string): NodeState {
  const ready = getReadyNodes(target, state)
  if (!ready.includes(nodeId)) {
    throw new Error(`Node "${nodeId}" is not ready (ready: [${ready.join(", ")}]).`)
  }
  return transitionNode(state, nodeId, { status: "running", incrementAttempts: true })
}

/** Reset a node and all downstream dependents to pending (rejects running nodes; preserves attempt counts). */
export function resetNodeAndDownstream(
  target: TeamConfig | DagGraph,
  state: RunState,
  targetId: string,
  opts?: { maxAttempts?: number; clearOutputs?: boolean },
): string[] {
  const graph = resolveGraph(target)
  const node = state.nodes[targetId]
  if (!node) throw new Error(`Node "${targetId}" does not exist in run "${state.runId}".`)
  if (opts?.maxAttempts !== undefined && node.attempts >= opts.maxAttempts) {
    throw new Error(`Node "${targetId}" reached max attempts (${opts.maxAttempts}).`)
  }

  const affected = getDownstreamNodes(graph, targetId, true)
  const inFlight = affected.filter((id) => state.nodes[id]?.status === "running")
  if (inFlight.length > 0) {
    throw new Error(`Cannot rework "${targetId}": nodes currently running (${inFlight.join(", ")}).`)
  }

  const now = new Date().toISOString()
  for (const id of affected) {
    const cur = state.nodes[id]
    if (!cur) continue
    cur.status = "pending"
    if (opts?.clearOutputs) {
      delete cur.lastSummary
      delete cur.lastError
      delete cur.artifacts
    }
    cur.updatedAt = now
  }
  state.updatedAt = now
  if (state.status !== "cancelled") state.status = deriveRunStatus(state)
  return affected
}

export const saveRunState = (root: string, state: RunState) =>
  writeJsonAtomic(activeRunFile(root, state.teamName), state)

export async function loadRunState(root: string, teamName: string, tolerateCorrupt = false): Promise<RunState | undefined> {
  const state = await readJsonIfExists<RunState>(activeRunFile(root, teamName), tolerateCorrupt)
  if (state && (!state.nodes || typeof state.nodes !== "object")) {
    if (tolerateCorrupt) return undefined
    throw new Error(`Invalid RunState for team "${teamName}".`)
  }
  return state
}

/** Archive a run state and remove active_run.json only if it still matches this runId. */
export async function archiveRunState(root: string, teamName: string, state: RunState): Promise<string> {
  const safeTeam = assertSafeName(teamName, "team name")
  const dest = path.join(root, ".opencode", "teams", safeTeam, "runs", `${assertSafeName(state.runId, "runId")}.json`)
  await writeJsonAtomic(dest, state)
  const cur = await loadRunState(root, safeTeam, true)
  if (cur?.runId === state.runId) await removeIfExists(activeRunFile(root, safeTeam))
  return dest
}
