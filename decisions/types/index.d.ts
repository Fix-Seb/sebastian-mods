export type Kind = 'decide' | 'do' | 'send' | 'later'

export type Option = { label: string; effect?: string; recommended?: boolean }

export type Item = {
  id: string
  kind: Kind
  title: string
  why?: string
  recommendation?: string
  options?: Option[]
  next?: string
  steps?: string
  links?: string
  source?: string
  answer?: string
  note?: string
  /** Set on another session's card as the master view shows it. */
  origin?: { sid: string; session: string; id: string }
}

/** What one subagent did, from its tool calls. */
export type Activity = { first: number; at: number; calls: number; last: string; hits: number[] }

/** Context fill, plan-limit windows and cost, as the status line has them. */
export type Meter = {
  pct: number
  limits: { label: string; pct: number; resets?: string }[]
  usd?: number
  /** Turns until auto-compaction at the recent growth rate. */
  turnsLeft?: number
  /** Biggest context categories, % of the window. */
  parts: { name: string; pct: number }[]
  compactAt?: number
  /** Auto-compaction threshold, % of the window (the Herdr panel's marker). */
  compactPct?: number
}

/** One agent of a session, as it publishes it for the master view. */
export type AgentSnap = { description: string; status: string; last?: string; at?: number }

/** What each session keeps in the store under `session:<id>`, refreshed every 15 s. */
export type Snapshot = {
  at: number
  /** The workspace folder's name. */
  name: string
  /** The chat's own name (`/rename`, else the engine's title); absent until a prompt or start carries one. */
  title?: string
  /** When the session began: a stable sort key that heartbeats never change. */
  started?: number
  items: Item[]
  agents: AgentSnap[]
  ended?: boolean
}

/** A session ListAgents can reach: local peers, cloud and Remote Control sessions. */
export type Reachable = { name: string; kind: string; status?: string }

declare module 'claude-code' {
  interface PluginState {
    decisions: {
      items: Item[]
      open: string | null
      commenting: string | null
      activity: Record<string, Activity>
      tick: number
      meter: Meter | null
      master: boolean
      peers: Record<string, Snapshot>
      reachable: Reachable[]
      sent: Record<string, { answer: string; note?: string }>
      title: string | null
    }
  }
}
