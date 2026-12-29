// The function that reads the kept state whole, and refuses each missing, empty or unknown field.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { findGap } from "../../src/rules.mjs";
import { hashOf } from "../../src/task-store.mjs";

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
