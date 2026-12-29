// T3 Code goes down between two writes of the workflow, or between a write and the start
// of an agent. Each point is tried in the same run, which T3 Code brings back, and in a new run that
// the human starts after one that never came back. The whole loops are in crash-points.test.mjs.

import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import { sectionText } from "../src/task-file.mjs";
import { standIns, summaryText } from "./support/agents.mjs";
import { createServer, loseDisk } from "./support/engine.mjs";
import { CORRECTED, FREEZE, git, headingsOf, makeProject } from "./support/project.mjs";

const FILE = "src/last-items.mjs";
const UNCHANGED = "export const lastItems = (list, count) => list.slice(-count);\n";
const FIRST = "### Implementation review 1 of 3, HX-004: CHANGES_REQUESTED";
const SECOND = "### Implementation review 2 of 3, HX-005: APPROVED";
const ROUND = "HX-004 implementer 1 of 3";
const WAYS = ["the same run", "a new run"];

const agentsIn = (events) => events.filter((event) => event.startsWith("agent HX")).map((event) => event.slice(6));
const once = (action) => {
  let done = false;
  return async (request) => {
    if (done) return undefined;
    done = true;
    return action(request);
  };
};
const asks = once.bind(null, async ({ project, thread, waitForever }) => {
  await writeFile(path.join(project.repository, FILE), "export const half = true;\n");
  thread.pendingRequestCount = 1;
  return waitForever();
});
const cancels = once.bind(null, async ({ server, waitForever }) => (server.cancelAll("Not now."), waitForever()));
/** What the implementer returns, with its edit in the code or without any. */
const answers = (value, { changed = true } = {}) => ({
  "corrector: corrected": async ({ project }) => {
    if (!changed) await writeFile(path.join(project.repository, FILE), UNCHANGED);
    return { outcome: "done", value };
  },
});

/**
 * Cuts a run at `point`. The same run comes back by itself. For a new run, the first one never
 * writes again after that point, and the human starts another one. `events` are those after it.
 */
async function cut(t, { way, point, on = {}, verdicts = ["CHANGES_REQUESTED", "APPROVED"], project = null, meanwhile = null, ...options }) {
  project ??= await makeProject(t);
  const actions = Object.fromEntries(Object.entries(on).map(([name, action]) => [name, (request) => action({ ...request, project })]));
  const server = createServer({ agent: standIns({ verdicts, on: actions }), crashes: way === "the same run" ? [point] : [], ...options });
  const disk = way === "the same run" ? null : loseDisk(server, point);
  if (meanwhile && !disk) server.beforeReturn = () => meanwhile(project);
  let run = await server.start(project.input);
  if (disk) {
    assert.ok(disk.lost, `${point} was not reached: ${run.detail}`);
    disk.restore();
    await meanwhile?.(project);
    server.events.push("crash");
    run = await server.start(project.input);
  }
  assert.ok(server.events.includes("crash"), `${point} was not reached: ${run.detail}`);
  return { project, server, run, events: server.events.slice(server.events.lastIndexOf("crash") + 1) };
}

const nextRun = async ({ project }, verdicts = ["APPROVED"]) => {
  const server = createServer({ agent: standIns({ verdicts }) });
  return { server, run: await server.start(project.input) };
};
/** The implementer's own stop is in the task, and no new run clears it or starts an agent. */
async function asksForDecision({ project }, reason) {
  const text = await project.readTask();
  assert.match(text, /^status: blocked$/m);
  assert.match(sectionText(text, "Blockers"), /^- The implementer did not finish the corrections of HX-004:/);
  assert.match(sectionText(text, "Blockers"), reason);
  const again = await nextRun({ project }, []);
  assert.match(again.run.detail, /stopped \(task\).+`## Blockers` says what it waits for.+Next step:/);
  assert.deepEqual(agentsIn(again.server.events), []);
  assert.equal(await project.readTask(), text);
}
async function completes({ run, project }) {
  assert.equal(run.status, "completed", run.detail);
  const text = await project.readTask();
  assert.deepEqual(headingsOf(text), [FIRST, SECOND]);
  assert.equal(text.split(FREEZE).length, 2);
}

const REFUSALS = {
  "a BLOCKED summary": { value: summaryText("HX-004", { result: "BLOCKED", work: "- A part.", blocker: "An API is missing." }), code: "blocked", reason: /An API is missing/ },
  "a summary that is not valid": { value: "Done.", code: "unfinished", reason: /summary is not valid/ },
};
const CODE = [["the code as it was", false], ["the code changed", true]];

describe("the implementer stopped, and T3 Code goes down around the write that says so", { concurrency: 8 }, () => {
  for (const [name, { value, code, reason }] of Object.entries(REFUSALS)) {
    for (const [state, changed] of CODE) {
      for (const [place, point] of [["before", "before task write 2"], ["after", "after task write 2"]]) {
        for (const way of WAYS) {
          it(`${name}, ${state}, ${place} the task is written, ${way}`, async (t) => {
            const result = await cut(t, { way, point, on: answers(value, { changed }) });
            assert.deepEqual(agentsIn(result.events), [], "the correction is not repeated");
            assert.match(result.run.detail, way === "the same run" ? new RegExp(`stopped \\(${code}\\)`) : /stopped \((blocked|unfinished|resume|task)\)/);
            await asksForDecision(result, reason);
          });
        }
      }
    }
  }
});

it("the implementer ended with DONE, and the write that was saved did not reach the task: a new run makes it", async (t) => {
  for (const [, changed] of CODE) {
    const result = await cut(t, { way: "a new run", point: "before task write 2", on: answers(summaryText("HX-004"), { changed }) });
    assert.deepEqual(agentsIn(result.events), ["HX-005 reviewer.implementation 2 of 3", "HX-006 implementer 2 of 3"]);
    await completes(result);
    assert.match(sectionText(await result.project.readTask(), "Work Completed"), /a count of 0 returns an empty list/);
  }
});

describe("a refusal of the implementer is not lost when the run stops for another reason (R-d)", { concurrency: 8 }, () => {
  const { value, reason } = REFUSALS["a BLOCKED summary"];
  const start = async (t, { on = answers(value), prepare = () => {}, ...options }) => {
    const project = await makeProject(t);
    const actions = Object.fromEntries(Object.entries(on).map(([name, action]) => [name, (request) => action({ ...request, project })]));
    const server = createServer({ agent: standIns({ verdicts: ["CHANGES_REQUESTED"], on: actions }), ...options });
    prepare(server);
    return { project, server, run: await server.start(project.input) };
  };

  it("a commit", async (t) => {
    const on = { "corrector: corrected": async ({ project }) => (await git(project.repository, "commit", "-qam", "not allowed"), { outcome: "done", value }) };
    const result = await start(t, { on });
    assert.match(result.run.detail, /stopped \(refs-changed\).+asks for your decision/);
    await asksForDecision(result, /An API is missing[\s\S]+- The workflow also stopped \(refs-changed\)/);
  });

  it("a write that failed", async (t) => {
    const prepare = (server) => {
      const write = server.host.replaceFile;
      let tasks = 0;
      server.host.replaceFile = async (file, ...rest) => {
        if (file.endsWith(".md") && (tasks += 1) === 2) throw new Error("The disk is full.");
        return write(file, ...rest);
      };
    };
    const result = await start(t, { prepare });
    assert.match(result.run.detail, /stopped \(unexpected\).+The disk is full/);
    await asksForDecision(result, reason);
  });

  it("the answer came from a second try of T3 Code: DONE is not used, and a refusal is not lost", async (t) => {
    for (const [given, left] of [[summaryText("HX-004"), /^- Stopped by the workflow in the corrections of HX-004 \(second-try\)/], ["Done.", /summary is not valid[\s\S]+\(second-try\)/]]) {
      const { project, run } = await start(t, { on: { "corrector: corrected": async ({ tryAgain }) => (tryAgain(), { outcome: "done", value: given }) } });
      assert.match(run.detail, /stopped \(second-try\)/);
      assert.match(sectionText(await project.readTask(), "Blockers"), left);
    }
  });

  it("the restart setting, turned on during a crash", async (t) => {
    const prepare = (server) => (server.host.restartSetting = async () => (server.boot === 1 ? { on: false } : { on: true, where: "for all projects" }));
    const result = await start(t, { prepare, crashes: ["before task write 2"] });
    assert.match(result.run.detail, /stopped \(settings\).+half-way/);
    result.server.host.restartSetting = async () => ({ on: false });
    await usesTheAnswer(result);
  });

  it("an agent whose end cannot be confirmed", async (t) => {
    const result = await start(t, { crashes: ["before task write 2"], survives: null });
    assert.match(result.run.detail, /stopped \(crash-unconfirmed\).+half-way/);
    result.server.endProcesses();
    await usesTheAnswer(result);
  });

  // Nothing was written while the check failed. Once its cause is gone, the refusal reaches the task.
  async function usesTheAnswer({ project, server }) {
    assert.match(await project.readTask(), /^status: active$/m);
    const agents = agentsIn(server.events);
    const run = await server.start(project.input);
    assert.match(run.detail, /stopped \(blocked\).+An API is missing/s);
    assert.deepEqual(agentsIn(server.events), agents, "it is not asked again");
    await asksForDecision({ project }, reason);
  }

  it("the human cancels the run", async (t) => {
    const on = { "corrector: corrected": async ({ server }) => (server.cancelAll("Not now."), { outcome: "done", value }) };
    const result = await start(t, { on });
    assert.equal(result.run.status, "cancelled");
    assert.match(result.server.notifications[0].message, /^Not now\..+asks for your decision/);
    await asksForDecision(result, reason);
  });
});

const WRITE = ["before state write 1", "after state write 1", "before task write 1", "after task write 1"];

describe("the write that records a review", { concurrency: 8 }, () => {
  const outcomes = {
    CHANGES_REQUESTED: [["CHANGES_REQUESTED", "APPROVED"], completes],
    APPROVED: [["APPROVED"], async ({ run }) => assert.equal(run.status, "completed", run.detail)],
    BLOCKED: [["BLOCKED"], async ({ run, project }) => {
      assert.match(run.detail, /stopped \((blocked|task)\)/);
      assert.match(sectionText(await project.readTask(), "Blockers"), /^- The implementation review of HX-004 returned BLOCKED/);
    }],
  };
  for (const [verdict, [verdicts, check]] of Object.entries(outcomes)) {
    for (const point of WRITE) {
      for (const way of WAYS) {
        it(`${verdict}, ${point}, ${way}: recorded once`, async (t) => {
          const result = await cut(t, { way, point, verdicts });
          await check(result);
          assert.equal(headingsOf(await result.project.readTask()).length, verdicts.length);
          assert.ok(!result.events.includes("agent HX-004 reviewer.implementation 1 of 3"), "the review is not repeated");
        });
      }
    }
  }

  const edit = (project) => project.changeTask((text) => text.replace("Keep it small", "Keep it large"));
  for (const way of WAYS) {
    it(`a person edited the task meanwhile, ${way}: stops once and says so, and the human's next run records the review`, async (t) => {
      const result = await cut(t, { way, point: "before task write 1", meanwhile: edit });
      assert.match(result.run.detail, /stopped \(task-changed\).+wrote nothing in it.+Next step:/);
      assert.deepEqual(agentsIn(result.events), []);
      assert.deepEqual(headingsOf(await result.project.readTask()), []);
      const next = { project: result.project, ...(await nextRun(result)) };
      await completes(next);
      assert.match(await result.project.readTask(), /Keep it large/);
    });

    it(`a part of the kept state is missing, ${way}: stops, and says how to go on`, async (t) => {
      for (const part of ["project", "from", "expected", "run", "since", "partial"]) {
        const lose = (project) => project.changeState((state) => ({ ...state, [part]: undefined }));
        const result = await cut(t, { way, point: "before task write 1", meanwhile: lose });
        assert.match(result.run.detail, /stopped \(resume\).+is missing/, part);
        assert.match(result.run.detail, /[Mm]ove .*file away/, part);
        assert.deepEqual(agentsIn(result.events), []);
        assert.deepEqual(headingsOf(await result.project.readTask()), []);
      }
    });
  }
});

/** A task that a request for approval left blocked by the workflow. */
async function stopped(t) {
  const project = await makeProject(t);
  const ask = asks();
  const server = createServer({ agent: standIns({ verdicts: ["CHANGES_REQUESTED"], on: { "corrector: start": (request) => ask({ ...request, project }) } }) });
  assert.match((await server.start(project.input)).detail, /stopped \(request\)/);
  return project;
}

describe("the write that takes up a stopped correction", { concurrency: 8 }, () => {
  for (const point of WRITE) {
    for (const way of WAYS) {
      it(`${point}, ${way}: goes on, and the implementer is told of the partial edits`, async (t) => {
        const result = await cut(t, { way, point, verdicts: ["APPROVED"], project: await stopped(t) });
        await completes(result);
        assert.equal(agentsIn(result.events)[0], ROUND);
        assert.match([...result.server.threads.values()][0].options.brief, /Look at them first/);
      });
    }
  }

  it("a person edited the task or the code meanwhile: stops, and says what changed", async (t) => {
    const changes = [
      [(project) => project.changeTask((text) => text.replace("Keep it small", "Keep it large")), /stopped \((task-changed|resume)\).+(by another hand|The task changed)/],
      [(project) => writeFile(path.join(project.repository, FILE), CORRECTED), /stopped \((original-changed|resume)\).+a tracked file/],
    ];
    for (const way of WAYS) {
      for (const [meanwhile, reason] of changes) {
        const result = await cut(t, { way, point: "before task write 1", verdicts: [], project: await stopped(t), meanwhile });
        assert.match(result.run.detail, reason, way);
        assert.deepEqual(agentsIn(result.events), []);
      }
    }
  });
});

describe("a new run takes over a correction, and T3 Code goes down before its agent starts", { concurrency: 8 }, () => {
  /** The first run wrote the review and nothing else, and its agent changed nothing. */
  async function abandoned(t) {
    const project = await makeProject(t);
    const server = createServer({ agent: standIns({ verdicts: ["CHANGES_REQUESTED"], on: { "corrector: start": async ({ thread, waitForever }) => ((thread.pendingRequestCount = 1), waitForever()) } }) });
    loseDisk(server, "after task write 1", { fails: false });
    await server.start(project.input);
    assert.match(await project.readTask(), /^status: active$[\s\S]+^next_handoff_id: none$/m);
    return project;
  }
  for (const point of ["before state write 1", "after state write 1", "lost HX-004: take over"]) {
    for (const way of WAYS) {
      if (way === "a new run" && !point.includes("write")) continue;
      it(`${point}, ${way}: one implementer starts`, async (t) => {
        const result = await cut(t, { way, point, verdicts: ["APPROVED"], project: await abandoned(t) });
        await completes(result);
        assert.equal(agentsIn(result.server.events).filter((name) => name.startsWith(ROUND)).length, 1);
      });
    }
  }
});

describe("a stop or a cancellation leaves the correction, and T3 Code goes down on the way", { concurrency: 8 }, () => {
  const LEAVE = ["before state write 2", "after state write 2", "before task write 2", "after task write 2"];
  const steps = ["before leave: look", "lost leave: look", "before leave: stop agent", "lost leave: stop agent", "before leave: confirm the end 1", "before leave: block the task", "lost leave: block the task"];

  for (const [name, action, own] of [["a stop", asks, steps], ["a cancellation", cancels, []]]) {
    for (const point of [...LEAVE, ...own]) {
      it(`${name}, ${point}, the same run: the task is left blocked, and a new run goes on`, async (t) => {
        const result = await cut(t, { way: "the same run", point, verdicts: ["CHANGES_REQUESTED"], on: { "corrector: start": action() } });
        assert.match(await result.project.readTask(), /^status: blocked$[\s\S]+^- Stopped by the workflow in the corrections of HX-004/m);
        assert.deepEqual(agentsIn(result.events), []);
        await completes({ project: result.project, ...(await nextRun(result)) });
      });
    }
    for (const point of LEAVE) {
      it(`${name}, ${point}, a new run: goes on, or says what to do and the next one goes on`, async (t) => {
        const result = await cut(t, { way: "a new run", point, on: { "corrector: start": action() } });
        if (result.run.status === "completed") return completes(result);
        assert.match(result.run.detail, /stopped \(resume\).+a tracked file changed.+The task is blocked with this reason, and a new run goes on.+Next step:/);
        assert.deepEqual(agentsIn(result.events), []);
        return completes({ project: result.project, ...(await nextRun(result)) });
      });
    }
  }

  it("the end of the agent was not confirmed, and the write was pending: a new run makes it, and clears nothing", async (t) => {
    const result = await cut(t, { way: "a new run", point: "before task write 2", on: { "corrector: start": asks() }, lingers: null });
    // While that agent may be there, a new run writes nothing either.
    assert.match(result.run.detail, /stopped \(crash-unconfirmed\).+half-way.+nothing was written/);
    assert.match(await result.project.readTask(), /^status: active$/m);
    result.server.endProcesses();
    const run = await result.server.start(result.project.input);
    assert.match(run.detail, /stopped \(task\).+`## Blockers` says what it waits for/);
    assert.deepEqual(agentsIn(result.events), []);
    assert.match(sectionText(await result.project.readTask(), "Blockers"), /^- The corrections of HX-004 stopped \(request\), and the end of the implementer's agent could not be confirmed/);
  });

  it("the pending stop is not whole any more: the task is left blocked with that reason, and no run clears it", async (t) => {
    for (const change of [{ after: undefined }, { after: "Another text." }, { partial: undefined }]) {
      const meanwhile = (project) => project.changeState((state) => ({ ...state, ...change }));
      const result = await cut(t, { way: "a new run", point: "before task write 2", on: { "corrector: start": asks() }, meanwhile });
      assert.match(result.run.detail, /stopped \(resume\).+The task is blocked, and no run goes on by itself/);
      assert.deepEqual(agentsIn(result.events), []);
      const text = await result.project.readTask();
      assert.match(sectionText(text, "Blockers"), /^- The corrections of HX-004 stopped \(resume\), and what the workflow had saved of them is not whole: .+ is missing/);
      assert.match((await nextRun(result)).run.detail, /stopped \(task\)/);
      assert.equal(await result.project.readTask(), text);
    }
  });

  it("a person edited the task while the stop was pending: nothing is written, and the human is told", async (t) => {
    for (const way of WAYS) {
      const meanwhile = (project) => project.changeTask((text) => text.replace("Keep it small", "Keep it large"));
      const result = await cut(t, { way, point: "before task write 2", on: { "corrector: start": asks() }, meanwhile });
      assert.match(result.run.detail, /Another hand changed the task.+Next step:/);
      assert.deepEqual(agentsIn(result.events), []);
      assert.match(await result.project.readTask(), /^status: active$[\s\S]+Keep it large[\s\S]+## Blockers\n\nNone\./m);
    }
  });
});
