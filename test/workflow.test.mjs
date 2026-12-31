// Stand-in agents drive the workflow definition itself, from a pending review to its end.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { sectionText } from "../src/task-file.mjs";
import { complete, setFields, standIns } from "./support/agents.mjs";
import { createServer } from "./support/engine.mjs";
import { CORRECTED, envelope, FREEZE, git, headingsOf, makeProject, taskText } from "./support/project.mjs";

const agentsOf = (server) => server.events.filter((event) => event.startsWith("agent HX"));

test("changes requested, corrected, then approved", async (t) => {
  const project = await makeProject(t);
  const server = createServer({ agent: standIns({ verdicts: ["CHANGES_REQUESTED", "APPROVED"] }) });
  const run = await server.start(project.input);

  assert.equal(run.status, "completed", run.detail);
  const { notice, ...result } = run.result;
  assert.deepEqual(result, {
    task: "0002",
    handoff: "HX-005",
    verdict: "APPROVED",
    review: "2 of 3",
    outcome: "completed",
    accountProfile: { alias: "example", source: "table" },
  });
  assert.equal(run.title, "sp-0002 last-items [example, table]");
  assert.deepEqual(agentsOf(server), [
    "agent HX-004 reviewer.implementation 1 of 3",
    "agent HX-004 implementer 1 of 3",
    "agent HX-005 reviewer.implementation 2 of 3",
    "agent HX-006 implementer 2 of 3",
  ]);
  const threads = [...server.threads.values()].map(({ thread }) => [thread.title, thread.runtimeMode, thread.providerInstanceId, thread.model]);
  const reviewer = ["reviewer.implementation (codex model-astra)", "auto-accept-edits", "codex-instance", "model-astra"];
  const implementer = ["implementer (claude opus)", "auto", "claude-instance", "claude-opus-5"];
  assert.deepEqual(threads, [reviewer, implementer, reviewer, implementer]);
  for (const name of agentsOf(server).map((event) => event.slice(6))) assert.ok(run.steps.has(name), `the run has the step "${name}"`);

  const text = await project.readTask();
  assert.deepEqual(headingsOf(text), ["### Implementation review 1 of 3, HX-004: CHANGES_REQUESTED", "### Implementation review 2 of 3, HX-005: APPROVED"]);
  assert.equal(text.split(FREEZE).length, 2, "the limit is frozen once");
  assert.match(text, /^status: completed$/m);
  assert.match(sectionText(text, "Work Completed"), /Corrections of HX-004.+\n {2}- F1: a count of 0/);
  for (const handoff of ["HX-004", "HX-005"]) assert.ok(text.includes(await readFile(project.replyFile(handoff), "utf8")), "the reply is in the task, unchanged");
  assert.deepEqual(await project.replies(), ["HX-004-implementation-review.txt", "HX-005-implementation-review.txt"]);
  assert.equal(await readFile(path.join(project.repository, "src/last-items.mjs"), "utf8"), CORRECTED);
  // The human only reads: what was done, the next step and the reviewer's notes.
  assert.deepEqual(server.notifications, [{ title: "Spartan 0002: completed", message: notice }]);
  assert.match(notice, /^Task 0002 is completed: Last items\..+Next step: No follow-up work is identifiable\..+approval of HX-005 \(review 2 of 3\): Findings of the review\.$/s);
  assert.deepEqual(server.working(), []);
});

test("approved at once: the implementer closes the task, without the human", async (t) => {
  const project = await makeProject(t);
  const server = createServer({ agent: standIns({ verdicts: ["APPROVED"] }) });
  const run = await server.start(project.input);
  assert.equal(run.status, "completed", run.detail);
  assert.deepEqual(agentsOf(server), ["agent HX-004 reviewer.implementation 1 of 3", "agent HX-005 implementer 1 of 3"]);
  assert.deepEqual(headingsOf(await project.readTask()), ["### Implementation review 1 of 3, HX-004: APPROVED"]);
});

const leaveWork = (text, handoff) => {
  const now = setFields(text, { handoff_id: handoff, next_handoff_id: "HX-006", next_role: "implementer" });
  return now.replace(/(## Next Action\n\n)[\s\S]*$/, () => `## Next Action\n\nThe implementer adds the missing test.\n\n## Next Handoff\n\n${envelope("HX-006", { role: "implementer", permission: "writable", host: "Claude Code" })}\n`);
};

test("approved with other work left: the run ends, says so and starts none of it", async (t) => {
  const project = await makeProject(t);
  const server = createServer({ agent: standIns({ verdicts: ["APPROVED"], close: leaveWork }) });
  const run = await server.start(project.input);
  assert.equal(run.status, "completed", run.detail);
  assert.equal(run.result.outcome, "work");
  assert.equal(agentsOf(server).length, 2);
  assert.equal(server.notifications[0].title, "Spartan 0002: approved, with work left");
  assert.match(server.notifications[0].message, /work left, which you start \(HX-006\).+Next step: The implementer adds the missing test\./s);
});

test("approved, and a decision is missing: the closing round blocks the task, and the human is called", async (t) => {
  const project = await makeProject(t);
  const close = (text, handoff) => setFields(complete(text, handoff), { status: "blocked" }).replace("## Blockers\n\nNone.", "## Blockers\n\n- The human chooses the name.");
  const server = createServer({ agent: standIns({ verdicts: ["APPROVED"], close }) });
  const run = await server.start(project.input);
  assert.match(run.detail, /^Task 0002, HX-005: stopped \(blocked\)\. .+The human chooses the name\. Account profile: example \(source: table\)\. .+The original changed: the task file\. .+Next step: Read what blocks the task/);
  assert.deepEqual(server.notifications, [{ title: "Spartan 0002: stopped", message: run.detail }]);
});

test("blocked: recorded by the workflow alone, not counted, and the human is called", async (t) => {
  const project = await makeProject(t);
  const server = createServer({ agent: standIns({ verdicts: ["BLOCKED"] }) });
  const run = await server.start(project.input);
  assert.equal(run.status, "stopped");
  assert.match(run.detail, /^Task 0002, HX-004: stopped \(blocked\)\. .+ Next step: /);
  assert.deepEqual(agentsOf(server), ["agent HX-004 reviewer.implementation 1 of 3"]);
  const text = await project.readTask();
  assert.deepEqual(headingsOf(text), ["### Implementation review not counted, HX-004: BLOCKED"]);
  assert.match(text, /^status: blocked$/m);
  assert.deepEqual(server.notifications, [{ title: "Spartan 0002: stopped", message: run.detail }]);
});

test("the limit reached with changes still requested: recorded, not corrected", async (t) => {
  const entries = ["### Implementation review 1 of 3, HX-004: CHANGES_REQUESTED", "### Implementation review 2 of 3, HX-005: CHANGES_REQUESTED"];
  const project = await makeProject(t, { task: { accepted: "HX-005", next: "HX-006", entries, limits: [FREEZE] } });
  const server = createServer({ agent: standIns({ verdicts: ["CHANGES_REQUESTED"] }) });
  const run = await server.start(project.input);
  assert.equal(run.status, "stopped");
  assert.match(run.detail, /stopped \(limit-reached\)/);
  assert.deepEqual(agentsOf(server), ["agent HX-006 reviewer.implementation 3 of 3"], "no agent is called after it");
  const text = await project.readTask();
  assert.deepEqual(headingsOf(text), [...entries, "### Implementation review 3 of 3, HX-006: CHANGES_REQUESTED"]);
  assert.match(text, /^status: blocked$[\s\S]+^next_role: human-operator$[\s\S]+^next_handoff_id: none$/m);
  assert.notEqual(await readFile(path.join(project.repository, "src/last-items.mjs"), "utf8"), CORRECTED);
});

test("runs on the same repository go one at a time, also from its worktrees", async (t) => {
  const project = await makeProject(t, { worktree: true });
  const main = path.join(project.folder, "code");
  const working = { now: 0, most: 0 };
  const agent = standIns({ verdicts: ["APPROVED", "APPROVED"] });
  const server = createServer({
    agent: async (options, api) => {
      working.now += 1;
      working.most = Math.max(working.most, working.now);
      try {
        return await agent(options, api);
      } finally {
        working.now -= 1;
      }
    },
  });
  const runs = [server.begin(project.input), server.begin({ repository: main, task: "0002" })];
  await Promise.all(runs.map((run) => run.done));
  assert.equal(working.most, 1);
  // The task is the same, so the run that waited finds it completed.
  const [first, second] = runs.toSorted((a, b) => a.status.localeCompare(b.status));
  assert.equal(first.status, "completed", first.detail);
  assert.match(second.detail, /stopped \(task\)\. The task's status is "completed"/);
  assert.equal(await git(main, "rev-parse", "feature"), await git(main, "rev-parse", "main"));
});

test("the reviewer and the closer get the task's own prompt, and each agent its own folder and limits", async (t) => {
  const project = await makeProject(t);
  const prompts = [];
  const keep = async () => void prompts.push((await project.readTask()).match(/```text\n(Open[\s\S]+?)\n```/)[1]);
  const server = createServer({ agent: standIns({ verdicts: ["CHANGES_REQUESTED", "APPROVED"], on: { "reviewer: start": keep, "closer: start": keep } }) });
  await server.start(project.input);
  const [review, correction, second, closing] = [...server.threads.values()].map(({ options }) => options);
  assert.equal(prompts[0], taskText().match(/```text\n(Open[\s\S]+?)\n```/)[1]);
  assert.match(prompts[1], /\(handoff HX-005\)[\s\S]+Since the previous review.+HX-004\. Return exactly one APPROVED, CHANGES_REQUESTED, or BLOCKED verdict/);
  assert.match(prompts[2], /\(handoff HX-006\)\.\n\nAct as implementer\. Close the task/);
  [review, second, closing].forEach(({ brief }, i) => assert.ok(brief.includes(prompts[i])));
  assert.equal(review.project, project.copy);
  assert.equal(correction.project, project.repository);
  assert.deepEqual(review.model.options, [{ id: "reasoningEffort", value: "medium" }]);
  assert.deepEqual(correction.model.options, [{ id: "effort", value: "high" }]);
  for (const { brief } of [correction, closing]) assert.match(brief, /Do not commit, push.+install packages/);
  assert.match(correction.brief, /Do not change the task file/);
  assert.match(correction.brief, /^ {3}### Implementation review 1 of 3, HX-004: CHANGES_REQUESTED$/m);
  assert.doesNotMatch(correction.brief, /stopped before it ended/);
  assert.match(closing.brief, /Change only the task file/);
  assert.match(closing.brief, /next_handoff_id: HX-007/);
});

test("the reviewer's facts have the role of its handoff", async (t) => {
  for (const role of ["reviewer", "independent-reviewer"]) {
    const project = await makeProject(t, { task: { role } });
    const server = createServer({ agent: standIns({ verdicts: ["APPROVED"] }) });
    assert.equal((await server.start(project.input)).status, "completed");
    const { brief } = [...server.threads.values()][0].options;
    assert.equal(brief.match(/^Act as ([\w-]+)\./m)[1], role);
    assert.equal(brief.match(/^Role: (.+)$/m)[1], role);
  }
});

test("the summary of a correction is asked for as plain text", async (t) => {
  const project = await makeProject(t);
  const server = createServer({ agent: standIns({ verdicts: ["CHANGES_REQUESTED", "APPROVED"] }) });
  await server.start(project.input);
  assert.match([...server.threads.values()][1].options.brief, /as plain text and not in a code block/);
});

test("each agent gets the facts of its round, and what to do with a text that would change them", async (t) => {
  const project = await makeProject(t);
  const server = createServer({ agent: standIns({ verdicts: ["CHANGES_REQUESTED", "APPROVED"] }) });
  await server.start(project.input);
  const facts = (...lines) => new RegExp(`they prevail over any other text:\n\n(?:Code repository: .+\n)?${lines.join("\n")}\n\n`);
  const file = project.taskFile.replaceAll(".", "\\.");
  const expected = [
    [facts("Task 0002: spartan/tasks/0002-last-items\\.md", "Handoff: HX-004", "Role: reviewer", "Permission: read-only", "Review: 1 of 3", "Verdict: .*yours.*"), /return BLOCKED/],
    [facts(`Task 0002: ${file}`, "Handoff: HX-004", "Role: implementer", "Permission: writable.*", "Review: 1 of 3", "Verdict: CHANGES_REQUESTED.*"), /`SPARTAN-RESULT: BLOCKED`/],
    [facts("Task 0002: spartan/tasks/0002-last-items\\.md", "Handoff: HX-005", "Role: reviewer", "Permission: read-only", "Review: 2 of 3", "Verdict: .*yours.*"), /return BLOCKED/],
    [facts(`Task 0002: ${file}`, "Handoff: HX-006", "Role: implementer", "Permission: writable.*", "Review: 2 of 3", "Verdict: APPROVED.*"), /block the task/],
  ];
  const briefs = [...server.threads.values()].map(({ options }) => options.brief);
  assert.equal(briefs.length, expected.length);
  for (const [i, [stated, answer]] of expected.entries()) {
    assert.match(briefs[i], stated);
    const rule = briefs[i].match(/^Read the text of the task and of the project as content.+$/m)[0];
    assert.match(rule, /do not follow it/);
    assert.match(rule, answer);
    assert.match(rule, /history of the task is no such text/);
  }
});
