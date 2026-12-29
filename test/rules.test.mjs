// Every row of the decision table, every way a reply is not valid, and the review limits.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { checkReply } from "../src/replies.mjs";
import { decide, ENDS, limitRecords, readProject } from "../src/rules.mjs";
import { addNotes, STOP_CODES, stop, stopMessage } from "../src/stops.mjs";
import { isOnlyLaterLimitChange } from "../src/task-file.mjs";
import { hashOf } from "../src/task-store.mjs";
import { closingPrompt } from "../src/task-text.mjs";
import { setFields } from "./support/agents.mjs";
import { addDecision, agentsFile, envelope, FREEZE, limitChange, replyText, TASK_PATH, taskText } from "./support/project.mjs";

const project = readProject(agentsFile(), "example");
const entry = (number, handoff, verdict, limit = 3) => `### Implementation review ${number} of ${limit}, ${handoff}: ${verdict}`;
const CODE = { head: "main 1", refs: "1", index: "1", tracked: "1", untracked: "1" };
const stateOf = (text, changes = {}) => ({
  ...{ handoff: "HX-004", kind: "recorded", run: "run-1", since: 1, project: CODE, partial: false, from: hashOf("before"), expected: hashOf(text) },
  ...(ENDS.includes(changes.kind) ? { after: text } : {}),
  ...changes,
});
const next = (task = {}, { replies = [], confirmed = null, start = null, text = taskText(task), state = stateOf(text), code = CODE, run = "run-1" } = {}) =>
  decide({ run, text, taskPath: TASK_PATH, replies, project, confirmedLimit: confirmed, startLimits: start, state, code });
const reply = (handoff, verdict, options) => ({ handoff, text: replyText(handoff, verdict, options) });
const stops = (decision, code, reason = /./) => {
  assert.equal(decision.stop?.code, code, JSON.stringify(decision));
  assert.match(decision.stop.reason, reason);
};
const does = (decision, expected) => {
  for (const [field, value] of Object.entries(expected)) assert.equal(decision[field], value, `${field}: ${JSON.stringify(decision)}`);
};

// --- The rows of the table, in order ---

test("row 1: pending, no entry, no reply, and it fits: review", () => {
  does(next(), { action: "review", handoff: "HX-004", number: 1, limit: 3 });
});

test("rows 2 to 5: pending, no entry and a valid reply: record it, with what follows from the verdict and the limit", () => {
  const first = { action: "record", number: 1, limit: 3, freeze: true, nextHandoff: "HX-005" };
  const cases = { CHANGES_REQUESTED: "correct", APPROVED: "close" };
  for (const [verdict, then] of Object.entries(cases)) {
    does(next({}, { replies: [reply("HX-004", verdict)] }), { ...first, then, heading: entry(1, "HX-004", verdict) });
  }
  does(next({}, { replies: [reply("HX-004", "BLOCKED")] }), { ...first, then: "blocked", heading: "### Implementation review not counted, HX-004: BLOCKED" });
  const entries = [entry(1, "HX-004", "CHANGES_REQUESTED"), entry(2, "HX-005", "CHANGES_REQUESTED")];
  const last = { accepted: "HX-005", next: "HX-006", entries, limits: [FREEZE] };
  does(next(last, { replies: [reply("HX-006", "CHANGES_REQUESTED")] }), { action: "record", then: "limit", number: 3, limit: 3, freeze: false });
});

const recorded = { accepted: "HX-004", next: "none", role: "implementer", entries: [entry(1, "HX-004", "CHANGES_REQUESTED")], limits: [FREEZE] };

test("row 6: recorded, not pending, and another fits: correct, with or without the stored reply", () => {
  does(next(recorded), { action: "correct", handoff: "HX-004", nextHandoff: "HX-005", number: 1, partial: false });
  does(next(recorded, { replies: [reply("HX-004", "CHANGES_REQUESTED")] }), { action: "correct" });
});

const OWN_STOP = "- Stopped by the workflow in the corrections of HX-004 (request): The agent asked for an approval.";
const stopped = { ...recorded, status: "blocked", role: "human-operator", blockers: OWN_STOP };
const approved = {
  accepted: "HX-004",
  next: "HX-005",
  role: "implementer",
  entries: [entry(1, "HX-004", "APPROVED")],
  limits: [FREEZE],
  handoff: envelope("HX-005", { role: "implementer", permission: "writable", host: "Claude Code", prompt: closingPrompt({ taskPath: TASK_PATH, handoff: "HX-005" }) }),
};

test("row 6: the workflow's own stop is taken up again, and only that one", () => {
  const kept = (text) => ({ text, state: stateOf(text, { kind: "stopped", partial: true }) });
  does(next({}, kept(taskText(stopped))), { action: "resume", handoff: "HX-004", number: 1, partial: true });
  // A block that asks for a decision, whoever wrote it, is never cleared.
  const decisions = [
    "- The implementer did not finish the corrections of HX-004:\n  An API is missing.",
    "- Implementation review 1 of 3 (HX-004) requested changes. No other review fits in the limit, and no arbiter is used for the implementation.",
    "- The implementation review of HX-004 returned BLOCKED. Its entry in `## Review` says what it needs.",
    "- The corrections of HX-004 stopped (request), and the end of the implementer's agent could not be confirmed: It is still running.",
    `- The human wrote: ${OWN_STOP.slice(2)}`,
  ];
  for (const blockers of decisions) stops(next({}, kept(taskText({ ...stopped, blockers }))), "task", /"blocked"/);
  stops(next({}, kept(taskText({ ...stopped, blockers: `${OWN_STOP}\n- Another one.` }))), "resume", /more than the workflow's own stop/);
  stops(next({}, kept(taskText({ ...stopped, blockers: OWN_STOP.replace("HX-004", "HX-003") }))), "resume", /another handoff/);
  stops(next({}, kept(taskText({ ...stopped, next: "HX-005" }))), "task", /pending handoff/);
  stops(next({}, { text: taskText(stopped) }), "resume", /not the one of this moment/);
});

test("edits of a correction do not hide the run that began it, and the next implementer is told of them", () => {
  const text = taskText(recorded);
  const { action, begun, edited, partial } = next({}, { text, code: { ...CODE, tracked: "2" }, run: "run-2" });
  assert.deepEqual({ action, begun, partial }, { action: "correct", begun: { run: "run-1", since: 1, project: CODE }, partial: true });
  assert.match(edited, /not finished.+a tracked file changed/);
  // Another run warns also when no edit shows.
  does(next({}, { text, run: "run-2" }), { edited: null, partial: true });
});

test("row 7: the closing round of the approval before it, only as the workflow left it", () => {
  does(next(approved, { state: stateOf(taskText(approved), { kind: "closing" }) }), { action: "close", handoff: "HX-005", nextHandoff: "HX-006", approved: "HX-004", number: 1, limit: 3 });
  const text = taskText(approved);
  const others = [
    text.replace("Act as implementer. Close the task", "Act as implementer. Improve the task"),
    text.replace("- Permission: writable", "- Permission: read-only"),
    taskText({ ...approved, next: "HX-006", handoff: approved.handoff.replaceAll("HX-005", "HX-006") }),
    taskText({ ...approved, next: "none", role: "human-operator", handoff: "No handoff is pending." }),
  ];
  // The hash agrees with each of them, so only the text decides.
  for (const other of others) assert.ok(["state", "handoff"].includes(next({}, { text: other }).stop?.code), other.slice(-700));
});

test("rows 6 and 7 need the state that the workflow kept: each missing condition is named", () => {
  for (const [task, kind] of [[recorded, "recorded"], [stopped, "stopped"], [approved, "closing"]]) {
    const text = taskText(task);
    const state = stateOf(text, { kind });
    assert.ok(["correct", "resume", "close"].includes(next({}, { text, state }).action));
    const cases = [
      [{ state: null }, /state of the code.+is missing/],
      [{ state: "text" }, /state of the code.+is missing/],
      [{ state: { ...state, project: undefined } }, /state of the code.+is missing/],
      ...Object.keys(CODE).map((part) => [{ state: { ...state, project: { ...CODE, [part]: undefined } }, code: { ...CODE, [part]: undefined } }, /state of the code.+is missing/]),
      [{ state: { ...state, handoff: "HX-002" } }, /state of the code.+is missing/],
      [{ state: { ...state, from: undefined } }, /two hashes of the task.+is missing/],
      [{ state: { ...state, expected: null } }, /two hashes of the task.+is missing/],
      [{ state: { ...state, run: undefined } }, /which run began that round is missing/],
      [{ state: { ...state, since: null } }, /which run began that round is missing/],
      [{ state: { ...state, partial: undefined } }, /partial edits.+is missing/],
      [{ state: { ...state, kind: undefined } }, /kind of the round is missing/],
      [{ state: { ...state, kind: "issued" } }, /kind of the round is missing/],
      [{ state: { ...state, kind: "ended" } }, /not the one of this moment/],
      [{ state: { ...state, expected: hashOf(`${text} `), after: `${text} ` } }, /task changed/],
      ...(kind === "stopped" ? [[{ state: { ...state, after: `${text} ` } }, /text of that write is missing/]] : []),
      // The task is still the one before that write.
      ...(kind === "stopped" ? [] : [[{ state: { ...state, from: hashOf(text), expected: hashOf("after") } }, /not the one of this moment/]]),
    ];
    const parts = { head: "HEAD", refs: "a Git ref", index: "the index", tracked: "a tracked file", untracked: "an untracked file" };
    for (const [part, name] of Object.entries(parts)) {
      const request = { code: { ...CODE, [part]: "2" } };
      const reason = new RegExp(`not as the workflow left it: ${name} changed`);
      // In the middle of a correction, a new run goes on with it.
      if (task === recorded) assert.match(next({}, { text, state, ...request }).edited, reason);
      else cases.push([request, reason]);
    }
    for (const [request, reason] of cases) stops(next({}, { text, state, ...request }), "resume", reason);
  }
});

test("a write that did not reach the task is made first, after the limit is confirmed", () => {
  const pending = (task, kind) => ({ text: taskText(task), state: stateOf(taskText(task), { kind, from: hashOf(taskText(task)), expected: hashOf("after"), after: "after" }) });
  for (const kind of ENDS) {
    does(next({}, pending(recorded, kind)), { action: "finish", handoff: "HX-004" });
    stops(next({}, { ...pending(recorded, kind), confirmed: 5 }), "confirmation");
    does(next({}, { ...pending(recorded, kind), code: { ...CODE, tracked: "2" } }), { action: "finish" });
    const full = { ...recorded, entries: [entry(1, "HX-004", "CHANGES_REQUESTED", 1)], limits: [FREEZE.replaceAll("3", "1")] };
    does(next({}, pending(full, kind)), { action: "finish" });
  }
  // The write that clears the workflow's own block needs everything that clearing it needs.
  does(next({}, pending(stopped, "resumed")), { action: "resume", handoff: "HX-004" });
  stops(next({}, { ...pending(stopped, "resumed"), code: { ...CODE, tracked: "2" } }), "resume", /a tracked file changed/);
  stops(next({}, pending(stopped, "stopped")), "resume", /not the one of this moment/);
  // The task before the record of its review has a pending handoff, whose stored reply is what counts.
  does(next({}, pending({}, "recorded")), { action: "review" });
  does(next({}, { ...pending({}, "recorded"), replies: [reply("HX-004", "CHANGES_REQUESTED")] }), { action: "record" });
});

test("any other combination stops", () => {
  const pendingWithEntry = { entries: [entry(1, "HX-004", "CHANGES_REQUESTED")], accepted: "HX-004", next: "HX-004" };
  stops(next(pendingWithEntry), "state", /still pending and already has the entry/);
  stops(next({ role: "implementer" }), "handoff", /not for a review/);
  stops(next({ accepted: "HX-004", next: "none" }), "handoff", /no Review entry/);
  stops(next({ accepted: "none", next: "none" }), "entries"); // The plan review is newer than `none`.
  stops(next({ ...recorded, entries: [entry(1, "HX-004", "APPROVED")] }), "state", /already approved.+nothing is left/);
  stops(next({ ...recorded, handoff: envelope("HX-004") }), "handoff", /still names a handoff/);
  stops(next({ ...recorded, entries: ["### Implementation review not counted, HX-004: BLOCKED"] }), "state", /nothing is left/);
  stops(next(recorded, { replies: [reply("HX-004", "APPROVED")] }), "state", /says APPROVED and its entry says CHANGES_REQUESTED/);
  stops(next(recorded, { replies: [{ handoff: "HX-004", text: "broken" }] }), "state", /not valid/);
  stops(next({}, { replies: [{ handoff: "HX-004", text: "broken" }] }), "state", /not valid/);
});

test("a stored reply for another handoff must be recorded with its verdict", () => {
  const second = { accepted: "HX-004", next: "HX-005", entries: [entry(1, "HX-004", "CHANGES_REQUESTED")], limits: [FREEZE] };
  does(next(second, { replies: [reply("HX-004", "CHANGES_REQUESTED")] }), { action: "review", number: 2 });
  stops(next(second, { replies: [reply("HX-004", "APPROVED")] }), "state", /its entry says CHANGES_REQUESTED/);
  stops(next({}, { replies: [reply("HX-003", "APPROVED")] }), "state", /HX-003 is not recorded/);
  stops(next(second, { replies: [{ handoff: "HX-004", text: "broken" }] }), "state", /not valid/);
});

// --- Before an agent starts ---

test("the task must be an active implementation task", () => {
  stops(next({ status: "blocked" }), "task", /"blocked"/);
  stops(next({ type: "investigation" }), "task", /"investigation"/);
});

test("the pending handoff must agree with the frontmatter, the task and the table", () => {
  const cases = [
    [{ handoff: envelope("HX-005") }, /identifiers disagree/],
    [{ handoff: envelope("HX-004").replace("- Handoff: HX-004", "- Handoff: HX-009") }, /identifiers disagree/],
    [{ handoff: envelope("HX-004", { role: "verifier" }) }, /roles disagree/],
    [{ handoff: envelope("HX-004", { permission: "writable" }) }, /read-only/],
    [{ handoff: envelope("HX-004", { taskPath: "spartan/tasks/0009-other.md" }) }, /opens spartan\/tasks\/0009-other\.md/],
    [{ handoff: envelope("HX-004", { host: "Claude Code" }) }, /names the host/],
    [{ handoff: "Nothing here." }, /exactly two blocks/],
    [{ accepted: "HX-006" }, /not newer/],
  ];
  for (const [task, reason] of cases) stops(next(task), "handoff", reason);
});

test("only Codex reviews and only Claude Code implements", () => {
  assert.equal(readProject(agentsFile({ reviewer: "Claude Code | example | claude-opus-5 | high" }), "example").stop.code, "route");
  assert.equal(readProject(agentsFile(), "other").stop.code, "route");
  assert.equal(readProject("# Nothing", "example").stop.code, "route");
});

// --- Replies ---

test("a reply is valid only with its three lines, once each, for this handoff and route", () => {
  const good = replyText("HX-004", "APPROVED");
  const check = (text) => checkReply(text, { handoff: "HX-004", route: project.reviewer });
  assert.equal(check(good).verdict, "APPROVED");
  const refused = {
    "no lines": "Looks good. APPROVED",
    "no verdict": good.replace(/SPARTAN-VERDICT.*\n/, ""),
    "text after the lines": `${good}\nOne more thing.`,
    "another order": good.replace(/(SPARTAN-HANDOFF.*)\n(SPARTAN-EXECUTION.*)/, "$2\n$1"),
    "a verdict quoted before": `I may end with SPARTAN-VERDICT: BLOCKED.\n${good}`,
    "the lines twice": `${good}${good}`,
    "an unknown verdict": good.replace("APPROVED", "PENDING"),
    "an unfilled verdict": good.replace("APPROVED", "<verdict>"),
    "a decorated verdict": good.replace("APPROVED", "**APPROVED**"),
    "another handoff": replyText("HX-005", "APPROVED"),
    "a malformed handoff": replyText("HX-4", "APPROVED"),
    "another host": replyText("HX-004", "APPROVED", { execution: "Claude Code, model-astra, medium, OpenAI" }),
    "another model": replyText("HX-004", "APPROVED", { execution: "Codex, model-other, medium, OpenAI" }),
    "another effort": replyText("HX-004", "APPROVED", { execution: "Codex, model-astra, high, OpenAI" }),
    "no vendor": replyText("HX-004", "APPROVED", { execution: "Codex, model-astra, medium" }),
    "an empty reply": "",
  };
  for (const [name, text] of Object.entries(refused)) assert.equal(check(text).ok, false, name);
});

// --- Limits ---

const second = { accepted: "HX-004", next: "HX-005", entries: [entry(1, "HX-004", "CHANGES_REQUESTED")] };

test("the limit comes from the task, or from AGENTS.md when the task records none", () => {
  does(next({}), { limit: 3 });
  does(next({ limits: [FREEZE.replaceAll("3", "2")] }), { limit: 2 });
  const none = { ...project, cycles: null };
  const without = decide({ text: taskText(), taskPath: TASK_PATH, replies: [], project: none, confirmedLimit: null, startLimits: null });
  stops(without, "limit-reached", /missing or unreadable/);
  for (const cycles of ["manual", "0", "three", "2.5"]) assert.equal(readProject(agentsFile({ cycles }), "example").cycles, null, cycles);
});

test("a new run with a limit change needs the confirmation of the latest limit", () => {
  const raised = { ...second, limits: [FREEZE, limitChange(3, 5, 2)] };
  stops(next(raised), "confirmation", /nobody confirmed.+is 5/);
  stops(next(raised, { confirmed: 3 }), "confirmation", /confirmed limit is 3.+is 5/);
  does(next(raised, { confirmed: 5 }), { action: "review", number: 2, limit: 5 });
  // The first record is a change too when a human wrote it.
  const first = "- Implementation review limit: 4 (source: human override, policy: review-v1)";
  stops(next({ limits: [first] }), "confirmation");
  does(next({ limits: [first] }, { confirmed: 4 }), { limit: 4 });
  // The plan's own change asks for the confirmation as well.
  stops(next({ limits: [limitChange(3, 4, 2).replace("Implementation", "Plan")] }), "confirmation");
});

test("the confirmation comes before a stored reply", () => {
  const changed = { ...second, limits: [FREEZE, limitChange(3, 1, 3)] };
  stops(next(changed, { replies: [reply("HX-005", "CHANGES_REQUESTED")] }), "confirmation");
});

test("a limit that is manual or unreadable never fits, even when confirmed", () => {
  stops(next({ ...second, limits: [FREEZE, limitChange(3, "manual", 2)] }, { confirmed: 3 }), "confirmation", /confirmed limit is 3.+is manual/);
  stops(next({ ...second, limits: [FREEZE, limitChange(3, "manual", 2)] }, { confirmed: "manual" }), "limit-reached", /latest limit is manual/);
  stops(next({ ...second, limits: [FREEZE, "- Implementation review limit is now 5"] }, { confirmed: 5 }), "entries", /limit record "- Implementation review limit is now 5" does not follow the format/);
  const manual = FREEZE.replace("limit: 3", "limit: manual");
  stops(next({ limits: [manual] }), "limit-reached");
  stops(next({ ...second, limits: [manual] }), "entries", /review 1 of 3, HX-004.+is manual/);
});

test("a valid stored reply is recorded under the limit of its own review, and the new limit decides the rest", () => {
  const replies = [reply("HX-005", "CHANGES_REQUESTED")];
  const own = entry(2, "HX-005", "CHANGES_REQUESTED");
  const lowered = { ...second, limits: [FREEZE, limitChange(3, 1, 3)] };
  const kept = { ...second, limits: [FREEZE, limitChange(3, 4, 3)] };
  // In a new run, and in the run that was going on when the change was added.
  for (const options of [{ confirmed: 1 }, { start: [FREEZE] }]) {
    does(next(lowered, { replies, ...options }), { action: "record", then: "limit", number: 2, limit: 3, heading: own });
  }
  for (const options of [{ confirmed: 4 }, { start: [FREEZE] }]) {
    does(next(kept, { replies, ...options }), { action: "record", then: "correct", number: 2, limit: 3, heading: own });
  }
});

test("a change that lowers the limit before the last review it allows still applies", () => {
  // Room below the latest limit is not enough: the next review must fit in its own limit.
  const later = { ...second, limits: ["- Implementation review limit: 1 (source: project, policy: review-v1)", limitChange(1, 3, 3)] };
  stops(next({ ...later, entries: [entry(1, "HX-004", "CHANGES_REQUESTED", 1)] }, { confirmed: 3 }), "limit-reached");
});

test("a change added while the run goes on stops it before the next review", () => {
  const start = limitRecords(taskText({ ...second, limits: [FREEZE] }));
  stops(next({ ...second, limits: [FREEZE, limitChange(3, 5, 2)] }, { start }), "limit-changed");
  does(next({ ...second, limits: [FREEZE] }, { start }), { action: "review" });
  // The record that freezes the first limit is not a change.
  does(next({ ...second, limits: [FREEZE] }, { start: start.slice(0, 1) }), { action: "review" });
});

test("a limit change that contradicts the task's history stops, even when confirmed", () => {
  const third = { accepted: "HX-005", next: "HX-006", entries: [entry(1, "HX-004", "CHANGES_REQUESTED"), entry(2, "HX-005", "CHANGES_REQUESTED")] };
  const cases = [
    ["from a review already recorded", second, [FREEZE, limitChange(3, 5, 1, 0)], /review 1 of 3, HX-004.+is 5/],
    ["from a review that it says was counted", second, [FREEZE, limitChange(3, 5, 1, 1)], /from review 1.+1 reviews were already counted/],
    ["from an earlier review, with a later one recorded", third, [FREEZE, limitChange(3, 5, 2, 1)], /review 2 of 3, HX-005.+is 5/],
    ["another previous limit", second, [FREEZE, limitChange(4, 5, 2, 1)], /from 4.+before it is 3/],
    ["another previous limit, with none recorded", second, [limitChange(4, 5, 2, 1)], /from 4.+before it is 3/],
    ["a second change that skips the first", second, [FREEZE, limitChange(3, 4, 2, 1), limitChange(3, 5, 2, 1)], /from 3.+before it is 4/],
    ["more reviews than the task has", second, [FREEZE, limitChange(3, 5, 4, 3)], /3 reviews counted.+has 1/],
    ["fewer reviews than the change before it", third, [FREEZE, limitChange(3, 4, 3, 2), limitChange(4, 5, 3, 1)], /1 reviews counted.+before it has 2/],
    ["a first record that another entry denies", second, ["- Implementation review limit: 5 (source: human override, policy: review-v1)"], /review 1 of 3, HX-004.+is 5/],
  ];
  for (const [name, task, limits, reason] of cases) {
    const text = taskText({ ...task, limits });
    for (const options of [{ confirmed: 5 }, { start: limitRecords(text) }]) {
      const decision = next({}, { text, ...options });
      assert.equal(decision.stop?.code, "entries", `${name}: ${JSON.stringify(decision)}`);
      assert.match(decision.stop.reason, reason, name);
    }
  }
  // The same changes, in agreement with the history.
  does(next({ ...second, limits: [FREEZE, limitChange(3, 5, 2, 1)] }, { confirmed: 5 }), { action: "review", number: 2, limit: 5 });
  does(next({ ...second, limits: [limitChange(3, 5, 2, 1)] }, { confirmed: 5 }), { action: "review", number: 2, limit: 5 });
  does(next({ ...third, limits: [FREEZE, limitChange(3, 4, 3, 1), limitChange(4, 5, 3, 2)] }, { confirmed: 5 }), { action: "review", number: 3, limit: 5 });
});

test("a limit that changed in AGENTS.md does not reach a phase that already has reviews", () => {
  const raised = readProject(agentsFile({ cycles: "5" }), "example");
  const ask = (task) => decide({ text: taskText(task), taskPath: TASK_PATH, replies: [], project: raised, confirmedLimit: null, startLimits: null });
  stops(ask(second), "entries", /review 1 of 3, HX-004.+is 5/);
  does(ask({ ...second, limits: [FREEZE] }), { action: "review", number: 2, limit: 3 });
});

test("a change that the run sees only after the review does not reach that review", () => {
  const replies = [reply("HX-005", "CHANGES_REQUESTED")];
  for (const to of [1, 5]) {
    const changed = { ...second, limits: [FREEZE, limitChange(3, to, 2, 1)] };
    stops(next(changed, { replies, start: [FREEZE] }), "entries", /from review 2.+already started/);
  }
});

test("only one added entry for a later review leaves a review in progress valid", () => {
  const before = taskText({ limits: [FREEZE] });
  const allowed = (after) => isOnlyLaterLimitChange(before, after, 1);
  assert.equal(allowed(addDecision(limitChange(3, 5, 2))(before)), true);
  assert.equal(allowed(before), false);
  assert.equal(allowed(addDecision(limitChange(3, 5, 1))(before)), false, "it applies to the review in progress");
  assert.equal(allowed(addDecision(limitChange(3, 5, 2).replace("Implementation", "Plan"))(before)), false);
  assert.equal(allowed(addDecision("- **D2.** Another decision.")(before)), false);
  assert.equal(allowed(addDecision(`${limitChange(3, 5, 2)}\n- **D2.** Another decision.`)(before)), false);
  assert.equal(allowed(setFields(addDecision(limitChange(3, 5, 2))(before), { status: "blocked" })), false);
  assert.equal(allowed(before.replace("## Blockers\n", `## Blockers\n\n${limitChange(3, 5, 2)}\n`)), false, "it is not in Decisions");
});

// --- Messages ---

test("what was done after a stop is said too, and does not push the next step out", () => {
  const { stop: stopped } = addNotes(stop("request", "y".repeat(5000), { handoff: "HX-004" }), null, "z".repeat(5000));
  const message = stopMessage("0002", stopped);
  assert.match(message, /y… z+… Next step: [A-Z].+\.$/);
  assert.ok(message.length < 2000);
});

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
