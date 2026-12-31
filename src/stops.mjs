// Every reason a run stops for, with what the human does about it. The page at `STOPS_PAGE` lists the same codes.

import { formatProfileNote } from "./account-profiles.mjs";

/** The page that explains every stop, by its path in this repository. */
export const STOPS_PAGE = "docs/t3-code/when-a-run-stops.md";
const SEE = `See \`${STOPS_PAGE}\` in the repository of this workflow.`;
const FINISH = "finish the round by hand, clear the block and issue the handoff of the next review. After an approval, complete the task instead.";
/** How much of a reason a message has room for. */
export const REASON_LENGTH = 850;
/** The way with an arbiter that a person asks, after the last implementation review that fits. */
export const RULING =
  "ask the arbiter bound in `arbiter.implementation` by a direct request, read-only, for a ruling on the findings of the last review. Record the ruling below the last entry of `## Review`, under the heading `#### Arbitration ruling`, and the decision in `## Decisions`. Then clear the block and close the task by hand, or with an implementer that you start. No new run is needed.";
// What the task still needs before its first implementation review.
const HAND_IN =
  "Have `Work Completed`, `Evidence` and the handoff of the first review written in the task, and only then start a run of `spartan-implementation-review`, which reviews.";

// The codes with one next step, wherever the run was.
const NEXT_STEPS = {
  settings: "Correct the setting or the input named above and start a new run.",
  route: "Correct what the reason above names in `AGENTS.md`, the `## Agent hosts` table or the line `Mid-task changes allowed` or `Implementation start` under `## Spartan tasks`, and start a new run.",
  uncommitted: "Commit or put away the changes that the reason above names, or set the line `Implementation start` to `manual`, and start a new run.",
  "account-profile": "Correct the account profiles registry (~/.spartan-account-profiles/profiles.json) or the selected profile name, and start a new run.",
  "account-profile-changed":
    "Put back the account profile, the hosts and the provider mappings of the task's last run, or allow the change with the line `Mid-task changes allowed` under `## Spartan tasks` in `AGENTS.md`. Its values are `none` (the same as no line), `hosts`, and `hosts and account profile`, which a record that is missing or cannot be read also needs. Then start a new run.",
  task: `Check the task's \`status\` and \`task_type\`. Only an active implementation task is conducted. If the task is blocked, decide, then ${FINISH} ${SEE}`,
  entries: "Correct or restore the headings of `## Review`, the limit records or the frontmatter by hand, then start a new run.",
  handoff: "Correct the handoff in the task file, so that its copies agree with the frontmatter and the table, then start a new run.",
  state: "Do what the reason above says: put the task and the stored replies in agreement by hand, then start a new run, unless nothing is left for the workflow.",
  confirmation: "If the latest implementation limit in the task is yours, start a new run with it as `confirmedLimit`.",
  "limit-changed": "If the change is yours, start a new run with the new limit as `confirmedLimit`.",
  "limit-reached": `Decide: accept the task, end it, or allow more reviews. For more reviews, record the limit change and, if no review is pending, finish the round by hand, clear the block and issue the handoff of the next review. Then start a new run with that limit as \`confirmedLimit\`. Or ${RULING} ${SEE}`,
  blocked: `Read what blocks the task in its file and decide. Then ${FINISH} The workflow never clears a block. ${SEE}`,
  copy: "Correct the folder of the review copy and start a new run.",
};

// The other codes: what to look at first. How the task goes on then depends on the stage.
const CAUSES = {
  "task-changed": "Look at who changed the task and at what is missing in it.",
  "reply-refused": "Read the reply kept as `.not-captured`, if there is one.",
  "original-changed": "Look at what changed in the original, and undo or keep it.",
  "copy-changed": "Read the agent's thread and any kept reply, and check why a file under review changed in the copy.",
  unfinished: "Read the implementer's thread, the task file and the code.",
  "refs-changed": "Look at the commits and the refs.",
  request: "Read the request in the agent's thread. It was not answered. Allow what it needs in advance, or do that part yourself.",
  mode: "Check the thread's provider, permission mode and model in T3 Code, and that Auto is available.",
  "second-try": "Read both threads of the step and check what each one changed.",
  "agent-failed": "Read the agent's thread, and wait until its cause is gone, such as a usage limit.",
  interrupted: "Read the old conversation and check the task file.",
  unexpected: "Read the run's steps in T3 Code, the task file and the repository.",
};

export const CHECK_OLD = "Check in T3 Code that the old conversation has ended before starting a new run, because this workflow does not confirm it.";

// How an implementation task goes on, by what it waits for. `unknown` is for a run of which nothing is left in memory.
const WAYS = {
  start: "Start a new run.",
  record: "Start a new run. It records the reply that is stored, with no other review.",
  review: `${CHECK_OLD} It records a reply that is already stored, or reviews again.`,
  implement: `Check in T3 Code that the implementer's conversation has ended, read its answer and look at the changes in the code. The plan is approved, and its implementer handoff is still pending in the task. Finish the implementation: in that conversation, by starting that handoff by hand in the implementer, or yourself. ${HAND_IN} ${SEE}`,
  correct: `Check in T3 Code that the implementer's conversation has ended, read its answer and look at the changes in the code. Finish the corrections in that conversation, with an implementer that you start, or yourself. Have \`Work Completed\`, \`Evidence\` and the handoff of the next review written in the task, and only then start a new run, which reviews. ${SEE}`,
  close: `Check in T3 Code that the old conversation has ended, and read the task. Start its closing handoff by hand in the implementer if it is still pending, or complete the task yourself. No new run is needed. ${SEE}`,
  blocked: `Read what blocks the task in its file and decide. Then ${FINISH} ${SEE}`,
  unknown: `Check in T3 Code that the old conversation has ended, and read the task. If a review is pending, start a new run of \`spartan-implementation-review\`. If not, finish the round by hand. ${SEE}`,
};
const WITHOUT_RUN = ["close", "blocked"];
// The approval is recorded, and the first implementer did not start.
const UNCOMMITTED_AFTER_APPROVAL = `Commit or put away the changes that the reason above names. No implementer started. The plan is approved, and its implementer handoff is pending in the task: start it by hand in the implementer, or implement the plan yourself. ${HAND_IN} ${SEE}`;

const PLAN_RESTART = `${CHECK_OLD} A new run reuses any stored reply for the same task text and effective limit, and makes an unfinished correction again from the beginning.`;
const PLAN_LIMIT_BASE =
  "For more plan reviews, reconcile the task by hand first (record the limit change, clear any block and issue a pending plan review handoff if needed), and only then start a new run with the higher limit as `confirmedLimit`.";
const PLAN_ARBITER_STEP = `Start the arbiter handoff in the task file, or decide how the task goes on. ${PLAN_LIMIT_BASE}`;

const PLAN_NEXT_STEPS = {
  task: "Check the task's `status`, `phase` and `task_type`. Only an active planning task with `phase: planning` is conducted. If the task is blocked, decide, clear the block and issue the next handoff by hand.",
  confirmation: "If the latest plan limit in the task is yours, start a new run with it as `confirmedLimit`.",
  "limit-reached": `Decide how the task goes on. ${PLAN_LIMIT_BASE}`,
  blocked: "Read what blocks the task in its file and decide. Then clear the block and issue the next handoff by hand.",
  "task-changed": "Restore the text of the task that was reviewed, or adopt the stored reply by hand.",
  unfinished: `Read the planner's thread and the task file. ${PLAN_RESTART} Or finish the round by hand.`,
};

export const STOP_CODES = [...Object.keys(NEXT_STEPS), ...Object.keys(CAUSES)];

/** A stop. `at` names what the task then waits for, a key of `WAYS`, when the stage alone does not tell. */
export function stop(code, reason, { handoff = null, arbiter = false, at = null } = {}) {
  if (!STOP_CODES.includes(code)) throw new Error(`"${code}" is not a reason to stop.`);
  return { stop: { code, reason, handoff, ...(arbiter ? { arbiter: true } : {}), ...(at ? { at } : {}) } };
}

/** Adds to a stop what was done after it, such as how the files were left. */
export const addNotes = ({ stop: stopped }, ...notes) => ({ stop: { ...stopped, notes: [...(stopped.notes ?? []), ...notes.filter(Boolean)] } });

/** How the human goes on from there, with the command when a new run is a part of it. */
export function wayOn({ phase, at, command = null }) {
  const way = phase === "plan" ? PLAN_RESTART : WAYS[at ?? "start"];
  return command && (phase === "plan" || !WITHOUT_RUN.includes(at)) ? `${way} Command: ${command}` : way;
}

function nextStep({ code, phase, at, command, arbiter }) {
  if (phase === "plan" && code === "limit-reached" && arbiter) return PLAN_ARBITER_STEP;
  if (code === "uncommitted" && at === "implement") return UNCOMMITTED_AFTER_APPROVAL;
  // A new run does not go on from a round of the implementer, whatever has to be corrected first.
  if (phase !== "plan" && ["entries", "handoff", "state", "account-profile-changed"].includes(code) && ["implement", "correct", "close"].includes(at)) {
    return `Correct what the reason above names. ${wayOn({ phase, at, command })}`;
  }
  const step = (phase === "plan" ? PLAN_NEXT_STEPS[code] : null) ?? NEXT_STEPS[code];
  if (!step) return `${CAUSES[code]} ${wayOn({ phase, at, command })}`;
  return command && code !== "blocked" ? `${step} Command: ${command}` : step;
}

/** What the human reads: the task, the handoff, the reason, how things were left and the next step. */
export function stopMessage(task, { code, reason, handoff, notes = [], command = null, profile = null, phase = "implementation", at = null, arbiter = false }) {
  const about = handoff ? `Task ${task}, ${handoff}` : `Task ${task}`;
  // T3 Code cuts the text of a run at 2,000 characters, and the next step must survive the cut.
  const cut = (text, length) => (text.length > length ? `${text.slice(0, length)}…` : text);
  const said = `${about}: stopped (${code}). ${cut(reason, REASON_LENGTH)}`;
  const profileLine = profile ? cut(formatProfileNote(profile), 200) : "";
  const next = `Next step: ${nextStep({ code, phase, at, command, arbiter })}`;
  const used = said.length + next.length + (profileLine ? profileLine.length + 1 : 0);
  const room = Math.max(0, Math.min(500, 1990 - used));
  return [said, profileLine, cut(notes.join(" "), room), next].filter(Boolean).join(" ");
}
