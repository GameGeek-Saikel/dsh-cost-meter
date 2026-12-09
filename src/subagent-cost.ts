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
 * 2. **Ledger read** — a resident child's registered projection, otherwise a
 *    COLD restore over its stored log through the session query service
 *    (`readSession` + `sessionProjections.restore`: the framework's own
 *    checkpoint-plus-tail recipe). A freshly restarted process holds no live
 *    session at all, which is exactly the case where counting only resident
 *    children reported zero subagents for a conversation full of them.
 *
 * The runtime fallback for a deployment that mounts no `subagents` service
 * walks the live agent registry by the durable `parentSession` lineage every
 * session header records. It does not use `agents.isOwnedBy`: DSH 0.2.1-rc.3
 * removed that method, and calling it made the whole route answer "no
 * subagents" whenever a live agent outside the durable listing existed.
 *
 * @module @gamegeek-saikel/dsh-cost-meter/subagent-cost
 */

import type { Session, SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import type { ProjectionSnapshot } from '@deepseek-ai/dsh-session-projection'
import type { SessionCostTotals, SubagentCost } from './types.ts'

/** One live agent as the fallback walk needs it. */
export interface SubagentAgent {
  readonly session: Session
  /** Current lifecycle state; `running` while the Agent is inside a turn. */
  readonly status?: string
}

/**
 * The subset of the agents service the fallback walk needs. Membership comes
 * from each Session's `parentSession` header, not from a runtime ownership
 * query: DSH 0.2.1-rc.3 removed `AgentRegistry.isOwnedBy()`.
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

/**
 * The subset of the sessionProjections service the aggregation needs: the live
 * read face plus the cold `restore` face when the registry exposes it.
 */
export interface SubagentProjectionsService {
  snapshot(session: Session): ProjectionSnapshot
  /**
   * Restore one projection cut from stored events without a live session.
   * @param checkpoint - persisted rows, or `{}` for a full fold.
   * @param events - stored events from `baseSeq`, in seq order.
   * @param baseSeq - the seq `events` starts at.
   * @param header - the stored session header.
   * @param inheritedEventCount - exact fork-inherited prefix length.
   * @returns the restored snapshot.
   */
  restore?(
    checkpoint: Record<string, unknown>,
    events: readonly SessionEvent[],
    baseSeq: unknown,
    header: SessionHeader,
    inheritedEventCount: unknown,
  ): { snapshot: ProjectionSnapshot }
}

/**
 * The subset of the sessionQuery service the aggregation needs to read one
 * stored subagent log. Only `readSession` is consulted; a deployment whose
 * query engine does not answer it simply has no cold-ledger source.
 */
export interface SubagentQueryService {
  readSession(sessionId: string): Promise<{ session: SessionHeader; inheritedEventCount: unknown; events: SessionEvent[] }>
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
 * Fold one stored subagent log into its ledger totals through the framework's
 * own cold-read recipe: an empty checkpoint at seq 0, every stored event, and
 * the exact inherited cut. Cached briefly so the route's poll cadence does not
 * refold unchanged logs.
 * @param sessionId - the subagent session to read.
 * @param query - the session query service.
 * @param projections - the projection registry (live + restore face).
 * @param projectionKey - the currency-specific ledger key.
 * @returns the restored totals, or undefined without a cold-read seam.
 */
async function readColdLedger(
  sessionId: string,
  query: SubagentQueryService | undefined,
  projections: SubagentProjectionsService,
  projectionKey: 'sessionCost' | 'sessionCostUsd',
): Promise<SessionCostTotals | undefined> {
  if (query === undefined || typeof query.readSession !== 'function') return undefined
  if (typeof projections.restore !== 'function') return undefined

  const cached = coldLedgerCache.get(sessionId)
  if (cached !== undefined && Date.now() - cached.at < COLD_LEDGER_TTL_MS) return cached.totals

  const log = await query.readSession(sessionId)
  // The stored log starts at its own seq 0, so an empty checkpoint and
  // `baseSeq` 0 fold every registered unit from `init` across the whole log —
  // the exact same `apply` path a live session runs.
  const restored = projections.restore({}, log.events, 0, log.session, log.inheritedEventCount)
  const value = restored.snapshot.values[projectionKey] as { totals?: SessionCostTotals } | undefined
  const totals = value?.totals
  if (totals === undefined) return undefined

  coldLedgerCache.set(sessionId, { totals, asOfSeq: Number(restored.snapshot.asOfSeq), at: Date.now() })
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
  projectionKey: 'sessionCost' | 'sessionCostUsd',
): SessionCostTotals | undefined {
  if (session === undefined) return undefined
  let snapshot: ProjectionSnapshot
  try {
    snapshot = projections.snapshot(session)
  } catch {
    // A session whose fold throws must not take down the whole aggregation.
    return undefined
  }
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
 * @param query - the session query service (cold-ledger source), when mounted.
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
  projectionKey: 'sessionCost' | 'sessionCostUsd',
  query: SubagentQueryService | undefined,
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
        totals = await readColdLedger(sessionId, query, projections, projectionKey)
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
  projectionKey: 'sessionCost' | 'sessionCostUsd',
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
 * projection, a stored one through the cold restore), then the live runtime
 * ownership walk for whatever the listing could not reach.
 * @param rootSessionId - the root conversation's session id.
 * @param agents - the agents service (live registry).
 * @param sessions - the sessions service (session store).
 * @param projections - the sessionProjections service.
 * @param projectionKey - the currency-specific ledger key.
 * @param subagents - the subagents service; omitted, only the runtime walk runs.
 * @param query - the session query service; omitted, cold children are skipped.
 * @returns one entry per descendant with a priced or unpriced ledger; empty
 *   when the conversation has no subagents.
 */
export async function collectSubagentCosts(
  rootSessionId: string,
  agents: SubagentAgentsService | undefined,
  sessions: SubagentSessionsService,
  projections: SubagentProjectionsService,
  projectionKey: 'sessionCost' | 'sessionCostUsd' = 'sessionCost',
  subagents?: SubagentTreeService,
  query?: SubagentQueryService,
): Promise<SubagentCost[]> {
  let durable: SubagentCost[] = []
  if (subagents !== undefined) {
    try {
      durable = await collectDurableSubagentCosts(rootSessionId, subagents, sessions, projections, projectionKey, query, agents)
    } catch {
      // A listing failure (no session query, a cancelled read, corrupt log)
      // must not hide the subagents the live registry can still prove.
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
