// What the workflow writes in a task: from the text of a task to the text after one write. The file
// itself is written by task-store.mjs. Only the parts named here change, and every other byte stays.

import { formatInvocation, hostDescriptor, resolveVendor } from "./hosts.mjs";
import { findVerdicts, firstEntry, firstLimitRecord, hasTaskLine, outline, readRecord, sectionText } from "./task-file.mjs";

const CLEAR = "No proposal is outstanding.";
const PROTECTED = "The review headings below are protected state: compaction may shorten the text under them, but never removes, merges or rewords a heading.";
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s|^\s+\S/;

/** Who ran a round, as the task and the prompts name it. */
export const attribution = ({ host, model, effort, vendor = resolveVendor(host, model) }) => `${host} through T3 Code, ${model}, ${effort} effort, vendor ${vendor}`;

/** Collects changes to a text and makes them all at once. Each one keeps to its own lines. */
function edit(text) {
  const { visible, find } = outline(text);
  const raw = text.split("\n").map((line, i, all) => (i < all.length - 1 ? `${line}\n` : line));
  const eol = /\r\n/.test(raw[0]) ? "\r\n" : "\n";
  const changes = [];
  const own = (lines) => lines.replaceAll("\n", eol);
  const change = (start, end, lines) => changes.push({ start, end, lines });

  const only = (title) => {
    const [found, ...others] = find(title);
    if (!found || others.length > 0) throw new Error(`The task does not have exactly one "## ${title}" section.`);
    return found;
  };
  // The lines of a section without the blank ones around them.
  const filled = ({ start, end }) => {
    let [from, to] = [start, end];
    while (from < to && raw[from].trim() === "") from += 1;
    while (to > from && raw[to - 1].trim() === "") to -= 1;
    return from === to ? null : { from, to };
  };
  const insert = (at, lines, end) => {
    const open = at > 0 && !raw[at - 1].endsWith("\n") ? eol : "";
    change(at, at, `${open}${lines}${end}`);
  };

  const editor = {
    /** Sets fields of the frontmatter. A comment after a value stays. */
    fields(values) {
      const close = visible.indexOf("---", 1);
      for (const [name, value] of Object.entries(values)) {
        const at = visible.findIndex((line, i) => i > 0 && i < close && line.startsWith(`${name}:`));
        if (at === -1) insert(close, `${name}: ${value}`, eol);
        else change(at, at + 1, raw[at].replace(/^.*?([ \t]+#.*)?(\r?\n)$/, (_, comment = "", end) => `${name}: ${value}${comment}${end}`));
      }
      return editor;
    },

    /** Sets the word on the `Verdict:` line. The template's empty findings make room for the entries. */
    verdict(value) {
      const review = only("Review");
      const [{ at }] = findVerdicts(visible, review);
      change(at, at + 1, raw[at].replace(/[A-Z_]+(?=\s*$)/, value));
      const end = firstEntry(visible, review);
      const findings = visible.findIndex((line, i) => i > at && i < end && /^Findings:\s*$/.test(line));
      // The next line that is there, also one of a code block, so that nothing between the two is lost.
      const none = raw.findIndex((line, i) => i > findings && i < end && line.trim() !== "");
      if (findings !== -1 && none !== -1 && /^- None recorded\.\s*$/.test(raw[none])) change(findings, none + 1, `${PROTECTED}${eol}`);
      return editor;
    },

    /** Adds lines at the end of a section. `raw` lines are not touched, whatever their line ends. */
    append(title, lines, { apart = false } = {}) {
      const { start, end } = only(title);
      const place = filled({ start, end });
      if (place === null) insert(start, `${eol}${lines}`, start === end && end < raw.length ? eol : "");
      else insert(place.to, `${apart || !LIST_ITEM.test(raw[place.to - 1]) ? eol : ""}${lines}`, "");
      return editor;
    },

    /** Puts the first limit record before any other of its phase, or at the end of the section. */
    limit(record, phase = "implementation") {
      const { start, end } = only("Decisions");
      const other = visible.findIndex((line, i) => i >= start && i < end && readRecord(line)?.phase === phase);
      if (other === -1) return editor.append("Decisions", `${record}${eol}`);
      insert(other, `${raw[other].match(/^\s*/)[0]}${record}`, eol);
      return editor;
    },

    /** Replaces the whole text of a section. One that is missing goes to the end of the file. */
    replace(title, lines) {
      if (find(title).length === 0) {
        insert(raw.at(-1) === "" ? raw.length - 1 : raw.length, `${eol}## ${title}${eol}${eol}${own(lines)}`, eol);
        return editor;
      }
      const section = only(title);
      const place = filled(section);
      if (place === null) return editor.append(title, `${own(lines)}${eol}`);
      change(place.from, place.to, `${own(lines)}${raw[place.to - 1].endsWith("\n") ? eol : ""}`);
      return editor;
    },

    /** Names a blocker beside the ones that are there. A section that only says "None" gives way. */
    block(lines) {
      const place = filled(only("Blockers"));
      const none = place === null || (place.to - place.from === 1 && isNone(raw[place.from]));
      return none ? editor.replace("Blockers", lines) : editor.append("Blockers", `${own(lines)}${eol}`);
    },

    own,
    eol,

    done() {
      const lines = [...raw];
      // From the end, so that the places before a change stay right. At one place, the last one asked for goes last.
      const order = changes.map((one, i) => ({ ...one, i })).sort((a, b) => b.start - a.start || b.end - a.end || b.i - a.i);
      for (const { start, end, lines: added } of order) lines.splice(start, end - start, added);
      return lines.join("");
    },
  };
  return editor;
}

/** Whether the text of a section is empty, or only says that there is none. */
export const isNone = (text) => /^\s*(?:(?:[-*+]\s+)?none\.?\s*)?$/i.test(text);

// A fence longer than any run of the same character in the text, so that nothing in it closes it.
const fenceFor = (text) => "`".repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map(([run]) => run.length + 1)));

// A line that the task would read as its own heading, code fence, rule, entry or prompt.
const LOOKS_LIKE_TASK = /^\s*(?:#|`{3}|~{3}|=+\s*$|-{3,}\s*$|.*<!--)/m;

/** A list item with a text of an agent below it, which cannot be read as a part of the task. */
function nested(title, text) {
  const quoted = LOOKS_LIKE_TASK.test(text) || hasTaskLine(text);
  const fence = fenceFor(text);
  const body = quoted ? `${fence}text\n${text}\n${fence}` : text;
  // Four columns keep a quoted text out of the reach of every reader of headings and fences.
  const indent = quoted ? "    " : "  ";
  return `- ${title}\n${body.split(/\r?\n/).map((line) => (line === "" ? "" : `${indent}${line}`)).join("\n")}\n`;
}

/** The two blocks of a handoff. Omits `- Invocation:` when `invocation` is null (for hosts outside HOSTS). */
export const envelope = ({ route, binding, role, handoff, permission, invocation = hostDescriptor(route.host)?.invocation ?? null, prompt }) => {
  const lines = [
    "Recommended execution (human decides):",
    `- Host: ${route.host} (the repository binds ${binding} to ${route.host})`,
    `- Model and effort: ${route.model} at ${route.effort} effort`,
    `- Role: ${role}`,
    `- Handoff: ${handoff}`,
    `- Permission: ${permission}`,
    ...(invocation === null ? [] : [`- Invocation: ${formatInvocation(invocation)}`]),
  ];
  return `\`\`\`text\n${lines.join("\n")}\n\`\`\`\n\n\`\`\`text\n${prompt}\n\`\`\``;
};

const reviewEnvelope = ({ reviewer }, { taskPath, handoff, reviewed, phase = "implementation" }) => {
  const subject =
    phase === "plan"
      ? "Review the plan as a whole. Since the previous review, the plan was corrected"
      : "Review the implementation against the task's plan and acceptance criteria. Since the previous review, the implementation was corrected";
  return envelope({
    route: reviewer,
    binding: `reviewer.${phase}`,
    role: "reviewer",
    handoff,
    permission: "read-only",
    prompt: `Open \`${taskPath}\` (handoff ${handoff}).

Act as reviewer. ${subject} to resolve the findings of ${reviewed}. Return exactly one APPROVED, CHANGES_REQUESTED, or BLOCKED verdict with findings, evidence, and the host, model, effort, and vendor you actually ran. Change no repository file. Run only checks that write nothing. A write failure from a check you could not run is not a product defect.`,
  });
};

/** The prompt of the closing round. The workflow knows its own closing handoff by this text. */
export const closingPrompt = ({ taskPath, handoff }) => `Open \`${taskPath}\` (handoff ${handoff}).

Act as implementer. Close the task, whose implementation is approved: check the acceptance criteria, the evidence, the blockers and the next action, and complete the task, block it, or issue the work that is left. It is done when the task file shows one of the three. Change no other file.
Run the relevant repository checks and update the same task file.

Return only the next handoff, or a completion notice if no work remains.`;

const closingEnvelope = ({ implementer }, { taskPath, handoff }) =>
  envelope({ route: implementer, binding: "implementer", role: "implementer", handoff, permission: "writable", prompt: closingPrompt({ taskPath, handoff }) });

const BLOCKED = { status: "blocked", next_role: "human-operator", next_handoff_id: "none" };
const reviewName = ({ number, limit, verdict, handoff }, phase = "implementation") =>
  verdict === "BLOCKED" ? `the ${phase} review of ${handoff}` : `${phase} review ${number} of ${limit} (${handoff})`;

function appendReview(task, { decision, reply, phase = "implementation" }) {
  const { verdict, heading, freeze } = decision;
  const { own, eol } = task;
  const fence = fenceFor(reply);
  const intro = `${heading}\n\nAdopted, not authored here: the reviewer's reply, unchanged. Execution: ${attribution(decision.execution)}, read-only.\n\n${fence}text\n`;
  task.append("Review", `${own(intro)}${reply}${reply.endsWith("\n") ? "" : eol}${fence}${eol}`, { apart: true });
  task.verdict(verdict);
  if (freeze) task.limit(firstLimitRecord(decision.limit, phase), phase);
  return task;
}

/** The one write that adopts a review, with what follows from it: `decision.then`. */
export function recordReview(text, { decision, reply, project, taskPath, today }) {
  const { handoff, nextHandoff, then } = decision;
  const task = appendReview(edit(text), { decision, reply, phase: "implementation" });

  const fields = { current_role: "implementer", updated_at: today, handoff_id: handoff };
  const name = reviewName(decision);
  if (then === "correct") {
    task.fields({ status: "active", phase: "implementing", next_role: "implementer", ...fields, next_handoff_id: "none" });
    return task.replace("Next Action", correctionsOf(decision)).replace("Next Handoff", CLEAR).done();
  }
  if (then === "close") {
    task.fields({ status: "active", phase: "verifying", next_role: "implementer", ...fields, next_handoff_id: nextHandoff });
    const action = `The implementer closes the task (${nextHandoff}): ${name} approved the implementation. It checks the acceptance criteria, the evidence, the blockers and the next action, and completes the task, blocks it or issues the work that is left.`;
    return task.replace("Next Action", action).replace("Next Handoff", closingEnvelope(project, { taskPath, handoff: nextHandoff })).done();
  }
  task.fields({ phase: "reviewing", ...fields, ...BLOCKED });
  const [blocker, action] =
    then === "blocked"
      ? [`- The implementation review of ${handoff} returned BLOCKED. Its entry in \`## Review\` says what it needs.`, `The human resolves what blocks the review of ${handoff} and issues a new handoff.`]
      : [`- I${name.slice(1)} requested changes. No other review fits in the limit, and no arbiter is used for the implementation.`, `The human decides how the task goes on after ${name}.`];
  return task.block(blocker).replace("Next Action", action).replace("Next Handoff", CLEAR).done();
}

/** The four sections a planner correction may change in the copied task. */
export const PLAN_SECTIONS = ["Scope", "Out of Scope", "Acceptance Criteria", "Implementation Plan"];

/**
 * Verifies that `copied` differs from `original` only inside the four editable plan sections,
 * at least one of them changed, and `Acceptance Criteria` and `Implementation Plan` are not empty.
 */
export function checkPlanEdits(original, copied) {
  const orig = outline(original);
  const copy = outline(copied);
  const origRaw = original.split("\n").map((line, i, all) => (i < all.length - 1 ? `${line}\n` : line));
  const copyRaw = copied.split("\n").map((line, i, all) => (i < all.length - 1 ? `${line}\n` : line));
  const replacements = [];
  const changed = [];
  for (const title of PLAN_SECTIONS) {
    const origFound = orig.find(title);
    const copyFound = copy.find(title);
    if (origFound.length > 1 || copyFound.length > 1) {
      return { ok: false, reason: `The copied task has more than one "## ${title}" section.` };
    }
    if (origFound.length !== copyFound.length) {
      return { ok: false, reason: `The planner added or removed "## ${title}", which is not allowed.` };
    }
    if (origFound.length === 0) continue;
    const [o, c] = [origFound[0], copyFound[0]];
    const origSlice = origRaw.slice(o.start, o.end).join("");
    const copySlice = copyRaw.slice(c.start, c.end).join("");
    replacements.push({ start: o.start, end: o.end, text: copySlice });
    if (origSlice !== copySlice) changed.push(title);
  }
  const rebuilt = [...origRaw];
  for (const { start, end, text } of replacements.sort((a, b) => b.start - a.start)) {
    rebuilt.splice(start, end - start, text);
  }
  if (rebuilt.join("") !== copied) {
    return { ok: false, reason: "The copied task changed outside `Scope`, `Out of Scope`, `Acceptance Criteria` and `Implementation Plan`." };
  }
  if (changed.length === 0) {
    return { ok: false, reason: "None of the four editable plan sections changed." };
  }
  for (const required of ["Acceptance Criteria", "Implementation Plan"]) {
    if (sectionText(copied, required) === "") {
      return { ok: false, reason: `\`## ${required}\` is empty.` };
    }
  }
  return { ok: true, changed };
}

const implementEnvelope = ({ implementer }, { taskPath, handoff }) =>
  envelope({
    route: implementer,
    binding: "implementer",
    role: "implementer",
    handoff,
    permission: "writable",
    prompt: `Open \`${taskPath}\` (handoff ${handoff}).

Act as implementer. Implement the approved plan and verify the acceptance criteria.
Run the relevant repository checks and update the same task file.

Return only the next handoff, or a completion notice if no work remains.`,
  });

const planArbiterEnvelope = ({ arbiter }, { taskPath, handoff }) =>
  envelope({
    route: arbiter,
    binding: "arbiter.plan",
    role: "arbiter",
    handoff,
    permission: "read-only",
    prompt: `Open \`${taskPath}\` (handoff ${handoff}).

Act as arbiter. The review that reached this phase's effective review limit returned CHANGES_REQUESTED. Read the outstanding findings and the corrections made against them, classify each finding as blocking or note, and return exactly one verdict: APPROVED when none is blocking, CHANGES_REQUESTED naming exactly one required change with its success condition, or BLOCKED when a human decision is needed. Do not open a new review. Include the host, model, effort, and vendor you actually ran. Change no repository file. Run only checks that write nothing.`,
  });

// What the round did, as its producer reports it.
function addWork(task, { handoff, summary, route, role }) {
  const on = route ? ` on ${attribution(route)}` : "";
  if (summary.work) task.append("Work Completed", task.own(nested(`Corrections of ${handoff}, by the ${role}${on}:`, summary.work)));
  if (summary.evidence) task.append("Evidence", task.own(nested(`Corrections of ${handoff}, as the ${role} reports them:`, summary.evidence)));
  return task;
}

/** Records an approved plan review, moves the task to implementation, and issues the implementer handoff. */
export function recordPlanApproval(text, { decision, reply, project, taskPath, today }) {
  const { handoff, nextHandoff } = decision;
  const name = reviewName(decision, "plan");
  const action = `The implementer implements the approved plan (${nextHandoff}) after ${name} approved it.`;
  return appendReview(edit(text), { decision, reply, phase: "plan" })
    .fields({ status: "active", phase: "implementing", task_type: "implementation", current_role: "planner", next_role: "implementer", updated_at: today, handoff_id: handoff, next_handoff_id: nextHandoff })
    .replace("Next Action", action)
    .replace("Next Handoff", implementEnvelope(project, { taskPath, handoff: nextHandoff }))
    .done();
}

/** Records a plan review that reached the limit and issues the shipped read-only arbiter handoff. */
export function recordPlanArbitration(text, { decision, reply, project, taskPath, today }) {
  const { handoff, nextHandoff } = decision;
  const name = reviewName(decision, "plan");
  const action = `The arbiter settles ${name} (${nextHandoff}), which reached the plan review limit with CHANGES_REQUESTED.`;
  return appendReview(edit(text), { decision, reply, phase: "plan" })
    .fields({ status: "active", phase: "planning", task_type: "planning", current_role: "planner", next_role: "arbiter", updated_at: today, handoff_id: handoff, next_handoff_id: nextHandoff })
    .replace("Next Action", action)
    .replace("Next Handoff", planArbiterEnvelope(project, { taskPath, handoff: nextHandoff }))
    .done();
}

/** Records a plan review together with a block (reviewer BLOCKED, limit without arbiter, or planner BLOCKED). */
export function recordPlanBlock(text, { decision, reply, project = null, today, kind, summary = null }) {
  const { handoff } = decision;
  const task = appendReview(edit(text), { decision, reply, phase: "plan" });
  if (summary) addWork(task, { handoff, summary, route: project?.planner, role: "planner" });
  const name = reviewName(decision, "plan");
  let blocker;
  let action;
  if (kind === "block") {
    blocker = `- The plan review of ${handoff} returned BLOCKED. Its entry in \`## Review\` says what it needs.`;
    action = `The human resolves what blocks the plan review of ${handoff} and issues a new handoff.`;
  } else if (kind === "limit") {
    blocker = `- P${name.slice(1)} requested changes. No other plan review fits in the limit${project?.arbiter ? "" : ", and no plan arbiter is bound"}.`;
    action = `The human decides how the task goes on after ${name}.`;
  } else {
    blocker = nested(`The planner did not finish the plan corrections of ${handoff}:`, summary.blocker).trimEnd();
    action = `The human decides what blocks the plan corrections of ${handoff} and issues a new handoff.`;
  }
  return task
    .fields({ phase: "planning", current_role: "planner", updated_at: today, handoff_id: handoff, ...BLOCKED })
    .block(blocker)
    .replace("Next Action", action)
    .replace("Next Handoff", CLEAR)
    .done();
}

/** Records a plan review, the four-section planner edits, the planner's work/evidence, and the next plan review handoff in one write. */
export function recordPlanCorrection(copiedText, { decision, reply, summary, project, taskPath, today }) {
  const { handoff, nextHandoff } = decision;
  const task = appendReview(edit(copiedText), { decision, reply, phase: "plan" });
  return addWork(task, { handoff, summary, route: project?.planner, role: "planner" })
    .fields({ status: "active", phase: "planning", task_type: "planning", current_role: "planner", next_role: "reviewer", updated_at: today, handoff_id: handoff, next_handoff_id: nextHandoff })
    .replace("Next Action", `The reviewer reviews the plan again (${nextHandoff}), after the corrections of ${handoff}.`)
    .replace("Next Handoff", reviewEnvelope(project, { taskPath, handoff: nextHandoff, reviewed: handoff, phase: "plan" }))
    .done();
}

const correctionsOf = (decision) =>
  `The implementer corrects the blocking findings of ${reviewName(decision)}, which its entry in \`## Review\` holds, and runs the repository's checks. It is done when each one is resolved, with Work Completed and Evidence updated and the handoff of the next review, ${decision.nextHandoff}, issued.`;

/** The write that ends a correction: its work, its evidence and the handoff of the next review. */
export function issueReview(text, { decision, summary, project, taskPath, today }) {
  const { handoff, nextHandoff } = decision;
  return addWork(edit(text), { handoff, summary, route: project?.implementer, role: "implementer" })
    .fields({ status: "active", phase: "reviewing", current_role: "implementer", next_role: "reviewer", updated_at: today, next_handoff_id: nextHandoff })
    .replace("Next Action", `The reviewer reviews the implementation again (${nextHandoff}), after the corrections of ${handoff}.`)
    .replace("Next Handoff", reviewEnvelope(project, { taskPath, handoff: nextHandoff, reviewed: handoff }))
    .done();
}

/**
 * The write that ends a correction that its implementer did not finish. It asks for a decision. With
 * `stopped`, the run had also stopped for a reason of its own.
 */
export function blockCorrection(text, { decision, summary, reason, project, today, stopped = null }) {
  const { handoff } = decision;
  const alive = stopped && !stopped.confirmed ? ", and the end of the implementer's agent could not be confirmed" : "";
  const also = stopped ? `\n- The workflow also stopped (${stopped.code})${alive}: ${oneLine(stopped.reason)}` : "";
  return addWork(edit(text), { handoff, summary, route: project?.implementer, role: "implementer" })
    .fields({ current_role: "implementer", updated_at: today, ...BLOCKED })
    .block(`${nested(`The implementer did not finish the corrections of ${handoff}:`, reason).trimEnd()}${also}`)
    .replace("Next Action", `The human decides how the corrections of ${handoff} go on. The code may have a part of them.`)
    .done();
}

const oneLine = (text) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 600 ? `${line.slice(0, 600)}…` : line;
};
const OWN_STOP = /^- Stopped by the workflow in the corrections of (HX-\d+) \([a-z-]+\): .+$/;

/**
 * The write that a stop leaves in the middle of a correction. With the end of the agent
 * confirmed, and with what the workflow had saved still `whole`, the blocker has the form that a new
 * run knows. Without one of them, a person must look first.
 */
export function stopCorrection(text, { handoff, code, reason, confirmed, whole = true, today }) {
  const goesOn = confirmed && whole;
  const doubt = confirmed ? "what the workflow had saved of them is not whole" : "the end of the implementer's agent could not be confirmed";
  const entry = goesOn
    ? `- Stopped by the workflow in the corrections of ${handoff} (${code}): ${oneLine(reason)}`
    : `- The corrections of ${handoff} stopped (${code}), and ${doubt}: ${oneLine(reason)}`;
  const action = goesOn
    ? `The human deals with what stopped the corrections of ${handoff}. If the task and the code stay as this stop left them, a new run of the workflow goes on with the corrections. If one of them changes, the human finishes the corrections by hand from the findings in \`## Review\`, clears the block and issues the handoff of the next review. The code may have a part of the corrections.`
    : `The human checks that the agent has ended, what it answered in its conversation and what it left in the code. Then another round finishes the corrections of ${handoff} from the findings in \`## Review\`.`;
  return edit(text)
    .fields({ current_role: "implementer", updated_at: today, ...BLOCKED })
    .block(entry)
    .replace("Next Action", action)
    .done();
}

/** The workflow's own stop in `## Blockers`: its handoff, and whether nothing else is there. */
export function readOwnStop(blockers) {
  const lines = blockers.split("\n").filter((line) => line.trim() !== "");
  const own = lines.map((line) => line.match(OWN_STOP)?.[1]).filter(Boolean);
  return own.length === 0 ? null : { handoff: own[0], alone: lines.length === 1 };
}

/** The write with which a new run takes up a correction that the workflow had stopped. */
export const resumeCorrection = (text, { decision, today }) =>
  edit(text)
    .fields({ status: "active", phase: "implementing", next_role: "implementer", updated_at: today })
    .replace("Blockers", "None.")
    .replace("Next Action", correctionsOf(decision))
    .done();
