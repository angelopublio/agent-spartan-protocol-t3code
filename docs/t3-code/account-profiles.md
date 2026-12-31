---
title: Account profiles
description: Which accounts a run uses, and how to choose them for each project.
---

A run uses the accounts of one account profile, which you choose by its name in the `## Agent hosts` table of the project. An account profile is a set of accounts, such as your own Claude and ChatGPT plans. It keeps one project from spending the plan of another. Create as many as you need and name them as you like: for example `personal`, `work`, or one for a client whose project runs on their own subscription.

## Choose the profile of a project

Each project uses one profile as its default. The name is repeated in every row of the `Account profile` column of the [`## Agent hosts` table](configure-a-project.md#agent-hosts-table). To make the project use another profile, change the name in the table.

A run looks for the profile in this order:

1. The name in the table.
2. The default of your machine in `profiles.json`, when the column is blank. It is `personal`, unless you choose another.

To use the machine default instead of declaring a name in `AGENTS.md`, leave every cell of the `Account profile` column blank. Mixing blank and filled cells stops the run.

Each run shows the profile it uses and where the name came from. It stops when the name is not registered on your machine, or when the rows have different names.

A run keeps the accounts it started with until it ends, even if you change the profile in the meantime. For the implementation review, a new run of the same task stops before any agent if the profile, a host or an account is not the one of the task's last run, unless the line `Mid-task changes allowed` of the project [allows that change](#what-may-change-between-two-runs). The plan review resolves its accounts afresh on each new run.

The name is only an alias: it holds no account or credential. Anyone who can see your `AGENTS.md` can see the name, including in a public repository or a screenshot. To avoid revealing the name of a company or client, choose an alias that does not identify them.

## The registry

Create `~/.spartan-account-profiles/profiles.json` outside the code repository and operations root. It must be a JSON object with `profiles` (required) and optional `default`, with no duplicate keys at any level (including JSON escape equivalents). Every other top-level key is rejected before any default is applied. Omitting `default` selects the literal alias `personal`, which must also be registered when selected.

```json
{
  "default": "personal",
  "profiles": {
    "personal": {
      "Codex": "codex",
      "Claude Code": "claudeAgent",
      "Antigravity": "antigravity"
    },
    "work": {
      "Codex": "codex_work",
      "Claude Code": "claudeAgent_work",
      "Antigravity": "antigravity_work"
    }
  }
}
```

- **What to map.** Each alias under `profiles` maps exact host names to opaque T3 Code provider instance IDs. Only the active hosts selected by `AGENTS.md` for the workflow you run must be mapped on the selected profile before any agent starts (`Antigravity` or `Codex`, and `Claude Code`, for plan review; `Codex` and `Claude Code` or `Antigravity` for implementation review). The two active hosts must map to distinct provider instance IDs; unused hosts are not required. With `Implementation start: automatic`, a plan review run needs the mappings of both workflows from the start.
- **Where the IDs come from.** In T3 Code, the first account of each host has `codex`, `claudeAgent` or `antigravity` — the last one when its proposed name is kept. An added account gets an ID from its name, shown in **Add provider → Advanced → Instance ID** (for example `claudeAgent_work`). It can be edited while the account is being added and cannot change later.
- **Sign-in and reply verification.** Each run checks that each agent thread ran on the selected provider instance ID for its host, and never adopts a reply from a different or unverified provider (including during stop handling or cancellation). Local diagnostics may include provider IDs; keep real IDs out of public repositories. Verifying which sign-in each ID represents in T3 Code is up to the human operator; replacing a sign-in behind an unchanged ID is outside what the workflow can detect.

## What may change between two runs

**One profile and host binding per implementation task.** A run resolves the profile and required provider IDs once at entry inside the project queue and keeps that choice until it ends (the checks on project files such as `AGENTS.md`, on refs and on limits still apply during the run). At its first action in a task, `spartan-implementation-review` saves `.spartan-t3code/NNNN-account-profile.json` under the operations root with the relative task path, alias and `phases.implementation` binding `reviewer.implementation` and `implementer` individually as `{ host, instanceId }`. Every new run reads the line [`Mid-task changes allowed`](configure-a-project.md#what-the-repository-needs) once, when it starts, and compares the table and `profiles.json` with that record under its value, before it starts an agent or writes in the task:

| Value | What a new run does |
| --- | --- |
| `none` | Stops when the alias, a host or a provider instance ID differs, when the record cannot be read, or when it is missing while replies are already stored |
| `hosts` | A role may have another host, and gets the ID that the same alias gives to that host. Everything else stops as with `none`, also another ID for a role whose host is the same |
| `hosts and account profile` | Compares nothing, and takes the table and `profiles.json` as they are |

Another value, or two lines, stops with `route`. With every value, an alias that is not registered, a host without an ID and a pairing that is not supported still stop the run. Moving the same alias between sources (`table`, `machine`) is allowed with every value and shows the new source. Unrelated edits to other profiles or unused hosts also pass.

**The record follows the change.** A run that goes on with something that differs from the record writes it again, whole, at its first action. So the record says what the last run used. When you change the value between two runs, the next run compares that record under the new value: a narrower one holds the task to the last run, and a wider one lets the next change through. One run with `hosts and account profile` also replaces a record that was lost or cannot be read.

**What the wider values no longer notice.** With `hosts`, the ID of a new host has nothing to be compared with the first time, so a wrong account there goes on with no stop. With `hosts and account profile`, so does a wrong name that is registered, a blank column after the default of your machine changed, or an alias that now has other accounts. Look at the profile name in the title and in the notifications of the run.

## Plan reviews and automatic runs

`spartan-plan-review` resolves the profile once at entry, for both sides of an automatic run from one reading of `AGENTS.md` and `profiles.json`. With `Implementation start: manual`, it keeps no profile record between runs and does not read the line `Mid-task changes allowed`.

With `Implementation start: automatic`, it also does what an implementation review does: it reads that line and compares the record when it starts, before any agent. Right before the first implementer it compares the record again, with what it selected when it started, and writes it when it is missing or differs in a way that the line allows.
