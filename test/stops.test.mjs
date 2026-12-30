// The reasons to stop, driven through the workflow. After each one, no agent starts, none is
// left working, and the message says why and what to do. The stops after a crash are in
// interrupted.test.mjs.

import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import { parseTask, sectionText } from "../src/task-file.mjs";
import { complete, setFields, standIns, summaryText } from "./support/agents.mjs";
import { createServer } from "./support/engine.mjs";
import { addDecision, agentsFile, CORRECTED, envelope, FREEZE, git, headingsOf, limitChange, makeProject, replyText } from "./support/project.mjs";

const REVIEW = "agent HX-004 reviewer.implementation 1 of 3";
const ROUND = "agent HX-004 implementer 1 of 3";

/** Runs the workflow to a stop and checks what every stop must do. */
async function stopsWith(t, { code, reason, agents = [], task, before, verdicts = ["CHANGES_REQUESTED", "APPROVED"], on, close, input = {}, server: options = {} }) {
  const project = await makeProject(t, { task });
  await before?.(project);
  const actions = Object.fromEntries(Object.entries(on ?? {}).map(([point, action]) => [point, (request) => action({ ...request, project })]));
  const server = createServer({ agent: standIns({ verdicts, on: actions, close }), ...(project.reviewCopiesFolder ? { reviewCopiesFolder: project.reviewCopiesFolder } : {}), ...options });
  const run = await server.start({ ...project.input, ...input });

  assert.equal(run.status, "stopped", run.detail);
  assert.match(run.detail, new RegExp(`^Task 0002(, HX-\\d+)?: stopped \\(${code}\\)\\. .+ Next step: .+\\.$`, "s"));
  assert.match(run.detail, reason);
  assert.deepEqual(server.events.filter((event) => event.startsWith("agent HX")), agents);
  assert.deepEqual(server.working(), [], "an agent is left working");
  assert.deepEqual([...server.threads.values()].filter(({ thread }) => thread.status === "running"), []);
  assert.deepEqual(server.notifications, [{ title: "Spartan 0002: stopped", message: run.detail }]);
  return { project, server, run };
}

const cases = (title, list) =>
  describe(title, { concurrency: 8 }, () => {
    for (const [name, request, then] of list) {
      it(name, async (t) => {
        const result = await stopsWith(t, request);
        await then?.(result);
      });
    }
  });

const noReply = async ({ project }) => assert.deepEqual(await project.replies(), []);
const refused = async ({ project }) => assert.deepEqual(await project.replies(), ["HX-004-implementation-review.not-captured.txt"]);
const setting = (name, value) => ({ repository }) => git(repository, "config", ...(value === null ? ["--unset", name] : [name, value]));

cases("the input and the settings", [
  ["the task does not exist", { code: "settings", reason: /0 task files/, before: ({ taskFile }) => rm(taskFile) }],
  ["the repository is not the top folder", { code: "settings", reason: /not the top folder/, before: (project) => void (project.input.repository = path.join(project.repository, "src")) }],
  ["the repository is a relative path", { code: "settings", reason: /not an absolute path/, input: { repository: "code" } }],
  ["a setting is missing", { code: "settings", reason: /spartan\.opsRoot/, before: setting("spartan.opsRoot", null) }],
  ["the copies are inside the repository", {
    code: "settings",
    reason: /must be outside the code repository/,
    before: (project) => void (project.reviewCopiesFolder = path.join(project.repository, "node_modules")),
  }],
  ["the operations root is inside the repository", { code: "settings", reason: /outside each other/, before: (project) => setting("spartan.opsRoot", path.join(project.repository, "src"))(project) }],
  ["another repository is inside the checkout", { code: "settings", reason: /another repository/, before: ({ repository }) => git(repository, "init", "-q", "inner").then(() => git(path.join(repository, "inner"), "commit", "-q", "--allow-empty", "-m", "x")) }],
  ["the table does not support the route", {
    code: "route",
    reason: /only Codex is supported/,
    before: ({ repository }) => writeFile(path.join(repository, "AGENTS.md"), agentsFile({ reviewer: "Claude Code | example | claude-opus-5 | high" })),
  }],
]);

it("a task that is not a four-digit number stops, and the message repeats it", async (t) => {
  const project = await makeProject(t);
  const server = createServer({ agent: standIns({ verdicts: [] }) });
  const run = await server.start({ ...project.input, task: "2" });
  assert.match(run.detail, /^Task 2: stopped \(settings\)\. .*four-digit/);
});

it("registers the review copy in T3 Code: new, already exists, or refused", async (t) => {
  // New registration succeeds and runs only once per run (even across two reviews).
  {
    const project = await makeProject(t);
    const server = createServer({ agent: standIns({ verdicts: ["CHANGES_REQUESTED", "APPROVED"] }) });
    const run = await server.start(project.input);
    assert.equal(run.status, "completed", run.detail);
    assert.equal(server.projectAdds.length, 1);
    assert.deepEqual(server.projectAdds[0], { command: "t3", folder: project.copy, title: "code (review copy)" });
    assert.equal(server.projects.get(project.copy), "code (review copy)");
  }
  // Already registered ("An active project already exists") counts as success.
  {
    const project = await makeProject(t);
    const server = createServer({ agent: standIns({ verdicts: ["APPROVED"] }) });
    server.projects.set(project.copy, "code (review copy)");
    const run = await server.start(project.input);
    assert.equal(run.status, "completed", run.detail);
    assert.equal(server.projectAdds.length, 1);
  }
  // Any other error stops with copy and shows the command.
  {
    const project = await makeProject(t);
    const server = createServer({ agent: standIns({ verdicts: ["APPROVED"] }) });
    server.onAddProject = async () => {
      const error = new Error("Command failed");
      error.stderr = "server unreachable\n";
      throw error;
    };
    const run = await server.start(project.input);
    assert.equal(run.status, "stopped");
    assert.match(run.detail, /stopped \(copy\).+server unreachable.+t3 project add .+ --title 'code \(review copy\)'/);
    assert.deepEqual(server.events.filter((e) => e.startsWith("agent HX")), []);
  }
});

cases("before an agent starts", [
  ["the task is not active", { code: "task", reason: /"blocked"/, task: { status: "blocked" } }],
  ["the pending handoff is for another role", { code: "handoff", reason: /not for a review/, task: { role: "implementer" } }],
  ["an entry cannot be read", { code: "entries", reason: /does not follow the format/, task: { entries: ["### Implementation review one, HX-003: APPROVED"] } }],
  ["the stored reply is not valid", { code: "state", reason: /not valid/, before: (project) => project.storeReply("HX-004", "MAYBE") }],
  ["the stored reply is for another handoff", { code: "state", reason: /HX-003 is not recorded/, before: (project) => project.storeReply("HX-003", "APPROVED") }],
  ["a limit change was not confirmed", { code: "confirmation", reason: /nobody confirmed/, task: { limits: [FREEZE, limitChange(3, 5, 1)] } }],
  ["a confirmed limit change reaches back to a recorded review", {
    code: "entries",
    reason: /HX-004.+is 5/,
    task: { accepted: "HX-004", next: "HX-005", entries: ["### Implementation review 1 of 3, HX-004: CHANGES_REQUESTED"], limits: [FREEZE, limitChange(3, 5, 1)] },
    input: { confirmedLimit: 5 },
  }],
  ["no other review fits", {
    code: "limit-reached",
    reason: /1 implementation reviews are counted/,
    task: { accepted: "HX-004", next: "HX-005", entries: ["### Implementation review 1 of 1, HX-004: CHANGES_REQUESTED"], limits: [FREEZE.replaceAll("3", "1")] },
  }],
  ["the folder of the copy holds something else", {
    code: "copy",
    reason: /was not made by a review/,
    before: async ({ copy }) => {
      await mkdir(copy, { recursive: true });
      await writeFile(path.join(copy, "notes.txt"), "mine");
    },
  }],
]);

cases("the reviewer", [
  ["the reply has no closing lines", { code: "reply-refused", reason: /kept in .+not-captured/, agents: [REVIEW], on: { "reviewer: working": async () => ({ outcome: "done", value: "All good." }) } }, refused],
  ["the reply names another model", {
    code: "reply-refused",
    reason: /names the model/,
    agents: [REVIEW],
    on: { "reviewer: working": async () => ({ outcome: "done", value: replyText("HX-004", "APPROVED", { execution: "Codex, other, medium, OpenAI" }) }) },
  }, refused],
  ["T3 Code made a second try", { code: "second-try", reason: /second try/, agents: [REVIEW], on: { "reviewer: working": async ({ tryAgain }) => void tryAgain() } }, refused],
  ["it ran out of usage", { code: "agent-failed", reason: /usage limit/, agents: [REVIEW], on: { "reviewer: working": async () => ({ outcome: "failed", reason: "You hit your usage limit." }) } }, noReply],
  ["it ran out of time", { code: "agent-failed", reason: /timed out/, agents: [REVIEW], on: { "reviewer: working": async () => ({ outcome: "failed", reason: "The turn timed out." }) } }, noReply],
  ["it asks for an approval", {
    code: "request",
    reason: /did not answer/,
    agents: [REVIEW],
    on: { "reviewer: working": async ({ thread, waitForever }) => ((thread.pendingRequestCount = 1), waitForever()) },
  }, noReply],
  ["it never ends", { code: "agent-failed", reason: /time limit/, agents: [REVIEW], on: { "reviewer: working": ({ waitForever }) => waitForever() } }, noReply],
  ["its thread has another mode", { code: "mode", reason: /runtimeMode "full-access"/, agents: [REVIEW], on: { "reviewer: start": async ({ thread }) => void (thread.runtimeMode = "full-access") } }, noReply],
]);

// The task after a stop in the middle of a correction: blocked by the workflow, in the form that a
// new run knows. The reviews stay as they were, with the one that asked for the corrections.
const OWN_STOP = /^- Stopped by the workflow in the corrections of HX-004 \(([a-z-]+)\): .+$/;
const leftBlocked = (code) => async ({ project, run }) => {
  const text = await project.readTask();
  const { meta, problems } = parseTask(text);
  assert.deepEqual(problems, []);
  assert.deepEqual([meta.status, meta.next_role, meta.handoff_id, meta.next_handoff_id], ["blocked", "human-operator", "HX-004", "none"]);
  assert.equal(sectionText(text, "Blockers").match(OWN_STOP)?.[1], code, sectionText(text, "Blockers"));
  assert.match(run.detail, /a new run goes on with the corrections/);
  assert.deepEqual(headingsOf(text), ["### Implementation review 1 of 3, HX-004: CHANGES_REQUESTED"]);
};
const usage = async () => {
  throw new Error("You hit your usage limit.");
};
const correction = (name, code, reason, on) => [name, { code, reason, agents: [REVIEW, ROUND], on }, leftBlocked(code)];

cases("the implementer, in the corrections", [
  correction("T3 Code made a second try", "second-try", /second try/, { "corrector: corrected": async ({ tryAgain }) => void tryAgain() }),
  correction("it ran out of usage", "agent-failed", /usage limit/, { "corrector: start": usage }),
  correction("it ran out of usage, with a part of the work done", "agent-failed", /usage limit/, { "corrector: corrected": usage }),
  correction("it failed after a commit, and both are said", "agent-failed", /usage limit.+The round changed HEAD and a Git ref/, { "corrector: corrected": async ({ project }) => {
    await git(project.repository, "commit", "-qam", "not allowed");
    await usage();
  } }),
  correction("it made a commit", "refs-changed", /The round changed HEAD/, { "corrector: corrected": async ({ project }) => void (await git(project.repository, "commit", "-qam", "not allowed")) }),
  correction("it changed a stored reply", "state", /changed the stored replies/, { "corrector: corrected": ({ project }) => project.storeReply("HX-004", "CHANGES_REQUESTED", { body: "Other findings." }) }),
  correction("it asks a question", "request", /did not answer/, { "corrector: start": async ({ thread, waitForever }) => ((thread.pendingRequestCount = 1), waitForever()) }),
  correction("it never ends", "agent-failed", /time limit/, { "corrector: start": ({ waitForever }) => waitForever() }),
  correction("Auto is not available", "mode", /Auto is not available/, { "corrector: start": async ({ messages, waitForever }) => (messages.push({ role: "system", text: "Asking about each action: auto mode is off." }), waitForever()) }),
  correction("T3 Code starts it again while it works", "second-try", /started it again/, { "corrector: start": async ({ tryAgain, waitForever }) => (tryAgain(), waitForever()) }),
  correction("T3 Code stops answering for a while", "unexpected", /did not say how the agent is/, { "corrector: start": async ({ server, waitForever }) => {
    const show = server.host.showRun;
    let left = 3;
    server.host.showRun = async (...args) => {
      if ((left -= 1) >= 0) throw new Error("The command failed.");
      return show(...args);
    };
    return waitForever();
  } }),
]);

// The workflow writes over no file that it did not make.
cases("another file has the place of the kept state", Object.entries({ "with other contents": '{"notes": "mine"}', "that is not JSON": "my notes" }).map(([name, text]) => [
  name,
  { code: "state", reason: /0002-state\.json was not written by the workflow/, agents: [], before: async ({ stateFile }) => (await mkdir(path.dirname(stateFile), { recursive: true }), writeFile(stateFile, text)) },
  async ({ project }) => {
    assert.equal(await readFile(project.stateFile, "utf8"), text);
    assert.deepEqual(headingsOf(await project.readTask()), [], "nothing is recorded without it");
  },
]));

// The implementer's own end is a decision for the human, and no run clears it.
const asksForDecision = async ({ project }) => {
  const text = await project.readTask();
  assert.match(text, /^status: blocked$/m);
  assert.match(sectionText(text, "Blockers"), /^- The implementer did not finish the corrections of HX-004:/);
  const again = createServer({ agent: standIns({ verdicts: [] }) });
  assert.match((await again.start(project.input)).detail, /stopped \(task\)/);
  assert.equal(await project.readTask(), text);
};
const says = (value) => ({ "corrector: corrected": async () => ({ outcome: "done", value }) });

cases("the summary of the corrections", [
  ["it says BLOCKED", {
    code: "blocked",
    reason: /An API is missing/,
    agents: [REVIEW, ROUND],
    on: says(summaryText("HX-004", { result: "BLOCKED", work: "- A part.", blocker: "An API is missing." })),
  }, async (result) => {
    await asksForDecision(result);
    assert.match(sectionText(await result.project.readTask(), "Work Completed"), / {2}- A part\.$/);
  }],
  ["there is none", { code: "unfinished", reason: /summary is not valid.+starts 0 lines/, agents: [REVIEW, ROUND], on: says("Done.") }, asksForDecision],
  ["it is for another handoff", { code: "unfinished", reason: /for "HX-009"/, agents: [REVIEW, ROUND], on: says(summaryText("HX-009")) }, asksForDecision],
]);

const CLOSING = "agent HX-005 implementer 1 of 3";
const closing = (name, code, reason, request) => [name, { code, reason, verdicts: ["APPROVED"], agents: [REVIEW, CLOSING], ...request }];
const issues = (permission) => (text, handoff) =>
  setFields(text, { handoff_id: handoff, next_handoff_id: "HX-006" }).replace(/(## Next Action\n\n)[\s\S]*$/, () => `## Next Action\n\nThe implementer adds the missing test.\n\n## Next Handoff\n\n${envelope("HX-006", { role: "implementer", permission, host: "Claude Code" })}\n`);
const blocks = (text, handoff) => setFields(complete(text, handoff), { status: "blocked" }).replace("## Blockers\n\nNone.", "## Blockers\n\n- The human chooses the name.");

cases("the closing round", [
  closing("it changed a tracked file", "unfinished", /changed a tracked file/, { on: { "closer: closed": ({ project }) => writeFile(path.join(project.repository, "src/other.mjs"), "changed\n") } }),
  closing("it left an untracked file", "unfinished", /changed an untracked file/, { on: { "closer: closed": ({ project }) => writeFile(path.join(project.repository, "report.txt"), "left\n") } }),
  closing("it staged a file", "unfinished", /changed the index/, { on: { "closer: closed": async ({ project }) => void (await git(project.repository, "add", "src/new.mjs")) } }),
  closing("it made a commit", "refs-changed", /The round changed HEAD/, { on: { "closer: closed": async ({ project }) => void (await git(project.repository, "commit", "-qam", "not allowed")) } }),
  closing("it made a tag", "refs-changed", /The round changed a Git ref/, { on: { "closer: closed": async ({ project }) => void (await git(project.repository, "tag", "done")) } }),
  closing("it blocked the task and changed a file", "unfinished", /changed a tracked file/, { close: blocks, on: { "closer: closed": ({ project }) => writeFile(path.join(project.repository, "src/other.mjs"), "changed\n") } }),
  closing("it issued work and changed a file", "unfinished", /changed a tracked file/, { close: issues("writable"), on: { "closer: closed": ({ project }) => writeFile(path.join(project.repository, "src/other.mjs"), "changed\n") } }),
  closing("it changed a stored reply", "state", /changed the stored replies/, { on: { "closer: closed": ({ project }) => project.storeReply("HX-004", "APPROVED", { body: "Other notes." }) } }),
  closing("it did nothing", "unfinished", /handoff_id` is HX-004; the closing round is HX-005/, { close: (text) => text }),
  closing("it left a criterion unmarked", "unfinished", /neither met nor waived/, { close: (text, handoff) => complete(text, handoff).replace("- [x] A1", "- [ ] A1") }),
  closing("it issued a read-only handoff", "unfinished", /read-only; expected writable/, { close: issues("read-only") }),
  closing("it ran out of usage", "agent-failed", /usage limit/, { on: { "closer: start": usage } }),
  closing("it asks a question", "request", /did not answer/, { on: { "closer: start": async ({ thread, waitForever }) => ((thread.pendingRequestCount = 1), waitForever()) } }),
]);

it("a closing round that changed nothing is made again by a new run", async (t) => {
  const { project } = await stopsWith(t, { code: "agent-failed", reason: /usage limit/, verdicts: ["APPROVED"], agents: [REVIEW, CLOSING], on: { "closer: start": usage } });
  const server = createServer({ agent: standIns({ verdicts: [] }) });
  const run = await server.start(project.input);
  assert.equal(run.status, "completed", run.detail);
  assert.deepEqual(server.events.filter((event) => event.startsWith("agent HX")), [CLOSING]);
});

// The two ways on that the messages and the README give: a new run while nothing changed, and by hand otherwise.
describe("the ways on after a stop", { concurrency: 4 }, () => {
  const next = async (project, verdicts, input = {}) => (await createServer({ agent: standIns({ verdicts }) }).start({ ...project.input, ...input })).detail ?? "completed";
  const finishByHand = (handoff) => (text) =>
    setFields(text, { status: "active", phase: "reviewing", next_role: "reviewer", next_handoff_id: handoff })
      .replace(/(## Blockers\n\n)[\s\S]*?(\n\n## Next Action)/, "$1None.$2")
      .replace(/(## Next Handoff\n\n)[\s\S]*$/, (_, start) => `${start}${envelope(handoff)}\n`);
  const tags = { "corrector: corrected": async ({ project }) => void (await git(project.repository, "tag", "done")) };
  const asks = { "corrector: start": async ({ thread, waitForever }) => ((thread.pendingRequestCount = 1), waitForever()) };
  const WAYS = /Next step: .+Start a new run if a review is pending, or if neither the task nor the code changed.+If not, finish the round by hand/;

  it("the code changed after the stop: each new run says that the earlier block is still there, until the round is finished by hand", async (t) => {
    const { project, run } = await stopsWith(t, { code: "request", reason: WAYS, agents: [REVIEW, ROUND], on: asks });
    assert.match(run.detail, /The task is blocked with this reason/);
    await writeFile(path.join(project.repository, "src/last-items.mjs"), CORRECTED);
    const text = await project.readTask();
    for (let i = 1; i <= 2; i += 1) {
      const detail = await next(project, []);
      assert.match(detail, /stopped \(resume\).+a tracked file changed.+still blocked by the stop of an earlier run/);
      assert.match(detail, WAYS);
      assert.doesNotMatch(detail, /a new run goes on with the corrections/);
      assert.equal(await project.readTask(), text);
    }
    await project.changeTask(finishByHand("HX-005"));
    assert.equal(await next(project, ["APPROVED"]), "completed");
  });

  it("a ref changed in a correction: kept, a new run goes on, and undone, the round is finished by hand", async (t) => {
    for (const undo of [false, true]) {
      const { project } = await stopsWith(t, { code: "refs-changed", reason: WAYS, agents: [REVIEW, ROUND], on: tags });
      if (undo) {
        await git(project.repository, "tag", "-d", "done");
        assert.match(await next(project, []), /stopped \(resume\).+If not, finish the round by hand/);
        await project.changeTask(finishByHand("HX-005"));
      }
      assert.equal(await next(project, ["APPROVED"]), "completed", `undone: ${undo}`);
    }
  });

  it("the limit is reached: a new run needs the limit change, and also the round finished by hand", async (t) => {
    const task = { accepted: "HX-004", next: "HX-005", entries: ["### Implementation review 1 of 2, HX-004: CHANGES_REQUESTED"], limits: [FREEZE.replaceAll("3", "2")] };
    const { project } = await stopsWith(t, {
      code: "limit-reached",
      reason: /For more reviews, record the limit change and, if no review is pending, finish the round by hand.+Then start a new run with that limit as `confirmedLimit`/,
      task,
      agents: ["agent HX-005 reviewer.implementation 2 of 2"],
    });
    await project.changeTask(addDecision(limitChange(2, 4, 3, 2)));
    assert.match(await next(project, [], { confirmedLimit: 4 }), /stopped \(task\).+finish the round by hand/);
    await project.changeTask(finishByHand("HX-006"));
    assert.equal(await next(project, ["APPROVED"], { confirmedLimit: 4 }), "completed");
  });
});

describe("limit changes while a run goes on", { concurrency: 4 }, () => {
  const second = { accepted: "HX-004", next: "HX-005", entries: ["### Implementation review 1 of 3, HX-004: CHANGES_REQUESTED"], limits: [FREEZE] };
  const during = (line) => ({ "reviewer: working": async ({ project }) => project.changeTask(addDecision(line)) });

  it("there is still room: the review is recorded, the work corrected, and the run stops before the next review", async (t) => {
    const { project } = await stopsWith(t, {
      code: "limit-changed",
      reason: /added after this run started/,
      task: second,
      on: during(limitChange(3, 5, 3)),
      agents: ["agent HX-005 reviewer.implementation 2 of 3", "agent HX-005 implementer 2 of 3"],
    });
    assert.equal(headingsOf(await project.readTask()).at(-1), "### Implementation review 2 of 3, HX-005: CHANGES_REQUESTED");
    // The human confirms it, and a new run goes on from there.
    const server = createServer({ agent: standIns({ verdicts: ["APPROVED"] }) });
    const run = await server.start({ ...project.input, confirmedLimit: 5 });
    assert.equal(run.status, "completed", run.detail);
    assert.equal(headingsOf(await project.readTask()).at(-1), "### Implementation review 3 of 5, HX-006: APPROVED");
  });

  it("the change contradicts the history: the reply is refused, and nothing starts until the human corrects it", async (t) => {
    const [wrong, right] = [2, 1].map((counted) => limitChange(3, 5, 3, counted));
    const { project } = await stopsWith(t, {
      code: "original-changed",
      reason: /changed during the review: the task file/,
      task: second,
      on: during(wrong),
      agents: ["agent HX-005 reviewer.implementation 2 of 3"],
    });
    assert.ok(!(await project.replies()).includes("HX-005-implementation-review.txt"));
    const early = createServer({ agent: standIns({ verdicts: [] }) });
    assert.match((await early.start({ ...project.input, confirmedLimit: 5 })).detail, /stopped \(entries\).+2 reviews counted.+has 1/);
    assert.equal(early.threads.size, 0);
    await project.changeTask((text) => text.replace(wrong, right));
    const run = await createServer({ agent: standIns({ verdicts: ["CHANGES_REQUESTED", "APPROVED"] }) }).start({ ...project.input, confirmedLimit: 5 });
    assert.equal(run.status, "completed", run.detail);
    assert.deepEqual(headingsOf(await project.readTask()).slice(1), ["### Implementation review 2 of 3, HX-005: CHANGES_REQUESTED", "### Implementation review 3 of 5, HX-006: APPROVED"]);
  });

  it("the new limit is already reached: the review is only recorded, and the task is blocked", async (t) => {
    const { project } = await stopsWith(t, {
      code: "limit-reached",
      reason: /no other review fits/,
      task: second,
      on: during(limitChange(3, 1, 3)),
      agents: ["agent HX-005 reviewer.implementation 2 of 3"],
    });
    const text = await project.readTask();
    assert.equal(headingsOf(text).at(-1), "### Implementation review 2 of 3, HX-005: CHANGES_REQUESTED");
    assert.match(text, /^status: blocked$/m);
    assert.notEqual(await readFile(path.join(project.repository, "src/last-items.mjs"), "utf8"), CORRECTED);
  });

  it("a new run with a stored reply: nothing is recorded before the confirmation, and then it is", async (t) => {
    const lowered = { ...second, limits: [FREEZE, limitChange(3, 1, 3)] };
    const store = (project) => project.storeReply("HX-005", "CHANGES_REQUESTED");
    const { project } = await stopsWith(t, { code: "confirmation", reason: /nobody confirmed/, task: lowered, before: store });
    assert.equal(headingsOf(await project.readTask()).length, 1);
    const server = createServer({ agent: standIns({ verdicts: [] }) });
    const run = await server.start({ ...project.input, confirmedLimit: 1 });
    assert.match(run.detail, /stopped \(limit-reached\)/);
    assert.deepEqual(server.events.filter((event) => event.startsWith("agent HX")), []);
    assert.equal(headingsOf(await project.readTask()).at(-1), "### Implementation review 2 of 3, HX-005: CHANGES_REQUESTED");
  });

  it("a new run with a stored reply, after a change to manual: it is recorded once that is confirmed", async (t) => {
    const manual = { ...second, limits: [FREEZE, limitChange(3, "manual", 3)] };
    const store = (project) => project.storeReply("HX-005", "CHANGES_REQUESTED");
    const { project } = await stopsWith(t, { code: "confirmation", reason: /limit is manual/, task: manual, before: store });
    const run = async (confirmedLimit) => {
      const server = createServer({ agent: standIns({ verdicts: [] }) });
      const { detail } = await server.start({ ...project.input, confirmedLimit });
      assert.deepEqual(server.events.filter((event) => event.startsWith("agent HX")), []);
      return detail;
    };
    assert.match(await run(3), /stopped \(confirmation\).+confirmed limit is 3.+limit is manual/);
    assert.equal(headingsOf(await project.readTask()).length, 1);
    assert.match(await run("manual"), /stopped \(limit-reached\).+Review 2 of 3 requested changes, it is recorded/);
    assert.equal(headingsOf(await project.readTask()).at(-1), "### Implementation review 2 of 3, HX-005: CHANGES_REQUESTED");
    for (const other of ["3", "Manual", ""]) await assert.rejects(run(other), /payload\.confirmedLimit/, other);
  });
});

it("T3 Code that does not answer three times in a row stops the run, and once does not", async (t) => {
  for (const [failures, status] of [[2, "completed"], [3, "stopped"]]) {
    const project = await makeProject(t);
    let left = failures;
    const server = createServer({ agent: standIns({ verdicts: ["APPROVED"] }) });
    const show = server.host.showRun;
    server.host.showRun = async (...args) => {
      if (left > 0) {
        left -= 1;
        throw new Error("The command failed.");
      }
      return show(...args);
    };
    const run = await server.start(project.input);
    assert.equal(run.status, status, run.detail);
    if (status === "stopped") assert.match(run.detail, /stopped \(unexpected\).+The command failed/);
    assert.deepEqual(server.working(), []);
  }
});

it("a run that the human cancels ends its agent too", async (t) => {
  const project = await makeProject(t);
  const server = createServer({ agent: standIns({ verdicts: ["APPROVED"], on: { "reviewer: working": ({ waitForever, server: engine }) => (engine.cancelAll("Not now."), waitForever()) } }) });
  const run = await server.start(project.input);
  assert.equal(run.status, "cancelled");
  assert.deepEqual(server.working(), []);
  assert.deepEqual(server.notifications, [{ title: "Spartan 0002: cancelled", message: "Not now. Account profile: example (source: table)." }]);
});
