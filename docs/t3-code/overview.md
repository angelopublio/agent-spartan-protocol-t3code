---
title: Overview
description: What the two workflows do, what they never do, and when they call you.
---

Two workflows conduct the reviews of an [Agent Spartan Protocol](https://github.com/angelopublio/agent-spartan-protocol) task in [T3 Code](https://github.com/pingdotgg/t3code). `spartan-plan-review` conducts the review of a plan, and `spartan-implementation-review` conducts the review of an implementation. You start a run for one named task. It starts the agents that your project binds, checks what each one did, writes the result in the task file and goes on by itself. It never decides whether the work is good, and it calls you when it ends or when it needs a decision.

## What a run does

- **[Plan review](review-a-plan.md).** One agent reviews the plan and another one corrects it, until the plan is approved or the run needs you.
- **[Automatic implementation](automatic-implementation.md).** When the project asks for it, the run that recorded the approval of a plan also starts its implementation, and goes on with the review of that.
- **[Implementation review](review-an-implementation.md).** One agent reviews the code and another one corrects it. After an approval, a last round closes the task.

The reviewer works in a [disposable copy](../reference/checks.md#the-disposable-review-copy) of your repository. The [task file](../reference/task-file.md) has the whole history, so another tool or a person can go on from it.

## What the workflows never do

- They never commit or push.
- They leave the [verdict and the end of the task](review-an-implementation.md#what-the-run-does) to the agents and to you.
- They leave the [arbiters](configure-a-project.md#which-roles-start-by-themselves) to you.
- They leave the [requests of an agent](../reference/checks.md#what-these-checks-do-not-show) without an answer.
- They do not [resume after a crash](when-a-run-stops.md#when-t3-code-goes-down).

## When you are called

A desktop notification and the result of the run tell you that a plan is approved and its implementation is yours to start, that a task is completed, that work is left for you to start, or that the run stopped. For a stop, they also say why and what to do. [When a run stops](when-a-run-stops.md) has every reason.

## Before you use it

**Run it only on tasks and repositories that you trust, and review the changes before you commit them.** The implementer writes in your real checkout, in Auto, and every agent reads everything in the task and in the project. A text there that was written to mislead an agent may do so.

**Work on one task at a time in each repository, and commit the changes of a task before you start the next one.** The reason is in [One task at a time](design-decisions.md#one-task-at-a-time-in-each-repository).

Then [install the workflows](install.md) and [configure your project](configure-a-project.md).
