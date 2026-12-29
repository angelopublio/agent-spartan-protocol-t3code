// A new run is not told of the changed limit, which only the start of a run checks.
// See support/checks.mjs. A limit that is added while T3 Code is down is an edit of the task.

import assert from "node:assert/strict";
import { it } from "node:test";

import { standIns } from "./support/agents.mjs";
import { crossCheck } from "./support/checks.mjs";
import { createServer } from "./support/engine.mjs";
import { addDecision, headingsOf, limitChange, makeProject } from "./support/project.mjs";

crossCheck("limit", { sameRun: false });

it("a limit is added while T3 Code is down: the same run writes nothing in the task, and says that it changed", async (t) => {
  for (const point of ["before state write 1", "after state write 1", "before task write 1", "after task write 1", "agent HX-004 implementer 1 of 3: start", "before task write 2"]) {
    const project = await makeProject(t);
    const server = createServer({ agent: standIns({ verdicts: ["CHANGES_REQUESTED"] }), crashes: [point] });
    let text = null;
    server.beforeReturn = async () => {
      await project.changeTask(addDecision(limitChange(3, 5, 3, headingsOf(await project.readTask()).length)));
      text = await project.readTask();
      server.events.push("mark");
    };
    const run = await server.start(project.input);
    assert.match(run.detail, /stopped \((task-changed|limit-changed|interrupted|resume)\).+Next step:/, point);
    if (/start$|task write 2$/.test(point)) assert.match(run.detail, /Another hand changed the task/);
    assert.equal(await project.readTask(), text, point);
    assert.ok(!server.events.slice(server.events.indexOf("mark")).some((event) => event.startsWith("agent HX")), point);
  }
});
