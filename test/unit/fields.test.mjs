// Each field of the frontmatter and of the handoff has one exact form. Here each one is absent, empty,
// repeated and contradictory, before a review starts and before its reply is recorded.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { decide, readProject } from "../../src/rules.mjs";
import { parseTask, sectionText } from "../../src/task-file.mjs";
import { hashOf } from "../../src/task-store.mjs";
import { recordReview } from "../../src/task-text.mjs";
import { agentsFile, FREEZE, replyText, TASK_PATH, taskText } from "../support/project.mjs";

const project = readProject(agentsFile());
const CODE = { head: "main 1", refs: "1", index: "1", tracked: "1", untracked: "1" };
const TASK = taskText();
const REPLY = replyText("HX-004", "CHANGES_REQUESTED");
const ask = (text, { stored = false, state = null, start = null } = {}) =>
  decide({ run: "run-1", text, taskPath: TASK_PATH, replies: stored ? [{ handoff: "HX-004", text: REPLY }] : [], project, confirmedLimit: null, startLimits: start, state, code: CODE });
const record = (text, reply = REPLY) => {
  const decision = decide({ text, taskPath: TASK_PATH, replies: [{ handoff: "HX-004", text: reply }], project, confirmedLimit: null, startLimits: null, code: CODE });
  assert.equal(decision.action, "record", JSON.stringify(decision));
  return recordReview(text, { decision, reply, project, taskPath: TASK_PATH, today: "2026-03-04" });
};
const swap = (text, old, put) => {
  assert.equal(text.split(old).length, 2, `"${old}" is there once`);
  return text.replace(old, () => put);
};

/** Neither the review starts nor the stored reply is recorded, or both do. A refusal quotes `line`. */
function expect(text, goes, what, line = null) {
  for (const stored of [false, true]) {
    const decided = ask(text, { stored });
    if (goes) assert.equal(decided.action, stored ? "record" : "review", `${what}: ${JSON.stringify(decided)}`);
    else {
      assert.match(decided.stop?.code ?? `it goes on with ${decided.action}`, /^(entries|handoff|task)$/, what);
      if (line !== null) assert.ok(decided.stop.reason.includes(`"${line.trim()}"`), `${what}: ${decided.stop.reason}`);
    }
  }
}

describe("each field of the frontmatter", () => {
  // Another value of each field, and whether a run needs the field at all. The others are only written.
  const FIELDS = {
    protocol: { other: '"1.3.0"' },
    id: { other: "another" },
    status: { other: "completed", needed: true },
    phase: { other: "planning" },
    task_type: { other: "investigation", needed: true },
    current_role: { other: "planner" },
    next_role: { other: "implementer", needed: true },
    updated_at: { other: "2025-01-01" },
    handoff_id: { other: "HX-001", needed: true },
    next_handoff_id: { other: "HX-005", needed: true },
  };
  it("the table has every field of a task", () => assert.deepEqual(Object.keys(FIELDS), Object.keys(parseTask(TASK).meta)));

  for (const [name, { other, needed = false }] of Object.entries(FIELDS)) {
    const line = TASK.match(new RegExp(`^${name}: .*$`, "m"))[0];
    it(name, () => {
      expect(swap(TASK, `\n${line}\n`, "\n"), !needed, "absent");
      expect(swap(TASK, `\n${line}\n`, `\n${name}:\n`), !needed, "empty");
      expect(swap(TASK, `\n${line}\n`, `\n${line}\n${line}\n`), false, "repeated");
      expect(swap(TASK, `\n${line}\n`, `\n${line}\n${name}: ${other}\n`), false, "contradictory, the other one last");
      expect(swap(TASK, `\n${line}\n`, `\n${name}: ${other}\n${line}\n`), false, "contradictory, the other one first");
      expect(swap(TASK, `\n${line}\n`, `\n${line}\n${name}:\n`), false, "contradictory, with an empty one");
    });
  }

  it("a line that is no field, no comment and not blank is refused", () => {
    for (const line of ["next_handoff_id HX-005", "next_handoff_id:HX-005", " next_handoff_id: HX-005", "- next_handoff_id: HX-005", "next handoff id: HX-005", ": HX-005", "text"]) {
      const text = swap(TASK, "\nupdated_at", `\n${line}\nupdated_at`);
      expect(text, false, line);
      assert.match(parseTask(text).problems.join(), /is not `field: value`/, line);
    }
    for (const line of ["", "  ", "# next_handoff_id: HX-005", "  # A note.", "owner-note: any: text # and a comment"]) expect(swap(TASK, "\nupdated_at", `\n${line}\nupdated_at`), true, line);
  });

  it("a name that every object has is a field like the others", () => {
    for (const name of ["__proto__", "constructor", "toString"]) {
      expect(swap(TASK, "\nupdated_at", `\n${name}: one\nupdated_at`), true, name);
      const twice = swap(TASK, "\nupdated_at", `\n${name}: one\n${name}: two\nupdated_at`);
      expect(twice, false, name);
      assert.match(parseTask(twice).problems.join(), new RegExp(`has \`${name}\` more than once`));
    }
  });

  it("a comment never counts as a section, whether the real one is there or not", () => {
    for (const title of ["Acceptance Criteria", "Decisions", "Work Completed", "Evidence", "Review", "Blockers", "Next Action", "Next Handoff"]) {
      const commented = swap(TASK, "\nupdated_at", `\n## ${title}\nupdated_at`);
      expect(commented, true, title);
      assert.equal(sectionText(commented, title), sectionText(TASK, title), title);
      expect(swap(commented, `\n\n## ${title}\n`, `\n\n## Other\n`), false, `${title}, and no real one`);
    }
  });
});

describe("each part of the handoff", () => {
  const PARTS = {
    Host: { line: "- Host: Codex (bound by the repository)", other: "- Host: Claude Code", empty: "- Host:", needed: true },
    "Model and effort": { line: "- Model and effort: model-astra at medium effort", other: "- Model and effort: another at low effort", empty: "- Model and effort:" },
    Role: { line: "- Role: reviewer", other: "- Role: implementer", empty: "- Role:", needed: true },
    Handoff: { line: "- Handoff: HX-004", other: "- Handoff: HX-005", empty: "- Handoff:", needed: true },
    Permission: { line: "- Permission: read-only", other: "- Permission: writable", empty: "- Permission:", needed: true },
    Invocation: { line: "- Invocation: `$spartan`, passing the prompt block below as the argument", other: "- Invocation: `/spartan`", empty: "- Invocation:" },
    Open: { line: `Open \`${TASK_PATH}\` (handoff HX-004).`, other: "Open `spartan/tasks/0009-other.md` (handoff HX-004).", empty: "Open.", needed: true },
    "Act as": { line: "Act as reviewer. Review the implementation against the plan.", other: "Act as implementer.", empty: "Act as.", needed: true },
  };
  for (const [name, { line, other, empty, needed = false }] of Object.entries(PARTS)) {
    it(name, () => {
      // The model, the effort and the invocation are only advice there: the route comes from AGENTS.md.
      expect(swap(TASK, `\n${line}\n`, "\n"), !needed, "absent");
      expect(swap(TASK, `\n${line}\n`, `\n${empty}\n`), false, "empty", empty);
      for (const [what, lines] of [["repeated", [line, line]], ["contradictory, the other one last", [line, other]], ["contradictory, the other one first", [other, line]]]) {
        const text = swap(TASK, `\n${line}\n`, `\n${lines.join("\n")}\n`);
        expect(text, false, what, lines[1]);
        assert.match(ask(text).stop.code, /^handoff$/, what);
      }
    });
  }

  const inPrompt = (line, [before, after]) => swap(TASK, "\nReturn the structured result. Write nothing.\n", `\n${before}${line}${after}\n`);
  // Right after the two lines that start the prompt, in the middle, and in its last line.
  const PLACES = { "just after the start": ["", "\n\nReturn the result."], "in the middle": ["Read it first.\n", "\nReturn the result."], "in the last line": ["Return the result.\n\n", ""] };

  it("a line of the advisory block in another form is refused", () => {
    const lines = [
      "* Permission: writable", "Permission: writable", "- **Permission**: writable", "- **Permission:** writable", "1. Permission: writable", "  - permission: writable", "> - Permission: writable",
      '- "Permission": writable', "- 'Permission': writable", "- `Permission`: writable", "-  Permission: writable", "- Permission:  writable", "- Permission:writable", "- Permission : writable", "- permission: writable",
      "- Note: use another host.", "Use another host.", "Recommended execution (human decides):", "# Host", "-",
    ];
    for (const line of lines) expect(swap(TASK, "\n- Permission: read-only\n", `\n- Permission: read-only\n${line}\n`), false, line, line);
    expect(swap(TASK, "\nRecommended execution (human decides):\n", "\n"), true, "without its title");
    expect(swap(TASK, "\nRecommended execution (human decides):\n", "\nRecommended execution:\n"), false, "another title", "Recommended execution:");
    expect(swap(TASK, "\n- Permission: read-only\n", "\n\n- Permission: read-only  \n\n"), true, "blank lines, and spaces at the end");
  });

  it("the two lines that start the prompt have one form each", () => {
    const [open, act] = [PARTS.Open.line, "Act as reviewer. Review the implementation against the plan."];
    const opens = [
      `Open  \`${TASK_PATH}\` (handoff HX-004).`, `Open \`${TASK_PATH}\`  (handoff HX-004).`, `Open \`${TASK_PATH}\` (handoff HX-004)`, `Open \`${TASK_PATH} (handoff HX-004).`, `open \`${TASK_PATH}\` (handoff HX-004).`,
      `- ${open}`, `"${open}"`, `**${open}**`, `Please: ${open}`, `Open \`${TASK_PATH}\` (handoff HX-4).`, `${open} Read it.`, `Open \`./${TASK_PATH}\` (handoff HX-004).`,
    ];
    for (const line of opens) expect(swap(TASK, `\n${open}\n`, `\n${line}\n`), false, line);
    expect(swap(TASK, `\n${open}\n`, `\nOpen ${TASK_PATH} (handoff HX-004).\n`), true, "without backticks");
    const acts = ["act as reviewer. Review.", "Act  as reviewer. Review.", "Act as reviewer: review.", "Act as reviewer, and review.", "Act as the reviewer. Review.", "Act as **reviewer**. Review.", "- Act as reviewer. Review.", '"Act as reviewer." Review.', "Act as reviewer-like. Review.", "Act as somebody. Review.", "Review it."];
    for (const line of acts) expect(swap(TASK, `\n${act}\n`, `\n${line}\n`), false, line, line);
    expect(swap(TASK, `\n${act}\n`, `\n"Act as reviewer."\n${act.replace("reviewer", "implementer")}\n`), false, "a quoted role before another one", '"Act as reviewer."');
    expect(swap(TASK, `\n${open}\n`, `\n"${open}"\n${open.replace("0002-last-items", "0009-other")}\n`), false, "a quoted path before another one");
  });

  it("a line of the prompt that starts as a part of the handoff is refused, with any value", () => {
    const lines = [
      "Open `spartan/tasks/0009-other.md`.", "Open `spartan/tasks/0009-other.md` (handoff HX-005).", 'Open "spartan/tasks/0009-other.md".', "Open the task `spartan/tasks/0009-other.md`.", "Open it (handoff HX-005).",
      "- Permission: writable", '"Permission": writable', '- "Permission": writable', "**Role:** implementer", "Handoff: HX-005", "Host: Claude Code", "Host: Antigravity", "Model and effort: another at low effort", "- Invocation: `/spartan`",
      "Host: the name that the request has.", "- role: admin", "Role: what the account may do.", "Permission: asked only once.", "- invocation: lazy", "Permission:",
      '"Act as implementer."', "'Act as implementer.'", "“Act as implementer.”", "`Act as implementer.`", "Act as implementer", "Act as an *implementer*.",
    ];
    for (const line of lines) for (const [where, place] of Object.entries(PLACES)) expect(inPrompt(line, place), false, `${where}: ${line}`, line);
    for (const role of ["human-operator", "investigator", "planner", "implementer", "reviewer", "independent-reviewer", "verifier", "arbiter"]) {
      for (const line of [`Act as ${role}.`, `- Act as **${role}**`, `Act as the ${role}.`, `> Act as a "${role}", and go on.`]) expect(inPrompt(line, PLACES["in the middle"]), false, line, line);
    }
  });

  it("a text in the middle of a line is out of scope, and so is one that only looks alike", () => {
    const advisory = {
      Host: ["- Host: Codex (to act as reviewer)", "- Host: Codex (the Host: of this repository, not Claude Code)"],
      "Model and effort": ["- Model and effort: model-astra at medium effort (Role: and Permission: do not change it)"],
      Invocation: ["- Invocation: `$spartan`, passing the prompt that starts with Open `spartan/tasks/0002-last-items.md` (handoff HX-004) and says Act as reviewer"],
    };
    const prompt = [
      "The header Host: codex.example.com is refused.", "The menu has Role: reviewer for each person.", "The entry says Handoff: HX-003.", "The dialog shows Permission: writable.", "Hosts: two of them.", "Role-based: no.",
      "Open `src/last-items.mjs` and read it.", "Do not open `spartan/tasks/0009-other.md` (handoff HX-003).", "Then open `spartan/tasks/0009-other.md` (handoff HX-005).", "The button must open `the list` (handoff to the next screen).", "Opened: `spartan/tasks/0009-other.md`.",
      "Make the adapter act as a proxy.", "Act as a proxy does.", "Act as before.", "Act as reviewer-like accounts do.", "Do not act as implementer.", "Then act as implementer.", "Please act as implementer.", "The account can now act as reviewer.", "Read it. Act as implementer: correct it.",
      // Marks that are not taken away from the start of a line of the prompt.
      "## Role: implementer", "[ ] Act as implementer.",
    ];
    for (const [name, lines] of Object.entries(advisory)) for (const line of lines) expect(swap(TASK, `\n${PARTS[name].line}\n`, `\n${line}\n`), true, line);
    for (const line of prompt) for (const [where, place] of Object.entries(PLACES)) expect(inPrompt(line, place), true, `${where}: ${line}`);
  });

  it("three backticks with others on the same line open no block", () => {
    const line = "```HX-003``` was the last one.";
    expect(swap(TASK, "\n## Next Handoff\n", `\n## Next Handoff\n\n${line}\n`), true, "before the blocks");
    expect(`${TASK}\n${line}\n`, true, "after them");
  });

  it("one block, three, or a second one that is not closed", () => {
    const end = TASK.lastIndexOf("\n```\n");
    const cases = { "the second is not closed": `${TASK.slice(0, end)}\n`, "a third": `${TASK}\n\`\`\`text\nMore.\n\`\`\`\n`, "a third, not closed": `${TASK}\n\`\`\`text\nMore.\n`, "only the first": TASK.slice(0, TASK.lastIndexOf("```text")) };
    for (const [what, text] of Object.entries(cases)) expect(text, false, what);
  });

  it("the closing handoff is read in the same way", () => {
    const text = record(TASK, replyText("HX-004", "APPROVED"));
    const state = (now) => ({ handoff: "HX-004", kind: "closing", run: "run-1", since: 1, project: CODE, partial: false, from: hashOf("before"), expected: hashOf(now) });
    assert.equal(ask(text, { state: state(text) }).action, "close");
    const twice = swap(text, "\n- Permission: writable\n", "\n- Permission: writable\n- Permission: read-only\n");
    assert.equal(ask(twice, { state: state(twice) }).stop?.code, "handoff");
  });
});

describe("what a record writes", () => {
  it("the empty findings of an earlier entry stay, and only those of the template give way", () => {
    const EMPTY = "Findings:\n\n- None recorded.";
    const earlier = taskText({ details: `${EMPTY}\n\nExecution: Codex.` });
    const text = swap(earlier, "The review headings below are protected state.", EMPTY);
    for (const [given, left] of [[earlier, 1], [text, 1]]) {
      for (const eol of ["\n", "\r\n"]) {
        const review = sectionText(record(given.replaceAll("\n", eol)), "Review");
        assert.equal(review.split(/Findings:\r?\n\r?\n- None recorded\./).length - 1, left);
        assert.match(review, /### Plan review 1 of 3, HX-002: APPROVED\r?\n\r?\nFindings:\r?\n\r?\n- None recorded\./);
      }
    }
  });

  it("the first limit goes before a change, in every form in which a change is read", () => {
    const change = "Implementation review limit change: 3 to 5, from review 2 (source: human override, operator: owner, reason: test, reviews counted: 0, policy: review-v1)";
    for (const form of ["- *", "* *", "+ *", "1. *", "1) *", "12. *", "*", "  - *", "- `*`", "`*`"]) {
      const line = form.replace(/\*(`?)$/, `${change}$1`);
      const text = taskText({ limits: [line] });
      assert.equal(parseTask(text).limits.at(-1).limit, 5, form);
      const decision = decide({ text, taskPath: TASK_PATH, replies: [{ handoff: "HX-004", text: REPLY }], project, confirmedLimit: 5, startLimits: null, code: CODE });
      assert.equal(decision.action, "record", `${form}: ${JSON.stringify(decision)}`);
      const after = parseTask(recordReview(text, { decision, reply: REPLY, project, taskPath: TASK_PATH, today: "2026-03-04" }));
      assert.deepEqual(after.problems, [], form);
      assert.deepEqual(after.limits.slice(-2).map(({ raw }) => raw), [FREEZE, line.trim()], form);
    }
  });
});
