---
title: Task file
description: What the workflows read and write in the task and beside it, and the forms that they know.
---

The workflows read the frontmatter, the review entries, the limit records, the acceptance criteria and the pending handoff of the task, each one in an exact form. They write the reviews, the work, the evidence and the next handoff in it, and keep each reviewer's reply in a file beside it. This page has those forms.

## What the workflow writes in the task

An implementation review, and an automatic run after the approval of the plan, make these changes. [Review a plan](../t3-code/review-a-plan.md#what-the-run-does) has the ones of a plan review.

| When | What changes |
| --- | --- |
| A review ends | Its entry in `## Review`, with the reviewer's text unchanged inside a code block. The `Verdict:` line, the metadata, the frozen limit if there is none yet, `## Next Action` and `## Next Handoff` |
| The first implementation of an automatic run ends | `## Work Completed` and `## Evidence`, as the implementer reported them, the metadata, `## Next Action` and the handoff of the first implementation review |
| A correction ends | `## Work Completed` and `## Evidence`, as the implementer reported them, the metadata, `## Next Action` and the handoff of the next review |
| No other review fits, the reviewer returned `BLOCKED`, or the implementer could not finish the implementation or the correction | The same record, with the task blocked for the human and the reason in `## Blockers` |

With the first entry of a task, the empty findings of the protocol's template in `## Review` give way to a sentence that protects the entries from compaction. Every other byte stays as it was, in both workflows.

Each write goes to a temporary file in the same folder, which then takes the place of the task. Right before it, the workflow compares the task with the version it read, and stops if they differ. A crash in the middle of a write may leave a file named `.<file name>.<random id>.tmp` in that folder. The workflow never reads or removes it, because a name does not prove whose it is, and you can delete it.

The implementer edits the task only in the closing round. A first implementation and a correction end with a summary in a fixed form, `DONE` or `BLOCKED`, with the work and the evidence. Its labels start their lines, once each and in order, with nothing between the first two, and no other line of it starts with `SPARTAN-`. A summary in any other form blocks the task.

## Acceptance criteria

A criterion that is not met keeps the task open, unless you waived it before the [closing round](../t3-code/review-an-implementation.md#the-closing-round), on a line of its own in `## Decisions`. Quote enough of the criterion's beginning to name only that one:

```text
- Acceptance criterion waived: "<beginning of the criterion>" (operator: <name>, reason: <text>)
```

The workflow must know the form of every line in `## Acceptance Criteria`, or the task cannot be completed:

- A criterion is a list item with `[ ]` or `[x]`, at any level. The list may use `-`, `*`, `+` or numbers.
- A list item at the first level without a box is a criterion that nobody can check. Only a waiver closes it.
- Text, plain items and code blocks that are indented below an item are part of it.
- A line that ends with a colon, or a heading from `###` down, may stand right above a list as its title.
- Any other line, or another kind of box such as `☐` or `[-]`, stops the completion, and the message quotes it.

## Review entries

The workflow counts reviews from the headings in the task's `## Review` section. Each review, and each arbitration of a plan, is one `###` heading in exactly one of these forms, with the findings and the execution below it:

```text
### <Plan|Implementation> review <n> of <limit>, HX-NNN: <APPROVED|CHANGES_REQUESTED>
### <Plan|Implementation> review not counted, HX-NNN: BLOCKED
### Plan arbitration, HX-NNN: <APPROVED|CHANGES_REQUESTED|BLOCKED>
```

- `n` starts at 1 in each phase and has no gaps. Each handoff appears once, in order. `limit` is the limit of that review.
- Before the first entry, the section has one line `Verdict: <PENDING|APPROVED|CHANGES_REQUESTED|BLOCKED>`, and no other line that starts with `Verdict:`.
- No other line of the section starts with one to three `#`, with or without a space after them, or with the name of an entry, such as `Implementation review` or `Plan arbitration`. Use `####` below an entry for another title. A text in a code block or in the middle of a line may have anything.
- In the other sections, a heading may not start with the name of an entry and have `HX-`. No other line may start with that name and end as an entry does, with `HX-NNN:` and a verdict. "Implementation review HX-005 adopted" is prose, and so is a line with four or more spaces before it.
- Compaction may shorten the text below a heading, but never removes, merges or rewords the heading. Say so in one sentence in the section.

### Limit records

The limits are lines in `## Decisions`. Without one, the limit is `Review cycles`, and the first recorded review freezes it:

```text
- Implementation review limit: 3 (source: project `AGENTS.md`, `Review cycles: 3`, policy: review-v1)
- Implementation review limit change: 3 to 5, from review 3 (source: human override, operator: <name>, reason: <text>, reviews counted: 2, policy: review-v1)
```

The limit of a plan has the same two forms, with `Plan` in place of `Implementation`. Each one is a line of its own or an item of any list, and may be in inline code. No other line of the section starts with `Implementation review limit` or `Plan review limit`. The limits must agree with each other and with the entries, or the run stops before it starts an agent:

- In a change, the limit before `to` is the latest one until then. `reviews counted` is the number of numbered entries of that phase in the task when you add the change, without a review that is still going on. The change applies from a later review than those.
- The `limit` in each entry is the one that these lines, or `Review cycles` without them, give to that review.

A change never applies to a review that already started. If you add one during an implementation review, add that single line and nothing else: any other edit, even of `updated_at`, makes the run refuse the reply. So does a change that does not agree with the entries, the other limits or `Review cycles`.

## Fields of the task

What the workflow reads has one exact form. A line that starts like it and has another form stops the run, and the message quotes the line. The run then starts no agent and records nothing, because what it reads could differ from what you read. [Text that is not checked](#text-that-is-not-checked) has the exceptions.

In the frontmatter, between two lines `---`, each line is `field: value`, a comment or blank, and no field is there twice. A pending handoff has two closed code blocks:

- **The first one** has `Recommended execution (human decides):`, which may be left out, and then only lines `- <Field>: <value>`, for `Host`, `Model and effort`, `Role`, `Handoff`, `Permission` and `Invocation`. Each field is there at most once. Only `Model and effort` and `Invocation` may be left out.
- **The second one**, the prompt, starts with these two lines. The role is one of the eight of the protocol, and the text goes on after it:

  ```text
  Open <path of the task> (handoff HX-NNN).
  Act as <role>. <text>
  ```

- **After those two lines**, no line of the prompt starts with one of the six fields and a colon, with `Open` for a task file or a handoff, or with `Act as` for a role.

Where a line starts is told without the spaces, `>`, list markers, quotes, `*`, `_` and backticks before its first word. The case and the number of spaces do not matter either.

## Text that is not checked

These are known limits, and none of them stops a run:

- A text in the middle of a line: an instruction such as "Please act as implementer." in a prompt, a review or a limit named in the prose of `## Review` or `## Decisions`, and a `SPARTAN-` label that a summary cites there or in inline code.
- A line that has another mark before its first word than the ones above, such as `|`, `(` or `[ ]`, and in a prompt also `#`.
- Headings that are underlined with `===` or `---`.
- Characters that only look like the expected ones, outside the ASCII and Markdown punctuation.
- Words that only a formatting mark separates, without a space, such as `Act as**implementer**.` or `Implementation**review** 1 of 3`.
- The prompt of an accepted handoff that is still in the task, when its first line is spread over more than four lines.
- A frontmatter field `id:` without a value.
- A limit record or a waiver whose operator or reason is only spaces, and two limit records joined on one line. That line may be read as one record with the wrong limit, so check the limit in the name of the first stage.
- A change added during a review whose `reviews counted` is lower than the number of reviews already recorded. The reply is still used.
- A pending review prompt written by hand for the other phase: plan review checks `phase: planning` at entry and states the review phase in its briefs, while implementation review keeps its `task_type` check and brief; neither reads the prompt's wording to find its subject.

One more text stops the run, but late. If you copy the prompt of the pending handoff to another section of the task, the review is recorded, and the correction that follows does not start. The message names the leftover. Remove it, and finish the round by hand from the task file.

## Stored replies

Each implementation reviewer's reply is kept unchanged in `.spartan-t3code/NNNN/HX-NNN-implementation-review.txt` at the operations root. Each plan reviewer's reply is kept unchanged in `.spartan-t3code/plan/NNNN/HX-NNN-<hash>-limit-<limit>-plan-review.txt`, where `<hash>` is the first 12 hex characters of the SHA-256 hash of the reviewed task text and `<limit>` is the effective review limit for that review.

A reply is stored only after it passes every check, and it is never replaced. A refused reply is kept beside it with `.not-captured` in its name, for you to read. It is never used or counted. A crash while a reply is stored may leave a `.draft-` file in `.spartan-t3code`, or in `.spartan-t3code/plan` for the reply of a plan reviewer. Nothing reads it, and you can delete it.
