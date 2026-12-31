// T3 Code goes down, or the human cancels, at every point of the loop. The run writes nothing more, starts
// no agent and tells how things were left. The run that the human starts next goes on from the task and the
// stored replies alone, or stops.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import { checkReply } from "../src/replies.mjs";
import { parseTask, sectionText } from "../src/task-file.mjs";
import { standIns } from "./support/agents.mjs";
import { createServer } from "./support/engine.mjs";
import { git, headingsOf, makeProject } from "./support/project.mjs";

const HEADINGS = ["### Implementation review 1 of 3, HX-004: CHANGES_REQUESTED", "### Implementation review 2 of 3, HX-005: APPROVED"];
const ROUTE = { host: "Codex", model: "model-astra", effort: "medium" };
const REVIEW = "HX-004 reviewer.implementation 1 of 3";
const ROUND = "HX-004 implementer 1 of 3";
const CLOSING = "HX-006 implementer 2 of 3";
const verdicts = ["CHANGES_REQUESTED", "APPROVED"];
const agentsIn = (events) => events.filter((event) => event.startsWith("agent HX")).map((event) => event.slice(6));
const writesIn = (events) => events.filter((event) => /^(task|record) write/.test(event));
const setup = async (t, options = {}) => {
  const project = await makeProject(t);
  const on = Object.fromEntries(Object.entries(options.on ?? {}).map(([point, action]) => [point, (request) => action({ ...request, project })]));
  return { project, server: createServer({ agent: standIns({ verdicts, on }) }) };
};

/** Runs `check` for each name, some at once, and reports every failure. */
async function forEach(names, check) {
  const left = [...names];
  const failures = [];
  const work = async () => {
    for (let name = left.shift(); name !== undefined; name = left.shift()) await check(name).catch((error) => failures.push(`${name}: ${error.message}`));
  };
  await Promise.all(Array.from({ length: 10 }, work));
  assert.deepEqual(failures, []);
}

/** Every point that the whole loop goes through: before and after each step and each write, and in each agent. */
async function pointsOf(t) {
  const { project, server } = await setup(t);
  assert.equal((await server.start(project.input)).status, "completed");
  const points = [...new Set(server.points)];
  assert.ok(points.length > 70, `only ${points.length} points`);
  return points;
}

// The step that tells of the end may have done so before the server went down or the human cancelled.
const noticesAt = (point, isDown) => (point === "lost notify" || (!isDown && point === "before notify") ? 2 : 1);

/** The task and the stored replies are whole. */
async function checkFiles(project) {
  const text = await project.readTask();
  assert.deepEqual(parseTask(text).problems, []);
  assert.deepEqual(headingsOf(text), HEADINGS.slice(0, headingsOf(text).length));
  for (const name of await project.replies()) {
    assert.match(name, /^HX-00[45]-implementation-review\.txt$/, "only complete replies are stored here");
    const reply = await readFile(path.join(project.repliesFolder, name), "utf8");
    assert.ok(checkReply(reply, { handoff: name.slice(0, 6), route: ROUTE }).ok, `${name} is not whole`);
  }
  return text;
}

/** What a new run does with the files that the one before it left, and with nothing else. */
async function checkNewRun({ project, server }) {
  const text = await checkFiles(project);
  const { meta, entries } = parseTask(text);
  const stored = (await project.replies()).map((name) => name.slice(0, 6));
  const from = server.events.length;
  const run = await server.start(project.input);
  const events = server.events.slice(from);
  const last = entries.findLast(({ phase }) => phase === "implementation")?.verdict ?? null;

  if (meta.status === "active" && meta.next_role === "reviewer") {
    assert.equal(run.status, "completed", run.detail);
    assert.deepEqual(headingsOf(await project.readTask()), HEADINGS, "each review is counted once");
    // A stored reply is recorded, with no other review of the same handoff.
    const reviewed = agentsIn(events).filter((name) => name.includes("reviewer"));
    assert.deepEqual(reviewed.filter((name) => stored.includes(name.slice(0, 6))), []);
    if (stored.includes(meta.next_handoff_id)) assert.match(writesIn(events)[0], /^task write/, "the reply is recorded first");
    return "goes on";
  }
  const code = meta.status !== "active" ? "task" : last === "APPROVED" ? "state" : "unfinished";
  assert.match(run.detail, new RegExp(`stopped \\(${code}\\)`));
  if (code === "state") assert.match(run.detail, /its closing handoff HX-006 is still pending\. Start it by hand in the implementer/);
  assert.deepEqual([agentsIn(events), writesIn(events)], [[], []]);
  assert.equal(await project.readTask(), text);
  return code;
}

/** After a restart the notice names the last agent that the run started, and says what is not known. */
function checkLastAgent({ server, run, message }) {
  const last = [...server.runs.values()].findLast(({ key }) => key.startsWith(`${run.id}/`));
  if (!last) return assert.match(message, /T3 Code lists no agent that this run started, so there is no conversation of it\./);
  const label = last.key.slice(run.id.length + 1);
  assert.ok(message.includes(`The stage of the run is not known any more. The last agent that it started was "${label}"`), message);
  const threadId = last.steps.get(label)?.threadId;
  const told = threadId ? `Read its conversation in T3 Code, "${server.threads.get(threadId).thread.title}" (thread ${threadId}).` : "and T3 Code shows no conversation of it.";
  assert.ok(message.includes(told), message);
}

const only = (message, { project, label, server }) => {
  const thread = [...server.threads.values()].findLast(({ step }) => step === label)?.thread;
  const seen = message.match(/Read its conversation in T3 Code, "(.+?)" \((?:thread (\S+?)|its thread was not seen yet)\)/);
  assert.ok(seen, message);
  if (seen[2]) assert.equal(seen[2], thread.threadId);
  assert.ok(message.length < 2000);
  const command = message.match(/Command: t3 workflow start spartan-implementation-review --key "again-\$\(date \+%s\)" --input '(\{.+?\})'/);
  if (command) assert.deepEqual(JSON.parse(command[1]), project.input);
  return Boolean(command);
};

it("T3 Code goes down at each point of the loop: the run writes nothing more, starts no agent, and a new run goes on or stops as the task says", async (t) => {
  const ways = {};
  await forEach(await pointsOf(t), async (point) => {
    const { project, server } = await setup(t);
    server.crashAt(point);
    const run = await server.start(project.input);
    const crash = server.events.indexOf("crash");
    assert.ok(crash >= 0, "it did not go down");
    assert.deepEqual(server.working(), []);
    assert.equal(server.notifications.length, noticesAt(point, true));
    await checkFiles(project);
    // Nothing of a run is saved before its first step, so there it starts on the new server.
    if (/ start: restart setting 1$/.test(point)) return assert.equal(run.status, "completed", run.detail);
    const after = server.events.slice(crash);
    assert.deepEqual([agentsIn(after), writesIn(after)], [[], []]);
    assert.match(run.detail, /stopped \(interrupted\)\. T3 Code went down .+Next step: Read the old conversation and check the task file\. .+/s);
    assert.ok(run.detail.length < 2000);
    const way = await checkNewRun({ project, server });
    return void (ways[way] = (ways[way] ?? 0) + 1);
  });
  assert.deepEqual(Object.keys(ways).sort(), ["goes on", "state", "task", "unfinished"]);
});

for (const isDown of [false, true]) {
  it(`the human cancels at each point of the loop${isDown ? ", while T3 Code is down" : ""}: the same, and the notice tells how the task goes on`, async (t) => {
    await forEach(await pointsOf(t), async (point) => {
      const { project, server } = await setup(t);
      let from = null;
      const { cancelAll } = server;
      server.cancelAll = (reason) => {
        from ??= server.events.length;
        cancelAll(reason);
      };
      if (isDown) {
        server.beforeReturn = () => server.cancelAll("Not now.");
        server.crashAt(point);
      } else server.cancelsAt = point;
      const run = await server.start(project.input);
      server.cancelsAt = null;
      server.beforeReturn = null;
      assert.equal(run.status, "cancelled", run.detail);
      assert.deepEqual(server.working(), []);
      assert.deepEqual([...server.threads.values()].filter(({ thread }) => thread.status === "running"), []);
      // The step that was beginning may still end, with its one write. No other one follows it.
      const written = writesIn(server.events.slice(from));
      assert.ok(written.length <= (!isDown && point.startsWith("before ") ? 1 : 0), written.join());
      assert.equal(server.notifications.length, noticesAt(point, isDown));
      const { message } = server.notifications.at(-1);
      assert.match(message, /^Not now\. .+Next step: .+ Account profile: .+\.$/);
      assert.ok(message.length < 2000);
      if (isDown) checkLastAgent({ server, run, message });
      if (isDown) assert.match(message, /could not be compared with before the stage.+Next step: Check in T3 Code that the old conversation has ended, and read the task\. If a review is pending, start a new run of `spartan-implementation-review`\. If not, finish the round by hand/);
      return void (await checkNewRun({ project, server }));
    });
  });
}

describe("what the human reads when an agent was at work", { concurrency: 8 }, () => {
  const ROLES = {
    reviewer: { label: REVIEW, point: "working", disk: /repository, task and stored replies are unchanged, and no reply was stored\./, next: /It records a reply that is already stored, or reviews again\./, command: true },
    corrector: { label: ROUND, point: "corrected", disk: /The original changed: a tracked file\./, next: /Check in T3 Code that the implementer's conversation has ended.+Finish the corrections in that conversation/, command: true },
    closer: { label: CLOSING, point: "closed", disk: /The original changed: the task file\./, next: /Start its closing handoff by hand in the implementer if it is still pending, or complete the task yourself\. No new run is needed\./, command: false },
  };
  for (const [role, { label, point, disk, next, command }] of Object.entries(ROLES)) {
    it(`${role}: an interruption and a cancellation name the stage, its conversation, what is on disk and the next step`, async (t) => {
      for (const act of ["goes down", "is cancelled"]) {
        const { project, server } = await setup(t);
        if (act === "goes down") server.crashAt(`agent ${label}: ${point}`);
        else server.cancelsAt = `agent ${label}: ${point}`;
        await server.start(project.input);
        const { message } = server.notifications[0];
        assert.ok(message.includes(act === "goes down" ? `T3 Code went down while "${label}" was at work.` : `The run was in "${label}".`), message);
        assert.match(message, disk);
        assert.match(message, next);
        assert.equal(only(message, { project, label, server }), command, message);
      }
    });

    it(`${role}: a commit that it made is told`, async (t) => {
      const commit = ({ project }) => git(project.repository, "commit", "-qam", "not allowed").then(() => undefined);
      const { project, server } = await setup(t, { on: { [`${role}: ${point}`]: commit } });
      server.crashAt(`agent ${label}: ${point}`);
      const run = await server.start(project.input);
      assert.match(run.detail, /stopped \(interrupted\).+The original changed: HEAD, a Git ref/);
    });
  }

  it("no look had shown the agent yet: the notice still names the stage and the thread", async (t) => {
    for (const label of [REVIEW, ROUND, CLOSING]) {
      for (const act of ["goes down", "is cancelled"]) {
        const { project, server } = await setup(t);
        if (act === "goes down") server.crashAt(`agent ${label}: start`);
        else server.cancelsAt = `agent ${label}: start`;
        const run = await server.start(project.input);
        assert.equal([...run.journal.keys()].some((name) => name.startsWith(`${label}: look`)), false);
        const { message } = server.notifications[0];
        const { thread } = [...server.threads.values()].at(-1);
        assert.ok(message.includes(`"${label}"`), message);
        assert.ok(message.includes(`Read its conversation in T3 Code, "${thread.title}" (thread ${thread.threadId}).`), message);
      }
    }
  });

  it("a cancellation while T3 Code does not show the thread, before the agent, and between two agents: the notice says where the run was", async (t) => {
    const cases = [
      [`agent ${REVIEW}: start`, new RegExp(`The run was in "${REVIEW}"\\. Read its conversation in T3 Code, ".+" \\(its thread was not seen yet\\)\\.`)],
      [`before ${REVIEW}: copy`, new RegExp(`The run was in "${REVIEW}"\\. Its agent had not started\\. Next step`)],
      ["before HX-004 record", /The run was at HX-004, with no agent at work\. Next step/],
    ];
    for (const [point, says] of cases) {
      const { project, server } = await setup(t);
      server.host.showRun = point.startsWith("agent") ? async () => Promise.reject(new Error("no answer")) : server.host.showRun;
      server.cancelsAt = point;
      assert.equal((await server.start(project.input)).status, "cancelled");
      assert.match(server.notifications[0].message, says);
    }
  });

  it("the pause before the comparison is there only after an agent that had started", async (t) => {
    for (const [point, pauses] of [[`agent ${ROUND}: corrected`, true], [`agent ${REVIEW}: working`, true], [`before ${ROUND}`, false], ["before HX-004 record", false]]) {
      const { project, server } = await setup(t);
      server.crashAt(point);
      const run = await server.start(project.input);
      assert.equal([...run.journal.keys()].some((name) => name.endsWith(": settle")), pauses, point);
    }
  });

  it("the write of the run reached the task before T3 Code went down: the notice says so, and how it goes on from there", async (t) => {
    const cases = [
      ["after task write 1", /already records HX-004 \(next handoff none\).+Finish the corrections in that conversation/],
      ["after task write 2", /already records HX-004 \(next handoff HX-005\).+It records a reply that is already stored, or reviews again/],
      ["after task write 3", /already records HX-005 \(next handoff HX-006\).+No new run is needed/],
      [`lost ${REVIEW}: check`, /A reply for HX-004 is already stored on disk; the original repository and task are unchanged.+It records a reply that is already stored/],
    ];
    for (const [point, says] of cases) {
      const { project, server } = await setup(t);
      server.crashAt(point);
      assert.match((await server.start(project.input)).detail, says, point);
    }
  });

  describe("the human cancels right after T3 Code came back", () => {
    const cancelledWhileDown = async (t, change) => {
      const { project, server } = await setup(t);
      server.beforeReturn = () => (server.cancelAll("Not now."), change(server));
      server.crashAt(`agent ${ROUND}: corrected`);
      const run = await server.start(project.input);
      assert.equal(run.status, "cancelled");
      assert.match(server.notifications[0].message, /could not be compared.+Next step: Check in T3 Code that the old conversation has ended/);
      return { server, run, message: server.notifications[0].message };
    };

    it("what T3 Code does not show is said, and the rest is still told", async (t) => {
      const fails = async () => Promise.reject(new Error("no answer"));
      const NAMED = `The last agent that it started was "${ROUND}"`;
      const noThread = await cancelledWhileDown(t, ({ host }) => (host.showThread = fails));
      assert.ok(noThread.message.includes(NAMED));
      assert.match(noThread.message, /Read its conversation in T3 Code, thread workflow:[0-9a-f]{64}, whose title could not be read\./);
      const noRun = await cancelledWhileDown(t, ({ host }) => (host.showRun = fails));
      assert.ok(noRun.message.includes(NAMED));
      assert.match(noRun.message, /its conversation could not be read\. Look for it in T3 Code, in the agent's run run-\d+\./);
      const noList = await cancelledWhileDown(t, (server) => (server.runs = Object.assign(new Map(server.runs), { values: () => { throw new Error("no answer"); } })));
      assert.match(noList.message, /stage of the run and its conversation are not known: T3 Code did not list the agents/);
    });

    it("the body had begun again and was not yet where it was: no older place is told", async (t) => {
      const { project, server } = await setup(t);
      server.crashAt(`agent ${ROUND}: corrected`);
      const run = server.begin(project.input);
      let title = run.title;
      // The body sets its title again, now with the account profile, before it gets back to the correction.
      Object.defineProperty(run, "title", {
        enumerable: true,
        get: () => title,
        set: (text) => {
          title = text;
          if (server.boot > 1 && text.includes("[")) server.cancelAll("Not now.");
        },
      });
      await run.done;
      assert.equal(run.status, "cancelled");
      const { message } = server.notifications[0];
      checkLastAgent({ server, run, message });
      assert.ok(message.includes(ROUND), message);
      assert.match(message, /Next step: Check in T3 Code that the old conversation has ended, and read the task\. If a review is pending/);
    });
  });

  it("an answer that was not checked is not used, also when the agent had said BLOCKED", async (t) => {
    const blocked = async () => ({ outcome: "done", value: "SPARTAN-RESULT: BLOCKED\nSPARTAN-WORK-COMPLETED:\n- A part.\nSPARTAN-EVIDENCE:\n- None.\nSPARTAN-BLOCKER:\nAn API is missing.\nSPARTAN-END: HX-004" });
    const { project, server } = await setup(t, { on: { "corrector: corrected": blocked } });
    server.crashAt(`before ${ROUND}: check`);
    assert.match((await server.start(project.input)).detail, /stopped \(interrupted\)/);
    const text = await project.readTask();
    assert.match(text, /^status: active$/m);
    assert.equal(sectionText(text, "Blockers"), "None.");
    assert.doesNotMatch(text, /An API is missing/);
  });
});

describe("T3 Code goes down while the run ends a stage that had stopped", { concurrency: 8 }, () => {
  const usage = async () => Promise.reject(new Error("You hit your usage limit."));
  const blocked = async () => ({ outcome: "done", value: "SPARTAN-RESULT: BLOCKED\nSPARTAN-WORK-COMPLETED:\n- A part.\nSPARTAN-EVIDENCE:\n- None.\nSPARTAN-BLOCKER:\nAn API is missing.\nSPARTAN-END: HX-004" });
  const FAILED = /It had already stopped \(agent-failed\): The agent did not finish: You hit your usage limit\./;
  const cases = {
    "a review": { label: REVIEW, on: { "reviewer: working": usage }, was: FAILED, next: /reviews again\./ },
    "a correction": { label: ROUND, on: { "corrector: corrected": usage }, was: FAILED, next: /Finish the corrections in that conversation/ },
    "a closing round": { label: CLOSING, on: { "closer: closed": usage }, was: FAILED, next: /No new run is needed\./ },
    "a correction that blocked the task": { label: ROUND, on: { "corrector: corrected": blocked }, was: /It had already stopped \(blocked\): .+An API is missing\./, next: /Read what blocks the task in its file and decide\./ },
    "a stage whose copy failed": { label: REVIEW, fails: true, was: /It had already stopped \(copy\): .+no answer/, next: /reviews again\./ },
  };
  for (const [name, { label, on, fails = false, was, next }] of Object.entries(cases)) {
    it(name, async (t) => {
      for (const point of ["before", "lost"].flatMap((when) => ["stop agent", "check original"].map((step) => `${when} ${label}: ${step}`))) {
        const project = await makeProject(t);
        const server = createServer({ agent: standIns({ verdicts, on }) });
        if (fails) server.onAddProject = async () => Promise.reject(new Error("no answer"));
        server.crashAt(point);
        const { detail } = await server.start(project.input);
        const after = server.events.slice(server.events.indexOf("crash"));
        assert.ok(after.length > 1, `${point}: it did not go down`);
        assert.deepEqual([agentsIn(after), writesIn(after), server.working()], [[], [], []], point);
        assert.match(detail, /stopped \(interrupted\)/, point);
        assert.ok(detail.includes(`T3 Code went down while the run was ending "${label}".`), detail);
        assert.match(detail, was, point);
        assert.match(detail, next, point);
        assert.match(detail, /The original changed: |are unchanged|already updated and is blocked/, point);
        assert.equal(/Read its conversation in T3 Code, ".+" \(thread workflow:/.test(detail), !fails, detail);
        assert.ok(detail.length < 2000);
      }
    });
  }
});
