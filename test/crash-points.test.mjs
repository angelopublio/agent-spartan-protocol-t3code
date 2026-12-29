// T3 Code goes down at every point between two effects, right before and right after each
// write included. The same run goes on or stops, a human then starts new runs, and the task always
// ends with one entry and one stored reply per review.

import assert from "node:assert/strict";
import test from "node:test";

import { standIns } from "./support/agents.mjs";
import { createServer } from "./support/engine.mjs";
import { atEachPoint, checkFiles, FIRST, SECOND } from "./support/points.mjs";
import { addDecision, limitChange } from "./support/project.mjs";

test("the whole loop, cut at each point", async (t) => {
  const options = () => ({ verdicts: ["CHANGES_REQUESTED", "APPROVED"] });
  await atEachPoint(t, { options, least: 50 }, async (project, first, server) => {
    let run = first;
    // A closing round that ended the task in the moment of the crash is not made again.
    for (let i = 0; run.status !== "completed" && !/^status: completed$/m.test(await project.readTask()); i += 1) {
      assert.equal(run.status, "stopped", run.detail);
      if (i === 0) {
        assert.match(run.detail, /stopped \((interrupted|crash-unconfirmed)\)/);
        assert.deepEqual(server.events.slice(server.events.indexOf("crash")).filter((event) => event.startsWith("agent HX")), [], "it starts no agent");
      }
      assert.ok(i < 3, `the task did not reach its end: ${run.detail}`);
      const { headings } = await checkFiles(project, [FIRST, SECOND]);
      // The human starts another run, which has only the files.
      const verdicts = headings.length > 0 || (await project.replies()).length > 0 ? ["APPROVED"] : ["CHANGES_REQUESTED", "APPROVED"];
      run = await createServer({ agent: standIns({ verdicts }) }).start(project.input);
    }
    const { text, headings } = await checkFiles(project, [FIRST, SECOND]);
    assert.deepEqual(headings, [FIRST, SECOND]);
    assert.match(text, /^status: completed$/m);
    assert.match(text, /^next_handoff_id: none$/m);
    assert.deepEqual(await project.replies(), ["HX-004-implementation-review.txt", "HX-005-implementation-review.txt"]);
  });
});

test("a limit change added during the review, cut at each point after it", async (t) => {
  const options = (project) => ({
    verdicts: ["CHANGES_REQUESTED"],
    on: {
      "reviewer: working": async () => {
        if (!(await project.readTask()).includes("limit change")) await project.changeTask(addDecision(limitChange(3, 1, 2)));
      },
    },
  });
  await atEachPoint(t, { options, from: "agent HX-004 reviewer.implementation 1 of 3: working", least: 12 }, async (project, run) => {
    assert.equal(run.status, "stopped", run.detail);
    if ((await checkFiles(project, [FIRST])).headings.length === 0) {
      // Not recorded yet: the human confirms the new limit, and the review keeps its own.
      const next = await createServer({ agent: standIns({ verdicts: ["CHANGES_REQUESTED"] }) }).start({ ...project.input, confirmedLimit: 1 });
      assert.match(next.detail, /stopped \(limit-reached\)/);
    }
    const { text, headings } = await checkFiles(project, [FIRST]);
    assert.deepEqual(headings, [FIRST]);
    assert.match(text, /^status: blocked$/m);
    assert.match(text, /^next_handoff_id: none$/m);
    assert.deepEqual(await project.replies(), ["HX-004-implementation-review.txt"]);
  });
});
