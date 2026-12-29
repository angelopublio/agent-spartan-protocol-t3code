// Every action that `decide` can return, after an earlier run whose implementer may still be
// there. The confirmed limit, the end of that implementer and the restart setting come before any write
// and before any agent starts, in a new run and in one that T3 Code interrupted on the way.

import assert from "node:assert/strict";
import { readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import * as rules from "../src/rules.mjs";
import { standIns } from "./support/agents.mjs";
import { createServer, loseDisk } from "./support/engine.mjs";
import { forEach } from "./support/points.mjs";
import { addDecision, FREEZE, git, limitChange, makeProject } from "./support/project.mjs";

const TASK = { limits: [FREEZE, limitChange(3, 5, 1)] };
const CONFIRMED = { confirmedLimit: 5 };
const once = (action) => {
  let done = false;
  return async (request) => (done ? undefined : ((done = true), action(request)));
};
const asks = (project) => ({
  "corrector: start": once(async ({ thread, waitForever }) => {
    await writeFile(path.join(project.repository, "src/last-items.mjs"), "export const half = true;\n");
    thread.pendingRequestCount = 1;
    return waitForever();
  }),
});

// Where the earlier run is cut, so that a new run decides this action first. In each of them, that run
// already had an implementer. An action with no moment here fails the first test.
const MOMENTS = {
  review: { "the next review was issued": { point: "after task write 2" } },
  record: { "a reply is stored": { point: "before state write 3" }, "its record was cut": { point: "before task write 3" } },
  correct: { "the implementer's answer was not saved": { point: "before state write 2" } },
  finish: { "an answer did not reach the task": { point: "before task write 2" }, "a stop did not reach the task": { point: "before task write 2", on: asks } },
  resume: { "a stop was left": { point: null, on: asks } },
  close: { "the approval was recorded": { point: "after task write 3", counted: 2 } },
};
const SAYS = {
  limit: /stopped \(confirmation\).+Next step:/s,
  end: /stopped \(crash-unconfirmed\).+still running.+Next step:/s,
  setting: /stopped \(settings\).+is on in T3 Code.+Next step:/s,
};
// T3 Code went down before the agent of the run started. That is said before the setting is looked at.
const UNSEEN = /stopped \(crash-unconfirmed\).+does not show the step of the agent.+Next step:/s;
const isEffect = (event) => /^(task|state) write|^agent HX/.test(event);
const filesOf = async (project) => ({ task: await project.readTask(), state: await readFile(project.stateFile, "utf8") });

/** A task as the earlier run left it, on the T3 Code that still has the history of that run. */
async function leftBy(t, { point, on = () => ({}) }) {
  const project = await makeProject(t, { task: TASK });
  const engine = { agent: standIns({ verdicts: ["CHANGES_REQUESTED", "APPROVED"], on: on(project) }) };
  const server = createServer({ agent: (...request) => engine.agent(...request) });
  const disk = point && loseDisk(server, point);
  await server.start({ ...project.input, ...CONFIRMED });
  disk?.restore();
  assert.ok(!point || disk.lost, "the earlier run was not cut");
  server.endProcesses();
  // What the reviewer returns to the next run, if it is asked.
  engine.agent = standIns({ verdicts: ["APPROVED"] });

  const { restartSetting, findSurvivor } = server.host;
  const failing = { check: null };
  server.host.restartSetting = async () => (failing.check === "setting" ? { on: true, where: "for all projects" } : restartSetting());
  server.host.findSurvivor = async (request) => (failing.check === "end" ? "A process of the agent's thread is still running." : findSurvivor(request));
  return { project, server, failing };
}

const decisionOf = (run) => run.journal.get("decide 1")?.value.decision;

/** Every point from the first decision until the first effect, which is a write or an agent that is at work. */
async function pointsBefore(t, moment, action) {
  const { project, server } = await leftBy(t, moment);
  const from = server.points.length;
  server.events.push("mark");
  const run = await server.start({ ...project.input, ...CONFIRMED });
  assert.equal(decisionOf(run)?.action, action, run.detail);
  assert.ok(decisionOf(run).begun?.run, "the decision has the run that began the round before it");
  const points = server.points.slice(from);
  const first = points.findIndex((point) => /^before (task|state) write|^agent HX/.test(point));
  return points.slice(points.indexOf("lost decide 1"), points[first].startsWith("before") ? first + 1 : first);
}

async function expectNothing({ project, server, left, run, says }) {
  const events = server.events.slice(server.events.lastIndexOf("mark"));
  assert.deepEqual(events.filter(isEffect), [], run.detail);
  assert.deepEqual(await filesOf(project), left);
  assert.match(run.detail, says);
}

it("every action that a run can decide is in the table, and no other one", () => {
  assert.deepEqual(Object.keys(MOMENTS).sort(), [...(rules.ACTIONS ?? [])].sort());
});

describe("no agent starts and nothing is written while a check fails", { concurrency: 4 }, () => {
  for (const [action, moments] of Object.entries(MOMENTS)) {
    for (const [name, moment] of Object.entries(moments)) {
      for (const check of Object.keys(SAYS)) {
        it(`${action}, when ${name}: a new run, with the ${check} failing`, async (t) => {
          const { project, server, failing } = await leftBy(t, moment);
          const left = await filesOf(project);
          failing.check = check;
          server.events.push("mark");
          for (let i = 0; i < 2; i += 1) {
            const run = await server.start({ ...project.input, ...(check === "limit" ? {} : CONFIRMED) });
            await expectNothing({ project, server, left, run, says: SAYS[check] });
          }
          // The cause is gone: a new run goes on, and does something.
          failing.check = null;
          await server.start({ ...project.input, ...CONFIRMED });
          assert.ok(server.events.slice(server.events.lastIndexOf("mark")).some(isEffect));
        });

        it(`${action}, when ${name}: the same run, cut before it does anything, with the ${check} failing`, async (t) => {
          await forEach(await pointsBefore(t, moment, action), async (point) => {
            const { project, server, failing } = await leftBy(t, moment);
            let left = null;
            server.beforeReturn = async () => {
              failing.check = check;
              // A run confirms its limit once, when it starts. One that is added later is not confirmed.
              const { counted = 1 } = moment;
              if (check === "limit") await project.changeTask(addDecision(limitChange(5, 7, counted + 1, counted)));
              left = await filesOf(project);
              server.events.push("mark");
            };
            server.crashAt(point);
            const run = await server.start({ ...project.input, ...CONFIRMED });
            assert.ok(left, "it did not go down");
            if (check !== "limit" || point === "lost decide 1") return expectNothing({ project, server, left, run, says: point.startsWith("begin") && check === "setting" ? UNSEEN : SAYS[check] });
            // After the first decision, the added line is a change of the task by another hand.
            assert.match(run.detail, /stopped \([a-z-]+\).+Next step:/s);
            assert.equal(await project.readTask(), left.task);
            const events = server.events.slice(server.events.lastIndexOf("mark"));
            return assert.deepEqual(events.filter((event) => event.startsWith("agent HX")), [], run.detail);
          });
        });
      }
    }
  }
});

it("the next review was issued, and the implementer is still there: no reviewer starts until it ends", async (t) => {
  const project = await makeProject(t);
  const server = createServer({ agent: standIns({ verdicts: ["CHANGES_REQUESTED", "APPROVED"] }), lingers: null });
  const disk = loseDisk(server, "after task write 2");
  await server.start(project.input);
  disk.restore();
  assert.ok(server.hasImplementer());
  const agents = server.events.filter((event) => event.startsWith("agent HX"));
  const run = await server.start(project.input);
  assert.match(run.detail, SAYS.end);
  assert.deepEqual(server.events.filter((event) => event.startsWith("agent HX")), agents);
  server.endProcesses();
  assert.equal((await server.start(project.input)).status, "completed");
});

it("the task changes during the checks after a crash, when this run decided to close: the closing round does not start from the old one", async (t) => {
  const project = await makeProject(t);
  const server = createServer({ agent: standIns({ verdicts: ["APPROVED"] }) });
  const { restartSetting } = server.host;
  server.beforeReturn = () => {
    server.host.restartSetting = async () => {
      server.host.restartSetting = restartSetting;
      await project.changeTask((text) => `${text}\nA line of another hand.\n`);
      return restartSetting();
    };
  };
  server.crashAt("lost decide 3");
  const run = await server.start(project.input);
  assert.equal(run.journal.get("decide 3").value.decision.action, "close");
  assert.deepEqual(server.points.filter((point) => /^agent HX-005.+start$/.test(point)), []);
  assert.match(run.detail, /stopped \(resume\).+The task changed since the workflow last wrote it.+Next step:/s);
});

for (const action of ["review", "record"]) {
  it(`${action}: a kept state that does not tell its run stops it, with nothing started or written, until the file is moved away`, async (t) => {
    const [moment] = Object.values(MOMENTS[action]);
    const { project, server } = await leftBy(t, moment);
    const { run: _, ...rest } = JSON.parse(await readFile(project.stateFile, "utf8"));
    await writeFile(project.stateFile, JSON.stringify(rest));
    const left = await filesOf(project);
    server.events.push("mark");
    const run = await server.start({ ...project.input, ...CONFIRMED });
    await expectNothing({ project, server, left, run, says: /stopped \(resume\).+which run began that round is missing.+Move that file away.+Next step:/s });
    await rename(project.stateFile, `${project.stateFile}.away`);
    assert.equal((await server.start({ ...project.input, ...CONFIRMED })).status, "completed");
  });
}

it("a stop is left in the round of an earlier run, and T3 Code goes down after the checks: they are all made again", async (t) => {
  // With the refs moved since that round began, the new run blocks the task for the earlier one.
  const point = "after task write 1";
  const leave = async () => {
    const made = await leftBy(t, { point });
    git(made.project.repository, "tag", "moved");
    return made;
  };
  const probe = await leave();
  // The earlier run has an implementer in T3 Code, which gave no answer.
  const from = probe.server.points.length;
  const whole = await probe.server.start({ ...probe.project.input, ...CONFIRMED });
  assert.match(whole.detail, /stopped \(refs-changed\).+The task is blocked/);
  const points = probe.server.points.slice(from);
  const after = points.slice(points.findIndex((name) => name.startsWith("before leave: look")), points.findIndex((name) => /^before (task|state) write/.test(name)) + 1);
  assert.ok(after.includes("before leave: block the task"), after.join(", "));
  await forEach(after, async (name) => {
    const { project, server, failing } = await leave();
    const earlier = [...server.runs.values()].find(({ key }) => key === "human-1");
    let left = null;
    let asked = 0;
    server.beforeReturn = async () => {
      failing.check = "end";
      left = await filesOf(project);
      server.events.push("mark");
    };
    // The implementer of the earlier run, as T3 Code would list it.
    server.addAgentRun(`${earlier.id}/HX-004 implementer 1 of 5`);
    const { findSurvivor } = server.host;
    server.host.findSurvivor = (request) => ((asked += 1), findSurvivor(request));
    server.crashAt(name);
    const run = await server.start({ ...project.input, ...CONFIRMED });
    assert.ok(left, "it did not go down");
    assert.ok(asked > 0);
    await expectNothing({ project, server, left, run, says: SAYS.end });
  });
});
