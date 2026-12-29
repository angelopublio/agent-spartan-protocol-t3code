// Stop messages checked against the README documentation.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { STOP_CODES, stopMessage } from "../src/stops.mjs";

test("every message names the task, the handoff, the reason and the next step, and the README lists its code", async () => {
  const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");
  for (const code of STOP_CODES) {
    const message = stopMessage("0002", { code, reason: "x".repeat(5000), handoff: "HX-004" });
    assert.ok(message.startsWith(`Task 0002, HX-004: stopped (${code}). x`), code);
    assert.match(message, /Next step: [A-Z].+\.$/);
    assert.ok(message.length < 2000, "T3 Code would cut the next step");
    assert.ok(readme.includes(`| \`${code}\` |`), `the README lists ${code}`);
  }
});

test("a stop that may leave a round half-way gives both ways on, and the README explains them", async () => {
  const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");
  const says = (code) => stopMessage("0002", { code, reason: "It stopped.", handoff: "HX-004" });
  const byHand = /finish the round by hand, clear the block and issue the handoff of the next review.+See "When a run stops" in the README\./;
  for (const code of ["request", "refs-changed", "second-try", "task-changed", "resume", "agent-failed", "interrupted", "mode", "unexpected"]) {
    assert.match(says(code), /Start a new run if a review is pending, or if neither the task nor the code changed since the workflow last wrote the task\. If not, /, code);
    assert.match(says(code), byHand, code);
  }
  for (const code of ["blocked", "unfinished", "task", "limit-reached"]) {
    assert.match(says(code), byHand, code);
    assert.doesNotMatch(says(code), /Start a new run if/, code);
  }
  assert.match(readme, /### When a run stops[\s\S]+1\. \*\*Start a new run\*\*[\s\S]+2\. \*\*Finish the round by hand\*\*/);
});
