---
title: Automatic implementation
description: Who starts the implementation of an approved plan, and what an automatic start checks.
---

The line [`Implementation start`](configure-a-project.md#what-the-repository-needs) under `## Spartan tasks` in `AGENTS.md` says who starts the first implementation: you, with `manual`, or the run that recorded the approval, with `automatic`. An automatic run checks the configuration of both workflows, that your changes are committed and that no reply of an implementation review is in the way, before it starts an agent.

## What an automatic run does

After the approval, the run goes on by itself, and notifies you once, at the end or when it stops:

1. It makes sure that the [account profile record](account-profiles.md#plan-reviews-and-automatic-runs) of the task is written.
2. The bound implementer implements the approved plan in your real checkout, in a new conversation.
3. The workflow checks that round [as it checks a correction](../reference/checks.md#what-is-checked), adds the work and the evidence to the task and issues the first implementation review.
4. The [implementation review](review-an-implementation.md) goes on in the same run, up to the end of the closing round.

**Only the run that recorded the approval starts the implementer.** When it stops before the implementation is in the task, [you finish it by hand](when-a-run-stops.md#go-on-by-where-the-run-stopped). A plan that an arbiter or you approve is also implemented by hand.

## What is checked before the first plan agent

An automatic run stops at once for everything that stops an implementation review when it starts: the two rows of the implementation, `Mid-task changes allowed`, the accounts of both hosts and the account profile record. It also stops, with `state`, when a reply of an implementation review is already stored for the task, because that reply could take the place of the first review. It looks for one again right before the first implementer and right before the first review, and leaves the reply where it is, for you to look at. It does not go on in manual mode instead. A host that is not signed in, or an Auto that is not available, shows only when its agent starts.

## Your changes must be committed

An automatic run looks at the code repository when it starts, and again right before the first implementer. If a change is not committed, it stops with `uncommitted`, names up to ten of the files, as many as the notification has room for, and counts the others, because the reviewer would take your change for a part of the implementation. A change is a tracked file that differs from `HEAD`, staged or not, or an untracked file that Git does not ignore. An edit of `AGENTS.md` counts too, also the one that adds this line. Manual mode has no such check.

## The plan may change before you see it

With `automatic`, the plan that is implemented may not be the plan that you read. When the reviewer asks for changes, the planner corrects the plan, the reviewer approves it, and the implementation starts before you see that final version. To read it first, set the line to `manual` before you start the plan review: the run reads the line once, when it starts.

## The time limit

The first implementation has three hours, as a correction has, and no setting changes that. The reason is in [A round has a time limit](design-decisions.md#a-round-has-a-time-limit).
