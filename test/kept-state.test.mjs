// The state that the workflow keeps. One function reads it whole, and a round that goes on
// from a state with any field gone, empty or not known stops, says which one, and writes nothing.

import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import { findGap } from "../src/rules.mjs";
import { sectionText } from "../src/task-file.mjs";
import { hashOf } from "../src/task-store.mjs";
import { standIns } from "./support/agents.mjs";
import { createServer, loseDisk } from "./support/engine.mjs";
import { headingsOf, makeProject } from "./support/project.mjs";

const ENDS = ["stopped", "unconfirmed", "finished", "refused"];
const KINDS = ["recorded", "closing", "ended", "given-up", "resumed", ...ENDS];
const PARTS = ["head", "refs", "index", "tracked", "untracked"];
const valid = (kind) => ({
  handoff: "HX-004",
  kind,
  run: "run-1",
  since: 1,
  project: Object.fromEntries(PARTS.map((part) => [part, `${part} 1`])),
  partial: true,
  from: hashOf("before"),
  expected: hashOf("after"),
  ...(ENDS.includes(kind) ? { after: "after" } : {}),
});
const fieldsOf = (state) => [...Object.keys(state), ...PARTS.map((part) => `project.${part}`)];
const put = (state, field, value) => {
  const [name, part] = field.split(".");
  return { ...state, [name]: part ? { ...state[name], [part]: value } : value };
};
/** What the human must read for each field. */
const SAYS = {
  handoff: /handoff/,
  kind: /kind of the round/,
  run: /which run began that round/,
  since: /which run began that round/,
  project: /state of the code/,
  partial: /partial edits/,
  from: /two hashes of the task/,
  expected: /two hashes of the task/,
  after: /text of that write/,
};
const says = (field) => SAYS[field.split(".")[0]];

describe("the function that reads the kept state", () => {
  // What is wrong in each field, besides its absence. A value that only looks right is one of them.
  const wrong = {
    handoff: ["HX-4", "HX-005"],
    kind: ["issued", "blocked", "constructor"],
    since: ["1", 0, -1, NaN],
    partial: ["true", 0],
    from: ["before", hashOf("before").slice(1), hashOf("before").toUpperCase()],
    expected: ["after", `${hashOf("after")}\n`],
    project: ["text", []],
    after: ["before", "after "],
  };
  for (const kind of KINDS) {
    it(`${kind}: takes a whole state, and refuses each field that is gone, empty, of another type or not known`, () => {
      const state = valid(kind);
      assert.equal(findGap(state, "HX-004"), null);
      for (const field of fieldsOf(state)) {
        for (const value of [undefined, null, "", "  ", {}, 7.5, ...(wrong[field] ?? [])]) {
          if (field === "since" && value === 7.5) continue;
          const gap = findGap(put(state, field, value), "HX-004");
          assert.match(gap ?? "nothing", says(field), `${field}: ${JSON.stringify(value)}`);
          assert.match(gap, /missing/);
        }
      }
    });
  }
  it("refuses what is no state at all", () => {
    for (const state of [null, undefined, "text", 1, [], {}]) assert.match(findGap(state, "HX-004"), /missing/);
  });
});

const asks = async ({ project, thread, waitForever }) => {
  await writeFile(path.join(project.repository, "src/last-items.mjs"), "export const half = true;\n");
  thread.pendingRequestCount = 1;
  return waitForever();
};
const RECORDED = "after task write 1";
const CHANGES = ["CHANGES_REQUESTED", "APPROVED"];
// Each moment at which the state is there to go on from: `kind`, and where the first run is cut.
// `made` tells that the write of the task was made, so that the round itself goes on.
const MOMENTS = {
  "a review that asks for changes is being recorded": { kind: "recorded", point: "before task write 1", verdicts: CHANGES, ways: ["same", "new"] },
  "an approval is being recorded": { kind: "closing", point: "before task write 1", verdicts: ["APPROVED"], ways: ["same", "new"] },
  "a review that is BLOCKED is being recorded": { kind: "ended", point: "before task write 1", verdicts: ["BLOCKED"], ways: ["same", "new"] },
  "a record was given up": { kind: "given-up", point: "before task write 1", verdicts: CHANGES, ways: ["new"], givesUp: true },
  "a correction was recorded": { kind: "recorded", point: RECORDED, verdicts: CHANGES, ways: ["same", "new"], made: true },
  "a correction is going on": { kind: "recorded", point: "agent HX-004 implementer 1 of 3: start", verdicts: CHANGES, ways: ["same"], made: true },
  "a correction was answered": { kind: "finished", point: "before task write 2", verdicts: CHANGES, ways: ["same", "new"], made: true },
  "a stop was left": { kind: "stopped", point: null, verdicts: CHANGES, on: asks, ways: ["new"] },
  "a stop is being left": { kind: "stopped", point: "before task write 2", verdicts: CHANGES, on: asks, ways: ["same", "new"], made: true },
  "a stop with no confirmed end is being left": { kind: "unconfirmed", point: "before task write 2", verdicts: CHANGES, on: asks, lingers: null, ways: ["new"], made: true },
  "a stopped correction is being taken up": { kind: "resumed", stopped: true, point: "before task write 1", verdicts: ["APPROVED"], ways: ["same", "new"] },
  "a stopped correction was taken up": { kind: "resumed", stopped: true, point: RECORDED, verdicts: ["APPROVED"], ways: ["same", "new"], made: true },
  "the closing round waits": { kind: "closing", point: RECORDED, verdicts: ["APPROVED"], ways: ["same", "new"], fails: true },
};

const agentsIn = (events) => events.filter((event) => event.startsWith("agent HX"));

/** Cuts a run at the moment, spoils the state while nobody works, and goes on. */
async function goOn(t, { point, verdicts, on, lingers = 8, stopped, givesUp, fails = point !== RECORDED }, way, spoil) {
  const project = await makeProject(t);
  const ask = (request) => asks({ ...request, project });
  if (stopped) await createServer({ agent: standIns({ verdicts: ["CHANGES_REQUESTED"], on: { "corrector: start": ask } }) }).start(project.input);
  const server = createServer({ agent: standIns({ verdicts, on: on ? { "corrector: start": ask } : {} }), crashes: way === "same" ? [point] : [], lingers });
  let left = null;
  const between = async () => {
    server.events.push("mark");
    await spoil(project);
    left = { task: await project.readTask(), state: await readFile(project.stateFile, "utf8") };
  };
  if (way === "same") server.beforeReturn = between;
  const disk = way === "new" && point ? loseDisk(server, point, { fails }) : null;
  let run = await server.start(project.input);
  if (way === "new") {
    disk?.restore();
    server.endProcesses();
    if (givesUp) {
      await project.changeTask((text) => text.replace("Keep it small", "Keep it large"));
      await server.start(project.input);
    }
    await between();
    run = await server.start(project.input);
  }
  return { project, server, run, left, events: server.events.slice(server.events.lastIndexOf("mark")) };
}

describe("a round goes on from the kept state", { concurrency: 6 }, () => {
  for (const [moment, options] of Object.entries(MOMENTS)) {
    for (const way of options.ways) {
      it(`${moment}, ${way === "same" ? "the same run" : "a new run"}: each field of the state is needed`, async (t) => {
        let state = null;
        const whole = await goOn(t, options, way, async (project) => (state = await project.readState()));
        assert.equal(state.kind, options.kind);
        assert.equal(findGap(state, state.handoff), null, "the workflow writes whole states");
        assert.doesNotMatch(whole.run.detail ?? "", /missing/);

        for (const field of fieldsOf(state)) {
          const { project, run, left, events } = await goOn(t, options, way, (cut) => cut.changeState((now) => put(now, field, undefined)));
          assert.match(run.detail, /stopped \((resume|state|request|interrupted)\).+Next step:/, field);
          assert.match(run.detail, says(field), field);
          assert.match(run.detail, /missing/, field);
          assert.deepEqual(agentsIn(events), [], field);
          const text = await project.readTask();
          assert.deepEqual(headingsOf(text), headingsOf(left.task), field);
          if (!options.made || text === left.task) {
            assert.equal(text, left.task, field);
            assert.equal(await readFile(project.stateFile, "utf8"), left.state, field);
          } else {
            // The correction does not go on, and its stop is the one thing that is written.
            assert.match(text, /^status: blocked$/m, field);
            assert.match(sectionText(text, "Blockers"), /^- (Stopped by the workflow in the corrections of|The corrections of) HX-004/, field);
          }
        }
      });
    }
  }
});
