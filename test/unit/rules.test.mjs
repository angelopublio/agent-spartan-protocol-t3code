// Every row of the decision table, every way a reply is not valid, and the review limits.

import assert from "node:assert/strict";
import test from "node:test";

import { checkReply } from "../../src/replies.mjs";
import { ACTIONS, decide, limitRecords, readProject } from "../../src/rules.mjs";
import { addNotes, stop, STOP_CODES, stopMessage } from "../../src/stops.mjs";
import { isOnlyLaterLimitChange, readMidTaskChanges } from "../../src/task-file.mjs";
import { closingPrompt } from "../../src/task-text.mjs";
import { setFields } from "../support/agents.mjs";
import { planAgentsFile } from "../support/plan.mjs";
import { addDecision, agentsFile, envelope, FREEZE, limitChange, replyText, TASK_PATH, taskText } from "../support/project.mjs";

const project = readProject(agentsFile());
const entry = (number, handoff, verdict, limit = 3) => `### Implementation review ${number} of ${limit}, ${handoff}: ${verdict}`;
/** What a run does next. `by` is the handoff whose review the same run recorded last. */
const next = (task = {}, { replies = [], confirmed = null, start = null, text = taskText(task), by = null } = {}) =>
  decide({ text, taskPath: TASK_PATH, replies, project, confirmedLimit: confirmed, startLimits: start, recorded: by });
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

test("row 6: recorded by this run, not pending, and another fits: correct, with or without the stored reply", () => {
  does(next(recorded, { by: "HX-004" }), { action: "correct", handoff: "HX-004", nextHandoff: "HX-005", number: 1 });
  does(next(recorded, { by: "HX-004", replies: [reply("HX-004", "CHANGES_REQUESTED")] }), { action: "correct" });
});

const approved = {
  accepted: "HX-004",
  next: "HX-005",
  role: "implementer",
  entries: [entry(1, "HX-004", "APPROVED")],
  limits: [FREEZE],
  handoff: envelope("HX-005", { role: "implementer", permission: "writable", host: "Claude Code", prompt: closingPrompt({ taskPath: TASK_PATH, handoff: "HX-005" }) }),
};

test("row 7: the closing round of the approval that this run recorded, only as the workflow left it", () => {
  does(next(approved, { by: "HX-004" }), { action: "close", handoff: "HX-005", nextHandoff: "HX-006", approved: "HX-004", number: 1, limit: 3 });
  const text = taskText(approved);
  const others = [
    text.replace("Act as implementer. Close the task", "Act as implementer. Improve the task"),
    text.replace("- Permission: writable", "- Permission: read-only"),
    taskText({ ...approved, next: "HX-006", handoff: approved.handoff.replaceAll("HX-005", "HX-006") }),
    taskText({ ...approved, next: "none", role: "human-operator", handoff: "No handoff is pending." }),
  ];
  // This run recorded the approval, so only the text decides.
  for (const other of others) assert.ok(["state", "handoff"].includes(next({}, { text: other, by: "HX-004" }).stop?.code), other.slice(-700));
});

test("rows 6 and 7 are only for the run that recorded the review: any other one starts no implementer", () => {
  for (const by of [null, "HX-003", "HX-005"]) {
    const correction = next(recorded, { by });
    stops(correction, "unfinished", /corrections of HX-004 are not finished.+starts no implementer/);
    assert.equal(correction.stop.at, "correct");
    stops(next(approved, { by }), "state", /already approved.+closing handoff HX-005 is still pending\. Start it by hand/);
  }
});

test("a blocked task stops, whoever blocked it, and also the run that recorded its review", () => {
  const blockers = ["- The implementer did not finish the corrections of HX-004:\n  An API is missing.", "- The human waits for a release."];
  for (const one of blockers) for (const by of [null, "HX-004"]) stops(next({ ...recorded, status: "blocked", role: "human-operator", blockers: one }, { by }), "task", /"blocked"/);
});

test("no other action exists, and each one has its row", () => {
  const actions = [next(), next({}, { replies: [reply("HX-004", "APPROVED")] }), next(recorded, { by: "HX-004" }), next(approved, { by: "HX-004" })].map(({ action }) => action);
  assert.deepEqual(actions, ACTIONS);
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
  assert.equal(readProject(agentsFile({ reviewer: "Claude Code | example | claude-opus-5 | high" })).stop.code, "route");
  assert.equal(readProject("# Nothing").stop.code, "route");
});

test("`Mid-task changes allowed` has three values, no line is `none`, and anything else stops with them", () => {
  for (const [changes, value] of [[[], "none"], ["none", "none"], ["hosts", "hosts"], ["hosts and account profile", "hosts and account profile"]]) {
    assert.equal(readProject(agentsFile({ changes })).changes, value);
  }
  for (const changes of ["", "yes", "account profile", "Hosts", "hosts, account profile", "hosts # for now", ["hosts", "none"], ["hosts", "hosts"]]) {
    stops(readProject(agentsFile({ changes })), "route", /at most one line `Mid-task changes allowed`, with one of these values: `none`, `hosts`, `hosts and account profile`\./);
  }
  // It is read only in its own section.
  assert.equal(readMidTaskChanges(`${agentsFile()}\n## Another section\n\nMid-task changes allowed: hosts\n`), "none");
});

test("`Implementation start` is read for the plan only: its two values, no line, and what stops with `route`", () => {
  const plan = (...start) => readProject(planAgentsFile({ start }), "plan");
  assert.equal(plan().start, "manual", "no line");
  for (const value of ["automatic", "manual"]) assert.equal(plan(value).start, value);
  for (const start of [["automatic", "automatic"], ["automatic", "manual"], ["Automatic"], ["yes"], [""]]) {
    stops(plan(...start), "route", /at most one line `Implementation start`, with one of these values: `automatic`, `manual`\./);
    assert.equal(readProject(planAgentsFile({ start })).stop, undefined, "the implementation review does not read it");
  }
});

// --- A task whose plan is approved and whose first implementation is not there ---

const waits = { accepted: "HX-002", next: "HX-003", role: "implementer", handoff: envelope("HX-003", { role: "implementer", permission: "writable", host: "Claude Code" }) };
const waiting = (task = {}) => setFields(taskText({ ...waits, ...task }), { phase: "implementing" });

test("no new run starts the first implementer: it stops with `unfinished`, and says how to finish by hand", () => {
  const decision = next({}, { text: waiting() });
  stops(decision, "unfinished", /HX-003 is still pending.+starts no implementer/);
  assert.deepEqual([decision.stop.handoff, decision.stop.at], ["HX-003", "implement"]);
  // With a review of the implementation, it is no first implementation any more.
  const reviewed = { accepted: "HX-004", next: "HX-005", entries: [entry(1, "HX-004", "CHANGES_REQUESTED")], limits: [FREEZE], handoff: envelope("HX-005", { role: "implementer" }) };
  stops(next({}, { text: waiting(reviewed) }), "handoff", /not for a review/);
});

test("a limit change waits for the first review: before it the stop is `unfinished`, and with it `confirmation`", () => {
  const limits = [FREEZE, limitChange(3, 5, 2, 0)];
  for (const confirmed of [null, 3, 5]) stops(next({}, { text: waiting({ limits }), confirmed }), "unfinished", /HX-003 is still pending.+starts no implementer/);
  stops(next({ limits }), "confirmation", /limit change that nobody confirmed/);
  stops(next({ limits }, { confirmed: 3 }), "confirmation", /confirmed limit is 3/);
  does(next({ limits }, { confirmed: 5 }), { action: "review", number: 1 });
  // A reply that could take the place of the first review is still told first.
  stops(next({}, { text: waiting({ limits }), replies: [reply("HX-004", "APPROVED")] }), "state", /HX-004 is not recorded/);
});

test("the next step at the first implementation goes on by hand, and only then with a run that reviews", () => {
  const says = (code, options = {}) => stopMessage("0002", { ...stop(code, "Why.", { handoff: "HX-003", at: "implement" }).stop, command: "t3 again", ...options });
  const way =
    "Check in T3 Code that the implementer's conversation has ended, read its answer and look at the changes in the code. The plan is approved, and its implementer handoff is still pending in the task. Finish the implementation: in that conversation, by starting that handoff by hand in the implementer, or yourself. Have `Work Completed`, `Evidence` and the handoff of the first review written in the task, and only then start a run of `spartan-implementation-review`, which reviews. See `docs/t3-code/when-a-run-stops.md` in the repository of this workflow. Command: t3 again";
  for (const code of ["task-changed", "unfinished", "refs-changed", "request", "mode", "second-try", "agent-failed", "interrupted", "unexpected"]) {
    assert.ok(says(code).endsWith(` ${way}`), code);
  }
  for (const code of ["entries", "handoff", "state", "account-profile-changed"]) assert.ok(says(code).endsWith(`Next step: Correct what the reason above names. ${way}`), code);
});

test("the two next steps of `uncommitted`: before any agent, and after the approval", () => {
  const { stop: stopped } = stop("uncommitted", "Why.", { handoff: "HX-003" });
  assert.equal(
    stopMessage("0002", { ...stopped, phase: "plan" }),
    "Task 0002, HX-003: stopped (uncommitted). Why. Next step: Commit or put away the changes that the reason above names, or set the line `Implementation start` to `manual`, and start a new run.",
  );
  const late = stopMessage("0002", { ...stopped, at: "implement" });
  assert.match(late, /Next step: Commit or put away the changes that the reason above names\. No implementer started\. The plan is approved, .+start it by hand in the implementer, or implement the plan yourself\. .+only then start a run of `spartan-implementation-review`, which reviews\./);
  assert.doesNotMatch(late, /spartan-plan-review|Implementation start/);
});

test("the limit names the way with the bound arbiter, beside the ones of a person", () => {
  const message = stopMessage("0002", stop("limit-reached", "Why.").stop);
  assert.match(message, /accept the task, end it, or allow more reviews\..+Or ask the arbiter bound in `arbiter\.implementation` by a direct request, read-only.+`#### Arbitration ruling`.+No new run is needed\./);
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
  for (const cycles of ["manual", "0", "three", "2.5"]) assert.equal(readProject(agentsFile({ cycles })).cycles, null, cycles);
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
  // A plan limit change does not block an implementation run (each phase confirms its own limits).
  does(next({ limits: [limitChange(3, 4, 2).replace("Implementation", "Plan")] }), { action: "review", number: 1, limit: 3 });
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
  const raised = readProject(agentsFile({ cycles: "5" }));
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

test("no message is longer than what T3 Code shows, wherever the run stopped, and the command is whole", () => {
  const command = `t3 workflow start spartan-implementation-review --key "again-$(date +%s)" --input '{"repository":"/${"folder/".repeat(14)}code","task":"0002"}'`;
  const profile = { alias: "example", source: "machine-implicit" };
  for (const code of STOP_CODES) {
    for (const at of [null, "record", "implement", "review", "correct", "close", "blocked", "limit"]) {
      const { stop: stopped } = addNotes(stop(code, "y".repeat(5000), { handoff: "HX-004", at }), "z".repeat(5000));
      const message = stopMessage("0002", { ...stopped, command, profile });
      assert.ok(message.length < 2000, `${code} at ${at}: ${message.length}`);
      if (message.includes(" Command: ")) assert.ok(message.endsWith(command), `${code} at ${at}`);
    }
  }
});
