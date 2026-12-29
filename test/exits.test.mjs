// Every way out of a stage, for each role. A change of HEAD or of a Git ref is always told, a result
// counts only with everything that proves it, and a saved end that is not whole is never cleared.

import assert from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import { sectionText } from "../src/task-file.mjs";
import { standIns, summaryText } from "./support/agents.mjs";
import { createServer, loseDisk } from "./support/engine.mjs";
import { git, makeProject } from "./support/project.mjs";

const LOOP = ["CHANGES_REQUESTED", "APPROVED"];
const ROLES = {
  reviewer: { label: "HX-004 reviewer.implementation 1 of 3", verdicts: LOOP, last: "reviewer: working" },
  corrector: { label: "HX-004 implementer 1 of 3", verdicts: LOOP, last: "corrector: corrected" },
  closer: { label: "HX-005 implementer 1 of 3", verdicts: ["APPROVED"], last: "closer: closed" },
};
const REFS = /changed(?: during the review)?:? HEAD/;
const agentsIn = (events) => events.filter((event) => event.startsWith("agent HX")).map((event) => event.slice(6));
const commit = (project) => git(project.repository, "commit", "-qam", "not allowed");
const asks = ({ thread, waitForever }) => ((thread.pendingRequestCount = 1), waitForever());
const cancels = ({ server, waitForever }) => (server.cancelAll("Not now."), waitForever());
const edits = (project) => project.changeTask((text) => text.replace("Keep it small", "Keep it large"));

/** Runs until the agent of `role` reaches its last point, where `act` happens. Gives what the human read. */
async function leaves(t, role, act, { prepare = () => {}, ...options } = {}) {
  const { verdicts, last } = ROLES[role];
  const project = await makeProject(t);
  let done = false;
  const once = (request) => (done ? undefined : ((done = true), act({ ...request, project })));
  const server = createServer({ agent: standIns({ verdicts, on: { [last]: once } }), ...options });
  prepare(server, project);
  const run = await server.start(project.input);
  assert.ok(done, `it did not get there: ${run.detail}`);
  assert.deepEqual(server.working(), []);
  assert.equal(server.notifications.length, 1);
  return { project, server, run, said: server.notifications[0].message };
}

describe("a commit is told at every way out", { concurrency: 8 }, () => {
  const EXITS = {
    "the end": { act: async () => undefined },
    "a stop": { act: asks },
    "a failure": { act: async () => Promise.reject(new Error("You hit your usage limit.")) },
    "a second try": { act: async ({ tryAgain }) => void tryAgain() },
    "a result with no proof": { act: async ({ step }) => void (step.attempts = null) },
    "a cancellation": { act: cancels },
    // What the check compares is gone, so its step fails on the way.
    "an exception in the check": { act: ({ project }) => rm(project.taskFile), code: "unexpected" },
    "a crash": { act: async ({ server, step }) => server.crashAt(`agent ${step.name}: ${step.name.includes("reviewer") ? "working" : step.name.includes("HX-005") ? "closed" : "corrected"}`), code: "interrupted" },
    "a cancellation while T3 Code is down": {
      act: async ({ server, step }) => {
        server.beforeReturn = () => server.cancelAll("Not now.");
        server.crashAt(`agent ${step.name}: ${step.name.includes("reviewer") ? "working" : step.name.includes("HX-005") ? "closed" : "corrected"}`);
      },
      forgets: ["reviewer"],
    },
  };
  for (const role of Object.keys(ROLES)) {
    for (const [name, { act, code, forgets = [] }] of Object.entries(EXITS)) {
      it(`${role}, ${name}`, async (t) => {
        const { said, run } = await leaves(t, role, async (request) => (await commit(request.project), act(request)));
        if (code) assert.match(said, new RegExp(`stopped \\(${code}\\)`));
        assert.equal(run.status, name.startsWith("a cancellation") ? "cancelled" : "stopped");
        // Before the first record nothing is kept, so a server that has just started has nothing to compare with.
        assert.match(said, forgets.includes(role) ? /HEAD and the refs were not checked, because nothing is left to compare/ : REFS);
      });

      it(`${role}, ${name}, without a commit: nothing is said about one`, async (t) => {
        if (["the end", "an exception in the check"].includes(name)) return;
        const { said } = await leaves(t, role, act);
        assert.doesNotMatch(said, REFS);
        // Without the number of tries, the end of an implementer is not confirmed either.
        if (name !== "a result with no proof") assert.doesNotMatch(said, /may still change/);
      });
    }

    for (const [name, act] of [["a stop", asks], ["a cancellation", cancels]]) {
      if (role === "reviewer") continue; // Codex's processes may be of other conversations while T3 Code is up.
      it(`${role}, ${name}, and the commit comes only after it, before the agent ends`, async (t) => {
        const prepare = (server, project) => {
          const { findSurvivor } = server.host;
          let asked = 0;
          server.host.findSurvivor = async (request) => {
            if ((asked += 1) === 2) await commit(project);
            return findSurvivor(request);
          };
        };
        assert.match((await leaves(t, role, act, { prepare })).said, REFS);
      });

      it(`${role}, ${name}, and the end of the agent is not confirmed: that is told`, async (t) => {
        const { said, project } = await leaves(t, role, act, { lingers: null });
        if (role === "closer") assert.match(said, /HEAD and the refs may still change, because the end of the agent was not confirmed: .+still running/);
        else assert.match(sectionText(await project.readTask(), "Blockers"), /the end of the implementer's agent could not be confirmed/);
      });
    }
  }

  it("a cancellation whose own checks cannot be made: that is told", async (t) => {
    for (const role of Object.keys(ROLES)) {
      const noSetting = await leaves(t, role, async (request) => (await git(request.project.repository, "config", "--unset", "spartan.t3ReviewCopies"), cancels(request)));
      assert.match(noSetting.said, /could not be checked: look at the task, at HEAD and at the refs\. .+spartan\.t3ReviewCopies/);
      assert.match(noSetting.said, /Account profile: example \(source: table\)\./);
      const noRead = await leaves(t, role, async (request) => (await rm(path.join(request.project.repository, ".git/HEAD")), cancels(request)));
      assert.match(noRead.said, /could not be checked: look at the task, at HEAD and at the refs\. Account profile: example \(source: table\)\.$/);
    }
  });

  it("another hand changes the task too, at each moment of a correction that ends", async (t) => {
    const before = (server, project) => {
      const { replaceFile } = server.host;
      let writes = 0;
      server.host.replaceFile = async (file, ...rest) => {
        if (file.endsWith(".md") && (writes += 1) === 2) await edits(project);
        return replaceFile(file, ...rest);
      };
    };
    const changes = async (request, act) => (await commit(request.project), await edits(request.project), act(request));
    for (const act of [asks, cancels]) {
      const during = await leaves(t, "corrector", (request) => changes(request, act));
      const write = await leaves(t, "corrector", async (request) => (await commit(request.project), act(request)), { prepare: before });
      for (const { said, project } of [during, write]) {
        assert.match(said, /Another hand changed the task/);
        assert.match(said, REFS);
        assert.match(await project.readTask(), /Keep it large[\s\S]+## Blockers\n\nNone\./);
      }
    }
  });

  it("another hand changed the task of a correction that an earlier run left: a new run tells of the commit", async (t) => {
    const project = await makeProject(t);
    const server = createServer({ agent: standIns({ verdicts: LOOP }) });
    const disk = loseDisk(server, "before state write 2");
    await server.start(project.input);
    disk.restore();
    await commit(project);
    await edits(project);
    const run = await server.start(project.input);
    assert.match(run.detail, /stopped \(resume\).+Another hand changed the task/);
    assert.match(run.detail, REFS);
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

describe("a saved end that is not whole is never cleared by a run", { concurrency: 8 }, () => {
  const half = ({ project }) => writeFile(path.join(project.repository, "src/last-items.mjs"), "export const half = true;\n");
  const ENDS = {
    refused: { act: async () => ({ outcome: "done", value: summaryText("HX-004", { result: "BLOCKED", blocker: "An API is missing." }) }) },
    unconfirmed: { act: async (request) => (await half(request), asks(request)), lingers: null },
    stopped: { act: async (request) => (await half(request), asks(request)) },
    finished: { act: async () => undefined },
  };
  const FIELDS = ["handoff", "kind", "run", "since", "from", "expected", "project", "partial", "after"];
  for (const [kind, { act, lingers = 8 }] of Object.entries(ENDS)) {
    for (const field of FIELDS) {
      for (const way of ["the same run", "a new run"]) {
        it(`${kind}, without ${field}, ${way}`, async (t) => {
          const project = await makeProject(t);
          const on = { "corrector: corrected": (request) => act({ ...request, project }) };
          const same = way === "the same run";
          const server = createServer({ agent: standIns({ verdicts: LOOP, on }), crashes: same ? ["before task write 2"] : [], lingers });
          let spoiled = false;
          const spoil = async () => {
            if (spoiled) return;
            spoiled = true;
            assert.equal((await project.readState()).kind, kind);
            await project.changeState((state) => ({ ...state, [field]: undefined }));
            server.events.push("mark");
          };
          if (same) server.beforeReturn = spoil;
          const disk = same ? null : loseDisk(server, "before task write 2");
          await server.start(project.input);
          disk?.restore();
          server.endProcesses();
          await spoil();
          for (let i = 0; i < 3; i += 1) {
            const run = await server.start(project.input);
            assert.equal(run.status, "stopped", run.detail);
            assert.doesNotMatch(sectionText(await project.readTask(), "Blockers"), /^- Stopped by the workflow/);
          }
          assert.deepEqual(agentsIn(server.events.slice(server.events.indexOf("mark"))), []);
        });
      }
    }
  }
});
