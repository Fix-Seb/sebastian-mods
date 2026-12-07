# sebastian-mods

Personal Claude Code mods.

| Mod | What it does |
| --- | --- |
| `decisions` | Needs-you side pane: every open decision, task and message from a chat and its subagents, an agent overview, and a context/usage meter in the prompt footer. `/decisions-master` turns one session into a master view of every local session |
| `deeper` (plain skill, not a plugin) | `/deeper [task]`: restates the task, rewrites it deeper not bigger (expert gap, raw material, methods, outside judge), asks the advisor, waits for a go, then verifies with an outside judge. After Felix Rieseberg's "How to be more ambitious" |

## Install on a new machine

In any Claude Code chat:

```
/plugin marketplace add Fix-Seb/sebastian-mods
/plugin install decisions@sebastian-mods
```

Restart the chat, then type `/decisions` if the pane does not open by itself (it opens unasked from 144 terminal columns).

## Master view

Type `/decisions-master` in the session you want to watch from. Its pane then also shows the cards and agents of every other local session running the mod, plus the sessions ListAgents can reach (cloud and Remote Control). Answering another session's card sends the answer to that session. Type it again to turn it off.

For `/deeper` (plugin skills are always prefixed, so this one is linked as a personal skill):

```
ln -s ~/.claude/mods/deeper ~/.claude/skills/deeper
```

## Update

```
/plugin marketplace update sebastian-mods
```
