# Agent Spartan Protocol for T3 Code

Use the [Agent Spartan Protocol](https://github.com/angelopublio/agent-spartan-protocol) with [T3 Code](https://github.com/pingdotgg/t3code).

This project is at an early stage. There is nothing to install yet.

Coding agents working in this repository follow [AGENTS.md](AGENTS.md).

## Route check

`checkRoute` in [src/route-check.mjs](src/route-check.mjs) reads the text of an `## Agent hosts` table and returns the route declared for one role binding, or a specific reason to stop. It checks the whole table first, so an ambiguous table never returns a route.

```js
import { checkRoute } from "./src/route-check.mjs";

const result = checkRoute(agentsText, { context: "personal", binding: "reviewer.plan" });
// { ok: true, route: { binding, host, context, model, effort } }
// { ok: false, reason: "context-mismatch", message: "..." }
```

The check recognizes headings written with `##`, with or without a closing `##`, and ignores fenced and indented code blocks; other ways of writing the heading or the table are a known limitation and may go unnoticed.

The bindings are `planner`, `reviewer.plan`, `arbiter.plan`, `implementer`, `reviewer.implementation` and `arbiter.implementation`. Bindings and contexts must match exactly.

A returned route only repeats what the table declares. It does not grant authority, and it does not prove that the host is signed in, that the model or effort is available, or that a read-only role is actually sandboxed.

The function reads no files and starts nothing. The caller passes the text and decides what to do with the result.

## Tests

With Node.js 20 or later:

```sh
npm test
```
