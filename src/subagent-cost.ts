/**
 * Subagent cost aggregation: enumerates every subagent session below one root
 * conversation and folds each one's `sessionCost` projection totals into a
 * flat list the route serves to the browser. The client shows the combined
 * conversation spend (root + every nesting level) and a per-subagent
 * breakdown.
 *
 * Two seams, in this order:
 *
 * 1. **Enumeration** — the durable, session-backed subagent tree
 *    (`subagents.listDescendants`, the same listing the product's own subagent
 *    catalog uses): it walks `parentSession` lineage recorded on every session
 *    header, so a subagent that delegates further, a one-shot child, and a
 *    child whose Agent was unloaded are all found at any depth.
 * 2. **Ledger read** — a resident child's registered projection, otherwise the
 *    stored log opened for reading through `ctx.sessionData` and folded by
 *    `ctx.sessionProjections.getProjections`. A freshly restarted process
 *    holds no live session at all, which is exactly the case where counting
 *    only resident children reported zero subagents for a conversation full of
 *    them.
 *
 * The runtime fallback for a deployment that mounts no `subagents` service
 * walks the live agent registry by the durable `parentSession` lineage every
 * session header records. It never asks the registry for ownership: that query
 * is gone, and relying on it made the whole route answer "no subagents"
 * whenever a live agent outside the durable listing existed.
 *
 * @module @gamegeek-saikel/dsh-cost-meter/subagent-cost
 */

import type { Session } from '@deepseek-ai/dsh-session'
import type { ReadonlySessionData } from '@deepseek-ai/dsh-session-data'
import type { ProjectionSnapshot } from '@deepseek-ai/dsh-session-projection'
import type { SessionCostTotals, SubagentCost } from './types.ts'

/** The two currency ledgers this module reads. */
type LedgerKey = 'sessionCost' | 'sessionCostUsd'

/** One live agent as the fallback walk needs it. */
export interface SubagentAgent {
  readonly session: Session
  /** Current lifecycle state; `running` while the Agent is inside a turn. */
  readonly status?: string
}

/**
 * The subset of the agents service the fallback walk needs. Membership comes
 * from each Session's `parentSession` header, not from a runtime ownership
 * query.
 */
export interface SubagentAgentsService {
  get(id: string): SubagentAgent | undefined
  list(): SubagentAgent[]
}

/** The subset of the sessions service the aggregation needs. */
export interface SubagentSessionsService {
  get(id: string): Session | undefined
  list(): Session[]
}

/** The subset of the sessionProjections service the aggregation needs. */
export interface SubagentProjectionsService {
  /**
   * Read one projection cut for a live Session or stored Session data.
   * @param subject - the Session, or the read-only data opened from storage.
   * @param keys - the keys to fold; omitted folds every registered unit.
   * @returns the snapshot over the subject's log.
   */
  getProjections(subject: Session | ReadonlySessionData, keys?: readonly LedgerKey[]): ProjectionSnapshot
}

/**
 * The subset of the sessionData service the aggregation needs to read one
 * stored subagent log. A deployment without a `sessionData` provider simply
 * has no cold-ledger source.
 */
export interface SubagentSessionDataService {
  open(sessionId: string, options: { mode: 'read' }): Promise<ReadonlySessionData>
}

/** One session-backed descendant row of the product's subagent listing. */
interface SubagentDescendantEntry {
  readonly kind: 'child' | 'diagnostic'
  readonly id: unknown
  readonly label?: string
  /** The child's own name (DSH catalog version 3 and later). */
  readonly name?: string
  /** Slash-separated names from the requested root, when known. */
  readonly path?: string
  readonly parentId?: unknown
  readonly depth?: number
}

/**
 * The subset of the subagents service the durable enumeration needs. The real
 * service answers with branded `SessionId` values and takes one, so the
 * interface stays permissive at both ends.
 */
export interface SubagentTreeService {
  listDescendants(rootSessionId: string, signal?: AbortSignal): Promise<readonly SubagentDescendantEntry[]>
}

const ZERO_TOTALS: SessionCostTotals = {
  uncachedCost: 0,
  cacheReadCost: 0,
  outputCost: 0,
  cost: 0,
  pricedSteps: 0,
  unpricedSteps: 0,
  steps: 0,
  webCost: 0,
  searchRequests: 0,
  fetchRequests: 0,
}

/** One cold session's folded ledger, with the log watermark it describes. */
interface ColdLedger {
  /** Totals of the restored cut. */
  readonly totals: SessionCostTotals
  /** The restored cut's watermark (never read today; kept for diagnostics). */
  readonly asOfSeq: number
  /** Epoch millis when this fold was computed. */
  readonly at: number
}

/** How long a cold fold is reused before the persisted log is read again. */
const COLD_LEDGER_TTL_MS = 30_000
/** How many cold folds stay cached across requests. */
const COLD_LEDGER_CACHE_LIMIT = 256

/** Cross-request cold-ledger cache, keyed by session id, insertion-ordered. */
const coldLedgerCache = new Map<string, ColdLedger>()

/**
 * Drop every cached cold fold. The cache is process-global and keyed by
 * session id; tests (and any caller that knowingly replaced a session log)
 * use this instead of compensating with synthetic ids.
 */
export function resetColdLedgerCache(): void {
  coldLedgerCache.clear()
}

/**
 * Fold one stored subagent log into its ledger totals: open its data for
 * reading and fold the requested projection unit over that snapshot. Cached
 * briefly so the route's poll cadence does not refold unchanged logs.
 * @param sessionId - the subagent session to read.
 * @param sessionData - the session data service that opens stored logs.
 * @param projections - the projection registry.
 * @param projectionKey - the currency-specific ledger key.
 * @returns the restored totals, or undefined without a cold-read seam.
 */
async function readColdLedger(
  sessionId: string,
  sessionData: SubagentSessionDataService | undefined,
  projections: SubagentProjectionsService,
  projectionKey: LedgerKey,
): Promise<SessionCostTotals | undefined> {
  if (sessionData === undefined || typeof sessionData.open !== 'function') return undefined

  const cached = coldLedgerCache.get(sessionId)
  if (cached !== undefined && Date.now() - cached.at < COLD_LEDGER_TTL_MS) return cached.totals

  // A read open restores the stored rows and hands back a snapshot of the
  // complete log, so the unit folds from `init` exactly as it would live.
  const data = await sessionData.open(sessionId, { mode: 'read' })
  const snapshot = projections.getProjections(data, [projectionKey])
  if (snapshot.error !== undefined) throw snapshot.error
  const value = snapshot.values[projectionKey] as { totals?: SessionCostTotals } | undefined
  const totals = value?.totals
  if (totals === undefined) return undefined

  coldLedgerCache.set(sessionId, { totals, asOfSeq: Number(snapshot.asOfSeq), at: Date.now() })
  if (coldLedgerCache.size > COLD_LEDGER_CACHE_LIMIT) {
    const oldest = coldLedgerCache.keys().next()
    if (!oldest.done) coldLedgerCache.delete(oldest.value)
  }
  return totals
}

/** Resolve the ledger of one resident session, or undefined when it carries none. */
function liveTotalsOf(
  session: Session | undefined,
  projections: SubagentProjectionsService,
  projectionKey: LedgerKey,
): SessionCostTotals | undefined {
  if (session === undefined) return undefined
  let snapshot: ProjectionSnapshot
  try {
    snapshot = projections.getProjections(session, [projectionKey])
  } catch {
    // A session whose fold throws must not take down the whole aggregation.
    return undefined
  }
  if (snapshot.error !== undefined) return undefined
  return snapshot.values[projectionKey]?.totals
}

/** Index the live session store by id, so the durable walk resolves rows cheaply. */
function liveSessionsById(sessions: SubagentSessionsService): Map<string, Session> {
  const index = new Map<string, Session>()
  for (const session of sessions.list()) {
    const id = String(session.id)
    if (!index.has(id)) index.set(id, session)
  }
  return index
}

/**
 * Fold the durable subagent tree into cost rows: the live ledger when the
 * child is resident, else its persisted-log restore. A `diagnostic` row names
 * no interpreted child and is skipped.
 * @param rootSessionId - the root conversation's session id.
 * @param subagents - the subagents service (durable tree enumeration).
 * @param sessions - the sessions service (live session store).
 * @param projections - the sessionProjections service.
 * @param projectionKey - the currency-specific ledger key.
 * @param sessionData - the session data service (cold-ledger source), when mounted.
 * @param agents - the agents service, read for each child's running state;
 *   omitted rows carry no `active` flag.
 * @returns one entry per descendant that has a ledger.
 * @throws whatever the listing throws; the caller decides the fallback.
 */
async function collectDurableSubagentCosts(
  rootSessionId: string,
  subagents: SubagentTreeService,
  sessions: SubagentSessionsService,
  projections: SubagentProjectionsService,
  projectionKey: LedgerKey,
  sessionData: SubagentSessionDataService | undefined,
  agents: SubagentAgentsService | undefined,
): Promise<SubagentCost[]> {
  const entries = await subagents.listDescendants(rootSessionId)
  if (entries.length === 0) return []

  const live = liveSessionsById(sessions)
  const result: SubagentCost[] = []
  const seen = new Set<string>()
  for (const entry of entries) {
    // A `diagnostic` row names a candidate the product's listing could not
    // interpret; only interpreted children carry costs.
    if (entry.kind === 'diagnostic') continue
    const sessionId = String(entry.id)
    if (sessionId.length === 0 || sessionId === rootSessionId || seen.has(sessionId)) continue
    seen.add(sessionId)

    let totals = liveTotalsOf(live.get(sessionId), projections, projectionKey)
    if (totals === undefined) {
      try {
        totals = await readColdLedger(sessionId, sessionData, projections, projectionKey)
      } catch {
        // One unreadable log (damaged, pruned, or a cancelled read) must not
        // hide the other children's costs.
        totals = undefined
      }
    }
    if (totals === undefined) continue

    const label = entryLabel(entry)
    result.push({
      sessionId,
      ...(entry.parentId === undefined ? {} : { parentId: String(entry.parentId) }),
      depth: entry.depth ?? 1,
      ...(label === undefined ? {} : { label }),
      ...(agents?.get(sessionId)?.status === 'running' ? { active: true } : {}),
      totals,
    })
  }
  return result
}

/**
 * The display label of one durable row: the catalog label when it carries
 * one, otherwise the root-relative name path, otherwise the child's own name.
 * @param entry - one durable descendant row.
 * @returns the label, or undefined when the row carries no naming fact.
 */
function entryLabel(entry: SubagentDescendantEntry): string | undefined {
  return entry.label ?? entry.path ?? entry.name
}

/**
 * Walk the live agent registry by durable parent lineage (breadth-first) for
 * deployments that mount no subagents service. Only sessions classified
 * `origin: 'subagent'` join the walk, so an ordinary fork that also records
 * `parentSession` or an unrelated live conversation never enters the totals.
 * Rows the durable listing already served are traversed but not reported twice.
 * @param rootSessionId - the root conversation's session id.
 * @param agents - the agents service (live registry).
 * @param sessions - the sessions service.
 * @param projections - the sessionProjections service.
 * @param projectionKey - the currency-specific ledger key.
 * @param already - session ids the durable listing already served.
 * @returns one entry per newly discovered descendant that has a ledger.
 */
function collectRuntimeSubagentCosts(
  rootSessionId: string,
  agents: SubagentAgentsService,
  sessions: SubagentSessionsService,
  projections: SubagentProjectionsService,
  projectionKey: LedgerKey,
  already: ReadonlySet<string>,
): SubagentCost[] {
  const rootAgent = agents.get(rootSessionId)
  if (rootAgent === undefined) return []

  const childrenOf = new Map<string, SubagentAgent[]>()
  for (const agent of agents.list()) {
    const session = agent.session
    if (session === undefined) continue
    if (session.header.origin !== 'subagent') continue
    const parentId = session.header.parentSession
    if (parentId === undefined) continue
    const key = String(parentId)
    const siblings = childrenOf.get(key)
    if (siblings === undefined) childrenOf.set(key, [agent])
    else siblings.push(agent)
  }

  const result: SubagentCost[] = []
  const queued = new Set<string>([rootSessionId])
  const queue: { id: string; depth: number }[] = [{ id: rootSessionId, depth: 0 }]
  while (queue.length > 0) {
    const parent = queue.shift()!
    for (const agent of childrenOf.get(parent.id) ?? []) {
      const session = agent.session
      const sessionId = String(session.id)
      if (queued.has(sessionId)) continue
      queued.add(sessionId)
      const depth = parent.depth + 1
      queue.push({ id: sessionId, depth })
      // A durable row already reports this child; only its descendants are new.
      if (already.has(sessionId)) continue
      const totals = liveTotalsOf(sessions.get(sessionId) ?? session, projections, projectionKey)
      if (totals === undefined) continue
      result.push({
        sessionId,
        parentId: parent.id,
        depth,
        ...(agent.status === 'running' ? { active: true } : {}),
        totals,
      })
    }
  }
  return result
}

/**
 * Collect every session-backed descendant of `rootSessionId` with its
 * anchored cost totals: the durable subagent tree first (nested, settled, and
 * cold children included — a resident child through its registered
 * projection, a stored one through a read open), then the live runtime
 * ownership walk for whatever the listing could not reach.
 * @param rootSessionId - the root conversation's session id.
 * @param agents - the agents service (live registry).
 * @param sessions - the sessions service (session store).
 * @param projections - the sessionProjections service.
 * @param projectionKey - the currency-specific ledger key.
 * @param subagents - the subagents service; omitted, only the runtime walk runs.
 * @param sessionData - the session data service; omitted, cold children are skipped.
 * @returns one entry per descendant with a priced or unpriced ledger; empty
 *   when the conversation has no subagents.
 */
export async function collectSubagentCosts(
  rootSessionId: string,
  agents: SubagentAgentsService | undefined,
  sessions: SubagentSessionsService,
  projections: SubagentProjectionsService,
  projectionKey: LedgerKey = 'sessionCost',
  subagents?: SubagentTreeService,
  sessionData?: SubagentSessionDataService,
): Promise<SubagentCost[]> {
  let durable: SubagentCost[] = []
  if (subagents !== undefined) {
    try {
      durable = await collectDurableSubagentCosts(rootSessionId, subagents, sessions, projections, projectionKey, sessionData, agents)
    } catch {
      // A listing failure (no session data provider, a cancelled read, a
      // corrupt log) must not hide the subagents the live registry can prove.
      durable = []
    }
  }
  if (agents === undefined) return durable
  const already = new Set(durable.map(entry => entry.sessionId))
  let runtime: SubagentCost[] = []
  try {
    runtime = collectRuntimeSubagentCosts(rootSessionId, agents, sessions, projections, projectionKey, already)
  } catch {
    // The durable listing stays authoritative: a registry walk that cannot
    // answer (an unmounted or changed agents service) must never discard the
    // rows the listing already proved.
    runtime = []
  }
  return [...durable, ...runtime]
}

/** Sum several totals into one (empty list → the zero totals). */
export function sumTotals(totals: readonly SessionCostTotals[]): SessionCostTotals {
  const sum = { ...ZERO_TOTALS }
  for (const totalsEntry of totals) {
    sum.uncachedCost += totalsEntry.uncachedCost
    sum.cacheReadCost += totalsEntry.cacheReadCost
    sum.outputCost += totalsEntry.outputCost
    sum.cost += totalsEntry.cost
    sum.pricedSteps += totalsEntry.pricedSteps
    sum.unpricedSteps += totalsEntry.unpricedSteps
    sum.steps += totalsEntry.steps
    sum.webCost = (sum.webCost ?? 0) + (totalsEntry.webCost ?? 0)
    sum.searchRequests = (sum.searchRequests ?? 0) + (totalsEntry.searchRequests ?? 0)
    sum.fetchRequests = (sum.fetchRequests ?? 0) + (totalsEntry.fetchRequests ?? 0)
  }
  return sum
}
