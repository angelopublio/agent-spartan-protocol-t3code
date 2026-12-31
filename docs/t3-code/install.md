---
title: Install and update
description: How to install the workflows on your machine and how to update them.
---

Prepare T3 Code, copy the folder `src` of [the repository](https://github.com/angelopublio/agent-spartan-protocol-t3code) to T3 Code's workflow folder, and register your account profiles. To update, make the copy again. You do this once for each machine. What each code repository needs is in [Configure a project](configure-a-project.md).

## Prerequisites

- macOS. On other systems there is no desktop notification.
- T3 Code 0.1.18, with Workflows on (Settings, Labs).
- **"Continue threads after restarts" off** in T3 Code (Settings, Maintenance), for all projects and for each one. It is on until you turn it off. With it on, T3 Code resumes an agent by itself after a crash, while the run has ended and you go on with the task, and two agents could change the same files. The run [checks this setting](#the-restart-setting) and does not start an agent while it is on.
- The active hosts for the workflow you run signed in to T3 Code with the Spartan skill available, and with Auto available where the [pairings table](configure-a-project.md#supported-agent-host-pairings) uses `auto`. Unused hosts need no login. With `Implementation start: automatic`, a plan review run needs the hosts of both workflows from the start.
  - For Antigravity, make the Spartan skill available once (in `~/.gemini/config/skills` or configured via `skills.json`). The workflow does not scan skill directories at launch; the reviewer and closing briefs invoke the skill, while the briefs of a first implementation and of a correction do not use a skill command.

## Install the workflows

1. Copy the code to T3 Code's workflow folder, from the top of the repository. Importing `./spartan-t3code/main.mjs` registers both `spartan-plan-review` and `spartan-implementation-review`:

   ```sh
   mkdir -p ~/.t3/workflows
   cp -R src ~/.t3/workflows/spartan-t3code
   echo 'import "./spartan-t3code/main.mjs";' > ~/.t3/workflows/spartan-t3code.mjs
   ```

   Use a copy and not a link, so that a change to the repository never reaches a run that is going on.

2. Create `~/.spartan-account-profiles/profiles.json` with your profile aliases and provider instance IDs from T3 Code, as [Account profiles](account-profiles.md#the-registry) shows.

3. [Configure each project](configure-a-project.md) that will use the workflows.

## Update

Wait until no run is going on, remove the `spartan-t3code` folder and copy it again.

## The restart setting

The run looks at "Continue threads after restarts" when it starts. It stops with `settings` when the setting is on, for all projects or for any single one, and when it cannot be read safely. Turning the setting on while a run goes on is not noticed. A server that has just started may not have its record yet, and then the run looks again, up to five looks in all. If T3 Code goes down between two looks, the run stops with `interrupted`. A run that stops here has prepared nothing: it has not made the folder of the review copy or read the task, so its title is only `sp-0002`.

T3 Code 0.1.18 has no command that shows this setting. The workflow reads `userdata/settings.json` in T3 Code's data folder, `~/.t3` or the one in `T3CODE_HOME`. The server saves the setting there and reads it again at each start. A setting that was never changed is not in the file, and counts as on, which is the default. Beside it, `server-runtime.json` must name the server that runs the workflow. So the run also stops when T3 Code was started with `--base-dir`, or when it has an administrator's policy, which can replace the setting.
