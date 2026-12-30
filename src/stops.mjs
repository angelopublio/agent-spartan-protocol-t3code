// Every reason a run stops for, with what the human does about it. The README lists the same codes.

import { formatProfileNote } from "./account-profiles.mjs";

// The two ways on after a stop. A new run goes on only from the task and the code as the workflow left them.
const BY_HAND_WAY = "finish the round by hand, clear the block and issue the handoff of the next review.";
const FINISH = `${BY_HAND_WAY} After an approval, complete the task instead.`;
const SEE = 'See "When a run stops" in the README.';
const WAYS = `Start a new run if a review is pending, or if neither the task nor the code changed since the workflow last wrote the task. If not, ${FINISH} ${SEE}`;

const NEXT_STEPS = {
  settings: "Correct the setting or the input named above and start a new run.",
  route: "Correct the `## Agent hosts` table and start a new run.",
  "account-profile": "Correct the account profiles registry (~/.spartan-account-profiles/profiles.json) or the selected profile name, and start a new run.",
  "account-profile-changed": `Restore the original account profile, host bindings and required provider mappings for this task before starting a new run, or reconcile and ${FINISH} ${SEE}`,
  task: `Check the task's \`status\` and \`task_type\`. Only an active implementation task is conducted. If the task is blocked, decide, ${FINISH} ${SEE}`,
  entries: "Correct or restore the headings of `## Review`, the limit records or the frontmatter by hand, then start a new run.",
  handoff: "Correct the handoff in the task file, so that its copies agree with the frontmatter and the table, then start a new run.",
  state: "Do what the reason above says: put the task and the stored replies in agreement by hand, or move the named file away. Then start a new run, unless nothing is left for the workflow.",
  confirmation: "If the latest implementation limit in the task is yours, start a new run with it as `confirmedLimit`.",
  "limit-changed": "If the change is yours, start a new run with the new limit as `confirmedLimit`.",
  "limit-reached": `Decide: accept the task, end it, or allow more reviews. For more reviews, record the limit change and, if no review is pending, ${BY_HAND_WAY} Then start a new run with that limit as \`confirmedLimit\`. ${SEE}`,
  blocked: `Read what blocks the task in its file and decide. Then ${FINISH} The workflow never clears this block. ${SEE}`,
  "task-changed": `Look at who changed the task and at what is missing in it. ${WAYS}`,
  resume: `If the reason above asks for something, such as moving a file away, do that first. ${WAYS}`,
  copy: "Correct the folder of the reviewer's copy and start a new run.",
  "reply-refused": "Read the reply kept as `.not-captured`, if there is one, and start a new run to review again.",
  "original-changed": "Look at what changed in the original. Undo it or keep it, then start a new run. It records the reply already stored, or reviews again if there is none.",
  "copy-changed": "Read the kept reply. If a test rewrites that file, correct the test, then start a new run to review again.",
  unfinished: `Read the implementer's thread, the task file and the code. Decide how the round goes on. Then ${FINISH} ${SEE}`,
  "refs-changed": `Look at the commits and the refs. ${WAYS}`,
  request: `Read the request in the agent's thread. It was not answered. Allow what it needs in advance, or do that part yourself. ${WAYS}`,
  mode: `Check the thread's permission mode and model in T3 Code, and that Auto is available. ${WAYS}`,
  "second-try": `Read both threads of the step and check what each one changed. ${WAYS}`,
  "agent-failed": `Read the agent's thread, and wait until its cause is gone, such as a usage limit. ${WAYS}`,
  interrupted: `Read that conversation and deal with what it asks. ${WAYS} The new run makes the round again.`,
  "crash-unconfirmed": "T3 Code went down. Check that the earlier agent and its processes have ended, and end them yourself if not, then start a new run.",
  unexpected: `Read the run's steps in T3 Code, the task file and the code. ${WAYS}`,
};

export const PLAN_CHECK_OLD =
  "Check in T3 Code that the old conversation has ended before starting a new run, because this workflow does not confirm it.";
const PLAN_RESTART = `${PLAN_CHECK_OLD} A new run reuses any stored reply for the same task text and effective limit, and makes an unfinished correction again from the beginning.`;
const PLAN_LIMIT_BASE =
  "For more plan reviews, reconcile the task by hand first (record the limit change, clear any block and issue a pending plan review handoff if needed), and only then start a new run with the higher limit as `confirmedLimit`.";
const PLAN_ARBITER_STEP = `Start the arbiter handoff in the task file, or decide how the task goes on. ${PLAN_LIMIT_BASE}`;

const PLAN_NEXT_STEPS = {
  task: "Check the task's `status`, `phase` and `task_type`. Only an active planning task with `phase: planning` is conducted. If the task is blocked, decide, clear the block and issue the next handoff by hand.",
  confirmation: "If the latest plan limit in the task is yours, start a new run with it as `confirmedLimit`.",
  "limit-reached": `Decide how the task goes on. ${PLAN_LIMIT_BASE}`,
  blocked: "Read what blocks the task in its file and decide. Then clear the block and issue the next handoff by hand.",
  "task-changed": "Restore the text of the task that was reviewed, or adopt the stored reply by hand.",
  "reply-refused": `Read the reply kept as \`.not-captured\`, if there is one. ${PLAN_RESTART}`,
  "original-changed": `Look at what changed in the original, and undo or keep it. ${PLAN_RESTART}`,
  "copy-changed": `Read the agent's thread and any kept reply, and check why a file under review changed in the copy. ${PLAN_RESTART}`,
  unfinished: `Read the planner's thread and the task file. ${PLAN_RESTART} Or finish the round by hand.`,
  request: `Read the request in the agent's thread. It was not answered. Allow what it needs in advance, or do that part yourself. ${PLAN_RESTART}`,
  mode: `Check the thread's provider, permission mode and model in T3 Code, and that Auto is available. ${PLAN_RESTART}`,
  "second-try": `Read both threads of the step and check what each one changed. ${PLAN_RESTART}`,
  "agent-failed": `Read the agent's thread, and wait until its cause is gone, such as a usage limit. ${PLAN_RESTART}`,
  interrupted: `Read the old conversation and check the task file. ${PLAN_RESTART}`,
  unexpected: `Read the run's steps in T3 Code, the task file and the repository. ${PLAN_RESTART}`,
};

// The same code when T3 Code will never show what is missing, so that no new run can go on.
const BY_HAND =
  "No new run can go on with this round, because T3 Code will never show what is missing. Check in T3 Code that no agent is at work, finish the round by hand from the task file, and move the kept state file away. See \"When T3 Code goes down\" in the README.";

export const STOP_CODES = Object.keys(NEXT_STEPS);

export function stop(code, reason, { handoff = null, arbiter = false } = {}) {
  if (!NEXT_STEPS[code]) throw new Error(`"${code}" is not a reason to stop.`);
  return { stop: { code, reason, handoff, ...(arbiter ? { arbiter: true } : {}) } };
}

/** Adds to a stop what was done after it, such as how the task was left. */
export const addNotes = ({ stop: stopped }, ...notes) => ({ stop: { ...stopped, notes: [...(stopped.notes ?? []), ...notes.filter(Boolean)] } });

/**
 * What the human reads: the task, the handoff, the reason, how things were left and the next step.
 * `command` starts again after T3 Code interrupted an agent. With `byHand`, no new run can go on.
 */
export function stopMessage(task, { code, reason, handoff, notes = [], command = null, byHand = false, profile = null, phase = "implementation", arbiter = false }) {
  const about = handoff ? `Task ${task}, ${handoff}` : `Task ${task}`;
  // T3 Code cuts the text of a run at 2,000 characters, and the next step must survive the cut.
  const cut = (text, length) => (text.length > length ? `${text.slice(0, length)}…` : text);
  const said = `${about}: stopped (${code}). ${cut(reason, 850)}`;
  const profileLine = profile ? cut(formatProfileNote(profile), 200) : "";
  const step = (phase === "plan" ? (code === "limit-reached" && arbiter ? PLAN_ARBITER_STEP : PLAN_NEXT_STEPS[code]) : null) ?? NEXT_STEPS[code];
  const next = `Next step: ${byHand ? BY_HAND : `${step}${command ? ` Command: ${command}` : ""}`}`;
  const used = said.length + next.length + (profileLine ? profileLine.length + 1 : 0);
  const room = Math.max(0, Math.min(500, 1990 - used));
  return [said, profileLine, cut(notes.join(" "), room), next].filter(Boolean).join(" ");
}
