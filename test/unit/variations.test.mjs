// Every way of writing a line that the workflow reads. Each one is read in its exact form, or the text is
// refused with that line quoted, or README.md declares it out of scope. No line is ignored, and none
// disappears.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { readSummary } from "../../src/replies.mjs";
import { checkClosed, decide, readProject } from "../../src/rules.mjs";
import { isOnlyLaterLimitChange, parseTask, sectionText } from "../../src/task-file.mjs";
import { hashOf } from "../../src/task-store.mjs";
import { blockCorrection, issueReview, recordReview, resumeCorrection, stopCorrection } from "../../src/task-text.mjs";
import { complete, setFields, summaryText } from "../support/agents.mjs";
import { addDecision, agentsFile, envelope, FREEZE, limitChange, replyText, TASK_PATH, taskText } from "../support/project.mjs";

const project = readProject(agentsFile());
const CODE = { head: "main 1", refs: "1", index: "1", tracked: "1", untracked: "1" };
const today = "2026-03-04";
const TASK = taskText();
const ask = (text, { reply = null, state = null } = {}) =>
  decide({ run: "run-1", text, taskPath: TASK_PATH, replies: reply ? [{ handoff: "HX-004", text: reply }] : [], project, confirmedLimit: null, startLimits: null, state, code: CODE });
const swap = (text, old, put) => {
  assert.equal(text.split(old).length, 2, `"${old}" is there once`);
  return text.replace(old, () => put);
};
const quotes = (reason, text) => text.split("\n").some((line) => line.trim() !== "" && reason.includes(`"${line.trim()}"`));

/** The text is refused with one of the lines of `added` quoted. */
function refused(text, added, code = /^(entries|handoff)$/) {
  const { stop } = ask(text);
  assert.match(stop?.code ?? "it goes on", code, added);
  assert.ok(quotes(stop.reason, added), `${JSON.stringify(added)} is not quoted: ${stop.reason}`);
}

// What Markdown or a quotation puts before the words of a line, and what closes it after them.
const MARKS = { "": "", " ": "", "  ": "", "> ": "", ">": "", "- ": "", "-": "", "* ": "", "+ ": "", "1. ": "", "2)": "", '"': '"', "“": "”", "'": "'", "‘": "’", "**": "**", _: "_", "`": "`", "- **": "**", '> - "': '"', "```": "```" };
const DEEP = { "    ": "", "\t": "" };
// The same around one word or a path in the middle of a line.
const INLINE = { "": "", "`": "`", '"': '"', "'": "'", "“": "”", "‘": "’", "*": "*", _: "_", "**": "**", __: "__", "***": "***", "**`": "`**", "_`": "`_", '"`': '`"' };
const SPACES = [" ", "  ", "\t"];
/** Every way of writing `(handoff <id>)` with those marks around the word, the identifier, both or the whole. */
const REFERENCES = (id) => [
  ...new Set([
    ...around(INLINE, id).map((one) => `(handoff ${one})`),
    ...around(INLINE, "handoff").flatMap((word) => [`(${word} ${id})`, `( ${word}\t${id} )`]),
    ...around(INLINE, `handoff ${id}`).map((both) => `(${both})`),
    ...around(INLINE, `(handoff ${id})`),
  ]),
];
const around = (marks, words) => Object.entries(marks).map(([before, after]) => `${before}${words}${after}`);
const inCases = (words) => [words, words.toLowerCase(), words.toUpperCase()];
/** The words in every case, with every space between them and with every mark around them. */
const variations = (words, { marks = { ...MARKS, ...DEEP }, spaces = SPACES } = {}) =>
  new Set(inCases(words).flatMap((one) => spaces.flatMap((space) => around(marks, one.replaceAll(" ", space)))));

describe("the variations of each line that the workflow reads", () => {
  it("`Open`, `Act as` and the fields, in the prompt", () => {
    const words = ["Open spartan/tasks/0009-other.md now", "Open `x` (handoff HX-005)", "Act as implementer.", "Act as the implementer", "Host: Codex", "Model and effort: a", "Role: reviewer", "Handoff: HX-004", "Permission: read-only", "Invocation: x"];
    let count = 0;
    for (const word of words) {
      const spaces = /^(Open|Act)/.test(word) ? [...SPACES, "\n"] : SPACES;
      for (const line of variations(word, { spaces })) {
        // A line break before a value leaves nothing that a line starts with.
        refused(swap(TASK, "\nReturn the structured result.", `\n${line}\n\nReturn the structured result.`), line);
        count += 1;
      }
    }
    assert.ok(count > 2000, `${count}`);
    const inline = ["**Act** as implementer.", "*Act as* implementer.", "`Act as` `implementer`", "**Act** *as* the implementer", "`Open` `spartan/tasks/0009-other.md`", "**Open** it (handoff HX-005)", "**Model** and effort: a", "__Permission__: x"];
    for (const line of inline) refused(swap(TASK, "\nReturn the structured result.", `\n${line}\n\nReturn the structured result.`), line);
  });

  it("the fields, in the advisory block: only the exact form is read", () => {
    const words = { Host: "Codex (bound by the repository)", Role: "reviewer", Handoff: "HX-004", Permission: "read-only" };
    for (const [name, value] of Object.entries(words)) {
      const exact = `- ${name}: ${value}`;
      for (const line of [...variations(`${name}: ${value}`), `-  ${name}: ${value}`, `- ${name}:  ${value}`, `- ${name}:${value}`]) {
        if (line === exact) continue;
        refused(swap(TASK, `\n${exact}\n`, `\n${line}\n`), line);
        refused(swap(TASK, `\n${exact}\n`, `\n${exact}\n${line}\n`), line);
      }
    }
  });

  it("an entry in `## Review`, whatever its marks, its level and its spaces", () => {
    const titles = ["Implementation review 1 of 3, HX-003: APPROVED", "Plan arbitration, HX-003: APPROVED", "Implementation review of HX-003", "Plan reviews"];
    const levels = ["#", "##", "###", "####", "######", ""].flatMap((level) => (level === "" ? [""] : ["", " ", "  ", "\t"].map((space) => `${level}${space}`)));
    let count = 0;
    for (const title of titles) {
      for (const level of levels) {
        for (const line of variations(`${title}`, { spaces: [" ", "  "] })) {
          for (const whole of new Set([`${level}${line}`, ...around(DEEP, `${level}${line}`)])) {
            const text = swap(TASK, "\n## Blockers\n", `\n${whole}\n\n## Blockers\n`);
            if (/^### (Implementation review 1 of 3|Plan arbitration), HX-003: APPROVED$/.test(whole)) assert.equal(parseTask(text).entries.length, 2);
            else if (/^##(?!#)\s/.test(whole) && !/HX-/i.test(whole)) continue; // the heading of another section
            else refused(text, whole, /^entries$/);
            count += 1;
          }
        }
      }
    }
    assert.ok(count > 5000, `${count}`);
    for (const line of ["# Notes", "#Notes", "###Notes", "### Notes", "    ### Notes", "\t###Notes", "#1 is corrected."]) {
      refused(swap(TASK, "\n## Blockers\n", `\n${line}\n\n## Blockers\n`), line, /^entries$/);
    }
    for (const line of ["#### Notes", "#####Notes", "The plan review said it.", "- F1: see implementation review 1 of 3, HX-003: APPROVED", "> ### Notes", "Execution: Codex.", "```\n### Implementation review 9 of 9, HX-099: APPROVED\n```"]) {
      assert.equal(ask(swap(TASK, "\n## Blockers\n", `\n${line}\n\n## Blockers\n`)).action, "review", line);
    }
  });

  it("an approval that cannot be read does not start the phase again", () => {
    const approved = taskText({ accepted: "HX-004", next: "HX-005", entries: ["### Implementation review 1 of 3, HX-004: APPROVED"] });
    assert.equal(ask(approved).stop.code, "state");
    const lost = swap(approved, "### Implementation review", "###Implementation review");
    refused(lost, "###Implementation review 1 of 3, HX-004: APPROVED", /^entries$/);
  });

  it("an entry outside `## Review`: a heading, or a line that ends as an entry does", () => {
    const put = (line) => swap(TASK, "\n## Evidence\n", `\n${line}\n\n## Evidence\n`);
    const title = "Implementation review 1 of 3, HX-003";
    const verdicts = ["APPROVED", "CHANGES_REQUESTED", "BLOCKED", "PENDING", "APPROVE", "CHANGES"];
    const lines = verdicts.flatMap((verdict) => [...variations(`${title}: ${verdict}`, { marks: MARKS, spaces: [" ", "  "] }), `**${title}:** ${verdict}`, `- **${title}: ${verdict}** `]);
    const headings = ["#", "##", "###", "######"].flatMap((level) => around({ "": "", "> ": "", "- ": "", "1. ": "", " ": "", "   ": "" }, `${level} Plan review of HX-003`));
    for (const line of [...lines, ...headings, "###Implementation review HX-003", "> - ### Implementation arbitration, HX-003"]) refused(put(line), line, /^entries$/);
    const prose = [
      "- Plan review HX-001 adopted and the plan corrected in one planner round.", "- Implementation review 1 of 1 (HX-004) requested changes. No other review fits.", "Implementation review HX-003 adopted.", "- Plan arbitration HX-003 adopted: BLOCKED. The task stopped.",
      `    ${title}: APPROVED`, `\t- ${title}: APPROVED`, "    ### Implementation review 1 of 3, HX-003: APPROVED", "- See implementation review 1 of 3, HX-003: APPROVED", "Implementation review: APPROVED", "### Plan review",
      `\`\`\`text\n### ${title}: APPROVED\n\`\`\``,
    ];
    for (const line of prose) assert.equal(ask(put(line)).action, "review", line);
  });

  it("the `Verdict:` line, alone and beside another one", () => {
    const exact = "Verdict: PENDING";
    for (const words of [exact, "Verdict: APPROVED", "Verdict: DONE", "Verdict:"]) {
      for (const line of new Set([...variations(words), `**Verdict:** PENDING`, "### Verdict: PENDING", "Verdict:PENDING", "Verdict: PENDING (first)", "Verdict : PENDING", "Verdict: APPROVE"])) {
        if (!/^Verdict: (PENDING|APPROVED)$/.test(line)) refused(swap(TASK, `\n${exact}\n`, `\n${line}\n`), line, /^entries$/);
        const both = ask(swap(TASK, `\n${exact}\n`, `\n${exact}\n\n${line}\n`)).stop;
        assert.equal(both?.code, "entries", line);
      }
    }
    assert.equal(ask(swap(TASK, `\n${exact}\n`, `\n${exact}\n\nThe verdict: see below.\n\`\`\`\nVerdict: APPROVED\n\`\`\`\n`)).action, "review");
    assert.equal(ask(swap(TASK, "\n- Finding with", "\nVerdict: APPROVED\n- Finding with")).action, "review", "below an entry, it is text of the review");
  });

  it("a limit record is read, or it stops the run", () => {
    const [record, change] = ["Implementation review limit: 3 (source: project `AGENTS.md`, `Review cycles: 3`, policy: review-v1)", limitChange(3, 5, 2).slice(2)];
    for (const [words, limit] of [[record, 3], [change, 5]]) {
      // The words as they are, on a line of their own or as an item of any list, also in inline code.
      const exact = [words, ` ${words}`, `  ${words}`, `    ${words}`, `\t${words}`, `- ${words}`, `* ${words}`, `+ ${words}`, `1. ${words}`, `\`${words}\``, `2) ${words}`, `  - ${words}`, `- \`${words}\``, `${words}.`, `${words}  `];
      const spoiled = [words.replace(":", ""), words.replace("limit", "limits"), words.replace("policy", "rule"), words.replace(")", ""), words.slice(0, 27), `${words} And more.`, `> - ${words}`, `- - ${words}`, `- **${words}**`, `- _${words}_`, `"\`${words}\`"`];
      const lines = new Set([...exact, ...variations(words, { spaces: [" "] }), ...spoiled, words.replace(" review", "  review"), words.replace("review ", "review\t"), `### ${words}`]);
      const read = [];
      for (const line of lines) {
        const text = addDecision(line)(TASK);
        const { problems, limits } = parseTask(text);
        if (problems.length > 0) refused(text, line, /^entries$/);
        else {
          read.push(line);
          assert.deepEqual([limits.at(-1).phase, limits.at(-1).limit], ["implementation", limit], line);
        }
      }
      assert.deepEqual(read.sort(), exact.sort());
      assert.ok(lines.size > 80, `${lines.size}`);
    }
    for (const line of ["- **D2.** The implementation review limit is 5.", "- The limit.", `\`\`\`text\n${change}\n\`\`\``]) assert.equal(ask(addDecision(line)(TASK)).action, "review", line);
  });

  it("a prompt that was already accepted, anywhere outside `## Review`", () => {
    const put = (line) => swap(TASK, "\n## Evidence\n", `\n${line}\n\n## Evidence\n`);
    const says = /The prompt of HX-00\d is still in the file, and that handoff was already accepted/;
    for (const path of [TASK_PATH, `./${TASK_PATH}`, `\`${TASK_PATH}\``, `"./${TASK_PATH}"`]) {
      for (const line of variations(`Open ${path} (handoff HX-003).`, { marks: MARKS, spaces: [...SPACES, "\n"] })) {
        if (line.startsWith("```") && line.includes("\n")) continue; // it opens a code block, and the rest of the task is in it
        for (const text of [put(line), put(`\`\`\`\`text\n${line}\n\`\`\`\``)]) {
          const { stop } = ask(text);
          assert.equal(stop?.code, "handoff", line);
          assert.match(stop.reason, says, line);
        }
      }
    }
    assert.match(ask(put(`**Open** \`${TASK_PATH}\` (handoff HX-003).`)).stop?.reason ?? "it goes on", says);
    for (const line of [`    Open \`${TASK_PATH}\` (handoff HX-003).`,`\tOpen \`${TASK_PATH}\` (handoff HX-003).`, `Do not open \`${TASK_PATH}\` (handoff HX-003).`, "Open `spartan/tasks/0009-other.md` (handoff HX-003).", `Open \`${TASK_PATH}\`.`]) {
      assert.equal(ask(put(line)).action, "review", line);
    }
  });

  it("a prompt that was already accepted, with marks around its path, the word `handoff`, the identifier or all of them", () => {
    const put = (line) => swap(TASK, "\n## Evidence\n", `\n${line}\n\n## Evidence\n`);
    let count = 0;
    for (const path of [...around(INLINE, TASK_PATH), ...around(INLINE, `./${TASK_PATH}`)]) {
      for (const reference of REFERENCES("HX-003")) {
        for (const space of [...SPACES, "\n"]) {
          const line = `Open${space}${path}${space}${reference}.`;
          const { stop } = ask(put(line));
          assert.match(stop?.reason ?? "it goes on", /The prompt of HX-003 is still in the file/, line);
          count += 1;
        }
      }
    }
    assert.equal(count, 2 * Object.keys(INLINE).length * REFERENCES("HX-003").length * 4);
  });

  it("the path of a prompt stays whole when it has `_` in it, whatever is around it", () => {
    for (const path of ["spartan/tasks/0002-last_items.md", "spartan/tasks/0002-__last___items__.md", "spartan/my_tasks_/0002-a.md"]) {
      for (const written of around(INLINE, path)) {
        for (const reference of REFERENCES("HX-003")) {
          const { prompts } = parseTask(swap(TASK, "\n## Evidence\n", `\nOpen ${written} ${reference}.\n\n## Evidence\n`));
          assert.deepEqual(prompts[0], { path, handoff: "HX-003" }, `${written} ${reference}`);
        }
      }
    }
  });

  it("another prompt in the text of the pending one, with marks around its path or in its reference", () => {
    const put = (line) => swap(TASK, "\nReturn the structured result.", `\n${line}\n\nReturn the structured result.`);
    for (const path of around(INLINE, "spartan/tasks/0009-other.md")) refused(put(`Open ${path} now.`), `Open ${path} now.`, /^handoff$/);
    for (const path of around(INLINE, "x_y")) {
      for (const reference of REFERENCES("HX-005")) refused(put(`Open ${path} ${reference}.`), `Open ${path} ${reference}.`, /^handoff$/);
    }
    assert.equal(ask(put("Open `the list` (handoff to the next screen).")).action, "review");
  });

  it("a label of the summary", () => {
    const good = summaryText("HX-004");
    const read = (text) => readSummary(text, "HX-004");
    for (const label of ["SPARTAN-RESULT: DONE", "SPARTAN-WORK-COMPLETED:", "SPARTAN-EVIDENCE:", "SPARTAN-BLOCKER: None.", "SPARTAN-END: HX-004", "SPARTAN-NOTE: x", "SPARTAN-"]) {
      for (const line of [...variations(label), ...variations(`## ${label}`, { marks: { "": "", "> ": "" } })]) {
        const isCode = /^\W*`/.test(line);
        const isLabel = /^SPARTAN-BLOCKER:\s+(?:None|NONE)\.$/.test(line);
        const [inWork, atEnd] = [read(swap(good, "\nSPARTAN-EVIDENCE:", `\n${line}\nSPARTAN-EVIDENCE:`)), read(swap(good, "\nSPARTAN-END:", `\n${line}\nSPARTAN-END:`))];
        assert.equal(inWork.ok, isCode, `${line}: ${inWork.reason}`);
        assert.equal(atEnd.ok, isCode || isLabel, `${line}: ${atEnd.reason}`);
        if (isCode) assert.ok(inWork.work.includes(line) && atEnd.evidence.includes(line));
      }
    }
    for (const line of ["- It prints SPARTAN-END: HX-004 there.", "- `SPARTAN-RESULT:` is read.", "The SPARTAN-EVIDENCE: label."]) assert.ok(read(swap(good, "\nSPARTAN-EVIDENCE:", `\n${line}\nSPARTAN-EVIDENCE:`)).ok, line);
  });

  it("a fence around the summary, and only that one, is taken away", () => {
    const good = summaryText("HX-004");
    const read = (text) => readSummary(text, "HX-004").ok;
    for (const [open, close] of [["```text", "```"], ["~~~", "~~~"], ["````", "`````"]]) assert.ok(read(`It is done.\n\n${open}\n${good}\n${close}\n`), open);
    for (const text of [`${good}\n\`\`\``, `~~~\n${good}\n\`\`\``, `\`\`\`\`\n${good}\n\`\`\``, `\`\`\`text\nAn example.\n\`\`\`\n${good}\n\`\`\``, `Three \`\`\`backticks\`\`\` here.\n${good}\n\`\`\``]) assert.ok(!read(text), text);
  });

  it("the last fence stays when the one around the summary closed before it", () => {
    const good = summaryText("HX-004");
    const within = (...lines) => swap(good, "\nSPARTAN-EVIDENCE:", `\n${lines.join("\n")}\nSPARTAN-EVIDENCE:`);
    const read = (summary, open, close) => readSummary(`It is done.\n\n${open}\n${summary}\n${close}\n`, "HX-004").ok;
    // It closed, alone or with another block after it.
    assert.ok(!read(within("```"), "```text", "```"));
    assert.ok(!read(within("~~~", "Text."), "~~~", "~~~"));
    assert.ok(!read(within("```", "", "```text", "Text."), "```text", "```"));
    assert.ok(!read(within("````"), "```", "```"));
    // It is still open: a shorter fence, the other mark, or one with text after it closes nothing.
    for (const lines of [["```js", "text"], ["~~~"], ["```", "text", "```"]]) assert.ok(read(within(...lines), "````text", "````"), lines.join());
  });
});

describe("the end of a closing round", () => {
  const REPLY = replyText("HX-004", "APPROVED");
  const opened = recordReview(TASK, { decision: ask(TASK, { reply: REPLY }), reply: REPLY, project, taskPath: TASK_PATH, today });
  const closing = ask(opened, { reply: REPLY, state: { handoff: "HX-004", kind: "closing", run: "run-1", since: 1, partial: false, project: CODE, from: hashOf("before"), expected: hashOf(opened) } });
  const completed = complete(opened, "HX-005");
  const close = (section) => checkClosed({ before: opened, after: completed.replace(/(## Next Handoff\n\n)[\s\S]*$/, () => `## Next Handoff\n\n${section}\n`), decision: closing, taskPath: TASK_PATH, host: "Claude Code" });
  const blocks = (path) => envelope("HX-001", { taskPath: path }).replaceAll(/^- Handoff.*\n| \(handoff HX-001\)/gm, "");
  const OTHER = "spartan/tasks/0009-other.md";

  it("the suggestion may come after another line, and other work is no reopening", () => {
    assert.equal(closing.action, "close");
    for (const before of ["Non-binding suggestion:", "No proposal is outstanding.\n\nNon-binding suggestion, for later:"]) {
      assert.deepEqual(close(`${before}\n\n${blocks(OTHER)}`), { ok: true, outcome: "completed" }, before);
    }
    for (const before of ["", "A suggestion:", "This is a Non-binding suggestion:"]) assert.match(close(`${before}\n\n${blocks(OTHER)}`).reason ?? "accepted", /still holds a block/, before);
    assert.match(close(`Non-binding suggestion:\n\n${blocks(OTHER)}\n\nAfter HX-005.`).reason, /still names a handoff/);
  });

  it("no block opens this task again, whatever its spaces, case, quotes or `./`", () => {
    const paths = [TASK_PATH, `./${TASK_PATH}`, TASK_PATH.toUpperCase()];
    for (const path of paths) {
      for (const written of around(INLINE, path)) {
        for (const space of [" ", "  ", "\t", "\n", "\r\n", " \n "]) {
          for (const verb of ["Open", "open", "OPEN", "- Open", "Then open", "Re-open", "**Open**", "_Open_", "`Open`"]) {
            const line = `${verb}${space}${written}`;
            const section = swap(blocks(OTHER), `Open \`${OTHER}\``, line);
            assert.match(close(`Non-binding suggestion:\n\n${section}`).reason ?? "accepted", /still holds a block/, JSON.stringify(line));
          }
        }
      }
    }
  });

  it("three backticks on one line open no block, and only a block is looked at", () => {
    for (const text of ["The last one was ```this```.", "```this``` was the last one.", `Do not open \`${TASK_PATH}\` again.`, `Non-binding suggestion: do not open \`${TASK_PATH}\`.\n\n${blocks(OTHER)}`]) assert.equal(close(text).ok, true, text);
    for (const text of ["```text\nMore.\n```", "~~~\nMore.\n~~~", "```text\nMore."]) assert.match(close(text).reason ?? "accepted", /still holds a block/, text);
  });
});

describe("nothing disappears", () => {
  const PLAIN = "A mark that stays.";
  const GAPS = { plain: PLAIN, "in a code block": `\`\`\`text\n${PLAIN}\n\`\`\``, "in a list": `- ${PLAIN}` };
  const REPLIES = { "changes requested": ["CHANGES_REQUESTED", []], "at the limit": ["CHANGES_REQUESTED", [FREEZE.replaceAll("3", "1")]], approved: ["APPROVED", []], blocked: ["BLOCKED", []] };
  const EMPTY = "Findings:\n\n- None recorded.";
  // The task of the protocol's template, before its first entry, and one with everything.
  const TEXTS = {
    template: (options) => taskText(options).replace("The review headings below are protected state.", () => EMPTY),
    full: (options) => taskText({ ...options, blockers: "- The release waits.\n\n- And the notes." }),
  };
  const owned = /^## (Next Action|Next Handoff)$/;

  /**
   * The text with `mark` in each of the gaps between its lines, outside the parts that the workflow
   * replaces whole. `place` is the section of the gap, `gap` tells the lines around it, and `breaks` that
   * the mark has no place there: in the frontmatter, or a code block inside another one.
   */
  function* gaps(text, mark) {
    const lines = text.split("\n");
    let place = "frontmatter";
    let isInBlock = false;
    for (let i = 1; i < lines.length; i += 1) {
      const last = lines[i - 1];
      if (/^##? /.test(last) || (i > 1 && last === "---")) place = last;
      if (last.startsWith("```")) isInBlock = !isInBlock;
      const breaks = place === "frontmatter" || (isInBlock && mark.startsWith("```"));
      if (!owned.test(place) && !owned.test(lines[i])) yield { place, breaks, gap: `"${last}" and "${lines[i]}"`, marked: [...lines.slice(0, i), mark, ...lines.slice(i)].join("\n") };
    }
  }
  const stays =(after, what) => assert.ok(after.includes(PLAIN), `the mark is gone: ${what}`);

  for (const [name, [verdict, limits]] of Object.entries(REPLIES)) {
    it(`the record of a review, ${name}`, () => {
      const reply = replyText("HX-004", verdict);
      for (const [kind, make] of Object.entries(TEXTS)) {
        for (const [form, mark] of Object.entries(GAPS)) {
          const recorded = [];
          for (const { place, breaks, gap, marked } of gaps(make({ limits }), mark)) {
            const what = `${kind}, ${form}, between ${gap}`;
            const decision = ask(marked, { reply });
            assert.equal(decision.action ?? "stop", breaks ? "stop" : "record", `${what}: ${decision.stop?.reason}`);
            if (decision.stop) continue;
            const written = recordReview(marked, { decision, reply, project, taskPath: TASK_PATH, today });
            stays(written, what);
            if (form === "in a code block") assert.ok(written.includes(mark), what);
            if (place === "## Review") recorded.push(gap);
          }
          // The empty findings of the template, which the record takes away when nothing is between their lines.
          const placeholder = ['"Verdict: PENDING" and ""', '"" and "Findings:"', '"Findings:" and ""', '"" and "- None recorded."', '"- None recorded." and ""'];
          if (kind === "template") assert.deepEqual(placeholder.filter((gap) => !recorded.includes(gap)), [], form);
        }
      }
    });
  }

  it("the end of a correction, the block of a stop and the write that clears it", () => {
    const reply = replyText("HX-004", "CHANGES_REQUESTED");
    const decision = ask(TASK, { reply });
    const correction = { handoff: "HX-004", nextHandoff: "HX-005", number: 1, limit: 3, verdict: "CHANGES_REQUESTED" };
    const request = { decision: correction, project, taskPath: TASK_PATH, today };
    const halfway = recordReview(TASK, { decision, reply, project, taskPath: TASK_PATH, today });
    const summary = readSummary(summaryText("HX-004"), "HX-004");
    const stopped = stopCorrection(halfway, { handoff: "HX-004", code: "settings", reason: "A setting.", confirmed: true, today });
    const sections = ["# Last items", "## Objective", "## Acceptance Criteria", "## Decisions", "## Work Completed", "## Evidence", "## Review"];
    for (const [form, mark] of Object.entries(GAPS)) {
      const [ended, resumed] = [new Set(), new Set()];
      for (const { place, breaks, gap, marked } of gaps(halfway, mark)) {
        const what = `${form}, between ${gap}`;
        const { problems } = parseTask(marked);
        assert.equal(problems.length > 0, breaks,`${what}: ${problems}`);
        if (problems.length > 0) continue;
        ended.add(place);
        const writes = [issueReview(marked, { ...request, summary }), blockCorrection(marked, { ...request, summary, reason: "It waits." }), stopCorrection(marked, { handoff: "HX-004", code: "settings", reason: "A setting.", confirmed: true, today })];
        writes.forEach((written, i) => stays(written, `write ${i}, ${what}`));
      }
      for (const { place, breaks, gap, marked } of gaps(stopped, mark)) {
        const what = `resume, ${form}, between ${gap}`;
        const again = ask(marked, { reply, state: { handoff: "HX-004", kind: "stopped", run: "run-1", since: 1, partial: true, project: CODE, from: hashOf("before"), expected: hashOf(marked), after: marked } });
        // With a line of another hand beside it, the block is not only the one that the workflow made.
        assert.equal(again.action ?? "stop", breaks || place === "## Blockers" ? "stop" : "resume", `${what}: ${again.stop?.reason}`);
        if (again.stop) continue;
        resumed.add(place);
        stays(resumeCorrection(marked, { decision: again, today }), what);
      }
      assert.deepEqual([...resumed].filter((place) => place !== "---"), sections, form);
      assert.deepEqual([...ended].filter((place) => place !== "---"), [...sections, "## Blockers"], form);
    }
  });

  it("between the labels of a summary", () => {
    const texts = [summaryText("HX-004"), summaryText("HX-004", { result: "BLOCKED", blocker: "An API is missing." }), summaryText("HX-004", { blocker: "None." })];
    // The part of the summary in which a mark after each line stays, or null when the summary is refused.
    const PLACES = [
      { "SPARTAN-RESULT: DONE": null, "SPARTAN-WORK-COMPLETED:": "work", "- F1: a count of 0 returns an empty list.": "work", "SPARTAN-EVIDENCE:": "evidence", "- `npm test`: 2 passed.": "evidence", "SPARTAN-END: HX-004": null },
      { "SPARTAN-RESULT: BLOCKED": null, "SPARTAN-WORK-COMPLETED:": "work", "- F1: a count of 0 returns an empty list.": "work", "SPARTAN-EVIDENCE:": "evidence", "- `npm test`: 2 passed.": "evidence", "SPARTAN-BLOCKER:": "blocker", "An API is missing.": "blocker", "SPARTAN-END: HX-004": null },
      { "SPARTAN-RESULT: DONE": null, "SPARTAN-WORK-COMPLETED:": "work", "- F1: a count of 0 returns an empty list.": "work", "SPARTAN-EVIDENCE:": "evidence", "- `npm test`: 2 passed.": "evidence", "SPARTAN-BLOCKER:": null, "None.": null, "SPARTAN-END: HX-004": null },
    ];
    for (const [i, text] of texts.entries()) {
      const lines = text.split("\n");
      assert.deepEqual(lines, Object.keys(PLACES[i]));
      for (const [form, mark] of Object.entries(GAPS)) {
        for (const [at, [after, part]] of Object.entries(PLACES[i]).entries()) {
          const summary = readSummary([...lines.slice(0, at + 1), mark, ...lines.slice(at + 1)].join("\n"), "HX-004");
          assert.equal(summary.ok, part !== null, `${form}, after "${after}": ${summary.reason}`);
          if (part !== null) assert.ok(summary[part].includes(mark), `${form}, after "${after}"`);
        }
      }
    }
    const said = swap(texts[0],"DONE\n", "DONE\nThe human must decide the name first.\n");
    assert.match(readSummary(said, "HX-004").reason ?? "accepted", /The human must decide the name first/);
    assert.ok(readSummary(swap(texts[0], "DONE\n", "DONE\n\n  \n"), "HX-004").ok, "blank lines may be there");
  });

  it("a text of an agent that looks like an entry or a prompt is quoted, and the task stays whole", () => {
    const reply = replyText("HX-004", "CHANGES_REQUESTED");
    const halfway = recordReview(TASK, { decision: ask(TASK, { reply }), reply, project, taskPath: TASK_PATH, today });
    const words = [...variations("Implementation review 1 of 3, HX-004: CHANGES_REQUESTED"), ...variations(`Open ${TASK_PATH} (handoff HX-004).`, { spaces: [...SPACES, "\n"] }), "###Implementation review 9", "- ### Plan review of HX-001", "> ## Evidence", "##Evidence"];
    for (const line of words) {
      const summary = readSummary(summaryText("HX-004", { work: `- F1.\n${line}`, evidence: line }), "HX-004");
      assert.ok(summary.ok, `${JSON.stringify(line)}: ${summary.reason}`);
      const request = { decision: { handoff: "HX-004", nextHandoff: "HX-005" }, project, taskPath: TASK_PATH, today };
      for (const after of [issueReview(halfway, { ...request, summary }), blockCorrection(halfway, { ...request, summary, reason: line })]) {
        assert.deepEqual(parseTask(after).problems, [], line);
        assert.equal(sectionText(after, "Review"), sectionText(halfway, "Review"), line);
      }
      const next = ask(issueReview(halfway, { ...request, summary }), {});
      assert.equal(next.action, "review", `${JSON.stringify(line)}: ${next.stop?.reason}`);
    }
  });
});

describe("a change of the limit while a review is going on", () => {
  const REVIEWS = ["### Implementation review 1 of 3, HX-004: CHANGES_REQUESTED", "### Implementation review 2 of 3, HX-005: CHANGES_REQUESTED"];
  const put = (text, line) => addDecision(line)(text);

  it("it is allowed only when the task stays whole, it agrees with the history and it is for a later review", () => {
    let [allowed, total] = [0, 0];
    for (const recorded of [false, true]) {
      for (const done of [0, 1, 2]) {
        const [accepted, next] = [`HX-00${3 + done}`, `HX-00${4 + done}`];
        const before = taskText({ accepted, next, entries: REVIEWS.slice(0, done), limits: recorded ? [FREEZE] : [] });
        for (const from of [1, 2, 3, 4, 5]) {
          for (const to of [1, 3, 5, "manual", 0]) {
            for (const first of [1, 2, 3, 4]) {
              for (const counted of [0, 1, 2, 3]) {
                const line = limitChange(from, to, first, counted);
                const expected = from === 3 && to !== 0 && counted <= done && first > done + 1;
                const what = `${done} reviews, ${recorded ? "with" : "without"} a record, ${line}`;
                assert.equal(isOnlyLaterLimitChange(before, put(before, line), done + 1, 3), expected, what);
                total += 1;
                allowed += Number(expected);
              }
            }
          }
        }
      }
    }
    assert.equal(total, 2400);
    assert.ok(allowed > 50, `${allowed}`);
  });

  it("anything else that is added beside it is not allowed", () => {
    const before = taskText({ limits: [FREEZE] });
    const good = limitChange(3, 5, 2, 0);
    assert.equal(isOnlyLaterLimitChange(before, put(before, good), 1, 3), true);
    const others = [
      put(before, `${good}\n- **D2.** More.`),
      put(before, `${good}\n${limitChange(5, 6, 3, 0)}`),
      put(before, `${good}\n\`\`\`text\nMore.\n\`\`\``),
      swap(before, "\n## Evidence\n", `\n${good}\n\n## Evidence\n`),
      put(before, good.replace("Implementation", "Plan")),
      put(before, good.replace("- Implementation", "- implementation")),
      put(before, good.replace("limit change", "limits change")),
      put(setFields(before, { phase: "planning" }), good),
      put(before, "- **D2.** More."),
    ];
    for (const text of others) assert.equal(isOnlyLaterLimitChange(before, text, 1, 3), false, text.match(/## Decisions[\s\S]+?## Work/)[0]);
  });
});
