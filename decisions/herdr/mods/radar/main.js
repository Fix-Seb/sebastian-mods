// Radar: everything waiting on you across your Claude Code sessions (decisions,
// tasks, messages to send), their live agents and each session's context window.
// Each Claude session with the radar mod publishes radar-bridge/sessions/<id>.json;
// an answer clicked here goes back through radar-bridge/inbox/<id>.json.
// Two views: Master (every chat as a lane: its agents' activity, open cards by kind,
// context gauge, shipping line) and Chat (one chat roomy: its cards to answer, shipping, agents, context).
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Button, TextareaState, Textarea, TextView } from "gpui-base";
import { theme, props, appHome, run, exec, checking, watchFolder, writeTextFile, readTextFile, setShared, shared, settings, focused, nextCommand } from "herdr";
import * as fs from "fs/promises";

const LIVE_MS = 60_000; // a session that has not published for this long is gone
const FRESH_MS = 6_000; // a card this young wears its "new" glow
const LEAVE_MS = 420; // a card that went away fades out this long
const STALE_MS = 3 * 60_000;

const KINDS = {
  decide: { label: "To decide", short: "decide", glyph: "◆", tone: t => t.ansi3 },
  do: { label: "Your turn", short: "yours", glyph: "▶", tone: t => t.accent },
  send: { label: "To send", short: "send", glyph: "✉", tone: t => t.ansi5 },
  later: { label: "Later", short: "later", glyph: "◷", tone: t => t.muted }, // dim fails 4.5:1 on raised
};
const ORDER = ["decide", "do", "send", "later"];

// One type scale and one spacing scale; the panel steps between three widths
// (its layout allows 280-900 px) instead of shrinking text to fit.
const TYPE = { label: 11, meta: 11.5, body: 12.5, title: 13.5 };
const MEASURE = 760; // past this a wide panel centres its column instead of stretching every line
const tier = width => (width < 340 ? "narrow" : width >= 520 ? "wide" : "normal");
const SPACE = {
  narrow: { edge: 8, pad: 10, gap: 8, type: { ...TYPE, body: 12, title: 13 } },
  normal: { edge: 10, pad: 12, gap: 10, type: TYPE },
  wide: { edge: 14, pad: 16, gap: 12, type: { ...TYPE, body: 13, title: 14 } },
};

/** A theme colour with an alpha channel: the glass is the theme, thinned. */
const alpha = (color, amount) =>
  typeof color === "string" && /^#[0-9a-f]{6}$/i.test(color)
    ? color + Math.round(Math.max(0, Math.min(1, amount)) * 255).toString(16).padStart(2, "0")
    : color;

const ago = ms => (ms < 60_000 ? `${Math.max(0, Math.round(ms / 1000))}s` : ms < 3_600_000 ? `${Math.round(ms / 60_000)}m` : `${(ms / 3_600_000).toFixed(1)}h`);
/** A session's name for headers: the chat's own name (`/rename`) and its folder; unnamed, folder plus short id
 *  so two chats in one folder differ. Narrow panels keep the first part alone. */
const label = (s, narrow) => (s.title ? (narrow ? s.title : `${s.title} · ${s.name}`) : `${s.name} · ${String(s.sid).slice(0, 4)}`);
/** Shipping: what a chat pushed, opened, merged, deployed (radar-bridge `ship`), as short parts.
 *  One part per PR (its latest state), per deploy target, and the last push; failures first. */
// Success text is ansi2, not done: done misses 4.5:1 on the light theme's raised surface.
const REVIEW = { APPROVED: "approved", CHANGES_REQUESTED: "changes requested", REVIEW_REQUIRED: "review needed" };
const shipping = (t, session, now) => {
  const ship = session.ship ?? [];
  const latest = new Map();
  for (const e of ship) latest.set(e.n ? `pr:${e.repo ?? ""}#${e.n}` : e.kind === "push" ? "push" : `${e.kind}:${e.ref}`, e);
  const parts = [...latest.values()].map(e => {
    const failed = e.state === "failed";
    if (e.kind === "push") return { e, text: `⇡ ${e.ref}${failed ? " ✕" : ""}`, tone: failed ? t.ansi1 : t.muted, red: failed };
    if (e.kind === "deploy") return { e, text: failed ? `deploy ✕ ${e.ref}` : `deploy ✓ ${ago(now - e.at)}`, tone: failed ? t.ansi1 : t.ansi2, red: failed };
    const ref = e.ref;
    if (failed) return { e, text: `${ref} ✕ ${e.kind === "merge" ? "merge failed" : "failed"}`, tone: t.ansi1, red: true };
    if (e.pr === "merged") return { e, text: `${ref} ✓ merged`, tone: t.ansi2 };
    if (e.pr === "closed") return { e, text: `${ref} closed`, tone: t.muted };
    if (e.ci === "fail") return { e, text: `${ref} CI ✕ red`, tone: t.ansi1, red: true, ci: true };
    if (e.review === "CHANGES_REQUESTED") return { e, text: `${ref} changes requested`, tone: t.ansi3 };
    if (e.ci === "pending") return { e, text: `${ref} CI ● running`, tone: t.ansi3 };
    if (e.kind === "merge" && e.auto) return { e, text: `${ref} auto-merge${e.ci === "pass" ? " · CI ✓" : ""}`, tone: t.accent };
    if (e.ci === "pass") return { e, text: `${ref} CI ✓${e.review === "APPROVED" ? " · approved" : ""}`, tone: t.ansi2 };
    return { e, text: `${ref} open`, tone: t.muted };
  });
  parts.sort((a, b) => Number(Boolean(b.red)) - Number(Boolean(a.red)) || b.e.at - a.e.at);
  const prs = [...latest.values()].filter(e => e.n && e.state === "ok" && e.pr !== "merged" && e.pr !== "closed").length;
  const ciRed = parts.filter(p => p.red && p.ci).length;
  const failed = parts.filter(p => p.red && !p.ci).length;
  return { parts, prs, ciRed, failed, red: ciRed + failed };
};
const kilo = n => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : `${Math.round(n / 1000)}k`);

export default class Radar extends View {
  init(_props, cx) {
    this.root = `${appHome()}/radar-bridge`;
    this.sessions = []; // live snapshots, oldest session first
    this.leaving = new Map(); // key -> { item, sid, at }
    this.entered = new Set(); // card keys that finished their entrance
    this.sent = new Map(); // key -> answer shown before the session confirms it
    this.failed = new Set(); // card keys whose answer could not be written
    this.openKey = null;
    this.commenting = null;
    this.typing = false;
    this.width = 368;
    this.view = shared("radar.view") === "chat" ? "chat" : "master";
    this.chatSid = shared("radar.chat") ?? null; // the chat the Chat view shows; follows the focused Claude terminal
    this.focusTerm = undefined;
    this.input = TextareaState.new({ value: "", placeholder: "Write to Claude about this card…", rows: 2 });
    this.input.set_auto_grow(2, 8);
    // Plain Enter is a new line; only Cmd/Ctrl+Enter sends, so half a comment never reaches Claude.
    this.input.on("submit", (e, cx) => { if (e?.secondary) this.submitComment(cx); });
    this.input.on("change", (_e, cx) => cx.notify()); // Send enables with the first character
    this.input.on("focus", (_e, cx) => { this.typing = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.typing = false; cx.notify(); });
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
    // Key commands (keys.json: "alt-r": "radar:view"): view flips Master/Chat; master and chat pick one.
    cx.spawn(async cx => {
      for (;;) {
        const c = await nextCommand();
        if (c === "master" || c === "chat") this.setView(c, cx);
        else if (c === "view") this.setView(this.view === "chat" ? "master" : "chat", cx);
      }
    });
    // Focusing a Claude terminal makes its chat the Chat view's chat; a picked chip holds until focus moves.
    cx.timer.every(1000, cx => this.followFocus(cx));
  }

  followFocus(cx) {
    const term = focused()?.terminal ?? null;
    const s = this.sessions.find(s => s.terminal && s.terminal === term);
    // keyed on terminal and its chat: a chat starting in the already-focused terminal still gets picked
    const seen = `${term}|${s?.sid ?? ""}`;
    if (seen === this.focusTerm) return;
    this.focusTerm = seen;
    if (s && s.sid !== this.chatSid) this.pickChat(s.sid, cx);
  }

  pickChat(sid, cx) {
    this.chatSid = sid;
    setShared("radar.chat", sid);
    cx.notify();
  }

  setView(view, cx) {
    this.view = view;
    setShared("radar.view", view);
    cx.notify();
  }

  /** From a Master lane into that chat, optionally with one card open. */
  openChat(sid, key, cx) {
    this.openKey = key ?? null;
    this.commenting = null;
    this.pickChat(sid, cx);
    this.setView("chat", cx);
  }

  chat() {
    return this.sessions.find(s => s.sid === this.chatSid) ?? this.sessions[0] ?? null;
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
    // Stable order: by session start, then id. Never by `at`, which every 3 s heartbeat moves.
    next.sort((a, b) => (a.started ?? 0) - (b.started ?? 0) || String(a.sid).localeCompare(String(b.sid)));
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
    this.followFocus(cx);
    cx.notify();
    if (fresh) cx.timer.after(30, cx => { for (const key of nowKeys) this.entered.add(key); cx.notify(); });
    const youngest = Math.max(0, ...next.flatMap(s => s.items.map(i => i.at ?? 0)));
    if (now - youngest < FRESH_MS) cx.timer.after(FRESH_MS - (now - youngest) + 50, cx => cx.notify());
  }

  /** Every card of every live session. `number` is its place in its own session,
   *  the same number that session's Needs-you pane shows. */
  cards(sessions = this.sessions) {
    const narrow = tier(this.width) === "narrow";
    const all = sessions.flatMap(s =>
      s.items.map((item, n) => {
        const key = `${s.sid}:${item.id}`;
        const sent = this.sent.get(key);
        return { ...item, ...(sent ? { answer: sent.choice || "comment", note: sent.note } : {}), key, number: n + 1, sid: s.sid, session: label(s, narrow), terminal: s.terminal };
      }),
    );
    return ORDER.flatMap(kind => all.filter(c => c.kind === kind));
  }

  async answer(card, choice, note, cx) {
    const path = `${this.root}/inbox/${card.sid}.json`;
    this.sent.set(card.key, { choice, note });
    this.failed.delete(card.key);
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
    // Never written: put the card back as it was and say so, rather than "waiting for Claude".
    this.sent.delete(card.key);
    this.failed.add(card.key);
    this.openKey = card.key;
    if (note) { this.commenting = card.key; this.input.set_value(note); }
    cx.notify();
  }

  submitComment(cx) {
    const card = this.cards().find(c => c.key === this.commenting);
    const text = this.input.value().trim();
    if (!card || !text) return;
    this.input.set_value("");
    this.answer(card, "", text, cx);
  }

  startComment(card, cx) {
    this.commenting = card.key;
    this.input.set_value("");
    this.input.focus();
    cx.notify();
  }

  cancelComment(cx) {
    this.commenting = null;
    this.input.set_value("");
    this.input.blur();
    cx.notify();
  }

  // ── pieces ────────────────────────────────────────────────
  pill(t, id, text, tone) {
    return div().id(id).flex_none().px(8).h(20).flex().items_center().rounded(10)
      .bg(alpha(tone, 0.16)).border_1().border_color(alpha(tone, 0.32))
      .text_size(TYPE.label).font_semibold().text_color(tone).child(text);
  }

  sectionHead(t, id, label, tone, note) {
    return h_flex().id(id).gap(8).items_center().mt(8).px(2).min_w(0)
      .child(div().flex_none().text_size(TYPE.label).font_semibold().text_color(tone).child(label.toUpperCase()))
      .when(Boolean(note), el => el.child(div().flex_shrink(1).min_w(0).truncate().text_size(TYPE.label).text_color(t.muted).child(note)))
      .child(div().flex_1().min_w(12).h(1).bg(alpha(tone, 0.22)));
  }

  /** The one surface every card and list sits on: a border, no shadow on top of it. */
  surface(t, id) {
    return v_flex().id(id).rounded(12).bg(alpha(t.raised, 0.62)).border_1().border_color(alpha(t.foreground, 0.08));
  }

  card(t, s, card, now) {
    const kind = KINDS[card.kind] ?? KINDS.later;
    const tone = card.answer ? t.muted : kind.tone(t);
    const isOpen = this.openKey === card.key;
    const isFresh = !card.answer && card.at && now - card.at < FRESH_MS;
    const recommended = (card.options ?? []).find(o => o.recommended);
    const hint = card.answer
      ? card.note ? `✎ ${card.note}` : `✓ ${card.answer} · waiting for Claude`
      : card.links ?? (recommended ? `★ ${recommended.label}` : card.source ? `from ${card.source}` : null);
    return this.surface(t, `card-${card.key}`).overflow_hidden()
      .opacity(this.entered.has(card.key) ? 1 : 0).transition("opacity", { duration: 220, easing: "ease-out" })
      .when(isOpen, el => el.border_color(alpha(tone, 0.45)).bg(alpha(t.raised, 0.85)))
      .when(isFresh && !isOpen, el => el.border_color(alpha(tone, 0.55)))
      .child(Button.new(`head-${card.key}`).w_full().flex().flex_row().px(s.pad).py(s.pad - 2).gap(s.gap).items_start().cursor_pointer()
        .accessibility_label(`${kind.label}: ${card.title}`)
        .hover(st => st.bg(alpha(t.hover, 0.6))).focus(st => st.bg(alpha(t.accent, 0.14)))
        .on_click((_e, cx) => { this.openKey = isOpen ? null : card.key; this.commenting = null; cx.notify(); })
        .child(div().min_w(16).flex_none().text_size(s.type.title).line_height(1.35).font_semibold().text_color(tone).child(String(card.number)))
        .child(v_flex().flex_1().min_w(0).gap(4)
          // the whole title, wrapped: a card is its question, never an ellipsis
          .child(div().w_full().text_size(s.type.title).line_height(1.35).font_medium()
            .text_color(card.answer ? t.muted : t.foreground).child(card.title))
          .when(Boolean(hint) || isFresh, el => el.child(h_flex().gap(8).min_w(0).items_center()
            .when(isFresh, el => el.child(this.pill(t, `new-${card.key}`, "new", tone)))
            .when(Boolean(hint), el => el.child(div().flex_1().min_w(0).truncate().text_size(TYPE.meta).text_color(t.muted).child(hint))))))
        .child(div().flex_none().w(12).text_size(s.type.title).line_height(1.35).text_color(t.dim).child(isOpen ? "▾" : "›")))
      .when(this.failed.has(card.key), el => el.child(div().px(s.pad).pb(8).text_size(TYPE.meta).text_color(t.ansi1)
        .child("Couldn't hand this answer to Claude. Try again.")))
      .when(isOpen, el => el.child(this.detail(t, s, card, tone)));
  }

  detail(t, s, card, tone) {
    const options = card.options ?? [];
    const open = !card.answer;
    // Decisions answer with their options; anything else is done with one click.
    const choices = options.length ? options : card.kind === "decide" ? [] : [{ label: "Done", recommended: true }];
    const commenting = this.commenting === card.key;
    const block = (id, label, body, color = t.muted) => v_flex().id(id).gap(4)
      .child(div().text_size(TYPE.label).font_semibold().text_color(color).child(label))
      .child(body);
    const prose = (id, text) => div().max_w(620).text_size(s.type.body).line_height(1.5).text_color(t.foreground)
      .child(TextView.markdown(id, text).selectable(true));
    return v_flex().id(`detail-${card.key}`).px(s.pad).pb(s.pad).gap(14)
      .child(div().h(1).bg(alpha(t.foreground, 0.07)))
      .when(Boolean(card.why), el => el.child(block(`why-${card.key}`, "WHY NOW", prose(`why-md-${card.key}`, card.why))))
      .when(Boolean(card.recommendation), el => el.child(block(`rec-${card.key}`, "★ RECOMMENDED",
        prose(`rec-md-${card.key}`, card.recommendation), tone)))
      .when(Boolean(card.steps), el => el.child(block(`steps-${card.key}`, card.kind === "send" ? "MESSAGE" : "STEPS", prose(`steps-md-${card.key}`, card.steps))))
      .when(Boolean(card.next), el => el.child(block(`next-${card.key}`, "AFTER YOU ANSWER",
        prose(`next-md-${card.key}`, card.next))))
      // Each choice is one button carrying its consequence, so nothing is listed twice.
      .when(open && choices.length > 0, el => el.child(block(`opts-${card.key}`, card.kind === "decide" ? "CHOOSE" : "WHEN IT'S DONE",
        v_flex().gap(6).children(choices.map((o, n) => this.choice(t, s, card, o, n, tone))))))
      .when(commenting, el => el.child(this.commentBox(t, s, card)))
      .child(h_flex().gap(8).flex_wrap().items_center()
        // "Go to" lives once, in the chat's head above the cards
        .when(!commenting, el => el.child(this.button(t, `c-${card.key}`, "Comment", "Write to Claude about this card", (_e, cx) => this.startComment(card, cx)))));
  }

  /** An answer: label and effect in one target, the recommended one filled with the card's tone. */
  choice(t, s, card, o, n, tone) {
    const rec = Boolean(o.recommended);
    return Button.new(`b-${card.key}-${n}`).w_full().min_h(32).flex().flex_col().justify_center().items_start().px(12).py(7).gap(2).rounded(8).cursor_pointer()
      .accessibility_label(o.effect ? `${o.label}: ${o.effect}` : o.label)
      .when(rec, el => el.bg(alpha(tone, 0.18)).border_1().border_color(alpha(tone, 0.55)).hover(st => st.bg(alpha(tone, 0.28))))
      .when(!rec, el => el.bg(alpha(t.foreground, 0.04)).border_1().border_color(alpha(t.foreground, 0.12)).hover(st => st.bg(alpha(t.foreground, 0.09))))
      .focus(st => st.border_color(t.accent))
      .on_click((_e, cx) => this.answer(card, o.label, undefined, cx))
      .child(h_flex().gap(6).items_start()
        .when(rec, el => el.child(div().flex_none().text_size(s.type.body).font_semibold().text_color(tone).child("★")))
        .child(div().flex_1().min_w(0).text_size(s.type.body).font_semibold().text_color(rec ? tone : t.foreground).child(o.label)))
      .when(Boolean(o.effect), el => el.child(div().pl(rec ? 18 : 0).text_size(TYPE.meta).line_height(1.4).text_color(t.muted).child(o.effect)));
  }

  /** The comment field: full width, grows with the text, Escape backs out. */
  commentBox(t, s, card) {
    const ready = Boolean(this.input.value().trim());
    return v_flex().id(`comment-${card.key}`).gap(6)
      .on_key_down((e, cx) => {
        if (e.key === "escape") { this.cancelComment(cx); cx.stop_propagation(); }
        else if (e.key === "enter" && (e.modifiers?.platform || e.modifiers?.control)) { this.submitComment(cx); cx.stop_propagation(); }
      })
      .child(div().text_size(TYPE.label).font_semibold().text_color(t.muted).child("COMMENT TO CLAUDE"))
      .child(div().w_full().px(10).py(8).rounded(8).border_1().cursor_text()
        .border_color(this.typing ? t.accent : alpha(t.foreground, 0.18)).bg(alpha(t.background, 0.7))
        .child(Textarea.new(this.input).w_full().text_size(s.type.body).text_color(t.foreground)))
      .child(h_flex().mt(2).gap(8).items_center()
        .child(div().flex_1())
        .child(this.button(t, `cancel-${card.key}`, "Cancel", "Discard the comment", (_e, cx) => this.cancelComment(cx)))
        .child(this.button(t, `send-${card.key}`, "Send", "Send the comment to Claude", (_e, cx) => this.submitComment(cx), true, !ready)));
  }

  button(t, id, label, description, onClick, primary = false, disabled = false) {
    return Button.new(id).h(30).px(12).flex().items_center().rounded(8).text_size(TYPE.meta + 0.5).font_medium()
      .accessibility_label(description).disabled(disabled)
      .when(primary && !disabled, el => el.bg(t.accent).text_color(t.accent_foreground ?? t.background).cursor_pointer().hover(st => st.opacity(0.88)))
      .when(!primary || disabled, el => el.bg(alpha(t.foreground, 0.05)).border_1().border_color(alpha(t.foreground, 0.14))
        .text_color(disabled ? t.dim : t.foreground).when(!disabled, el => el.cursor_pointer().hover(st => st.bg(alpha(t.foreground, 0.1)))))
      .focus(st => st.border_1().border_color(t.accent))
      .on_click((e, cx) => { if (!disabled) onClick(e, cx); }).child(label);
  }

  leavingRow(t, s, key, entry) {
    return h_flex().id(`gone-${key}`).px(s.pad).py(6).gap(s.gap).rounded(10)
      .opacity(entry.fading ? 0 : 1).transition("opacity", { duration: LEAVE_MS, easing: "ease-in" })
      .child(div().min_w(16).text_color(t.done).child("✓"))
      .child(div().flex_1().min_w(0).truncate().text_size(s.type.body).text_color(t.muted).child(entry.item.title));
  }

  /** An agent's state as both views draw it: tone, the animated status mark, and its activity bars. */
  agentState(t, agent) {
    const quiet = agent.status === "running" && agent.quietMs != null && agent.quietMs > STALE_MS;
    const live = agent.status === "running" || agent.status === "waiting";
    const tone = quiet ? t.blocked : agent.status === "waiting" ? t.blocked : live ? t.working
      : agent.status === "failed" ? t.ansi1 : agent.status === "completed" ? t.done : t.muted;
    const status = live
      ? quiet ? div().text_color(tone).loop("opacity", { from: 0.3, to: 1, period: 1400 }).child("⏸")
        : agent.status === "waiting" ? div().text_color(tone).frames(["◐", "◓", "◑", "◒"], 180).child("◐")
          : svg("mods/radar/ring.svg").size(12).text_color(tone).spin(800)
      : div().text_color(tone).child(agent.status === "completed" ? "✓" : agent.status === "failed" ? "✕" : "○");
    return { quiet, live, tone, status };
  }

  /** Activity sparkline: one bar per time slice, growing to its new height. */
  spark(t, id, agent, tone, height = 12, bar = 3) {
    const spark = agent.spark ?? [];
    const max = Math.max(1, ...spark);
    return h_flex().id(id).flex_none().h(height + 2).gap(1).items_end().px(4).py(1).rounded(4).bg(alpha(t.foreground, 0.05))
      .children(spark.map((count, n) => div().id(`${id}-${n}`).w(bar).rounded(1)
        .h(count ? Math.max(2, Math.round((count / max) * height)) : 1)
        .bg(count ? tone : alpha(t.foreground, 0.12))
        .transition("height", { duration: 500, easing: "ease-out" })));
  }

  agentRow(t, s, session, agent, depth) {
    const { quiet, live, tone, status } = this.agentState(t, agent);
    const last = agent.last?.replace(/\s+/g, " "); // a multi-line command stays one line
    const line = !live ? null : quiet ? `quiet for ${ago(agent.quietMs)} · last: ${last ?? "–"}`
      : last ? `↳ ${last} · ${ago(agent.quietMs ?? 0)} ago` : null;
    const meta = div().flex_none().text_size(TYPE.label).text_color(t.muted).child(`${ago(agent.ageMs)} · ${agent.calls} calls`);
    const wide = s === SPACE.wide;
    return v_flex().id(`ag-${session.sid}-${agent.id}`).pl(8 + depth * 14).pr(8).py(6).gap(2).rounded(8)
      .hover(st => st.bg(alpha(t.hover, 0.5)))
      .child(h_flex().gap(8).items_center()
        .child(div().w(14).flex_none().flex().justify_center().child(status))
        .child(div().flex_1().min_w(0).truncate().text_size(s.type.body).font_medium().text_color(live ? t.foreground : t.muted).child(agent.name))
        .when(Boolean(agent.model) && s !== SPACE.narrow, el => el.child(div().flex_none().text_size(TYPE.label).text_color(t.muted).child(agent.model)))
        // activity sparkline: bars that grow to their new height
        .when(live, el => el.child(this.spark(t, `sp-${session.sid}-${agent.id}`, agent, tone)))
        // finished agents keep age and calls on their one line; wide panels do it for all
        .when(!line || wide, el => el.child(meta)))
      .when(Boolean(line), el => el.child(h_flex().pl(22).gap(8)
        .child(div().flex_1().min_w(0).truncate().text_size(TYPE.meta).text_color(quiet ? tone : t.muted).child(line))
        .when(!wide, el => el.child(meta))));
  }

  agentsView(t, s, sessions) {
    const all = sessions.flatMap(s => s.agents.map(a => ({ s, a })));
    const live = all.filter(({ a }) => a.status === "running" || a.status === "waiting" || a.status === "pending");
    const running = live.filter(({ a }) => a.status === "running" && !(a.quietMs > STALE_MS)).length;
    const quiet = live.filter(({ a }) => a.status === "running" && a.quietMs > STALE_MS).length;
    const waiting = live.filter(({ a }) => a.status === "waiting").length;
    const note = all.length
      ? [`${running} running`, quiet && `${quiet} quiet`, waiting && `${waiting} waiting`, all.length - live.length && `${all.length - live.length} done`].filter(Boolean).join(" · ")
      : "none yet";
    const multi = sessions.length > 1;
    const rank = a => ({ waiting: 0, running: 1, pending: 2 })[a.status] ?? 5;
    return v_flex().id("agents").gap(6)
      .child(this.sectionHead(t, "agents-head", "⚙ Agents", t.working, note))
      .when(all.length > 0, el => el.child(this.surface(t, "agents-surface").p(4).gap(1).children(
        sessions.flatMap(session => {
          const rows = [...session.agents].sort((x, y) => rank(x) - rank(y))
            .map(a => this.agentRow(t, s, session, a, a.parentId && session.agents.some(p => p.id === a.parentId) ? 1 : 0));
          if (!rows.length) return [];
          return multi
            ? [div().id(`sess-${session.sid}`).px(8).pt(8).pb(2).text_size(TYPE.label).font_semibold().text_color(t.accent).truncate().child(label(session, s === SPACE.narrow)), ...rows]
            : rows;
        }))));
  }

  contextView(t, s, session) {
    const m = session.meter;
    if (!m?.parts?.length) return null;
    const palette = [t.accent, t.ansi5, t.ansi2, t.ansi6, t.ansi3, t.ansi4];
    const hot = m.pct >= 80, tone = m.pct >= 80 ? t.ansi1 : m.pct >= 60 ? t.ansi3 : t.ansi2;
    const pct = n => `${Math.max(0, Math.min(100, n))}%`; // the bar follows the panel's width by itself
    const note = `${m.pct}%${m.compactAt ? ` · compacts at ${kilo(m.compactAt)}` : ""}${m.turnsLeft != null && m.turnsLeft <= 30 ? ` · ~${m.turnsLeft} turns` : ""}`;
    const head = "▤ Context";
    return v_flex().id(`ctx-${session.sid}`).gap(6)
      .child(this.sectionHead(t, `ctx-head-${session.sid}`, head, tone, note))
      .child(this.surface(t, `ctx-surface-${session.sid}`).px(s.pad).py(10).gap(8)
        .child(div().id(`bar-${session.sid}`).relative().h(8).w_full().rounded(4).bg(alpha(t.foreground, 0.08)).overflow_hidden()
          .child(h_flex().h_full().w_full().children(m.parts.map((p, n) => div().id(`seg-${session.sid}-${n}`).h_full().flex_none()
            .w(pct(p.pct)).bg(palette[n % palette.length]))))
          .when(Boolean(m.compactPct), el => el.child(div().id(`mark-${session.sid}`).absolute().top(0).bottom(0).w(2).bg(t.ansi3)
            .left(pct(m.compactPct ?? 0))
            .when(hot, el => el.loop("opacity", { from: 0.3, to: 1, period: 1100 })))))
        .child(h_flex().flex_wrap().gap_x(12).gap_y(4).children(m.parts.map((p, n) => h_flex().id(`lg-${session.sid}-${n}`).gap(6).items_center()
          .child(div().size(7).rounded(4).bg(palette[n % palette.length]))
          .child(div().text_size(TYPE.label).text_color(t.muted).child(`${p.name} ${p.pct}%`))))));
  }

  /** Chat view: this chat's shipping in time order (pushed → PR → CI → review → merged → deployed); a PR row opens it on GitHub. */
  shipView(t, s, session, now) {
    const ship = session.ship ?? [];
    if (!ship.length) return null;
    const sum = shipping(t, session, now);
    const verb = { push: "Pushed", pr: "Opened PR", merge: "Merged", deploy: "Deployed" };
    const glyph = { push: "⇡", pr: "⇄", merge: "⇥", deploy: "▲" };
    const rows = ship.map((e, n) => {
      const failed = e.state === "failed";
      const tone = failed ? t.ansi1 : e.ci === "fail" ? t.ansi1 : e.kind === "deploy" || e.pr === "merged" ? t.ansi2 : t.accent;
      const what = failed ? `${{ push: "Push", pr: "PR", merge: "Merge", deploy: "Deploy" }[e.kind]} ${e.ref} failed`
        : e.kind === "merge" && e.auto ? `Auto-merge ${e.ref}` : `${verb[e.kind] ?? e.kind} ${e.ref}`;
      const status = (e.kind === "pr" || e.kind === "merge") && !failed ? [
        e.ci && { text: e.ci === "fail" ? "CI ✕ failed" : e.ci === "pending" ? "CI ● running" : "CI ✓ passed", tone: e.ci === "fail" ? t.ansi1 : e.ci === "pending" ? t.ansi3 : t.ansi2 },
        REVIEW[e.review] && { text: REVIEW[e.review], tone: e.review === "CHANGES_REQUESTED" ? t.ansi3 : e.review === "APPROVED" ? t.ansi2 : t.muted },
        e.pr && e.pr !== "open" && { text: e.pr, tone: e.pr === "merged" ? t.ansi2 : t.muted },
      ].filter(Boolean) : [];
      const sub = [e.title, e.repo].filter(Boolean).join(" · ");
      const link = typeof e.url === "string" && /^https:\/\//.test(e.url) ? e.url : null;
      const row = (link ? Button.new(`ship-${session.sid}-${n}`).cursor_pointer().accessibility_label(`Open ${e.ref} on GitHub`)
        .hover(st => st.bg(alpha(t.hover, 0.6))).focus(st => st.bg(alpha(t.accent, 0.14)))
        .on_click((_e, cx) => cx.open_url(link)) : div().id(`ship-${session.sid}-${n}`))
        .w_full().flex().flex_row().items_start().gap(8).px(8).py(6).rounded(8)
        .child(div().w(14).flex_none().text_size(s.type.body).line_height(1.35).text_color(tone).child(failed ? "✕" : glyph[e.kind] ?? "•"))
        .child(v_flex().flex_1().min_w(0).gap(2)
          .child(h_flex().gap(8).min_w(0).items_center()
            .child(div().flex_1().min_w(0).truncate().text_size(s.type.body).font_medium().text_color(failed ? t.ansi1 : t.foreground).child(what))
            .when(Boolean(link), el => el.child(div().flex_none().text_size(TYPE.meta).text_color(t.muted).child("↗")))
            .child(div().flex_none().text_size(TYPE.label).text_color(t.muted).child(ago(now - e.at))))
          .when(Boolean(sub), el => el.child(div().truncate().text_size(TYPE.meta).text_color(t.muted).child(sub)))
          .when(status.length > 0, el => el.child(h_flex().flex_wrap().gap_x(10).gap_y(2).children(status.map((p, k) =>
            div().id(`ship-st-${session.sid}-${n}-${k}`).text_size(TYPE.meta).font_medium().text_color(p.tone).child(p.text))))));
      return row;
    });
    const note = [sum.prs && `${sum.prs} open PR${sum.prs > 1 ? "s" : ""}`, sum.ciRed && `${sum.ciRed} CI red`, sum.failed && `${sum.failed} failed`].filter(Boolean).join(" · ");
    return v_flex().id(`ship-${session.sid}`).gap(6)
      .child(this.sectionHead(t, `ship-head-${session.sid}`, "⇡ Shipping", sum.red ? t.ansi1 : t.accent, note))
      .child(this.surface(t, `ship-surface-${session.sid}`).p(4).gap(1).when(sum.red > 0, el => el.border_color(alpha(t.ansi1, 0.45))).children(rows));
  }

  /** Master | Chat: one segmented control, its choice kept across restarts. */
  segmented(t, s) {
    const seg = (view, text, n, about) => {
      const on = this.view === view;
      return Button.new(`view-${view}`).h(24).px(s === SPACE.narrow ? 8 : 12).flex().items_center().rounded(6).cursor_pointer()
        .role("tab").selected(on).set_position(n, 2).accessibility_label(about)
        .text_size(TYPE.meta).font_medium()
        .when(on, el => el.bg(t.background).border_1().border_color(alpha(t.foreground, 0.14)).text_color(t.foreground).font_semibold())
        .when(!on, el => el.text_color(t.muted).hover(st => st.text_color(t.foreground).bg(alpha(t.foreground, 0.06))))
        .focus(st => st.border_1().border_color(t.accent))
        .on_click((_e, cx) => this.setView(view, cx))
        .child(text);
    };
    return h_flex().id("view-switch").role("tab_list").flex_none().p(2).gap(2).rounded(8)
      .bg(alpha(t.foreground, 0.06)).border_1().border_color(alpha(t.foreground, 0.08))
      .child(seg("master", "Master", 1, "Master: every chat at a glance"))
      .child(seg("chat", "Chat", 2, "Chat: one chat's cards, agents and context"));
  }

  /** What a chat is doing, as one tone: waiting on you beats agents at work beats quiet. */
  chatState(t, session) {
    const open = session.items.filter(i => !i.answer);
    const top = ORDER.find(k => open.some(i => i.kind === k));
    const running = session.agents.filter(a => a.status === "running" || a.status === "waiting");
    const ship = shipping(t, session, Date.now());
    if (ship.red) return { tone: t.ansi1, busy: running.length > 0, word: ship.ciRed ? "CI red" : "ship failed", red: true };
    if (top && top !== "later") return { tone: KINDS[top].tone(t), busy: running.length > 0, word: "needs you" };
    if (running.length) return { tone: t.working, busy: true, word: `${running.length} at work` };
    return { tone: t.muted, busy: false, word: "quiet" };
  }

  /** A chat's mark: a ring in its state's tone, spinning while its agents work. */
  ring(t, id, session, size = 16) {
    const { tone, busy } = this.chatState(t, session);
    return div().id(id).relative().flex_none().size(size)
      .child(div().absolute().top(0).left(0).size(size).rounded(size / 2).border_2().border_color(alpha(tone, busy ? 0.3 : 0.85)))
      .when(busy, el => el.child(svg("mods/radar/ring.svg").absolute().top(0).left(0).size(size).text_color(tone).spin(1100)))
      .child(div().absolute().top(size / 2 - 2).left(size / 2 - 2).size(4).rounded(2).bg(tone));
  }

  /** Chat view, several chats: one chip per chat; the focused Claude terminal picks too. */
  chatPicker(t, s, current) {
    return h_flex().id("chat-picker").flex_wrap().gap(6).role("tab_list")
      .children(this.sessions.map((session, n) => {
        const on = session.sid === current.sid;
        const count = session.items.filter(i => !i.answer).length;
        return Button.new(`pick-${session.sid}`).h(26).max_w(260).pl(6).pr(10).gap(6).flex().items_center().rounded(13).cursor_pointer()
          .role("tab").selected(on).set_position(n + 1, this.sessions.length)
          .accessibility_label(`${label(session, false)}${count ? `, ${count} open` : ""}`)
          .border_1().border_color(on ? alpha(t.accent, 0.6) : alpha(t.foreground, 0.12))
          .bg(on ? alpha(t.accent, 0.14) : alpha(t.foreground, 0.03))
          .when(!on, el => el.hover(st => st.bg(alpha(t.foreground, 0.08))))
          .focus(st => st.border_color(t.accent))
          .on_click((_e, cx) => this.pickChat(session.sid, cx))
          .child(this.ring(t, `pick-ring-${session.sid}`, session, 12))
          .child(div().min_w(0).truncate().text_size(TYPE.meta).font_medium().text_color(on ? t.foreground : t.muted)
            .child(session.title || `${session.name} · ${String(session.sid).slice(0, 4)}`))
          .when(count > 0, el => el.child(div().flex_none().text_size(TYPE.label).font_semibold().text_color(on ? t.accent : t.muted).child(String(count))));
      }));
  }

  chatView(t, s, now, session) {
    const cards = this.cards([session]);
    const open = cards.filter(c => !c.answer);
    const answered = cards.filter(c => c.answer);
    const leaving = [...this.leaving.entries()].filter(([, e]) => e.sid === session.sid);
    const groups = [
      ...ORDER.map(kind => ({ id: kind, label: `${KINDS[kind].glyph} ${KINDS[kind].label}`, tone: KINDS[kind].tone(t), of: open.filter(c => c.kind === kind) })),
      { id: "answered", label: "✓ Answered", tone: t.done, of: answered, note: "waiting for Claude" },
    ];
    const { tone, word } = this.chatState(t, session);
    const head = h_flex().id("chat-head").gap(10).items_center().pt(6).pb(2).px(2).min_w(0)
      .child(this.ring(t, "chat-ring", session, 18))
      .child(v_flex().flex_1().min_w(0)
        .child(div().truncate().text_size(s.type.title + 1).font_semibold().child(session.title || session.name))
        .child(div().truncate().text_size(TYPE.meta).text_color(t.muted)
          .child([session.title ? session.name : String(session.sid).slice(0, 4), session.started && `started ${ago(now - session.started)} ago`].filter(Boolean).join(" · "))))
      .when(s !== SPACE.narrow, el => el.child(div().flex_none().text_size(TYPE.label).font_semibold().text_color(tone).child(word.toUpperCase())))
      .when(Boolean(session.terminal), el => el.child(this.button(t, "chat-go", "Go to ↗", `Show ${label(session, false)} in its terminal`,
        () => run("pane.focus", { terminal: session.terminal }))));
    const calm = this.surface(t, "chat-calm").items_center().py(18).px(16).gap(4)
      .child(div().text_size(s.type.body).font_medium().text_color(t.foreground).child("Nothing waiting on you here"))
      .child(div().text_size(TYPE.meta).text_color(t.muted).text_center().child("New cards from this chat land at the top."));
    return v_flex().id("chat-view").gap(s.gap)
      .when(this.sessions.length > 1, el => el.child(this.chatPicker(t, s, session)))
      .child(head)
      .when(cards.length === 0 && leaving.length === 0, el => el.child(calm))
      .children(groups.filter(g => g.of.length || (g.id !== "answered" && leaving.some(([, e]) => e.item.kind === g.id))).map(g =>
        v_flex().id(`group-${g.id}`).gap(6)
          .child(this.sectionHead(t, `head-${g.id}`, g.label, g.tone, g.note ? `${g.of.length} · ${g.note}` : String(g.of.length)))
          .children(g.of.map(card => this.card(t, s, card, now)))
          .children(leaving.filter(([, e]) => e.item.kind === g.id).map(([key, e]) => this.leavingRow(t, s, key, e)))))
      .child(this.shipView(t, s, session, now) ?? div())
      .child(this.agentsView(t, s, [session]))
      .child(this.contextView(t, s, session) ?? div());
  }

  /** Master: one lane per chat. Graphical first (state ring, agent activity, context gauge), cards as a count and their titles. */
  lane(t, s, session, now) {
    const sid = session.sid;
    const narrow = s === SPACE.narrow;
    const open = this.cards([session]).filter(c => !c.answer);
    const answered = session.items.length - open.length;
    const counts = ORDER.map(k => [k, open.filter(c => c.kind === k).length]).filter(([, n]) => n > 0);
    const rank = a => ({ waiting: 0, running: 1, pending: 2 })[a.status] ?? 5;
    const agents = [...session.agents].sort((x, y) => rank(x) - rank(y));
    const live = agents.filter(a => a.status === "running" || a.status === "waiting" || a.status === "pending");
    const shownAgents = live.length ? live.slice(0, 4) : agents.slice(0, 1);
    const doneCount = agents.length - live.length;
    const { word, tone: stateTone, red } = this.chatState(t, session);
    const ship = shipping(t, session, now);
    const m = session.meter;
    const ctxTone = m ? (m.pct >= 80 ? t.ansi1 : m.pct >= 60 ? t.ansi3 : t.ansi2) : t.dim;
    const MAX_CARDS = 3;

    const head = Button.new(`lane-head-${sid}`).w_full().flex().flex_row().items_center().gap(10).px(s.pad).py(10).cursor_pointer()
      .accessibility_label(`Open chat ${label(session, false)}`)
      .hover(st => st.bg(alpha(t.hover, 0.6))).focus(st => st.bg(alpha(t.accent, 0.14)))
      .on_click((_e, cx) => this.openChat(sid, null, cx))
      .child(this.ring(t, `lane-ring-${sid}`, session, 20))
      .child(v_flex().flex_1().min_w(0).gap(1)
        .child(div().truncate().text_size(s.type.title).font_semibold().text_color(t.foreground).child(session.title || session.name))
        .child(div().truncate().text_size(TYPE.meta).text_color(t.muted)
          .child([session.title ? session.name : String(sid).slice(0, 4), word].join(" · "))))
      // narrow: the card rows below carry the kinds; the head keeps the name readable
      .when(!narrow, el => el.child(h_flex().flex_none().gap(4).children(counts.map(([k, n]) =>
        this.pill(t, `lane-count-${sid}-${k}`, `${KINDS[k].glyph} ${n}`, KINDS[k].tone(t))))))
      .child(div().flex_none().text_size(s.type.title).text_color(t.dim).child("›"));

    // Agents: the lane's pulse. Bars wider and taller than in Chat view; this is the view's graphic.
    const agentStrip = v_flex().id(`lane-agents-${sid}`).px(s.pad).gap(4)
      .children(shownAgents.map(a => {
        const { live: on, tone, status } = this.agentState(t, a);
        return h_flex().id(`lane-ag-${sid}-${a.id}`).gap(8).items_center().min_w(0)
          .child(div().w(14).flex_none().flex().justify_center().text_size(TYPE.meta).child(status))
          .child(div().flex_1().min_w(0).truncate().text_size(TYPE.meta).text_color(on ? t.foreground : t.muted).child(a.name))
          .when(on && !narrow, el => el.child(div().flex_none().text_size(TYPE.label).text_color(t.muted).child(`${a.calls} calls`)))
          .when(on, el => el.child(this.spark(t, `lane-sp-${sid}-${a.id}`, a, tone, 14, narrow ? 3 : 4)))
          .when(!on, el => el.child(div().flex_none().text_size(TYPE.label).text_color(t.muted).child(`${ago(a.ageMs)} · ${a.calls} calls`)));
      }))
      .when(live.length > shownAgents.length || (live.length > 0 && doneCount > 0), el => el.child(div().pl(22).text_size(TYPE.label).text_color(t.muted)
        .child([live.length > shownAgents.length && `+${live.length - shownAgents.length} more at work`, doneCount && `${doneCount} done`].filter(Boolean).join(" · "))));

    const cardRows = v_flex().id(`lane-cards-${sid}`).px(s.pad - 4).gap(1)
      .children(open.slice(0, MAX_CARDS).map(card => {
        const kind = KINDS[card.kind] ?? KINDS.later;
        return Button.new(`lane-card-${card.key}`).w_full().flex().flex_row().items_center().gap(8).px(4).py(4).rounded(6).cursor_pointer()
          .accessibility_label(`${kind.label}: ${card.title}`)
          .hover(st => st.bg(alpha(t.hover, 0.6))).focus(st => st.bg(alpha(t.accent, 0.14)))
          .on_click((_e, cx) => this.openChat(sid, card.key, cx))
          .child(div().w(14).flex_none().text_size(TYPE.meta).text_color(kind.tone(t)).child(kind.glyph))
          .child(div().flex_1().min_w(0).truncate().text_size(s.type.body).text_color(t.foreground).child(card.title));
      }))
      .when(open.length > MAX_CARDS || answered > 0, el => el.child(div().pl(26).pt(2).text_size(TYPE.label).text_color(t.muted)
        .child([open.length > MAX_CARDS && `+${open.length - MAX_CARDS} more`, answered && `${answered} answered`].filter(Boolean).join(" · "))));

    // Shipping: one slim line (wraps rather than clips), failures first and red; the chat view has the whole story.
    const SHIP_PARTS = 4;
    const shipLine = ship.parts.length > 0 && h_flex().id(`lane-ship-${sid}`).px(s.pad).flex_wrap().gap_x(6).gap_y(2).items_center().min_w(0)
      .children(ship.parts.slice(0, SHIP_PARTS).flatMap((p, n) => [
        ...(n ? [div().flex_none().text_size(TYPE.meta).text_color(t.dim).child("·")] : []),
        div().id(`lane-ship-${sid}-${n}`).flex_none().text_size(TYPE.meta).font_medium().text_color(p.tone).child(p.text),
      ]))
      .when(ship.parts.length > SHIP_PARTS, el => el.child(div().flex_none().text_size(TYPE.label).text_color(t.muted).child(`+${ship.parts.length - SHIP_PARTS}`)));

    const gauge = m && h_flex().id(`lane-ctx-${sid}`).px(s.pad).gap(8).items_center()
      .child(div().flex_none().text_size(TYPE.label).font_semibold().text_color(t.muted).child("CTX"))
      .child(div().id(`lane-bar-${sid}`).relative().flex_1().h(6).rounded(3).bg(alpha(t.foreground, 0.08)).overflow_hidden()
        .child(div().h_full().rounded(3).w(`${Math.max(0, Math.min(100, m.pct))}%`).bg(ctxTone))
        .when(Boolean(m.compactPct), el => el.child(div().absolute().top(0).bottom(0).w(2).bg(t.ansi3).left(`${Math.min(100, m.compactPct)}%`))))
      .child(div().flex_none().text_size(TYPE.label).font_semibold().text_color(m.pct >= 60 ? ctxTone : t.muted)
        .child(`${m.pct}%${m.turnsLeft != null && m.turnsLeft <= 30 ? ` · ~${m.turnsLeft} turns` : ""}`));

    return this.surface(t, `lane-${sid}`).flex_1().min_w(0).overflow_hidden().pb(10).gap(8)
      .when(open.some(c => c.kind !== "later") || red, el => el.border_color(alpha(stateTone, red ? 0.6 : 0.4)))
      .child(head)
      .when(shownAgents.length > 0, el => el.child(agentStrip))
      .when(Boolean(shipLine), el => el.child(shipLine))
      .when(open.length > 0 || answered > 0, el => el.child(div().mx(s.pad).h(1).bg(alpha(t.foreground, 0.07))).child(cardRows))
      .when(Boolean(gauge), el => el.child(gauge));
  }

  masterView(t, s, now) {
    // Wide panels set lanes two abreast; the rows keep lanes level so a grid reads as one.
    const cols = this.width >= 640 ? 2 : 1;
    const lanes = this.sessions.map(session => this.lane(t, s, session, now));
    const rows = [];
    for (let n = 0; n < lanes.length; n += cols)
      rows.push(h_flex().id(`lane-row-${n}`).gap(s.gap).items_start().children([...lanes.slice(n, n + cols), ...(lanes.length - n < cols ? [div().flex_1()] : [])]));
    return v_flex().id("master-view").gap(s.gap).pt(4).children(rows);
  }

  render(cx) {
    const t = theme();
    const now = Date.now();
    const s = SPACE[tier(this.width)];
    const chat = this.chat();
    const inChat = this.view === "chat" && chat;
    const open = this.cards(inChat ? [chat] : this.sessions).filter(c => !c.answer);
    const counts = ORDER.map(k => [k, open.filter(c => c.kind === k).length]).filter(([, n]) => n > 0);
    const bare = props()?.bare === true;
    const ships = (inChat ? [chat] : this.sessions).map(session => shipping(t, session, now));
    const prs = ships.reduce((n, x) => n + x.prs, 0), ciRed = ships.reduce((n, x) => n + x.ciRed, 0), shipFailed = ships.reduce((n, x) => n + x.failed, 0);
    const shipText = [prs && `${prs} PR${prs > 1 ? "s" : ""}`, ciRed && `${ciRed} CI red`, shipFailed && `${shipFailed} failed`].filter(Boolean).join(" · ");

    const header = h_flex().id("radar-head").w_full().max_w(MEASURE).mx_auto().h(bare ? 40 : 46).flex_none().px(s.edge + 2).gap(8).items_center()
      .when(!bare, el => el.border_b(1).border_color(t.border))
      .child(this.segmented(t, s))
      .child(div().flex_1())
      .child(h_flex().flex_none().gap(4)
        // narrow has no room for it next to the kind pills; the red tile carries a failure there
        .when(Boolean(shipText) && s !== SPACE.narrow, el => el.child(this.pill(t, "count-ship", s === SPACE.normal ? [prs && `⇡ ${prs}`, ciRed + shipFailed && `✕ ${ciRed + shipFailed}`].filter(Boolean).join(" ") : shipText, ciRed + shipFailed ? t.ansi1 : t.muted)))
        .children(counts.map(([k, n]) => this.pill(t, `count-${k}`, s === SPACE.narrow ? `${KINDS[k].glyph} ${n}` : `${n} ${KINDS[k].short}`, KINDS[k].tone(t)))));

    const empty = this.surface(t, "empty").items_center().py(28).px(20).gap(8)
      .child(svg("mods/radar/radar.svg").size(26).text_color(alpha(t.accent, 0.8)).spin(6000))
      .child(div().text_size(s.type.title).font_medium().text_color(t.foreground).child("No Claude session connected"))
      .child(div().max_w(320).text_size(s.type.body).line_height(1.5).text_color(t.muted).text_center()
        .child("Start Claude Code in a Herdr terminal with the radar mod: its cards, agents and context show up here."));

    return v_flex().id("radar").size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(s.type.body)
      .when(!bare, el => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      .on_size_change(({ width }, cx) => {
        // Sizes arrive in window px; layout lengths are zoom-free.
        const logical = width / (settings()?.zoom || 1);
        if (Math.abs(logical - this.width) > 1) { this.width = logical; cx.notify(); }
      })
      .child(header)
      .child(v_flex().id("radar-scroll").flex_1().min_h(0).overflow_y_scrollbar().px(s.edge).pb(16).pt(2)
        .child(v_flex().id("radar-column").w_full().max_w(MEASURE - 2 * s.edge).mx_auto().gap(s.gap)
          .when(!chat, el => el.child(empty))
          .when(Boolean(chat) && !inChat, el => el.child(this.masterView(t, s, now)))
          .when(Boolean(inChat), el => el.child(this.chatView(t, s, now, chat)))));
  }
}
