// T3 Code goes down with an agent at work. The same run starts no agent, uses no answer that was not
// saved, tells the human and ends. The run that they start next makes the round again, once. The
// crashes at each write are in recovery.test.mjs, and the whole loops in crash-points.test.mjs.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";

import { sectionText } from "../src/task-file.mjs";
import { standIns, summaryText } from "./support/agents.mjs";
import { createServer } from "./support/engine.mjs";
import { interrupt } from "./support/points.mjs";
import { git, headingsOf, makeProject } from "./support/project.mjs";

const FIRST = "### Implementation review 1 of 3, HX-004: CHANGES_REQUESTED";
const SECOND = "### Implementation review 2 of 3, HX-005: APPROVED";
const REVIEW = "HX-004 reviewer.implementation 1 of 3";
const ROUND = "HX-004 implementer 1 of 3";
const CLOSING = "HX-005 implementer 1 of 3";
const LOOP = ["CHANGES_REQUESTED", "APPROVED"];

// Each agent, with the points at which it is at work and its result is not saved. `closed` tells that it
// had already changed the task, which the workflow had not checked.
const ROLES = {
  reviewer: { label: REVIEW, title: "reviewer.implementation (codex model-astra)", verdicts: LOOP, before: `agent ${REVIEW}: working`, after: [`before ${REVIEW}: look 2`, `before ${REVIEW}: check`] },
  corrector: { label: ROUND, title: "implementer (claude opus)", verdicts: LOOP, before: `agent ${ROUND}: start`, after: [`agent ${ROUND}: corrected`, `before ${ROUND}: look 1`, `before ${ROUND}: check`, "before state write 2"] },
  closer: { label: CLOSING, title: "implementer (claude opus)", verdicts: ["APPROVED"], before: `agent ${CLOSING}: start`, after: [`agent ${CLOSING}: closed`, `before ${CLOSING}: check`], closed: true },
};

const agentsIn = (events) => events.filter((event) => event.startsWith("agent HX")).map((event) => event.slice(6));
const lastBrief = (server, label) => [...server.threads.values()].filter(({ step }) => step === label).at(-1).options.brief;
const effectsIn = (events) => events.filter((event) => /^agent HX|^(task|state) write/.test(event));
const once = (action) => {
  let done = false;
  return async (request) => (done ? undefined : ((done = true), action(request)));
};
const says = (value) => once(async () => ({ outcome: "done", value }));
const asks = async ({ thread, waitForever }) => ((thread.pendingRequestCount = 1), waitForever());
const isStopped = (run, code) => assert.match(run.detail, new RegExp(`^Task 0002, HX-00\\d: stopped \\(${code}\\)\\. .+Next step: .+`, "s"));

/**
 * Cuts a run at `points`. The same run comes back, or is `gone` and the human starts a new one.
 * `after` is what happened since then.
 */
async function cut(t, { points, verdicts = LOOP, on = {}, gone = false, before = () => {}, meanwhile = () => {}, ...options }) {
  const project = await makeProject(t);
  const actions = Object.fromEntries(Object.entries(on).map(([at, action]) => [at, (request) => action({ ...request, project })]));
  const server = createServer({ agent: standIns({ verdicts, on: actions }), ...options });
  before(server);
  const down = interrupt(server, points, { gone, meanwhile: async () => (server.events.push("mark"), meanwhile({ project, server })) });
  let run = await server.start(project.input);
  assert.ok(down.down, `it did not go down: ${run.detail}`);
  down.restore();
  if (gone) run = await server.start(project.input);
  assert.deepEqual(server.working(), []);
  return { project, server, run, after: server.events.slice(server.events.indexOf("mark")) };
}

/** Starts again as the message says, and returns what happened. */
async function again({ project, server, run }) {
  const [, input] = run.detail.match(/ Command: t3 workflow start spartan-implementation-review --key "again-\$\(date \+%s\)" --input '(.+)'$/);
  assert.deepEqual(JSON.parse(input), project.input);
  const from = server.events.length;
  const next = await server.start(JSON.parse(input));
  return { next, events: server.events.slice(from) };
}

describe("an agent was at work", { concurrency: 8 }, () => {
  for (const [role, { label, title, verdicts, before, after: answered, closed }] of Object.entries(ROLES)) {
    for (const point of [before, ...answered]) {
      it(`${role}, ${point}: the same run stops and says so, and a new run makes the round once`, async (t) => {
        const { project, server, run, after } = await cut(t, { points: [point], verdicts, survives: 2 });
        isStopped(run, "interrupted");
        assert.deepEqual(agentsIn(after), []);
        const { thread } = [...server.threads.values()].find(({ step }) => step === label);
        for (const words of [`"${label}" was at work`, `"${title}" (thread ${thread.threadId})`, "may have answered, even BLOCKED", "did not use that"]) assert.ok(run.detail.includes(words), `${words}: ${run.detail}`);
        assert.ok(run.detail.length < 2000);
        assert.equal(server.notifications.at(-1).message, run.detail);

        const text = await project.readTask();
        if (role === "reviewer") assert.deepEqual([await project.replies(), headingsOf(text)], [[], []]);
        if (role === "corrector") {
          const blocker = sectionText(text, "Blockers");
          assert.match(blocker, /^- Stopped by the workflow in the corrections of HX-004 \(interrupted\): /);
          assert.ok(blocker.includes(thread.threadId));
          assert.equal(sectionText(text, "Work Completed").includes("a count of 0"), false, "its answer is not used");
        }

        const { next, events } = await again({ project, server, run });
        if (closed && point !== before) {
          // The task shows an end that nobody checked, so it is not closed again.
          assert.match(run.detail, /did not check how that round left the task/);
          isStopped(next, "task");
          return assert.deepEqual(agentsIn(events), []);
        }
        assert.equal(next.status, "completed", next.detail);
        assert.equal(agentsIn(events).filter((name) => name === label).length, 1);
        assert.deepEqual(headingsOf(await project.readTask()), verdicts === LOOP ? [FIRST, SECOND] : [FIRST.replace("CHANGES_REQUESTED", "APPROVED")]);
        if (role === "corrector") assert.match(lastBrief(server, label), /Look at them first/);
        return assert.equal((await project.replies()).length, verdicts.length);
      });
    }

    it(`${role}, with a run that is gone: a new run makes the round once, or stops`, async (t) => {
      for (const point of [before, answered.at(-1)]) {
        const { server, run, after } = await cut(t, { points: [point], verdicts, gone: true });
        if (role === "corrector") assert.match(lastBrief(server, label), /Look at them first/, point);
        if (closed && point !== before) {
          isStopped(run, "task");
          assert.deepEqual(agentsIn(after), []);
        } else {
          assert.equal(run.status, "completed", run.detail);
          assert.equal(agentsIn(after).filter((name) => name === label).length, 1);
        }
      }
    });

    it(`${role}, and T3 Code goes down again during the checks: still no agent`, async (t) => {
      for (const second of ["stop agent", "confirm the end 1", "restart setting 1", "check refs"]) {
        const { run, after } = await cut(t, { points: [before, `lost ${label}: ${second}`], verdicts });
        isStopped(run, "interrupted");
        assert.deepEqual(agentsIn(after), []);
      }
    });

    // The run that did not go down stops for each of these. Nothing here is repeated, so none is lost.
    const seen = {
      "a question": asks,
      "a second try": async ({ tryAgain }) => void tryAgain(),
      "a usage limit": async () => Promise.reject(new Error("You hit your usage limit.")),
      "the time is over": async ({ server, waitForever }) => ((server.clock += 5 * 3_600_000), waitForever()),
    };
    for (const [name, act] of Object.entries(seen)) {
      it(`${name}, ${role}: the same run repeats nothing, and names the conversation to read`, async (t) => {
        const [, at] = before.split(": ");
        const point = name.includes("try") ? before : `before ${label}: look ${role === "reviewer" ? 2 : 1}`;
        const { run, after } = await cut(t, { points: [point], verdicts, on: { [`${role}: ${at}`]: once(act) } });
        isStopped(run, "interrupted");
        assert.match(run.detail, /\(thread workflow:[0-9a-f]{64}\)/);
        assert.deepEqual(agentsIn(after), []);
      });
    }

    it(`${role}, an agent's run without the agent's step: its end is not confirmed, and nothing goes on`, async (t) => {
      const lose = ({ server }) => {
        const { showRun } = server.host;
        server.host.showRun = async (...request) => {
          const { run, steps } = await showRun(...request);
          return { run, steps: steps.filter(({ name }) => name !== label) };
        };
      };
      const same = await cut(t, { points: [before], verdicts, meanwhile: lose });
      isStopped(same.run, "crash-unconfirmed");
      assert.match(same.run.detail, /does not show the step of the agent/);
      assert.deepEqual(effectsIn(same.after), []);
      if (role === "reviewer") return; // A new run does not confirm the end of a reviewer.
      const fresh = await cut(t, { points: [before], verdicts, meanwhile: lose, gone: true });
      isStopped(fresh.run, "crash-unconfirmed");
      assert.deepEqual(effectsIn(fresh.after), []);
    });
  }

  it("the number of tries is not known, or is more than two: the end is not confirmed, and nothing goes on", async (t) => {
    for (const attempts of [undefined, null, "1", 1.5, -1, 3]) {
      const count = ({ server }) => {
        const { showRun } = server.host;
        server.host.showRun = async (...request) => {
          const { run, steps } = await showRun(...request);
          return { run, steps: steps.map((step) => (step.kind === "agent" ? { ...step, attempts } : step)) };
        };
      };
      const { run, after } = await cut(t, { points: [ROLES.corrector.before], meanwhile: count });
      isStopped(run, "crash-unconfirmed");
      assert.match(run.detail, /how many tries the agent had/, String(attempts));
      assert.deepEqual(effectsIn(after), []);
    }
  });

  it("the end of the reviewer cannot be confirmed, also before the first look at it: nothing is written and no agent starts", async (t) => {
    const cases = [[`before ${REVIEW}: look 1`, {}, /was not seen before T3 Code went down/], [`before ${REVIEW}: look 2`, { survives: null }, /is still running/]];
    for (const [point, options, reason] of cases) {
      const { project, run, after } = await cut(t, { points: [point], ...options });
      isStopped(run, "crash-unconfirmed");
      assert.match(run.detail, reason);
      assert.ok(run.detail.includes(`"${REVIEW}" was at work`));
      assert.deepEqual(effectsIn(after), []);
      assert.deepEqual(await project.replies(), []);
    }
  });

  it("a closing agent whose history cannot be read: each new run stops and keeps the run that it is of", async (t) => {
    let failing = true;
    const lose = ({ server }) => {
      const { showRun } = server.host;
      server.host.showRun = async (...request) => (failing ? Promise.reject(new Error("The command failed.")) : showRun(...request));
    };
    const { project, server, run, after } = await cut(t, { points: [ROLES.closer.before], verdicts: ["APPROVED"], meanwhile: lose, gone: true });
    isStopped(run, "crash-unconfirmed");
    const kept = await readFile(project.stateFile, "utf8");
    isStopped(await server.start(project.input), "crash-unconfirmed");
    assert.equal(await readFile(project.stateFile, "utf8"), kept);
    assert.deepEqual(effectsIn(after), []);
    failing = false;
    assert.equal((await server.start(project.input)).status, "completed");
  });

  it("a check fails: nothing is written, the message says both, and a new run goes on once the cause is gone, with the warning about partial edits", async (t) => {
    const restarts = (on) => ({ server }) => void (server.host.restartSetting = async () => ({ on, where: "for all projects" }));
    for (const [code, reason, options] of [["settings", /is on in T3 Code/, { meanwhile: restarts(true) }], ["crash-unconfirmed", /still running/, { survives: null }]]) {
      const { project, server, run, after } = await cut(t, { points: [ROLES.corrector.before], ...options });
      isStopped(run, code);
      assert.match(run.detail, reason);
      assert.match(run.detail, /may have answered, even BLOCKED.+half-way, and nothing was written.+Command: t3/s);
      assert.deepEqual(effectsIn(after), []);
      restarts(false)({ server });
      server.endProcesses();
      assert.equal((await again({ project, server, run })).next.status, "completed");
      assert.match(lastBrief(server, ROUND), /Look at them first/, code);
    }
  });

  it("T3 Code made a second try after the last look: the conversation to read is the one of that try", async (t) => {
    const retries = () => once(async ({ wait, tryAgain }) => (await wait(), await wait(), void tryAgain()));
    const cases = [
      [REVIEW, LOOP, "reviewer: start"],
      [ROUND, LOOP, "corrector: start"],
      [CLOSING, ["APPROVED"], "closer: start"],
    ];
    for (const [label, verdicts, at] of cases) {
      const { server, run } = await cut(t, { points: [`before ${label}: look 2`], verdicts, on: { [at]: retries() } });
      isStopped(run, "interrupted");
      const [first, second] = [...server.threads.values()].filter(({ step }) => step === label).map(({ thread }) => thread.threadId);
      assert.ok(second, label);
      assert.ok(run.detail.includes(`(thread ${second})`), label);
      assert.ok(!run.detail.includes(first), label);
    }
  });

  it("a commit is told with the stop, and is in the block", async (t) => {
    const commit = async ({ project }) => void (await git(project.repository, "commit", "-qam", "not allowed"));
    for (const [gone, code] of [[false, "interrupted"], [true, "refs-changed"]]) {
      const { project, run, after } = await cut(t, { points: [ROLES.corrector.before], on: { "corrector: start": once(commit) }, gone });
      isStopped(run, code);
      const refs = /The round changed HEAD and a Git ref of the code repository/;
      assert.match(run.detail, refs);
      assert.match(sectionText(await project.readTask(), "Blockers"), refs);
      assert.deepEqual(agentsIn(after), []);
    }
  });

  it("a run that the human cancels while T3 Code is down: the block does not use the answer, and says so", async (t) => {
    const value = summaryText("HX-004", { result: "BLOCKED", blocker: "An API is missing." });
    const { project, run } = await cut(t, { points: [ROLES.corrector.after[1]], on: { "corrector: corrected": says(value) }, meanwhile: ({ server }) => server.cancelAll("Not now.") });
    assert.equal(run.status, "cancelled");
    const blocker = sectionText(await project.readTask(), "Blockers");
    assert.match(blocker, /\(cancelled\): The human cancelled the run\. Read its conversation.+thread workflow:.+may have answered, even BLOCKED/);
    assert.doesNotMatch(blocker, /An API is missing/);
  });

  it("the end of the first try is confirmed too, and not only of the second", async (t) => {
    const asked = new Set();
    const { server } = await cut(t, {
      points: [ROLES.corrector.before],
      on: { "corrector: start": once(async ({ tryAgain }) => void tryAgain()) },
      before: ({ host }) => {
        const { findSurvivor } = host;
        host.findSurvivor = (request) => (asked.add(request.threadId), findSurvivor(request));
      },
    });
    const tries = [...server.threads.values()].filter(({ step }) => step === ROUND).map(({ thread }) => thread.threadId);
    assert.equal(tries.length, 2);
    assert.deepEqual([...asked].sort(), tries.sort());
  });
});

describe("no result was left to save", { concurrency: 8 }, () => {
  it("the result was saved: the same run goes on, and that agent does not start again", async (t) => {
    const cases = [[REVIEW, `lost ${REVIEW}: check`, 1], [ROUND, "before task write 2", 1], [ROUND, "after task write 2", 1], [ROUND, `lost ${ROUND}: check`, 1], [CLOSING, "before notice", 0]];
    for (const [label, point, left] of cases) {
      const { project, run, after } = await cut(t, { points: [point], verdicts: label === CLOSING ? ["APPROVED"] : LOOP });
      assert.equal(run.status, "completed", `${point}: ${run.detail}`);
      assert.ok(!agentsIn(after).includes(label), point);
      assert.equal(agentsIn(after).length > 0, left > 0, point);
      assert.equal((await project.replies()).length, headingsOf(await project.readTask()).length);
    }
  });

  it("a stop decided before the crash stands", async (t) => {
    const { run, after } = await cut(t, { points: [`before ${REVIEW}: stop agent`], on: { "reviewer: working": asks } });
    isStopped(run, "request");
    assert.deepEqual(agentsIn(after), []);
  });

  it("a reply that was refused before the crash is not reviewed again by itself", async (t) => {
    const { project, run, after } = await cut(t, { points: [`lost ${REVIEW}: check`], on: { "reviewer: working": async () => ({ outcome: "done", value: "No closing lines." }) } });
    isStopped(run, "interrupted");
    assert.deepEqual(agentsIn(after), []);
    assert.deepEqual(await project.replies(), ["HX-004-implementation-review.not-captured.txt"]);
  });

  it("another reply is stored meanwhile for the review that was interrupted: it is not taken as the one of this run", async (t) => {
    const { run } = await cut(t, { points: [`before ${REVIEW}: check`], meanwhile: ({ project }) => project.storeReply("HX-004", "APPROVED") });
    isStopped(run, "interrupted");
  });
});
