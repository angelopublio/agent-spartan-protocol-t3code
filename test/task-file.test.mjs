// The format of the Review entries, read from a full task and from a compacted one.

import assert from "node:assert/strict";
import test from "node:test";

import { countReviews, parseTask } from "../src/task-file.mjs";
import { FREEZE, limitChange, taskText } from "./support/project.mjs";

const entries = [
  "### Implementation review 1 of 3, HX-004: CHANGES_REQUESTED",
  "### Implementation review not counted, HX-005: BLOCKED",
  "### Implementation review 2 of 3, HX-006: CHANGES_REQUESTED",
];
const state = { accepted: "HX-006", next: "HX-007", entries, limits: [FREEZE, limitChange(3, 4, 3)] };
const full = taskText({ ...state, details: "- **F1 (blocking).** A long finding.\n\n```text\n### Implementation review 9 of 9, HX-099: APPROVED\n```\n\n#### Evidence\n\nMore." });

test("a full task and its compacted form read the same", () => {
  const compacted = taskText({ ...state, details: "Adopted. One finding, corrected." });
  const [a, b] = [full, compacted].map(parseTask);
  assert.deepEqual(a.problems, []);
  assert.deepEqual(a.entries, b.entries);
  assert.deepEqual(a.limits, b.limits);
  assert.equal(countReviews(a), 2);
  assert.deepEqual(a.entries.map(({ kind, phase, handoff }) => [kind, phase, handoff]), [
    ["review", "plan", "HX-002"],
    ["review", "implementation", "HX-004"],
    ["not-counted", "implementation", "HX-005"],
    ["review", "implementation", "HX-006"],
  ]);
});

test("a plan arbitration is an entry and not a review", () => {
  const text = taskText().replace("\n## Blockers", "\n### Plan arbitration, HX-003: BLOCKED\n\nText.\n\n## Blockers");
  const task = parseTask(text);
  assert.deepEqual(task.problems, []);
  assert.equal(task.entries.at(-1).kind, "arbitration");
});

test("an entry that is lost, repeated, renumbered or unreadable is a problem", () => {
  const cases = {
    "the first is lost": full.replace(entries[0], ""),
    "one is repeated": full.replace(entries[0], `${entries[0]}\n\n${entries[0]}`),
    "a handoff is repeated": full.replace("HX-006: CHANGES", "HX-004: CHANGES"),
    "one is renumbered": full.replace(entries[2], entries[2].replace("review 2", "review 3")),
    "two are merged": full.replace(entries[0], "### Implementation reviews 1 and 2 of 3, HX-004 and HX-006: CHANGES_REQUESTED").replace(entries[2], ""),
    "the verdict is unknown": full.replace(entries[0], entries[0].replace("CHANGES_REQUESTED", "PENDING")),
    "a BLOCKED review is counted": full.replace(entries[0], entries[0].replace("CHANGES_REQUESTED", "BLOCKED")),
    "the handoff is malformed": full.replace("HX-004:", "HX-4:"),
    "it is beyond its limit": full.replace("review 2 of 3", "review 2 of 1"),
    "the level is another": full.replace(entries[0], `#${entries[0]}`),
    "it left the section": full.replace(entries[2], "").replace("## Work Completed", `${entries[2]}\n\n## Work Completed`),
    "another heading is in the section": full.replace(entries[0], `### Notes\n\n${entries[0]}`),
    "the section is gone": full.replace("## Review\n", "## Reviews\n"),
    "the section is there twice": full.replace("## Blockers", "## Review\n\n## Blockers"),
    "an entry is newer than handoff_id": full.replace("handoff_id: HX-006", "handoff_id: HX-005"),
    "there is no frontmatter": full.slice(4),
  };
  for (const [name, text] of Object.entries(cases)) {
    assert.notEqual(text, full, name);
    assert.notDeepEqual(parseTask(text).problems, [], name);
  }
});

test("a lost last entry shows while its handoff is the accepted one", async () => {
  const { decide, readProject } = await import("../src/rules.mjs");
  const { agentsFile, TASK_PATH } = await import("./support/project.mjs");
  const text = taskText({ accepted: "HX-006", next: "none", entries: entries.slice(0, 2), limits: [FREEZE] });
  const project = readProject(agentsFile(), "example");
  const decision = decide({ text, taskPath: TASK_PATH, replies: [], project, confirmedLimit: null, startLimits: null });
  assert.equal(decision.stop.code, "handoff");
});
