// Stop messages checked against the page of the documentation that they name.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { STOP_CODES, STOPS_PAGE, stopMessage } from "../src/stops.mjs";

const page = await readFile(new URL(`../${STOPS_PAGE}`, import.meta.url), "utf8");
const quoted = STOP_CODES.map((code) => `\`${code}\``);

// The first cell of every row in the section of the codes, as it is written, so that no form of a code is passed over.
function listedCodes(text) {
  const section = text.split(/^## /m).find((part) => part.startsWith("What each code means\n")) ?? "";
  const tables = section.matchAll(/^[ \t]*\|?[ \t]*:?-+:?[ \t]*\|.*\n((?:.*\S.*(?:\n|$))*)/gm);
  return [...tables].flatMap(([, rows]) => rows.trimEnd().split("\n")).map((row) => row.trim().replace(/^\|/, "").split("|")[0].trim());
}

test("every message names the task, the handoff, the reason and the next step, and the page lists its code", () => {
  const listed = listedCodes(page);
  for (const code of STOP_CODES) {
    const message = stopMessage("0002", { code, reason: "x".repeat(5000), handoff: "HX-004" });
    assert.ok(message.startsWith(`Task 0002, HX-004: stopped (${code}). x`), code);
    assert.match(message, /Next step: [A-Z].+\.$/);
    assert.ok(message.length < 2000, "T3 Code would cut the next step");
    assert.ok(listed.includes(`\`${code}\``), `the page lists ${code}`);
  }
  assert.deepEqual(listed.toSorted(), quoted.toSorted(), "the page lists no other code");
});

test("a row for another code is seen in every form, and a row that is gone is missed", () => {
  const last = page.match(/^\| `unexpected` \|.*\n/m)[0];
  for (const [row, cell] of [
    ["| `v2-error` | Why | What |", "`v2-error`"],
    ["|`unknown`|Why|What|", "`unknown`"],
    ["  |  `Other_Code`  | Why | What |", "`Other_Code`"],
    ["| plain | Why | What |", "plain"],
    ["`open` | Why | What", "`open`"],
  ]) {
    assert.deepEqual(listedCodes(page.replace(last, () => `${last}${row}\n`)).toSorted(), [...quoted, cell].toSorted(), row);
  }
  assert.deepEqual(listedCodes(page.replace(last, "")).toSorted(), quoted.filter((code) => code !== "`unexpected`").toSorted());
});

test("the way on depends on the stage, and the page explains the one that has no new run at once", () => {
  const says = (at) => stopMessage("0002", { code: "agent-failed", reason: "It stopped.", handoff: "HX-004", at, command: "t3 workflow run" });
  assert.match(says("review"), /old conversation has ended before starting a new run.+records a reply that is already stored, or reviews again\. Command: t3 workflow run$/);
  assert.match(says("correct"), /handoff of the next review.+only then start a new run, which reviews\. See `docs\/t3-code\/when-a-run-stops\.md` in the repository of this workflow\. Command: t3 workflow run$/);
  assert.match(says("close"), /Start its closing handoff by hand.+No new run is needed\. See `docs\/t3-code\/when-a-run-stops\.md` in the repository of this workflow\.$/);
  assert.match(page, /^## Finish the round by hand$/m);
});
