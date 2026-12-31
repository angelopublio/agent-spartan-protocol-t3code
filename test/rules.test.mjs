// Stop messages checked against the README documentation.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { STOP_CODES, stopMessage } from "../src/stops.mjs";

const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");

test("every message names the task, the handoff, the reason and the next step, and the README lists its code", () => {
  for (const code of STOP_CODES) {
    const message = stopMessage("0002", { code, reason: "x".repeat(5000), handoff: "HX-004" });
    assert.ok(message.startsWith(`Task 0002, HX-004: stopped (${code}). x`), code);
    assert.match(message, /Next step: [A-Z].+\.$/);
    assert.ok(message.length < 2000, "T3 Code would cut the next step");
    assert.ok(readme.includes(`| \`${code}\` |`), `the README lists ${code}`);
  }
  const table = readme.slice(readme.indexOf("### When a run stops"), readme.indexOf("### When T3 Code goes down"));
  const listed = [...table.matchAll(/^\| `([a-z-]+)` \|/gm)].map(([, code]) => code);
  assert.deepEqual(listed.toSorted(), STOP_CODES.toSorted(), "the README lists no other code");
});

test("the way on depends on the stage, and the README explains the one that has no new run at once", () => {
  const says = (at) => stopMessage("0002", { code: "agent-failed", reason: "It stopped.", handoff: "HX-004", at, command: "t3 workflow run" });
  assert.match(says("review"), /old conversation has ended before starting a new run.+records a reply that is already stored, or reviews again\. Command: t3 workflow run$/);
  assert.match(says("correct"), /handoff of the next review.+only then start a new run, which reviews\. See "When a run stops" in the README\. Command: t3 workflow run$/);
  assert.match(says("close"), /Start its closing handoff by hand.+No new run is needed\. See "When a run stops" in the README\.$/);
  assert.match(readme, /^### When a run stops$/m);
  assert.match(readme, /finish the round by hand/i);
});
