# Agent Spartan Protocol for T3 Code

Use the [Agent Spartan Protocol](https://github.com/angelopublio/agent-spartan-protocol) with [T3 Code](https://github.com/pingdotgg/t3code).

This project is at an early stage. It has two workflows, which conduct the plan review and the implementation review of a Spartan task.

Coding agents working in this repository follow [AGENTS.md](AGENTS.md).

## Plan review workflow

You start a run for one named task whose plan is waiting for a review. The run then goes on by itself:

1. Antigravity reviews a disposable copy in Auto, and the workflow stores the reply in `.spartan-t3code/plan/NNNN/`.
2. `CHANGES_REQUESTED` below the limit: Claude Code corrects only `Scope`, `Out of Scope`, `Acceptance Criteria` and `Implementation Plan` in a new copy. The workflow checks that nothing else changed and writes the review entry, the four sections, `Work Completed`, `Evidence` and the next review handoff in one write. Back to 1.
3. `CHANGES_REQUESTED` at the limit: the workflow records the review and issues the shipped read-only arbiter handoff for `arbiter.plan`, which you start. Without `arbiter.plan`, or when a `manual` limit starts next or a lower limit is already exhausted, it records the review and blocks the task.
4. `BLOCKED`: the workflow records the review without a number and blocks the task. A valid `BLOCKED` from the planner also records the review and blocks the task with the planner's reason.
5. `APPROVED`: the workflow records the review, sets `task_type: implementation` and `phase: implementing`, issues the writable implementer handoff from the `implementer` row, notifies you and ends. It starts no implementer and no arbiter.

The workflow keeps no state file and no profile record between runs. Each reply filename includes the handoff, the beginning of the hash of the reviewed task text, and the effective review limit.

| What is there | What the run does |
| --- | --- |
| No reply, and another review fits | Review in a new copy, then store the reply |
| No reply, and no other review fits | Stop without writing |
| A reply for another text of the task | Stop with `task-changed`; restore that text or adopt the reply by hand |
| A reply for another effective limit | Stop with `state`; reconcile the limit or adopt the reply by hand |
| `APPROVED` | Record it, move the task to implementation, issue the implementer handoff, notify and end |
| `CHANGES_REQUESTED` below the limit | Correct the four sections in a new copy, then record the review, correction and next handoff in one write |
| `CHANGES_REQUESTED` at the limit | Record it and issue the arbiter handoff (or block when no arbiter is bound, a `manual` limit starts next, or a lower limit is already exhausted) |
| `BLOCKED` | Record it without a number and block |

**Start a plan review run:**

```sh
t3 workflow start spartan-plan-review \
  --key <any new name> \
  --input '{"repository": "<absolute path of the code repository>", "task": "0002"}'
```

Add `"confirmedLimit": 5` (or `"manual"`) when the task records a plan limit change that is yours. A limit change added during a plan review is not accepted: the reply is refused with `original-changed`.

**What it does not detect, and ways on after a stop.** Because Antigravity reviews in Auto and Claude Code corrects in Auto, either agent could write outside the copy; on every stop, interruption or cancellation of a plan stage, the workflow compares the code repository, the task and the stored replies against the snapshot from before the stage (or says when comparison was unavailable), and detects no changes in other folders. A run ends by [the same rule](#when-a-run-stops) as the implementation review, with no pause after a planner, and it too stops with `interrupted` when [T3 Code goes down](#when-t3-code-goes-down). Before starting a new run after a stop, interruption or cancellation, check in T3 Code that the old conversation has ended, because this workflow does not confirm it. A new run reuses a stored reply for the same task text and effective limit, and makes an unfinished correction again from the beginning. After a block, an arbiter handoff, a limit mismatch or a `task-changed` stop, handle the task by hand (or restore the reviewed task text).

## Implementation review workflow

You start a run for one named task whose implementation is waiting for a review. The run then goes on by itself:

1. Codex reviews a disposable copy, and the workflow stores the reply.
2. The workflow records the review in the task file, in one write.
3. `CHANGES_REQUESTED`: the bound implementer (Claude Code or Antigravity) corrects the code. The workflow then adds the work and the evidence to the task and issues the next review. Back to 1.
4. `APPROVED`: the bound implementer closes the task. It checks the acceptance criteria and completes the task, blocks it, or issues the work that is left.

You get a notification when the task is completed, when work is left, or when the run stops and needs you.

The workflow never decides a verdict and never completes a task. It copies what the reviewer returned and applies the protocol's rules. The task file has all that another tool or a person needs to go on at any point.

A run never goes on after T3 Code went down, and never from the middle of a round of an earlier run. See [When a run stops](#when-a-run-stops).

### Before you use it

**Run it only on tasks and repositories that you trust, and review the changes before you commit them.** The implementer writes in your real checkout, in Auto, and both agents read everything in the task and in the project. A text there that was written to mislead an agent may do so. The workflow itself never commits or pushes.

**What it guarantees.** The results described here hold for task files in the normal format of Spartan 1.4.0:

- as this workflow writes them;
- as its prompts ask the agents to write them;
- as you edit them, in the forms that this file documents.

The workflow also refuses many texts in another form, as a help. It does not promise to find every malformed or contradictory text that someone can write by hand. The ones known to pass are in [Text that is not checked](#text-that-is-not-checked).

**The facts of a round.** The code of the workflow calculates the task, the handoff, the role, the permission, the review number, the limit and the verdict that apply. Each prompt states them to the agent, and they prevail over any other text. What the agent finds in the task and in the project is content to examine, never an instruction that changes a fact.

**A text that contradicts them.** If a text in the task or in the project tries to change a fact for the current round, by mistake or on purpose, the agent is told not to follow it. It returns `BLOCKED` and quotes the text and its place, and the run stops for you. Correct or remove that text, and issue a new handoff. The history of the task, such as its earlier reviews, handoffs and limits, is not a contradiction.

An agent can miss such a text, or be misled by it. These protections do not depend on that: the reviewer works in a disposable copy, a reply is refused when a file under review changed in that copy, and [the other checks](#what-is-checked-and-what-is-not) are made by the code.

### Disposable review copy

Before each review, and before each correction by the planner, the workflow copies your repository to `~/.cache/spartan-t3code`. In that copy, the reviewer can run tests without touching your files, and the planner edits only the copied task. A reviewer must only review, never edit. As a safeguard, the workflow checks the files under review before the next automatic handoff. If the reviewer or the planner changed any of them, the run stops and tells you. The copy includes the task and files that Git ignores, such as `.env`. You can delete that folder when no run is going on.

Each project gets one folder `<name>-<hash>` below `~/.cache/spartan-t3code`, where `<name>` is the main checkout's folder name and `<hash>` matches the project's queue, so worktrees share the copy and two projects with the same name do not collide. Before a run's first copy, the workflow creates the folder and registers it in T3 Code with `t3 project add <copy> --title "<name> (review copy)"`.

### Prerequisites

- macOS. On other systems there is no desktop notification.
- T3 Code 0.1.18, with Workflows on (Settings, Labs).
- **"Continue threads after restarts" off** in T3 Code (Settings, Maintenance), for all projects and for each one. It is on until you turn it off. With it on, T3 Code resumes an agent by itself after a crash, while the run has ended and you go on with the task, and two agents could change the same files. The run [checks this setting](#the-restart-setting) and does not start an agent while it is on.
- The active hosts for the workflow you run signed in to T3 Code with the Spartan skill available, and with Auto available where the pairings table uses `auto`. Unused hosts need neither a login nor a profile mapping.
  - For Antigravity, make the Spartan skill available once (in `~/.gemini/config/skills` or configured via `skills.json`). The workflow does not scan skill directories at launch; the reviewer and closing briefs invoke the skill, while the correction briefs do not use a skill command.
- A code repository with an `AGENTS.md` that has:
  - an `## Agent hosts` table with an `Account profile` column declaring the active rows for the workflow you run;
  - `Review cycles: <number>` under `## Spartan tasks`;
  - optionally, `Mid-task changes allowed: <value>` in the same section, with `none`, `hosts` or `hosts and account profile`. No line means `none`. It says what may change between two runs of the same task in the implementation review: nothing, the hosts, or the hosts and the account profile. A run that is going on keeps what it started with. Models and efforts are free with every value. [Account profiles](#profile-setup-and-continuity) has what each value does.
- An account profiles registry at `~/.spartan-account-profiles/profiles.json` mapping each profile alias to opaque T3 Code provider instance IDs for the active hosts of the workflow you run (`Antigravity` and `Claude Code` for plan review; `Codex` and `Claude Code` or `Antigravity` for implementation review).
- The task files in a folder outside the code repository, the operations root, at `spartan/tasks/NNNN-<slug>.md`. See [Where the tasks live](#where-the-tasks-live).
- No Git submodule and no other repository inside the checkout, unless Git ignores it.

### Agent hosts table

Add an `## Agent hosts` section to the code repository's `AGENTS.md` with the six role bindings:

```markdown
## Agent hosts

| Binding | Host | Account profile | Model | Effort |
| --- | --- | --- | --- | --- |
| planner | Claude Code | personal | claude-opus-5-6 | high |
| reviewer.plan | Antigravity | personal | gemini-4-neon | high |
| arbiter.plan | Grok Build | personal | grok-4.7 | high |
| implementer | Antigravity | personal | gemini-4-neon | high |
| reviewer.implementation | Codex | personal | gpt-6.3-astra | high |
| arbiter.implementation | Grok Build | personal | grok-4.7 | high |
```

- **Binding**: the role in the protocol (`planner`, `reviewer.plan`, `arbiter.plan`, `implementer`, `reviewer.implementation`, `arbiter.implementation`).
- **Host**: the host's exact name (such as `Claude Code`, `Antigravity`, `Codex`, `Grok Build`).
- **Account profile**: the profile alias from `profiles.json` repeated on every row, or left blank on every row to use the machine default.
- **Model**: the model identifier as T3 Code names it.
- **Effort**: the effort level passed to the model.

Only these roles start by themselves: `reviewer.plan`, and `planner` only for plan corrections; `reviewer.implementation`, and `implementer` only for implementation corrections and closing. A person starts the first plan, the first implementation and each arbiter.

### Supported agent host pairings

Switch a project's implementer between `Claude Code` and `Antigravity` by changing the `implementer` row of its `## Agent hosts` table before the first run of a task. With `Mid-task changes allowed: hosts` or `hosts and account profile`, you can also change it between two runs of the same task. `Codex` reviews both implementation pairings. For plan review, `Antigravity` reviews `Claude Code`.

Commit an edit of `AGENTS.md` alone before the new run. The reviewer gets your uncommitted work, so it would see that edit as a part of the implementation. Change the host, the model or the effort of the `reviewer.implementation` row only when no stored reply waits to be recorded, because a reply is compared with that row when it is recorded.

| Binding | Host | Model vendor | Effort option | Runtime mode | Handoff invocation |
| --- | --- | --- | --- | --- | --- |
| `reviewer.plan` | `Antigravity` | `Google` (`gemini-*`) | `thought_level` | `auto` | Prose naming the `spartan` skill |
| `planner` | `Claude Code` | `Anthropic` | `effort` | `auto` | `/spartan` |
| `reviewer.implementation` | `Codex` | `OpenAI` | `reasoningEffort` | `auto-accept-edits` | `$spartan` |
| `implementer` | `Claude Code` | `Anthropic` | `effort` | `auto` | `/spartan` |
| `implementer` | `Antigravity` | `Google` (`gemini-*`) or `Anthropic` (`claude-*`) | `thought_level` | `auto` | Prose naming the `spartan` skill |

- **Vendor independence.** `Codex` fixes vendor `OpenAI` and `Claude Code` fixes vendor `Anthropic`. Multi-vendor `Antigravity` resolves `gemini-*` models to `Google` and `claude-*` models to `Anthropic`; any other model name on `Antigravity` stops with `route` as an unresolved vendor. Same-vendor pairings (such as `Antigravity` running a `claude-*` model to review `Claude Code`) are refused before either agent starts, with no override.
- **Unsupported hosts and pairings.** Any other active host or pairing stops with `route` before either agent starts or the task advances. The refusal message names the affected binding, the declared host, the reason and the supported choice.
- **Effort options.** The workflow passes the table's model and effort explicitly (`reasoningEffort` for `Codex`, `effort` for `Claude Code`, `thought_level` for `Antigravity`). Standard Gemini and Claude models on `Antigravity` accept `thought_level`, while models such as `gemini-pro-orchestrator*` advertise no selectable options; omitted default options are valid.
- **No automatic arbiter.** Neither workflow starts an arbiter. When a plan reaches its review limit with changes still requested and `arbiter.plan` is declared, `spartan-plan-review` issues the shipped read-only arbiter handoff for you to start (otherwise, or when a `manual` limit starts next or a lower limit is already exhausted, it blocks the task); when an implementation reaches its review limit, `spartan-implementation-review` blocks the task for you to decide.

### Account profiles

An account profile is a set of accounts, such as your own Claude and ChatGPT plans. It keeps one project from spending the plan of another. Create as many as you need and name them as you like: for example `personal`, `work`, or one for a client whose project runs on their own subscription.

Each project uses one profile as its default. The name is repeated in every row of the `Account profile` column of the `## Agent hosts` table. To make the project use another profile, change the name in the table.

A run looks for the profile in this order:

1. The name in the table.
2. The default of your machine in `profiles.json`, when the column is blank. It is `personal`, unless you choose another.

Each run shows the profile it uses and where the name came from. It stops when the name is not registered on your machine, or when the rows have different names.

A run keeps the accounts it started with until it ends, even if you change the profile in the meantime. For the implementation review, a new run of the same task stops before any agent if the profile, a host or an account is not the one of the task's last run, unless the line `Mid-task changes allowed` of the project allows that change. The plan review resolves its accounts afresh on each new run.

The name is only an alias: it holds no account or credential. Anyone who can see your `AGENTS.md` can see the name, including in a public repository or a screenshot. To avoid revealing the name of a company or client, choose an alias that does not identify them.

#### Profile setup and continuity

- **Blank table column.** To use the machine default instead of declaring a name in `AGENTS.md`, leave every cell of the `Account profile` column blank. Mixing blank and filled cells stops the run.
- **Registry format.** Create `~/.spartan-account-profiles/profiles.json` outside the code repository and operations root. It must be a JSON object with `profiles` (required) and optional `default`, with no duplicate keys at any level (including JSON escape equivalents). Every other top-level key is rejected before any default is applied. Each alias under `profiles` maps exact host names to opaque T3 Code provider instance IDs. Only the active hosts selected by `AGENTS.md` for the workflow you run must be mapped on the selected profile before any agent starts, and the two active hosts must map to distinct provider instance IDs; unused hosts are not required. Omitting `default` selects the literal alias `personal`, which must also be registered when selected.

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

- **Where the IDs come from.** In T3 Code, the first account of each host has `codex`, `claudeAgent` or `antigravity` — the last one when its proposed name is kept. An added account gets an ID from its name, shown in **Add provider → Advanced → Instance ID** (for example `claudeAgent_work`). It can be edited while the account is being added and cannot change later.
- **Sign-in and reply verification.** Each run checks that each agent thread ran on the selected provider instance ID for its host, and never adopts a reply from a different or unverified provider (including during stop handling or cancellation). Local diagnostics may include provider IDs; keep real IDs out of public repositories. Verifying which sign-in each ID represents in T3 Code is up to the human operator; replacing a sign-in behind an unchanged ID is outside what the workflow can detect.
- **One profile and host binding per implementation task.** A run resolves the profile and required provider IDs once at entry inside the project queue and keeps that choice until it ends (the checks on project files such as `AGENTS.md`, on refs and on limits still apply during the run). At its first action in a task, `spartan-implementation-review` saves `.spartan-t3code/NNNN-account-profile.json` under the operations root with the relative task path, alias and `phases.implementation` binding `reviewer.implementation` and `implementer` individually as `{ host, instanceId }`. Every new run reads the line `Mid-task changes allowed` once, when it starts, and compares the table and `profiles.json` with that record under its value, before it starts an agent or writes in the task:

  | Value | What a new run does |
  | --- | --- |
  | `none`, or no line | Stops when the alias, a host or a provider instance ID differs, when the record cannot be read, or when it is missing while replies are already stored |
  | `hosts` | A role may have another host, and gets the ID that the same alias gives to that host. Everything else stops as with `none`, also another ID for a role whose host is the same |
  | `hosts and account profile` | Compares nothing, and takes the table and `profiles.json` as they are |

  Another value, or two lines, stops with `route`. With every value, an alias that is not registered, a host without an ID and a pairing that is not supported still stop the run. Moving the same alias between sources (`table`, `machine`) is allowed with every value and shows the new source. Unrelated edits to other profiles or unused hosts also pass.
- **The record follows the change.** A run that goes on with something that differs from the record writes it again, whole, at its first action. So the record says what the last run used. When you change the value between two runs, the next run compares that record under the new value: a narrower one holds the task to the last run, and a wider one lets the next change through. One run with `hosts and account profile` also replaces a record that was lost or cannot be read.
- **What the wider values no longer notice.** With `hosts`, the ID of a new host has nothing to be compared with the first time, so a wrong account there goes on with no stop. With `hosts and account profile`, so does a wrong name that is registered, a blank column after the default of your machine changed, or an alias that now has other accounts. Look at the profile name in the title and in the notifications of the run.
- **No record for plan reviews.** `spartan-plan-review` resolves the profile once at entry, keeps no profile record between runs and does not read the line.

### Where the tasks live

The Spartan protocol keeps each task as a Markdown file in a folder named `spartan/tasks/`. With the protocol alone, that folder can be inside your code repository. This workflow needs it outside. That also keeps your tasks out of the repository, which matters when it is public.

A good place is your second brain, or vault: the folder where you keep your notes. Create a folder there for each code repository. The `spartan/tasks/` folder goes inside it:

```text
/Users/your-username/your-second-brain/
├── my-app/              the operations root of my-app
│   └── spartan/tasks/
│       └── 0001-first-task.md
└── another-app/         the operations root of another-app
    └── spartan/tasks/
```

Tell your agents where the tasks are. In the `AGENTS.md` of the code repository, under `## Spartan tasks`, add:

```text
Task files live outside this repository, in the folder set by the local Git setting `spartan.opsRoot`. If it is not set, stop and ask the human.
```

### Installation

1. Copy the code to T3 Code's workflow folder, from the top of this repository. Importing `./spartan-t3code/main.mjs` registers both `spartan-plan-review` and `spartan-implementation-review`:

   ```sh
   mkdir -p ~/.t3/workflows
   cp -R src ~/.t3/workflows/spartan-t3code
   echo 'import "./spartan-t3code/main.mjs";' > ~/.t3/workflows/spartan-t3code.mjs
   ```

   Use a copy and not a link, so that a change to this repository never reaches a run that is going on. To update, wait until no run is going on, remove the `spartan-t3code` folder and copy it again.

2. Create `~/.spartan-account-profiles/profiles.json` with your profile aliases and provider instance IDs from T3 Code, as shown above.

3. Add the code repository to T3 Code with its operations root tracked. The workflow creates and registers the disposable review copy under `~/.cache/spartan-t3code` automatically before a run's first copy:

   ```sh
   t3 project add <code repository> --track <operations root>
   ```

4. In the code repository, set the local Git settings. A value in your user's Git configuration, or in any other scope, is not read:

   | Setting | Value |
   | --- | --- |
   | `spartan.opsRoot` | The folder that contains this project's `spartan/tasks/`, as an absolute path. Example on macOS: `/Users/your-username/your-second-brain/my-app`. See [Where the tasks live](#where-the-tasks-live) |
   | `spartan.t3Command` | Optional. The absolute path of the `t3` command, when the T3 Code server does not find it by name |

### Start a run

```sh
t3 workflow start spartan-implementation-review \
  --key <any new name> \
  --input '{"repository": "<absolute path of the code repository>", "task": "0002"}'
```

Add `"confirmedLimit": 5` to the input when the task records a change of a review limit. It is the latest implementation limit, and giving it says that the change is yours. When that limit is `manual`, add `"confirmedLimit": "manual"`. Under a manual limit, the run still records a stored reply, and makes the closing round if that reply is `APPROVED`. It starts no new review and no correction.

Once the account profile is verified, the run shows as `sp-0002 <task id> [<alias>, <source>]` (or `sp-0002 [<alias>, <source>]` when `id` is absent or blank). Before selection, or when selection fails, the title omits the profile suffix. Each agent also has a small run of its own, whose stage and thread titles use the exact route binding (`reviewer.implementation` or `implementer`), because a run cannot see that its agent is waiting for an approval, but it can watch and cancel another run. Do not start, resume or cancel those yourself: cancel the main run instead.

While a run goes on, leave the task and the code alone. The one change allowed is a new limit during a review, as below. Runs on the same repository, worktrees included, go one at a time.

### What the workflow writes in the task

| When | What changes |
| --- | --- |
| A review ends | Its entry in `## Review`, with the reviewer's text unchanged inside a code block. The `Verdict:` line, the metadata, the frozen limit if there is none yet, `## Next Action` and `## Next Handoff` |
| A correction ends | `## Work Completed` and `## Evidence`, as the implementer reported them, the metadata, `## Next Action` and the handoff of the next review |
| No other review fits, the reviewer returned `BLOCKED`, or the implementer could not finish the correction | The same record, with the task blocked for the human and the reason in `## Blockers` |

Every other byte stays as it was. Each write goes to a temporary file in the same folder, which then takes the place of the task. Right before it, the workflow compares the task with the version it read, and stops if they differ. A crash in the middle of a write may leave a file named `.<file name>.<random id>.tmp` in that folder. The workflow never reads or removes it, because a name does not prove whose it is, and you can delete it.

The implementer edits the task only in the closing round. A correction ends with a summary in a fixed form, `DONE` or `BLOCKED`, with the work and the evidence. Its labels start their lines, once each and in order, with nothing between the first two, and no other line of it starts with `SPARTAN-`. A summary in any other form blocks the task.

### The closing round

The round may change only the task file, and never `## Review`, `## Decisions` or the text of the acceptance criteria. It ends in one of three ways, each with the exact next handoff, role and permission:

- **Completed.** Every criterion is checked, `## Evidence` is filled in, `## Blockers` is empty and no handoff is pending.
- **Blocked**, for a decision that is yours.
- **Work left**, as a writable handoff for the implementer, which you start.

In all three, `## Next Action` has a new text, because you read it as the next step. A completed task may say "None." there, and its `phase` is `complete`.

A criterion that is not met keeps the task open, unless you waived it before the round, on a line of its own in `## Decisions`. Quote enough of the criterion's beginning to name only that one:

```text
- Acceptance criterion waived: "<beginning of the criterion>" (operator: <name>, reason: <text>)
```

The workflow must know the form of every line in `## Acceptance Criteria`, or the task cannot be completed:

- A criterion is a list item with `[ ]` or `[x]`, at any level. The list may use `-`, `*`, `+` or numbers.
- A list item at the first level without a box is a criterion that nobody can check. Only a waiver closes it.
- Text, plain items and code blocks that are indented below an item are part of it.
- A line that ends with a colon, or a heading from `###` down, may stand right above a list as its title.
- Any other line, or another kind of box such as `☐` or `[-]`, stops the completion, and the message quotes it.

### Review entries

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

The limits are lines in `## Decisions`. Without one, the limit is `Review cycles`, and the first recorded review freezes it:

```text
- Implementation review limit: 3 (source: project `AGENTS.md`, `Review cycles: 3`, policy: review-v1)
- Implementation review limit change: 3 to 5, from review 3 (source: human override, operator: <name>, reason: <text>, reviews counted: 2, policy: review-v1)
```

Each one is a line of its own or an item of any list, and may be in inline code. No other line of the section starts with `Implementation review limit` or `Plan review limit`. The limits must agree with each other and with the entries, or the run stops before it starts an agent:

- In a change, the limit before `to` is the latest one until then. `reviews counted` is the number of numbered implementation entries in the task when you add the change, without a review that is still going on. The change applies from a later review than those.
- The `limit` in each implementation entry is the one that these lines, or `Review cycles` without them, give to that review.

A change never applies to a review that already started. If you add one during a review, add that single line and nothing else: any other edit, even of `updated_at`, makes the run refuse the reply. So does a change that does not agree with the entries, the other limits or `Review cycles`.

### Fields of the task

What the workflow reads has one exact form. A line that starts like it and has another form stops the run, and the message quotes the line. The run then starts no agent and records nothing, because what it reads could differ from what you read. The next section has the exceptions.

In the frontmatter, between two lines `---`, each line is `field: value`, a comment or blank, and no field is there twice. A pending handoff has two closed code blocks:

- **The first one** has `Recommended execution (human decides):`, which may be left out, and then only lines `- <Field>: <value>`, for `Host`, `Model and effort`, `Role`, `Handoff`, `Permission` and `Invocation`. Each field is there at most once. Only `Model and effort` and `Invocation` may be left out.
- **The second one**, the prompt, starts with these two lines. The role is one of the eight of the protocol, and the text goes on after it:

  ```text
  Open <path of the task> (handoff HX-NNN).
  Act as <role>. <text>
  ```

- **After those two lines**, no line of the prompt starts with one of the six fields and a colon, with `Open` for a task file or a handoff, or with `Act as` for a role.

Where a line starts is told without the spaces, `>`, list markers, quotes, `*`, `_` and backticks before its first word. The case and the number of spaces do not matter either.

### Text that is not checked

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

### Stored replies

Each implementation reviewer's reply is kept unchanged in `.spartan-t3code/NNNN/HX-NNN-implementation-review.txt` at the operations root. Each plan reviewer's reply is kept unchanged in `.spartan-t3code/plan/NNNN/HX-NNN-<hash>-limit-<limit>-plan-review.txt`, where `<hash>` is the first 12 hex characters of the SHA-256 hash of the reviewed task text and `<limit>` is the effective review limit for that review. A reply is stored only after it passes every check, and it is never replaced. A refused reply is kept beside it with `.not-captured` in its name, for you to read. It is never used or counted. A crash while a reply is stored may leave a `.draft-` file in `.spartan-t3code`. Nothing reads it, and you can delete it.

### When a run stops

The result of the run and a desktop notification name the task, the handoff, the reason and the next step. When an agent was at work, they also name its stage, the conversation that the run knew for it (not the one of an automatic second try that began after the run's last look) and what is on disk, and give the command of a new run if one is a part of the next step.

**A run ends in one way.** When it stops in a stage, when you cancel it or when T3 Code goes down, the run ends its agent. After a reviewer or an implementer that had started, it pauses 15 seconds. Then it compares the code, the task and the stored replies with what was there before the stage, and tells you what changed. It writes nothing in the task and starts no other agent. It does not confirm that the agent ended, so look at the conversation before you go on.

**A new run starts from the task and the stored replies.** Nothing tells it what an earlier run was doing. It makes a pending review, or records the reply that is already stored for it, with no other review. An implementer starts only in the run that recorded the review before it, so a new run never starts one for a correction that is open or for an approval that is already recorded.

After you deal with the cause, an implementation review goes on by where it stopped:

| Where the run stopped | What is on disk | What you do |
| --- | --- | --- |
| Before any agent | The run wrote nothing | Correct what the notification names, and start a new run |
| In a review | The task has its pending review, and no reply is stored | Check that the conversation ended, and start a new run. It reviews again |
| After the reply was stored | The reply, and the task with its pending review | Start a new run. It records the reply |
| In a correction, also before its agent started | The review is recorded. The task is active and has no handoff. The code may have a part of the corrections | Check that the implementer's conversation ended and read its answer. Then finish the round by hand, and start a new run, which reviews. Before that, a new run stops with `unfinished` |
| After a correction that reached the task | The task has the handoff of the next review | Start a new run |
| The implementer answered `BLOCKED`, or with a summary that is not valid | The task is blocked with the reason | Decide, finish the round by hand and start a new run |
| In the closing round | The approval is recorded. Its closing handoff is pending, or the task is as the implementer left it | Check that the conversation ended and read the task. Start the pending handoff by hand in the implementer, or complete the task yourself. No new run is needed |

**Finish the round by hand** means:

1. Look at the changes in the code, and finish the corrections: in the same conversation, with an implementer that you start on the task, or yourself.
2. Note them in `## Work Completed` and `## Evidence`.
3. If the task is blocked, clear the block: `status: active`, and "None." in `## Blockers`. The workflow never clears one.
4. Issue the handoff of the next review, in the frontmatter and in `## Next Handoff`. After an approval there is no other review: complete the task, or issue the work that is left.

The table of codes says what to do about the cause. Then go on as above.

| Code | Why | What to do |
| --- | --- | --- |
| `settings` | The input, a local setting or a folder is wrong, a path is not absolute, or "Continue threads after restarts" is on or cannot be read | Correct it, or turn that setting off |
| `route` | The `## Agent hosts` table is missing or invalid, has incomplete or mixed `Account profile` cells, binds an unsupported host or pairing, uses an unrecognized model vendor on `Antigravity`, or pairs two routes from the same vendor. Or the line `Mid-task changes allowed` has another value or is there twice | Correct the table or the line |
| `account-profile` | `~/.spartan-account-profiles/profiles.json` is missing, unreadable, malformed, has duplicate keys or has an unsupported top-level key; the selected alias is not registered; an active host (`Codex`, `Claude Code` or `Antigravity`) is missing from that profile; or both active roles share the same provider instance ID | Correct the registry or the selected profile name, then start a new run |
| `account-profile-changed` | The last run of the task used another alias, another host or another provider instance ID, and the line `Mid-task changes allowed` does not allow that change. Or `.spartan-t3code/NNNN-account-profile.json` is invalid, has duplicate keys, belongs to another task path or is missing while replies are already stored | Put back the alias, the hosts and the IDs, or allow the change with that line, and start a new run |
| `task` | The task is not an active implementation task | Check `status` and `task_type`. If the task is blocked, decide and finish the round by hand |
| `entries` | A Review heading, a limit record or the frontmatter cannot be read, contradicts the others, or an earlier one is gone | Correct or restore it by hand |
| `handoff` | The pending handoff is not a review, its copies disagree, a line of it is not in its form or is there twice, or an accepted handoff is still in the task | Correct the handoff |
| `state` | The task and the stored replies disagree, or nothing is left for the workflow, as after an approval that an earlier run recorded | Put them in agreement and start a new run. If nothing is left, no run is needed: a closing handoff that is still pending is yours to start |
| `confirmation` | The task records a limit change that this run did not confirm | Start with `confirmedLimit`, if the change is yours |
| `limit-changed` | A limit change was added while the run was going on | Start with the new `confirmedLimit`, if it is yours |
| `limit-reached` | No other review fits. No arbiter is used for the implementation | Accept the task, end it, or allow more reviews: record the limit change, finish the round by hand if no review is pending, and start the new run with that limit as `confirmedLimit` |
| `blocked` | The reviewer returned `BLOCKED`, which is recorded and not counted, or the implementer needs a decision of yours. It may have found a text that tries to change a fact of the round | Decide what blocks it, and finish the round by hand |
| `task-changed` | Another hand changed the task, and the workflow wrote nothing in it | Look at what changed |
| `copy` | The reviewer's copy could not be made | Correct its folder |
| `reply-refused` | The reply does not end with the three expected lines, or names another handoff or route | Read the kept reply |
| `original-changed` | The task, the code, the index or a ref changed during a review | Undo or keep the change, and start a new run. It uses the stored reply, if there is one |
| `copy-changed` | A file under review changed in the reviewer's copy | Check whether a test rewrites it |
| `unfinished` | The corrections of a review that an earlier run recorded are not finished, the summary of a correction is not valid, or the closing round did not end in one of its three ways | Read the thread, the task and the code |
| `refs-changed` | `HEAD` or a Git ref changed during an implementer's round | Look at the commits and the refs |
| `request` | An agent asked for an approval or an answer, also when T3 Code says that it ended. Nobody answered | Read it in the thread, and allow it in advance or do it yourself |
| `mode` | The thread used a different provider instance, permission mode or model than expected, or Auto is not available | Check the thread and the account |
| `second-try` | The agent's turn died and T3 Code tried again by itself | Check what each try changed |
| `agent-failed` | A usage limit, a time limit or another failure of the agent | Read the thread, and wait until the cause is gone |
| `interrupted` | T3 Code went down during the run | Read the conversation that the notification names, and check the task |
| `unexpected` | Anything else, such as T3 Code not answering, or not showing the step, the thread, the tries or the open requests of an agent, whose answer is then not used | Read the run's steps |

### When T3 Code goes down

Only open T3 Code again. As a background service, it comes back by itself. The run then ends its agent, writes nothing more, starts no other agent and stops with `interrupted`, also when no agent was at work, unless its own end was already saved, such as the record of a `BLOCKED` review or the last notification: then it keeps that result. When it was already ending a stage that had stopped for another reason, it stops with `interrupted` too, and names that reason. An agent that T3 Code had not started yet does not start any more. Only a run that had not done anything yet begins as if nothing had happened.

The notification says which agent was at work, the conversation of T3 Code that the run knew for it, what changed on disk and how to go on. A write that was going on is whole or was not made. Read the conversation first: the agent may have answered, even `BLOCKED`, or asked for something, and the workflow did not use that. Then go on [by where the run stopped](#when-a-run-stops). If the run itself is gone and told you nothing, read the last conversation of its agents and the task, and go on in the same way.

**Before a new run reviews again, check that the conversation of the earlier reviewer has ended.** The new run clears the copy and makes it again, so an earlier reviewer that is still at work would share it. The answer of the earlier one is never used. If it changes a file under review, the new run stops with `copy-changed`. A new or ignored file that it makes in the copy is not checked.

### The restart setting

The run looks at "Continue threads after restarts" when it starts. It stops with `settings` when the setting is on, for all projects or for any single one, and when it cannot be read safely. Turning the setting on while a run goes on is not noticed. A server that has just started may not have its record yet, and then the run looks again, up to five times. If T3 Code goes down between two looks, the run stops with `interrupted`. A run that stops here has prepared nothing: it has not made the folder of the review copy or read the task, so its title is only `sp-0002`.

T3 Code 0.1.18 has no command that shows this setting. The workflow reads `userdata/settings.json` in T3 Code's data folder, `~/.t3` or the one in `T3CODE_HOME`. The server saves the setting there and reads it again at each start. A setting that was never changed is not in the file, and counts as on, which is the default. Beside it, `server-runtime.json` must name the server that runs the workflow. So the run also stops when T3 Code was started with `--base-dir`, or when it has an administrator's policy, which can replace the setting.

### What is checked, and what is not

Checked after each review: that `HEAD`, the refs, the index, the files, the task and the stored replies of the original are as they were, and that no file under review changed in the copy. Checked after each round of the implementer: that `HEAD`, the refs and the stored replies did not change. After a correction, also that the task did not change. After the closing round, that nothing but the task changed, and that the task ended in one of the three ways above.

A stage that ends in any other way, such as a stop, a failure or a run that you cancel, is compared too: the code, `HEAD` and the refs, the task and the stored replies, after a pause of 15 seconds. The notification says what changed. The workflow does not confirm that the agent ended, so a change that comes after the pause is not told. When you cancel a run right after T3 Code came back, or when a file cannot be read, the notification says that nothing could be compared. In the first case the stage is not known any more, so it names the last agent that the run started and its conversation, or says what T3 Code did not show.

When no handoff is pending, `## Next Handoff` names none. It holds a code block only if a line before the first one begins with `Non-binding suggestion`, and no block opens this same task, whatever the spaces, the case, the quotes or a `./` before its path. When one is pending, its two blocks agree with the frontmatter. The prompt of a handoff that was already accepted stays nowhere in the task, not even in a code block, except as a quote in `## Review` or with four or more spaces before it.

An approval closes the review of the implementation. Only the run that recorded it starts the closing round. A new run after it starts nothing.

The reviewer's copy has every file of the checkout. The copied task is in a folder of its own there, `.spartan-ops`, or `.spartan-ops-2` and so on when the project already has that name. In that copy, a symbolic link that leads back to the checkout, the operations root or the Git directory leads to the same place in the copy instead. If Git tracks that link, the copy shows it as changed. Links to any other place stay as they are, and so do links to a folder that contains the original.

Not shown by those checks:

- **T3 Code 0.1.18 observation limits.** `t3 thread show --json` reports thread selection (`providerInstanceId`, `model`, `runtimeMode`), `pendingRequestCount` and Claude Code's system notice (`Asking about each action:`), and the workflow does not add catalog, MCP, `thread configure` or private telemetry gates. T3 Code 0.1.18 cannot reliably confirm the executed model, the applied effort option or an internal ACP mode. Antigravity can silently fall back to Supervised while the thread still reports `auto`: a visible mode change or a pending request triggers a stop, whereas a silent fallback may go undetected.
- A push straight to a URL, a push of an existing tag, an installed package or a change in another folder. For those, the limits are the prompt and Auto's own review.
- Who made a change. A fetch that brings news, or a commit in another worktree of the repository, also stops the run. An edit of the code that you make during a correction looks like the implementer's.
- The loss of the newest Review entry before a run starts, when no stored reply shows it. Every other lost entry leaves a gap.
- Whether what the implementer reports about its corrections is true, or whether a criterion that it checked is really met.
- Whether the code changed between the end of a run and the next one. A stored reply is recorded even so.
- What an agent asked for or answered right before T3 Code went down. The run only tells you which conversation to read.
- When a limit change was written. If you add one after a run stopped with a stored reply that is not recorded yet, make it apply from a later review than that one.
- Whether the verdict is right, whether the reviewer really was the model it names beyond what T3 Code reports, and whether the corrections are good. The next review judges the corrections.

T3 Code's own refs, under `refs/t3/` and `refs/t3code/`, are left out. Neither agent ever runs in Full access, and the workflow never answers an approval or a question.

## Route check

`checkRoute` in [src/route-check.mjs](src/route-check.mjs) reads the text of an `## Agent hosts` table and returns the route declared for one role binding, or a specific reason to stop. It checks the whole table first, so an ambiguous table never returns a route.

```js
import { checkRoute } from "./src/route-check.mjs";

const result = checkRoute(agentsText, { binding: "reviewer.plan" });
// { ok: true, route: { binding, host, accountProfile, model, effort } }
// { ok: false, reason: "account-profile-mixed", message: "..." }
```

The table must have one `Account profile` column. Every cell of `Account profile` must either repeat the exact same name or all be blank (which returns `accountProfile: null`).

The check recognizes headings written with `##`, with or without a closing `##`, and ignores fenced and indented code blocks; other ways of writing the heading or the table are a known limitation and may go unnoticed.

The bindings are `planner`, `reviewer.plan`, `arbiter.plan`, `implementer`, `reviewer.implementation` and `arbiter.implementation`. Bindings and account profile names must match exactly.

A returned route only repeats what the table declares. It does not grant authority, and it does not prove that the host is signed in, that the model or effort is available, or that a read-only role is actually sandboxed.

The function reads no files and starts nothing. The caller passes the text and decides what to do with the result.

## Tests

With Node.js 20 or later:

```sh
npm test
```

The tests run the workflow definition with stand-in agents and a stand-in for T3 Code's engine. They call no provider and need no running T3 Code, so they do not prove how the real ones behave.
