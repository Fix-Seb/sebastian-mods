---
name: deeper
description: "Rewrites a task deeper, not bigger: what a top professional would do, from which raw material, with which methods, and what outside judge proves it right. Then gets a second opinion from the advisor, shows the rewrite and waits for a go before executing. Only when the user calls /deeper."
disable-model-invocation: true
argument-hint: "[task, or empty = the last request in this conversation]"
---

# Deeper, not bigger

Source: Felix Rieseberg, "How to be more ambitious: A tutorial for humans with models" (13 Oct 2026). Guards adapted from the `ambition-calibrator` skill (nivlewd1/prompt-optimizer).

The user called this on purpose, so always expand. There is no bypass check.

**Task:** `$ARGUMENTS`. If that is empty, use the user's last substantive request in this conversation and quote it.

## Core rule
Expand **depth**: better raw material, better methods, a harder target, real proof.
Never expand **size**: no new deliverables, audiences or systems. A new index, migration, cache, scheduled job, dependency, CRM write or publish is a follow-up, never part of the rewrite.

## 0. Restate the task
In 2–4 sentences of your own words (not a paraphrase of the wording), say what the user wants: the task, who it is for, what "done" looks like, and any limits you inferred. Mark each assumption with `(Annahme)` / `(assumption)`. This lets the user catch a misunderstanding before anything is built on it.
If the task is ambiguous enough that two readings would lead to different rewrites, show only this restatement with the open question and wait. Otherwise continue and put the restatement at the top of the rewrite.

## 1. Look before you name
Check what actually exists before you list any source: files, repo history, data warehouse tables, logs, exports, connected tools (MCP).
Note what you can run: a shell, installs, read access to raw data, a way to check results.
If a needed source is missing, mark the step `not run`. Do not drop it silently.

## 2. The four questions (the core of the method)
Answer each one in 1–3 lines. Make them concrete to this task, never generic.
1. **Expert gap:** what would a field-leading professional do here that the request does not ask for?
2. **Rawest material:** what would they start from instead of the already-digested version? Name the real sources from step 1.
3. **Methods and tools:** the specific instruments, and why each one fits. Changing the vocabulary does not count as changing the method. If a database query or a statistical model is the right tool, a markdown table is not.
4. **Outside judge:** what, other than the model or the user, would show the result is right? Examples: tests, a query on raw data, a reconciliation of totals, a held-out check, a reviewer with fresh context.

Then add these, short:
- **Altitude:** base task, then the direct result, then the outcome it serves. Leave this out for creative work.
- **Belief to test:** if the task rests on an assumption, add a step that tries to refute it with raw data.
- **Range:** at most three lenses from other fields. Each lens is a *procedure* with a concrete check, never a persona. "Do what a short seller does to find the weakest claim" counts; "write like a short seller" does not. Drop any lens without a check.
- **Target:** the user's target stays the acceptance bar. Add a harder `stretch` target. If the user gave no target, mark yours `proposed`.

## 3. Second opinion
If an `advisor` tool is available, call it now, *before* you show the rewrite. Fold in its objections or mark them explicitly. Without one, skip this step and say so in one line.

## 4. Show the rewrite and stop
Answer in the user's language.

```markdown
### Deeper version
- **Original (verbatim):** …
- **How I understand it:** (the restatement from step 0, assumptions marked)
- **Expert gap / raw material / methods / outside judge:** (the four answers)
- **Altitude:** base task → result → outcome (or "n/a")
- **Lenses and their checks:** …
- **Target:** acceptance bar … · stretch …
- **Advisor:** what it changed or objected to
- **Out of scope / follow-ups:** …
- **Cost and side effects:** time, tokens, access needed, writes, anything hard to undo
- **Rewritten prompt:** (ready to copy)
```

Then **wait for a go.** Do not start until the user confirms, narrows or rejects. If they narrow it, run only the accepted parts and list what was dropped. If they reject it, run the original request and do not argue further.

## 5. Execute and judge
- Run the outside judge from question 4. Paste the command and an unedited excerpt of its output.
- Never grade your own work. If no outside judge exists, write `UNVERIFIED: no external judge available` plus what would verify it.
- If the judge fails, fix and rerun, at most three rounds. Then stop and show the failing output. Never edit the judge, the target or the data to make a check pass.
- **Handoff:** what is verified, what is `Unverified`, the trade-offs, and anything durable left behind (a script, a query, a test) with how to rerun it.
