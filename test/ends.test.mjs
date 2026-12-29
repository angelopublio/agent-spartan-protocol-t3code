// No agent starts after T3 Code went down, and its end is confirmed only when every
// run and every try that is known was looked at.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import { describe, it } from "node:test";

import { confirmEnd } from "../src/work.mjs";
import { standIns } from "./support/agents.mjs";
import { createServer } from "./support/engine.mjs";
import { envelope, makeProject } from "./support/project.mjs";

const NAME = "HX-004 implementer 1 of 3";
const first = (id) => `workflow:${createHash("sha256").update(`${id}/${NAME}/0`).digest("hex")}`;
const second = (id) => `workflow:second of ${id}`;
const THREADS = { none: () => null, first, second };

/** What `confirmEnd` says when T3 Code shows `runs`, and which threads it looked at. */
async function confirm({ runs, known = null, seenThread = null, alive = [] }) {
  const looked = [];
  const host = {
    serverId: () => "server-1",
    showRun: async (command, id) => {
      const { status = "cancelled", kind = "agent", steps = 1, attempts, threadId } = runs.find((run) => run.id === id);
      return { run: { status, result: null }, steps: Array.from({ length: steps }, () => ({ name: NAME, kind, attempts, threadId })) };
    },
    findSurvivor: async ({ threadId }) => {
      looked.push(threadId);
      if (!threadId) return "The agent's thread is not known.";
      return alive.includes(threadId) ? "A process of the agent is still running." : null;
    },
  };
  const seen = { key: "run-1/child", child: known, threadId: seenThread, processes: [] };
  const children = runs.map(({ id }) => ({ id, key: id === known ? seen.key : `run-0/${id}` }));
  const { ended = false, reason = null } = await confirmEnd({ setup: { command: "t3" }, since: 1, agent: "Claude Code", children, seen, folder: "/code" }, host);
  assert.equal(ended, reason === null);
  return { ended, reason, looked };
}

describe("the end of the agents of a run", () => {
  it("each combination of the known run, the runs that are shown, the tries and the threads", async () => {
    let [confirmed, total] = [0, 0];
    for (const known of [null, "a"]) {
      for (const ids of [[], ["a"], ["b"], ["a", "b"]]) {
        for (const attempts of [undefined, null, 0, 1, 2, 3, "1", 1.5]) {
          for (const [shown, threadOf] of Object.entries(THREADS)) {
            for (const [seen, seenOf] of Object.entries(THREADS)) {
              for (const alive of ["none", "first", "second"]) {
                const runs = ids.map((id) => ({ id, attempts, threadId: threadOf(id) }));
                const request = { runs, known, seenThread: known && seenOf(known), alive: ids.map(THREADS[alive]) };
                // Every thread that has to be looked at, or null when one of them is not known.
                const needed = ids.map((id) => {
                  const last = threadOf(id) ?? (id === known ? seenOf(id) : null);
                  if (attempts === 1) return last && [last];
                  return attempts === 2 && last && last !== first(id) ? [last, first(id)] : null;
                });
                const isThere = known === null || ids.includes(known);
                const expected = isThere && needed.every((threads) => threads !== null && !threads.some((one) => request.alive.includes(one)));
                const what = JSON.stringify({ known, ids, attempts: String(attempts), shown, seen, alive });
                const { ended, looked } = await confirm(request);
                assert.equal(ended, expected, what);
                if (ended) assert.deepEqual(new Set(looked), new Set(needed.flat()), what);
                total += 1;
                confirmed += Number(ended);
              }
            }
          }
        }
      }
    }
    assert.ok(total === 1728 && confirmed > 100 && confirmed < total / 4, `${confirmed} of ${total}`);
  });

  it("each reason is told", async () => {
    const one = { id: "a", attempts: 1, threadId: first("a") };
    const cases = [
      [{ runs: [], known: "a" }, /does not show the run of the agent any more/],
      [{ runs: [{ ...one, status: "running" }] }, /still ending/],
      [{ runs: [{ ...one, steps: 0 }] }, /does not show the step of the agent/],
      [{ runs: [{ ...one, kind: "step" }] }, /does not show the step of the agent/],
      [{ runs: [{ ...one, attempts: 0 }], known: "a", seenThread: first("a") }, /how many tries the agent had/],
      [{ runs: [{ ...one, attempts: 2 }] }, /does not show the thread of the second one/],
      [{ runs: [{ ...one, attempts: 2, threadId: null }], known: "a", seenThread: first("a") }, /does not show the thread of the second one/],
      [{ runs: [{ ...one, threadId: null }] }, /thread is not known/],
    ];
    for (const [request, reason] of cases) assert.match((await confirm(request)).reason ?? "it was confirmed", reason);
    assert.equal((await confirm({ runs: [] })).ended, true, "nothing was started");
  });
});

describe("T3 Code goes down after the agent's run was made, and before its agent started", { concurrency: 6 }, () => {
  const agentsIn = (events) => events.filter((event) => event.startsWith("agent HX")).map((event) => event.slice(6));
  const ROLES = [["HX-004 reviewer.implementation 1 of 3", ["CHANGES_REQUESTED", "APPROVED"]], [NAME, ["CHANGES_REQUESTED", "APPROVED"]], ["HX-005 implementer 1 of 3", ["APPROVED"]]];
  for (const [label, verdicts] of ROLES) {
    it(`${label}: it does not start on the new server, and nothing proves its end`, async (t) => {
      const project = await makeProject(t);
      const server = createServer({ agent: standIns({ verdicts }), crashes: [`begin ${label}`] });
      const run = await server.start(project.input);
      assert.ok(server.events.includes("crash"));
      assert.match(run.detail, /stopped \(crash-unconfirmed\).+does not show the step of the agent/);
      assert.deepEqual(agentsIn(server.events.slice(server.events.indexOf("crash"))), []);
      assert.deepEqual([...server.threads.values()].filter(({ step }) => step === label), []);
      assert.deepEqual(server.working(), []);
    });
  }

  // The cases in which T3 Code never shows what is missing, and only a person can finish the round.
  const CASES = {
    "it had not started": { point: (label) => `begin ${label}`, says: /does not show the step of the agent/ },
    "two tries and the thread of the first": {
      point: (label) => `agent ${label}: start`,
      says: /two tries, and T3 Code does not show the thread of the second/,
      show: ({ run, steps }) => ({ run, steps: steps.map((one) => (one.kind === "agent" ? { ...one, attempts: 2 } : one)) }),
    },
    "the number of tries is not shown": {
      point: (label) => `agent ${label}: start`,
      says: /does not show how many tries the agent had/,
      show: ({ run, steps }) => ({ run, steps: steps.map((one) => (one.kind === "agent" ? { ...one, attempts: null } : one)) }),
    },
  };
  const BY_HAND = /half-way, and nothing was written in the task or in the state\. Next step: No new run can go on with this round.+finish the round by hand from the task file, and move the kept state file away\. See "When T3 Code goes down" in the README\.$/;
  for (const [name, { point, says, show = (shown) => shown }] of Object.entries(CASES)) {
    const prepare = async (t, label, verdicts) => {
      const project = await makeProject(t);
      const server = createServer({ agent: standIns({ verdicts }), crashes: [point(label)] });
      const { showRun } = server.host;
      const isCut = (id) => [...server.runs.values()].find(({ key }) => key.endsWith(label))?.id === id;
      server.host.showRun = async (command, id) => (isCut(id) ? show(await showRun(command, id)) : showRun(command, id));
      return { project, server };
    };

    it(`${name}: each run says that the round ends by hand and how, and that way works`, async (t) => {
      const { project, server } = await prepare(t, NAME, ["CHANGES_REQUESTED", "APPROVED"]);
      const half = await server.start(project.input);
      for (const { detail } of [half, await server.start(project.input)]) {
        assert.match(detail, says);
        assert.match(detail, BY_HAND);
        assert.doesNotMatch(detail, /start a new run|a new run goes on|Command:/);
      }
      // The person finishes the corrections and issues the next review.
      await project.changeTask((text) => text.replace(/^next_role: .*$/m, "next_role: reviewer").replace(/^next_handoff_id: .*$/m, "next_handoff_id: HX-005").replace(/(## Next Handoff\n\n)[\s\S]*$/, `$1${envelope("HX-005")}\n`));
      const early = await server.start(project.input);
      assert.match(early.detail, /stopped \(crash-unconfirmed\).+move the kept state file away/);
      await rm(project.stateFile);
      assert.equal((await server.start(project.input)).status, "completed");
    });

    it(`${name}, in the closing round and in a run that was cancelled: the same is said`, async (t) => {
      const closing = await prepare(t, "HX-005 implementer 1 of 3", ["APPROVED"]);
      const { detail } = await closing.server.start(closing.project.input);
      assert.match(detail, /Next step: No new run can go on with this round/);
      assert.doesNotMatch(detail, /start a new run|Command:/);
      const { project, server } = await prepare(t, NAME, ["CHANGES_REQUESTED"]);
      server.beforeReturn = () => server.cancelAll("Not now.");
      await server.start(project.input);
      assert.match(server.notifications[0].message, new RegExp(`${BY_HAND.source.slice(0, -1)} Account profile: example \\(source: table\\)\\.$`));
    });

    it(`${name}, with a reviewer: a new run still makes the review again`, async (t) => {
      const { project, server } = await prepare(t, "HX-004 reviewer.implementation 1 of 3", ["APPROVED"]);
      const { detail } = await server.start(project.input);
      assert.match(detail, says);
      assert.match(detail, /then start a new run\. Command:/);
      assert.equal((await server.start(project.input)).status, "completed");
    });
  }

  it("the advice is the one of the last look, and not of an earlier one", async (t) => {
    for (const isCancelled of [false, true]) {
      for (const [turns, isByHand] of [[[true, false], false], [[false, true], true]]) {
        const project = await makeProject(t);
        const server = createServer({ agent: standIns({ verdicts: ["CHANGES_REQUESTED"] }), crashes: [`agent ${NAME}: start`], survives: null });
        const { showRun } = server.host;
        let looks = 0;
        // T3 Code does not show the step of the agent only in the first look, or in every look but the first.
        server.host.showRun = async (command, id) => {
          const shown = await showRun(command, id);
          const isImplementer = [...server.runs.values()].find((run) => run.id === id).key.endsWith(NAME);
          if (server.boot === 1 || !isImplementer) return shown;
          return turns[Math.min((looks += 1), 2) - 1] ? { ...shown, steps: [] } : shown;
        };
        if (isCancelled) server.beforeReturn = () => server.cancelAll("Not now.");
        const { detail } = await server.start(project.input);
        const said = isCancelled ? server.notifications[0].message : detail;
        assert.match(said, isByHand ? /does not show the step of the agent/ : /stopped \(crash-unconfirmed\)/);
        assert.equal(/No new run can go on with this round/.test(said), isByHand, said);
        assert.ok(looks > 2);
      }
    }
  });

  it("the agent was at work: its run does not reach the agent's step again", async (t) => {
    const project = await makeProject(t);
    const server = createServer({ agent: standIns({ verdicts: ["CHANGES_REQUESTED"] }), crashes: [`agent ${NAME}: start`] });
    const run = await server.start(project.input);
    assert.match(run.detail, /stopped \(interrupted\)/);
    const child = [...server.runs.values()].find(({ key }) => key.endsWith(NAME));
    assert.deepEqual(child.result, { outcome: "failed", reason: "T3 Code went down, so the agent was not started." });
    assert.equal(child.steps.get(NAME).attempts, 1);
  });
});
