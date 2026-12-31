// The work of the workflow's own steps. Each function runs inside one step and returns plain data:
// `{ stop }` ends the run, and `{ interrupted }` means that T3 Code went down during the stage.

import { lstat, mkdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";

import { createProfileRecord, formatProfileNote, readProfileRecord, replaceProfileRecord, resolveProfile, verifyProfileRecord } from "./account-profiles.mjs";
import { changedInCopy, changedParts, checkCopyFolder, copiedTaskFile, findCopyProblem, findNestedRepository, git, gitSetting, listUncommitted, makeCopy, PROJECT, projectHashFromCommonDir, readOriginal, realFolder } from "./checkout.mjs";
import { checkReply, keepRefusedPlanReply, keepRefusedReply, listPlanReplies, listReplies, namesIn, readSummary, storePlanReply, storeReply } from "./replies.mjs";
import { checkClosed, decide, decidePlan, limitRecords, readProject } from "./rules.mjs";
import { REASON_LENGTH, stop } from "./stops.mjs";
import { awaitsImplementation, isHandoffId, isOnlyLaterLimitChange, isSuggestion, nextHandoffId, parseTask, sectionText } from "./task-file.mjs";
import { hashOf } from "./task-store.mjs";
import { blockCorrection, checkPlanEdits, issueReview, recordPlanApproval, recordPlanArbitration, recordPlanBlock, recordPlanCorrection, recordReview } from "./task-text.mjs";

const TASKS = "spartan/tasks";
const NOTICE = "Asking about each action:";
const ENDED = ["completed", "stopped", "skipped", "cancelled"];

/**
 * Whether T3 Code leaves an interrupted agent alone after a restart: `{ off }`, a stop, or only a
 * reason to look again, when the server has just started. `first` is the server of the run's first look.
 */
export async function checkRestartSetting(host, first = null) {
  const server = host.serverId();
  if (first !== null && server !== first) return { interrupted: server };
  const { on, where, unreadable, early } = await host.restartSetting();
  if (on === false) return { server, off: true };
  if (early) return { server, reason: unreadable };
  return on ? restartStop(`"Continue threads after restarts" is on in T3 Code, ${where}.`) : unreadRestartSetting(unreadable);
}

export const unreadRestartSetting = (reason) => restartStop(`"Continue threads after restarts" cannot be read safely. ${reason}`);

function restartStop(problem) {
  const why = "With it on, T3 Code resumes an agent by itself after a crash, while this workflow stops, and two agents could change the same files.";
  return stop("settings", `${problem} ${why} Turn it off in Settings, Maintenance, for all projects and for each one.`);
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
    profileFile: path.join(opsRoot, ".spartan-t3code", `${task}-account-profile.json`),
    copy,
    command,
    pool: `spartan ${hash}`,
  };
}

// The checkout, the task and the stored replies as they are now. The implementation side has the replies of the
// plan too, which its agents may not change either. It is compared only with one of the same phase.
const readNow = async (setup, phase = "implementation", ignoreReplies = []) => {
  const { repository, taskFile, repliesFolder, planRepliesFolder } = setup;
  const folders = phase === "plan" ? { repliesFolder: planRepliesFolder } : { repliesFolder, planRepliesFolder };
  return { phase, ...(await readOriginal({ repository, taskFile, ...folders, ignoreReplies })) };
};

// `AGENTS.md` and the machine registry. A run reads them once, so all that it selects comes from the same two texts.
async function readConfiguration({ repository }, host) {
  let agentsText;
  try {
    agentsText = await readFile(path.join(repository, "AGENTS.md"), "utf8");
  } catch (error) {
    return stop("route", `\`AGENTS.md\` cannot be read (${error.code ?? "read error"}).`);
  }
  return { agentsText, registryResult: await host.accountProfiles() };
}

function resolveProjectProfile({ agentsText, registryResult }, phase) {
  const project = readProject(agentsText, phase);
  if (project.stop) return project;
  const routes = [project.reviewer, phase === "plan" ? project.planner : project.implementer];
  const resolved = resolveProfile({ tableProfile: project.accountProfile, registryResult, routes });
  if (!resolved.ok) return stop(resolved.code, resolved.reason);
  return { project, profile: resolved.profile, instances: resolved.instances, bindings: resolved.bindings };
}

/**
 * Resolves `AGENTS.md` and the machine registry once, when an implementation review run starts, and
 * compares them with the task's record as `Mid-task changes allowed` says. `record` tells what the first
 * action does with that record: nothing when it is the `same`, or writes it when it is `missing` or `other`.
 */
export async function selectProfile({ setup, server }, host) {
  const interrupted = findInterruption(server, host);
  if (interrupted) return interrupted;
  const configuration = await readConfiguration(setup, host);
  return configuration.stop ? configuration : selectImplementation(setup, configuration);
}

async function selectImplementation(setup, configuration) {
  const resolved = resolveProjectProfile(configuration, "implementation");
  return resolved.stop ? resolved : compareRecord(setup, resolved);
}

// The selection with its `record`, from the task's account profile record as it is on disk now, or a stop.
async function compareRecord(setup, selection, handoff = null) {
  const { project, profile, bindings } = selection;
  const refuse = (reason) => stop("account-profile-changed", reason, { handoff });
  if (project.changes === "hosts and account profile") return { ...selection, record: "other" };

  const stored = await readProfileRecord(setup.profileFile);
  if (stored.status === "invalid") return refuse(stored.reason);
  if (stored.status === "missing") {
    if ((await namesIn(setup.repliesFolder)).length === 0) return { ...selection, record: "missing" };
    return refuse("The task's account profile record is missing, while replies are already stored for this task.");
  }
  const verified = verifyProfileRecord(stored.record, { taskPath: setup.taskPath, ...profile, bindings, changes: project.changes });
  return verified.ok ? { ...selection, record: verified.same ? "same" : "other" } : refuse(verified.reason);
}

/**
 * Decides the next step of an implementation review run. `recorded` is the handoff whose review this run
 * recorded last. The first action of the run also writes the record of what it started with. `issued` is
 * the handoff of the first review, only right after the implementation of the same run: no reply can be its review yet.
 */
export async function decideNext({ setup, server, confirmedLimit, startLimits, selection, recorded = null, issued = null }, host) {
  const interrupted = findInterruption(server, host);
  if (interrupted) return interrupted;
  const original = await readNow(setup);
  // One listing for the early reply and for the decision. It comes after the picture of the original, so a reply
  // that is in the picture is in it too, and a later one shows as a change of the original.
  const replies = await listReplies(setup.repliesFolder);
  // It comes before every other stop, after which a new run would record that reply.
  const early = issued ? findEarlyReplies(setup, replies, issued, "The first implementation has just ended, and no reviewer has seen it", " The new run after that is one of `spartan-implementation-review`.") : null;
  if (early) return early;
  const decision = decide({
    text: original.task,
    taskPath: setup.taskPath,
    replies,
    project: selection.project,
    confirmedLimit,
    startLimits,
    recorded,
  });
  if (decision.stop) return decision;

  const failed = startLimits === null ? await keepProfile(setup, selection, decision.handoff, host) : null;
  return failed ?? { decision, project: selection.project, original, limits: limitRecords(original.task), today: dayOf(host.now()) };
}

// Makes the task's account profile record say what this run uses. Returns null, or the stop of a record that was not written.
async function keepProfile(setup, { record: state, profile, bindings }, handoff, host) {
  if (state === "same") return null;
  const binding = { taskPath: setup.taskPath, alias: profile.alias, bindings };
  const written = state === "missing" ? await createProfileRecord(setup.profileFile, binding) : await replaceProfileRecord(setup.profileFile, binding, host);
  return written ? null : stop("account-profile-changed", "Another run wrote the task's account profile record, with other bindings.", { handoff });
}

// The local date, as the frontmatter has it.
function dayOf(time) {
  const date = new Date(time);
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((part) => String(part).padStart(2, "0")).join("-");
}

const taskChanged = (handoff) =>
  stop("task-changed", "The task file was changed by another hand, and the workflow wrote nothing in it.", { handoff });

// One write of the task, only over the text that was read. What it writes must itself be a task that the
// workflow can read. Returns null, or the stop of a write that was not made.
async function writeTask(setup, { handoff, before, after }, host) {
  const { problems } = parseTask(after);
  if (problems.length > 0) return stop("unexpected", `The task was not written, because the result would not be whole. ${problems.join(" ")}`, { handoff });
  return (await host.replaceFile(setup.taskFile, after, before)) ? null : taskChanged(handoff);
}

// Why a stored reply is not recorded now, or null: nothing may have changed since the run decided it.
function findChangeBeforeRecord({ original, decision: { handoff } }, now, name) {
  if (now.task !== original.task) return taskChanged(handoff);
  const changed = changedParts(original, now);
  return changed.length > 0 ? stop("original-changed", `The original changed before the ${name} was recorded: ${changed.join(", ")}.`, { handoff }) : null;
}

/** Records a stored reply in one write, with what follows from it. */
export async function record({ setup, decided, server }, host) {
  const interrupted = findInterruption(server, host);
  if (interrupted) return interrupted;
  const { decision, project, original, today } = decided;
  const { handoff, then, number, limit, reply } = decision;
  const after = recordReview(original.task, { decision, reply, project, taskPath: setup.taskPath, today });
  const failed = findChangeBeforeRecord(decided, await readNow(setup), "review") ?? (await writeTask(setup, { handoff, before: original.task, after }, host));
  if (failed) return failed;
  if (then === "blocked") return stop("blocked", "The reviewer returned BLOCKED. It is recorded and not counted.", { handoff });
  if (then === "limit") {
    return stop("limit-reached", `Review ${number} of ${limit} requested changes, it is recorded, and no other review fits. The workflow starts no arbiter. You can ask the one bound in \`arbiter.implementation\` for a ruling, as the next step says.`, { handoff });
  }
  return { outcome: "recorded" };
}

export const describeConversation = ({ title, threadId }) =>
  `"${title}" (${threadId ? `thread ${threadId}` : "its thread was not seen yet"})`;

const threadOfRun = async (command, id, host) => (await host.showRun(command, id)).steps.find(({ kind }) => kind === "agent")?.threadId ?? null;

/** The thread of a stage's agent, from what the run saw or from the agent's own run. Null when neither shows it. */
export async function findThread(command, { key, child, threadId }, children, host) {
  const id = child ?? children?.find((one) => one.key === key)?.id;
  return threadId ?? (id ? await threadOfRun(command, id, host).catch(() => null) : null);
}

/**
 * The last agent of a run that is no longer in memory, for the notice of a cancelled one. `children` are the
 * runs of its agents, the newest first, as T3 Code lists them, or null. What cannot be known is said.
 */
export async function describeLastAgent({ id, repository, children }, host) {
  if (!children) return "The stage of the run and its conversation are not known: T3 Code did not list the agents that it had started.";
  if (children.length === 0) return "T3 Code lists no agent that this run started, so there is no conversation of it.";
  const [last] = children;
  const agent = `The stage of the run is not known any more. The last agent that it started was "${last.key.slice(id.length + 1)}"`;
  try {
    const command = (await gitSetting(repository, "spartan.t3Command")) ?? "t3";
    const threadId = await threadOfRun(command, last.id, host);
    if (!threadId) return `${agent}, and T3 Code shows no conversation of it.`;
    const title = await host.showThread(command, threadId).then(({ thread }) => thread.title, () => null);
    return `${agent}. Read its conversation in T3 Code, ${title ? describeConversation({ title, threadId }) : `thread ${threadId}, whose title could not be read`}.`;
  } catch {
    return `${agent}, and its conversation could not be read. Look for it in T3 Code, in the agent's run ${last.id}.`;
  }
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
    const seen = { threadId };
    const ended = ENDED.includes(run.status) || run.status === "paused";

    const wrong = thread && findWrongThread(thread, { instance, profile, route, mode });
    const requests = thread?.thread.pendingRequestCount;
    // It comes before everything else, also when the run has ended or is paused.
    if (isCount(requests) && requests > 0) {
      return { ...seen, ...stop("request", `The agent asked for an approval or an answer. The workflow did not answer.${wrong ? ` ${wrong}` : ""}`, { handoff }) };
    }
    if (wrong) return { ...seen, ...stop("mode", wrong, { handoff }) };
    if (thread && !isCount(requests)) return { ...seen, ...stop("unexpected", "T3 Code does not show whether the agent asks for something.", { handoff }) };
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
  const now = await readNow(setup);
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
    const { file, created } = await keepRefused(handoff, reply);
    return { ...stop(code, `${reason} The reply was not used and is kept in ${file}.`, { handoff }), ...(created ? { keptReply: path.basename(file) } : {}) };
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
  const interrupted = findInterruption(server, host);
  if (interrupted) return interrupted;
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

// What no round of an implementer may do, or be: a second try, a commit, a push that shows in a ref, or another reply.
function findRoundProblem({ decision: { handoff }, original }, now, attempts) {
  if (attempts > 1) return stop("second-try", "The implementer's turn died, and T3 Code made a second try by itself.", { handoff });
  const refs = changedParts(original, now, ["head", "refs"]);
  if (refs.length > 0) return stop("refs-changed", `The round changed ${refs.join(" and ")} of the code repository.`, { handoff });
  return now.replies === original.replies ? null : stop("state", "The round changed the stored replies.", { handoff });
}

/**
 * The checks that end the first implementation or a correction, and the write of what its implementer
 * answered, which issues the next review or blocks the task.
 */
export async function checkCorrection({ setup, decided, server, reply, attempts }, host) {
  const interrupted = findInterruption(server, host);
  if (interrupted) return interrupted;
  const { decision, project, original, today } = decided;
  const { handoff } = decision;
  const now = await readNow(setup);
  const problem = findRoundProblem(decided, now, attempts);
  if (problem) return problem;
  if (now.task !== original.task) return taskChanged(handoff);

  const summary = readSummary(reply, handoff);
  const request = { decision, summary, project, taskPath: setup.taskPath, today };
  if (summary.ok && summary.result === "DONE") {
    return (await writeTask(setup, { handoff, before: original.task, after: issueReview(original.task, request) }, host)) ?? { outcome: "next" };
  }
  const reason = summary.ok ? summary.blocker : `Its summary is not valid. ${summary.reason}`;
  const round = decision.action === "implement" ? "implementation" : "corrections";
  return (
    (await writeTask(setup, { handoff, before: original.task, after: blockCorrection(original.task, { ...request, reason }) }, host)) ??
    stop(summary.ok ? "blocked" : "unfinished", `The implementer did not finish the ${round}, and the task is blocked. ${reason}`, { handoff, at: "blocked" })
  );
}

/** The end of the closing round, in which only the task may change. */
export async function checkClosing({ setup, decided, server, attempts }, host) {
  const interrupted = findInterruption(server, host);
  if (interrupted) return interrupted;
  const { decision, original, project } = decided;
  const { handoff } = decision;
  const now = await readNow(setup);
  const problem = findRoundProblem(decided, now, attempts);
  if (problem) return problem;
  const changed = changedParts(original, now, PROJECT);
  if (changed.length > 0) return stop("unfinished", `The closing round may change only the task, and it changed ${changed.join(", ")}.`, { handoff });
  const closed = checkClosed({ before: original.task, after: now.task, decision, taskPath: setup.taskPath, host: project.implementer.host });
  if (!closed.ok) return stop("unfinished", `The closing round did not end in one of its three ways. ${closed.reason}`, { handoff });
  if (closed.outcome === "blocked") return stop("blocked", `The closing round blocked the task. ${sectionText(now.task, "Blockers")}`, { handoff });
  return { outcome: closed.outcome };
}

/** What the human reads when the run ends well: what was done, the next step and the reviewer's own words. */
export async function readNotice({ setup, decided, server, outcome, profile = null }, host) {
  const interrupted = findInterruption(server, host);
  if (interrupted) return interrupted;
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

// --- Plan review workflow steps (no account profile record) ---

/**
 * Resolves `AGENTS.md` and the machine registry once at entry for `spartan-plan-review`. With
 * `Implementation start: automatic`, `implementation` is what an implementation review run selects.
 */
export async function selectPlanProfile({ setup, server }, host) {
  const interrupted = findInterruption(server, host);
  if (interrupted) return interrupted;
  const configuration = await readConfiguration(setup, host);
  if (configuration.stop) return configuration;
  const plan = resolveProjectProfile(configuration, "plan");
  if (plan.stop || plan.project.start !== "automatic") return plan;
  const implementation = await selectImplementation(setup, configuration);
  return implementation.stop ? implementation : { ...plan, implementation };
}

// The stop of a checkout whose own changes the implementation reviewer would take for a part of the implementation, or null.
async function findUncommitted({ repository }, handoff) {
  const names = await listUncommitted(repository);
  if (names.length === 0) return null;
  const count = names.length === 1 ? "1 change that is" : `${names.length} changes that are`;
  const tell = (listed) => {
    if (listed.length === 0) return `The code repository has ${count} not committed. No path is short enough to be named here: \`git status\` lists them.`;
    const left = names.length - listed.length;
    return `The code repository has ${count} not committed: ${listed.map((name) => `\`${name}\``).join(", ")}${left > 0 ? `, and ${left} more` : ""}.`;
  };
  // Up to ten, each one whole. A longer reason would be cut, and the count at its end with it.
  const listed = [];
  for (const name of names) {
    if (listed.length < 10 && tell([...listed, name]).length <= REASON_LENGTH) listed.push(name);
  }
  return stop("uncommitted", tell(listed), { handoff });
}

// The stop of a reply that was stored before the first review of the implementation could begin, or null. That
// review would be skipped for it. The replies stay where they are, for a person to look at.
function findEarlyReplies({ repliesFolder }, replies, handoff, when, then = "") {
  const early = replies.map((reply) => reply.handoff);
  if (early.length === 0) return null;
  const listed = `${early.slice(0, 10).join(", ")}${early.length > 10 ? ` and ${early.length - 10} more` : ""}`;
  return stop("state", `${when}, and implementation replies are already stored in ${repliesFolder}: ${listed}. One of them could take the place of the first review, so the run did not go on. Look at them, and move them out of that folder.${then}`, { handoff });
}

// What keeps the first implementer of an automatic run from starting, looked at before the first agent and right before it.
const findObstacle = async (setup, handoff) =>
  (await findUncommitted(setup, handoff)) ?? findEarlyReplies(setup, await listReplies(setup.repliesFolder), handoff, "The first implementation is not made");

/** Decides the next step of a plan review run. An automatic one goes on only when nothing is in the way of its first implementer. */
export async function decideNextPlan({ setup, confirmedLimit, startLimits, selection, server }, host) {
  const interrupted = findInterruption(server, host);
  if (interrupted) return interrupted;
  const original = await readNow(setup, "plan");
  const decision = decidePlan({
    text: original.task,
    taskPath: setup.taskPath,
    replies: await listPlanReplies(setup.planRepliesFolder),
    project: selection.project,
    confirmedLimit,
    startLimits,
  });
  if (decision.stop) return decision;
  const obstacle = startLimits === null && selection.implementation ? await findObstacle(setup, decision.handoff) : null;
  if (obstacle) return obstacle;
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
    parts: changedParts(decided.original, await readNow(setup, "plan")),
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
  const changed = findChangeBeforeRecord(decided, await readNow(setup, "plan"), "plan review");
  if (changed) return changed;

  let after;
  if (action === "approve") after = recordPlanApproval(original.task, { decision, reply, project, taskPath: setup.taskPath, today });
  else if (action === "arbitrate") after = recordPlanArbitration(original.task, { decision, reply, project, taskPath: setup.taskPath, today });
  else after = recordPlanBlock(original.task, { decision, reply, project, today, kind: action });

  const failed = await writeTask(setup, { handoff, before: original.task, after }, host);
  if (failed) return failed;

  if (action === "approve") return { outcome: "approved", task: after };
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

/**
 * What comes right before the first implementer of an automatic run: `task` is the text that its approval
 * wrote. It compares the account profile record again, because the plan review took its time, writes it when
 * it is missing or differs, and gives what the stage works from.
 */
export async function beginImplementation({ setup, server, selection, handoff, task }, host) {
  const interrupted = findInterruption(server, host);
  if (interrupted) return interrupted;
  const original = await readNow(setup);
  if (original.task !== task) return taskChanged(handoff);
  const obstacle = await findObstacle(setup, handoff);
  if (obstacle) return obstacle;
  const compared = await compareRecord(setup, selection, handoff);
  if (compared.stop) return compared;
  const failed = await keepProfile(setup, compared, handoff, host);
  return failed ?? { decision: { action: "implement", handoff, nextHandoff: nextHandoffId(handoff) }, project: selection.project, original, today: dayOf(host.now()) };
}

/** Validates and adopts a planner correction (or records a valid planner BLOCKED) in one atomic write. */
export async function checkPlanCorrection({ setup, decided, server, copy, copiedTask, turned, reply, attempts }, host) {
  const interrupted = findInterruption(server, host);
  if (interrupted) return interrupted;
  const { decision, project, original, today } = decided;
  const { handoff } = decision;

  // Adoption rule 1 applies before second-try, DONE and BLOCKED: original and copy reviewed files must be unchanged.
  const now = await readNow(setup, "plan");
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
    const failed = await writeTask(setup, { handoff, before: original.task, after }, host);
    return failed ?? stop("blocked", `The planner did not finish the plan corrections, and the task is blocked. ${summary.blocker}`, { handoff });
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

  return (await writeTask(setup, { handoff, before: original.task, after }, host)) ?? { outcome: "next" };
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

export const UNCOMPARED = "The original repository, task and stored replies could not be compared with before the stage; look at the task and at the old conversation.";

const LOOK = "look at the task and at the old conversation.";

/**
 * What is on disk against what was there before the stage, for every unsuccessful exit of both workflows:
 * a stop, an interruption and a cancellation. It never claims what it did not check. `at` names what
 * the task waits for when a write of the workflow reached it, and is null otherwise. An approval of the
 * plan tells it only in a run that is `automatic`, which goes on to the implementation.
 */
export async function inspectExit({ setup, original = null, handoff = null, stageKind = null, automatic = false, ignoreReplies = [] }) {
  const result = (fields) => ({ changed: [], unchanged: false, at: null, ...fields });
  const phase = original?.phase;
  const now = setup && original ? await readNow(setup, phase, ignoreReplies).catch(() => null) : null;
  if (!now) return result({ note: UNCOMPARED });
  const changed = changedParts(original, now);
  const replies = !handoff ? [] : await (phase === "plan" ? listPlanReplies(setup.planRepliesFolder) : listReplies(setup.repliesFolder)).catch(() => []);
  const hasReply = replies.some((one) => !one.invalidName && one.handoff === handoff);
  if (changed.length === 0) {
    return result({ unchanged: true, note: `The original repository, task and stored replies are unchanged${stageKind === "review" && !hasReply ? ", and no reply was stored" : ""}.` });
  }
  if (stageKind === "review" && hasReply && changedParts(original, now, [...PROJECT, "task"]).length === 0) {
    return result({ changed, note: `A reply for ${handoff} is already stored on disk; the original repository and task are unchanged.` });
  }
  const { problems, meta, entries } = parseTask(now.task);
  const before = parseTask(original.task);
  const moved = ["status", "handoff_id", "next_handoff_id"].some((field) => meta[field] !== before.meta[field]);
  // The first implementation is the one round of a run that ends with no entry of its own.
  const isRecorded = awaitsImplementation(before) || entries.some((entry) => entry.handoff === handoff);
  if (moved && problems.length === 0 && meta.handoff_id === handoff && isRecorded) {
    const [detail, at] =
      phase === "plan" && meta.task_type === "implementation"
        ? ["The task file was already moved to implementation", automatic ? "implement" : null]
        : meta.status === "blocked"
          ? ["The task file was already updated and is blocked", "blocked"]
          : [`The task file already records ${handoff} (next handoff ${meta.next_handoff_id})`, placeOf(meta, entries)];
    const others = changedParts(original, now, [...PROJECT, "replies"]);
    return result({ changed, at, note: `${detail}${others.length > 0 ? `, and these changed too: ${others.join(", ")}` : ""}; ${LOOK}` });
  }
  return result({ changed, note: `The original changed: ${changed.join(", ")}. L${LOOK.slice(1)}` });
}

// What an active implementation task waits for after a write of the workflow.
function placeOf(meta, entries) {
  if (entries.some(({ phase, verdict }) => phase === "implementation" && verdict === "APPROVED")) return "close";
  return isHandoffId(meta.next_handoff_id) ? "review" : "correct";
}
