---
title: Design decisions
description: The decisions behind the stops, the limits and the refusals of the two workflows, and the reason for each one.
---

The workflows are designed to stop, limit and refuse where going on could put two agents on the same files, leave you waiting for an agent that is stuck, mix the changes of two tasks, or let a mistake pass because the author and the reviewer share it. Each section below has one decision and its reason. The exact conditions are in the page that each one links to.

## A run stops after a crash and does not resume

What is stored is reliable. What the agent was doing at that moment is not, and a wrong resume can put two agents on the same files. So the run ends, and you look at the conversation before anything starts again.

The rule is in [When T3 Code goes down](when-a-run-stops.md#when-t3-code-goes-down).

## A round has a time limit

An agent can get stuck. A limit that is too short cuts good work, and one that is too long only delays the notice of a stuck agent.

The rule is in [The time limit](automatic-implementation.md#the-time-limit).

## One task at a time in each repository

Once two tasks have changed the same file, no commit can separate them, and the reviewer cannot tell whose change it is.

The rule is in [Before you use it](overview.md#before-you-use-it).

## The author and the reviewer are of different vendors

Models of one vendor tend to share blind spots, so a reviewer of the author's vendor is more likely to miss the same mistakes.

The rule is in [Supported agent host pairings](configure-a-project.md#supported-agent-host-pairings).
