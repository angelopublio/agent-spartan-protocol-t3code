# Agent Spartan Protocol for T3 Code

Use the [Agent Spartan Protocol](https://github.com/angelopublio/agent-spartan-protocol) with [T3 Code](https://github.com/pingdotgg/t3code).

This project is at an early stage. It has two workflows, which conduct the plan review and the implementation review of a Spartan task. One run can also go from the plan review to the end of the implementation review.

## Example

Start the review of the plan of task 0002:

```sh
t3 workflow start spartan-plan-review \
  --key <any new name> \
  --input '{"repository": "<absolute path of the code repository>", "task": "0002"}'
```

One agent reviews the plan in a disposable copy of your repository. When it asks for changes, another agent corrects the plan, and the review starts again. The run records each review in the task file. When the plan is approved, it notifies you and ends, or, if your project has `Implementation start: automatic`, it [goes on to the implementation](docs/t3-code/automatic-implementation.md) and notifies you only at the end of that. It also notifies you when it stops and needs you.

## Install and start

From the top of this repository:

```sh
mkdir -p ~/.t3/workflows
cp -R src ~/.t3/workflows/spartan-t3code
echo 'import "./spartan-t3code/main.mjs";' > ~/.t3/workflows/spartan-t3code.mjs
```

Before the first run:

1. Read [the two warnings](docs/t3-code/overview.md#before-you-use-it).
2. Check [the prerequisites of your machine](docs/t3-code/install.md#prerequisites).
3. Register your [account profiles](docs/t3-code/account-profiles.md#the-registry).
4. [Configure the code repository](docs/t3-code/configure-a-project.md).

## Documentation

Use the workflows:

- [Overview](docs/t3-code/overview.md): what they do, what they never do, and when they call you.
- [Install and update](docs/t3-code/install.md): what your machine needs.
- [Configure a project](docs/t3-code/configure-a-project.md): what a repository needs, and the agents that it can bind.
- [Account profiles](docs/t3-code/account-profiles.md): which accounts a run uses.
- [Review a plan](docs/t3-code/review-a-plan.md): from a plan to its approval.
- [Automatic implementation](docs/t3-code/automatic-implementation.md): from the approval to the implementation, in the same run.
- [Review an implementation](docs/t3-code/review-an-implementation.md): from an implementation to a closed task.
- [When a run stops](docs/t3-code/when-a-run-stops.md): every reason, and how to go on.
- [Design decisions](docs/t3-code/design-decisions.md): the reasons behind the stops and the limits.

Look something up:

- [Task file](docs/reference/task-file.md): what the workflows read and write, and the exact forms.
- [Checks](docs/reference/checks.md): what a run verifies, and what can pass unnoticed.
- [Route check](docs/reference/route-check.md): read one binding from code.

## Development

With Node.js 20 or later:

```sh
npm test
```

The tests run the workflow definition with stand-in agents and a stand-in for T3 Code's engine. They call no provider and need no running T3 Code, so they do not prove how the real ones behave.

Coding agents working in this repository follow [AGENTS.md](AGENTS.md).
