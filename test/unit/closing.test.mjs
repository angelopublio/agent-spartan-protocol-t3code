// The closing round, the only one in which the implementer edits the task. Which of its results
// are accepted, and that none of them, accepted or not, leads a new run to another review.

import assert from "node:assert/strict";
import test, { describe } from "node:test";

import { checkClosed, decide, readProject } from "../../src/rules.mjs";
import { hashOf } from "../../src/task-store.mjs";
import { recordReview } from "../../src/task-text.mjs";
import { complete, setFields } from "../support/agents.mjs";
import { addDecision, agentsFile, envelope, replyText, TASK_PATH, taskText } from "../support/project.mjs";

const project = readProject(agentsFile());
const CODE = { head: "main 1", refs: "1", index: "1", tracked: "1", untracked: "1" };
const APPROVAL = replyText("HX-004", "APPROVED");
const ask = (text, state = null) =>
  decide({ text, taskPath: TASK_PATH, replies: [{ handoff: "HX-004", text: APPROVAL }], project, confirmedLimit: null, startLimits: null, state, code: CODE });

/** The task after the approval was recorded, and the decision that starts its closing round. */
function approvedTask(task) {
  const text = typeof task === "string" ? task : taskText(task);
  const before = recordReview(text, { decision: ask(text), reply: APPROVAL, project, taskPath: TASK_PATH, today: "2026-01-03" });
  const decision = ask(before, { handoff: "HX-004", kind: "closing", run: "run-1", since: 1, partial: false, project: CODE, from: hashOf("before"), expected: hashOf(before) });
  assert.equal(decision.action, "close", JSON.stringify(decision));
  return { before, decision, check: (after) => checkClosed({ before, after, decision, taskPath: TASK_PATH, host: "Claude Code" }) };
}

const { before, check } = approvedTask();
const completed = complete(before, "HX-005");
const withHandoff = (text, blocks) => text.replace(/(## Next Handoff\n\n)[\s\S]*$/, () => `## Next Handoff\n\n${blocks}\n`);
const withBlockers = (text, blockers) => text.replace("## Blockers\n\nNone.", () => `## Blockers\n\n${blockers}`);
const withAction = (text, action) => text.replace(/(## Next Action\n\n)[\s\S]*?(\n\n## Next Handoff)/, (_, start, end) => `${start}${action}${end}`);
const withWork = (text) => withAction(text, "The implementer adds the missing test.");
const LEFT = withWork(before);
/** A task after its approval, as a closing round leaves it with work for the implementer. */
const asWork = (text, changes = {}, options = {}) =>
  withHandoff(
    setFields(withWork(text), { handoff_id: "HX-005", next_handoff_id: "HX-006", next_role: "implementer", ...changes }),
    envelope("HX-006", { role: "implementer", permission: "writable", host: "Claude Code", ...options }),
  );
const work = (changes, options) => asWork(before, changes, options);
const refuses = (text, reason, checking = check) => {
  const result = checking(text);
  assert.equal(result.ok, false, `${reason} was expected`);
  assert.match(result.reason, reason);
};

test("the three outcomes are accepted", () => {
  assert.deepEqual(check(completed), { ok: true, outcome: "completed" });
  assert.deepEqual(check(withBlockers(setFields(completed, { status: "blocked" }), "- The human chooses the name.")), { ok: true, outcome: "blocked" });
  assert.deepEqual(check(work()), { ok: true, outcome: "work" });
});

test("an approval is not followed by a read-only handoff", () => {
  refuses(work({}, { permission: "read-only" }), /permission is read-only; expected writable/);
});

test("the next handoff is exactly the one after the accepted one", () => {
  refuses(work({ next_handoff_id: "HX-009" }).replaceAll("HX-006", "HX-009"), /next_handoff_id` is HX-009; expected HX-006/);
});

test("a completed task meets every requirement", () => {
  const cases = [
    [before, /handoff_id` is HX-004; the closing round is HX-005/],
    [completed.replace("- [x] A2", "- [ ] A2"), /neither met nor waived: "A2\. A test covers it\."/],
    [completed.replace("- [x] A2. A test covers it.", "- [x] A2. A test may cover it."), /text of the acceptance criteria/],
    [completed.replace("- [x] A2. A test covers it.\n", ""), /text of the acceptance criteria/],
    [completed.replace("- [x] A2.", "- [x] A3. Another one.\n- [x] A2."), /text of the acceptance criteria/],
    [completed.replace("- **D1.** Keep it small.", "- **D1.** Keep it large."), /changed `## Decisions`/],
    [addDecision('- Acceptance criterion waived: "A2." (operator: owner, reason: test)')(completed.replace("- [x] A2", "- [ ] A2")), /changed `## Decisions`/],
    [completed.replace("Findings: see above.", "Findings: none."), /changed `## Review`/],
    [completed.replace("Verdict: APPROVED\n\nThe", "Verdict: PENDING\n\nThe"), /changed `## Review`/],
    [completed.replace("- `npm test`: 1 passed.", ""), /`## Evidence` is empty/],
    [completed.replace("- `npm test`: 1 passed.", "None."), /`## Evidence` is empty/],
    [withBlockers(completed, "- The release waits."), /`## Blockers` is not empty/],
    [withBlockers(completed, "None of the servers answers."), /`## Blockers` is not empty/],
    [setFields(completed, { handoff_id: "HX-004" }), /the closing round is HX-005/],
    [setFields(completed, { handoff_id: "HX-006" }), /the closing round is HX-005/],
    [setFields(completed, { next_handoff_id: "HX-006" }), /next_handoff_id` is HX-006; expected none/],
    [setFields(completed, { next_role: "implementer" }), /next role is "implementer"/],
    [withHandoff(completed, envelope("HX-005", { role: "implementer", permission: "writable", host: "Claude Code" })), /still names a handoff/],
    [setFields(completed, { status: "cancelled" }), /status is "cancelled"/],
    [completed.replace("## Evidence", "## Proof"), /0 "## Evidence" sections/],
  ];
  for (const [text, reason] of cases) {
    assert.notEqual(text, completed, String(reason));
    refuses(text, reason);
  }
  for (const empty of ["", "- None.", "none"]) assert.equal(check(withBlockers(completed, empty)).ok, true, `Blockers: "${empty}"`);
  assert.equal(check(completed.replace("- `npm test`: 1 passed.", "- `npm test`: 1 passed.\n- `npm test`: 2 passed.")).ok, true, "Evidence may grow");
});

test("the project, Review, Decisions and the criteria are protected in the other two outcomes too", () => {
  const blocked = withBlockers(setFields(completed, { status: "blocked" }), "- The human chooses the name.");
  for (const text of [blocked, work()]) {
    assert.equal(check(text).ok, true);
    refuses(text.replace("Keep it small", "Keep it large"), /changed `## Decisions`/);
    refuses(text.replace("Findings: see above.", "Findings: none."), /changed `## Review`/);
    refuses(text.replace("A test covers it.", "A test may cover it."), /text of the acceptance criteria/);
    refuses(setFields(text, { handoff_id: "HX-004" }), /the closing round is HX-005/);
  }
});

/** A task with one criterion that is met and these lines after it, in which nothing is met. */
const withLines = (...lines) => {
  const task = approvedTask({ criteria: ["- [ ] A1. It returns the last items.", ...lines] });
  return { ...task, after: complete(task.before, "HX-005").replaceAll("[x] A2", "[ ] A2") };
};

test("an open criterion keeps the task open, whatever kind of list item it is", () => {
  const items = ["- [ ] A2.", "* [ ] A2.", "+ [ ] A2.", "1. [ ] A2.", "1) [ ] A2.", "12. [ ] A2.", " - [ ] A2.", "  1. [ ] A2.", "\t- [ ] A2.", "    - [ ] A2.", "- A2.", "* A2.", "1. A2.", "2) A2.", " - A2."];
  for (const item of items) {
    const { after, check: checking } = withLines(`${item} Run live pilot.`);
    refuses(after, /a criterion is neither met nor waived: "A2\. Run live pilot\."/, checking);
  }
});

test("a line that is not in a known form keeps the task open, and is named", () => {
  const unknown = [
    "A2. Run live pilot.", "[ ] A2. Run live pilot.", "a) [ ] A2. Run live pilot.", "a. A2. Run live pilot.", "• [ ] A2. Run live pilot.", "– A2. Run live pilot.",
    "☐ A2. Run live pilot.", "- ☐ A2. Run live pilot.", "- [] A2. Run live pilot.", "- [-] A2. Run live pilot.", "- [✓] A2. Run live pilot.", "- [ x ] A2. Run live pilot.",
    "- [x]A2. Run live pilot.", "- \\[ \\] A2. Run live pilot.", "- **[ ]** A2. Run live pilot.", "| [ ] | A2. Run live pilot. |", "> - [ ] A2. Run live pilot.", "<!-- [ ] A2. Run live pilot. -->",
    "### A2. Run live pilot.", "A2. Run live pilot:", "- [x] B. Done. [ ] A2. Run live pilot.", " A2. Run live pilot.",
    // Below A1, where a plain text would be a part of it.
    "  [ ] A2. Run live pilot.", "  a) [ ] A2. Run live pilot.", "  - [-] A2. Run live pilot.", "  - `[ ]` A2. Run live pilot.", "  > - [ ] A2. Run live pilot.", "  ☐ A2. Run live pilot.",
    "  ⬜ A2. Run live pilot.", "  - 🔲 A2. Run live pilot.", "  - ❌ A2. Run live pilot.", '  <input type="checkbox"> A2. Run live pilot.', "- - [ ] A2. Run live pilot.", "- 1. [ ] A2. Run live pilot.",
  ];
  for (const line of unknown) {
    const { after, check: checking } = withLines(line);
    refuses(after, /A line of `## Acceptance Criteria` is not in a form that the workflow knows.+Run live pilot/, checking);
  }
  const fenced = withLines("", "```text", "- [ ] A2. Run live pilot.", "```");
  refuses(fenced.after, /not in a form that the workflow knows/, fenced.check);
  const heading = withLines("", "### A2. Run live pilot.", "### Others", "- [ ] A3. It is fast.");
  refuses(heading.after, /not in a form that the workflow knows.+A2\. Run live pilot/, heading.check);
  const none = approvedTask({ criteria: [""] });
  refuses(complete(none.before, "HX-005"), /no acceptance criterion/, none.check);
  // The other two outcomes do not say that the criteria are met.
  const { before: open, check: checking } = withLines("A2. Run live pilot.");
  const blocked = withBlockers(setFields(complete(open, "HX-005"), { status: "blocked" }), "- The human puts A2 in the list.");
  assert.equal(checking(blocked).outcome, "blocked");
});

test("the known forms of the criteria can be completed, and their text stays protected", () => {
  const criteria = [
    "Automated, with no provider:", "", "1. [ ] A2. It returns the last items,", "   in order:", "   - for a count of 0;", "   - for any other.", "2) [ ] A3. A test covers it:", "", "   ```text", "   + [ ] An example.", "   ```", "",
    "### Live", "", "* [ ] A4. It asks for `[ ]` only here.", "  1. [ ] A5. And below.", "", "Closing:", "- [X] A6. It is done.",
  ];
  const { before: open, check: checking } = approvedTask({ criteria });
  const after = complete(open, "HX-005").replaceAll(/^(\s*(?:\d[.)]|\*) )\[ \] A/gm, "$1[x] A");
  assert.deepEqual(checking(after), { ok: true, outcome: "completed" });
  refuses(after.replace("1. [x] A2", "1. [ ] A2"), /neither met nor waived: "A2/, checking);
  refuses(after.replace("   - for any other.\n", ""), /text of the acceptance criteria/, checking);
  refuses(after.replace("2) [x] A3. A", "2) [x] A3. No"), /text of the acceptance criteria/, checking);
});

describe("a fenced example below a criterion", () => {
  /** The three outcomes for a criterion with an example of an open box below it, whose box may be changed. */
  const outcomes = ({ item, indent, fence, box = "[ ]", more = [] }) => {
    const example = [`${fence}text`, "- [ ] Example", fence].map((line) => indent + line);
    const { before: open, check: checking } = approvedTask({ criteria: [`${item} [ ] A1. It renders this:`, "", ...example, ...more] });
    const left = (text) => text.replace(/\[[ x]\] Example/, `${box} Example`);
    const done = left(complete(open, "HX-005").replace("[ ] A1", "[x] A1"));
    const blocked = withBlockers(setFields(done, { status: "blocked" }), "- The human chooses the name.");
    return { completed: checking(done), blocked: checking(blocked), work: checking(asWork(left(open))) };
  };
  const FOUR = ["-", "10."].flatMap((item) => ["```", "~~~"].map((fence) => ({ item, fence, indent: "    " })));
  const refusesAll = (request) => {
    for (const [outcome, { ok, reason }] of Object.entries(outcomes({ ...request, box: "[x]" }))) {
      assert.equal(ok, false, `${JSON.stringify(request)}: ${outcome}`);
      assert.match(reason, /changed the text of the acceptance criteria/);
    }
  };

  test("with four spaces, its open box is no criterion", () => {
    for (const request of FOUR) {
      for (const [outcome, result] of Object.entries(outcomes(request))) assert.deepEqual(result, { ok: true, outcome }, JSON.stringify(request));
    }
  });

  test("with four spaces, a change of its box is refused in the three outcomes", () => FOUR.forEach(refusesAll));

  test("with three spaces, it is as before", () => {
    for (const request of FOUR.map((one) => ({ ...one, indent: "   " }))) {
      const { completed: done, blocked, work: left } = outcomes(request);
      // The text of `10.` begins at the fourth space, so this block is not a part of that item.
      if (request.item === "-") assert.equal(done.outcome, "completed");
      else assert.match(done.reason, /not in a form that the workflow knows/);
      assert.deepEqual([blocked.outcome, left.outcome], ["blocked", "work"]);
      refusesAll(request);
    }
  });

  test("a malformed box outside it is still refused", () => {
    for (const request of FOUR) {
      const { completed: done } = outcomes({ ...request, more: [`${request.item} [-] A2. Run live pilot.`] });
      assert.match(done.reason, /not in a form that the workflow knows.+A2\. Run live pilot/, JSON.stringify(request));
    }
  });

  test("it hides no criterion after it, also when it has no end or begins in the line of an item", () => {
    for (const request of FOUR) {
      const { item, fence } = request;
      const says = (...more) => outcomes({ ...request, more }).completed.reason;
      const open = /neither met nor waived: "A2\. Run live pilot\."/;
      assert.match(says("    1. [ ] A2. Run live pilot."), open);
      assert.match(says(`    1. ${fence}text`, "       Text.", `       ${fence}`, "    1. [ ] A2. Run live pilot.", `    1. ${fence}`, `       ${fence}`), open);
      assert.match(says(`    ${fence}text`, `${item} A2. Run live pilot.`), /not in a form that the workflow knows.+text/);
      assert.match(says(`    ${fence}text`, "    1. [ ] A2. Run live pilot."), /not in a form that the workflow knows.+text/);
      // The block of a nested item ends with that item, and not at the marks that come later.
      for (const nested of [[`    - ${fence}text`], ["    - Text.", `      ${fence}text`]]) {
        assert.match(says(...nested, "    - [ ] A2. Run live pilot.", `      ${fence}`), /not in a form that the workflow knows.+text/);
      }
    }
  });
});

test("only a waiver that the human recorded before the round replaces a mark", () => {
  const waiver = (words) => `- Acceptance criterion waived: "${words}" (operator: owner, reason: not needed now)`;
  const open = (decisions) => {
    const task = approvedTask(decisions.reduce((text, line) => addDecision(line)(text), taskText()));
    return task.check(complete(task.before, "HX-005").replace("- [x] A2", "- [ ] A2"));
  };
  assert.equal(open([waiver("A2.")]).outcome, "completed");
  assert.equal(open([waiver("A2. A test covers it.")]).outcome, "completed");
  const useless = [waiver("A1."), waiver("A"), waiver("A3."), '- Acceptance criterion waived: "A2."', "- A2 is waived.", `- An example: ${waiver("A2.").slice(2)}`];
  for (const line of useless) assert.match(open([line]).reason, /neither met nor waived/, line);
  const numbered = approvedTask(addDecision(waiver("A2."))(taskText({ criteria: ["1. [ ] A1. It returns the last items.", "2. [ ] A2. A test covers it."] })));
  assert.equal(numbered.check(complete(numbered.before, "HX-005").replace("[ ] A1", "[x] A1")).outcome, "completed");
});

test("a blocked task says what blocks it", () => {
  refuses(setFields(completed, { status: "blocked" }), /names nothing/);
  const blocked = withBlockers(setFields(completed, { status: "blocked" }), "- The human chooses the name.");
  refuses(setFields(blocked, { next_role: "implementer" }), /next role is "implementer"/);
  refuses(setFields(blocked, { next_handoff_id: "HX-006" }), /expected none/);
  refuses(blocked.replace("Findings: see above.", "Findings: none."), /changed `## Review`/);
});

test("the next action is a new one, whatever the outcome", () => {
  const blocked = withBlockers(setFields(completed, { status: "blocked" }), "- The human chooses the name.");
  const old = before.match(/## Next Action\n\n([\s\S]*?)\n\n## Next Handoff/)[1];
  for (const [outcome, text] of Object.entries({ completed, blocked, work: work() })) {
    assert.equal(check(text).outcome, outcome);
    for (const same of [old, old.replaceAll(" ", "\n"), ""]) refuses(withAction(text, same), /`## Next Action` is empty or as it was before the round/);
    if (outcome === "completed") assert.equal(check(withAction(text, "None.")).outcome, outcome);
    else refuses(withAction(text, "None."), /`## Next Action` names nothing/);
  }
});

test("a completed task is in its last phase", () => {
  refuses(setFields(completed, { phase: "verifying" }), /phase is "verifying"; expected "complete"/);
});

test("a suggestion for other work may stay in a completed task, and one that reopens it may not", () => {
  const suggestion = (path) => `Non-binding suggestion, after this task:\n\n${envelope("HX-001", { taskPath: path }).replaceAll(/^- Handoff.*\n| \(handoff HX-001\)/gm, "")}`;
  assert.equal(check(withHandoff(completed, suggestion("spartan/tasks/0009-other.md"))).ok, true);
  refuses(withHandoff(completed, suggestion(TASK_PATH)), /still holds a block/);
  assert.equal(check(completed.replace(/## Next Handoff[\s\S]*$/, "")).ok, true, "the section may be left out");
});

function* combine(dimensions, chosen = {}) {
  const [[name, values] = [], ...rest] = dimensions;
  if (!name) yield chosen;
  else for (const value of values) yield* combine(rest, { ...chosen, [name]: value });
}

test("every combination: only the exact three are accepted, and none leads a new run to another agent", () => {
  const BLOCKS = {
    clear: () => "No proposal is outstanding.",
    whole: ({ next, role, permission, host }) => envelope(next, { role, permission, host }),
    "for the round itself": ({ role, permission, host }) => envelope("HX-005", { role, permission, host }),
    "for another role": ({ next, permission, host }) => envelope(next, { role: "verifier", permission, host }),
  };
  const dimensions = [
    ["status", ["active", "blocked", "completed"]],
    ["accepted", ["HX-004", "HX-005", "HX-006"]],
    ["next", ["none", "HX-005", "HX-006", "HX-007"]],
    ["role", ["reviewer", "independent-reviewer", "arbiter", "verifier", "implementer", "human-operator"]],
    ["permission", ["read-only", "writable"]],
    ["host", ["Codex", "Claude Code"]],
    ["block", Object.keys(BLOCKS)],
    ["blockers", ["None.", "- The human chooses the name."]],
  ];
  const accepted = { completed: 0, blocked: 0, work: 0 };
  for (const state of combine(dimensions)) {
    const { status, accepted: id, next, role, permission, host, block, blockers } = state;
    const base = status === "completed" ? completed : LEFT;
    const text = withHandoff(withBlockers(setFields(base, { status, handoff_id: id, next_handoff_id: next, next_role: role }), blockers), BLOCKS[block](state));

    const ends = id === "HX-005" && next === "none" && role === "human-operator" && block === "clear";
    const right =
      (status === "completed" && ends && blockers === "None." && "completed") ||
      (status === "blocked" && ends && blockers !== "None." && "blocked") ||
      (status === "active" && id === "HX-005" && next === "HX-006" && role === "implementer" && permission === "writable" && host === "Claude Code" && block === "whole" && "work") ||
      undefined;
    const result = check(text);
    assert.equal(result.outcome, right, `${JSON.stringify(state)}: ${result.reason}`);
    if (right) accepted[right] += 1;

    // The new run gets the best state it could have, so that only the task can stop it.
    const fresh = ask(text, { handoff: "HX-004", kind: "closing", run: "run-1", since: 1, partial: false, project: CODE, from: hashOf("before"), expected: hashOf(text) });
    assert.ok(fresh.stop, `${JSON.stringify(state)}: a new run would ${fresh.action}`);
  }
  // Without a block, its permission and host change nothing.
  assert.deepEqual(accepted, { completed: 4, blocked: 4, work: 2 });
});
