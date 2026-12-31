// What a run does next, and how a closing round ended. Everything here is decided from the text of
// the task, the text of AGENTS.md, the stored replies and the review that the run itself recorded.

import { checkPhaseRoutes } from "./hosts.mjs";
import { checkReply, readReply } from "./replies.mjs";
import { checkRoute } from "./route-check.mjs";
import { stop } from "./stops.mjs";
import {
  anotherReviewFits,
  awaitsImplementation,
  countReviews,
  findHandoffProblem,
  findLeftover,
  findLimitConflicts,
  IMPLEMENTATION_STARTS,
  isHandoffId,
  isReviewHandoff,
  latestLimit,
  limitOfReview,
  MID_TASK_CHANGES,
  nextHandoffId,
  outline,
  parseTask,
  readImplementationStart,
  readMidTaskChanges,
  readReviewCycles,
  reviewHeading,
  sectionText,
} from "./task-file.mjs";
import { hashOf } from "./task-store.mjs";
import { closingPrompt, isNone } from "./task-text.mjs";

const ACTIVE_BINDINGS = {
  implementation: ["reviewer.implementation", "implementer"],
  plan: ["planner", "reviewer.plan", "implementer"],
};

/** The routes, declared account profile (or null) and review cycles that AGENTS.md declares for `phase`, or a stop. */
export function readProject(agentsText, phase = "implementation") {
  const routes = {};
  for (const binding of ACTIVE_BINDINGS[phase]) {
    const found = checkRoute(agentsText, { binding });
    if (!found.ok) return stop("route", found.message);
    routes[binding] = found.route;
  }
  const reviewer = routes[`reviewer.${phase}`];
  const producer = routes[phase === "plan" ? "planner" : "implementer"];
  const arbiter = phase === "plan" ? checkRoute(agentsText, { binding: "arbiter.plan" }) : null;
  if (arbiter && !arbiter.ok && arbiter.reason !== "binding-not-declared") return stop("route", arbiter.message);
  const checked = checkPhaseRoutes(phase, { reviewer, producer });
  if (!checked.ok) return stop("route", checked.reason);
  const common = { reviewer: checked.reviewer, accountProfile: reviewer.accountProfile, cycles: readReviewCycles(agentsText) };
  if (phase === "plan") {
    const start = readImplementationStart(agentsText);
    if (start === null) return refuseLine("Implementation start", IMPLEMENTATION_STARTS);
    return { phase: "plan", ...common, planner: checked.producer, implementer: routes.implementer, arbiter: arbiter.ok ? arbiter.route : null, start };
  }
  const changes = readMidTaskChanges(agentsText);
  if (changes === null) return refuseLine("Mid-task changes allowed", MID_TASK_CHANGES);
  return { ...common, implementer: checked.producer, changes };
}

const refuseLine = (name, values) =>
  stop("route", `\`## Spartan tasks\` must have at most one line \`${name}\`, with one of these values: ${values.map((value) => `\`${value}\``).join(", ")}.`);

const describeStatus = ({ status }) => `The task's status is "${status}".${status === "blocked" ? " Its `## Blockers` says what it waits for." : ""}`;

const implementationLimits = (task) => task.limits.filter(({ phase }) => phase === "implementation");

/** Every action that a plan review run can decide to do next. */
export const PLAN_ACTIONS = ["review", "approve", "correct", "arbitrate", "limit", "block"];

/** The next action of a plan review run, or a stop. Decided from the task text, AGENTS.md and the stored plan replies. */
export function decidePlan({ text, taskPath, replies, project, confirmedLimit = null, startLimits = null }) {
  const task = parseTask(text);
  const { meta } = task;
  const pending = isHandoffId(meta.next_handoff_id);
  const handoff = [meta.next_handoff_id, meta.handoff_id].find(isHandoffId) ?? null;
  const halt = (reasonCode, reason) => stop(reasonCode, reason, { handoff });

  if (task.problems.length > 0) return halt("entries", task.problems.join(" "));
  if (meta.status !== "active") return halt("task", describeStatus(meta));
  if (meta.task_type !== "planning") return halt("task", `The task's type is "${meta.task_type}".`);
  if (meta.phase !== "planning") return halt("task", `The task's phase is "${meta.phase}"; expected "planning".`);

  if (startLimits === null) {
    const unconfirmed = findUnconfirmedLimit(task, project.cycles, confirmedLimit, "plan");
    if (unconfirmed) return halt("confirmation", unconfirmed);
  }
  if (!pending) return halt("handoff", "The task has no pending handoff.");

  const stray = findStrayReply(task, replies, handoff, "plan");
  if (stray) return halt("state", stray);
  const conflicts = findLimitConflicts(task, project.cycles, "plan");
  if (conflicts.length > 0) return halt("entries", conflicts.join(" "));

  const arbitrated = task.entries.find(({ kind, phase }) => kind === "arbitration" && phase === "plan");
  if (arbitrated) return halt("state", `The task already has "${arbitrated.heading}", so nothing is left for this workflow.`);
  const implEntry = task.entries.find(({ phase }) => phase === "implementation");
  if (implEntry) return halt("state", `The task already has "${implEntry.heading}", so nothing is left for this workflow.`);

  const existing = task.entries.find((candidate) => candidate.handoff === handoff);
  if (existing) return halt("state", `${handoff} is still pending and already has the entry "${existing.heading}".`);
  if (!isReviewHandoff(task)) return halt("handoff", `The pending handoff ${handoff} is for "${meta.next_role}", not for a review.`);
  const problem = findHandoffProblem(task, { taskPath, host: project.reviewer.host, permission: "read-only" });
  if (problem) return halt("handoff", problem);

  const matching = replies.filter((candidate) => candidate.handoff === handoff);
  if (matching.length > 1) return halt("state", `More than one stored reply exists for ${handoff}.`);
  const stored = matching[0] ?? null;

  const counted = countReviews(task, "plan");
  const number = counted + 1;
  const limit = limitOfReview(task, project.cycles, number, "plan");
  const added = startLimits === null ? [] : task.limits.filter(({ phase, raw, change }) => phase === "plan" && change && !startLimits.includes(raw));
  const act = (action, fields = {}) => {
    if (!PLAN_ACTIONS.includes(action)) throw new Error(`"${action}" is not a plan action.`);
    return { handoff, nextHandoff: nextHandoffId(handoff), action, ...fields };
  };

  if (!stored) {
    if (added.length > 0) return halt("limit-changed", "A plan limit change was added after this run started, and nobody confirmed it.");
    if (!anotherReviewFits(task, project.cycles, counted, "plan")) {
      return halt("limit-reached", `${counted} plan reviews are counted, and the latest limit is ${latestLimit(task, project.cycles, "plan") ?? "missing or unreadable"}, so no other review fits.`);
    }
    return act("review", { number, limit, role: meta.next_role });
  }

  const checked = checkReply(stored.text, { handoff, route: project.reviewer });
  if (!checked.ok) return halt("state", `The stored reply for ${handoff} is not valid. ${checked.reason}`);
  if (stored.taskHash !== hashOf(text).slice(0, 12)) {
    return halt("task-changed", `The stored reply for ${handoff} was made for another text of the task. Restore that text, or adopt the reply by hand.`);
  }
  if (!Number.isInteger(stored.limit) || stored.limit !== limit) {
    return halt(
      "state",
      `The stored reply for ${handoff} was reviewed under plan limit ${stored.limit ?? "unknown"}, and the current limit for review ${number} is ${limit ?? "unreadable"}. Reconcile the limit or adopt the reply by hand.`,
    );
  }
  if (!Number.isInteger(limit) || number > limit) {
    return halt("limit-reached", `The stored reply for ${handoff} is review ${number}, and its limit is ${limit ?? "unreadable"}.`);
  }

  const { verdict, host, model, effort, vendor } = checked;
  const base = {
    number,
    limit,
    verdict,
    execution: { host, model, effort, vendor },
    heading: reviewHeading({ phase: "plan", number, limit, handoff, verdict }),
    freeze: !task.limits.some(({ phase, from }) => phase === "plan" && from <= number),
    reply: stored.text,
  };
  if (verdict === "APPROVED") return act("approve", base);
  if (verdict === "BLOCKED") return act("block", base);
  if (anotherReviewFits(task, project.cycles, number, "plan")) return act("correct", base);
  const latest = latestLimit(task, project.cycles, "plan");
  // Arbitration applies only when the review reached its own limit and no manual or lower limit took effect next.
  const canArbitrate = number === limit && Number.isInteger(latest) && latest === limit && project.arbiter !== null;
  return act(canArbitrate ? "arbitrate" : "limit", base);
}

/** Everything that a run can decide to do next. */
export const ACTIONS = ["review", "record", "correct", "close"];

/**
 * The next action of a run, or a stop. An implementer starts only in the run that recorded the
 * review before it, because nothing tells what an earlier run left at work or half-made.
 *
 * @param {object} request
 * @param {string} request.text The task file.
 * @param {string} request.taskPath The task's path below the operations root.
 * @param {{ handoff: string, text: string }[]} request.replies Every stored reply of the task.
 * @param {object} request.project What `readProject` returned.
 * @param {number | "manual" | null} request.confirmedLimit The limit the human confirmed when starting the run.
 * @param {string[] | null} request.startLimits The limit records when the run started; null for its first decision.
 * @param {string | null} request.recorded The handoff whose review this same run recorded last.
 */
export function decide({ text, taskPath, replies, project, confirmedLimit, startLimits, recorded = null }) {
  const task = parseTask(text);
  const { meta } = task;
  const pending = isHandoffId(meta.next_handoff_id);
  const handoff = [meta.next_handoff_id, meta.handoff_id].find(isHandoffId) ?? null;
  const halt = (reasonCode, reason) => stop(reasonCode, reason, { handoff });

  if (task.problems.length > 0) return halt("entries", task.problems.join(" "));
  if (meta.status !== "active") return halt("task", describeStatus(meta));
  if (meta.task_type !== "implementation") return halt("task", `The task's type is "${meta.task_type}".`);

  // No review follows before the first implementation is made, so its limits are looked at only after that.
  const isWaiting = awaitsImplementation(task);
  if (startLimits === null && !isWaiting) {
    const unconfirmed = findUnconfirmedLimit(task, project.cycles, confirmedLimit);
    if (unconfirmed) return halt("confirmation", unconfirmed);
  }
  if (handoff === null) return halt("handoff", "The task has no handoff.");

  const stray = findStrayReply(task, replies, handoff);
  if (stray) return halt("state", stray);
  const conflicts = isWaiting ? [] : findLimitConflicts(task, project.cycles);
  if (conflicts.length > 0) return halt("entries", conflicts.join(" "));

  const entry = task.entries.find((candidate) => candidate.handoff === handoff) ?? null;
  const stored = replies.find((reply) => reply.handoff === handoff) ?? null;
  const reply = stored && checkReply(stored.text, { handoff, route: project.reviewer });
  if (reply && !reply.ok) return halt("state", `The stored reply for ${handoff} is not valid. ${reply.reason}`);
  const counted = countReviews(task);
  // The only way out of here with something to do.
  const act = (action, fields = {}) => {
    if (!ACTIONS.includes(action)) throw new Error(`"${action}" is not an action.`);
    return { handoff, nextHandoff: nextHandoffId(handoff), action, ...fields };
  };

  // An approval closes the review of the implementation. Only the closing round follows it here.
  const approval = task.entries.find(({ phase, verdict }) => phase === "implementation" && verdict === "APPROVED");
  if (approval) {
    const said = `The implementation is already approved in "${approval.heading}"`;
    if (!pending || !isClosing(task, { taskPath, approval })) return halt("state", `${said}, so nothing is left for this workflow.`);
    if (recorded !== approval.handoff) {
      return halt("state", `${said}, and its closing handoff ${handoff} is still pending. Start it by hand in the implementer, or complete the task yourself: nothing is left for this workflow.`);
    }
    const problem = findHandoffProblem(task, { taskPath, host: project.implementer.host, permission: "writable" });
    if (problem) return halt("handoff", problem);
    return act("close", { number: approval.number, limit: approval.limit, approved: approval.handoff });
  }

  if (!pending) {
    if (entry === null) return halt("handoff", `${handoff} was accepted, has no Review entry, and no other handoff is pending.`);
    if (entry.phase !== "implementation" || entry.verdict !== "CHANGES_REQUESTED") {
      return halt("state", `The last entry is "${entry.heading}" and no handoff is pending, so nothing is left for this workflow.`);
    }
    const leftover = findLeftover(task, taskPath);
    if (leftover) return halt("handoff", leftover);
    if (reply && reply.verdict !== entry.verdict) {
      return halt("state", `The stored reply for ${handoff} says ${reply.verdict} and its entry says ${entry.verdict}.`);
    }
    if (!anotherReviewFits(task, project.cycles, counted)) return halt("limit-reached", noRoom(task, project, counted));
    if (recorded !== handoff) {
      return stop("unfinished", `The corrections of ${handoff} are not finished, and this run did not record that review, so it starts no implementer.`, { handoff, at: "correct" });
    }
    const { number, limit, verdict, heading } = entry;
    return act("correct", { number, limit, verdict, heading });
  }

  if (entry) return halt("state", `${handoff} is still pending and already has the entry "${entry.heading}".`);
  if (isWaiting) {
    return stop("unfinished", `The implementer handoff ${handoff} is still pending, and this run did not record the approval of the plan, so it starts no implementer and has nothing to review.`, { handoff, at: "implement" });
  }
  if (!isReviewHandoff(task)) return halt("handoff", `The pending handoff ${handoff} is for "${meta.next_role}", not for a review.`);
  const problem = findHandoffProblem(task, { taskPath, host: project.reviewer.host, permission: "read-only" });
  if (problem) return halt("handoff", problem);

  const number = counted + 1;
  const limit = limitOfReview(task, project.cycles, number);
  const added = startLimits === null ? [] : task.limits.filter(({ phase, raw, change }) => phase === "implementation" && change && !startLimits.includes(raw));
  if (!reply) {
    if (added.length > 0) return halt("limit-changed", "A limit change was added after this run started, and nobody confirmed it.");
    if (!anotherReviewFits(task, project.cycles, counted)) return halt("limit-reached", noRoom(task, project, counted));
    return act("review", { number, limit, role: meta.next_role });
  }

  // The review already happened, so it is recorded under its own limit whatever the latest one is.
  const late = added.find(({ phase, from }) => phase === "implementation" && from !== null && from <= number);
  if (late) return halt("entries", `"${late.raw}" applies from review ${late.from}, and review ${number} had already started when it was added.`);
  if (!Number.isInteger(limit) || number > limit) {
    return halt("limit-reached", `The stored reply for ${handoff} is review ${number}, and its limit is ${limit ?? "unreadable"}.`);
  }
  const { verdict, host, model, effort, vendor } = reply;
  const fits = anotherReviewFits(task, project.cycles, number);
  return act("record", {
    then: { APPROVED: "close", BLOCKED: "blocked", CHANGES_REQUESTED: fits ? "correct" : "limit" }[verdict],
    number,
    limit,
    verdict,
    execution: { host, model, effort, vendor },
    heading: reviewHeading({ number, limit, handoff, verdict }),
    freeze: !implementationLimits(task).some(({ from }) => from <= number),
    reply: stored.text,
  });
}

export const limitRecords = (text, phase = "implementation") =>
  parseTask(text).limits.filter((record) => record.phase === phase).map(({ raw }) => raw);

const noRoom = (task, project, counted) =>
  `${counted} implementation reviews are counted, and the latest limit is ${latestLimit(task, project.cycles) ?? "missing or unreadable"}, so no other review fits.`;

// The closing handoff is the one after the approval, for the implementer, with the workflow's own prompt.
function isClosing({ meta, envelope }, { taskPath, approval }) {
  const handoff = nextHandoffId(approval.handoff);
  return (
    meta.handoff_id === approval.handoff &&
    meta.next_handoff_id === handoff &&
    meta.next_role === "implementer" &&
    envelope?.prompt.text === closingPrompt({ taskPath, handoff })
  );
}

/** Why the limit of a run that starts is not confirmed, or null. */
function findUnconfirmedLimit(task, cycles, confirmedLimit, phase = "implementation") {
  const latest = latestLimit(task, cycles, phase);
  const known = latest === null ? "cannot be told" : `is ${latest}`;
  const phaseLimits = task.limits.filter((record) => record.phase === phase);
  if (confirmedLimit === null) {
    return phaseLimits.some(({ change }) => change) ? `The task records a limit change that nobody confirmed for this run. Its latest ${phase} limit ${known}.` : null;
  }
  return confirmedLimit === latest ? null : `The confirmed limit is ${confirmedLimit}, and the task's latest ${phase} limit ${known}.`;
}

// A reply for another handoff is only history when its review was recorded as it was returned.
function findStrayReply(task, replies, handoff, phase = "implementation") {
  for (const { handoff: other, text, limit = undefined, invalidName = false, name = "" } of replies) {
    if (invalidName) return `The stored plan reply "${name}" does not follow the expected filename format.`;
    if (other === handoff) continue;
    const entry = task.entries.find((candidate) => candidate.handoff === other && candidate.phase === phase);
    if (!entry) return `The stored reply for ${other} is not recorded in the task.`;
    const reply = readReply(text);
    if (!reply.ok || reply.handoff !== other) return `The stored reply for ${other} is not valid.`;
    if (reply.verdict !== entry.verdict) return `The stored reply for ${other} says ${reply.verdict} and its entry says ${entry.verdict}.`;
    if (phase === "plan" && entry.kind === "review" && Number.isInteger(limit) && limit !== entry.limit) {
      return `The stored reply for ${other} was reviewed under plan limit ${limit} and its entry says limit ${entry.limit}.`;
    }
  }
  return null;
}

const ITEM = /^(\s*(?:[-*+]|\d{1,9}[.)]))(\s+|$)(.*)$/;
const BOX = /^\[([ xX])\](?:\s+|$)/;
const MARKED = /^(\s*(?:[-*+]|\d{1,9}[.)])\s+)\[[ xX]\](?=\s|$)/;
// Anything else that a person would read as a box: at the start of a text, or anywhere in it.
const BOX_AT_START = /^\W*(?:\[\s*\S?\s*\]|\(\s*(?:[xX]|[^\w\s])?\s*\))/u;
const SIGNS = "\\u25a0-\\u25a3\\u25cb\\u25ef\\u25fb-\\u25fe\\u2610-\\u2612\\u2705\\u2713-\\u2718\\u274c\\u274e\\u274f-\\u2752\\u2b1b\\u2b1c\\u2b55\\u{1f518}\\u{1f532}\\u{1f533}\\u{1f5f5}-\\u{1f5f9}\\u{1f7e5}-\\u{1f7eb}";
const BOX_INSIDE = new RegExp(`\\[\\s*(?:[xX]|[^\\]\\w\\s])?\\s*\\]|[${SIGNS}]|<input\\b`, "iu");
const hasOddBox = (text) => BOX_AT_START.test(text) || BOX_INSIDE.test(text.replace(/`[^`]*`/g, ""));

const columns = (space) => [...space].reduce((width, character) => (character === "\t" ? width + 4 - (width % 4) : width + 1), 0);

/**
 * Every criterion, the section with no mark in its boxes, and the first line that has no known
 * form. A criterion is a list item with a box, at any level. An item at the first level without a box
 * is one that nobody can mark. What else may be there is the rest of an item, further in than its
 * marker, and a title right above a list: a line that ends with a colon, or a heading.
 *
 * `outline` knows the code blocks that begin in the first three columns. The ones of an item may begin
 * further in, and are found here. One that has no end before its item ends is no known form.
 */
function readCriteria(text) {
  const { lines, visible, find } = outline(text);
  const [{ start, end }] = find("Acceptance Criteria");
  const filled = lines.flatMap((line, i) => (i >= start && i < end && line.trim() !== "" ? i : []));
  const criteria = [];
  const examples = new Set(); // the lines of the code blocks that are found here
  let fence = null; // the code block that is open: its marks, its column, the one of its item and its first line
  let unknown = null;
  let inside = Infinity; // the column from which a line belongs to the item above it
  let nearest = Infinity; // the same for the last item, at any level
  const open = (content, column, line) => {
    const marks = content.match(/^(`{3,}(?=[^`]*$)|~{3,})/)?.[1];
    if (marks) fence = { marks, column, from: column >= nearest ? nearest : inside, line: line.trim() };
    return Boolean(marks);
  };
  const giveUp = () => {
    if (fence) unknown ??= fence.line;
    fence = null;
  };
  filled.forEach((at, i) => {
    const line = lines[at];
    const column = columns(line.match(/^\s*/)[0]);
    const refuse = () => (unknown ??= line.trim());
    if (column < fence?.from) giveUp();
    if (fence) {
      examples.add(at);
      const closes = /^(`+|~+)$/.test(line.trim()) && line.trim().startsWith(fence.marks) && column < fence.column + 4;
      if (closes) fence = null;
      return null;
    }
    // A line of a code block.
    if (visible[at] !== line) return column >= inside ? null : refuse();

    const [, marker, space, content] = line.match(ITEM) ?? [];
    if (marker === undefined) {
      if (column >= inside && open(line.trim(), column, line)) return null;
      if (hasOddBox(line.trim())) return refuse();
      if (column >= inside) return null;
      const next = filled[i + 1];
      const isTitle = /:\s*$|^ {0,3}#{3,6}\s+\S/.test(line) && next !== undefined && ITEM.test(visible[next]);
      if (!isTitle) return refuse();
      inside = Infinity;
      return null;
    }
    const [box, mark] = content.match(BOX) ?? [""];
    const words = content.slice(box.length);
    if (hasOddBox(words)) return refuse();
    const first = column < inside || inside === Infinity;
    const width = columns(marker + space);
    nearest = content === "" || width - columns(marker) > 4 ? columns(marker) + 1 : width;
    if (first) inside = nearest;
    if (mark !== undefined || first) criteria.push({ words, met: mark !== undefined && mark !== " " });
    open(words, width, line);
    return null;
  });
  giveUp();
  const isExample = (at) => visible[at] !== lines[at] || examples.has(at);
  const unmarked = lines.slice(start, end).map((line, i) => (isExample(start + i) ? line : line.replace(MARKED, "$1[ ]")));
  return { criteria, unknown, unmarked: unmarked.join("\n") };
}

/** The beginnings of the criteria that the human waived in `## Decisions`. */
function readWaivers(text) {
  const { visible, find } = outline(text);
  const [{ start, end }] = find("Decisions");
  const form = /^\s*(?:[-*+]\s+)?Acceptance criterion waived: "(.+?)" \(operator: .+, reason: .+\)\.?\s*$/;
  return visible.slice(start, end).flatMap((line) => line.match(form)?.[1] ?? []);
}

/**
 * How the closing round of `decision` ended: `completed`, `blocked` or `work` left, or why its
 * result is none of the three. The project itself is compared by the caller.
 */
export function checkClosed({ before, after, decision, taskPath, host }) {
  const refuse = (reason) => ({ ok: false, reason });
  const now = parseTask(after);
  if (now.problems.length > 0) return refuse(now.problems.join(" "));
  const { meta } = now;
  for (const title of ["Review", "Decisions"]) {
    if (sectionText(before, title) !== sectionText(after, title)) return refuse(`The round changed \`## ${title}\`.`);
  }
  const { criteria, unknown, unmarked } = readCriteria(after);
  if (unmarked !== readCriteria(before).unmarked) return refuse("The round changed the text of the acceptance criteria.");
  if (meta.handoff_id !== decision.handoff) return refuse(`\`handoff_id\` is ${meta.handoff_id}; the closing round is ${decision.handoff}.`);
  // The human reads it as the next step, and before the round it asked for this same round.
  const [was, action] = [before, after].map((text) => sectionText(text, "Next Action").replace(/\s+/g, " "));
  if (action === "" || action === was) return refuse("`## Next Action` is empty or as it was before the round.");
  if (meta.status !== "completed" && isNone(action)) return refuse(`The task is ${meta.status}, and \`## Next Action\` names nothing.`);

  if (meta.status === "active") {
    if (meta.next_handoff_id !== decision.nextHandoff) return refuse(`The task is active and \`next_handoff_id\` is ${meta.next_handoff_id}; expected ${decision.nextHandoff}.`);
    if (meta.next_role !== "implementer") return refuse(`The work that is left is for "${meta.next_role}"; expected "implementer".`);
    const problem = findHandoffProblem(now, { taskPath, host, permission: "writable" });
    return problem ? refuse(problem) : { ok: true, outcome: "work" };
  }

  if (meta.next_handoff_id !== "none") return refuse(`The task is ${meta.status} and \`next_handoff_id\` is ${meta.next_handoff_id}; expected none.`);
  if (meta.next_role !== "human-operator") return refuse(`The task is ${meta.status} and its next role is "${meta.next_role}"; expected "human-operator".`);
  const leftover = findLeftover(now, taskPath);
  if (leftover) return refuse(leftover);
  const clear = isNone(sectionText(after, "Blockers"));
  if (meta.status === "blocked") return clear ? refuse("The task is blocked, and `## Blockers` names nothing.") : { ok: true, outcome: "blocked" };

  if (meta.status !== "completed") return refuse(`The task's status is "${meta.status}".`);
  if (meta.phase !== "complete") return refuse(`The task is completed and its phase is "${meta.phase}"; expected "complete".`);
  if (!clear) return refuse("The task is completed, and `## Blockers` is not empty.");
  if (isNone(sectionText(after, "Evidence"))) return refuse("The task is completed, and `## Evidence` is empty.");
  if (unknown !== null) {
    return refuse(`A line of \`## Acceptance Criteria\` is not in a form that the workflow knows, so it may be an open criterion: "${unknown.slice(0, 80)}". A criterion is a list item with a box, such as "- [ ] A1. Text".`);
  }
  if (criteria.length === 0) return refuse("The task has no acceptance criterion.");
  // A waiver counts only for the one criterion it names, and `## Decisions` is as it was before the round.
  const waived = new Set();
  for (const beginning of readWaivers(before)) {
    const named = criteria.filter(({ words }) => words.startsWith(beginning));
    if (named.length === 1) waived.add(named[0]);
  }
  const open = criteria.filter((criterion) => !criterion.met && !waived.has(criterion));
  if (open.length > 0) return refuse(`The task is completed, and a criterion is neither met nor waived: ${open.map(({ words }) => `"${words.slice(0, 80)}"`).join(", ")}.`);
  return { ok: true, outcome: "completed" };
}
