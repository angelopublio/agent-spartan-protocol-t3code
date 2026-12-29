// The three checks that come before any write when a run goes on. Each way that a
// correction can end is cut at each of its points. Then one check fails, in the same run and in new
// ones, and nothing may be written. Once its cause is gone, a new run goes on from there.

import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { it } from "node:test";

import { parseTask, sectionText } from "../../src/task-file.mjs";
import { summaryText } from "./agents.mjs";
import { createServer, loseDisk } from "./engine.mjs";
import { checkAnswerOf, forEach, noting, pointsOf } from "./points.mjs";
import { FREEZE, headingsOf, limitChange, makeProject } from "./project.mjs";

const FIRST = "### Implementation review 1 of 5, HX-004: CHANGES_REQUESTED";
const SECOND = "### Implementation review 2 of 5, HX-005: APPROVED";
const ROUND = "HX-004 implementer";
const START = `before ${ROUND} 1 of 5`;
// The task has a limit that the human changed, so each run must be told of it.
const TASK = { limits: [FREEZE, limitChange(3, 5, 1)] };
const CONFIRMED = { confirmedLimit: 5 };

const once = (action) => {
  let done = false;
  return async (request) => (done ? undefined : ((done = true), action(request)));
};
const half = (project) => writeFile(path.join(project.repository, "src/last-items.mjs"), "export const half = true;\n");
const answers = (value) => () => ({ "corrector: corrected": async () => ({ outcome: "done", value }) });
const WAYS = {
  "goes to its end": { on: () => ({}), whole: true, answers: true },
  "is refused": { on: answers(summaryText("HX-004", { result: "BLOCKED", blocker: "An API is missing." })), answers: true, refuses: true },
  "has a summary that is not valid": { on: answers("Done."), answers: true, refuses: true },
  "stops": { on: (project) => ({ "corrector: start": once(async ({ thread, waitForever }) => (await half(project), (thread.pendingRequestCount = 1), waitForever())) }) },
  "is cancelled": { on: (project) => ({ "corrector: start": once(async ({ server, waitForever }) => (await half(project), server.cancelAll("Not now."), waitForever())) }) },
};

/** What each check needs to fail, and what the human reads then. */
const CHECKS = {
  setting: { says: /stopped \(settings\).+is on in T3 Code.+Turn it off in Settings/s },
  end: { says: /stopped \(crash-unconfirmed\).+still running.+end them yourself/s, survives: null, lingers: null },
  limit: { says: /stopped \(confirmation\).+nobody confirmed.+as `confirmedLimit`/s },
};

const filesOf = async (project) => ({ task: await project.readTask(), state: await readFile(project.stateFile, "utf8").catch(() => null) });
const isHalfway = (text) => {
  const { meta, entries } = parseTask(text);
  return meta.status === "active" && meta.next_handoff_id === "none" && entries.at(-1).verdict === "CHANGES_REQUESTED";
};
const isRefused = (text) => sectionText(text, "Blockers").startsWith("- The implementer did not finish the corrections of HX-004:");
const isUnconfirmed = (text) => /^- The corrections of HX-004 stopped .+could not be confirmed/.test(sectionText(text, "Blockers"));
const isStopped =(text) => sectionText(text, "Blockers").startsWith("- Stopped by the workflow in the corrections of HX-004");

// T3 Code went down before the implementer started, and never shows its step. Its end cannot be confirmed, now
// or later, and the human may read that before the cause that the test makes.
const UNSEEN = /stopped \(crash-unconfirmed\).+does not show the step of the agent.+Next step:/s;

/** Declares the tests of one check: in the same run, unless only the start of a run makes it, and in a new one. */
export function crossCheck(check, { sameRun }) {
  for (const [name, way] of Object.entries(WAYS)) {
    for (const same of sameRun ? [true, false] : [false]) {
      it(`a correction that ${name}, cut at each ${same ? "point, in the same run" : "write, in a new run"}: nothing is written until the check passes`, async (t) => {
        const options = (project) => ({ verdicts: ["CHANGES_REQUESTED", "APPROVED"], on: way.on(project) });
        const all = await pointsOf(t, options, { onlyWrites: !same, task: TASK, input: CONFIRMED });
        // The points before the correction are the same for each way.
        const points = same && !way.whole ? all.slice(all.indexOf(START)) : all;
        assert.ok(points.length >= (way.whole ? (same ? 40 : 10) : 6), `only ${points.length} points`);
        await forEach(points, (point) => cross(t, { check, way, same, point, options }));
      });
    }
  }
}

async function cross(t, { check, way, same, point, options }) {
  const isUnseen = /^begin \S+ implementer/.test(point);
  const { says, survives = 0, lingers = 8 } = CHECKS[check];
  const project = await makeProject(t, { task: TASK });
  const server = createServer({ agent: noting(options(project), () => server), crashes: same ? [point] : [], survives, lingers });
  const start = (input = CONFIRMED) => server.start({ ...project.input, ...input });
  let [fails, left, isThere] = [false, null, null];
  server.host.restartSetting = async () => (fails && check === "setting" ? { on: true, where: "for all projects" } : { on: false });
  const goesDown = async () => {
    fails = true;
    left = await filesOf(project);
    isThere = server.hasImplementer();
    server.events.push("mark");
  };

  // Nothing is written and no agent starts, and the human reads why, also when a correction waits.
  const expectNothing = async (run, sure) => {
    const events = server.events.slice(server.events.lastIndexOf("mark"));
    const done = events.filter((event) => /^(task|state) write|^agent HX/.test(event));
    assert.deepEqual(done, [], run.detail);
    assert.deepEqual(await filesOf(project), left);
    if (!sure && !isHalfway(left.task)) return;
    const read = server.notifications.at(-1)?.message ?? "";
    if (!isUnseen || (fails && !UNSEEN.test(read))) assert.match(read, says);
    else assert.match(read, UNSEEN);
    if (isHalfway(left.task)) assert.match(read, /corrections of HX-004 are half-way.+nothing was written.+Next step:/is);
  };

  if (same) {
    server.beforeReturn = goesDown;
    const run = await start();
    assert.ok(server.events.includes("crash"), "it did not go down");
    if (check === "setting" || isThere) await expectNothing(run, false);
  } else {
    const disk = loseDisk(server, point);
    await start();
    assert.ok(disk.lost, "the point was not reached");
    disk.restore();
    await goesDown();
  }

  // While the cause stays, each new run says the same.
  if (isThere || check !== "end") {
    // Every task that a new run would write in, or whose round it would go on with.
    const { meta } = parseTask(left.task);
    const isStored = (await project.replies()).some((name) => name.startsWith(meta.next_handoff_id));
    const waits = isHalfway(left.task) || isStopped(left.task) || (meta.status === "active" && (meta.phase === "verifying" || isStored));
    // A task that is closed, or that waits for a decision, stops by itself, and only the setting comes before that.
    const sure = check === "setting" || waits || (check === "limit" && meta.status === "active");
    for (let i = 0; i < 2 && (waits || (check !== "end" && !same)); i += 1) {
      if (same) left = await filesOf(project);
      await expectNothing(await start(check === "limit" ? {} : CONFIRMED), sure);
    }
  }

  // The cause is gone. An answer of the implementer that was saved is used.
  fails = false;
  server.endProcesses();
  let text = await project.readTask();
  if (isUnseen) {
    server.events.push("mark");
    return expectNothing(await start(), true);
  }
  // With T3 Code up, a stop whose agent did not end is a block that only a person clears.
  const isLeft = () => check === "end" && isUnconfirmed(text);
  for (let i = 0; !/^status: completed$/m.test(text) && !isRefused(text) && !isLeft(); i += 1) {
    assert.ok(i < 4, `the task did not reach its end: ${server.notifications.at(-1)?.message}`);
    await start();
    text = await project.readTask();
  }
  assert.deepEqual(parseTask(text).problems, []);
  if (isLeft()) return;
  assert.equal(isRefused(text), Boolean(way.refuses));
  assert.deepEqual(headingsOf(text), way.refuses ? [FIRST] : [FIRST, SECOND]);
  if (way.answers) checkAnswerOf(ROUND, server);
}
