// Radar: everything waiting on you across your Claude Code sessions (decisions,
// tasks, messages to send), their live agents and each session's context window.
// Each Claude session with the radar mod publishes radar-bridge/sessions/<id>.json;
// an answer clicked here goes back through radar-bridge/inbox/<id>.json.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextView } from "gpui-base";
import { theme, props, appHome, run, exec, checking, watchFolder, writeTextFile, readTextFile, setShared, settings } from "herdr";
import * as fs from "fs/promises";

const LIVE_MS = 60_000; // a session that has not published for this long is gone
const FRESH_MS = 6_000; // a card this young wears its "new" glow
const LEAVE_MS = 420; // a card that went away fades out this long
const STALE_MS = 3 * 60_000;
const SPIN = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

const KINDS = {
  decide: { label: "To decide", short: "decide", glyph: "◆", tone: t => t.ansi3 },
  do: { label: "Your turn", short: "yours", glyph: "▶", tone: t => t.accent },
  send: { label: "To send", short: "send", glyph: "✉", tone: t => t.ansi5 },
  later: { label: "Later", short: "later", glyph: "◷", tone: t => t.dim },
};
const ORDER = ["decide", "do", "send", "later"];

/** A theme colour with an alpha channel: the glass is the theme, thinned. */
const alpha = (color, amount) =>
  typeof color === "string" && /^#[0-9a-f]{6}$/i.test(color)
    ? color + Math.round(Math.max(0, Math.min(1, amount)) * 255).toString(16).padStart(2, "0")
    : color;

const ago = ms => (ms < 60_000 ? `${Math.max(0, Math.round(ms / 1000))}s` : ms < 3_600_000 ? `${Math.round(ms / 60_000)}m` : `${(ms / 3_600_000).toFixed(1)}h`);
const kilo = n => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : `${Math.round(n / 1000)}k`);

export default class Radar extends View {
  init(_props, cx) {
    this.root = `${appHome()}/radar-bridge`;
    this.sessions = []; // live snapshots, newest first
    this.leaving = new Map(); // key -> { item, sid, at }
    this.entered = new Set(); // card keys that finished their entrance
    this.sent = new Map(); // key -> answer shown before the session confirms it
    this.openKey = null;
    this.commenting = null;
    this.width = 360;
    this.input = InputState.new({ value: "", placeholder: "Write to Claude about this…" });
    this.input.on("submit", (_e, cx) => this.submitComment(cx));
    if (checking()) return;
    cx.spawn(async cx => {
      await exec("mkdir", ["-p", `${this.root}/sessions`, `${this.root}/inbox`]).catch(() => null);
      await this.load(cx);
      for (;;) {
        const watch = watchFolder(`${this.root}/sessions`);
        this.watch = watch;
        await watch;
        await this.load(cx);
      }
    });
    // Sessions that stop publishing drop out; ages tick. Data only, never animation.
    cx.timer.every(5000, cx => this.load(cx));
  }

  close() {
    this.watch?.cancel?.();
  }

  async load(cx) {
    let names = [];
    try {
      names = (await fs.readdir(`${this.root}/sessions`)).filter(name => name.endsWith(".json"));
    } catch {
      names = [];
    }
    const now = Date.now();
    const next = [];
    for (const name of names) {
      try {
        const snap = JSON.parse(await fs.readFile(`${this.root}/sessions/${name}`, "utf8"));
        if (!snap.ended && now - snap.at < LIVE_MS) next.push(snap);
      } catch {
        // mid-write: the next change reads it whole
      }
    }
    next.sort((a, b) => b.at - a.at);
    // Cards that disappeared since the last read leave with a fade.
    const nowKeys = new Set(next.flatMap(s => s.items.map(i => `${s.sid}:${i.id}`)));
    for (const s of this.sessions)
      for (const item of s.items) {
        const key = `${s.sid}:${item.id}`;
        if (!nowKeys.has(key) && !this.leaving.has(key)) {
          const entry = { item, sid: s.sid, at: now, fading: false };
          this.leaving.set(key, entry);
          cx.timer.after(30, cx => { entry.fading = true; cx.notify(); });
          cx.timer.after(LEAVE_MS + 80, cx => { this.leaving.delete(key); cx.notify(); });
        }
      }
    // A sent answer is dropped once the session shows it.
    for (const [key] of this.sent) {
      const [sid, id] = key.split(":");
      const item = next.find(s => s.sid === sid)?.items.find(i => i.id === id);
      if (!item || item.answer) this.sent.delete(key);
    }
    // New cards start transparent and fade in on the next frame.
    let fresh = false;
    for (const key of nowKeys) if (!this.entered.has(key)) fresh = true;
    this.sessions = next;
    setShared("radar.open", this.cards().filter(c => !c.answer).length);
    cx.notify();
    if (fresh) cx.timer.after(30, cx => { for (const key of nowKeys) this.entered.add(key); cx.notify(); });
    const youngest = Math.max(0, ...next.flatMap(s => s.items.map(i => i.at ?? 0)));
    if (now - youngest < FRESH_MS) cx.timer.after(FRESH_MS - (now - youngest) + 50, cx => cx.notify());
  }

  /** Every card of every live session, numbered in display order. */
  cards() {
    const all = this.sessions.flatMap(s =>
      s.items.map(item => {
        const key = `${s.sid}:${item.id}`;
        const sent = this.sent.get(key);
        return { ...item, ...(sent ? { answer: sent.choice || "comment", note: sent.note } : {}), key, sid: s.sid, session: s.name, terminal: s.terminal };
      }),
    );
    return ORDER.flatMap(kind => all.filter(c => c.kind === kind));
  }

  async answer(card, choice, note, cx) {
    const path = `${this.root}/inbox/${card.sid}.json`;
    this.sent.set(card.key, { choice, note });
    this.openKey = null;
    this.commenting = null;
    cx.notify();
    for (let attempt = 0; attempt < 4; attempt++) {
      const before = await readTextFile(path).catch(() => null);
      let entries = [];
      try { entries = before ? JSON.parse(before) : []; } catch { entries = []; }
      const n = Math.max(0, ...entries.map(e => e.n)) + 1;
      const next = [...entries, { n, id: card.id, ...(note ? { note } : { choice }) }].slice(-50);
      try {
        await writeTextFile(path, JSON.stringify(next), before);
        return;
      } catch {
        await cx.sleep(40); // someone wrote in between; read again
      }
    }
  }

  submitComment(cx) {
    const card = this.cards().find(c => c.key === this.commenting);
    const text = this.input.value().trim();
    if (!card || !text) return;
    this.input.set_value("");
    this.answer(card, "", text, cx);
  }

  // ── pieces ────────────────────────────────────────────────
  pill(t, id, text, tone) {
    return div().id(id).flex_none().px(8).h(20).flex().items_center().rounded(10)
      .bg(alpha(tone, 0.16)).border_1().border_color(alpha(tone, 0.32))
      .text_size(11).font_semibold().text_color(tone).child(text);
  }

  sectionHead(t, id, label, tone, note) {
    return h_flex().id(id).gap(8).items_center().mt(6).mb(2).px(2)
      .child(div().text_size(10.5).font_semibold().text_color(tone).child(label.toUpperCase()))
      .when(Boolean(note), el => el.child(div().text_size(10.5).text_color(t.dim).child(note)))
      .child(div().flex_1().h(1).bg(alpha(tone, 0.22)));
  }

  glass(t, id) {
    return v_flex().id(id).rounded(12).bg(alpha(t.raised, 0.62)).border_1().border_color(alpha(t.foreground, 0.08)).shadow_sm();
  }

  card(t, card, number, now) {
    const kind = KINDS[card.kind] ?? KINDS.later;
    const tone = card.answer ? t.dim : kind.tone(t);
    const isOpen = this.openKey === card.key;
    const isFresh = !card.answer && card.at && now - card.at < FRESH_MS;
    const recommended = (card.options ?? []).find(o => o.recommended);
    const hint = card.answer
      ? card.note ? `✎ ${card.note}` : `✓ ${card.answer} · waiting for Claude`
      : card.links ?? (recommended ? `★ ${recommended.label}` : card.source ? `from ${card.source}` : null);
    const multi = this.sessions.length > 1;
    return this.glass(t, `card-${card.key}`).relative().overflow_hidden()
      .opacity(this.entered.has(card.key) ? 1 : 0).transition("opacity", { duration: 380, easing: "ease-out" })
      .when(isOpen, el => el.border_color(alpha(tone, 0.5)).bg(alpha(t.raised, 0.85)))
      .when(isFresh, el => el.border_color(alpha(tone, 0.55)))
      // the accent bar, glowing while the card is new
      .child(div().absolute().left(0).top(0).bottom(0).w(3).bg(tone)
        .when(isFresh, el => el.loop("opacity", { from: 0.35, to: 1, period: 900 })))
      .child(h_flex().id(`head-${card.key}`).pl(14).pr(10).py(9).gap(10).items_start().cursor_pointer()
        .hover(s => s.bg(alpha(t.hover, 0.6)))
        .on_click((_e, cx) => { this.openKey = isOpen ? null : card.key; this.commenting = null; cx.notify(); })
        .child(div().w(18).flex_none().text_size(12).font_semibold().text_color(tone).child(String(number)))
        .child(v_flex().flex_1().min_w(0).gap(3)
          .child(h_flex().gap(6).items_center()
            .child(div().flex_1().min_w(0).truncate().text_size(12.8).font_medium()
              .text_color(card.answer ? t.muted : t.foreground).child(card.title))
            .when(isFresh, el => el.child(this.pill(t, `new-${card.key}`, "✦ new", tone).loop("opacity", { from: 0.5, to: 1, period: 700 }))))
          .when(Boolean(hint) || multi, el => el.child(h_flex().gap(6).min_w(0)
            .when(multi, el => el.child(div().flex_none().text_size(11).text_color(t.accent).child(`◇ ${card.session}`)))
            .when(Boolean(hint), el => el.child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(hint))))))
        .child(div().flex_none().text_size(13).text_color(t.dim).child(isOpen ? "▾" : "›")))
      .when(isOpen, el => el.child(this.detail(t, card, tone)));
  }

  detail(t, card, tone) {
    const options = card.options ?? [];
    const buttons = options.length ? options : card.kind === "decide" ? [] : [{ label: "Done", recommended: true }];
    const block = (id, label, body, color = t.dim) => v_flex().id(id).gap(4)
      .child(div().text_size(10.5).font_semibold().text_color(color).child(label))
      .child(body);
    const md = (id, text) => div().text_size(12.3).text_color(t.foreground).child(TextView.markdown(id, text).selectable(true));
    return v_flex().id(`detail-${card.key}`).px(14).pb(12).pt(2).gap(12)
      .child(div().h(1).bg(alpha(t.foreground, 0.07)))
      .when(Boolean(card.why), el => el.child(block(`why-${card.key}`, "WHY NOW", md(`why-md-${card.key}`, card.why))))
      .when(Boolean(card.recommendation), el => el.child(block(`rec-${card.key}`, "★ RECOMMENDED",
        div().text_size(12.3).text_color(tone).child(card.recommendation), tone)))
      .when(card.kind === "decide" && options.length > 0, el => el.child(block(`opts-${card.key}`, "OPTIONS",
        v_flex().gap(6).children(options.map((o, n) => h_flex().id(`o-${card.key}-${n}`).gap(8).items_start()
          .child(div().w(12).flex_none().text_color(o.recommended ? tone : t.dim).child(o.recommended ? "★" : "○"))
          .child(v_flex().flex_1().min_w(0)
            .child(div().text_size(12.3).font_medium().text_color(o.recommended ? tone : t.foreground).child(o.label))
            .when(Boolean(o.effect), el => el.child(div().text_size(11.5).text_color(t.dim).child(o.effect)))))))))
      .when(Boolean(card.steps), el => el.child(block(`steps-${card.key}`, card.kind === "send" ? "MESSAGE" : "STEPS", md(`steps-md-${card.key}`, card.steps))))
      .when(Boolean(card.next), el => el.child(block(`next-${card.key}`, "AFTER YOU ANSWER",
        div().text_size(12).text_color(t.muted).child(card.next))))
      .when(this.commenting === card.key, el => el.child(Input.new(this.input).h(34).px(10).rounded(9)
        .border_1().border_color(alpha(t.accent, 0.6)).bg(alpha(t.background, 0.7)).text_size(12.5).text_color(t.foreground)))
      .child(h_flex().gap(6).flex_wrap()
        .when(!card.answer, el => el.children(buttons.map((o, n) => this.button(t, `b-${card.key}-${n}`,
          o.recommended ? `★ ${o.label}` : o.label, o.recommended, tone, (_e, cx) => this.answer(card, o.label, undefined, cx)))))
        .child(this.button(t, `c-${card.key}`, this.commenting === card.key ? "Send" : "Comment", false, tone, (_e, cx) => {
          if (this.commenting === card.key) return this.submitComment(cx);
          this.commenting = card.key;
          this.input.set_value("");
          this.input.focus();
          cx.notify();
        }))
        .when(Boolean(card.terminal), el => el.child(this.button(t, `go-${card.key}`, "Go to session ↗", false, tone,
          () => run("pane.focus", { terminal: card.terminal })))));
  }

  button(t, id, label, primary, tone, onClick) {
    return div().id(id).h(28).px(12).flex().items_center().rounded(8).cursor_pointer().text_size(12).font_medium()
      .when(primary, el => el.bg(tone).text_color(t.solid_foreground ?? t.background).hover(s => s.opacity(0.88)))
      .when(!primary, el => el.bg(alpha(t.foreground, 0.05)).border_1().border_color(alpha(t.foreground, 0.12))
        .text_color(t.foreground).hover(s => s.bg(alpha(t.foreground, 0.1))))
      .on_click(onClick).child(label);
  }

  leavingRow(t, key, entry) {
    return h_flex().id(`gone-${key}`).px(14).py(6).gap(10).rounded(10)
      .opacity(entry.fading ? 0 : 1).transition("opacity", { duration: LEAVE_MS, easing: "ease-in" })
      .child(div().w(18).text_color(t.done).child("✓"))
      .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(t.dim).child(entry.item.title));
  }

  agentRow(t, session, agent, depth) {
    const quiet = agent.status === "running" && agent.quietMs != null && agent.quietMs > STALE_MS;
    const live = agent.status === "running" || agent.status === "waiting";
    const tone = quiet ? t.blocked : agent.status === "waiting" ? t.blocked : live ? t.working
      : agent.status === "failed" ? t.ansi1 : agent.status === "completed" ? t.done : t.idle;
    const max = Math.max(1, ...agent.spark);
    const status = live
      ? quiet ? div().text_color(tone).loop("opacity", { from: 0.3, to: 1, period: 1400 }).child("⏸")
        : agent.status === "waiting" ? div().text_color(tone).frames(["◐", "◓", "◑", "◒"], 180).child("◐")
          : svg("mods/radar/ring.svg").size(12).text_color(tone).spin(800)
      : div().text_color(tone).child(agent.status === "completed" ? "✓" : agent.status === "failed" ? "✕" : "○");
    const line = !live ? null : quiet ? `quiet for ${ago(agent.quietMs)} · last: ${agent.last ?? "–"}`
      : agent.last ? `↳ ${agent.last} · ${ago(agent.quietMs ?? 0)} ago` : null;
    return v_flex().id(`ag-${session.sid}-${agent.id}`).pl(10 + depth * 14).pr(10).py(7).gap(3).rounded(10)
      .hover(s => s.bg(alpha(t.hover, 0.5)))
      .child(h_flex().gap(8).items_center()
        .child(div().w(14).flex_none().flex().justify_center().child(status))
        .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_medium().text_color(live ? t.foreground : t.muted).child(agent.name))
        .when(Boolean(agent.model), el => el.child(div().flex_none().text_size(10.5).text_color(t.dim).child(agent.model)))
        // activity sparkline: bars that grow to their new height
        .when(live, el => el.child(h_flex().flex_none().h(14).gap(1).items_end().px(4).py(1).rounded(4).bg(alpha(t.foreground, 0.05))
          .children(agent.spark.map((count, n) => div().id(`sp-${agent.id}-${n}`).w(3).rounded(1)
            .h(count ? Math.max(2, Math.round((count / max) * 12)) : 1)
            .bg(count ? tone : alpha(t.foreground, 0.12))
            .transition("height", { duration: 500, easing: "ease-out" }))))))
      .child(h_flex().pl(22).gap(8)
        .child(div().flex_1().min_w(0).truncate().text_size(11.3).text_color(quiet ? tone : t.dim).child(line ?? ""))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(`${ago(agent.ageMs)} · ${agent.calls} calls`)));
  }

  agentsView(t) {
    const all = this.sessions.flatMap(s => s.agents.map(a => ({ s, a })));
    const live = all.filter(({ a }) => a.status === "running" || a.status === "waiting" || a.status === "pending");
    const running = live.filter(({ a }) => a.status === "running" && !(a.quietMs > STALE_MS)).length;
    const quiet = live.filter(({ a }) => a.status === "running" && a.quietMs > STALE_MS).length;
    const waiting = live.filter(({ a }) => a.status === "waiting").length;
    const note = all.length
      ? [`${running} running`, quiet && `${quiet} quiet`, waiting && `${waiting} waiting`, all.length - live.length && `${all.length - live.length} done`].filter(Boolean).join(" · ")
      : "none yet";
    const multi = this.sessions.length > 1;
    const rank = a => ({ waiting: 0, running: 1, pending: 2 })[a.status] ?? 5;
    return v_flex().id("agents").gap(4)
      .child(this.sectionHead(t, "agents-head", "⚙ Agents", t.working, note))
      .when(all.length > 0, el => el.child(this.glass(t, "agents-glass").p(4).gap(1).children(
        this.sessions.flatMap(s => {
          const rows = [...s.agents].sort((x, y) => rank(x) - rank(y))
            .map(a => this.agentRow(t, s, a, a.parentId && s.agents.some(p => p.id === a.parentId) ? 1 : 0));
          if (!rows.length) return [];
          return multi
            ? [div().id(`sess-${s.sid}`).px(10).pt(6).pb(2).text_size(10.5).font_semibold().text_color(t.accent).child(`◇ ${s.name}`), ...rows]
            : rows;
        }))));
  }

  contextView(t, session) {
    const m = session.meter;
    if (!m?.parts?.length) return null;
    const palette = [t.accent, t.ansi5, t.ansi2, t.ansi6, t.ansi3, t.ansi4];
    const hot = m.pct >= 80, tone = m.pct >= 80 ? t.ansi1 : m.pct >= 60 ? t.ansi3 : t.ansi2;
    const inner = Math.max(80, this.width - 2 * 10 - 2 * 12 - 2);
    const note = `${m.pct}%${m.compactAt ? ` · compacts at ${kilo(m.compactAt)}` : ""}${m.turnsLeft != null && m.turnsLeft <= 30 ? ` · ~${m.turnsLeft} turns` : ""}`;
    const label = this.sessions.length > 1 ? `▤ Context · ${session.name}` : "▤ Context";
    return v_flex().id(`ctx-${session.sid}`).gap(4)
      .child(this.sectionHead(t, `ctx-head-${session.sid}`, label, tone, note))
      .child(this.glass(t, `ctx-glass-${session.sid}`).px(12).py(10).gap(8)
        .child(div().id(`bar-${session.sid}`).relative().h(8).w(inner).rounded(4).bg(alpha(t.foreground, 0.08)).overflow_hidden()
          .child(h_flex().h_full().children(m.parts.map((p, n) => div().id(`seg-${session.sid}-${n}`).h_full()
            .w(Math.max(0, (p.pct / 100) * inner)).bg(palette[n % palette.length])
            .transition("width", { duration: 900, easing: "ease-out" }))))
          .when(Boolean(m.compactPct), el => el.child(div().id(`mark-${session.sid}`).absolute().top(0).bottom(0).w(2).bg(t.ansi3)
            .left(Math.round(((m.compactPct ?? 0) / 100) * inner)).transition("left", { duration: 600, easing: "ease-out" })
            .when(hot, el => el.loop("opacity", { from: 0.3, to: 1, period: 1100 })))))
        .child(h_flex().flex_wrap().gap(10).children(m.parts.map((p, n) => h_flex().id(`lg-${session.sid}-${n}`).gap(5).items_center()
          .child(div().size(7).rounded(4).bg(palette[n % palette.length]))
          .child(div().text_size(11).text_color(t.muted).child(`${p.name} ${p.pct}%`))))));
  }

  render(cx) {
    const t = theme();
    const now = Date.now();
    const cards = this.cards();
    const open = cards.filter(c => !c.answer);
    const answered = cards.filter(c => c.answer);
    const counts = ORDER.map(k => [k, open.filter(c => c.kind === k).length]).filter(([, n]) => n > 0);
    const position = card => cards.indexOf(card) + 1;
    const leaving = [...this.leaving.entries()];
    const groups = [
      ...ORDER.map(kind => ({ id: kind, label: `${KINDS[kind].glyph} ${KINDS[kind].label}`, tone: KINDS[kind].tone(t), of: open.filter(c => c.kind === kind) })),
      { id: "answered", label: "✓ Answered", tone: t.done, of: answered, note: "waiting for Claude" },
    ];
    const bare = props()?.bare === true;

    const header = h_flex().id("radar-head").h(bare ? 32 : 42).flex_none().px(14).gap(8).items_center()
      .when(!bare, el => el.border_b(1).border_color(t.border))
      .child(div().size(7).rounded(4).bg(open.length ? t.ansi3 : t.done)
        .when(open.length > 0, el => el.loop("opacity", { from: 0.35, to: 1, period: 1600 })))
      .child(div().flex_none().font_medium().text_size(12.5).child(open.length ? "Needs you" : "Radar"))
      .child(div().flex_1())
      .child(h_flex().flex_none().gap(4).children(counts.map(([k, n]) => this.pill(t, `count-${k}`, this.width >= 420 ? `${n} ${KINDS[k].short}` : `${KINDS[k].glyph} ${n}`, KINDS[k].tone(t)))));

    const empty = this.glass(t, "empty").items_center().py(26).px(18).gap(6)
      .child(svg("mods/radar/radar.svg").size(26).text_color(alpha(t.accent, 0.8)).spin(6000))
      .child(div().text_size(13).font_medium().text_color(t.foreground).child(this.sessions.length ? "Nothing waiting on you" : "No Claude session connected"))
      .child(div().text_size(11.5).text_color(t.dim).text_center().child(this.sessions.length
        ? "Decisions, tasks and messages land here as Claude and its agents report them."
        : "Start Claude Code in a Herdr terminal with the radar mod: its cards, agents and context show up here."));

    return v_flex().id("radar").size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(13)
      .when(!bare, el => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      .on_size_change(({ width }, cx) => {
        // Sizes arrive in window px; layout lengths are zoom-free.
        const logical = width / (settings()?.zoom || 1);
        if (Math.abs(logical - this.width) > 1) { this.width = logical; cx.notify(); }
      })
      .child(header)
      .child(v_flex().id("radar-scroll").flex_1().min_h(0).overflow_y_scrollbar().px(10).pb(14).pt(4).gap(8)
        .when(cards.length === 0 && leaving.length === 0, el => el.child(empty))
        .children(groups.filter(g => g.of.length || leaving.some(([, e]) => (g.id === "answered" ? false : e.item.kind === g.id))).map(g =>
          v_flex().id(`group-${g.id}`).gap(6)
            .child(this.sectionHead(t, `head-${g.id}`, g.label, g.tone, g.note ? `${g.of.length} · ${g.note}` : String(g.of.length)))
            .children(g.of.map(card => this.card(t, card, position(card), now)))
            .children(leaving.filter(([, e]) => e.item.kind === g.id).map(([key, e]) => this.leavingRow(t, key, e)))))
        .when(this.sessions.length > 0, el => el.child(this.agentsView(t)))
        .children(this.sessions.map(s => this.contextView(t, s)).filter(Boolean)));
  }
}
