// Stand-in agents. They know only what a real one would: the text of their brief and the files it
// names. `on` lets a test add behavior at a named point, and every point is also a place where
// the server can go down. The implementer is an `implementer` only in the first implementation, whose
// brief names no review. Later it is a `corrector` or, in the closing round, a `closer`.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { CORRECTED, envelope, FIRST, writeWhole } from "./project.mjs";

/**
 * @param {object} options
 * @param {string[]} options.verdicts What the reviewer returns, one for each handoff it reviews.
 * @param {string} [options.body] What the reviewer writes before its closing lines.
 * @param {Record<string, (request: object) => Promise<unknown>>} [options.on] Code to run at a point, such as `reviewer: working`.
 * @param {(text: string, handoff: string) => string} [options.close] How the closing round leaves the task.
 */
export function standIns({ verdicts, body = "Findings of the review.", on = {}, close = complete }) {
  const given = new Map();
  const left = [...verdicts];
  return async (options, api) => {
    const { brief } = options;
    const role = options.runtimeMode !== "auto" ? "reviewer" : !brief.includes("SPARTAN-RESULT") ? "closer" : /^Review: /m.test(brief) ? "corrector" : "implementer";
    const reach = async (point) => {
      const special = await on[`${role}: ${point}`]?.({ options, ...api });
      await api.at(point);
      return special;
    };
    if (role === "implementer") return changeCode(options, api, reach, FIRST, "implemented");
    if (role === "corrector") return changeCode(options, api, reach, CORRECTED, "corrected");
    if (role === "closer") return closeTask(options, api, reach, close);

    const handoff = brief.match(/^SPARTAN-HANDOFF: (HX-\d+)$/m)[1];
    // A repeated review of the same handoff returns the same verdict.
    if (!given.has(handoff)) given.set(handoff, left.shift());
    return review(options, api, reach, body, given.get(handoff));
  };
}

async function review(options, api, reach, body, verdict) {
  await reach("start");
  // A review takes longer than the first look at it.
  await api.wait();
  await api.wait();
  await mkdir(path.join(options.project, "coverage"), { recursive: true });
  await writeFile(path.join(options.project, "coverage/report.txt"), "made by the checks\n");
  const special = await reach("working");
  const lines = options.brief.match(/^SPARTAN-(HANDOFF|EXECUTION): .*$/gm).join("\n");
  return special ?? { outcome: "done", value: `${body}\n\n${lines}\nSPARTAN-VERDICT: ${verdict}\n` };
}

const handoffIn = (brief) => brief.match(/^Handoff: (HX-\d+)$/m)[1];

async function changeCode(options, api, reach, code, end) {
  await reach("start");
  await api.wait();
  await writeFile(path.join(options.project, "src/last-items.mjs"), code);
  const special = await reach(end);
  return special ?? { outcome: "done", value: `The work is done.\n\n${summaryText(handoffIn(options.brief))}` };
}

/** The summary that ends an implementation or a correction. */
export const summaryText = (handoff, { result = "DONE", work = "- F1: a count of 0 returns an empty list.", evidence = "- `npm test`: 2 passed.", blocker = null } = {}) =>
  `SPARTAN-RESULT: ${result}
SPARTAN-WORK-COMPLETED:
${work}
SPARTAN-EVIDENCE:
${evidence}
${blocker === null ? "" : `SPARTAN-BLOCKER:\n${blocker}\n`}SPARTAN-END: ${handoff}`;

async function closeTask(options, api, reach, close) {
  const taskFile = options.brief.match(/^Task \d+: (.+)$/m)[1];
  await reach("start");
  await api.wait();
  await writeWhole(taskFile, close(await readFile(taskFile, "utf8"), handoffIn(options.brief)));
  const special = await reach("closed");
  return special ?? { outcome: "done", value: "Done." };
}

/** The task as a closing round completes it. */
export function complete(text, handoff) {
  const fields = { status: "completed", phase: "complete", next_role: "human-operator", handoff_id: handoff, next_handoff_id: "none" };
  return setFields(text, fields)
    .replaceAll("- [ ]", "- [x]")
    .replace(/(## Next Action\n\n)[\s\S]*$/, "$1No follow-up work is identifiable.\n\n## Next Handoff\n\nNo proposal is outstanding.\n");
}

export function setFields(text, fields) {
  return Object.entries(fields).reduce((now, [name, value]) => now.replace(new RegExp(`^${name}: .*$`, "m"), `${name}: ${value}`), text);
}

/** The task as a person leaves it after they finished a correction by hand, with the handoff of the next review. */
export const finishByHand = (handoff) => (text) =>
  setFields(text, { status: "active", phase: "reviewing", next_role: "reviewer", next_handoff_id: handoff })
    .replace(/(## Work Completed\n\n)/, "$1- Corrected by hand.\n")
    .replace(/(## Blockers\n\n)[\s\S]*?(\n\n## Next Action)/, "$1None.$2")
    .replace(/(## Next Handoff\n\n)[\s\S]*$/, (_, start) => `${start}${envelope(handoff)}\n`);
