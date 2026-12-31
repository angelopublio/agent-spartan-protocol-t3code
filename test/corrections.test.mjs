// A person edits the task while a run goes on, or finishes the corrections with another tool.

import assert from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import { finishByHand, standIns, summaryText } from "./support/agents.mjs";
import { createServer } from "./support/engine.mjs";
import { addDecision, CORRECTED, headingsOf, limitChange, makeProject } from "./support/project.mjs";

const FIRST = "### Implementation review 1 of 3, HX-004: CHANGES_REQUESTED";
const SECOND = "### Implementation review 2 of 3, HX-005: APPROVED";
const agentsOf = (server) => server.events.filter((event) => event.startsWith("agent HX")).map((event) => event.slice(6));
const edit = (project) => project.changeTask((text) => text.replace("Keep it small", "Keep it large"));
const asks = ({ thread, waitForever }) => ((thread.pendingRequestCount = 1), waitForever());
const cancels = ({ server, waitForever }) => (server.cancelAll("Not now."), waitForever());

const start = async (project, { verdicts = ["APPROVED"], on = {}, before = () => {} } = {}) => {
  const actions = Object.fromEntries(Object.entries(on).map(([point, action]) => [point, (request) => action({ ...request, project })]));
  const server = createServer({ agent: standIns({ verdicts, on: actions }) });
  before(server);
  return { server, run: await server.start(project.input) };
};

describe("a person edits the task", { concurrency: 8 }, () => {
  /** Edits the task right before the write number `count` of the workflow, which had already read it. */
  const beforeWrite = (count, action) => (server) => {
    const { replaceFile } = server.host;
    let seen = 0;
    server.host.replaceFile = async (file, ...rest) => {
      if (file.endsWith(".md") && (seen += 1) === count) await action();
      return replaceFile(file, ...rest);
    };
  };
  const during = (act) => async (request) => (await edit(request.project), act?.(request));
  // `then` is what the next run does: it reviews or records, or it starts no agent.
  const moments = {
    "just before the review is recorded": { write: 1, agents: 1, then: "goes on" },
    "just before an approval is recorded": { write: 1, agents: 1, verdicts: ["APPROVED"], then: "goes on" },
    "just before a block is recorded": { write: 1, agents: 1, verdicts: ["BLOCKED"], then: "blocked" },
    "while the corrections are made": { on: { "corrector: corrected": during() }, agents: 2 },
    "just before the next review is issued": { write: 2, agents: 2 },
    "just before an unfinished correction blocks the task": { write: 2, on: { "corrector: corrected": async () => ({ outcome: "done", value: summaryText("HX-004", { result: "BLOCKED", blocker: "An API is missing." }) }) }, agents: 2 },
    "during a correction that then stops": { on: { "corrector: start": during(asks) }, code: "request", agents: 2 },
    "during a correction that the human cancels": { on: { "corrector: start": during(cancels) }, code: null, agents: 2 },
  };
  for (const [name, { write, on = {}, code = "task-changed", agents, verdicts = ["CHANGES_REQUESTED", "APPROVED"], then = "unfinished" }] of Object.entries(moments)) {
    it(`${name}: nothing is written over it, and the human is told`, async (t) => {
      const project = await makeProject(t);
      let edited = null;
      const change = async () => {
        await edit(project);
        edited = await project.readTask();
      };
      const { run, server } = await start(project, { verdicts, on, before: write ? beforeWrite(write, change) : undefined });
      const [{ message }] = server.notifications;
      if (code) assert.match(run.detail, new RegExp(`stopped \\(${code}\\)`));
      else assert.equal(run.status, "cancelled");
      assert.match(message, /changed by another hand|The original changed: the task file/);
      assert.equal(agentsOf(server).length, agents);
      const text = await project.readTask();
      assert.match(text, /Keep it large[\s\S]+## Blockers\n\nNone\./);
      if (edited !== null) assert.equal(text, edited);

      // A new run records a reply that is only stored. It starts no implementer for a round of an earlier run.
      const again = await start(project);
      if (then === "goes on") return assert.equal(again.run.status, "completed", again.run.detail);
      assert.match(again.run.detail, new RegExp(`stopped \\(${then}\\)`));
      return assert.deepEqual(agentsOf(again.server), []);
    });
  }

  it("a limit change during the corrections stops them too, and is not lost", async (t) => {
    const project = await makeProject(t);
    const { run } = await start(project, { verdicts: ["CHANGES_REQUESTED"], on: { "corrector: corrected": () => project.changeTask(addDecision(limitChange(3, 5, 2, 1))) } });
    assert.match(run.detail, /stopped \(task-changed\)/);
    assert.match(await project.readTask(), /limit change: 3 to 5/);
  });
});

it("another tool finishes the corrections from the task alone, and a new run reviews", async (t) => {
  const project = await makeProject(t);
  const { run } = await start(project, { verdicts: ["CHANGES_REQUESTED"], on: { "corrector: start": asks } });
  assert.match(run.detail, /stopped \(request\)/);
  // Nothing beside the task is needed: neither the stored reply nor the record of the account profile.
  await rm(path.join(project.opsRoot, ".spartan-t3code"), { recursive: true });
  await writeFile(path.join(project.repository, "src/last-items.mjs"), CORRECTED);
  await project.changeTask(finishByHand("HX-005"));
  const again = await start(project);
  assert.equal(again.run.status, "completed", again.run.detail);
  assert.deepEqual(agentsOf(again.server), ["HX-005 reviewer.implementation 2 of 3", "HX-006 implementer 2 of 3"]);
  assert.deepEqual(headingsOf(await project.readTask()), [FIRST, SECOND]);
});
