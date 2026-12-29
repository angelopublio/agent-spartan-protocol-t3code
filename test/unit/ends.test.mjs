// An agent's end is confirmed only when every run and every try that is known was looked at.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";

import { confirmEnd } from "../../src/work.mjs";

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
