// What one look at an agent's run gives, in every state in which T3 Code can show it.

import assert from "node:assert/strict";
import test from "node:test";

import { look } from "../../src/work.mjs";

const LABEL = "HX-004 implementer 1 of 3";
const ROUTE = { host: "Claude Code", model: "claude-opus-5" };

/** One look at a run that T3 Code shows like this. */
async function see({ status, result, requests, attempts, wrong, wrongInstance = false, hasThread, late, processes = async () => [] }) {
  const thread = {
    providerInstanceId: wrongInstance ? "secret-actual-id" : "claude-instance",
    model: wrong ? "another" : ROUTE.model,
    runtimeMode: "auto",
    pendingRequestCount: requests,
  };
  const host = {
    serverId: () => "server-1",
    now: () => (late ? 100 : 1),
    showRun: async () => ({ run: { status, result }, steps: [{ kind: "agent", name: LABEL, attempts, threadId: hasThread ? "thread-1" : null }] }),
    showThread: async () => ({ thread, messages: [] }),
    agentProcesses: processes,
  };
  const setup = { command: "t3" };
  return look(
    {
      setup,
      decision: { handoff: "HX-004" },
      route: ROUTE,
      instance: "claude-instance",
      profile: { alias: "alpha", source: "table" },
      mode: "auto",
      label: LABEL,
      child: "run-2",
      server: "server-1",
      startedAt: 0,
      limit: 50,
    },
    host,
  );
}

test("each combination of the status, the result, the open requests, the tries, the thread and the time", async () => {
  const RESULTS = { none: null, done: { outcome: "done", reply: "Done." }, failed: { outcome: "failed", reason: "A limit." } };
  let [asked, used, total] = [0, 0, 0];
  for (const status of ["running", "waiting", "paused", "completed", "stopped", "skipped", "cancelled"]) {
    for (const [name, result] of Object.entries(RESULTS)) {
      for (const requests of [0, 1, 3, null, undefined, "1", -1]) {
        for (const attempts of [undefined, 0, 1, 2]) {
          for (const wrong of [false, true]) {
            for (const hasThread of [true, false]) {
              for (const late of [false, true]) {
                const what = JSON.stringify({ status, name, requests: String(requests), attempts: String(attempts), wrong, hasThread, late });
                const looked = await see({ status, result, requests, attempts, wrong, hasThread, late });
                total += 1;
                if (hasThread && requests > 0 && typeof requests === "number") {
                  asked += 1;
                  assert.equal(looked.stop?.code, "request", what);
                  assert.equal(looked.ended, undefined, what);
                } else if (hasThread && requests !== 0) assert.match(looked.stop?.code, /^(unexpected|mode)$/, what);
                else if (hasThread && wrong) assert.equal(looked.stop?.code, "mode", what);
                if (looked.ended?.outcome !== "done") continue;
                used += 1;
                assert.ok(status === "completed" && name === "done" && requests === 0 && attempts > 0 && !wrong && hasThread, `its answer is used: ${what}`);
              }
            }
          }
        }
      }
    }
  }
  assert.deepEqual([asked, used, total], [672, 4, 4704]);
});

test("a request in a thread with another mode tells both", async () => {
  const { stop } = await see({ status: "completed", result: null, requests: 1, attempts: 1, wrong: true, hasThread: true, late: false });
  assert.match(stop.reason, /asked for an approval or an answer.+has the model "another"/);
});

test("a wrong provider instance reports host, alias and expected/actual providerInstanceId", async () => {
  const { stop } = await see({ status: "running", result: null, requests: 0, attempts: 1, wrong: false, wrongInstance: true, hasThread: true, late: false });
  assert.equal(stop.code, "mode");
  assert.match(stop.reason, /Claude Code/);
  assert.match(stop.reason, /"alpha"/);
  assert.match(stop.reason, /secret-actual-id/);
  assert.match(stop.reason, /claude-instance/);
});

test("processes that cannot be read never hide what the thread shows", async () => {
  const processes = async () => {
    throw new Error("The list of processes failed.");
  };
  for (const [status, result] of [["running", null], ["paused", null], ["completed", { outcome: "done", reply: "Done." }]]) {
    const shown = { status, result, requests: 0, attempts: 1, wrong: false, hasThread: true, late: false, processes };
    for (const [change, code] of [[{ requests: 1 }, "request"], [{ requests: 1, wrong: true }, "request"], [{ wrong: true }, "mode"], [{ requests: null }, "unexpected"]]) {
      const looked = await see({ ...shown, ...change });
      assert.equal(looked.stop?.code, code, `${status} ${JSON.stringify(change)}: ${JSON.stringify(looked)}`);
      assert.equal(looked.threadId, "thread-1");
    }
    // With nothing wrong in the thread, the look itself is the one that failed.
    assert.deepEqual(await see(shown), { unreadable: "The list of processes failed." });
  }
});
