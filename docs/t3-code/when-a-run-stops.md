---
title: When a run stops
description: What happened when a run stopped, and what to do now.
---

Read the notification first: it names the reason and the next step. Then deal with the cause, which the [table of codes](#what-each-code-means) explains, and go on [by where the run stopped](#go-on-by-where-the-run-stopped). A run that stopped never goes on by itself, and it leaves the task as its last write left it.

The result of the run and a desktop notification name the task, the handoff, the reason and the next step. When an agent was at work, they also name its stage, the conversation that the run knew for it (not the one of an automatic second try that began after the run's last look) and what is on disk, and give the command of a new run if one is a part of the next step.

## How a run ends

**A run ends in one way.** When it stops in a stage, when you cancel it or when T3 Code goes down, the run ends its agent. After a reviewer or an implementer that had started, it pauses 15 seconds. Then it [compares](../reference/checks.md#when-a-stage-ends-in-another-way) what is there with what was there before the stage, and tells you what changed. It writes nothing in the task and starts no other agent. It does not confirm that the agent ended, so look at the conversation before you go on.

**A new run starts from the task and the stored replies.** Nothing tells it what an earlier run was doing. It makes a pending review, or records the reply that is already stored for it, with no other review. An implementer starts only in the run that recorded the review before it, so a new run never starts one for a correction that is open. The same is true of [the approval of a plan](automatic-implementation.md#what-an-automatic-run-does).

## Go on by where the run stopped

After you deal with the cause, an implementation review goes on by where it stopped. So does an automatic run, once it recorded the approval of the plan. For a plan review, see [After a plan review stops](#after-a-plan-review-stops).

| Where the run stopped | What is on disk | What you do |
| --- | --- | --- |
| Before any agent | The run wrote nothing | Correct what the notification names, and start a new run |
| From the approval of the plan to the end of the first implementation | The plan is approved, and the implementer handoff is pending, as `manual` leaves it. The code may have a part of the work, and the account profile record may be written | If an implementer started, check that its conversation ended and read its answer. Look at the changes in the code. Finish the implementation: in that conversation, by starting the pending handoff by hand in the implementer, or yourself. Have `## Work Completed`, `## Evidence` and the handoff of the first review written in the task, and start `spartan-implementation-review`, which reviews. Before that, a new run of either workflow stops and starts no agent |
| In a review | The task has its pending review, and no reply is stored | Check that the conversation ended, and start a new run. It reviews again |
| After the reply was stored | The reply, and the task with its pending review | Start a new run. It records the reply |
| In a correction, also before its agent started | The review is recorded. The task is active and has no handoff. The code may have a part of the corrections | Check that the implementer's conversation ended and read its answer. Then finish the round by hand, and start a new run, which reviews. Before that, a new run stops with `unfinished` |
| After a correction that reached the task | The task has the handoff of the next review | Start a new run |
| The implementer answered `BLOCKED`, or with a summary that is not valid | The task is blocked with the reason | Decide, finish the round by hand and start a new run |
| In the closing round | The approval is recorded. Its closing handoff is pending, or the task is as the implementer left it | Check that the conversation ended and read the task. Start the pending handoff by hand in the implementer, or complete the task yourself. No new run is needed |

## Finish the round by hand

To finish the round by hand:

1. Look at the changes in the code, and finish the implementation or the corrections: in the same conversation, with an implementer that you start on the task, or yourself.
2. Note them in `## Work Completed` and `## Evidence`.
3. If the task is blocked, clear the block: `status: active`, and "None." in `## Blockers`. The workflow never clears one.
4. Issue the handoff of the next review, in the frontmatter and in `## Next Handoff`. After an approval there is no other review: complete the task, or issue the work that is left.

## What each code means

The table says what to do about the cause. Then go on as above.

| Code | Why | What to do |
| --- | --- | --- |
| `settings` | The input, a local setting or a folder is wrong, a path is not absolute, or "Continue threads after restarts" is on or cannot be read | Correct it, or turn that setting off |
| `route` | The `## Agent hosts` table is missing or invalid, has incomplete or mixed `Account profile` cells, binds an unsupported host or pairing, uses an unrecognized model vendor on `Antigravity`, or pairs two routes from the same vendor. Or the line `Mid-task changes allowed` or `Implementation start` has another value or is there twice | Correct the table or the line |
| `uncommitted` | An automatic run found changes in the code repository that are not committed | Before any agent: commit or put away the files that the notification names, or set `Implementation start` to `manual`, and start a new run. After the approval of the plan: commit or put them away, and go on by the row "From the approval of the plan" above. No implementer started |
| `account-profile` | `~/.spartan-account-profiles/profiles.json` is missing, unreadable, malformed, has duplicate keys or has an unsupported top-level key; the selected alias is not registered; an active host (`Codex`, `Claude Code` or `Antigravity`) is missing from that profile; or both active roles share the same provider instance ID | Correct the registry or the selected profile name, then start a new run |
| `account-profile-changed` | The last run of the task used another alias, another host or another provider instance ID, and the line `Mid-task changes allowed` does not allow that change. Or `.spartan-t3code/NNNN-account-profile.json` is invalid, has duplicate keys, belongs to another task path or is missing while replies are already stored | Put back the alias, the hosts and the IDs, or allow the change with that line, and start a new run |
| `task` | The task is not an active implementation task or, for a plan review, not an active planning task with `phase: planning` | Check `status`, `task_type` and, for a plan review, `phase`. If the task is blocked, decide and finish the round by hand |
| `entries` | A Review heading, a limit record or the frontmatter cannot be read, contradicts the others, or an earlier one is gone | Correct or restore it by hand |
| `handoff` | The pending handoff is not a review, its copies disagree, it names another host than the table, a line of it is not in its form or is there twice, or an accepted handoff is still in the task | Correct the handoff |
| `state` | The task and the stored replies disagree, a round of the implementer changed the stored replies, an automatic run found an implementation reply before its first implementation or before the first review of it, or nothing is left for the workflow, as after an approval that an earlier run recorded | Put them in agreement and start a new run. From the approval of the plan to the end of the first implementation, go on by that row above. If nothing is left, no run is needed: a closing handoff that is still pending is yours to start |
| `confirmation` | The task records a limit change that this run did not confirm | Start with `confirmedLimit`, if the change is yours |
| `limit-changed` | A limit change was added while the run was going on | Start with the new `confirmedLimit`, if it is yours |
| `limit-reached` | No other review fits | Accept the task, end it, or allow more reviews: record the limit change, finish the round by hand if no review is pending, and start the new run with that limit as `confirmedLimit`. For an implementation, you can also [ask the bound arbiter](review-an-implementation.md#ask-the-arbiter-of-the-implementation). For a plan, you can also start the arbiter handoff, when the task has one |
| `blocked` | The reviewer returned `BLOCKED`, which is recorded and not counted, or the implementer or the planner needs a decision of yours. It may have found a text that tries to change a fact of the round | Decide what blocks it, and finish the round by hand |
| `task-changed` | Another hand changed the task, and the workflow wrote nothing in it. Or, in a plan review, the stored reply is for another text of the task | Look at what changed. For that reply, see [the table of stored replies](review-a-plan.md#what-a-new-run-does-with-a-stored-reply) |
| `copy` | The review copy could not be made, or T3 Code did not register it | Correct its folder, or run the command that the notification gives |
| `reply-refused` | The reply does not end with the three expected lines, or names another handoff or route | Read the kept reply |
| `original-changed` | The task, the code, the index, a ref or the stored replies changed during a review or during a correction of the plan | Undo or keep the change, and start a new run. It uses the stored reply, if there is one |
| `copy-changed` | A file under review changed in the copy of the reviewer or of the planner | Check whether a test rewrites it |
| `unfinished` | The first implementation of an approved plan is not in the task, the corrections of a review that an earlier run recorded are not finished, the summary of either is not valid, or the closing round did not end in one of its three ways. In a plan review, the planner's summary is not valid, or its corrections could not be adopted | Read the thread, the task and the code |
| `refs-changed` | `HEAD` or a Git ref changed during an implementer's round | Look at the commits and the refs |
| `request` | An agent asked for an approval or an answer, also when T3 Code says that it ended. Nobody answered | Read it in the thread, and allow it in advance or do it yourself |
| `mode` | The thread used a different provider instance, permission mode or model than expected, or Auto is not available | Check the thread and the account |
| `second-try` | The agent's turn died and T3 Code tried again by itself | Check what each try changed |
| `agent-failed` | A usage limit, a time limit or another failure of the agent | Read the thread, and wait until the cause is gone |
| `interrupted` | T3 Code went down during the run | Read the conversation that the notification names, and check the task |
| `unexpected` | Anything else, such as T3 Code not answering, or not showing the step, the thread, the tries or the open requests of an agent, whose answer is then not used | Read the run's steps |

## After a plan review stops

A run of `spartan-plan-review` ends by the same rule as the implementation review, with no pause after a planner, and it too stops with `interrupted` when [T3 Code goes down](#when-t3-code-goes-down).

Before starting a new run after a stop, interruption or cancellation, check in T3 Code that the old conversation has ended, because this workflow does not confirm it. A new run reuses a stored reply for the same task text and effective limit, and makes an unfinished correction again from the beginning. After a block, an arbiter handoff, a limit mismatch or a `task-changed` stop, handle the task by hand (or restore the reviewed task text).

## When T3 Code goes down

Only open T3 Code again. As a background service, it comes back by itself. The run then ends its agent, writes nothing more, starts no other agent and stops with `interrupted`, also when no agent was at work, unless its own end was already saved, such as the record of a `BLOCKED` review or the last notification: then it keeps that result. When it was already ending a stage that had stopped for another reason, it stops with `interrupted` too, and names that reason. An agent that T3 Code had not started yet does not start any more. Only a run that had not done anything yet begins as if nothing had happened. The reason is in [A run stops after a crash](design-decisions.md#a-run-stops-after-a-crash-and-does-not-resume).

The notification says which agent was at work, the conversation of T3 Code that the run knew for it, what changed on disk and how to go on. A write that was going on is whole or was not made. Read the conversation first: the agent may have answered, even `BLOCKED`, or asked for something, and the workflow did not use that. Then go on [by where the run stopped](#go-on-by-where-the-run-stopped). If the run itself is gone and told you nothing, read the last conversation of its agents and the task, and go on in the same way.

**Before a new run reviews again, check that the conversation of the earlier reviewer has ended.** The new run clears the copy and makes it again, so an earlier reviewer that is still at work would share it. The answer of the earlier one is never used. If it changes a file under review, the new run stops with `copy-changed`. A new or ignored file that it makes in the copy is not checked.
