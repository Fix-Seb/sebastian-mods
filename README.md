# sebastian-mods

Personal Claude Code mods.

| Mod | What it does |
| --- | --- |
| `decisions` | Needs-you side pane: every open decision, task and message from a chat and its subagents, an agent overview, and a context/usage meter in the prompt footer. `/decisions-master` turns one session into a master view of every local session |
| `decisions/herdr` (optional) | Herdr panel for the same cards, agents and context meter, answerable from Herdr; by Paolo Caesar, from his `radar` fork |
| `deeper` (plain skill, not a plugin) | `/deeper [task]`: restates the task, rewrites it deeper not bigger (expert gap, raw material, methods, outside judge), asks the advisor, waits for a go, then verifies with an outside judge. After Felix Rieseberg's "How to be more ambitious" |

## Install on a new machine

In any Claude Code chat:

```
/plugin marketplace add Fix-Seb/sebastian-mods
/plugin install decisions@sebastian-mods
```

Restart the chat, then type `/decisions` if the pane does not open by itself (it opens unasked from 144 terminal columns).

For `/deeper` (plugin skills are always prefixed, so this one is linked as a personal skill):

```
ln -s ~/.claude/mods/deeper ~/.claude/skills/deeper
```

## Master view

Type `/decisions-master` in the session you want to watch from. Its pane then also shows the cards and agents of every other local session running the mod, plus the sessions ListAgents can reach (cloud and Remote Control). Answering another session's card sends the answer to that session. Type it again to turn it off.

## Optional: Herdr panel

Only if you use [Herdr](https://herdr.dev). With Herdr running:

```
sh ~/.claude/mods/decisions/herdr/install.sh
```

It copies two Herdr mods (`radar` and `sheet-tabs-radar`) into `~/.config/herdr-app/mods/`, makes a personal copy of Herdr's main layout (`main-radar`) with a Radar slot and a Radar tab button, and switches to it. Herdr's own mods and layouts stay untouched. Switch back with:

```
herdr-app do layout.switch --name main
```

Inside Herdr (`HC_TERMINAL_ID` set) each session writes its cards, agents and context to `~/.config/herdr-app/radar-bridge/sessions/<id>.json`; an answer clicked in the panel comes back through `radar-bridge/inbox/<id>.json` and reaches Claude like a press in the pane. Outside Herdr none of this runs.

**Shipping.** Each session also notes its own pushes, `gh pr create` / `gh pr merge`, and deploys (gcloud run/functions, vercel, firebase, `npm`/`pnpm run deploy`, n8n workflow publish/activate) from its finished tool calls, and every 60 s asks `gh pr view` for its open PRs' CI, review and merge state. Radar shows one Shipping line per Master tile (failures first, in red) and a timeline in Chat view; a PR row opens on GitHub. Without `gh` or a GitHub login the PR state just stays blank. Patterns live in the `SHIP` table in `decisions/hooks/register.tsx`.

The Herdr panel and bridge are by Paolo Caesar, ported from his `radar` fork of this mod. `herdr/mods/sheet-tabs-radar` is a modified copy of Herdr's shipped `sheet-tabs` mod (Apache License 2.0), with the Radar button added; see `decisions/herdr/NOTICE`.

## Update

```
/plugin marketplace update sebastian-mods
```
