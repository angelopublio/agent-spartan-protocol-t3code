# Repository Instructions

This repository connects the [Agent Spartan Protocol](https://github.com/angelopublio/agent-spartan-protocol) to [T3 Code](https://github.com/pingdotgg/t3code). The protocol itself lives in its own repository.

## Language

- Write all repository content in English: documentation, code, comments, tests, examples, commit messages, issues, and pull requests.
- Conversation with the repository owner may occur in Portuguese, but persisted repository content remains English.

## Rules

- Keep machine paths, account details, credentials, and task content out of this repository. It is public.
- Commit, push, open a pull request, or merge only when the human asks for it.
- Create and edit files with the host's file-editing tool, not with shell commands.
- Read files with the host's file-reading tool when it has one, not with shell commands.

## Agent hosts

| Binding | Host | Client context | Model | Effort |
| --- | --- | --- | --- | --- |
| planner | Claude Code | personal | claude-opus-5-6 | high |
| reviewer.plan | Codex | personal | gpt-6.3-astra | medium |
| arbiter.plan | Antigravity | personal | gemini-4-neon | high |
| implementer | Claude Code | personal | claude-opus-5-6 | high |
| reviewer.implementation | Codex | personal | gpt-6.3-astra | medium |

`personal` is an alias for a sign-in prepared outside this repository. It is not an account or a credential.

No arbiter is bound for the implementation. When the implementation reaches its review limit with changes still requested, stop for the human.

## Spartan tasks

Storage: external
Review cycles: 3

Task files are written in English and live outside this repository, in the folder set by the local Git setting `spartan.opsRoot`. If it is not set, stop and ask the human.
