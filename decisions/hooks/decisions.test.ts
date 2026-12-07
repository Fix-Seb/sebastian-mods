import { test, expect, mock } from 'claude-code/testing'

const PANE = { title: 'Needs you', isFocused: true, bodyColumns: 70, placement: 'dock' } as const
const DECIDE = {
  kind: 'decide', title: 'Nudge in the decline dialog?', why: 'It shows but does nothing.',
  recommendation: 'Remove it.', next: 'I update the PR.',
  options: [{ label: 'Remove', effect: 'gone from dialog', recommended: true }, { label: 'Build', effect: 'reminder to owner' }],
}
const AGENT = { id: 'ag1', description: 'Fix dedup', type: 'general-purpose', status: 'running' }

for (const surface of ['terminal', 'desktop'] as const) {
  test(`cards, agents, persistence on ${surface}`, async ($, on) => {
    const sent: string[] = []
    const store: Record<string, unknown> = {}
    on('prompt.submit', async (_$, e) => { sent.push(e.text); return { text: e.text } as never })
    on('session.start', async (_$, e) => e as never)
    on('session.measure', async (_$, e) => e as never)
    let status = ''
    let tokens = 124000
    on('ui.status' as never, (async (_$: unknown, e: { text?: string }) => { status = e.text ?? ''; return { value: undefined } }) as never)
    on('session.usage' as never, (async () => ({ value: { startedAt: 0, context: { window: 200000, percent: 62, tokens, breakdown: { rawMaxTokens: 200000, autoCompactThreshold: 160000, categories: [{ name: 'Messages', tokens: 90000, isDeferred: false }, { name: 'Free space', tokens: 60000, isDeferred: false }, { name: 'MCP tools', tokens: 24000, isDeferred: false }] } }, rateLimits: [{ kind: 'five_hour', percentUsed: 40 }, { kind: 'seven_day', percentUsed: 75, resetsAt: '2100-01-01T00:00:00Z' }], cost: { usd: 3.1 } } })) as never)
    for (const op of ['command.register', 'tool.register', 'ui.open', 'ui.toast', 'clock.every'] as const)
      on(op as never, (async () => ({ value: undefined })) as never)
    on('session.id' as never, (async () => ({ value: 's1' })) as never)
    on('session.root' as never, (async () => ({ value: '/x/personal' })) as never)
    on('agent.list' as never, (async () => ({ value: [AGENT] })) as never)
    on('store.get' as never, (async (_$: unknown, e: { key: string }) => ({ value: store[e.key] })) as never)
    on('store.set' as never, (async (_$: unknown, e: { key: string; value: unknown }) => { store[e.key] = e.value; return { value: undefined } }) as never)
    on('store.keys' as never, (async () => ({ value: Object.keys(store) })) as never)
    on('tool.call', async (_$, e) => ({ result: 'ok' }) as never)
    await $.session.start({ cwd: '/' } as never)
    const call = (x: object) => $.tool.call({ tool: 'mcp__decisions__item', tool_use_id: String(Math.random()), ...x } as never) as Promise<any>

    expect((await call({ action: 'add', kind: 'decide', title: 'OK?', options: [{ label: 'OK' }] })).isError).toBe(true)
    await call({ action: 'add', kind: 'do', title: 'Oxeia repoint', why: 'alarm fires hourly', steps: 'org `313964465`' })
    await call({ action: 'add', ...DECIDE, agentId: 'ag1' })
    expect((store['session:s1'] as any).items).toHaveLength(2)
    expect((store['session:s1'] as any).name).toBe('personal')
    expect((store['session:s1'] as any).title).toBeUndefined() // unnamed until a start or prompt carries one
    expect(status).not.toContain('ctx')
    const footer = await $.ui.mount({ plugin: 'decisions', surface, component: 'SessionMode', props: { modes: ['focus'] }, viewport: { columns: 120, rows: 1 } } as never)
    expect(await footer.find({ text: /ctx ▓▓▓▓▓░░░ 62%/ })).toBeDefined()
    expect(await footer.find({ text: /5h 40%$/ })).toBeDefined()
    expect(await footer.find({ text: /7d 75% ↻/ })).toBeDefined()
    // +10k per turn, compaction at 160k → 2 turns left from 140k
    for (const t of [130000, 140000]) { tokens = t; await $.session.measure({ changed: ['context'] } as never) }
    expect(await footer.find({ text: '~2 turns to compact' })).toBeDefined()

    // a subagent's tool call feeds the overview
    await $.tool.call({ tool: 'Edit', tool_use_id: 'x', file_path: '/a/dedup.ts', agentId: 'ag1' } as never)

    const ui = await $.ui.mount({ plugin: 'decisions', surface, component: 'Pane', requestId: 'decisions', props: PANE, viewport: { columns: 80, rows: 60 } } as never)
    expect(await ui.find({ text: '★ Remove' })).toBeDefined()
    expect(await ui.find({ text: 'Fix dedup' })).toBeDefined()
    expect(await ui.find({ text: /Edit dedup\.ts/ })).toBeDefined()
    expect(await ui.find({ text: 'Messages 45%' })).toBeDefined()
    expect(await ui.find({ text: 'MCP tools 12%' })).toBeDefined()

    // decide sorts first: it is number 1, shown with the agent as source
    await ui.press({ key: 'open-2' })
    expect(await ui.find({ text: 'from Fix dedup' })).toBeDefined()
    await ui.press({ key: 'opt-2-0' })
    expect(sent.at(-1)).toBe('[item 2] Nudge in the decline dialog? → Remove')

    await ui.press({ key: 'open-1' })
    await ui.press({ key: 'c-1' })
    // the comment field is several lines tall, and a draft survives Cancel
    const field = await ui.find({ key: 'in-1' }) as any
    expect(field.props.rows).toBeGreaterThan(1)
    await ui.input({ key: 'in-1', text: 'half a thought', kind: 'change' })
    await ui.press({ key: 'c-1' })
    await ui.press({ key: 'c-1' })
    expect(((await ui.find({ key: 'in-1' })) as any).props.value).toBe('half a thought')
    await ui.input({ key: 'in-1', text: 'founder is Andrea\nand the org id changed' })
    expect(sent.at(-1)).toBe('[item 1] Oxeia repoint — comment: founder is Andrea\nand the org id changed')
    // the Send button under the field sends the draft too, for mouse users
    await ui.press({ key: 'open-1' })
    await ui.press({ key: 'c-1' })
    await ui.input({ key: 'in-1', text: 'via the button', kind: 'change' })
    await ui.press({ key: 'send-1' })
    expect(sent.at(-1)).toBe('[item 1] Oxeia repoint — comment: via the button')

    await call({ action: 'resolve', id: '2' })
    expect(await ui.find({ text: 'Nudge in the decline dialog?' })).toBeUndefined()
  })
}

const REMOTE = { kind: 'decide', id: '1', title: 'Ship the pricing page?', why: 'Copy is done.', recommendation: 'Ship.', next: 'I merge.', options: [{ label: 'Ship', effect: 'goes live', recommended: true }, { label: 'Wait', effect: 'stays draft' }] }

for (const surface of ['terminal', 'desktop'] as const) {
  test(`master view on ${surface}`, async ($, on) => {
    const store: Record<string, unknown> = {
      // a session still on the old single key: migrated, then kept as ended
      sessions: { old: { at: 1, items: [{ id: '1', kind: 'later', title: 'old one' }] } },
      'session:s2': { at: Date.now(), name: 'web-app', items: [REMOTE], agents: [{ description: 'Write tests', status: 'running', last: 'Bash bun test', at: Date.now() }] },
      'session:s3': { at: Date.now() - 5 * 60_000, name: 'gone', items: [REMOTE], agents: [] },
    }
    const sends: { to: unknown; text: string }[] = []
    const prompts: string[] = []
    on('prompt.submit', async (_$, e) => { prompts.push(e.text); return { text: e.text } as never })
    on('session.start', async (_$, e) => e as never)
    on('session.end', async () => ({ sessionId: 's1' }) as never)
    on('session.receive', async (_$, e) => ({ text: e.text }) as never)
    on('session.measure', async (_$, e) => e as never)
    on('session.usage' as never, (async () => ({ value: { startedAt: 0, context: { window: 200000, percent: 10 }, rateLimits: [] } })) as never)
    for (const op of ['command.register', 'tool.register', 'ui.open', 'ui.toast', 'ui.status', 'clock.every'] as const)
      on(op as never, (async () => ({ value: undefined })) as never)
    on('session.id' as never, (async () => ({ value: 's1' })) as never)
    on('session.root' as never, (async () => ({ value: '/x/personal' })) as never)
    on('session.send', async (_$, e) => { sends.push({ to: e.to, text: e.text }); return { isDelivered: true } as never })
    on('agent.list' as never, (async () => ({ value: [] })) as never)
    on('store.get' as never, (async (_$: unknown, e: { key: string }) => ({ value: store[e.key] })) as never)
    on('store.set' as never, (async (_$: unknown, e: { key: string; value: unknown }) => { store[e.key] = e.value; return { value: undefined } }) as never)
    on('store.delete' as never, (async (_$: unknown, e: { key: string }) => { delete store[e.key]; return { value: undefined } }) as never)
    on('store.keys' as never, (async () => ({ value: Object.keys(store) })) as never)
    on('tool.call', async (_$, e) => (e.tool === 'ListAgents'
      ? { result: { listing: '', sections: [{ kind: 'cloud', total: 1, rows: [{ name: 'fix-ci', status: 'running' }] }] } }
      : { result: 'ok' }) as never)
    await $.session.start({ cwd: '/' } as never)
    expect(store.sessions).toBeUndefined()
    expect((store['session:old'] as any).ended).toBe(true)

    const call = (x: object) => $.tool.call({ tool: 'mcp__decisions__item', tool_use_id: String(Math.random()), ...x } as never) as Promise<any>
    await call({ action: 'add', kind: 'do', title: 'Rotate key', why: 'leaked', steps: '1. rotate' })

    const ui = await $.ui.mount({ plugin: 'decisions', surface, component: 'Pane', requestId: 'decisions', props: PANE, viewport: { columns: 90, rows: 70 } } as never)
    expect(await ui.find({ text: 'Ship the pricing page?' })).toBeUndefined()

    expect((await $.command.run({ command: 'decisions-master', args: '' } as never) as any).text).toContain('Master view on')
    expect(store['master:s1']).toBe(true)
    // the live session's card shows, numbered first (decide), with where it came from; the stale one does not
    expect(await ui.find({ text: 'Ship the pricing page?' })).toBeDefined()
    expect(await ui.find({ text: /◇ web-app/ })).toBeDefined()
    expect(await ui.find({ text: 'gone' })).toBeUndefined()
    expect(await ui.find({ text: 'Write tests' })).toBeDefined()
    expect(await ui.find({ text: /fix-ci · cloud · running/ })).toBeDefined()

    // answering it messages the owning session with its own id, not a prompt here
    await ui.press({ key: 'open-s2:1' })
    await ui.press({ key: 'opt-s2:1-0' })
    expect(sends.at(-1)).toEqual({ to: 's2', text: '[item 1] Ship the pricing page? → Ship' })
    expect(prompts).toHaveLength(0)
    expect(await ui.find({ text: /✓ Ship/ })).toBeDefined()

    // as the owner: a master's answer marks the card here too
    await $.session.receive({ origin: { kind: 'peer' }, text: '[item 1] Rotate key → Done' } as never)
    expect((store['session:s1'] as any).items[0].answer).toBe('Done')

    await $.session.end({ reason: 'exit' } as never)
    expect((store['session:s1'] as any).ended).toBe(true)
  })
}

test('narrow pane keeps labels whole', async ($, on) => {
  on('session.start', async (_$, e) => e as never)
  on('session.measure', async (_$, e) => e as never)
  on('session.usage' as never, (async () => ({ value: { startedAt: 0, context: { window: 1000000, percent: 0, tokens: 1000, breakdown: { rawMaxTokens: 1000000, autoCompactThreshold: 967000, categories: [{ name: 'System tools', tokens: 20000, isDeferred: false }, { name: 'Skills', tokens: 10000, isDeferred: false }] } }, rateLimits: [] } })) as never)
  for (const op of ['command.register', 'tool.register', 'ui.open', 'ui.toast', 'ui.status', 'clock.every', 'store.set'] as const)
    on(op as never, (async () => ({ value: undefined })) as never)
  on('session.id' as never, (async () => ({ value: 's1' })) as never)
  on('session.root' as never, (async () => ({ value: '/x/p' })) as never)
  on('agent.list' as never, (async () => ({ value: [] })) as never)
  on('store.get' as never, (async () => ({ value: undefined })) as never)
  on('store.keys' as never, (async () => ({ value: [] })) as never)
  await $.session.start({ cwd: '/' } as never)
  const ui = await $.ui.mount({ plugin: 'decisions', surface: 'terminal', component: 'Pane', requestId: 'decisions', props: { ...PANE, bodyColumns: 36 }, viewport: { columns: 36, rows: 40 } } as never)
  // the section label sits in a box that never shrinks, the note on its own line
  const label = await ui.find({ text: '◎ AGENTS' })
  expect(label).toBeDefined()
  expect(await ui.find({ text: 'none yet' })).toBeDefined()
  expect(await ui.find({ text: '▤ CONTEXT' })).toBeDefined()
  expect(await ui.find({ text: '0% · compacts at 967k' })).toBeDefined()
  expect(await ui.find({ text: 'System tools 2%' })).toBeDefined()
  // the content follows the pane up to a readable measure, then stops growing
  const width = async () => ((await ui.find({ key: 'body' })) as any).props.width
  expect(await width()).toBeUndefined()
  await ui.redraw({ ...PANE, bodyColumns: 70 } as never)
  expect(await width()).toBeUndefined()
  await ui.redraw({ ...PANE, bodyColumns: 160 } as never)
  expect(await width()).toBe(100)
})

// Herdr bridge: silent without HC_TERMINAL_ID; inside Herdr it publishes a snapshot and takes answers from the inbox.
for (const terminal of [undefined, 'term-7'] as const) {
  test(`herdr bridge ${terminal ? 'on' : 'off'}`, async ($, on) => {
    const files: Record<string, string> = {}
    const prompts: string[] = []
    const timers: number[] = []
    const store: Record<string, unknown> = {}
    on('session.start', async (_$, e) => e as never)
    on('session.measure', async (_$, e) => e as never)
    on('prompt.submit', async (_$, e) => { prompts.push(e.text); return { text: e.text } as never })
    on('session.usage' as never, (async () => ({ value: { startedAt: 1_000, context: { window: 200000, percent: 10, tokens: 20000, breakdown: { rawMaxTokens: 200000, autoCompactThreshold: 160000, categories: [{ name: 'Messages', tokens: 20000, isDeferred: false }] } }, rateLimits: [] } })) as never)
    for (const op of ['command.register', 'tool.register', 'ui.open', 'ui.toast', 'ui.status'] as const)
      on(op as never, (async () => ({ value: undefined })) as never)
    const clock = terminal ? mock.clock(on) : undefined
    if (!terminal) on('clock.every' as never, (async (_$: unknown, e: { ms: number }) => { timers.push(e.ms); return { value: undefined } }) as never)
    on('env.get' as never, (async (_$: unknown, e: { name: string }) => ({ value: e.name === 'HOME' ? '/h' : e.name === 'HC_TERMINAL_ID' ? terminal : undefined })) as never)
    on('fs.write' as never, (async (_$: unknown, e: { path: string; text: string }) => { files[e.path] = e.text; return { value: undefined } }) as never)
    on('fs.exists' as never, (async (_$: unknown, e: { path: string }) => ({ value: e.path in files })) as never)
    on('fs.read' as never, (async (_$: unknown, e: { path: string }) => ({ value: files[e.path] })) as never)
    on('session.id' as never, (async () => ({ value: 's1' })) as never)
    on('session.root' as never, (async () => ({ value: '/x/personal' })) as never)
    on('agent.list' as never, (async () => ({ value: [AGENT] })) as never)
    on('store.get' as never, (async (_$: unknown, e: { key: string }) => ({ value: store[e.key] })) as never)
    on('store.set' as never, (async (_$: unknown, e: { key: string; value: unknown }) => { store[e.key] = e.value; return { value: undefined } }) as never)
    on('store.keys' as never, (async () => ({ value: Object.keys(store) })) as never)
    on('classic.UserPromptSubmit' as never, (async () => ({})) as never)
    await $.session.start({ cwd: '/' } as never)
    await $.classic.UserPromptSubmit({ prompt: 'hi', session_title: 'Ordnung' } as never)
    await $.tool.call({ tool: 'mcp__decisions__item', tool_use_id: 'a', action: 'add', ...DECIDE } as never)
    const snapPath = '/h/.config/herdr-app/radar-bridge/sessions/s1.json'
    if (!terminal) {
      expect(Object.keys(files)).toHaveLength(0)
      expect(timers).toEqual([5_000, 15_000]) // only decisions' own tick and heartbeat
      return
    }
    const snap = JSON.parse(files[snapPath]!)
    expect(snap).toMatchObject({ v: 1, sid: 's1', name: 'personal', title: 'Ordnung', started: 1_000, terminal: 'term-7', items: [{ id: '1', kind: 'decide', title: DECIDE.title }] })
    expect(snap.agents[0]).toMatchObject({ id: 'ag1', name: 'Fix dedup', status: 'running', calls: 0 })
    expect(snap.agents[0].spark).toHaveLength(10)
    expect(snap.meter).toMatchObject({ pct: 10, compactPct: 80, parts: [{ name: 'Messages', pct: 10 }] })
    // an answer the Herdr panel wrote reaches the model as a pane press would, once
    files['/h/.config/herdr-app/radar-bridge/inbox/s1.json'] = JSON.stringify([{ n: 1, id: '1', choice: 'Remove' }])
    await clock!.advance(3_000)
    expect(prompts).toEqual(['[item 1] Nudge in the decline dialog? → Remove'])
    expect(JSON.parse(files[snapPath]!).items[0].answer).toBe('Remove')
  })
}

test('long list and an answered decision', async ($, on) => {
  const store: Record<string, unknown> = {}
  on('prompt.submit', async (_$, e) => ({ text: e.text }) as never)
  on('session.start', async (_$, e) => e as never)
  on('session.measure', async (_$, e) => e as never)
  on('session.usage' as never, (async () => ({ value: { startedAt: 0, context: { window: 200000, percent: 10 }, rateLimits: [] } })) as never)
  for (const op of ['command.register', 'tool.register', 'ui.open', 'ui.toast', 'ui.status', 'clock.every'] as const)
    on(op as never, (async () => ({ value: undefined })) as never)
  on('session.id' as never, (async () => ({ value: 's1' })) as never)
  on('session.root' as never, (async () => ({ value: '/x/p' })) as never)
  on('agent.list' as never, (async () => ({ value: [] })) as never)
  on('store.get' as never, (async (_$: unknown, e: { key: string }) => ({ value: store[e.key] })) as never)
  on('store.set' as never, (async (_$: unknown, e: { key: string; value: unknown }) => { store[e.key] = e.value; return { value: undefined } }) as never)
  on('store.keys' as never, (async () => ({ value: Object.keys(store) })) as never)
  await $.session.start({ cwd: '/' } as never)
  const call = (x: object) => $.tool.call({ tool: 'mcp__decisions__item', tool_use_id: String(Math.random()), ...x } as never) as Promise<any>
  await call({ action: 'add', ...DECIDE })
  for (let n = 2; n <= 12; n++) await call({ action: 'add', kind: 'do', title: `Task ${n}`, why: 'x', steps: '1. y' })
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ plugin: 'decisions', surface, component: 'Pane', requestId: 'decisions', props: { ...PANE, scroll: { bodyRows: 48 } }, viewport: { columns: 70, rows: 48 } } as never)
    // past 9 a card has no hotkey, so its number is drawn; every card still opens
    expect(await ui.find({ text: '12: ' })).toBeDefined()
    await ui.press({ key: 'open-12' })
    expect(await ui.find({ text: 'Task 12' })).toBeDefined()
    await ui.press({ key: 'back' })
    // answered: numbered after the open cards, its options shown as text with the choice marked
    if (surface === 'terminal') { // answered once; the desktop pass draws the answered card
      await ui.press({ key: 'open-1' })
      await ui.press({ key: 'opt-1-0' })
    }
    expect(await ui.find({ text: /^12: / })).toBeDefined()
    await ui.press({ key: 'open-1' })
    expect(await ui.find({ key: 'opt-1-0' })).toBeUndefined()
    expect(await ui.find({ text: /You chose: Remove/ })).toBeDefined()
    expect(await ui.find({ text: 'OPTIONS' })).toBeDefined()
    await ui.press({ key: 'back' })
    await ui.unmount()
  }
})
