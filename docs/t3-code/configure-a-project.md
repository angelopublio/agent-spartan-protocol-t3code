---
title: Configure a project
description: What a code repository must have before a run can start on it.
---

A code repository needs an `AGENTS.md` that says which agents work on it, a folder outside it for the task files, a project in T3 Code and one local Git setting. You do this once for each repository, after you [installed the workflows](install.md) on your machine.

## What the repository needs

- An `AGENTS.md` that has:
  - an [`## Agent hosts` table](#agent-hosts-table) with an `Account profile` column declaring the active rows for the workflow you run;
  - `Review cycles: <number>` under `## Spartan tasks`;
  - optionally, `Mid-task changes allowed: <value>` in the same section, with `none`, `hosts` or `hosts and account profile`. No line means `none`. It says what may change between two runs of the same task in the implementation review: nothing, the hosts, or the hosts and the account profile. Models and efforts are free with every value. [What may change between two runs](account-profiles.md#what-may-change-between-two-runs) has what each value does;
  - optionally, `Implementation start: <value>` in the same section, with `automatic` or `manual`. No line means `manual`. Only `spartan-plan-review` reads it. See [Automatic implementation](automatic-implementation.md).
- The task files in a folder outside the code repository, the operations root, at `spartan/tasks/NNNN-<slug>.md`. See [Where the tasks live](#where-the-tasks-live).
- No Git submodule and no other repository inside the checkout, unless Git ignores it.

## Agent hosts table

Add an `## Agent hosts` section to the code repository's `AGENTS.md` with the six role bindings:

```markdown
## Agent hosts

| Binding | Host | Account profile | Model | Effort |
| --- | --- | --- | --- | --- |
| planner | Claude Code | personal | claude-opus-5-6 | high |
| reviewer.plan | Antigravity | personal | gemini-4-neon | high |
| arbiter.plan | Grok Build | personal | grok-4.7 | high |
| implementer | Antigravity | personal | gemini-4-neon | high |
| reviewer.implementation | Codex | personal | gpt-6.3-astra | high |
| arbiter.implementation | Grok Build | personal | grok-4.7 | high |
```

- **Binding**: the role in the protocol (`planner`, `reviewer.plan`, `arbiter.plan`, `implementer`, `reviewer.implementation`, `arbiter.implementation`).
- **Host**: the host's exact name (such as `Claude Code`, `Antigravity`, `Codex`, `Grok Build`).
- **Account profile**: the profile alias from `profiles.json`, or a blank column. [Account profiles](account-profiles.md) has the rules.
- **Model**: the model identifier as T3 Code names it.
- **Effort**: the effort level passed to the model.

### Which roles start by themselves

Only these roles start by themselves: `reviewer.plan`, and `planner` only for plan corrections; `reviewer.implementation`, and `implementer` only for implementation corrections and closing. With `Implementation start: automatic`, the `implementer` also starts by itself for the first implementation. A person starts the first plan and each arbiter and, without that line, the first implementation.

Neither workflow starts an arbiter. What happens at the review limit is in [Review a plan](review-a-plan.md#what-the-run-does) and in [Ask the arbiter of the implementation](review-an-implementation.md#ask-the-arbiter-of-the-implementation).

## Supported agent host pairings

Switch a project's implementer between `Claude Code` and `Antigravity` by changing the `implementer` row of its `## Agent hosts` table before the first run of a task. With `Mid-task changes allowed: hosts` or `hosts and account profile`, you can also change it between two runs of the same task. `Codex` reviews both implementation pairings. For plan review, `Antigravity` or `Codex` reviews `Claude Code`. The `reviewer.plan` row may change between any two runs, when no stored plan reply waits to be recorded. When you change its host, change the host in the pending review handoff of the task too, or the run stops with `handoff`.

Commit an edit of `AGENTS.md` alone before the new run. The reviewer gets your uncommitted work, so it would see that edit as a part of the implementation. Change the host, the model or the effort of the `reviewer.implementation` row only when no stored reply waits to be recorded, because a reply is compared with that row when it is recorded.

| Binding | Host | Model vendor | Effort option | Runtime mode | Handoff invocation |
| --- | --- | --- | --- | --- | --- |
| `reviewer.plan` | `Antigravity` | `Google` (`gemini-*`) | `thought_level` | `auto` | Prose naming the `spartan` skill |
| `reviewer.plan` | `Codex` | `OpenAI` | `reasoningEffort` | `auto-accept-edits` | `$spartan` |
| `planner` | `Claude Code` | `Anthropic` | `effort` | `auto` | `/spartan` |
| `reviewer.implementation` | `Codex` | `OpenAI` | `reasoningEffort` | `auto-accept-edits` | `$spartan` |
| `implementer` | `Claude Code` | `Anthropic` | `effort` | `auto` | `/spartan` |
| `implementer` | `Antigravity` | `Google` (`gemini-*`) or `Anthropic` (`claude-*`) | `thought_level` | `auto` | Prose naming the `spartan` skill |

- **Vendor independence.** `Codex` fixes vendor `OpenAI` and `Claude Code` fixes vendor `Anthropic`. Multi-vendor `Antigravity` resolves `gemini-*` models to `Google` and `claude-*` models to `Anthropic`; any other model name on `Antigravity` stops with `route` as an unresolved vendor. Same-vendor pairings (such as `Antigravity` running a `claude-*` model to review `Claude Code`) are refused before either agent starts, with no override. The reason is in [Different vendors](design-decisions.md#the-author-and-the-reviewer-are-of-different-vendors).
- **Unsupported hosts and pairings.** Any other active host or pairing stops with `route` before either agent starts or the task advances. The refusal message names the affected binding, the declared host, the reason and the supported choice.
- **Effort options.** The workflow passes the table's model and effort explicitly (`reasoningEffort` for `Codex`, `effort` for `Claude Code`, `thought_level` for `Antigravity`). Standard Gemini and Claude models on `Antigravity` accept `thought_level`, while models such as `gemini-pro-orchestrator*` advertise no selectable options; omitted default options are valid.

## Where the tasks live

The Spartan protocol keeps each task as a Markdown file in a folder named `spartan/tasks/`. With the protocol alone, that folder can be inside your code repository. This workflow needs it outside. That also keeps your tasks out of the repository, which matters when it is public.

A good place is your second brain, or vault: the folder where you keep your notes. Create a folder there for each code repository. The `spartan/tasks/` folder goes inside it:

```text
/Users/your-username/your-second-brain/
├── my-app/              the operations root of my-app
│   └── spartan/tasks/
│       └── 0001-first-task.md
└── another-app/         the operations root of another-app
    └── spartan/tasks/
```

Tell your agents where the tasks are. In the `AGENTS.md` of the code repository, under `## Spartan tasks`, add:

```text
Task files live outside this repository, in the folder set by the local Git setting `spartan.opsRoot`. If it is not set, stop and ask the human.
```

## Add the project to T3 Code

Add the code repository to T3 Code with its operations root tracked:

```sh
t3 project add <code repository> --track <operations root>
```

You do not add the [review copy](../reference/checks.md#the-disposable-review-copy). The workflow does that.

## Set the local Git settings

Set these in the code repository. A value in your user's Git configuration, or in any other scope, is not read:

| Setting | Value |
| --- | --- |
| `spartan.opsRoot` | The folder that contains this project's `spartan/tasks/`, as an absolute path. Example on macOS: `/Users/your-username/your-second-brain/my-app`. See [Where the tasks live](#where-the-tasks-live) |
| `spartan.t3Command` | Optional. The absolute path of the `t3` command, when the T3 Code server does not find it by name |
