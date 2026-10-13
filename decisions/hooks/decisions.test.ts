import { test, expect } from 'claude-code/testing'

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
    on('agent.list' as never, (async () => ({ value: [AGENT] })) as never)
    on('store.get' as never, (async (_$: unknown, e: { key: string }) => ({ value: store[e.key] })) as never)
    on('store.set' as never, (async (_$: unknown, e: { key: string; value: unknown }) => { store[e.key] = e.value; return { value: undefined } }) as never)
    on('tool.call', async (_$, e) => ({ result: 'ok' }) as never)
    await $.session.start({ cwd: '/' } as never)
    const call = (x: object) => $.tool.call({ tool: 'mcp__decisions__item', tool_use_id: String(Math.random()), ...x } as never) as Promise<any>

    expect((await call({ action: 'add', kind: 'decide', title: 'OK?', options: [{ label: 'OK' }] })).isError).toBe(true)
    await call({ action: 'add', kind: 'do', title: 'Oxeia repoint', why: 'alarm fires hourly', steps: 'org `313964465`' })
    await call({ action: 'add', ...DECIDE, agentId: 'ag1' })
    expect((store.sessions as any).s1.items).toHaveLength(2)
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
    expect(await ui.find({ text: /Messages 45%  ·  MCP tools 12%/ })).toBeDefined()

    // decide sorts first: it is number 1, shown with the agent as source
    await ui.press({ key: 'open-2' })
    expect(await ui.find({ text: 'from Fix dedup' })).toBeDefined()
    await ui.press({ key: 'opt-2-0' })
    expect(sent.at(-1)).toBe('[item 2] Nudge in the decline dialog? → Remove')

    await ui.press({ key: 'open-1' })
    await ui.press({ key: 'c-1' })
    await ui.input({ key: 'in-1', text: 'founder is Andrea' })
    expect(sent.at(-1)).toBe('[item 1] Oxeia repoint — comment: founder is Andrea')

    await call({ action: 'resolve', id: '2' })
    expect(await ui.find({ text: 'Nudge in the decline dialog?' })).toBeUndefined()
  })
}
