---
title: Review a plan
description: How to get a plan reviewed, and what the run does with each verdict.
---

You start a run of `spartan-plan-review` for one named task whose plan is waiting for a review. The run then goes on by itself: the bound reviewer reviews the plan, and the planner corrects it when changes are requested. An approval moves the task to implementation. At the review limit, or when an agent needs a decision, the run stops for you.

## Start a plan review run

```sh
t3 workflow start spartan-plan-review \
  --key <any new name> \
  --input '{"repository": "<absolute path of the code repository>", "task": "0002"}'
```

Add `"confirmedLimit": 5` (or `"manual"`) when the task records a plan limit change that is yours. It is the limit of the plan only, also in an automatic run. A limit change added during a plan review is not accepted: the reply is refused with `original-changed`.

How a run shows in T3 Code, and what to leave alone while it goes on, is in [While a run goes on](review-an-implementation.md#while-a-run-goes-on).

## What the run does

1. The bound reviewer (Antigravity or Codex) reviews a disposable copy, and the workflow [stores the reply](../reference/task-file.md#stored-replies).
2. `CHANGES_REQUESTED` below the limit: Claude Code corrects only `Scope`, `Out of Scope`, `Acceptance Criteria` and `Implementation Plan` in a new copy. The workflow checks that nothing else changed and writes the review entry, the four sections, `Work Completed`, `Evidence` and the next review handoff in one write. Back to 1.
3. `CHANGES_REQUESTED` at the limit: the workflow records the review and issues the shipped read-only arbiter handoff for `arbiter.plan`, which you start. Without `arbiter.plan`, or when a `manual` limit starts next or a lower limit is already exhausted, it records the review and blocks the task.
4. `BLOCKED`: the workflow records the review without a number and blocks the task. A valid `BLOCKED` from the planner also records the review and blocks the task with the planner's reason.
5. `APPROVED`: the workflow records the review, sets `task_type: implementation` and `phase: implementing`, and issues the writable implementer handoff from the `implementer` row. With `Implementation start: manual`, it notifies you and ends, and you start the implementer. With `automatic`, the run [goes on to the implementation](automatic-implementation.md).

## What a new run does with a stored reply

The workflow keeps no state file between runs. What it does next comes from the task and from the reply that is stored for its pending handoff:

| What is there | What the run does |
| --- | --- |
| No reply, and another review fits | Review in a new copy, then store the reply |
| No reply, and no other review fits | Stop without writing |
| A reply for another text of the task | Stop with `task-changed`; restore that text or adopt the reply by hand |
| A reply for another effective limit | Stop with `state`; reconcile the limit or adopt the reply by hand |
| `APPROVED` | Record it, move the task to implementation and issue the implementer handoff. Then notify and end with `manual`, or start the implementation with `automatic` |
| `CHANGES_REQUESTED` below the limit | Correct the four sections in a new copy, then record the review, correction and next handoff in one write |
| `CHANGES_REQUESTED` at the limit | Record it and issue the arbiter handoff (or block when no arbiter is bound, a `manual` limit starts next, or a lower limit is already exhausted) |
| `BLOCKED` | Record it without a number and block |

When a run stops before one of these ends, go on by [After a plan review stops](when-a-run-stops.md#after-a-plan-review-stops).

## Review a plan again after its approval

**A plan that changed after its approval** can be reviewed again. Return the task to planning by hand: `status: active`, `task_type: planning` and `phase: planning` in the frontmatter, the changed plan, and a new read-only handoff for the reviewer, with the next `HX-NNN`. Keep the entries of `## Review`. The run makes the next review under the same limit, and an approval ends as any other. A task with an arbitration of the plan or an implementation entry is not reviewed again.
