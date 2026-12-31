---
title: Review an implementation
description: How to get an implementation reviewed and its task closed.
---

You start a run of `spartan-implementation-review` for one named task whose implementation is waiting for a review. The run then goes on by itself: Codex reviews the code, the bound implementer corrects it, and after an approval the implementer closes the task. You get a notification when the task is completed, when work is left, or when the run stops and needs you.

## Start an implementation review run

```sh
t3 workflow start spartan-implementation-review \
  --key <any new name> \
  --input '{"repository": "<absolute path of the code repository>", "task": "0002"}'
```

Add `"confirmedLimit": 5` to the input when the task records a change of a review limit. It is the latest implementation limit, and giving it says that the change is yours. When that limit is `manual`, add `"confirmedLimit": "manual"`. Under a manual limit, the run still records a stored reply, and makes the closing round if that reply is `APPROVED`. It starts no new review and no correction.

An automatic run that began with the plan review has no confirmed implementation limit, because its `confirmedLimit` is the one of the plan. On a task that records a change of the implementation limit, it stops after the first implementation, and you start this run with that limit.

## What the run does

1. Codex reviews a disposable copy, and the workflow [stores the reply](../reference/task-file.md#stored-replies).
2. The workflow records the review in the task file, in one write.
3. `CHANGES_REQUESTED`: the bound implementer (Claude Code or Antigravity) corrects the code. The workflow then adds the work and the evidence to the task and issues the next review. Back to 1. When no other review fits, it blocks the task for you to decide.
4. `APPROVED`: the bound implementer closes the task. It checks the acceptance criteria and completes the task, blocks it, or issues the work that is left.

The workflow never decides a verdict and never completes a task. It copies what the reviewer returned and applies the protocol's rules. The task file has all that another tool or a person needs to go on at any point.

A run that ended is not resumed. See [When a run stops](when-a-run-stops.md).

## While a run goes on

Once the account profile is verified, the run shows as `sp-0002 <task id> [<alias>, <source>]` (or `sp-0002 [<alias>, <source>]` when `id` is absent or blank). Before selection, or when selection fails, the title omits the profile suffix.

Each agent also has a small run of its own, whose stage and thread titles use the exact route binding (`reviewer.implementation` or `implementer`, and in a plan review `reviewer.plan` or `planner`), because a run cannot see that its agent is waiting for an approval, but it can watch and cancel another run. Do not start, resume or cancel those yourself: cancel the main run instead.

Leave the task and the code alone. The one change allowed is a new limit during an implementation review, in the form of [Limit records](../reference/task-file.md#limit-records). Runs on the same repository, worktrees included, go one at a time.

## The closing round

The round may change only the task file, and never `## Review`, `## Decisions` or the text of the acceptance criteria. It ends in one of three ways, each with the exact next handoff, role and permission:

- **Completed.** Every criterion is checked, `## Evidence` is filled in, `## Blockers` is empty and no handoff is pending.
- **Blocked**, for a decision that is yours.
- **Work left**, as a writable handoff for the implementer, which you start.

In all three, `## Next Action` has a new text, because you read it as the next step. A completed task may say "None." there, and its `phase` is `complete`.

The forms that the workflow knows for a criterion, and how you waive one, are in [Acceptance criteria](../reference/task-file.md#acceptance-criteria).

## Ask the arbiter of the implementation

After the last implementation review that fits, you can ask the arbiter bound in `arbiter.implementation` for a ruling on the findings of that review, by a direct request, read-only. Record the ruling below the last entry of `## Review`, under the heading `#### Arbitration ruling`, and the decision in `## Decisions`. Then clear the block and close the task by hand, or with an implementer that you start. No new run is needed.

In `## Review`, no line of the ruling may be a heading with one to three `#`, or start with `Implementation review`, `Implementation arbitration`, `Plan review` or `Plan arbitration`, whatever Markdown marks come before those words. So a heading such as `#### Implementation arbitration` is not safe. Each of these stops the next run with `entries`.
