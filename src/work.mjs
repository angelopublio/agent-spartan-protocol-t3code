// The work of the workflow's own steps. Each function runs inside one step and returns plain data:
// `{ stop }` ends the run, and `{ interrupted }` means that T3 Code went down during the stage.

import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";

import {
  boundImplementerFromRecord,
  createProfileRecord,
  formatProfileNote,
  readProfileRecord,
  readRunProfile,
  resolveProfile,
  saveRunProfile,
  verifyProfileRecord,
} from "./account-profiles.mjs";
import { changedInCopy, changedParts, checkCopyFolder, copiedTaskFile, findCopyProblem, findNestedRepository, git, gitSetting, makeCopy, PROJECT, projectHashFromCommonDir, readOriginal, readRefState, realFolder } from "./checkout.mjs";
import { hostDescriptor } from "./hosts.mjs";
import { checkReply, keepRefusedPlanReply, keepRefusedReply, listPlanReplies, listReplies, namesIn, readSummary, storePlanReply, storeReply } from "./replies.mjs";
import { checkClosed, decide, decidePlan, ENDS, findGap, findMissing, findUnconfirmedLimit, foreignState, isSaved, LEFT, limitRecords, readProject, tellsRound } from "./rules.mjs";
import { stop } from "./stops.mjs";
import { isOnlyLaterLimitChange, isSuggestion, parseTask, readReviewCycles, sectionText } from "./task-file.mjs";
import { commit, hashOf, placeOfState, readState } from "./task-store.mjs";
import { blockCorrection, checkPlanEdits, issueReview, readOwnStop, recordPlanApproval, recordPlanArbitration, recordPlanBlock, recordPlanCorrection, recordReview, resumeCorrection, stopCorrection } from "./task-text.mjs";

const TASKS = "spartan/tasks";
const NOTICE = "Asking about each action:";
const ENDED = ["completed", "stopped", "skipped", "cancelled"];

/**
 * Whether T3 Code leaves an interrupted agent alone after a restart: `{ off }`, a stop, or only a
 * reason to look again, when the server has just started.
 */
export async function checkRestartSetting({ afterCrash }, host) {
  const server = host.serverId();
  const { on, where, unreadable, early } = await host.restartSetting();
  if (on === false) return { server, off: true };
  if (early) return { server, reason: unreadable };
  return restartStop(on ? `"Continue threads after restarts" is on in T3 Code, ${where}.` : `"Continue threads after restarts" cannot be read safely. ${unreadable}`, { afterCrash });
}

export function restartStop(problem, { afterCrash }) {
  const why = "With it on, T3 Code resumes an agent by itself after a crash, while this workflow decides, and two agents could change the same files.";
  const how = "Turn it off in Settings, Maintenance, for all projects and for each one.";
  const earlier = afterCrash ? " T3 Code went down during this run and may have resumed the earlier agent: check its thread, and stop it if it is working." : "";
  return stop("settings", `${problem} ${why} ${how}${earlier}`);
}

async function resolveExistingPath(target) {
  const tail = [];
  let current = path.resolve(target);
  while (true) {
    const real = await realpath(current).catch(() => null);
    if (real !== null) return tail.length === 0 ? real : path.join(real, ...tail);
    const parent = path.dirname(current);
    if (parent === current) return target;
    tail.unshift(path.basename(current));
    current = parent;
  }
}

const shellQuote = (text) => (/^[\w./-]+$/.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`);

/** Registers the project's review copy in T3 Code before a run's first copy. */
export async function registerCopy(setup, host) {
  const title = `${setup.projectName} (review copy)`;
  try {
    await host.addProject(setup.command, setup.copy, title);
    return { registered: true };
  } catch (error) {
    const output = [error?.stderr, error?.stdout, error?.message].filter((one) => typeof one === "string" && one.trim() !== "").join("\n");
    if (output.includes("An active project already exists")) return { registered: true };
    const cmd = `${shellQuote(setup.command)} project add ${shellQuote(setup.copy)} --title ${shellQuote(title)}`;
    const detail = (typeof error?.stderr === "string" && error.stderr.trim()) || error?.message || String(error);
    return stop("copy", `The review copy could not be registered in T3 Code: ${detail.trim()} Command: ${cmd}`);
  }
}

/** Validates, registers (when needed), and populates the disposable copy for a stage. */
export async function prepareCopy({ setup, server, register }, host) {
  const interrupted = findInterruption(server, host);
  if (interrupted) return interrupted;
  await checkCopyFolder(setup.copy, setup.projectHash);
  if (register) {
    const registered = await registerCopy(setup, host);
    if (registered.stop) return registered;
  }
  const turned = await makeCopy({ repository: setup.repository, copy: setup.copy, projectHash: setup.projectHash, taskFile: setup.taskFile, taskPath: setup.taskPath });
  return { turned, copiedTask: await copiedTaskFile(setup.copy, setup.taskPath) };
}

/** Reads the input and the local settings. Nothing here depends on the state of the task. */
export async function prepare({ repository: given, task }, host) {
  if (!/^\d{4}$/.test(task)) return stop("settings", `The task "${task}" is not a four-digit number.`);
  if (!path.isAbsolute(given)) return stop("settings", `The repository "${given}" is not an absolute path.`);
  const repository = await realFolder(given);
  if ((await realFolder((await git(repository, "rev-parse", "--show-toplevel")).trimEnd())) !== repository) {
    return stop("settings", `${repository} is not the top folder of a checkout.`);
  }
  const nested = await findNestedRepository(repository);
  if (nested) return stop("settings", `The checkout holds another repository, ${nested}, which is not supported.`);

  const opsSetting = await gitSetting(repository, "spartan.opsRoot");
  if (opsSetting === null) return stop("settings", "The local Git setting `spartan.opsRoot` is not set.");
  // A relative path would be read from the folder of the T3 Code server.
  const command = (await gitSetting(repository, "spartan.t3Command")) ?? "t3";
  const paths = { opsRoot: opsSetting, ...(command.includes("/") ? { t3Command: command } : {}) };
  for (const [name, value] of Object.entries(paths)) {
    if (!path.isAbsolute(value)) return stop("settings", `The local Git setting \`spartan.${name}\` is "${value}"; expected an absolute path${name === "t3Command" ? " or a name without a folder" : ""}.`);
  }
  const opsRoot = await realFolder(opsSetting);
  if (opsRoot === repository || opsRoot.startsWith(`${repository}/`) || repository.startsWith(`${opsRoot}/`)) {
    return stop("settings", "The operations root and the code repository must be outside each other.");
  }

  // Worktrees share their refs, so they also share the queue and the review copy folder.
  const shared = await realFolder(path.resolve(repository, (await git(repository, "rev-parse", "--git-common-dir")).trimEnd()));
  const hash = projectHashFromCommonDir(shared);
  const projectName = path.basename(shared) === ".git" ? path.basename(path.dirname(shared)) : path.basename(shared).replace(/\.git$/, "") || path.basename(repository);
  const copiesParent = await host.reviewCopiesFolder();
  if (!path.isAbsolute(copiesParent)) return stop("settings", `The review copies folder "${copiesParent}" is not an absolute path.`);
  const copyTarget = path.join(await resolveExistingPath(copiesParent), `${projectName}-${hash}`);
  const problem = findCopyProblem(copyTarget, { repository, opsRoot });
  if (problem) return stop("settings", problem);
  const existing = await lstat(copyTarget).catch((error) => (error.code === "ENOENT" ? null : Promise.reject(error)));
  if (existing?.isSymbolicLink()) return stop("copy", `${copyTarget} is a symbolic link and cannot be used as a review copy.`);
  if (existing && !existing.isDirectory()) return stop("copy", `${copyTarget} is not a folder.`);
  if (!existing) await mkdir(copyTarget, { recursive: true });
  const copy = await realFolder(copyTarget);
  const realProblem = findCopyProblem(copy, { repository, opsRoot });
  if (realProblem) return stop("settings", realProblem);

  const files = (await namesIn(path.join(opsRoot, TASKS))).filter((name) => name.startsWith(`${task}-`) && name.endsWith(".md"));
  if (files.length !== 1) return stop("settings", `The operations root has ${files.length} task files numbered ${task}; expected one.`);
  const taskPath = `${TASKS}/${files[0]}`;
  const taskFile = path.join(opsRoot, taskPath);

  return {
    task,
    id: parseTask(await readFile(taskFile, "utf8")).meta.id?.trim() || null,
    repository,
    opsRoot,
    projectName,
    projectHash: hash,
    taskPath,
    taskFile,
    repliesFolder: path.join(opsRoot, ".spartan-t3code", task),
    planRepliesFolder: path.join(opsRoot, ".spartan-t3code", "plan", task),
    stateFile: path.join(opsRoot, ".spartan-t3code", `${task}-state.json`),
    profileFile: path.join(opsRoot, ".spartan-t3code", `${task}-account-profile.json`),
    runProfileFile: path.join(opsRoot, ".spartan-t3code", `${task}-run.json`),
    copy,
    command,
    pool: `spartan ${hash}`,
  };
}

const holdProfileStop = (stopped) => ({ stop: { ...stopped.stop, held: true } });

async function resolveProjectProfile(setup, phase, host) {
  let agentsText;
  try {
    agentsText = await readFile(path.join(setup.repository, "AGENTS.md"), "utf8");
  } catch (error) {
    return stop("route", `\`AGENTS.md\` cannot be read (${error.code ?? "read error"}).`);
  }
  const project = readProject(agentsText, phase);
  if (project.stop) return project;
  const routes = [project.reviewer, phase === "plan" ? project.planner : project.implementer];
  const resolved = resolveProfile({ tableProfile: project.accountProfile, registryResult: await host.accountProfiles(), routes });
  if (!resolved.ok) return stop(resolved.code, resolved.reason);
  return { project, profile: resolved.profile, instances: resolved.instances, bindings: resolved.bindings };
}

/**
 * Resolves `AGENTS.md`, the machine registry and the task's immutable profile record once at run
 * entry (and once on restart resumption).
 */
export async function selectProfile({ setup, run, requireRecord = false, previous = null }, host) {
  const server = host.serverId();
  const resolved = await resolveProjectProfile(setup, "implementation", host);
  if (resolved.stop) return holdProfileStop(resolved);

  const stored = await readProfileRecord(setup.profileFile);
  if (stored.status === "invalid") return holdProfileStop(stop("account-profile-changed", stored.reason));
  if (stored.status === "missing") {
    const [statePlace, replyFiles, hasRunProfile] = await Promise.all([
      placeOfState(setup.stateFile),
      namesIn(setup.repliesFolder),
      lstat(setup.runProfileFile).then(() => true, (error) => error.code !== "ENOENT"),
    ]);
    if (requireRecord || statePlace === "own" || replyFiles.length > 0 || hasRunProfile) {
      return holdProfileStop(
        stop(
          "account-profile-changed",
          requireRecord
            ? "The task's account profile record is missing."
            : statePlace === "own" || replyFiles.length > 0
              ? "The task's account profile record is missing, while workflow state or replies already exist for this task."
              : "The task's account profile record is missing, while run metadata already exists for this task.",
        ),
      );
    }
    if (previous) {
      const verified = verifyProfileRecord(
        { version: 2, taskPath: setup.taskPath, alias: previous.profile.alias, phases: { implementation: previous.bindings } },
        { taskPath: setup.taskPath, alias: resolved.profile.alias, source: resolved.profile.source, bindings: resolved.bindings },
      );
      if (!verified.ok) return holdProfileStop(stop("account-profile-changed", verified.reason));
    }
    return { ...resolved, recordExists: false, server };
  }

  const verified = verifyProfileRecord(stored.record, {
    taskPath: setup.taskPath,
    alias: resolved.profile.alias,
    source: resolved.profile.source,
    bindings: resolved.bindings,
  });
  if (!verified.ok) return holdProfileStop(stop("account-profile-changed", verified.reason));

  await saveRunProfile(setup.runProfileFile, { runId: run, alias: resolved.profile.alias, source: resolved.profile.source });
  return { ...resolved, recordExists: true, server };
}

/** Reads the bound implementer host and (when available) instanceId from the task's profile record. */
export async function readBoundImplementer(setup) {
  const stored = await readProfileRecord(setup.profileFile);
  return stored.status === "valid" ? boundImplementerFromRecord(stored.record) : { host: null, instanceId: null };
}

/** Reads durable run profile details for `runId` even when full preparation cannot run. */
export async function readRunProfileForInput({ repository, task }, runId) {
  if (!/^\d{4}$/.test(task) || !path.isAbsolute(repository)) return null;
  const repo = await realFolder(repository).catch(() => null);
  const opsSetting = repo && (await gitSetting(repo, "spartan.opsRoot").catch(() => null));
  const opsRoot = opsSetting && path.isAbsolute(opsSetting) ? await realFolder(opsSetting).catch(() => null) : null;
  return opsRoot ? readRunProfile(path.join(opsRoot, ".spartan-t3code", `${task}-run.json`), runId) : null;
}

/** Decides the next stage using the run's entry selection, and initializes the binding on first eligible review. */
export async function decideNext({ setup, run, confirmedLimit, startLimits, selection, mayInitialize = true }, host) {
  const server = host.serverId();
  const original = await readOriginal(setup);
  const decision = decide({
    run,
    text: original.task,
    taskPath: setup.taskPath,
    replies: await listReplies(setup.repliesFolder),
    project: selection.project,
    confirmedLimit,
    startLimits,
    state: await readState(setup.stateFile),
    stateFile: setup.stateFile,
    foreign: (await placeOfState(setup.stateFile)) === "foreign",
    code: original,
  });
  if (decision.stop) return { ...decision, server };

  let initialized = false;
  if (!selection.recordExists && mayInitialize) {
    if (decision.action !== "review") {
      return {
        stop: {
          ...stop("account-profile-changed", "The task's account profile record is missing and cannot be initialized for this action.", { handoff: decision.handoff }).stop,
          held: true,
        },
        server,
      };
    }
    const created = await createProfileRecord(setup.profileFile, {
      taskPath: setup.taskPath,
      alias: selection.profile.alias,
      bindings: selection.bindings,
    });
    if (!created) {
      return {
        stop: {
          ...stop("account-profile-changed", "The task's account profile record already exists with a different binding.", { handoff: decision.handoff }).stop,
          held: true,
        },
        server,
      };
    }
    await saveRunProfile(setup.runProfileFile, { runId: run, alias: selection.profile.alias, source: selection.profile.source });
    initialized = true;
  }

  return {
    decision,
    project: selection.project,
    original,
    limits: limitRecords(original.task),
    server,
    since: host.now(),
    today: dayOf(host.now()),
    initialized,
  };
}

// The local date, as the frontmatter has it. It is decided once, so that a write that runs again
// after a crash gives the same text.
function dayOf(time) {
  const date = new Date(time);
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((part) => String(part).padStart(2, "0")).join("-");
}

const partsOf = (original) => Object.fromEntries(PROJECT.map((part) => [part, original[part]]));

const taskChanged = (handoff) =>
  stop("task-changed", "The task file was changed by another hand, and the workflow wrote nothing in it.", { handoff });

// What the workflow is about to write must itself be a task that it can read.
function findBroken(after, handoff) {
  const { problems } = parseTask(after);
  return problems.length > 0 ? stop("unexpected", `The task was not written, because the result would not be whole. ${problems.join(" ")}`, { handoff }) : null;
}

// One write of the task with the state for going on after it. When this same write was cut before
// it reached the task, its state is already there and stays as it was.
async function write(setup, { handoff, before, after, state }, host) {
  const broken = findBroken(after, handoff);
  if (broken) return broken;
  if ((await placeOfState(setup.stateFile)) === "foreign") {
    return stop("state", foreignState(setup.stateFile), { handoff });
  }
  const next = { handoff, ...state, from: hashOf(before), expected: hashOf(after) };
  const kept = await readState(setup.stateFile);
  const isThere = ["run", "kind", "from", "expected"].every((name) => kept?.[name] === next[name]) && !findGap(kept, handoff);
  return (await commit(setup, { before, after, state: isThere ? null : next }, host)) ? null : taskChanged(handoff);
}

/**
 * Records a stored reply with what follows from it, or takes up a correction that the workflow had
 * stopped. It looks at the task first, so after a crash it writes only what is not there yet.
 */
export async function record({ setup, decided, run }, host) {
  const { decision, project, original, today } = decided;
  const { action, handoff, then, number, limit } = decision;
  const now = await readOriginal(setup);
  const reply = (await listReplies(setup.repliesFolder)).find((stored) => stored.handoff === handoff)?.text;
  const after =
    action === "resume"
      ? resumeCorrection(original.task, { decision, today })
      : recordReview(original.task, { decision, reply, project, taskPath: setup.taskPath, today });

  // The correction that this write begins, for a stop that finds no state of it.
  const begins = action === "resume" || then === "correct";
  const round = begins ? { handoff, run, since: decided.since, kind: "recorded", from: hashOf(after), expected: hashOf(after) } : null;
  const state = await readState(setup.stateFile);

  if (now.task === original.task) {
    const changed = changedParts(original, now);
    if (changed.length > 0) return stop("original-changed", `The original changed before the review was recorded: ${changed.join(", ")}.`, { handoff });
    if (action === "resume") {
      const missing = findMissing(state, { action, handoff, text: now.task, code: now });
      if (missing) return stop("resume", `The corrections of ${handoff} were not taken up. ${missing}`, { handoff });
    } else if ((await placeOfState(setup.stateFile)) === "own") {
      // A state that is not whole cannot tell whether an earlier run was about to make this write.
      const gap = findGap(state, state.handoff);
      if (gap) return stop("resume", `The review of ${handoff} was not recorded. ${gap} The state is in ${setup.stateFile}. Move that file away, and a new run records the review from its stored reply.`, { handoff });
      if (state.handoff === handoff && state.kind !== GIVEN_UP && ![state.from, state.expected].includes(hashOf(now.task))) return giveUp(setup, handoff, host);
    }
    const kind = action === "resume" ? "resumed" : { correct: "recorded", close: "closing" }[then] ?? "ended";
    const kept = { kind, run, since: decided.since, project: partsOf(now), partial: Boolean(decision.partial) };
    const failed = await write(setup, { handoff, before: original.task, after, state: kept }, host);
    if (failed?.stop.code === "task-changed" && action === "record") return giveUp(setup, handoff, host);
    if (failed) return failed;
  } else if (now.task !== after) {
    return action === "record" ? giveUp(setup, handoff, host) : taskChanged(handoff);
  } else if (begins || then === "close") {
    // The write was made, and T3 Code went down before this step ended.
    const missing = findMissing(state, { action: begins ? "correct" : "close", handoff, text: after, code: now });
    if (missing) return { ...stop("resume", `T3 Code went down while the review of ${handoff} was being recorded. ${missing}`, { handoff }), round };
  }
  if (then === "blocked") return stop("blocked", "The reviewer returned BLOCKED. It is recorded and not counted.", { handoff });
  if (then === "limit") {
    return stop("limit-reached", `Review ${number} of ${limit} requested changes, it is recorded, and no other review fits. No arbiter is used for the implementation.`, { handoff });
  }
  return { outcome: "recorded", round };
}

// Another hand changed the task before a review was recorded. The human is told once: the write is
// given up, and their next run records the stored reply in the task as it is then.
const GIVEN_UP = "given-up";
async function giveUp(setup, handoff, host) {
  const state = await readState(setup.stateFile);
  if (state?.handoff === handoff) await host.replaceFile(setup.stateFile, JSON.stringify({ ...state, kind: GIVEN_UP }));
  return taskChanged(handoff);
}

// Makes the write that a saved state holds, when it did not reach the task. False when the task is
// neither the one before it nor the one after it.
async function complete(setup, { from, after }, host) {
  const text = await readFile(setup.taskFile, "utf8");
  return text === after || (hashOf(text) === from && (await host.replaceFile(setup.taskFile, after, text)));
}

/** Goes on from the end of a correction that was saved: what its implementer answered, or the block of a stop. */
export async function finishCorrection({ setup, decided }, host) {
  const { handoff } = decided.decision;
  const state = await readState(setup.stateFile);
  if (!isSaved(state, handoff)) return stop("resume", `The end of the corrections of ${handoff} was saved, and it cannot be read any more.`, { handoff });
  if (!(await complete(setup, state, host))) return taskChanged(handoff);
  return state.kind === "refused" ? stop("blocked", `The corrections are not finished, and the task is blocked. ${sectionText(state.after, "Blockers")}`, { handoff }) : { outcome: "finished" };
}

/**
 * Makes this run the one that answers for a round that an earlier run began. That run's agent may
 * have worked until its end was confirmed, so everything is compared again. A correction may have
 * partial edits, which its implementer is told of.
 */
export async function takeOver({ setup, decided, run }, host) {
  const { action, handoff, approved, partial = false } = decided.decision;
  const state = await readState(setup.stateFile);
  const now = await readOriginal(setup);
  if (now.task !== decided.original.task) return taskChanged(handoff);
  // The approval names the state of its closing round.
  const request = action === "close" ? { action, handoff: approved, code: now } : { action, handoff };
  const missing = findMissing(state, { ...request, text: now.task });
  if (missing) return stop("resume", `The round of ${handoff} cannot go on. ${missing}`, { handoff });
  const refused = settleRefusedFor(state, { runs: [state.run], handoff: request.handoff });
  if (refused) return { stop: { ...stop("crash-unconfirmed", `The end of the earlier agent cannot be confirmed. ${refused}`, { handoff }).stop, byHand: true } };
  const refs = tellRefChange(state.project, now);
  if (refs) return stop("refs-changed", refs, { handoff });
  await host.replaceFile(setup.stateFile, JSON.stringify({ ...state, run, partial }));
  return { outcome: "taken" };
}

/** What a run knows by itself of the correction it conducts: enough to block the task after a stop. */
export const roundOfRun = ({ decision, original }, run) => {
  const task = hashOf(original.task);
  return { handoff: decision.handoff, run, since: decision.begun.since, kind: "recorded", from: task, expected: task };
};

// The state kept for the task's round or, when it is gone or cannot tell the round, what the run knows.
async function readRound(setup, handoff, round) {
  const state = await readState(setup.stateFile);
  return tellsRound(state, handoff) ? state : round?.handoff === handoff ? round : null;
}

// Whether the task shows a correction half-way: active and with no handoff.
function isHalfway({ meta, entries }) {
  const last = entries.at(-1);
  return meta.status === "active" && meta.next_handoff_id === "none" && last?.handoff === meta.handoff_id && last.phase === "implementation" && last.verdict === "CHANGES_REQUESTED";
}

/** What a run that wrote nothing tells about the corrections, when they are half-way in the task or left as a block. */
export async function readUnfinished({ setup, run = null }) {
  const text = await readFile(setup.taskFile, "utf8");
  const task = parseTask(text);
  const own = task.meta.status === "blocked" ? readOwnStop(sectionText(text, "Blockers")) : null;
  const profile = run ? await readRunProfile(setup.runProfileFile, run) : null;
  return { handoff: own?.handoff ?? (isHalfway(task) ? task.meta.handoff_id : null), profile };
}

/**
 * The correction that the task shows half-way: its round, with the task and the date for the write
 * that leaves it, and why the limit of this run would not be confirmed for it. `{ left }` when that
 * write is already made, with its kind, `{ changed }` when another hand was in the task meanwhile, `{ lost }` when
 * nothing tells which round it is, or null when there is none.
 */
export async function findHalfway({ setup, round = null, confirmedLimit = null }, host) {
  const text = await readFile(setup.taskFile, "utf8");
  const task = parseTask(text);
  const { problems, meta } = task;
  const halfway = isHalfway(task);
  const state = await readRound(setup, meta.handoff_id, round);
  if (!state) return halfway ? { lost: true } : null;
  const { handoff, run, since, kind } = state;
  if (LEFT.includes(kind) && state.expected === hashOf(text)) return { run, left: kind };
  if (!["recorded", "resumed", ...ENDS].includes(kind) || (!halfway && problems.length === 0)) return null;
  if (![state.from, state.expected].includes(hashOf(text))) {
    // The run tells of its own round by itself. What it keeps for another one may have a commit to tell of.
    return { changed: true, run, gap: state === round ? null : (findGap(state, handoff) ?? tellRefChange(state.project, await readRefState(setup.repository))) };
  }
  const agentsText = await readFile(path.join(setup.repository, "AGENTS.md"), "utf8").catch(() => "");
  const project = readProject(agentsText);
  const unconfirmed = findUnconfirmedLimit(task, readReviewCycles(agentsText), confirmedLimit);
  return { handoff, run, since, text, today: dayOf(host.now()), project: project.stop ? null : project, unconfirmed };
}

/**
 * Leaves a correction that stopped half-way as a block for the human, once its agent has ended. An end
 * that was already saved is the one that is left. When the implementer had answered that it did not
 * finish, that answer is the block, which no run clears. `answer` has its reply, its conversation and
 * the server on which it worked: once that one went down, a reply that was not saved is only told about.
 */
export async function leaveHalfway({ setup, found, stopped: { code, reason }, confirmed, answer = null }, host) {
  const { handoff, run, since, text, today, project } = found;
  // A kept state that is not whole is replaced by the one of this stop, and the human is told. It may have
  // held an answer or an end that nobody confirmed, so no run clears the block that comes in its place.
  const kept = (await placeOfState(setup.stateFile)) === "own" ? await readState(setup.stateFile) : null;
  const now = await readOriginal(setup);
  const gap = kept && findGap(kept, kept.handoff);
  // The state of this stop also replaces the refs that the round is compared with, so a commit is told now.
  const problem = gap || (kept?.handoff === handoff ? tellRefChange(kept.project, now) : null);
  const tell = (...notes) => notes.filter((one) => one && !reason.includes(one)).join(" ") || null;
  if (isSaved(kept, handoff)) return { ...((await complete(setup, kept, host)) ? { left: kept.kind } : { changed: true }), gap: tell(problem) };
  const gone = answer !== null && answer.server !== host.serverId() ? tellUnread(answer) : null;
  const untold = tell(problem, gone);
  const stopped = { code, reason: untold ? `${reason} ${untold}` : reason, confirmed, whole: !gap };
  const said = gone || typeof answer?.reply !== "string" ? null : readAnswer(answer.reply, handoff);
  const kind = said?.refused ? "refused" : confirmed && !gap ? "stopped" : "unconfirmed";
  const after =
    kind === "refused"
      ? blockCorrection(text, { decision: { handoff }, ...said, project, today, stopped })
      : stopCorrection(text, { handoff, ...stopped, today });
  if (now.task !== text) return { changed: true, gap: untold };
  const state = { kind, run, since, project: partsOf(now), partial: true, after };
  return { ...((await write(setup, { handoff, before: text, after, state }, host)) ?? { left: kind }), gap: untold };
}

export const describeConversation = ({ title, threadId }) =>
  `"${title}" (${threadId ? `thread ${threadId}` : "its thread was not seen yet"})`;

/** What the human must know of an agent that T3 Code interrupted: its answer, if any, was not used. */
export const tellUnread = (seen) =>
  `Read its conversation in T3 Code first, ${describeConversation(seen)}: the agent may have answered, even BLOCKED, and the workflow did not use that.`;

// What the implementer answered at the end of a correction, and whether it leaves it unfinished.
function readAnswer(reply, handoff) {
  const summary = readSummary(reply, handoff);
  const refused = !summary.ok || summary.result !== "DONE";
  return { summary, refused, reason: summary.ok ? summary.blocker : `Its summary is not valid. ${summary.reason}` };
}

/** `null` while the server that started the stage is still the same one. */
export function findInterruption(server, host) {
  const now = host.serverId();
  return now === server ? null : { interrupted: now };
}

/**
 * How the agent's run is going: `{ working }`, `{ ended }` with what the agent returned, a stop,
 * or `{ unreadable }` when T3 Code did not answer.
 */
export async function look({ setup, decision, route, instance, profile, mode, label, child, server, startedAt, limit }, host) {
  const interrupted = findInterruption(server, host);
  if (interrupted) return interrupted;
  const { handoff } = decision;
  try {
    const { run, steps } = await host.showRun(setup.command, child);
    const step = steps.find(({ kind, name }) => kind === "agent" && name === label);
    const threadId = step?.threadId ?? null;
    const thread = threadId ? await host.showThread(setup.command, threadId) : null;
    // What the thread shows is told also when its processes cannot be read.
    let unread = null;
    const processes = threadId ? await host.agentProcesses({ host: route.host, threadId }).catch((error) => ((unread = error), [])) : [];
    const seen = { threadId, processes };
    const ended = ENDED.includes(run.status) || run.status === "paused";

    const wrong = thread && findWrongThread(thread, { instance, profile, route, mode });
    const requests = thread?.thread.pendingRequestCount;
    // It comes before everything else, also when the run has ended or is paused.
    if (isCount(requests) && requests > 0) {
      return { ...seen, ...stop("request", `The agent asked for an approval or an answer. The workflow did not answer.${wrong ? ` ${wrong}` : ""}`, { handoff }) };
    }
    if (wrong) return { ...seen, ...stop("mode", wrong, { handoff }) };
    if (thread && !isCount(requests)) return { ...seen, ...stop("unexpected", "T3 Code does not show whether the agent asks for something.", { handoff }) };
    if (unread) throw unread;
    const attempts = step?.attempts;
    if (ended) {
      const result = run.status === "completed" ? run.result : { outcome: "failed", reason: run.detail ?? `The agent's run is ${run.status}.` };
      // A result counts only with the thread that was checked above, and with the number of its tries.
      const isKnown = result?.outcome === "failed" || (result?.outcome === "done" && typeof result.reply === "string" && thread && isCount(attempts) && attempts > 0);
      if (!isKnown) return { ...seen, ...stop("unexpected", "The agent ended, and T3 Code does not show its step, its thread, how many tries it had or its reply, so nothing that it answered was used.", { handoff }) };
      return { ...seen, ended: { ...result, attempts: attempts ?? null } };
    }
    if (attempts > 1) return { ...seen, ...stop("second-try", "The agent's turn died, and T3 Code started it again by itself.", { handoff }) };
    if (host.now() - startedAt > limit) return { ...seen, ...stop("agent-failed", "The agent went past its time limit.", { handoff }) };
    return { ...seen, working: true };
  } catch (error) {
    return { unreadable: String(error?.message ?? error) };
  }
}

const isCount = (value) => Number.isInteger(value) && value >= 0;

function findWrongThread({ thread, messages }, { instance, profile, route, mode }) {
  if (thread.providerInstanceId !== instance) {
    const alias = profile?.alias ? ` (account profile "${profile.alias}")` : "";
    return `The agent's thread has the providerInstanceId "${thread.providerInstanceId}" for ${route.host}; expected "${instance}"${alias}.`;
  }
  const expected = { model: route.model, runtimeMode: mode };
  for (const [field, value] of Object.entries(expected)) {
    if (thread[field] !== value) return `The agent's thread has the ${field} "${thread[field]}"; expected "${value}".`;
  }
  const notice = messages.find(({ role, text }) => role === "system" && text.trimStart().startsWith(NOTICE));
  return notice ? `Auto is not available. T3 Code says: ${notice.text.trim()}` : null;
}

// The parts of the original that a review left different, apart from the one change that is allowed: a
// limit for later reviews.
async function changedByReview(setup, { original, decision, project }) {
  const now = await readOriginal(setup);
  const allowed = isOnlyLaterLimitChange(original.task, now.task, decision.number, project.cycles);
  return changedParts(allowed ? { ...original, task: now.task } : original, now);
}

async function findCopiedTaskProblem(copiedTask, expectedText) {
  const stat = await lstat(copiedTask).catch(() => null);
  if (!stat) return "The copied task file is missing in the reviewer's copy.";
  if (!stat.isFile()) return "The copied task is not a regular file in the reviewer's copy.";
  return (await readFile(copiedTask, "utf8")) === expectedText ? null : "The copied task file changed in the reviewer's copy.";
}

async function validateAndStoreReview({ setup, decided, copy, copiedTask, turned, reply, attempts, parts, keepRefused, store }) {
  const { handoff } = decided.decision;
  const refuse = async (code, reason) => {
    const kept = await keepRefused(handoff, reply);
    const file = typeof kept === "string" ? kept : kept.file;
    return {
      ...stop(code, `${reason} The reply was not used and is kept in ${file}.`, { handoff }),
      ...(typeof kept === "object" && kept.created ? { keptReply: path.basename(file) } : {}),
    };
  };
  const changed = parts.length > 0 ? `The original changed during the review: ${parts.join(", ")}.` : "";
  if (attempts > 1) return refuse("second-try", `The reviewer's turn died, and the reply came from a second try that T3 Code made by itself. ${changed}`.trim());
  if (changed) return refuse("original-changed", changed);
  const files = await changedInCopy(setup.repository, copy, turned);
  if (files.length > 0) return refuse("copy-changed", `Files under review changed in the reviewer's copy: ${files.slice(0, 10).join(", ")}.`);
  const taskProblem = await findCopiedTaskProblem(copiedTask, decided.original.task);
  if (taskProblem) return refuse("copy-changed", taskProblem);
  const checked = checkReply(reply, { handoff, route: decided.project.reviewer });
  if (!checked.ok) return refuse("reply-refused", checked.reason);
  if (!(await store(handoff, reply))) return refuse("state", `Another reply is already stored for ${handoff}.`);
  return { outcome: "stored" };
}

/** The checks that end a review. Only a reply that passes all of them is stored. */
export async function checkReview({ setup, decided, server, copy, copiedTask, turned, reply, attempts }, host) {
  const { handoff } = decided.decision;
  const interrupted = findInterruption(server, host);
  if (interrupted) {
    // This same step stored it, and T3 Code went down before the step ended.
    const stored = (await listReplies(setup.repliesFolder)).find((one) => one.handoff === handoff);
    return stored?.text === reply ? { outcome: "stored" } : interrupted;
  }
  return validateAndStoreReview({
    setup,
    decided,
    copy,
    copiedTask,
    turned,
    reply,
    attempts,
    parts: await changedByReview(setup, decided),
    keepRefused: (id, text) => keepRefusedReply(setup.repliesFolder, id, text),
    store: (id, text) => storeReply(setup.repliesFolder, id, text),
  });
}

// The implementer's round began with the project that was kept with it, also when another run began it.
const findRefChange = ({ original, decision: { action, begun } }, now) => tellRefChange(action === "review" ? original : (begun?.project ?? original), now);

function tellRefChange(before, now) {
  const changed = changedParts(before, now, ["head", "refs"]);
  return changed.length > 0 ? `The round changed ${changed.join(" and ")} of the code repository.` : null;
}

/** The check that a round which failed still gets, also after a crash: no commit and no push that shows in a ref. */
export async function checkRefs({ setup, decided, server }, host) {
  if (findInterruption(server, host)) return { note: "HEAD and the refs were not checked, because T3 Code went down." };
  return { note: findRefChange(decided, await readRefState(setup.repository)) };
}

/** What the kept state tells of the last round of a run, or null when it is not whole or of another run. */
export async function readKept({ setup, run }) {
  const state = await readState(setup.stateFile);
  return findGap(state, state?.handoff) || state.run !== run ? null : { since: state.since, project: state.project };
}

/**
 * The same check after the human cancelled the run, with what its last stage began with. A server that
 * has just started does not know that, and then the kept state tells it.
 */
export async function checkCancelledRefs({ setup, decided, kept }) {
  const now = await readRefState(setup.repository);
  if (decided) return { note: findRefChange(decided, now) };
  return { note: kept ? tellRefChange(kept.project, now) : "HEAD and the refs were not checked, because nothing is left to compare them with." };
}

function findRoundProblem(decided, now) {
  const { handoff } = decided.decision;
  const refs = findRefChange(decided, now);
  if (refs) return stop("refs-changed", refs, { handoff });
  return now.replies === decided.original.replies ? null : stop("state", "The round changed the stored replies.", { handoff });
}

/**
 * The checks that end a correction, and the write of what its implementer answered, which issues the
 * next review or blocks the task. The state holds that write before the task has it.
 */
export async function checkCorrection({ setup, decided, server, reply, run }, host) {
  const { decision, project, original, today } = decided;
  const { handoff, begun } = decision;
  const { summary, refused, reason } = readAnswer(reply, handoff);
  const request = { decision, summary, project, taskPath: setup.taskPath, today };
  const after = refused ? blockCorrection(original.task, { ...request, reason }) : issueReview(original.task, request);
  const end = refused
    ? stop(summary.ok ? "blocked" : "unfinished", `The implementer did not finish the corrections, and the task is blocked. ${reason}`, { handoff })
    : { outcome: "next" };

  const interrupted = findInterruption(server, host);
  if (interrupted) {
    // This same step may have saved the end before T3 Code went down. Then the round has ended, and a
    // write that did not reach the task is made after the checks.
    const state = await readState(setup.stateFile);
    return isSaved(state, handoff) && state.run === run && state.after === after ? end : interrupted;
  }
  const now = await readOriginal(setup);
  const problem = findRoundProblem(decided, now);
  if (problem) return problem;
  if (now.task !== original.task) return taskChanged(handoff);
  const state = { kind: refused ? "refused" : "finished", run, since: begun.since, project: partsOf(now), partial: refused, after };
  return (await write(setup, { handoff, before: original.task, after, state }, host)) ?? end;
}

/** The end of the closing round, in which only the task may change. */
export async function checkClosing({ setup, decided, server }, host) {
  const interrupted = findInterruption(server, host);
  if (interrupted) return interrupted;
  const { decision, original, project } = decided;
  const { handoff } = decision;
  const now = await readOriginal(setup);
  const problem = findRoundProblem(decided, now);
  if (problem) return problem;
  const changed = changedParts(original, now, PROJECT);
  if (changed.length > 0) return stop("unfinished", `The closing round may change only the task, and it changed ${changed.join(", ")}.`, { handoff });
  const closed = checkClosed({ before: original.task, after: now.task, decision, taskPath: setup.taskPath, host: project.implementer.host });
  if (!closed.ok) return stop("unfinished", `The closing round did not end in one of its three ways. ${closed.reason}`, { handoff });
  if (closed.outcome === "blocked") return stop("blocked", `The closing round blocked the task. ${sectionText(now.task, "Blockers")}`, { handoff });
  return { outcome: closed.outcome };
}

/** What the human reads when the run ends well: what was done, the next step and the reviewer's own words. */
export async function readNotice({ setup, decided, outcome, profile = null }) {
  const { approved, number, limit, nextHandoff } = decided.decision;
  const text = await readFile(setup.taskFile, "utf8");
  const title = text.match(/^# (.+)$/m)?.[1].trim() ?? "";
  const reply = (await listReplies(setup.repliesFolder)).find(({ handoff }) => handoff === approved)?.text ?? "";
  const action = sectionText(text, "Next Action") || "The task names no next step.";
  const suggestion = outcome === "completed" ? sectionText(text, "Next Handoff") : "";
  return [
    outcome === "completed"
      ? `Task ${setup.task} is completed: ${title}. ${sectionText(text, "Objective")}`
      : `Task ${setup.task} is approved and has work left, which you start (${nextHandoff}): ${title}.`,
    formatProfileNote(profile),
    `Next step: ${action}`,
    suggestion.split("\n").some(isSuggestion) ? suggestion : "",
    `The reviewer, in the approval of ${approved} (review ${number} of ${limit}): ${reply.split(/^SPARTAN-HANDOFF:/m)[0].trim() || "its reply is not stored here; its entry is in the task."}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

// What an agent's run in T3 Code answered, or null.
const replyOf = ({ status, result }) => (status === "completed" && result?.outcome === "done" && typeof result.reply === "string" ? result.reply : null);

// The thread of the first try of an agent's step. T3 Code 0.1.18 names it after the run, the step and
// the number of the try.
const firstThread = (run, step) => `workflow:${createHash("sha256").update(`${run}/${step}/0`).digest("hex")}`;

// Classifies `t3 thread settle` errors from T3 Code 0.1.18 (`orchestrationV2.dispatch.threadMutation`):
// transient turn-ending refusal ("ending"), explicit background-work or unclassified refusal ("unconfirmed"),
// or known ordinary refusal / command failure ("ordinary", where `findSurvivor` still decides).
export function classifySettleError(error) {
  const stderr = typeof error?.stderr === "string" && error.stderr.trim() !== "" ? error.stderr : null;
  const text = stderr ?? String(error?.message ?? error ?? "");
  if (/\bis still running\.\s*Stop it before settling\b/i.test(text)) return "ending";
  if (/\bbackground\b/i.test(text)) return "unconfirmed";
  if (/\b(is waiting on an approval or question|has a queued message|is archived|is deleted|received another run before settlement)\b/i.test(text)) {
    return "ordinary";
  }
  const hasThreadRefusal = /\b(Thread\s+\S+\s+(?:is|has)|before settling|settling would)\b/i.test(text);
  if (
    !hasThreadRefusal &&
    (error?.killed === true ||
      ["ENOENT", "ETIMEDOUT", "ECONNREFUSED"].includes(error?.code) ||
      error?.name === "SyntaxError" ||
      /\b(exited with code|timed out|ENOENT|ECONNREFUSED|unreachable|not running)\b/i.test(text))
  ) {
    return "ordinary";
  }
  return "unconfirmed";
}
const THREAD_ENDED = ["idle", "interrupted", "completed", "failed", "cancelled", "error"];
const hasEndedTurn = (shown) => Boolean(shown?.thread && THREAD_ENDED.includes(shown.thread.status) && !shown.thread.activeRunId);

function settleRefusedFor(state, { runs = null, handoff = null } = {}) {
  const mark = state?.settleRefused;
  if (!mark || typeof mark !== "object" || typeof mark.reason !== "string" || !mark.reason) return null;
  if (mark.run !== state.run || mark.handoff !== state.handoff) return null;
  if (runs && !runs.includes(mark.run)) return null;
  if (handoff && mark.handoff !== handoff) return null;
  return mark.reason;
}

async function readSettleRefused(setup, filter) {
  if (!setup?.stateFile || (await placeOfState(setup.stateFile)) !== "own") return null;
  const kept = await readState(setup.stateFile);
  return kept && !findGap(kept, kept.handoff) ? settleRefusedFor(kept, filter) : null;
}

async function markSettleRefused(setup, { run = null, handoff = null, reason }, host) {
  if (!setup?.stateFile || !host?.replaceFile || !reason) return;
  if ((await placeOfState(setup.stateFile)) !== "own") return;
  const kept = await readState(setup.stateFile);
  if (!kept || findGap(kept, kept.handoff)) return;
  if ((run && kept.run !== run) || (handoff && kept.handoff !== handoff)) return;
  if (kept.settleRefused?.run === kept.run && kept.settleRefused?.handoff === kept.handoff && kept.settleRefused?.reason === reason) return;
  await host.replaceFile(setup.stateFile, JSON.stringify({ ...kept, settleRefused: { run: kept.run, handoff: kept.handoff, reason } }));
}

/**
 * Whether every agent of the runs in `children` has ended, with its processes. A run that is known and
 * is not there, or that does not show its agent's step, proves nothing. Also the thread and the `reply`
 * of the one agent that `seen` is of. `byHand` tells that T3 Code will never show what is missing of an
 * implementer, so that no new run can confirm its end either. When `settleServer` matches the live
 * server and the host enables `settleOnStop`, each surviving thread of `settleKey` (the interrupted
 * stage) is reserved before calling `settleThread` once after positive evidence that its turn ended,
 * bounded by `deadline`, and termination is still confirmed only by `findSurvivor` (except after an
 * explicit background-work or unclassified refusal).
 */
export async function confirmEnd(
  {
    setup,
    since,
    agent,
    instance = null,
    model = null,
    children,
    seen,
    processesByKey = null,
    folder,
    runs = null,
    stateHandoff = null,
    settleServer = null,
    settleKey = null,
    deadline = null,
    settled = [],
    unconfirmedReason = null,
    liveState = null,
  },
  host,
) {
  const server = host.serverId();
  const canSettle = Boolean(settleServer && settleServer === server && hostDescriptor(agent)?.settleOnStop);
  const tried = new Set([...settled, ...(liveState?.settled ?? [])]);
  let blockedReason = unconfirmedReason ?? liveState?.unconfirmedReason ?? null;
  let known = {};
  const result = (fields) => ({
    server,
    ...known,
    ...(canSettle || tried.size > 0 ? { settled: [...tried] } : {}),
    ...(blockedReason ? { unconfirmedReason: blockedReason } : {}),
    ...fields,
  });
  const recordedFor = (key) => (processesByKey && Object.hasOwn(processesByKey, key) ? processesByKey[key] : key === seen.key ? seen.processes : []);
  const callOptions = () => {
    if (deadline === null) return { expired: false, args: [] };
    const left = deadline - host.now();
    return left > 0 ? { expired: false, args: [{ timeout: left }] } : { expired: true, args: [] };
  };
  const checkSurvivor = (threadId, recorded) =>
    host.findSurvivor({ host: agent, threadId, recorded, since, folders: [folder], ...(deadline === null ? {} : { deadline, now: host.now }) });
  const EXPIRED = "The one-minute wait for the agent to end expired.";
  try {
    const agents = [];
    if (seen.child && !children.some(({ id }) => id === seen.child)) return result({ reason: "T3 Code does not show the run of the agent any more, so nothing proves that it ended." });
    for (const { id, key } of children) {
      const budget = callOptions();
      if (budget.expired) return result({ reason: EXPIRED });
      const { run, steps: all } = await host.showRun(setup.command, id, ...budget.args);
      const steps = all.filter(({ kind }) => kind === "agent");
      agents.push({ id, key, run, steps, byHand: key.includes(" implementer ") });
      if (key === seen.key) {
        const replyingThread = steps.length === 1 ? steps[0].threadId : null;
        const rawReply = replyOf(run);
        let reply = null;
        if (rawReply !== null && instance && model && replyingThread) {
          const replyBudget = callOptions();
          if (replyBudget.expired) return result({ reason: EXPIRED });
          const shown = await host.showThread(setup.command, replyingThread, ...replyBudget.args).catch(() => null);
          if (shown?.thread?.providerInstanceId === instance && shown?.thread?.model === model) reply = rawReply;
        }
        known = { reply, threadId: replyingThread ?? seen.threadId };
      }
    }
    blockedReason ??= await readSettleRefused(setup, { runs, handoff: stateHandoff });
    if (blockedReason) return result({ byHand: true, reason: blockedReason });
    const checks = [];
    for (const { id, key, run, steps, byHand } of agents) {
      if (!ENDED.includes(run.status)) return result({ reason: "T3 Code is still ending the agent's run." });
      if (steps.length === 0) return result({ byHand, reason: "T3 Code does not show the step of the agent, so nothing proves that it ended." });
      for (const { name, threadId, attempts } of steps) {
        // With more than two tries, none, or a count that is not known, some thread would not be looked at.
        if (![1, 2].includes(attempts)) return result({ byHand, reason: "T3 Code does not show how many tries the agent had, or shows none or more than two, so nothing proves that all of them ended." });
        const last = threadId ?? (id === seen.child ? seen.threadId : null);
        // T3 Code shows only the thread of the last try.
        const threads = attempts === 2 ? [last, firstThread(id, name)] : [last];
        if (attempts === 2 && (!last || last === threads[1])) return result({ byHand, reason: "The agent had two tries, and T3 Code does not show the thread of the second one, so nothing proves that it ended." });
        checks.push({ key, threads, recorded: recordedFor(key) });
      }
    }
    const surviving = [];
    for (const { key, threads, recorded } of checks) {
      for (const thread of threads) {
        if (callOptions().expired) return result({ reason: EXPIRED });
        const reason = await checkSurvivor(thread, recorded);
        if (reason) surviving.push({ key, thread, recorded, reason });
      }
    }
    if (surviving.length === 0) return callOptions().expired ? result({ reason: EXPIRED }) : result({ ended: true });
    const settleTargets = canSettle ? surviving.filter(({ key }) => !settleKey || key === settleKey) : [];
    if (settleTargets.length === 0) return result({ reason: surviving[0].reason });
    let settledAny = false;
    let pendingTurnReason = null;
    for (const { thread } of settleTargets) {
      if (!thread || tried.has(thread)) continue;
      const showBudget = callOptions();
      if (showBudget.expired) return result({ reason: EXPIRED });
      const shown = await host.showThread(setup.command, thread, ...showBudget.args).catch(() => null);
      if (!hasEndedTurn(shown)) {
        pendingTurnReason ??= "T3 Code has not confirmed that the agent's turn ended.";
        continue;
      }
      const settleBudget = callOptions();
      if (settleBudget.expired) return result({ reason: EXPIRED });
      tried.add(thread);
      if (liveState && !liveState.settled.includes(thread)) liveState.settled.push(thread);
      try {
        const reply = await host.settleThread(setup.command, thread, ...settleBudget.args);
        if (reply?.settled === true) settledAny = true;
      } catch (error) {
        const kind = classifySettleError(error);
        if (kind === "ending") {
          tried.delete(thread);
          if (liveState) {
            const index = liveState.settled.indexOf(thread);
            if (index !== -1) liveState.settled.splice(index, 1);
          }
          pendingTurnReason ??= "T3 Code is still ending the agent's turn.";
          continue;
        }
        if (kind === "unconfirmed") {
          blockedReason ??= `T3 Code refused to settle the agent's thread: ${error?.message ?? error}`;
          if (liveState) liveState.unconfirmedReason ??= blockedReason;
          await markSettleRefused(setup, { run: runs?.[0] ?? null, handoff: stateHandoff, reason: blockedReason }, host);
        }
      }
    }
    if (blockedReason) return result({ byHand: true, reason: blockedReason });
    if (settledAny && !callOptions().expired) {
      for (const { thread, recorded } of surviving) {
        if (callOptions().expired) return result({ reason: EXPIRED });
        const reason = await checkSurvivor(thread, recorded);
        if (reason) return result({ reason });
      }
      return callOptions().expired ? result({ reason: EXPIRED }) : result({ ended: true });
    }
    return result({ reason: pendingTurnReason ?? surviving[0].reason });
  } catch (error) {
    return result({ reason: `The end could not be checked: ${error?.message ?? error}` });
  }
}

// --- Plan review workflow steps (no kept state file, no persisted profile record) ---

/** Resolves `AGENTS.md` and the machine registry once at entry for `spartan-plan-review`. */
export async function selectPlanProfile({ setup, server }, host) {
  const interrupted = findInterruption(server, host);
  if (interrupted) return interrupted;
  const resolved = await resolveProjectProfile(setup, "plan", host);
  return resolved.stop ? resolved : { ...resolved, server };
}

const readPlanOriginal = (setup, ignoreReplies = []) =>
  readOriginal({ repository: setup.repository, taskFile: setup.taskFile, repliesFolder: setup.planRepliesFolder, ignoreReplies });

/** Decides the next step of a plan review run. Stops with `{ interrupted }` if T3 Code restarted. */
export async function decideNextPlan({ setup, confirmedLimit, startLimits, selection, server }, host) {
  const interrupted = findInterruption(server, host);
  if (interrupted) return interrupted;
  const original = await readPlanOriginal(setup);
  const decision = decidePlan({
    text: original.task,
    taskPath: setup.taskPath,
    replies: await listPlanReplies(setup.planRepliesFolder),
    project: selection.project,
    confirmedLimit,
    startLimits,
  });
  if (decision.stop) return decision;
  return {
    decision,
    project: selection.project,
    original,
    limits: limitRecords(original.task, "plan"),
    server,
    today: dayOf(host.now()),
  };
}

/** Checks a plan reviewer's reply strictly against the original and the copy, and stores it with the reviewed task hash and effective limit. */
export async function checkPlanReview({ setup, decided, server, copy, copiedTask, turned, reply, attempts }, host) {
  const interrupted = findInterruption(server, host);
  if (interrupted) return interrupted;
  const taskHash = hashOf(decided.original.task).slice(0, 12);
  return validateAndStoreReview({
    setup,
    decided,
    copy,
    copiedTask,
    turned,
    reply,
    attempts,
    parts: changedParts(decided.original, await readPlanOriginal(setup)),
    keepRefused: (id, text) => keepRefusedPlanReply(setup.planRepliesFolder, id, text),
    store: (id, text) => storePlanReply(setup.planRepliesFolder, id, taskHash, decided.decision.limit, text),
  });
}

/** Applies a terminal plan outcome (`approve`, `arbitrate`, `limit`, or `block`) in one atomic write. */
export async function applyPlanOutcome({ setup, decided, server }, host) {
  const interrupted = findInterruption(server, host);
  if (interrupted) return interrupted;
  const { decision, project, original, today } = decided;
  const { action, handoff, nextHandoff, number, limit, reply } = decision;
  const now = await readPlanOriginal(setup);
  if (now.task !== original.task) return taskChanged(handoff);
  const changed = changedParts(original, now);
  if (changed.length > 0) return stop("original-changed", `The original changed before the plan review was recorded: ${changed.join(", ")}.`, { handoff });

  let after;
  if (action === "approve") after = recordPlanApproval(original.task, { decision, reply, project, taskPath: setup.taskPath, today });
  else if (action === "arbitrate") after = recordPlanArbitration(original.task, { decision, reply, project, taskPath: setup.taskPath, today });
  else after = recordPlanBlock(original.task, { decision, reply, project, today, kind: action });

  const broken = findBroken(after, handoff);
  if (broken) return broken;
  if (!(await host.replaceFile(setup.taskFile, after, original.task))) return taskChanged(handoff);

  if (action === "approve") return { outcome: "approved" };
  if (action === "block") return stop("blocked", "The plan reviewer returned BLOCKED. It is recorded and not counted.", { handoff });
  if (action === "arbitrate") {
    return stop(
      "limit-reached",
      `Plan review ${number} of ${limit} requested changes. It is recorded, and the arbiter handoff ${nextHandoff} is issued for ${project.arbiter.host}.`,
      { handoff, arbiter: true },
    );
  }
  return stop(
    "limit-reached",
    `Plan review ${number} of ${limit} requested changes, it is recorded, and no other plan review fits. The task is blocked for the human.`,
    { handoff },
  );
}

/** Validates and adopts a planner correction (or records a valid planner BLOCKED) in one atomic write. */
export async function checkPlanCorrection({ setup, decided, server, copy, copiedTask, turned, reply, attempts }, host) {
  const interrupted = findInterruption(server, host);
  if (interrupted) return interrupted;
  const { decision, project, original, today } = decided;
  const { handoff } = decision;

  // Adoption rule 1 applies before second-try, DONE and BLOCKED: original and copy reviewed files must be unchanged.
  const now = await readPlanOriginal(setup);
  const changed = changedParts(original, now);
  const changedNote = changed.length > 0 ? `The original changed during the plan correction: ${changed.join(", ")}.` : "";
  if (attempts > 1) {
    return stop("second-try", `The planner's turn died, and T3 Code made a second try by itself. ${changedNote}`.trim(), { handoff });
  }
  if (changedNote) return stop("original-changed", changedNote, { handoff });
  const files = await changedInCopy(setup.repository, copy, turned);
  if (files.length > 0) return stop("copy-changed", `Files under review changed in the planner's copy: ${files.slice(0, 10).join(", ")}.`, { handoff });

  const summary = readSummary(reply, handoff);
  if (!summary.ok) return stop("unfinished", `The planner's summary is not valid. ${summary.reason}`, { handoff });

  if (summary.result === "BLOCKED") {
    const after = recordPlanBlock(original.task, { decision, reply: decision.reply, project, today, kind: "planner", summary });
    const broken = findBroken(after, handoff);
    if (broken) return broken;
    if (!(await host.replaceFile(setup.taskFile, after, original.task))) return taskChanged(handoff);
    return stop("blocked", `The planner did not finish the plan corrections, and the task is blocked. ${summary.blocker}`, { handoff });
  }

  // Adoption rule 2: the copied task is a regular file, and splicing its four sections into the original equals the copy.
  const stat = await lstat(copiedTask).catch(() => null);
  if (!stat) return stop("unfinished", "The copied task file is missing.", { handoff });
  if (!stat.isFile()) return stop("unfinished", "The copied task is not a regular file.", { handoff });
  const copiedText = await readFile(copiedTask, "utf8");
  // Adoption rules 2 and 3.
  const edited = checkPlanEdits(original.task, copiedText);
  if (!edited.ok) return stop("unfinished", edited.reason, { handoff });

  const after = recordPlanCorrection(copiedText, { decision, reply: decision.reply, summary, project, taskPath: setup.taskPath, today });
  // Adoption rule 4: `decidePlan` verifies parse problems, limit conflicts, handoff checks and next review eligibility.
  const entry = decidePlan({
    text: after,
    taskPath: setup.taskPath,
    replies: [{ handoff, taskHash: hashOf(original.task).slice(0, 12), limit: decision.limit, text: decision.reply }],
    project,
    confirmedLimit: null,
    startLimits: limitRecords(after, "plan"),
  });
  if (entry.stop || entry.action !== "review") {
    return stop("unfinished", `The plan correction was not adopted because the resulting task would not be valid. ${entry.stop?.reason ?? "The resulting task does not pass entry checks."}`, { handoff });
  }

  if (!(await host.replaceFile(setup.taskFile, after, original.task))) return taskChanged(handoff);
  return { outcome: "next" };
}

/** What the human reads when `spartan-plan-review` approves a plan. */
export async function readPlanNotice({ setup, decided, server, profile = null }, host) {
  const interrupted = findInterruption(server, host);
  if (interrupted) return interrupted;
  const { handoff, nextHandoff, number, limit, reply } = decided.decision;
  const text = await readFile(setup.taskFile, "utf8");
  const title = text.match(/^# (.+)$/m)?.[1].trim() ?? "";
  const action = sectionText(text, "Next Action") || "The task names no next step.";
  return [
    `Task ${setup.task} plan is approved (${nextHandoff} ready for ${decided.project.implementer.host}): ${title}. ${sectionText(text, "Objective")}`,
    formatProfileNote(profile),
    `Next step: ${action}`,
    `The reviewer, in the approval of ${handoff} (plan review ${number} of ${limit}): ${reply.split(/^SPARTAN-HANDOFF:/m)[0].trim()}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

export const PLAN_UNCOMPARED = "The original repository, task and stored replies could not be compared with before the stage; look at the task and at the old conversation.";

/**
 * Single comparison with the original snapshot used by every unsuccessful exit of a plan stage
 * (stop, interruption and cancellation). Never claims unchanged or unsaved without checking.
 */
export async function inspectPlanExit({ setup, original = null, handoff = null, stageKind = null, ignoreReplies = [] }) {
  const result = (fields) => ({ compared: true, changed: [], unchanged: false, hasReply: false, ...fields });
  const now = setup && original ? await readPlanOriginal(setup, ignoreReplies).catch(() => null) : null;
  if (!now) return result({ compared: false, note: PLAN_UNCOMPARED });
  const changed = changedParts(original, now);
  const replies = handoff ? await listPlanReplies(setup.planRepliesFolder).catch(() => []) : [];
  const hasReply = Boolean(handoff && replies.some((one) => !one.invalidName && one.handoff === handoff));
  if (changed.length === 0) {
    return result({
      unchanged: true,
      hasReply,
      note: `The original repository, task and stored replies are unchanged${stageKind === "review" && !hasReply ? ", and no reply was stored" : ""}.`,
    });
  }
  if (stageKind === "review" && hasReply && changedParts(original, now, [...PROJECT, "task"]).length === 0) {
    return result({ changed, hasReply, note: `A reply for ${handoff} is already stored on disk; the original repository and task are unchanged.` });
  }
  if ((stageKind === "correct" || stageKind === "outcome") && handoff && changedParts(original, now, [...PROJECT, "replies"]).length === 0) {
    const { problems, meta, entries } = parseTask(now.task);
    if (problems.length === 0 && meta.handoff_id === handoff && entries.some((entry) => entry.handoff === handoff)) {
      const detail =
        meta.task_type === "implementation"
          ? "The task file was already moved to implementation"
          : meta.status === "blocked"
            ? "The task file was already updated and is blocked"
            : `The task file already records ${handoff} (next handoff ${meta.next_handoff_id})`;
      return result({ changed, hasReply, note: `${detail}; look at the task and at the old conversation.` });
    }
  }
  return result({ changed, hasReply, note: `The original changed: ${changed.join(", ")}. Look at the task and at the old conversation.` });
}
