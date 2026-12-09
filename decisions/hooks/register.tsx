import { atom, read, update } from 'claude-code'
import type { AgentInfo, Register } from 'claude-code'

import type { Activity, AgentSnap, Item, Kind, Meter, Option, Reachable, Ship, ShipKind, Snapshot } from '../types'

const PANE = 'decisions'
const TITLE = 'Needs you'
const TOOL = 'mcp__decisions__item'
const STALE_MS = 3 * 60_000
const BUCKET_MS = 30_000
const BUCKETS = 10 // sparkline covers the last 5 minutes
const SPARK = '▁▂▃▄▅▆▇█'
const KEEP_SESSIONS = 20
const BEAT_MS = 15_000
const LIVE_MS = 60_000 // a session that has not published for this long is gone

const items = atom({ plugin: 'decisions', key: 'items' } as const, [])
const open = atom({ plugin: 'decisions', key: 'open' } as const, null)
const commenting = atom({ plugin: 'decisions', key: 'commenting' } as const, null)
const activity = atom({ plugin: 'decisions', key: 'activity' } as const, {})
const tick = atom({ plugin: 'decisions', key: 'tick' } as const, 0)
const meter = atom({ plugin: 'decisions', key: 'meter' } as const, null)
const master = atom({ plugin: 'decisions', key: 'master' } as const, false)
const peers = atom({ plugin: 'decisions', key: 'peers' } as const, {})
const reachable = atom({ plugin: 'decisions', key: 'reachable' } as const, [])
const sent = atom({ plugin: 'decisions', key: 'sent' } as const, {})
const title = atom({ plugin: 'decisions', key: 'title' } as const, null)
const ship = atom({ plugin: 'decisions', key: 'ship' } as const, [])

const KINDS: Record<Kind, { label: string; icon: string; color: string }> = {
  decide: { label: 'To decide', icon: '◆', color: 'warning' },
  do: { label: 'Your turn', icon: '▸', color: 'suggestion' },
  send: { label: 'To send', icon: '→', color: 'claude' },
  later: { label: 'Later', icon: '◷', color: 'subtle' },
}
const ORDER: Kind[] = ['decide', 'do', 'send', 'later']

const STATUS: Record<string, { icon: string; color: string; rank: number }> = {
  waiting: { icon: '◐', color: 'warning', rank: 0 },
  running: { icon: '●', color: 'success', rank: 1 },
  pending: { icon: '○', color: 'subtle', rank: 2 },
  idle: { icon: '◌', color: 'subtle', rank: 3 },
  failed: { icon: '✕', color: 'error', rank: 4 },
  killed: { icon: '✕', color: 'subtle', rank: 5 },
  completed: { icon: '✓', color: 'subtle', rank: 6 },
}

// What each kind must carry, so a card explains itself without the conversation.
const REQUIRED: Record<Kind, (keyof Item)[]> = {
  decide: ['why', 'recommendation', 'options', 'next'],
  do: ['why', 'steps'],
  send: ['why', 'steps'],
  later: ['why', 'next'],
}

const optionsOf = (item: Item): Option[] =>
  (item.options ?? []).map(o => (typeof o === 'string' ? { label: o } : o))

/** Display order: open cards by kind, then answered ones; oldest first. Position + 1 is the number shown. */
const ordered = (list: Item[]) => [false, true].flatMap(done => ORDER.flatMap(k => list.filter(i => i.kind === k && !i.answer === !done)))

/** Widest the pane's content grows: past this, lines get too long to read and controls drift from their text. */
const MEASURE = 100

/** How the pane lays out at a size: width-driven steps, plus a comment field that grows with the height. */
export const fit = (cols: number, rows: number) => {
  const narrow = cols < 48
  const padX = narrow ? 1 : 2
  // Below the cap the content fills the pane as before; only past it is a width set.
  const width = cols > MEASURE ? MEASURE : undefined
  // Narrow wraps a comment onto more lines, so it gets one more row.
  const inputRows = Math.max(3, Math.min(8, Math.floor(rows / 8) + (narrow ? 1 : 0)))
  return { narrow, wide: cols >= 80, padX, width, room: Math.min(cols, MEASURE) - padX * 2, indent: narrow ? 1 : 2, inputRows }
}

const summary = (list: Item[]) =>
  ORDER.map(k => [k, list.filter(i => i.kind === k && !i.answer).length] as const)
    .filter(([, n]) => n > 0)
    .map(([k, n]) => `${n} ${KINDS[k].label.toLowerCase()}`)
    .join('  ·  ')

const check = (a: Partial<Item>): string | undefined => {
  if (!a.kind || !KINDS[a.kind] || !a.title) return 'add needs kind and title.'
  const missing = REQUIRED[a.kind].filter(f => !a[f] || (Array.isArray(a[f]) && !(a[f] as unknown[]).length))
  if (missing.length) return `A ${a.kind} card needs: ${missing.join(', ')}. Write it so the person can act without scrolling back.`
  if (a.kind === 'decide') {
    const opts = optionsOf(a as Item)
    if (opts.length < 2) return 'A decide card needs at least two options.'
    if (opts.some(o => !o.effect)) return 'Every option needs an effect: what happens if they pick it.'
  }
}

const base = (p: unknown) => (typeof p === 'string' ? p.split('/').pop() : undefined)

/** How a session is named to others: its chat name, or folder plus short id so two chats in one folder differ. */
const label = (sid: string, s: Pick<Snapshot, 'name' | 'title'>) => (s.title ? `${s.title} · ${s.name}` : `${s.name} · ${sid.slice(0, 4)}`)

/** Keeps the chat's name as the classic start and prompt events carry it. */
async function named($: any, e: { session_title?: string }) {
  const t = e.session_title?.trim()
  if (t && t !== (await read($, title))) await update($, title, () => t)
}

/** What every snapshot carries besides its content: the chat's name and when it began. */
async function who($: any): Promise<Pick<Snapshot, 'title' | 'started'>> {
  const t = await read($, title)
  const started = await $.session.usage().then((u: { startedAt: number }) => u.startedAt, () => undefined)
  return { ...(t ? { title: t } : {}), ...(started ? { started } : {}) }
}

/** One short line of what a tool call is doing. */
const describe = (e: Record<string, unknown>): string => {
  const t = String(e.tool)
  const arg =
    (typeof e.description === 'string' && e.description) ||
    base(e.file_path) || base(e.path) ||
    (typeof e.pattern === 'string' && `"${e.pattern}"`) ||
    (typeof e.url === 'string' && e.url) ||
    (typeof e.command === 'string' && e.command) ||
    (typeof e.query === 'string' && e.query) || ''
  const name = t.startsWith('mcp__') ? t.split('__').slice(1).join(' ') : t
  return `${name} ${arg}`.trim().slice(0, 120)
}

const ago = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)}s` : ms < 3_600_000 ? `${Math.round(ms / 60_000)}m` : `${(ms / 3_600_000).toFixed(1)}h`)

const spark = (a: Activity, now: number) => {
  const cur = Math.floor(now / BUCKET_MS)
  const counts = Array.from({ length: BUCKETS }, (_, n) => a.hits.filter(h => h === cur - BUCKETS + 1 + n).length)
  const max = Math.max(1, ...counts)
  return counts.map(c => (c === 0 ? '·' : SPARK[Math.min(7, Math.round((c / max) * 7))])).join('')
}

const isLive = (a: { status: string }) => a.status === 'running' || a.status === 'waiting' || a.status === 'pending'

// Each session keeps its own key, so --continue / --resume brings its cards back,
// and a master session reads every other one. One key each: concurrent writes never collide.
async function save($: any, extra?: Partial<Snapshot>) {
  const sid = await $.session.id()
  const acts = await read($, activity)
  const agents: AgentSnap[] = (await $.agent.list()).filter(isLive).map((a: AgentInfo) => {
    const act = acts[a.id]
    return { description: a.description || a.name || a.type, status: a.status, ...(act ? { last: act.last, at: act.at } : {}) }
  })
  const snap: Snapshot = { at: Date.now(), name: base(await $.session.root()) ?? sid.slice(0, 8), ...(await who($)), items: await read($, items), agents, ship: await read($, ship), ...extra }
  await $.store.set(`session:${sid}`, snap)
  await publish($, snap.ended === true)
}

// The old single `sessions` key becomes one key per session; then the 20 newest are kept.
async function tidy($: any) {
  const old = (await $.store.get('sessions')) as Record<string, { at: number; items: Item[] }> | undefined
  if (old) {
    const have = await $.store.keys()
    for (const [sid, s] of Object.entries(old))
      if (!have.includes(`session:${sid}`)) await $.store.set(`session:${sid}`, { at: s.at, name: sid.slice(0, 8), items: s.items, agents: [], ended: true })
    await $.store.delete('sessions')
  }
  const all = await snapshots($)
  for (const [sid] of all.sort((x, y) => y[1].at - x[1].at).slice(KEEP_SESSIONS)) await $.store.delete(`session:${sid}`)
}

async function snapshots($: any): Promise<[string, Snapshot][]> {
  const keys = ((await $.store.keys()) as string[]).filter(k => k.startsWith('session:'))
  const out: [string, Snapshot][] = []
  for (const k of keys) {
    const s = (await $.store.get(k)) as Snapshot | undefined
    if (s) out.push([k.slice('session:'.length), s])
  }
  return out
}

// Master view: every other live session's snapshot, and every session ListAgents can reach.
let beats = 0
async function refresh($: any) {
  if (!(await read($, master))) return
  const sid = await $.session.id()
  const now = Date.now()
  const live = (await snapshots($)).filter(([id, s]) => id !== sid && !s.ended && now - s.at < LIVE_MS)
  // Stable order: by start, then id; never by the last heartbeat.
  live.sort(([x, a], [y, b]) => (a.started ?? 0) - (b.started ?? 0) || x.localeCompare(y))
  await update($, peers, () => Object.fromEntries(live))
  // An answer shown ahead of the other session's next publish; dropped once its card is gone.
  const known = new Set(live.flatMap(([id, s]) => s.items.map(i => `${id}:${i.id}`)))
  await update($, sent, all => Object.fromEntries(Object.entries(all).filter(([k]) => known.has(k))))
  if (beats++ % 4 !== 0) return // ponytail: ListAgents every 4th beat (~1 min); it may ask the cloud
  const r = await $.tool.call({ tool: 'ListAgents' }).catch(() => undefined)
  const sections = (r?.result as { sections?: { kind: string; rows: { name?: string; id?: string; status?: string }[] }[] })?.sections
  if (sections)
    await update($, reachable, () => sections.flatMap(s => s.rows.map(row => ({ name: row.name ?? row.id ?? '?', kind: s.kind, ...(row.status ? { status: row.status } : {}) }))))
}

// What the master sends back, and the owner reads: "[item 3] Title → Choice" or "[item 3] Title — comment: …".
const ANSWER = /\[item (\d+)\] .*?(?: — comment: ([\s\S]+)| → (.+))$/

// Comment drafts by card id: survive redraws, Back and Cancel; module-level so typing never redraws.
const drafts = new Map<string, string>()

/** Marks a card of this session answered and hands the answer to the model: the pane's and Herdr's path. */
async function deliver($: any, item: Item, choice: string, note?: string) {
  const msg = note ? `[item ${item.id}] ${item.title} — comment: ${note}` : `[item ${item.id}] ${item.title} → ${choice}`
  await update($, items, l => l.map(i => (i.id === item.id ? { ...i, answer: note ? i.answer ?? 'comment' : choice, note } : i)))
  await save($)
  await $.prompt.submit({ text: msg, asUser: true })
}

// ── Herdr bridge (from Paolo Caesar's radar) ─────────────────
// Inside Herdr (HC_TERMINAL_ID set) each session publishes its cards, agents and
// context to ~/.config/herdr-app/radar-bridge/sessions/<id>.json for the Herdr
// Radar panel, and reads the answers that panel writes to inbox/<id>.json.
// Without HC_TERMINAL_ID nothing here runs.
type InboxEntry = { n: number; id: string; choice?: string; note?: string }

let bridgeRoot: string | null | undefined
async function bridge($: any): Promise<string | null> {
  if (bridgeRoot !== undefined) return bridgeRoot
  // A host without env access counts as "not in Herdr".
  const terminal = await $.env.get('HC_TERMINAL_ID').catch(() => undefined)
  const home = await $.env.get('HOME').catch(() => undefined)
  bridgeRoot = terminal && home ? `${home}/.config/herdr-app/radar-bridge` : null
  return bridgeRoot
}

async function publish($: any, isEnded = false) {
  const root = await bridge($)
  if (!root) return
  const sid = await $.session.id()
  const now = Date.now()
  const acts = await read($, activity)
  const cur = Math.floor(now / BUCKET_MS)
  const all: AgentInfo[] = await $.agent.list()
  const shown = [...all.filter(isLive), ...all.filter(a => !isLive(a)).slice(-3)]
  const agents = shown.map(a => {
    const act = acts[a.id]
    return {
      id: a.id,
      name: a.description || a.name || a.type,
      status: a.status,
      ...(a.model ? { model: a.model.replace(/^claude-/, '').split('-')[0] } : {}),
      ...(a.parentId ? { parentId: a.parentId } : {}),
      ...(act ? { last: act.last, quietMs: now - act.at } : {}),
      ageMs: now - (act?.first ?? a.startTime),
      calls: act?.calls ?? 0,
      spark: Array.from({ length: BUCKETS }, (_, n) => act?.hits.filter(h => h === cur - BUCKETS + 1 + n).length ?? 0),
    }
  })
  const snapshot = {
    v: 1,
    sid,
    name: base(await $.session.root()) ?? sid.slice(0, 8),
    ...(await who($)),
    terminal: await $.env.get('HC_TERMINAL_ID'),
    at: now,
    ...(isEnded ? { ended: true } : {}),
    items: ordered(await read($, items)),
    agents,
    meter: await read($, meter),
    ship: await read($, ship),
  }
  await $.fs.write(`${root}/sessions/${sid}.json`, JSON.stringify(snapshot)).catch(() => undefined)
}

let inboxSeen: number | undefined
async function pollInbox($: any) {
  const root = await bridge($)
  if (!root) return
  const sid = await $.session.id()
  const path = `${root}/inbox/${sid}.json`
  if (!(await $.fs.exists(path).catch(() => false))) return
  let entries: InboxEntry[]
  try {
    entries = JSON.parse(await $.fs.read(path)) as InboxEntry[]
  } catch {
    return // mid-write; the next poll reads it whole
  }
  if (inboxSeen === undefined) inboxSeen = ((await $.store.get(`inbox:${sid}`)) as number | undefined) ?? 0
  const fresh = entries.filter(x => x.n > (inboxSeen ?? 0)).sort((x, y) => x.n - y.n)
  if (!fresh.length) return
  inboxSeen = fresh[fresh.length - 1]!.n
  await $.store.set(`inbox:${sid}`, inboxSeen)
  for (const x of fresh) {
    const item = (await read($, items)).find(i => i.id === x.id)
    if (!item || (item.answer && !x.note)) continue // a choice counts once; comments, as in the pane, any time
    await update($, open, o => (o === x.id ? null : o))
    await deliver($, item, x.choice ?? '', x.note)
  }
}

// ── Shipping ─────────────────────────────────────────────────
// What this chat shipped, from its own tool calls: pushes, PRs, merges, deploys.
// Inside Herdr the open PRs' CI, review and merge state come from `gh` every 60 s.
const SHIP_KEEP = 20
const GH_PR = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+?)\/pull\/(\d+)/
const words = (seg: string, after: string) => seg.split(/\s+/).slice(seg.split(/\s+/).indexOf(after) + 1).filter(w => !w.startsWith('-'))

/** One row per pattern, matched against each `&&` / `;` / `|` segment of a Bash command. Extend here. */
const SHIP: { kind: ShipKind; re: RegExp; read: (m: RegExpMatchArray, seg: string, out: string) => Partial<Ship> }[] = [
  { kind: 'push', re: /^git\b(?:\s+-C\s+\S+)?\s+push\b(?!.*\s(?:--dry-run|-n)\b)/, read: (_m, seg, out) => ({
    ref: out.match(/\s(\S+)\s+->\s+(\S+)/)?.[2] ?? words(seg, 'push').at(-1) ?? 'HEAD',
    repo: out.match(/To (?:https:\/\/|git@)?github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\s/)?.[1] }) },
  { kind: 'pr', re: /^gh\s+pr\s+create\b/, read: (_m, seg, out) => {
    const u = out.match(GH_PR)
    const title = seg.match(/(?:--title|-t)\s+["']([^"']+)/)?.[1]
    return { ...(u ? { ref: `#${u[2]}`, n: Number(u[2]), repo: u[1], url: u[0], pr: 'open' as const } : { ref: 'PR' }), ...(title ? { title } : {}) }
  } },
  { kind: 'merge', re: /^gh\s+pr\s+merge\b/, read: (_m, seg, out) => {
    const u = `${seg} ${out}`.match(GH_PR)
    const n = u ? Number(u[2]) : Number(words(seg, 'merge')[0]) || undefined
    const repo = u?.[1] ?? seg.match(/(?:--repo|-R)[\s=]+(\S+)/)?.[1]
    return { ref: n ? `#${n}` : 'PR', ...(n ? { n } : {}), ...(repo ? { repo } : {}), ...(/--auto\b/.test(seg) ? { auto: true } : {}) }
  } },
  { kind: 'deploy', re: /^gcloud\b.*?\brun\s+deploy\s+([\w-]+)/, read: m => ({ ref: `run ${m[1]}` }) },
  { kind: 'deploy', re: /^gcloud\b.*?\bfunctions\s+deploy\s+([\w-]+)/, read: m => ({ ref: `fn ${m[1]}` }) },
  { kind: 'deploy', re: /^(?:npx\s+)?vercel(?=\s*$|\s+(?:deploy\b|-))/, read: () => ({ ref: 'vercel' }) },
  { kind: 'deploy', re: /^(?:npx\s+)?firebase\s+deploy\b/, read: () => ({ ref: 'firebase' }) },
  { kind: 'deploy', re: /^(npm|pnpm)\s+run\s+deploy\b/, read: m => ({ ref: `${m[1]} deploy` }) },
]

type ToolDone = { tool_name: string; tool_input: unknown; tool_response?: unknown; error?: string; cwd?: string }

/** The shipping steps one finished tool call took; `failed` from PostToolUseFailure or an interrupted Bash. */
export function detect(e: ToolDone, failed: boolean, at = Date.now()): Ship[] {
  const r = e.tool_response as { stdout?: string; stderr?: string; interrupted?: boolean } | undefined
  const state = failed || r?.interrupted ? 'failed' : 'ok'
  const i = (e.tool_input ?? {}) as Record<string, unknown>
  if (/n8n/i.test(e.tool_name) && /activate|publish/i.test(e.tool_name) && !/unpublish|deactivate/i.test(e.tool_name))
    return [{ kind: 'deploy', ref: `n8n ${i.workflowId ?? i.id ?? i.name ?? 'workflow'}`, at, state }]
  if (e.tool_name !== 'Bash' || typeof i.command !== 'string') return []
  const out = failed ? String(e.error ?? '') : `${r?.stdout ?? ''}\n${r?.stderr ?? ''}`
  const found: Ship[] = []
  for (const raw of i.command.split(/&&|\|\||[;|\n]/)) {
    const seg = raw.trim().replace(/^(?:\w+=\S*\s+)+/, '')
    for (const p of SHIP) {
      const m = seg.match(p.re)
      if (m) found.push({ kind: p.kind, ref: '', at, state, ...p.read(m, seg, out) })
    }
  }
  return found.map(s => ((s.kind === 'pr' || s.kind === 'merge') && !s.repo && e.cwd ? { ...s, cwd: e.cwd } : s))
}

/** Adds steps to the list: a PR's repo carries over to its merge; a success clears the same step's earlier failure. */
export function record(list: Ship[], found: Ship[]): Ship[] {
  let next = list
  for (const s of found) {
    const known = s.n && !s.repo ? next.find(x => x.n === s.n && x.repo) : undefined
    const add = known ? { ...s, repo: known.repo, url: s.url ?? known.url } : s
    if (add.state === 'ok') next = next.filter(x => !(x.state === 'failed' && x.kind === add.kind && x.ref === add.ref))
    next = [...next, add]
  }
  return next.slice(-SHIP_KEEP)
}

/** CI from statusCheckRollup: no checks is no CI; skipped and neutral pass. */
const rollup = (checks: unknown): Ship['ci'] => {
  if (!Array.isArray(checks) || !checks.length) return undefined
  const word = (c: Record<string, unknown>) => String(c.conclusion || c.state || c.status || '').toUpperCase()
  if (checks.some(c => ['FAILURE', 'ERROR', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE'].includes(word(c)))) return 'fail'
  if (checks.some(c => (c.__typename === 'CheckRun' ? c.status !== 'COMPLETED' : ['PENDING', 'EXPECTED'].includes(String(c.state))))) return 'pending'
  return 'pass'
}

const prKey = (s: Ship) => `${s.repo ?? s.cwd}#${s.n}`

let shipPolling = false
/** Asks `gh` about every open PR this chat made or merged; stops at merged/closed. Silent when gh is missing or logged out. */
async function pollShip($: any) {
  if (shipPolling) return
  const open = new Map<string, Ship>()
  for (const s of await read($, ship))
    if ((s.kind === 'pr' || s.kind === 'merge') && s.state === 'ok' && s.n && s.pr !== 'merged' && s.pr !== 'closed') open.set(prKey(s), s)
  if (!open.size) return
  shipPolling = true
  try {
    for (const [key, s] of open) {
      const got = await $.process.run(
        ['gh', 'pr', 'view', String(s.n), '--json', 'state,mergedAt,reviewDecision,statusCheckRollup,url,title', ...(s.repo ? ['--repo', s.repo] : [])],
        { ...(!s.repo && s.cwd ? { cwd: s.cwd } : {}), timeoutMs: 15_000 },
      ).catch(() => undefined)
      if (!got || got.exitCode !== 0) continue
      let j: Record<string, unknown>
      try { j = JSON.parse(got.stdout) } catch { continue }
      const ci = rollup(j.statusCheckRollup)
      const st: Partial<Ship> = {
        pr: j.state === 'MERGED' ? 'merged' : j.state === 'CLOSED' ? 'closed' : 'open',
        ...(ci ? { ci } : {}),
        ...(j.reviewDecision ? { review: String(j.reviewDecision) } : {}),
        ...(typeof j.url === 'string' ? { url: j.url } : {}),
        ...(typeof j.title === 'string' ? { title: j.title } : {}),
      }
      await update($, ship, l => l.map(x => ((x.kind === 'pr' || x.kind === 'merge') && prKey(x) === key ? { ...x, ...st } : x)))
    }
  } finally {
    shipPolling = false
  }
}

async function track($: any, e: ToolDone, failed: boolean) {
  const found = detect(e, failed)
  if (!found.length) return
  await update($, ship, l => record(l, found))
  if (!(await bridge($))) return
  await publish($)
  if (found.some(s => s.n)) void pollShip($).then(() => publish($)).catch(() => undefined)
}

export const register: Register = on => {
  // Shipping: the chat's own pushes, PRs, merges and deploys, as they finish.
  on('classic.PostToolUse', async ($, e, next) => { await track($, e, false).catch(() => undefined); return next(e) })
  on('classic.PostToolUseFailure', async ($, e, next) => { await track($, e, true).catch(() => undefined); return next(e) })
  // The chat's name (`/rename`, else the engine's title) rides on the classic start and prompt events.
  on('classic.SessionStart', async ($, e, next) => { await named($, e); return next(e) })
  on('classic.UserPromptSubmit', async ($, e, next) => { await named($, e); return next(e) })
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'decisions', description: 'Open the Needs-you pane' })
    await $.command.register({ name: 'decisions-master', description: "Toggle master view: every local session's cards and agents in this pane" })
    await $.tool.register({
      name: 'item',
      isDeferred: false,
      description:
        "The person's Needs-you pane: every open decision, task for them, or message to send. " +
        'Whenever a reply asks the person to decide, do or send something, add it here instead of only in prose, ' +
        'and do not repeat open items in later replies. Subagents: add your own cards here for anything the person must decide or do. ' +
        'Each card must stand alone: plain words, no "as proposed". ' +
        'decide needs why, recommendation, options (label = the outcome, effect = what happens, one recommended) and next; ' +
        'do/send need why and steps; later needs why and next. Resolve it once settled. ' +
        'Style: Smart Brevity, short bullets, no filler. For do/send, steps are numbered and explicit, one action each: the exact URL, button label, field and value to paste, and end with a line "✅ Done when: …" saying how they can tell it worked. One step too many beats one too few. ' +
        'Answers and comments arrive as prompts starting with "[item <id>]", or as a message from the person\'s master session in the same form: act on both alike.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { enum: ['add', 'resolve', 'list'] },
          id: { type: 'string', description: 'resolve: the item id' },
          kind: { enum: ['decide', 'do', 'send', 'later'], description: 'decide = a choice, do = a manual step for them, send = a message to send, later = blocked on something' },
          title: { type: 'string', description: 'One short line; for decide, the question in plain words' },
          why: { type: 'string', description: 'Why now: what is broken, blocked or at stake (2-3 bullets)' },
          recommendation: { type: 'string', description: 'decide: what you recommend, spelled out, not by reference' },
          options: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                label: { type: 'string', description: 'The outcome, e.g. "Archive handled mails", never "OK"' },
                effect: { type: 'string', description: 'What happens if chosen, one line' },
                recommended: { type: 'boolean' },
              },
              required: ['label', 'effect'],
            },
          },
          next: { type: 'string', description: 'What happens after they answer: who does what, what stays untouched' },
          steps: { type: 'string', description: 'do/send: numbered steps, one action each, exact URLs/buttons/values, ending with "✅ Done when: …" (markdown)' },
          links: { type: 'string', description: 'Related items or blockers in words, e.g. "goes with the inbox decision", "after the fix PR merges"' },
          source: { type: 'string', description: 'Which agent or topic it came from (filled in for subagents)' },
        },
        required: ['action'],
      },
    })
    const sid = await $.session.id()
    await tidy($)
    const saved = (await $.store.get(`session:${sid}`)) as Snapshot | undefined
    if (saved?.items?.length && !(await read($, items)).length) await update($, items, () => saved.items)
    if (saved?.ship?.length && !(await read($, ship)).length) await update($, ship, () => saved.ship ?? [])
    if (await $.store.get(`master:${sid}`)) await update($, master, () => true)
    await save($)
    // Redraw the agent overview every 5 s so ages and staleness move.
    $.clock.every(5_000, () => void update($, tick, n => (n ?? 0) + 1))
    // Heartbeat: publish this session for any master, and as master read the others.
    $.clock.every(BEAT_MS, () => void save($).then(() => refresh($)))
    void refresh($)
    // Herdr panel only: ages and sparklines move every 3 s, answers arrive within 1.5 s.
    if (await bridge($)) {
      $.clock.every(3_000, () => void publish($))
      $.clock.every(1_500, () => void pollInbox($))
      // Open PRs' CI, review and merge state, from gh; only while the panel can show it.
      $.clock.every(60_000, () => void pollShip($))
    }
    void $.ui.open({ id: PANE, title: TITLE })
    await measure($)
    return next(e)
  })

  // A session that ends drops out of every master view at once.
  on('session.end', async ($, e, next) => {
    await save($, { ended: true })
    return next(e)
  })

  // An answer pressed in a master session lands on the card here too, then reaches the model.
  on('session.receive', async ($, e, next) => {
    const m = e.origin.kind === 'peer' ? ANSWER.exec(e.text) : null
    if (m && (await read($, items)).some(i => i.id === m[1])) {
      const list = await update($, items, l => l.map(i => (i.id === m[1] ? { ...i, answer: m[2] ? 'comment' : (m[3] ?? '').trim(), ...(m[2] ? { note: m[2].trim() } : {}) } : i)))
      showStatus($, list)
      await save($)
    }
    return next(e)
  })

  on('command.run', { command: 'decisions-master' }, async $ => {
    const sid = await $.session.id()
    const isOn = await update($, master, m => !m)
    if (isOn) await $.store.set(`master:${sid}`, true)
    else await $.store.delete(`master:${sid}`)
    beats = 0
    await refresh($)
    await $.ui.open({ id: PANE, title: TITLE })
    return { text: isOn ? 'Master view on: cards and agents of every local session show in the Needs-you pane.' : 'Master view off.' }
  })

  on('session.measure', async ($, e, next) => {
    await measure($)
    return next(e)
  })

  on('ui.render', { component: 'SessionMode' }, async ($, e, next) => {
    const m = await read($, meter)
    if (!m) return next(e)
    const { Box, Text } = $.ui.resolve(e)
    const modes = (e.props as { modes: readonly string[] }).modes
    return (
      <Box gap={1}>
        {modes.length ? <Text dimColor>{modes.join(' & ')}  │</Text> : null}
        <Text color={heat(m.pct, 60, 80)}>ctx {bar(m.pct)} {m.pct}%</Text>
        {m.turnsLeft != null && m.turnsLeft <= 20 ? (
          <Text color={m.turnsLeft <= 5 ? 'error' : 'warning'}>~{m.turnsLeft} turns to compact</Text>
        ) : null}
        {m.limits.map(l => (
          <Text key={l.label} color={heat(l.pct, 70, 90)}>· {l.label} {l.pct}%{l.resets ? ` ↻ ${l.resets}` : ''}</Text>
        ))}
        {m.usd != null ? <Text dimColor>· ${m.usd.toFixed(2)}</Text> : null}
      </Box>
    )
  })

  on('command.run', { command: 'decisions' }, async $ => {
    await $.ui.open({ id: PANE, title: TITLE })
    return { text: 'Needs-you pane opened.' }
  })

  // Every subagent tool call feeds the overview: what it does now, how busy it is.
  on('tool.call', async ($, e, next) => {
    if (e.agentId) {
      const now = Date.now()
      const id = e.agentId
      void update($, activity, all => {
        const a = all[id] ?? { first: now, at: now, calls: 0, last: '', hits: [] }
        const floor = Math.floor(now / BUCKET_MS) - BUCKETS
        const hits = [...a.hits.filter(h => h > floor), Math.floor(now / BUCKET_MS)]
        return { ...all, [id]: { ...a, at: now, calls: a.calls + 1, last: describe(e as Record<string, unknown>), hits } }
      })
    }
    return next(e)
  })

  on('tool.call', { tool: TOOL }, async ($, e) => {
    const a = e as unknown as Partial<Item> & { action: string; agentId?: string }
    if (a.action === 'list') return { result: JSON.stringify(ordered(await read($, items)).map((i, n) => ({ position: n + 1, ...i }))) }
    if (a.action === 'resolve') {
      const list = await update($, items, l => l.filter(i => i.id !== a.id))
      await update($, open, o => (o === a.id ? null : o))
      showStatus($, list)
      await save($)
      return { result: `Resolved item ${a.id}.` }
    }
    const problem = check(a)
    if (problem) return { isError: true, result: problem }
    let source = a.source
    if (!source && a.agentId) source = (await $.agent.list()).find(x => x.id === a.agentId)?.description
    let id = ''
    const list = await update($, items, l => {
      id = String(Math.max(0, ...l.map(i => Number(i.id) || 0)) + 1)
      const item: Item = { id, kind: a.kind!, title: a.title! }
      for (const f of ['why', 'recommendation', 'options', 'next', 'steps', 'links'] as const)
        if (a[f]) (item as Record<string, unknown>)[f] = a[f]
      if (source) item.source = source
      return [...l, item]
    })
    showStatus($, list)
    await save($)
    const pos = ordered(list).findIndex(i => i.id === id) + 1
    $.ui.toast(`${KINDS[a.kind!].icon} ${pos}  ${a.title}`)
    return { result: `Added item ${id} (shown as number ${pos}).` }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Input, Markdown } = $.ui.resolve(e) as any
    const isMaster = await read($, master)
    const others = isMaster ? Object.entries(await read($, peers)) : []
    const answered = await read($, sent)
    const far = isMaster ? await read($, reachable) : []
    // In master view another session's card is numbered with ours, its id made unique by the session.
    const theirs = others.flatMap(([sid, s]) =>
      s.items.map(i => ({ ...i, ...answered[`${sid}:${i.id}`], id: `${sid}:${i.id}`, origin: { sid, session: label(sid, s), id: i.id } })))
    const list = ordered([...(await read($, items)), ...theirs])
    const openId = await read($, open)
    const selected = list.find(i => i.id === openId)
    const writing = await read($, commenting)
    const acts = await read($, activity)
    await read($, tick)
    const agents = await $.agent.list()
    const m = await read($, meter)
    const now = Date.now()
    const props = e.props as { bodyColumns?: number; scroll?: { bodyRows?: number } }
    // The pane's own room, not the whole terminal: a docked pane loses the tab and close rows.
    const rows = props.scroll?.bodyRows ?? e.viewport?.rows ?? 48
    const cols = props.bodyColumns ?? 60
    // Responsive steps: narrow drops padding, stats and side notes; past MEASURE the content stops growing.
    const { narrow, wide, padX, width, room, indent, inputRows } = fit(cols, rows)
    const pos = (item: Item) => list.indexOf(item) + 1

    const answer = async (item: Item, choice: string, note?: string) => {
      const id = item.origin?.id ?? item.id
      const msg = note ? `[item ${id}] ${item.title} — comment: ${note}` : `[item ${id}] ${item.title} → ${choice}`
      await update($, commenting, () => null)
      await update($, open, () => null)
      if (item.origin) {
        const r = await $.session.send({ to: { sessionId: item.origin.sid }, text: msg })
        if (!r.isDelivered) return $.ui.toast(`Not sent to ${item.origin.session}: ${r.reason}`)
        await update($, sent, all => ({ ...all, [item.id]: { answer: note ? item.answer ?? 'comment' : choice, ...(note ? { note } : {}) } }))
        return
      }
      await deliver($, item, choice, note)
    }
    const go = (id: string | null) => async () => {
      await update($, commenting, () => null)
      await update($, open, () => id)
    }

    // One spacing scale everywhere: 0 inside a group, 1 blank row between groups.
    // A section label sits right on its body, so the label reads as the body's heading.
    const section = (label: string, body: unknown, color = 'subtle') => (
      <Box flexDirection="column">
        <Text color={color} bold>{label}</Text>
        <Box paddingLeft={indent} flexDirection="column">{body}</Box>
      </Box>
    )
    // A marker column and a text column: wrapped lines stay indented under the text, not under the marker.
    const hang = (mark: string, body: unknown, markColor?: string, k?: string) => (
      <Box key={k} flexDirection="row">
        <Box flexShrink={0} width={2}><Text color={markColor}>{mark}</Text></Box>
        <Box flexGrow={1} flexShrink={1} flexDirection="column">{body}</Box>
      </Box>
    )

    // ── Detail view ─────────────────────────────────────────────
    const detail = (selected: Item) => {
      const k = KINDS[selected.kind]
      const opts = optionsOf(selected)
      const isDecide = selected.kind === 'decide'
      const isWriting = writing === selected.id
      const meta = [selected.origin && `◇ ${selected.origin.session}`, selected.source && `from ${selected.source}`, selected.links].filter(Boolean).join('  ·  ')
      const send = () => {
        const v = (drafts.get(selected.id) ?? '').trim()
        drafts.delete(selected.id)
        return v ? answer(selected, '', v) : update($, commenting, () => null)
      }
      const toggle = () => update($, commenting, c => (c === selected.id ? null : selected.id))
      return (
        <Box flexDirection="column" width={width} paddingX={padX} paddingY={1} gap={1}>
          <Button key="back" label="‹ Back" plain hotkey="b" onPress={go(null)} />
          <Box flexDirection="column">
            {hang(k.icon, <Text bold wrap="wrap">{selected.title}</Text>, k.color)}
            <Box paddingLeft={2} flexDirection="column">
              <Text dimColor wrap="wrap">{[`${k.label} · ${pos(selected)} of ${list.length}`, meta].filter(Boolean).join('  ·  ')}</Text>
            </Box>
          </Box>
          {selected.why && section('WHY NOW', <Markdown key={`why-${selected.id}`} text={selected.why} />)}
          {selected.recommendation && section('RECOMMENDED', <Text wrap="wrap">{selected.recommendation}</Text>, k.color)}
          {/* Each option is its own button with its effect under it: read and act in one place. */}
          {opts.length > 0 && isDecide &&
            section(
              selected.answer ? 'OPTIONS' : 'CHOOSE',
              <Box flexDirection="column" gap={1}>
                {opts.map((o, n) => {
                  const chosen = selected.answer === o.label
                  const mark = chosen ? '✓' : o.recommended ? '★' : '·'
                  const markColor = chosen ? 'success' : o.recommended ? k.color : 'subtle'
                  return hang(mark, (
                    <>
                      {selected.answer
                        ? <Text bold={chosen} dimColor={!chosen} wrap="wrap">{o.label}</Text>
                        : <Box><Button key={`opt-${selected.id}-${n}`} label={o.label} variant={o.recommended ? 'primary' : 'secondary'} onPress={() => answer(selected, o.label)} /></Box>}
                      {o.effect ? <Box paddingLeft={selected.answer ? 0 : 2}><Text dimColor wrap="wrap">{o.effect}</Text></Box> : null}
                    </>
                  ), markColor, `o-${n}`)
                })}
              </Box>,
              k.color,
            )}
          {selected.steps && section(selected.kind === 'send' ? 'MESSAGE' : 'STEPS', <Markdown key={`md-${selected.id}`} text={selected.steps} />)}
          {selected.next && section('AFTER YOU ANSWER', <Text wrap="wrap">{selected.next}</Text>)}
          {selected.answer && (
            <Text color="success" wrap="wrap">{selected.note ? `✎ You wrote: ${selected.note}` : `✓ You chose: ${selected.answer}`} · waiting for Claude</Text>
          )}
          {isWriting ? (
            // The field, then its own Send and Cancel right under it: nothing else sits between.
            <Box flexDirection="column">
              <Box flexDirection="row" gap={2}>
                <Box flexShrink={0}><Text color="claude" bold>COMMENT TO CLAUDE</Text></Box>
                {narrow ? null : <Text dimColor wrap="truncate-end">Enter sends</Text>}
              </Box>
              <Input key={`in-${selected.id}`} placeholder="What should Claude know or do about this?" submitLabel="send" autoFocus
                rows={inputRows} value={drafts.get(selected.id)}
                onInput={(v: string) => void drafts.set(selected.id, v)}
                onSubmit={(v: string) => {
                  drafts.set(selected.id, v)
                  return send()
                }} />
              <Box flexDirection="row" flexWrap="wrap" columnGap={2} marginTop={1}>
                <Button key={`send-${selected.id}`} label="Send" variant="primary" onPress={send} />
                <Button key={`c-${selected.id}`} label="Cancel" hotkey="c" onPress={toggle} />
              </Box>
            </Box>
          ) : (
            <Box flexDirection="row" flexWrap="wrap" columnGap={2} rowGap={1}>
              {!selected.answer && !isDecide && (opts.length ? opts : [{ label: 'Done', recommended: true }]).map((o, n) => (
                <Button key={`opt-${selected.id}-${n}`} label={o.label} variant={o.recommended ? 'primary' : 'secondary'} onPress={() => answer(selected, o.label)} />
              ))}
              <Button key={`c-${selected.id}`} label="Comment" hotkey="c" onPress={toggle} />
            </Box>
          )}
        </Box>
      )
    }

    // ── List view ───────────────────────────────────────────────
    // A section header: label, count, then a rule to the edge of the content.
    // The label never shrinks; a long note moves under the label so it never wraps word by word.
    // The rule is only as long as the room left after label and note: a full-width rule made
    // flexbox shrink the note to "compac…" even with space to spare.
    const rule = (label: string, color: string, note?: string) => {
      const stacked = !!note && label.length + note.length + 8 > room
      const used = label.length + 2 + (note && !stacked ? note.length + 2 : 0)
      const line = (
        <Box flexGrow={1} flexShrink={1}>
          <Text dimColor wrap="truncate-end">{'─'.repeat(Math.max(3, room - used))}</Text>
        </Box>
      )
      const head = <Box flexShrink={0}><Text color={color} bold>{label}</Text></Box>
      if (stacked)
        return (
          <Box flexDirection="column">
            <Box flexDirection="row" gap={2}>{head}{line}</Box>
            <Text dimColor wrap="truncate-end">{note}</Text>
          </Box>
        )
      return (
        <Box flexDirection="row" gap={2}>
          {head}
          {note ? <Box flexShrink={0}><Text dimColor>{note}</Text></Box> : null}
          {line}
        </Box>
      )
    }

    const hintOf = (item: Item) => {
      const rec = optionsOf(item).find(o => o.recommended)
      const own = item.answer ? (item.note ? `✎ ${item.note}` : `✓ ${item.answer}`) : item.links ?? (rec && `★ ${rec.label}`)
      return item.origin ? [`◇ ${item.origin.session}`, own].filter(Boolean).join('  ·  ') : own
    }

    // One line per card, its hint under it; single lines never mis-wrap.
    // The title is the button: the terminal draws its hotkey in front ("1: Title"), so the number
    // shows once and the whole title is the target. Past 9 there is no hotkey, so the number is drawn.
    const row = (item: Item) => {
      const n = pos(item)
      const hint = hintOf(item)
      const many = list.length > 9
      return (
        <Box key={`row-${item.id}`} flexDirection="column">
          <Box flexDirection="row">
            {n > 9 ? <Box flexShrink={0}><Text color="claude">{`${n}: `}</Text></Box> : many ? <Box flexShrink={0} width={1} /> : null}
            <Box flexGrow={1} flexShrink={1}>
              <Button key={`open-${item.id}`} plain hotkey={n <= 9 ? String(n) : undefined} onPress={go(item.id)}>
                <Text bold={!item.answer} dimColor={!!item.answer} wrap="truncate-end">{item.title}</Text>
              </Button>
            </Box>
          </Box>
          {hint ? (
            <Box paddingLeft={many ? 4 : 3}>
              <Text dimColor wrap="truncate-end">{hint}</Text>
            </Box>
          ) : null}
        </Box>
      )
    }

    const groups: [string, string, Item[]][] = [
      ...ORDER.map(k => [`${KINDS[k].icon} ${KINDS[k].label.toUpperCase()}`, KINDS[k].color, list.filter(i => i.kind === k && !i.answer)] as [string, string, Item[]]),
      ['✓ ANSWERED', 'subtle', list.filter(i => i.answer)],
    ]
    const open_ = list.filter(i => !i.answer).length

    const listView = (budget: number) => {
      if (list.length === 0)
        return (
          <Box flexDirection="column" paddingX={padX} paddingY={1}>
            <Text bold>Nothing waiting on you</Text>
            <Text dimColor wrap="wrap">Decisions, tasks and messages land here as agents report.</Text>
            {isMaster ? <Box marginTop={1}><Text color="claude">{`◇ master · watching ${others.length} other sessions`}</Text></Box> : null}
          </Box>
        )
      // Header 2 rows, 2 kept for the "+ N more" line; each section a blank and its rule; each card 1 row, 2 with a hint.
      let left = budget - 4
      const shown = new Set<string>()
      for (const [, , of] of groups) {
        if (!of.length) continue
        left -= 2
        for (const i of of) if ((left -= hintOf(i) ? 2 : 1) >= 0) shown.add(i.id)
      }
      const hidden = list.length - shown.size
      const counts = [`${open_} open`, list.length > open_ && `${list.length - open_} answered`].filter(Boolean).join(' · ')
      return (
        <Box flexDirection="column" paddingX={padX} paddingTop={1} gap={1}>
          <Box flexDirection="row" gap={2}>
            <Box flexShrink={0}><Text bold>Needs you</Text></Box>
            <Box flexGrow={1} flexShrink={1}><Text dimColor wrap="truncate-end">{counts}</Text></Box>
            {isMaster ? <Box flexShrink={0}><Text color="claude">{narrow ? `◇ ${others.length + 1}` : `◇ master · ${others.length + 1} sessions`}</Text></Box> : null}
          </Box>
          {groups.filter(([, , of]) => of.some(i => shown.has(i.id))).map(([label, color, of]) => (
            <Box key={`sec-${label}`} flexDirection="column">
              {rule(label, color, String(of.length))}
              {of.filter(i => shown.has(i.id)).map(row)}
            </Box>
          ))}
          {hidden > 0 && <Text color="warning" wrap="wrap">{`+ ${hidden} more: answer some, or give the pane more rows`}</Text>}
        </Box>
      )
    }

    // ── Agents ──────────────────────────────────────────────────
    const agentRow = (ag: AgentInfo, depth: number) => {
      const s = STATUS[ag.status] ?? STATUS.pending
      const a = acts[ag.id]
      const live = ag.status === 'running' || ag.status === 'waiting'
      const quiet = a ? now - a.at : 0
      const stale = ag.status === 'running' && a && quiet > STALE_MS
      const stats = a ? `${ago(now - a.first)} · ${a.calls} calls` : ''
      const line2 = !a ? '' : !live ? '' : stale ? `quiet for ${ago(quiet)} · last: ${a.last}` : `↳ ${a.last} · ${ago(quiet)} ago`
      return (
        <Box key={`ag-${ag.id}`} flexDirection="column" paddingLeft={depth * 2}>
          <Box flexDirection="row" gap={1}>
            <Box flexShrink={0} width={2}><Text color={stale ? 'warning' : s.color}>{stale ? '‖' : s.icon}</Text></Box>
            <Box flexGrow={1} flexShrink={1}>
              <Text bold={live} dimColor={!live} wrap="truncate-end">{ag.description || ag.name || ag.type}</Text>
            </Box>
            {a && live && !narrow ? <Box flexShrink={0}><Text color={s.color}>{spark(a, now)}</Text></Box> : null}
            {!live && stats && !narrow ? <Box flexShrink={0}><Text dimColor>{stats}</Text></Box> : null}
          </Box>
          {line2 ? (
            <Box flexDirection="row" gap={2} paddingLeft={3}>
              <Box flexGrow={1} flexShrink={1}>
                <Text color={stale ? 'warning' : undefined} dimColor={!stale} wrap="truncate-end">{line2}</Text>
              </Box>
              {wide ? <Box flexShrink={0}><Text dimColor>{stats}</Text></Box> : null}
            </Box>
          ) : null}
        </Box>
      )
    }

    const live = agents.filter(isLive)
    const pool = [...live, ...agents.filter(a => !isLive(a)).slice(-3)]
    const byRank = (x: AgentInfo, y: AgentInfo) => (STATUS[x.status]?.rank ?? 9) - (STATUS[y.status]?.rank ?? 9)
    // Children right under their parent.
    const tree: [AgentInfo, number][] = []
    const walk = (parent: string | undefined, depth: number) =>
      pool
        .filter(a => (depth === 0 ? !a.parentId || !pool.some(p => p.id === a.parentId) : a.parentId === parent))
        .sort(byRank)
        .forEach(a => {
          if (tree.some(([t]) => t.id === a.id)) return
          tree.push([a, depth])
          walk(a.id, depth + 1)
        })
    walk(undefined, 0)

    const agentsView = () => {
      const running = live.filter(a => a.status === 'running').length
      const waiting = live.filter(a => a.status === 'waiting').length
      const quiet = live.filter(a => a.status === 'running' && acts[a.id] && now - acts[a.id].at > STALE_MS).length
      const head = [
        `${running} running`,
        quiet && `${quiet} quiet`,
        waiting && `${waiting} waiting`,
        agents.length - live.length && `${agents.length - live.length} finished`,
      ].filter(Boolean).join(' · ')
      return (
        <Box flexDirection="column" paddingX={padX} marginTop={1}>
          {rule('◎ AGENTS', 'claude', agents.length ? head : 'none yet')}
          {tree.map(([a, d]) => agentRow(a, d))}
        </Box>
      )
    }

    // ── Master view: the other sessions, then whatever ListAgents reaches ──
    const peerAgent = (sid: string, ag: AgentSnap, n: number) => {
      const s = STATUS[ag.status] ?? STATUS.pending
      const stale = ag.status === 'running' && ag.at != null && now - ag.at > STALE_MS
      return (
        <Box key={`pa-${sid}-${n}`} flexDirection="row" gap={1} paddingLeft={2}>
          <Box flexShrink={0} width={2}><Text color={stale ? 'warning' : s.color}>{stale ? '‖' : s.icon}</Text></Box>
          <Box flexGrow={1} flexShrink={1}>
            <Text wrap="truncate-end">{ag.description}</Text>
          </Box>
          {ag.last && !narrow ? <Box flexShrink={1}><Text dimColor wrap="truncate-end">{`↳ ${ag.last}`}</Text></Box> : null}
        </Box>
      )
    }

    const sessionsView = () => {
      if (!isMaster) return null
      return (
        <Box flexDirection="column" paddingX={padX} marginTop={1}>
          {rule('◇ SESSIONS', 'claude', others.length ? `${others.length} local with this mod` : 'no other local session')}
          {others.map(([sid, s]) => {
            const waiting = s.items.filter(i => !i.answer).length
            return (
              <Box key={`ps-${sid}`} flexDirection="column">
                <Box flexDirection="row" gap={2}>
                  <Box flexShrink={0}><Text bold>{label(sid, s)}</Text></Box>
                  <Box flexGrow={1} flexShrink={1}>
                    <Text dimColor wrap="truncate-end">{[waiting && `${waiting} waiting`, `${s.agents.length} agents`, `seen ${ago(now - s.at)} ago`].filter(Boolean).join(' · ')}</Text>
                  </Box>
                </Box>
                {s.agents.map((a, n) => peerAgent(sid, a, n))}
              </Box>
            )
          })}
          {far.length ? (
            <Box flexDirection="row" flexWrap="wrap" columnGap={3}>
              <Text dimColor>Reachable:</Text>
              {far.map((r, n) => <Text key={`far-${n}`} dimColor wrap="truncate-end">{[r.name, r.kind, r.status].filter(Boolean).join(' · ')}</Text>)}
            </Box>
          ) : null}
        </Box>
      )
    }

    const contextView = () => {
      if (!m?.parts.length) return null
      return (
        <Box flexDirection="column" paddingX={padX} marginTop={1}>
          {rule('▤ CONTEXT', heat(m.pct, 60, 80), `${m.pct}%${m.compactAt ? ` · compacts at ${k(m.compactAt)}` : ''}`)}
          {/* One Text per part, wrapping as whole chips: no line starting with a stray "·". */}
          <Box flexDirection="row" flexWrap="wrap" columnGap={3}>
            {m.parts.map(p => <Text key={`cx-${p.name}`} dimColor>{`${p.name} ${p.pct}%`}</Text>)}
          </Box>
        </Box>
      )
    }

    // An open card gets the whole pane, never clipped. The pane scrolls if it is longer.
    if (selected) return <Box flexDirection="column">{detail(selected)}</Box>
    // Cards come first: the list takes what the sections below leave, and at least 60% of the rows.
    // The list box has no fixed height, so a short list leaves no dead rows above the agents.
    const below = 2 + tree.reduce((n, [a]) => n + (acts[a.id] && isLive(a) ? 2 : 1), 0) + (m?.parts.length ? 3 : 0) + (isMaster ? 2 + others.length * 2 : 0)
    const budget = Math.max(Math.floor(rows * 0.6), rows - below)
    return (
      <Box key="body" flexDirection="column" width={width}>
        {listView(budget)}
        {agentsView()}
        {sessionsView()}
        {contextView()}
      </Box>
    )
  })
}

// Context and plan usage, drawn in the prompt footer; refreshed on every session.measure.
let warned = false
const WINDOWS: Record<string, string> = { five_hour: '5h', seven_day: '7d', spend_limit: 'spend' }

// ponytail: growth = average over the last 6 turns; a single huge tool result skews it for a few turns.
let history: number[] = []

async function measure($: any) {
  const u = await $.session.usage({ breakdown: 'summary' })
  const now = Date.now()
  const b = u.context.breakdown
  const tokens: number | undefined = u.context.tokens
  if (tokens != null && tokens !== history[history.length - 1])
    history = tokens < (history[history.length - 1] ?? 0) ? [tokens] : [...history, tokens].slice(-6) // a drop = compacted, start over
  const compactAt: number | undefined = b?.autoCompactThreshold
  let turnsLeft: number | undefined
  if (compactAt && tokens != null && history.length >= 3) {
    const growth = (tokens - history[0]) / (history.length - 1)
    if (growth > 0) turnsLeft = Math.max(0, Math.floor((compactAt - tokens) / growth))
  }
  const m: Meter = {
    pct: u.context.percent ?? 0,
    limits: u.rateLimits.map((r: { kind: string; percentUsed: number; resetsAt?: string }) => ({
      label: WINDOWS[r.kind] ?? r.kind,
      pct: Math.round(r.percentUsed),
      ...(r.resetsAt && r.percentUsed >= 70 ? { resets: ago(Math.max(0, Date.parse(r.resetsAt) - now)) } : {}),
    })),
    usd: u.cost?.usd,
    turnsLeft,
    compactAt,
    ...(compactAt && b?.rawMaxTokens ? { compactPct: Math.round((compactAt / b.rawMaxTokens) * 100) } : {}),
    parts: (b?.categories ?? [])
      .filter((c: { name: string; isDeferred: boolean }) => !c.isDeferred && c.name !== 'Free space' && c.name !== 'Autocompact buffer')
      .sort((x: { tokens: number }, y: { tokens: number }) => y.tokens - x.tokens)
      .slice(0, 5)
      .map((c: { name: string; tokens: number }) => ({ name: c.name, pct: Math.round((c.tokens / b.rawMaxTokens) * 100) })),
  }
  const hot = m.pct >= 85 || m.limits.some(l => l.pct >= 90)
  if (hot && !warned)
    $.ui.toast(m.pct >= 85 ? `Context ${m.pct}% full — consider /compact` : `Usage limit above 90%: ${m.limits.map(l => `${l.label} ${l.pct}%`).join(', ')}`)
  warned = hot
  await update($, meter, () => m)
}

const k = (n: number) => `${Math.round(n / 1000)}k`

// green → yellow → red; context gets tighter thresholds than plan limits
const heat = (pct: number, warn: number, hot: number) => (pct >= hot ? 'error' : pct >= warn ? 'warning' : 'success')
const bar = (pct: number) => '▓'.repeat(Math.round(pct / 12.5)) + '░'.repeat(8 - Math.round(pct / 12.5))

const showStatus = ($: { ui: { status: (t: string | undefined) => void } }, list: Item[]) =>
  $.ui.status(list.some(i => !i.answer) ? `⚠ ${summary(list)}` : undefined)
