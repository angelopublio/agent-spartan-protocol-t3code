---
title: Route check
description: How to read one binding of the Agent hosts table from code.
---

Call `checkRoute` in [src/route-check.mjs](https://github.com/angelopublio/agent-spartan-protocol-t3code/blob/main/src/route-check.mjs) with the text of an `## Agent hosts` table and the name of one role binding. It returns the route declared for that binding, or a specific reason to stop. It checks the whole table first, so an ambiguous table never returns a route.

```js
import { checkRoute } from "./src/route-check.mjs";

const result = checkRoute(agentsText, { binding: "reviewer.plan" });
// { ok: true, route: { binding, host, accountProfile, model, effort } }
// { ok: false, reason: "account-profile-mixed", message: "..." }
```

## What the table must have

The table must have one `Account profile` column. Every cell of `Account profile` must either repeat the exact same name or all be blank (which returns `accountProfile: null`).

The check recognizes headings written with `##`, with or without a closing `##`, and ignores fenced and indented code blocks; other ways of writing the heading or the table are a known limitation and may go unnoticed.

The bindings are `planner`, `reviewer.plan`, `arbiter.plan`, `implementer`, `reviewer.implementation` and `arbiter.implementation`. Bindings and account profile names must match exactly.

## What the result does not prove

A returned route only repeats what the table declares. It does not grant authority, and it does not prove that the host is signed in, that the model or effort is available, or that a read-only role is actually sandboxed.

The function reads no files and starts nothing. The caller passes the text and decides what to do with the result.
