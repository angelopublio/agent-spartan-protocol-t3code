// A correction that stops half-way, the new run that goes on with it, and a person who
// edits the task meanwhile. The points of a crash are in crash-points.test.mjs.

import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import { parseTask, sectionText } from "../src/task-file.mjs";
import { standIns, summaryText } from "./support/agents.mjs";
import { createServer, loseDisk } from "./support/engine.mjs";
import { forEach } from "./support/points.mjs";
import { addDecision, CORRECTED, envelope, FREEZE, git, headingsOf, limitChange, makeProject } from "./support/project.mjs";

const FIRST = "### Implementation review 1 of 3, HX-004: CHANGES_REQUESTED";
const SECOND = "### Implementation review 2 of 3, HX-005: APPROVED";
const agentsOf = (server) => server.events.filter((event) => event.startsWith("agent HX")).map((event) => event.slice(6));
const briefOf = (server) => [...server.threads.values()][0].options.brief;
const PART = "export const half = true;\n";
const FILE = "src/last-items.mjs";

const start = async (project, { verdicts = ["APPROVED"], on = {}, input = {}, ...options } = {}) => {
  const actions = Object.fromEntries(Object.entries(on).map(([point, action]) => [point, (request) => action({ ...request, project })]));
  const server = createServer({ agent: standIns({ verdicts, on: actions }), ...options });
  return { server, run: await server.start({ ...project.input, ...input }) };
};
const asks = async ({ project, thread, waitForever }) => {
  await writeFile(path.join(project.repository, FILE), PART);
  thread.pendingRequestCount = 1;
  return waitForever();
};

/** A project whose corrections stopped at a request for approval, with a part of the work in the code. */
async function stoppedProject(t, options) {
  const project = await makeProject(t);
  const { run, server } = await start(project, { verdicts: ["CHANGES_REQUESTED"], on: { "corrector: start": asks }, ...options });
  assert.match(run.detail, /stopped \(request\)/);
  return { project, run, server, text: await project.readTask() };
}

describe("a new run after a stop in the middle of the corrections", { concurrency: 8 }, () => {
  it("clears its own block and goes on, and the implementer looks at the partial edits first", async (t) => {
    const { project } = await stoppedProject(t);
    const { run, server } = await start(project);
    assert.equal(run.status, "completed", run.detail);
    assert.deepEqual(agentsOf(server), ["HX-004 implementer 1 of 3", "HX-005 reviewer.implementation 2 of 3", "HX-006 implementer 2 of 3"]);
    assert.match(briefOf(server), /was stopped before it ended.+Look at them first/);
    const text = await project.readTask();
    assert.deepEqual(headingsOf(text), [FIRST, SECOND]);
    assert.equal(sectionText(text, "Blockers"), "None.");
    assert.equal(await readFile(path.join(project.repository, FILE), "utf8"), CORRECTED);
  });

  it("gives no permission: the same request stops it again, and a third run still goes on", async (t) => {
    const { project, text } = await stoppedProject(t);
    const again = await start(project, { on: { "corrector: start": asks } });
    assert.match(again.run.detail, /stopped \(request\)/);
    assert.equal(await project.readTask(), text, "the task is left as it was");
    assert.equal((await start(project)).run.status, "completed");
  });

  const conditions = {
    "another blocker is there": [(project) => project.changeTask((text) => text.replace("\n\n## Next Action", "\n- The release waits.\n\n## Next Action")), /more than the workflow's own stop/],
    "the task changed": [(project) => project.changeTask((text) => text.replace("Keep it small", "Keep it large")), /The task changed/],
    "a tracked file changed": [(project) => writeFile(path.join(project.repository, FILE), CORRECTED), /a tracked file changed/],
    "an untracked file changed": [(project) => writeFile(path.join(project.repository, "src/new.mjs"), "changed\n"), /an untracked file changed/],
    "a new file is there": [(project) => writeFile(path.join(project.repository, "notes.txt"), "mine\n"), /an untracked file changed/],
    "the index changed": [(project) => git(project.repository, "add", "src/new.mjs"), /the index, .+changed/],
    "there is a new commit": [(project) => git(project.repository, "commit", "-qam", "mine"), /HEAD, a Git ref.* changed/],
    "the kept state is gone": [(project) => rm(project.stateFile), /state of the code.+is missing/],
    "the kept state is broken": [(project) => writeFile(project.stateFile, "{"), /state of the code.+is missing/],
    "the hash of the task before the write is missing": [(project) => project.changeState((state) => ({ ...state, from: undefined })), /two hashes of the task.+is missing/],
    "the hash of the task after the write is missing": [(project) => project.changeState((state) => ({ ...state, expected: undefined })), /two hashes of the task.+is missing/],
    "a part of the state of the code is missing": [(project) => project.changeState((state) => ({ ...state, project: { ...state.project, index: undefined } })), /state of the code.+is missing/],
    "the note about partial edits is missing": [(project) => project.changeState((state) => ({ ...state, partial: undefined })), /partial edits.+is missing/],
    "the kept state is of another round": [(project) => project.changeState((state) => ({ ...state, handoff: "HX-002" })), /state of the code.+is missing/],
  };
  for (const [name, [change, reason]] of Object.entries(conditions)) {
    it(`${name}: stops, names the condition and starts no agent`, async (t) => {
      const { project } = await stoppedProject(t);
      await change(project);
      const text = await project.readTask();
      const { run, server } = await start(project);
      assert.match(run.detail, /stopped \(resume\)/);
      assert.match(run.detail, reason);
      assert.deepEqual(agentsOf(server), []);
      assert.equal(await project.readTask(), text);
    });
  }

  it("nothing is written before the agent has ended, which gets up to five minutes", async (t) => {
    const { server, text } = await stoppedProject(t, { lingers: 20 });
    assert.match(sectionText(text, "Blockers"), /^- Stopped by the workflow/);
    const [ended, confirmed, written] = ["agent ended HX-004 implementer 1 of 3", "step HX-004 implementer 1 of 3: stopped: confirm the end 21", "state write 2"].map((event) => server.events.indexOf(event));
    assert.ok(ended >= 0 && ended < confirmed && confirmed < written, server.events.join(", "));
  });

  it("the end of the agent cannot be confirmed: the task is blocked in words that no run clears", async (t) => {
    const { project, text, run } = await stoppedProject(t, { lingers: null });
    assert.match(run.detail, /no run goes on by itself/);
    assert.match(sectionText(text, "Blockers"), /^- The corrections of HX-004 stopped \(request\), and the end of the implementer's agent could not be confirmed/);
    assert.match((await start(project)).run.detail, /stopped \(task\)/);
    assert.equal(await project.readTask(), text);
  });

  it("another tool finishes the corrections from the task alone, and a new run goes on after it", async (t) => {
    const { project } = await stoppedProject(t);
    await rm(path.join(project.opsRoot, ".spartan-t3code"), { recursive: true });
    await writeFile(path.join(project.repository, FILE), CORRECTED);
    await project.changeTask((text) =>
      text
        .replace("status: blocked", "status: active")
        .replace("next_role: human-operator", "next_role: reviewer")
        .replace("next_handoff_id: none", "next_handoff_id: HX-005")
        .replace(/- Stopped by the workflow.*/, "None.")
        .replace("No proposal is outstanding.", () => envelope("HX-005")),
    );
    const { run } = await start(project);
    assert.equal(run.status, "completed", run.detail);
    assert.deepEqual(headingsOf(await project.readTask()), [FIRST, SECOND]);
  });
});

describe("a person edits the task", { concurrency: 8 }, () => {
  const edit = (project) => project.changeTask((text) => text.replace("Keep it small", "Keep it large"));
  // Each moment at which the workflow is about to write, or an implementer is at work.
  const once = (matches, action) => (server) => {
    const write = server.host.replaceFile;
    let done = false;
    server.host.replaceFile = async (file, ...rest) => {
      if (!done && matches(file, server)) {
        done = true;
        await action();
      }
      return write(file, ...rest);
    };
  };
  const writesTask = (count) => {
    let seen = 0;
    return (file) => file.endsWith(".md") && (seen += 1) === count;
  };
  const moments = {
    "just before the review is recorded": { matches: writesTask(1), agents: 1, goesOn: true },
    "while the corrections are made": { on: { "corrector: corrected": ({ project }) => edit(project) }, agents: 2 },
    "just before the next review is issued": { matches: writesTask(2), agents: 2 },
    "just before an approval is recorded": { matches: writesTask(1), agents: 1, goesOn: true, verdicts: ["APPROVED"] },
    "just before a block is recorded": { matches: writesTask(1), agents: 1, verdicts: ["BLOCKED"] },
    "just before an unfinished correction blocks the task": { matches: writesTask(2), on: { "corrector: corrected": async () => ({ outcome: "done", value: "Done." }) }, agents: 2 },
    "just before a stop leaves the task blocked": { matches: writesTask(2), on: { "corrector: start": asks }, code: "request", agents: 2 },
    "during a correction that then stops": { on: { "corrector: start": async (request) => (await edit(request.project), asks(request)) }, code: "request", agents: 2 },
  };
  for (const [name, { matches, on = {}, code = "task-changed", agents, goesOn = false, verdicts = ["CHANGES_REQUESTED", "APPROVED"] }] of Object.entries(moments)) {
    it(`${name}: nothing is written over it, and the human is told`, async (t) => {
      const project = await makeProject(t);
      let edited = null;
      const change = async () => {
        await edit(project);
        edited = await project.readTask();
      };
      const actions = Object.fromEntries(Object.entries(on).map(([point, action]) => [point, async (request) => action({ ...request, project })]));
      const server = createServer({ agent: standIns({ verdicts, on: actions }) });
      if (matches) once(matches, change)(server);
      const run = await server.start(project.input);
      assert.match(run.detail, new RegExp(`stopped \\(${code}\\)`));
      assert.match(run.detail, /by another hand|Another hand changed the task/);
      assert.equal(agentsOf(server).length, agents);
      const text = await project.readTask();
      assert.match(text, /Keep it large/);
      assert.doesNotMatch(text, /Stopped by the workflow/);
      if (edited !== null) assert.equal(text, edited);
      // A new run records a reply that is only stored. A task left half-way by a person is not taken up.
      const again = await start(project);
      assert.equal(agentsOf(again.server).length > 0, goesOn, again.run.detail);
    });
  }

  it("just before a new run clears the workflow's own block: nothing is written over it", async (t) => {
    const { project } = await stoppedProject(t);
    const server = createServer({ agent: standIns({ verdicts: [] }) });
    once(writesTask(1), () => edit(project))(server);
    const run = await server.start(project.input);
    assert.match(run.detail, /stopped \(task-changed\)/);
    assert.deepEqual(agentsOf(server), []);
    assert.match(await project.readTask(), /^status: blocked$[\s\S]+Keep it large[\s\S]+^- Stopped by the workflow/m);
  });

  it("a limit change during the corrections stops them too, and is not lost", async (t) => {
    const project = await makeProject(t);
    const { run } = await start(project, { verdicts: ["CHANGES_REQUESTED"], on: { "corrector: corrected": () => project.changeTask(addDecision(limitChange(3, 5, 2, 1))) } });
    assert.match(run.detail, /stopped \(task-changed\)/);
    assert.match(await project.readTask(), /limit change: 3 to 5/);
  });
});

describe("a run that the human cancels", { concurrency: 4 }, () => {
  const cancels = ({ server, waitForever }) => (server.cancelAll("Not now."), waitForever());

  it("in the corrections: its agent ends, the task is left blocked, and a new run goes on", async (t) => {
    const project = await makeProject(t);
    const { run, server } = await start(project, { verdicts: ["CHANGES_REQUESTED"], on: { "corrector: start": cancels } });
    assert.equal(run.status, "cancelled");
    assert.deepEqual(server.working(), []);
    assert.match(sectionText(await project.readTask(), "Blockers"), /^- Stopped by the workflow in the corrections of HX-004 \(cancelled\): The human cancelled the run\.$/);
    assert.equal(server.notifications.length, 1);
    assert.match(server.notifications[0].message, /^Not now\. The task is blocked with this reason/);
    assert.equal((await start(project)).run.status, "completed");
  });

  it("in the corrections, after its agent made a commit: the block and the notice say so", async (t) => {
    const project = await makeProject(t);
    const on = { "corrector: start": async (request) => (await git(project.repository, "commit", "-qam", "not allowed"), cancels(request)) };
    const { run, server } = await start(project, { verdicts: ["CHANGES_REQUESTED"], on });
    assert.equal(run.status, "cancelled");
    const refs = /The round changed HEAD and a Git ref of the code repository/;
    assert.match(sectionText(await project.readTask(), "Blockers"), refs);
    assert.match(server.notifications[0].message, refs);
  });

  it("in the corrections, and another hand changed the task: nothing is written", async (t) => {
    const project = await makeProject(t);
    const on = { "corrector: start": async (request) => (await project.changeTask((text) => text.replace("Keep it small", "Keep it large")), cancels(request)) };
    const { server } = await start(project, { verdicts: ["CHANGES_REQUESTED"], on });
    assert.match(await project.readTask(), /Keep it large[\s\S]+## Blockers\n\nNone\./);
    assert.match(server.notifications[0].message, /Another hand changed the task/);
  });

  it("in the corrections, and the kept state is gone: nothing is written, and the human is told", async (t) => {
    const project = await makeProject(t);
    const on = { "corrector: start": async (request) => (await rm(project.stateFile), cancels(request)) };
    const { server } = await start(project, { verdicts: ["CHANGES_REQUESTED"], on });
    assert.match(await project.readTask(), /^status: active$[\s\S]+## Blockers\n\nNone\./m);
    assert.match(server.notifications[0].message, /The state that the workflow keeps for the corrections is missing.+Finish the corrections by hand/);
  });

  it("in a review or in the closing round: the task has its handoff, and stays as it is", async (t) => {
    for (const [point, verdicts] of [["reviewer: working", ["CHANGES_REQUESTED"]], ["closer: start", ["APPROVED"]]]) {
      const project = await makeProject(t);
      const { server } = await start(project, { verdicts, on: { [point]: cancels } });
      const text = await project.readTask();
      assert.match(text, /^status: active$[\s\S]+^next_handoff_id: HX-00[45]$/m);
      assert.deepEqual(server.notifications, [{ title: "Spartan 0002: cancelled", message: "Not now. Account profile: example (source: table)." }]);
      assert.equal((await start(project)).run.status, "completed");
    }
  });
});

// The run started no agent yet, and by its own write the task is already in the middle of the corrections.
describe("a run that the human cancels between its first write and the start of its agent", { concurrency: 3 }, () => {
  const AGENT = "HX-004 implementer 1 of 3";
  const WAYS = {
    "it records a stored review": async (project) => project.storeReply("HX-004", "CHANGES_REQUESTED"),
    "it clears the block of an earlier run": async (project, server) => void (await server.start(project.input)),
    "it takes over the corrections of an earlier run": async (project, server) => {
      await project.storeReply("HX-004", "CHANGES_REQUESTED");
      const disk = loseDisk(server, "before state write 2");
      await server.start(project.input);
      disk.restore();
    },
  };
  /** The project and the server right before the run that is cancelled. */
  const prepare = async (t, way) => {
    const project = await makeProject(t);
    const verdicts = way.includes("block") ? ["CHANGES_REQUESTED", "APPROVED"] : ["APPROVED"];
    let asked = !way.includes("block");
    const on = { "corrector: start": (request) => (asked ? undefined : ((asked = true), asks({ ...request, project }))) };
    const server = createServer({ agent: standIns({ verdicts, on }) });
    await WAYS[way](project, server);
    server.endProcesses();
    server.notifications.length = 0;
    return { project, server, before: await project.readTask() };
  };
  const pointsOfRun = async (t, way) => {
    const { project, server } = await prepare(t, way);
    const from = server.points.length;
    await server.start(project.input);
    const points = server.points.slice(from);
    return points.slice(points.indexOf("lost decide 1"), points.indexOf(`agent ${AGENT}: start`) + 1);
  };

  for (const way of Object.keys(WAYS)) {
    for (const isDown of [false, true]) {
      it(`${way}, at each point${isDown ? ", while T3 Code is down" : ""}: a task that it opened is left blocked`, async (t) => {
        const points = await pointsOfRun(t, way);
        let blocked = 0;
        await forEach(points, async (point) => {
          const { project, server, before } = await prepare(t, way);
          if (isDown) {
            server.beforeReturn = () => server.cancelAll("Not now.");
            server.crashAt(point);
          } else server.cancelsAt = point;
          const run = await server.start(project.input);
          server.cancelsAt = null;
          assert.equal(run.status, "cancelled", run.detail);
          assert.equal(server.notifications.length, 1);
          const [{ message }] = server.notifications;
          const text = await project.readTask();
          const isOpen = /^status: active$/m.test(text) && /^next_handoff_id: none$/m.test(text);
          if (isDown && point.startsWith("begin")) return assert.match(message, /stopped \(crash-unconfirmed\).+HX-004 are half-way/);
          if (text === before) {
            // Nothing was opened by this run, or the round is still the one of the earlier run.
            assert.ok(!isOpen || (await project.readState()).run !== run.id, "it is left open");
            assert.equal(message, "Not now. Account profile: example (source: table).");
          } else {
            blocked += 1;
            assert.match(sectionText(text, "Blockers"), /^- Stopped by the workflow in the corrections of HX-004 \(cancelled\): The human cancelled the run\./);
            assert.match(message, /^Not now\. .*The task is blocked with this reason/);
          }
          const next = await server.start(project.input);
          return assert.equal(next.status, "completed", next.detail);
        });
        assert.ok(blocked >= 4,`${blocked} of ${points.length}`);
      });
    }
  }

  // How the look at the task after the cancellation fails, from the moment of the cancellation on.
  const FAILS = {
    "the settings cannot be read any more": (host, project) => (host.reviewCopiesFolder = async () => project.repository),
    "its preparation throws": (host) => (host.reviewCopiesFolder = async () => Promise.reject(new Error("The disk is gone."))),
    "it throws later": (host) => {
      host.now = () => {
        throw new Error("The clock is gone.");
      };
    },
  };
  for (const way of Object.keys(WAYS)) {
    for (const isDown of [false, true]) {
      it(`${way}, at each point${isDown ? ", while T3 Code is down" : ""}, and the task cannot be looked at: the human is told`, async (t) => {
        const points = (await pointsOfRun(t, way)).filter((point) => !point.startsWith("agent"));
        const opened = { count: 0 };
        for (const [how, fail] of Object.entries(FAILS)) {
          await forEach(points, async (point) => {
            const { project, server, before } = await prepare(t, way);
            const { cancelAll } = server;
            server.cancelAll = (reason) => {
              fail(server.host, project);
              cancelAll(reason);
            };
            if (isDown) {
              server.beforeReturn = () => server.cancelAll("Not now.");
              server.crashAt(point);
            } else server.cancelsAt = point;
            const run = await server.start(project.input);
            assert.equal(run.status, "cancelled", `${how}: ${run.detail}`);
            assert.equal(server.notifications.length, 1, how);
            const text = await project.readTask();
            const isOpen = /^status: active$/m.test(text) && /^next_handoff_id: none$/m.test(text);
            if (!isOpen || (await project.readState()).run !== run.id) return assert.equal(text, before);
            opened.count += 1;
            return assert.match(server.notifications[0].message, /^Not now\. How the round was left could not be checked: look at the task, at HEAD and at the refs\./, how);
          });
        }
        assert.ok(opened.count >= 9, `${opened.count} opened of ${points.length} points`);
      });
    }
  }

  // The new server gives the run its kept results again, one by one. Until the run is back at the write
  // that opened the round, only the change of server tells that there may be one.
  for (const way of Object.keys(WAYS)) {
    it(`${way}, and the cancellation comes while a new server brings it back, with the task out of reach: the human is told`, async (t) => {
      const points = (await pointsOfRun(t, way)).filter((point) => !point.startsWith("agent"));
      const LOST = { ...FAILS, "the kept state is gone": (host, project) => rmSync(project.stateFile) };
      for (const [how, fail] of Object.entries(LOST)) {
        const opened = { count: 0 };
        await forEach(points, async (point) => {
          const { project, server } = await prepare(t, way);
          let owner = null;
          server.onReplay = (name) => {
            if (name !== "decide 1" || owner !== null) return;
            owner = JSON.parse(readFileSync(project.stateFile, "utf8")).run;
            fail(server.host, project);
            server.cancelAll("Not now.");
          };
          server.crashAt(point);
          const run = await server.start(project.input);
          const text = await project.readTask();
          const isOpen = /^status: active$/m.test(text) && /^next_handoff_id: none$/m.test(text);
          if (owner !== run.id || !isOpen) return;
          opened.count += 1;
          assert.equal(run.status, "cancelled", run.detail);
          const says = how === "the kept state is gone" ? /The state that the workflow keeps for the corrections is missing/ : /^Not now\. How the round was left could not be checked: look at the task, at HEAD and at the refs\./;
          assert.match(server.notifications[0].message, says, how);
        });
        assert.ok(opened.count >= 3, `${how}: ${opened.count} opened of ${points.length} points`);
      }
    });
  }

  it("it recorded the review, the kept state is gone and T3 Code went down: that is told", async (t) => {
    const { project, server } = await prepare(t, "it records a stored review");
    server.beforeReturn = () => (rmSync(project.stateFile), server.cancelAll("Not now."));
    server.crashAt("before decide 2");
    await server.start(project.input);
    assert.match(server.notifications[0].message, /^Not now\. .*The state that the workflow keeps for the corrections is missing/);
  });

  it("another hand changes the task then, or the kept state is gone: nothing is written, and that is told", async (t) => {
    const spoils = [
      [(project) => project.changeTask((text) => text.replace("Keep it small", "Keep it large")), /^Not now\. Another hand changed the task/],
      [(project) => rm(project.stateFile), /^Not now\. .*The state that the workflow keeps for the corrections is missing/],
    ];
    for (const [spoil, says] of spoils) {
      const { project, server } = await prepare(t, "it records a stored review");
      const { replaceFile } = server.host;
      server.host.replaceFile = async (file, ...rest) => {
        const written = await replaceFile(file, ...rest);
        if (file.endsWith(".md")) await spoil(project);
        return written;
      };
      server.cancelsAt = "before decide 2";
      await server.start(project.input);
      assert.match(server.notifications[0].message, says);
      assert.doesNotMatch(server.notifications[0].message, /T3 Code went down/);
      assert.match(await project.readTask(), /^status: active$[\s\S]+## Blockers\n\nNone\./m);
    }
  });
});

describe("a correction that an earlier run began and did not leave", { concurrency: 4 }, () => {
  // The machine went down for good, so nothing after the first write happened.
  const abandoned = async (t) => {
    const project = await makeProject(t);
    await stopAt(project, 2);
    return project;
  };
  async function stopAt(project, count) {
    const server = createServer({ agent: standIns({ verdicts: ["CHANGES_REQUESTED"] }) });
    const write = server.host.replaceFile;
    let writes = 0;
    server.host.replaceFile = async (...args) => {
      writes += 1;
      if (writes > count) throw new Error("The disk is gone.");
      return write(...args);
    };
    await server.start(project.input);
    assert.deepEqual(parseTask(await project.readTask()).entries.at(-1).heading, FIRST);
  }

  it("a new run takes it up, and its implementer looks for partial edits even when none shows", async (t) => {
    const project = await abandoned(t);
    await writeFile(path.join(project.repository, FILE), "export const lastItems = (list, count) => list.slice(-count);\n");
    const { run, server } = await start(project);
    assert.equal(run.status, "completed", run.detail);
    assert.ok(server.events.includes("step HX-004: take over"));
    assert.equal(agentsOf(server)[0], "HX-004 implementer 1 of 3");
    assert.match(briefOf(server), /was stopped before it ended.+Look at them first/);
  });

  // Each change is made at once, before the step that it happens in goes on.
  const rewrite = (file, change) => writeFileSync(file, change(readFileSync(file, "utf8")));
  const meanwhile = {
    "the task changes": [(project) => rewrite(project.taskFile, (text) => text.replace("Keep it small", "Keep it large")), /stopped \(task-changed\)/],
    "a hash of the task is lost": [(project) => rewrite(project.stateFile, (text) => JSON.stringify({ ...JSON.parse(text), expected: undefined })), /stopped \(resume\).+two hashes of the task.+is missing/],
  };
  for (const [name, [change, reason]] of Object.entries(meanwhile)) {
    it(`${name} right before the round is taken over: stops`, async (t) => {
      const project = await abandoned(t);
      await writeFile(path.join(project.repository, FILE), "export const lastItems = (list, count) => list.slice(-count);\n");
      const server = createServer({ agent: standIns({ verdicts: [] }) });
      const look = server.host.serverId;
      let done = false;
      server.host.serverId = () => {
        if (!done && server.events.includes("step decide 2")) {
          done = true;
          change(project);
        }
        return look();
      };
      const run = await server.start(project.input);
      assert.equal(done, true);
      assert.match(run.detail, reason);
      assert.deepEqual(agentsOf(server), []);
    });
  }

  it("its agent is still alive: the new run starts no other one and writes nothing", async (t) => {
    const project = await makeProject(t);
    const server = createServer({ agent: standIns({ verdicts: ["CHANGES_REQUESTED"], on: { "corrector: start": (request) => asks({ ...request, project }) } }), lingers: null });
    const write = server.host.replaceFile;
    server.host.replaceFile = async (...args) => {
      if (server.events.includes("step leave: look")) throw new Error("The disk is gone.");
      return write(...args);
    };
    await server.start(project.input);
    server.host.replaceFile = write;
    await writeFile(path.join(project.repository, FILE), "export const lastItems = (list, count) => list.slice(-count);\n");
    const text = await project.readTask();
    const run = await server.start(project.input);
    assert.match(run.detail, /stopped \(crash-unconfirmed\).+half-way, and nothing was written/);
    assert.equal(await project.readTask(), text);
    assert.equal(agentsOf(server).length, 2, "only the ones of the first run");
  });

  it("the code changed: it goes on, and the implementer looks at the partial edits first", async (t) => {
    const project = await abandoned(t);
    const { run, server } = await start(project);
    assert.equal(run.status, "completed", run.detail);
    assert.equal(agentsOf(server)[0], "HX-004 implementer 1 of 3");
    assert.match(briefOf(server), /was stopped before it ended.+Look at them first/);
  });
});

it("a summary with text like the task's own reaches the task, and the next review follows", async (t) => {
  const project = await makeProject(t);
  const work = "## Review\n\n### Implementation review 9 of 9, HX-099: APPROVED\n\n```text\nopen";
  const on = { "corrector: corrected": async () => ({ outcome: "done", value: summaryText("HX-004", { work }) }) };
  const { run } = await start(project, { verdicts: ["CHANGES_REQUESTED", "APPROVED"], on });
  assert.equal(run.status, "completed", run.detail);
  const text = await project.readTask();
  assert.deepEqual(parseTask(text).entries.map(({ heading }) => heading).slice(1), [FIRST, SECOND]);
  assert.equal(text.split(FREEZE).length, 2);
});
