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
}

declare module 'claude-code' {
  interface PluginState {
    decisions: {
      items: Item[]
      open: string | null
      commenting: string | null
      activity: Record<string, Activity>
      tick: number
      meter: Meter | null
    }
  }
}
