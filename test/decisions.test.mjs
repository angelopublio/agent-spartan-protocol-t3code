// What a new run does with each task that an earlier one may leave: it decides from the task and the
// stored replies alone. The confirmed limit and the restart setting come before any write and any agent.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { standIns } from "./support/agents.mjs";
import { createServer } from "./support/engine.mjs";
import { FREEZE, headingsOf, limitChange, makeProject } from "./support/project.mjs";

const FIRST = "### Implementation review 1 of 5, HX-004: CHANGES_REQUESTED";
const CONFIRMED = { confirmedLimit: 5 };

// The write or the agent at which the earlier run is cut, and how the new one ends.
const LEFT = {
  "a review is pending": { point: "agent HX-004 reviewer.implementation 1 of 5: working", first: "agent HX-004 reviewer.implementation 1 of 5" },
  "its reply is stored": { point: "before task write 1", first: "task write 1" },
  "the corrections were not started": { point: "after task write 1", code: "unfinished" },
  "the corrections are half-made": { point: "agent HX-004 implementer 1 of 5: corrected", code: "unfinished" },
  "the next review was issued": { point: "after task write 2", first: "agent HX-005 reviewer.implementation 2 of 5" },
  "the approval was recorded": { point: "after task write 3", code: "state" },
  "the closing round did not end": { point: "agent HX-006 implementer 2 of 5: start", code: "state" },
  "the closing round changed the task": { point: "agent HX-006 implementer 2 of 5: closed", code: "task" },
};
const effectsIn = (events) => events.filter((event) => /^(task|record) write|^agent HX/.test(event));

async function leftAt(t, point) {
  const project = await makeProject(t, { task: { limits: [FREEZE, limitChange(3, 5, 1)] } });
  const earlier = createServer({ agent: standIns({ verdicts: ["CHANGES_REQUESTED", "APPROVED"] }), crashes: [point] });
  assert.match((await earlier.start({ ...project.input, ...CONFIRMED })).detail, /stopped \(interrupted\)/);
  const isReviewed = (await project.replies()).length > 0;
  // Another server: it knows nothing of the earlier run.
  const server = createServer({ agent: standIns({ verdicts: isReviewed ? ["APPROVED"] : ["CHANGES_REQUESTED", "APPROVED"] }) });
  return { project, server, start: (input = CONFIRMED) => server.start({ ...project.input, ...input }) };
}

describe("a new run", { concurrency: 8 }, () => {
  for (const [name, { point, first = null, code = null }] of Object.entries(LEFT)) {
    it(`${name}: ${code ? `stops with \`${code}\`, with no agent and no write` : "goes on, and counts no review twice"}`, async (t) => {
      const { project, server, start } = await leftAt(t, point);
      const text = await project.readTask();
      const run = await start();
      if (code) {
        assert.match(run.detail, new RegExp(`stopped \\(${code}\\)`));
        assert.deepEqual(effectsIn(server.events), []);
        assert.equal(await project.readTask(), text);
        return;
      }
      assert.equal(run.status, "completed", run.detail);
      assert.equal(effectsIn(server.events)[0], first);
      assert.deepEqual(headingsOf(await project.readTask()), [FIRST, "### Implementation review 2 of 5, HX-005: APPROVED"]);
      assert.equal((await project.replies()).length, 2);
    });

    it(`${name}: nothing happens before the limit is confirmed and the restart setting is off`, async (t) => {
      const { project, server, start } = await leftAt(t, point);
      const text = await project.readTask();
      const isActive = code !== "task";
      assert.match((await start({})).detail, isActive ? /stopped \(confirmation\)/ : /stopped \(task\)/);
      server.host.restartSetting = async () => ({ on: true, where: "for all projects" });
      assert.match((await start()).detail, /stopped \(settings\).+is on in T3 Code/);
      assert.deepEqual(effectsIn(server.events), []);
      assert.equal(await project.readTask(), text);
    });
  }
});
