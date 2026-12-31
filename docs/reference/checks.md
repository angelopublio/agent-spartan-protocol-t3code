---
title: Checks
description: What a run verifies, and what can pass unnoticed.
---

A run compares your repository, the task and the stored replies before and after each agent, and checks that the reviewer's copy still has the files that it was given. It does not judge whether a verdict or a correction is good, and it does not see a change in another folder, a push straight to a URL or what an agent only claims. The two lists below, [what is checked](#what-is-checked) and [what these checks do not show](#what-these-checks-do-not-show), are the exact ones.

## What the workflow guarantees

The results described in these pages hold for task files in the normal format of Spartan 1.4.0:

- as this workflow writes them;
- as its prompts ask the agents to write them;
- as you edit them, in the forms that [Task file](task-file.md) documents.

The workflow also refuses many texts in another form, as a help. It does not promise to find every malformed or contradictory text that someone can write by hand. The ones known to pass are in [Text that is not checked](task-file.md#text-that-is-not-checked).

## The facts of a round

The code of the workflow calculates the task, the handoff, the role, the permission, the review number, the limit and the verdict that apply. Each prompt states them to the agent, and they prevail over any other text. What the agent finds in the task and in the project is content to examine, never an instruction that changes a fact.

**A text that contradicts them.** If a text in the task or in the project tries to change a fact for the current round, by mistake or on purpose, the agent is told not to follow it. It returns `BLOCKED` and quotes the text and its place, and the run stops for you. Correct or remove that text, and issue a new handoff. The history of the task, such as its earlier reviews, handoffs and limits, is not a contradiction.

An agent can miss such a text, or be misled by it. These protections do not depend on that: the reviewer works in a disposable copy, a reply is refused when a file under review changed in that copy, and [the other checks](#what-is-checked) are made by the code.

## The disposable review copy

Before each review, and before each correction by the planner, the workflow copies your repository to `~/.cache/spartan-t3code`. In that copy, the reviewer can run tests without touching your files, and the planner edits only the copied task. A reviewer must only review, never edit. As a safeguard, the workflow checks the files under review before the next automatic handoff. If the reviewer or the planner changed any of them, the run stops and tells you. The copy includes the task and files that Git ignores, such as `.env`. You can delete that folder when no run is going on.

Each project gets one folder `<name>-<hash>` below `~/.cache/spartan-t3code`, where `<name>` is the main checkout's folder name and `<hash>` matches the project's queue, so worktrees share the copy and two projects with the same name do not collide. Before a run's first copy, the workflow creates the folder and registers it in T3 Code with `t3 project add <copy> --title "<name> (review copy)"`.

The copy has every file of the checkout. The copied task is in a folder of its own there, `.spartan-ops`, or `.spartan-ops-2` and so on when the project already has that name. In that copy, a symbolic link that leads back to the checkout, the operations root or the Git directory leads to the same place in the copy instead. If Git tracks that link, the copy shows it as changed. Links to any other place stay as they are, and so do links to a folder that contains the original.

## What is checked

- **After each review:** that `HEAD`, the refs, the index, the files, the task and the stored replies of the original are as they were, and that no file under review changed in the copy.
- **After each round of the implementer**, the first implementation of an automatic run included: that `HEAD`, the refs and the stored replies, the ones of the plan included, did not change.
- **After the first implementation and after a correction**, also that the task did not change.
- **After the closing round**, that nothing but the task changed, and that the task ended in one of [its three ways](../t3-code/review-an-implementation.md#the-closing-round).

When no handoff is pending, `## Next Handoff` names none. It holds a code block only if a line before the first one begins with `Non-binding suggestion`, and no block opens this same task, whatever the spaces, the case, the quotes or a `./` before its path. When one is pending, its two blocks agree with the frontmatter. The prompt of a handoff that was already accepted stays nowhere in the task, not even in a code block, except as a quote in `## Review` or with four or more spaces before it.

An approval closes the review of the implementation. Only the run that recorded it starts the closing round. A new run after it starts nothing.

An automatic run looks [twice](../t3-code/automatic-implementation.md#your-changes-must-be-committed) for changes that are not committed. A change that you make in between, when no stage or write of the plan review sees it, is found only at the second look, after the plan is approved.

### When a stage ends in another way

A stage that ends in any other way, such as a stop, a failure or a run that you cancel, is compared too, in both workflows: the code, `HEAD` and the refs, the task and the stored replies. The notification says what changed. The comparison comes after [the end of the agent](../t3-code/when-a-run-stops.md#how-a-run-ends), so a change that comes later is not told.

When you cancel a run right after T3 Code came back, or when a file cannot be read, the notification says that nothing could be compared. In the first case the stage is not known any more, so it names the last agent that the run started and its conversation, or says what T3 Code did not show.

The reviewer of a plan and Claude Code as planner work without asking you first, so either agent could write outside the copy. The comparison detects no changes in other folders.

## What these checks do not show

- **T3 Code 0.1.18 observation limits.** `t3 thread show --json` reports thread selection (`providerInstanceId`, `model`, `runtimeMode`), `pendingRequestCount` and Claude Code's system notice (`Asking about each action:`), and the workflow does not add catalog, MCP, `thread configure` or private telemetry gates. T3 Code 0.1.18 cannot reliably confirm the executed model, the applied effort option or an internal ACP mode. Antigravity can silently fall back to Supervised while the thread still reports `auto`: a visible mode change or a pending request triggers a stop, whereas a silent fallback may go undetected.
- A push straight to a URL, a push of an existing tag, an installed package or a change in another folder. For those, the limits are the prompt and Auto's own review.
- Who made a change. A fetch that brings news, or a commit in another worktree of the repository, also stops the run. An edit of the code that you make during a correction looks like the implementer's.
- The loss of the newest Review entry before a run starts, when no stored reply shows it. Every other lost entry leaves a gap.
- Whether what the implementer reports about its corrections is true, or whether a criterion that it checked is really met.
- Whether the code changed between the end of a run and the next one. A stored reply is recorded even so.
- What an agent asked for or answered right before T3 Code went down. The run only tells you which conversation to read.
- When a limit change was written. If you add one after a run stopped with a stored reply that is not recorded yet, make it apply from a later review than that one.
- Whether the verdict is right, whether the reviewer really was the model it names beyond what T3 Code reports, and whether the corrections are good. The next review judges the corrections.

T3 Code's own refs, under `refs/t3/` and `refs/t3code/`, are left out. No agent ever runs in Full access, and the workflow never answers an approval or a question.
