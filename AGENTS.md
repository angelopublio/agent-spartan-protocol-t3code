# Repository Instructions

This repository connects the [Agent Spartan Protocol](https://github.com/angelopublio/agent-spartan-protocol) to [T3 Code](https://github.com/pingdotgg/t3code). The protocol itself lives in its own repository.

## Language

- Write all repository content in English: documentation, code, comments, tests, examples, commit messages, issues, and pull requests.
- Conversation with the repository owner may occur in Portuguese, but persisted repository content remains English.

## Rules

- Keep machine paths, account details, credentials, and task content out of this repository. It is public.
- Commit, push, open a pull request, or merge only when the human asks for it.
- Before each push, check that `README.md` and the pages of `docs/` match the change: remove what no longer exists, and describe what is new.
- Create and edit files with the host's file-editing tool, not with shell commands.
- Read files with the host's file-reading tool when it has one, not with shell commands.

## Agent hosts

| Binding | Host | Account profile | Model | Effort |
| --- | --- | --- | --- | --- |
| planner | Claude Code | personal | claude-fable-5-2 | high |
| reviewer.plan | Antigravity | personal | gemini-4-neon | high |
| arbiter.plan | Grok Build | personal | grok-4.7 | high |
| implementer | Claude Code | personal | claude-opus-5-6 | high |
| reviewer.implementation | Codex | personal | gpt-6.3-astra | high |
| arbiter.implementation | Grok Build | personal | grok-4.7 | high |

`personal` is an account profile alias resolved outside this repository. It is not an account or a credential.

The implementation review workflow never starts an arbiter. When the implementation reaches its review limit with changes still requested, the workflow stops for the human, who decides whether to start the arbitration with the bound arbiter.

## Spartan tasks

Review cycles: 3
Mid-task changes allowed: hosts
Implementation start: automatic

Task files are written in English and live outside this repository, in the folder set by the local Git setting `spartan.opsRoot`. If it is not set, stop and ask the human.

In a task's `## Review`, each review and each arbitration of a plan is one heading, in exactly one of these forms, with its findings and execution below it:

```text
### <Plan|Implementation> review <n> of <limit>, HX-NNN: <APPROVED|CHANGES_REQUESTED>
### <Plan|Implementation> review not counted, HX-NNN: BLOCKED
### Plan arbitration, HX-NNN: <APPROVED|CHANGES_REQUESTED|BLOCKED>
```

`n` starts at 1 in each phase and has no gaps, and the section has no other `###` heading. Compaction may shorten the text below a heading, but never removes, merges or rewords the heading. [Review entries](docs/reference/task-file.md#review-entries) has the details and the form of a limit record.

When a review workflow started your round, it writes these entries itself. Edit the task file only if the round's prompt says so.

## Documentation

The documentation for the reader lives in `docs/`, one page for each question, and `README.md` stays a short entry that links to every page. Other tools read the folder, so each page keeps this form:

- A frontmatter with only `title` and `description`, one sentence. No heading of the first level: sections start at `##`, and no two headings of a page have the same text.
- The first paragraph answers the page's question. The exact details come after it.
- Plain Markdown that GitHub renders: no MDX, no HTML, no alert or `:::` blocks, and only inline links.
- A link to another page is relative and ends in `.md`, with an anchor when it needs one. A link to anything outside `docs/` is an absolute URL.
- A condition, a limit or a warning has one home, and every other page links to it.

Check the pages and their links with `node --test test/docs.test.mjs`.

## Tests

- Run `npm run test:unit` while editing for fast feedback on in-memory behavior (`test/unit/*.test.mjs`).
- For changes touching Git, files, processes, or workflow I/O, also run the affected integration test files under `test/*.test.mjs` (or `npm run test:integration`).
- Run `npm test` before handing back each implementation or correction round. It executes the disjoint union of unit and integration tests once.
