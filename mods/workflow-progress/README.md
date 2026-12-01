# workflow-progress

A Claude Code mod that shows how far a running Workflow (ultracode) really is. The built-in view counts agent calls; this mod counts **tasks** – one work item with its implement, review and fix rounds – and shows them per phase.

**Side pane "Workflow-Fortschritt"** (opens by itself when a workflow starts, or with `/workflow-progress`):
- progress ring with percent and *x of n tasks done*, tasks running and not passed
- runtime / total time, estimated time left and finish time (from the throughput so far)
- models with effort level, agent counts and tokens (input + cache writes + output, cache reads apart)
- phases with aligned bars; click a phase to expand its tasks: status, subject and description, last step, models, tokens
- tasks that never started (waiting on a dependency or skipped) are shown separately

**Band above the prompt:** percent, *x/n done* and ETA, with a *Details ›* button that opens the pane. A status line entry shows the same in short.

It reads the workflow files every session writes under `~/.claude/projects/` (journal, script, agent transcripts), so it shows workflows from all sessions on the machine. It only reads; nothing leaves the machine.

## How tasks are counted

- **Total**: the length of the Workflow's `args` array.
- **Task**: all agents whose label starts with the same key before the first `:` (`auth#6:impl:sonnet`, `auth#6:review#1` → task `auth#6`).
- **Done**: no agent of the task is running and its last result does not carry `pass: false` / `ok: false`.
- **Subject / description**: an `args` object with `key`/`id` plus `subject`/`title` and `description`/`goal`; otherwise the first heading and `**Goal:**` line of the Markdown brief named in the task's first prompt; otherwise the prompt's first lines.

Without an `args` array or `task:step` labels the mod falls back to counting agents.

## Install

At the prompt of a terminal session:

```
/plugin install workflow-progress --marketplace patrickschababerle/agentic-coding
```

From a shell:

```
claude plugin install workflow-progress --marketplace patrickschababerle/agentic-coding
```

In the desktop app: click + next to the prompt box, then Plugins, Add marketplace with `patrickschababerle/agentic-coding`, then Add plugin.
