// Every way out of a stage, for each role. A change of HEAD or of a Git ref is always told, nothing is
// written on the way out, and a result counts only with everything that proves it.

import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { describe, it } from "node:test";

import { standIns } from "./support/agents.mjs";
import { createServer } from "./support/engine.mjs";
import { git, makeProject } from "./support/project.mjs";

const LOOP = ["CHANGES_REQUESTED", "APPROVED"];
const ROLES = {
  reviewer: { label: "HX-004 reviewer.implementation 1 of 3", verdicts: LOOP, last: "reviewer: working", writes: 0 },
  corrector: { label: "HX-004 implementer 1 of 3", verdicts: LOOP, last: "corrector: corrected", writes: 1 },
  closer: { label: "HX-005 implementer 1 of 3", verdicts: ["APPROVED"], last: "closer: closed", writes: 1 },
};
const REFS = /changed(?: during the review)?:? (?:[a-z ]+, )*HEAD/;
const UNCOMPARED = /could not be compared with before the stage; look at the task and at the old conversation\./;
const agentsIn = (events) => events.filter((event) => event.startsWith("agent HX")).map((event) => event.slice(6));
const commit = (project) => git(project.repository, "commit", "-qam", "not allowed");
const asks = ({ thread, waitForever }) => ((thread.pendingRequestCount = 1), waitForever());
const cancels = ({ server, waitForever }) => (server.cancelAll("Not now."), waitForever());

/** Runs until the agent of `role` reaches its last point, where `act` happens. Gives what the human read. */
async function leaves(t, role, act, { prepare = () => {} } = {}) {
  const { verdicts, last } = ROLES[role];
  const project = await makeProject(t);
  let done = false;
  const once = (request) => (done ? undefined : ((done = true), act({ ...request, project })));
  const server = createServer({ agent: standIns({ verdicts, on: { [last]: once } }) });
  prepare(server, project);
  const run = await server.start(project.input);
  assert.ok(done, `it did not get there: ${run.detail}`);
  assert.deepEqual(server.working(), []);
  assert.equal(server.notifications.length, 1);
  return { project, server, run, said: server.notifications[0].message };
}

describe("a commit is told at every way out", { concurrency: 8 }, () => {
  const goesDown = ({ server, step }, role) => server.crashAt(`agent ${step.name}: ${ROLES[role].last.split(": ")[1]}`);
  const EXITS = {
    "the end": { act: async () => undefined },
    "a stop": { act: asks },
    "a failure": { act: async () => Promise.reject(new Error("You hit your usage limit.")) },
    "a second try": { act: async ({ tryAgain }) => void tryAgain() },
    "a result with no proof": { act: async ({ step }) => void (step.attempts = null) },
    "a cancellation": { act: cancels },
    // What the check compares is gone, so its step fails on the way, and nothing can be compared.
    "an exception in the check": { act: ({ project }) => rm(project.taskFile), code: "unexpected", forgets: true },
    "a crash": { act: async (request, role) => goesDown(request, role), code: "interrupted" },
    // A server that has just started knows nothing of the run.
    "a cancellation while T3 Code is down": {
      act: async (request, role) => {
        request.server.beforeReturn = () => request.server.cancelAll("Not now.");
        goesDown(request, role);
      },
      forgets: true,
    },
  };
  for (const [role, { writes }] of Object.entries(ROLES)) {
    for (const [name, { act, code, forgets = false }] of Object.entries(EXITS)) {
      it(`${role}, ${name}`, async (t) => {
        const { said, run, server } = await leaves(t, role, async (request) => (await commit(request.project), act(request, role)));
        if (code) assert.match(said, new RegExp(`stopped \\(${code}\\)`));
        assert.equal(run.status, name.startsWith("a cancellation") ? "cancelled" : "stopped");
        assert.match(said, forgets ? UNCOMPARED : REFS);
        assert.equal(server.events.filter((event) => event.startsWith("task write")).length, writes, "nothing is written on the way out");
      });

      it(`${role}, ${name}, without a commit: nothing is said about one`, async (t) => {
        if (["the end", "an exception in the check"].includes(name)) return;
        const { said } = await leaves(t, role, (request) => act(request, role));
        assert.doesNotMatch(said, REFS);
      });
    }

    for (const name of ["a stop", "a cancellation"]) {
      it(`${role}, ${name}, and the commit comes only after it, before the comparison`, async (t) => {
        const late = async (request) => {
          request.thread.pendingRequestCount = name === "a stop" ? 1 : 0;
          if (name === "a cancellation") request.server.cancelAll("Not now.");
          // The turn that is being ended still has its last moment.
          return request.waitForever().catch(async (error) => (await commit(request.project), Promise.reject(error)));
        };
        assert.match((await leaves(t, role, late)).said, REFS);
      });
    }
  }

  it("a cancellation whose comparison cannot be made: that is told", async (t) => {
    for (const role of Object.keys(ROLES)) {
      const { said } = await leaves(t, role, async (request) => (await rm(`${request.project.repository}/.git/HEAD`), cancels(request)));
      assert.match(said, UNCOMPARED);
      assert.match(said, /Next step: .+Account profile: example \(source: table\)\.$/);
    }
  });
});

describe("a result counts only with its proof", { concurrency: 8 }, () => {
  const step = (change) => ({ steps, ...rest }) => ({ ...rest, steps: steps.flatMap((one) => (one.kind === "agent" ? change(one) : [one])) });
  const run = (change) => ({ run: shown, ...rest }) => ({ ...rest, run: { ...shown, ...change(shown) } });
  const requests = (value) => ({ thread, ...rest }) => ({ ...rest, thread: { ...thread, pendingRequestCount: value } });
  const CASES = {
    unexpected: {
      "no step": { showRun: step(() => []) },
      "a step of another kind": { showRun: step((one) => [{ ...one, kind: "step" }]) },
      "a step of another name": { showRun: step((one) => [{ ...one, name: "another" }]) },
      "no thread": { showRun: step((one) => [{ ...one, threadId: null }]) },
      ...Object.fromEntries([undefined, null, 0, -1, 1.5, "1", NaN].map((attempts) => [`attempts: ${JSON.stringify(attempts)} ${typeof attempts}`, { showRun: step((one) => [{ ...one, attempts }]) }])),
      ...Object.fromEntries([undefined, null, -1, 0.5, "0", false].map((value) => [`pendingRequestCount: ${JSON.stringify(value)}`, { showThread: requests(value) }])),
      "no result": { showRun: run(() => ({ result: null })) },
      "a result with no outcome": { showRun: run(({ result }) => ({ result: { reply: result?.reply } })) },
      "a result with no reply": { showRun: run(() => ({ result: { outcome: "done" } })) },
    },
    "second-try": Object.fromEntries([2, 3].map((attempts) => [`attempts: ${attempts}`, { showRun: step((one) => [{ ...one, attempts }]) }])),
  };
  for (const [role, { label, verdicts }] of Object.entries(ROLES)) {
    for (const [code, cases] of Object.entries(CASES)) {
      for (const [name, changes] of Object.entries(cases)) {
        it(`${role}, ${name}: ${code}`, async (t) => {
          const project = await makeProject(t);
          const server = createServer({ agent: standIns({ verdicts }) });
          for (const [command, change] of Object.entries(changes)) {
            const show = server.host[command];
            server.host[command] = async (...request) => {
              const shown = await show(...request);
              const isOfRole = server.runs.get(request[1])?.key.endsWith(label) || server.threads.get(request[1])?.step === label;
              // While the agent works, T3 Code may not show all of this yet.
              return isOfRole && (command === "showThread" || shown.run.status === "completed") ? change(shown) : shown;
            };
          }
          const ended = await server.start(project.input);
          assert.match(ended.detail, new RegExp(`stopped \\(${code}\\)`));
          assert.equal(agentsIn(server.events).at(-1), label, "no other agent starts");
          const files = await project.replies();
          const refusedReply = code === "second-try" ? ["HX-004-implementation-review.not-captured.txt"] : [];
          assert.deepEqual(files, role === "reviewer" ? refusedReply : ["HX-004-implementation-review.txt"]);
          assert.doesNotMatch(await project.readTask(), /a count of 0 returns/);
        });
      }
    }
  }
});
