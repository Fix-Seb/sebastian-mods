import { atom, read, update } from 'claude-code'
import type { AgentInfo, Register } from 'claude-code'

import type { Activity, Item, Kind, Meter, Option } from '../types'

const PANE = 'decisions'
const TITLE = 'Needs you'
const TOOL = 'mcp__decisions__item'
const STALE_MS = 3 * 60_000
const BUCKET_MS = 30_000
const BUCKETS = 10 // sparkline covers the last 5 minutes
const SPARK = '▁▂▃▄▅▆▇█'
const KEEP_SESSIONS = 20

const items = atom({ plugin: 'decisions', key: 'items' } as const, [])
const open = atom({ plugin: 'decisions', key: 'open' } as const, null)
const commenting = atom({ plugin: 'decisions', key: 'commenting' } as const, null)
const activity = atom({ plugin: 'decisions', key: 'activity' } as const, {})
const tick = atom({ plugin: 'decisions', key: 'tick' } as const, 0)
const meter = atom({ plugin: 'decisions', key: 'meter' } as const, null)

const KINDS: Record<Kind, { label: string; icon: string; color: string }> = {
  decide: { label: 'To decide', icon: '◆', color: 'warning' },
  do: { label: 'Your turn', icon: '▶', color: 'suggestion' },
  send: { label: 'To send', icon: '✉', color: 'claude' },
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

/** Display order: by kind, then oldest first. Position + 1 is the number shown. */
const ordered = (list: Item[]) => ORDER.flatMap(k => list.filter(i => i.kind === k))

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

// Items are saved per session, so --continue / --resume brings them back.
async function save($: any, list: Item[]) {
  const sid = await $.session.id()
  const all = ((await $.store.get('sessions')) ?? {}) as Record<string, { at: number; items: Item[] }>
  all[sid] = { at: Date.now(), items: list }
  // ponytail: keeps the 20 newest sessions; older ones are dropped.
  const keep = Object.entries(all).sort((x, y) => y[1].at - x[1].at).slice(0, KEEP_SESSIONS)
  await $.store.set('sessions', Object.fromEntries(keep))
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'decisions', description: 'Open the Needs-you pane' })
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
        'Answers and comments arrive as prompts starting with "[item <id>]".',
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
    const saved = ((await $.store.get('sessions')) ?? {}) as Record<string, { items: Item[] }>
    if (saved[sid]?.items?.length && !(await read($, items)).length) await update($, items, () => saved[sid].items)
    // Redraw the agent overview every 5 s so ages and staleness move.
    $.clock.every(5_000, () => void update($, tick, n => (n ?? 0) + 1))
    void $.ui.open({ id: PANE, title: TITLE })
    await measure($)
    return next(e)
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
      await save($, list)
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
    await save($, list)
    const pos = ordered(list).findIndex(i => i.id === id) + 1
    $.ui.toast(`${KINDS[a.kind!].icon} ${pos}  ${a.title}`)
    return { result: `Added item ${id} (shown as number ${pos}).` }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Input, Markdown } = $.ui.resolve(e) as any
    const list = ordered(await read($, items))
    const openId = await read($, open)
    const selected = list.find(i => i.id === openId)
    const writing = await read($, commenting)
    const acts = await read($, activity)
    await read($, tick)
    const agents = await $.agent.list()
    const now = Date.now()
    const rows = e.viewport?.rows ?? 48
    const cols = (e.props as { bodyColumns?: number }).bodyColumns ?? 60
    const topRows = Math.max(12, Math.floor(rows * 0.64))
    const pos = (item: Item) => list.indexOf(item) + 1

    const answer = async (item: Item, choice: string, note?: string) => {
      const next = await update($, items, l => l.map(i => (i.id === item.id ? { ...i, answer: note ? i.answer ?? 'comment' : choice, note } : i)))
      await update($, commenting, () => null)
      await update($, open, () => null)
      await save($, next)
      const msg = note ? `[item ${item.id}] ${item.title} — comment: ${note}` : `[item ${item.id}] ${item.title} → ${choice}`
      await $.prompt.submit({ text: msg, asUser: true })
    }
    const go = (id: string | null) => async () => {
      await update($, commenting, () => null)
      await update($, open, () => id)
    }

    const section = (label: string, body: unknown, color = 'subtle') => (
      <Box flexDirection="column" gap={1}>
        <Text color={color} bold>{label}</Text>
        {body}
      </Box>
    )

    // ── Top: detail view ────────────────────────────────────────
    const detail = (selected: Item) => {
      const k = KINDS[selected.kind]
      const opts = optionsOf(selected)
      const buttons = opts.length ? opts : selected.kind === 'decide' ? [] : [{ label: 'Done', recommended: true }]
      return (
        <Box flexDirection="column" paddingX={3} paddingY={2} gap={2}>
          <Button key="back" label="‹ Back" plain hotkey="b" onPress={go(null)} />
          <Box flexDirection="column">
            <Box flexDirection="row" gap={2}>
              <Text color={k.color} bold>{`${k.icon} ${pos(selected)}`}</Text>
              <Text bold>{selected.title}</Text>
            </Box>
            <Text dimColor>{[selected.source && `from ${selected.source}`, selected.links].filter(Boolean).join('  ·  ')}</Text>
          </Box>
          {selected.why && section('WHY NOW', <Box paddingLeft={2}><Markdown key={`why-${selected.id}`} text={selected.why} /></Box>)}
          {selected.recommendation && section('RECOMMENDED', <Box paddingLeft={2}><Text>{selected.recommendation}</Text></Box>, k.color)}
          {opts.length > 0 && selected.kind === 'decide' &&
            section(
              'OPTIONS',
              <Box flexDirection="column" gap={1}>
                {opts.map(o => (
                  <Box flexDirection="column" paddingLeft={2}>
                    <Text bold={o.recommended} color={o.recommended ? k.color : undefined}>{`${o.recommended ? '★' : ' '} ${o.label}`}</Text>
                    {o.effect && <Text dimColor>{`   ${o.effect}`}</Text>}
                  </Box>
                ))}
              </Box>,
            )}
          {selected.steps && section(selected.kind === 'send' ? 'MESSAGE' : 'STEPS', <Box paddingLeft={2}><Markdown key={`md-${selected.id}`} text={selected.steps} /></Box>)}
          {selected.next && section('AFTER YOU ANSWER', <Box paddingLeft={2}><Text>{selected.next}</Text></Box>)}
          {selected.answer && (
            <Text color="success">{selected.note ? `✎ You wrote: ${selected.note}` : `✓ You chose: ${selected.answer}`} · waiting for Claude</Text>
          )}
          {writing === selected.id && (
            <Input key={`in-${selected.id}`} label="Comment" placeholder="Write to Claude about this item, Enter sends…" submitLabel="Send" autoFocus
              onSubmit={(v: string) => (v.trim() ? answer(selected, '', v.trim()) : update($, commenting, () => null))} />
          )}
          <Box flexDirection="row" flexWrap="wrap" gap={3} marginTop={1}>
            {!selected.answer && buttons.map((o, n) => (
              <Button key={`opt-${selected.id}-${n}`} label={o.label} variant={o.recommended ? 'primary' : 'secondary'} onPress={() => answer(selected, o.label)} />
            ))}
            <Button key={`c-${selected.id}`} label={writing === selected.id ? 'Cancel' : 'Comment'} hotkey="c"
              onPress={() => update($, commenting, c => (c === selected.id ? null : selected.id))} />
          </Box>
        </Box>
      )
    }

    // ── Top: list view ──────────────────────────────────────────
    // A section header: label, count, then a rule to the edge.
    const rule = (label: string, color: string, note?: string) => (
      <Box flexDirection="row" gap={2}>
        <Text color={color} bold>{label}</Text>
        {note ? <Text dimColor>{note}</Text> : null}
        <Box flexGrow={1} flexShrink={1}>
          <Text dimColor wrap="truncate-end">{'─'.repeat(Math.max(10, cols))}</Text>
        </Box>
      </Box>
    )

    // One line per card, its hint under it; single lines never mis-wrap.
    const row = (item: Item) => {
      const k = KINDS[item.kind]
      const n = pos(item)
      const rec = optionsOf(item).find(o => o.recommended)
      const hint = item.answer ? (item.note ? `✎ ${item.note}` : `✓ ${item.answer}`) : item.links ?? (rec && `★ ${rec.label}`)
      return (
        <Box key={`row-${item.id}`} flexDirection="column" paddingLeft={1}>
          <Box flexDirection="row" gap={2}>
            <Text color={item.answer ? 'subtle' : k.color} bold>{String(n).padStart(2)}</Text>
            <Box flexGrow={1} flexShrink={1}>
              <Text bold={!item.answer} dimColor={!!item.answer} wrap="truncate-end">{item.title}</Text>
            </Box>
            <Button key={`open-${item.id}`} label="Open ›" plain hotkey={n <= 9 ? String(n) : undefined} onPress={go(item.id)} />
          </Box>
          {hint ? (
            <Box paddingLeft={4}>
              <Text dimColor wrap="truncate-end">{hint}</Text>
            </Box>
          ) : null}
        </Box>
      )
    }

    const listView = () => {
      if (list.length === 0)
        return (
          <Box flexDirection="column" paddingX={2} paddingY={1} gap={1}>
            <Text bold>Nothing waiting on you</Text>
            <Text dimColor>Decisions, tasks and messages land here as agents report.</Text>
          </Box>
        )
      const groups: [string, string, Item[]][] = [
        ...ORDER.map(k => [`${KINDS[k].icon} ${KINDS[k].label.toUpperCase()}`, KINDS[k].color, list.filter(i => i.kind === k && !i.answer)] as [string, string, Item[]]),
        ['✓ ANSWERED · waiting for Claude', 'subtle', list.filter(i => i.answer)],
      ]
      // Header 2 lines, each section 2, each card 3: show what fits, say what doesn't.
      let budget = topRows - 4
      const shown = new Set<string>()
      for (const [, , of] of groups) {
        if (!of.length) continue
        budget -= 2
        for (const i of of) if ((budget -= 3) >= 0) shown.add(i.id)
      }
      const hidden = list.length - shown.size
      return (
        <Box flexDirection="column" paddingX={2} paddingTop={1} gap={1}>
          <Box flexDirection="row" gap={2}>
            <Text bold>Needs you</Text>
            <Text dimColor>{summary(list) || 'all answered, waiting for Claude'}</Text>
          </Box>
          {groups.filter(([, , of]) => of.some(i => shown.has(i.id))).map(([label, color, of]) => (
            <Box key={`sec-${label}`} flexDirection="column" gap={1} marginTop={1}>
              {rule(label, color, String(of.length))}
              {of.filter(i => shown.has(i.id)).map(row)}
            </Box>
          ))}
          {hidden > 0 && <Text color="warning">{`+ ${hidden} more — answer some, or make the pane taller`}</Text>}
        </Box>
      )
    }

    // ── Bottom: agents ──────────────────────────────────────────
    const agentRow = (ag: AgentInfo, depth: number) => {
      const s = STATUS[ag.status] ?? STATUS.pending
      const a = acts[ag.id]
      const live = ag.status === 'running' || ag.status === 'waiting'
      const quiet = a ? now - a.at : 0
      const stale = ag.status === 'running' && a && quiet > STALE_MS
      const stats = a ? `${ago(now - a.first)} · ${a.calls} calls` : ''
      const line2 = !a ? '' : !live ? '' : stale ? `quiet for ${ago(quiet)} · last: ${a.last}` : `↳ ${a.last} · ${ago(quiet)} ago`
      return (
        <Box key={`ag-${ag.id}`} flexDirection="column" paddingLeft={1 + depth * 3}>
          <Box flexDirection="row" gap={2}>
            <Text color={stale ? 'warning' : s.color}>{stale ? '⏸' : s.icon}</Text>
            <Box flexGrow={1} flexShrink={1}>
              <Text bold={live} dimColor={!live} wrap="truncate-end">{ag.description || ag.name || ag.type}</Text>
            </Box>
            {a && live ? <Box flexShrink={0}><Text color={s.color}>{spark(a, now)}</Text></Box> : null}
            {!live && stats ? <Box flexShrink={0}><Text dimColor>{stats}</Text></Box> : null}
          </Box>
          {line2 ? (
            <Box flexDirection="row" gap={2} paddingLeft={3}>
              <Box flexGrow={1} flexShrink={1}>
                <Text color={stale ? 'warning' : undefined} dimColor={!stale} wrap="truncate-end">{line2}</Text>
              </Box>
              <Box flexShrink={0}><Text dimColor>{stats}</Text></Box>
            </Box>
          ) : null}
        </Box>
      )
    }

    const agentsView = () => {
      const isLive = (a: AgentInfo) => a.status === 'running' || a.status === 'waiting' || a.status === 'pending'
      const live = agents.filter(isLive)
      const done = agents.filter(a => !isLive(a)).slice(-3)
      const pool = [...live, ...done]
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
      const running = live.filter(a => a.status === 'running').length
      const waiting = live.filter(a => a.status === 'waiting').length
      const quiet = live.filter(a => a.status === 'running' && acts[a.id] && now - acts[a.id].at > STALE_MS).length
      const head = [
        `${running} running`,
        quiet && `${quiet} quiet`,
        waiting && `${waiting} waiting`,
        agents.length - live.length && `${agents.length - live.length} finished`,
      ].filter(Boolean).join('  ·  ')
      return (
        <Box flexDirection="column" paddingX={2} gap={1} marginTop={1}>
          {rule('⚙ AGENTS', 'claude', agents.length ? head : 'none yet')}
          <Box flexDirection="column" gap={1}>{tree.map(([a, d]) => agentRow(a, d))}</Box>
        </Box>
      )
    }

    return (
      <Box flexDirection="column">
        <Box flexDirection="column" height={topRows} overflow="hidden">
          {selected ? detail(selected) : listView()}
        </Box>
        {agentsView()}
        {contextView(await read($, meter))}
      </Box>
    )

    function contextView(m: Meter | null) {
      if (!m?.parts.length) return null
      return (
        <Box flexDirection="column" paddingX={2} gap={1} marginTop={1}>
          {rule('▤ CONTEXT', heat(m.pct, 60, 80), `${m.pct}% used${m.compactAt ? ` · compacts at ${k(m.compactAt)}` : ''}`)}
          <Box paddingLeft={1}>
            <Text dimColor wrap="wrap">{m.parts.map(p => `${p.name} ${p.pct}%`).join('  ·  ')}</Text>
          </Box>
        </Box>
      )
    }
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
