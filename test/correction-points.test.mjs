// Each way that a correction can end, cut at each point of the run and at each
// of its writes. The human then starts runs on the same T3 Code, whose history is still there.

import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { summaryText } from "./support/agents.mjs";
import { atEachPoint, checkAnswerOf, checkFiles, FIRST, SECOND } from "./support/points.mjs";

const once = (action) => {
  let done = false;
  return async (request) => (done ? undefined : ((done = true), action(request)));
};
const half = (project) => writeFile(path.join(project.repository, "src/last-items.mjs"), "export const half = true;\n");
const answers = (value) => () => ({ "corrector: corrected": async () => ({ outcome: "done", value }) });
const ways = {
  // The same run, cut at each point, is in crash-points.test.mjs.
  "the implementer goes to its end": { on: () => ({}), writes: 8, onlyWrites: true },
  "the implementer refuses": { on: answers(summaryText("HX-004", { result: "BLOCKED", blocker: "An API is missing." })), writes: 4, refuses: true },
  "the implementer's summary is not valid": { on: answers("Done."), writes: 4, refuses: true },
  "the correction stops": { on: (project) => ({ "corrector: start": once(async ({ thread, waitForever }) => (await half(project), (thread.pendingRequestCount = 1), waitForever())) }), writes: 8 },
  "the human cancels it": { on: (project) => ({ "corrector: start": once(async ({ server, waitForever }) => (await half(project), server.cancelAll("Not now."), waitForever())) }), writes: 8 },
};

for (const [name, { on, writes, refuses = false, onlyWrites = false }] of Object.entries(ways)) {
  for (const dies of onlyWrites ? [true] : [false, true]) {
    test(`${name}, cut at each ${dies ? "write, with a run that never comes back" : "point"}`, async (t) => {
      const options = (project) => ({ verdicts: ["CHANGES_REQUESTED", "APPROVED"], on: on(project) });
      await atEachPoint(t, { options, least: dies ? writes : 25, dies }, async (project, first, server) => {
        const isRefused = async () => /^- The implementer did not finish the corrections of HX-004:/m.test(await project.readTask());
        let run = first;
        for (let i = 0; run.status !== "completed" && !(await isRefused()); i += 1) {
          // The agent of that round never started, which T3 Code cannot prove. It is finished by hand.
          if (i === 2 && /does not show the step of the agent/.test(run.detail)) {
            assert.match(await project.readTask(), /^status: active$[\s\S]+^next_handoff_id: none$/m);
            return assert.deepEqual(server.events.filter((event) => event.startsWith("agent HX-004 implementer")), []);
          }
          assert.ok(i < 4, `the task did not reach its end: ${run.detail}`);
          if (run.status !== "cancelled") assert.match(run.detail, /^Task 0002.+Next step:/);
          await checkFiles(project, [FIRST, SECOND]);
          run = await server.start(project.input);
        }
        const { text, headings } = await checkFiles(project, [FIRST, SECOND]);
        if (!refuses) {
          assert.match(text, /^status: completed$/m);
          assert.deepEqual(headings, [FIRST, SECOND]);
          return;
        }
        assert.match(text, /^status: blocked$/m);
        assert.deepEqual(headings, [FIRST]);
        const again = await server.start(project.input);
        assert.match(again.detail, /stopped \(task\)/);
        assert.equal(await project.readTask(), text, "no run clears it");
        checkAnswerOf("HX-004 implementer", server);
      });
    });
  }
}
