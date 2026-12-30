// The workflow itself: which step comes after which. The work of each step is in work.mjs.
//
// Three rules hold everywhere here, because this code runs inside the T3 Code server:
// - Waiting uses T3's own `sleep`, and every effect is a step that returns its failure as data,
//   so that no failure pauses the run or takes the server down.
// - An agent runs in a small run of its own. A run cannot see that its agent is waiting for an
//   approval, and it cannot cancel itself, but it can watch and cancel another run.
// - Every step of a stage checks that the server is the one the stage started with. T3 Code goes on
//   by itself after a restart, but a stage does not: it stops, and a new run makes its round again.

import { formatProfileNote, formatSource } from "./account-profiles.mjs";
import { hostDescriptor } from "./hosts.mjs";
import { closingBrief, correctionBrief, planCorrectionBrief, reviewerBrief, runTitle, stageName, threadTitle } from "./prompts.mjs";
import { addNotes, PLAN_CHECK_OLD, stop, stopMessage } from "./stops.mjs";
import * as work from "./work.mjs";

export const REVIEW_WORKFLOW = "spartan-implementation-review";
export const AGENT_WORKFLOW = "spartan-implementation-review-agent";
export const PLAN_WORKFLOW = "spartan-plan-review";
export const PLAN_AGENT_WORKFLOW = "spartan-plan-review-agent";

const ROLES = {
  review: { mode: "auto-accept-edits", hours: 1 },
  implement: { mode: "auto", hours: 3 },
};
const HOUR = 3_600_000;
const UNREADABLE_LOOKS = 3;
const SETTING_CHECKS = 5;
// Waits between checks of an agent's end. T3 Code's guard ends a process soon after a crash; with
// the server up, Claude Code stays idle for about two minutes, while a host with `settleOnStop` is
// asked to settle its thread and usually exits in seconds (one-minute deadline across commands and waits).
const waits = (count, pause) => Array.from({ length: count - 1 }, () => pause);
const SETTLE_CEILING_MS = 60_000;
const END_WAITS = {
  crash: waits(5, "15 seconds"),
  idle: waits(21, "15 seconds"),
  settle: ["3 seconds", "3 seconds", "4 seconds", "5 seconds", "5 seconds", "10 seconds", "15 seconds", "14 seconds"],
};
// How a correction was left, by the kind of the write that ended it.
const LEFT_AS = {
  stopped: "The task is blocked with this reason, and a new run goes on with the corrections if nothing changes until then.",
  unconfirmed: "The task is blocked, and no run goes on by itself: its `## Blockers` says what could not be confirmed.",
  refused: "The task is blocked with what the implementer answered, which asks for your decision. No run clears that block.",
  finished: "The corrections had ended, and the task has the handoff of the next review.",
};
const LEFT_BEFORE = "The task is still blocked by the stop of an earlier run, and this run wrote nothing in it.";
const LEFT_CHANGED ="Another hand changed the task during the corrections, so the workflow wrote nothing in it: it may be active with no handoff.";
const LEFT_LOST = "The state that the workflow keeps for the corrections is missing, so it wrote nothing in the task, which is active with no handoff. Finish the corrections by hand from the task file.";
const LEFT_UNKNOWN = "How the round was left could not be checked: look at the task, at HEAD and at the refs.";

/** Registers both workflows with the globals that T3 Code gives to a workflow file. */
export function defineWorkflows({ T3, Effect, Schema }, host) {
  // One step whose failure, whatever it is, comes back as a stop. `failed` tells that the step did not reach its end.
  function* act(name, effect, code = "unexpected") {
    const done = yield* T3.step.try(name, { returns: Schema.Json }, effect);
    return done.outcome === "done" ? done.value : { ...stop(code, `The step "${name}" failed. ${done.reason}`), failed: true };
  }

  // JSON has no `undefined`, and a step's result must be JSON.
  const promise = (start) =>
    Effect.tryPromise({
      try: async () => JSON.parse(JSON.stringify((await start()) ?? null)),
      catch: (error) => (error instanceof Error ? error : new Error(String(error))),
    });

  const defineAgentWorkflow = (workflowName) =>
    T3.workflow(
      workflowName,
      {
        version: 1,
        payload: Schema.Struct({ title: Schema.String, name: Schema.String, server: Schema.String, options: Schema.Json }),
        resumeAfter: [],
      },
      Effect.fn(function* ({ title, name, server, options }) {
        yield* T3.title(title);
        // Not a step: T3 Code runs this body again after a restart, and then the agent must not start.
        if (work.findInterruption(server, host)) return { outcome: "failed", reason: "T3 Code went down, so the agent was not started." };
        const ended = yield* T3.agent.try(name, options);
        return ended.outcome === "done" ? { outcome: "done", reply: ended.value } : { outcome: "failed", reason: ended.reason };
      }),
    );

  const WORKFLOW_PAYLOAD = Schema.Struct({
    repository: Schema.String,
    task: Schema.String,
    confirmedLimit: Schema.optional(Schema.Union([Schema.Number, Schema.Literal("manual")])),
  });

  const agentWorkflow = defineAgentWorkflow(AGENT_WORKFLOW);
  const planAgentWorkflow = defineAgentWorkflow(PLAN_AGENT_WORKFLOW);

  // Ends every agent of `workflow` whose key starts with `prefix`, and returns their runs.
  const cancelAgents = (prefix, reason, workflow = agentWorkflow) =>
    Effect.gen(function* () {
      const children = yield* T3.runs({ workflow, keyPrefix: prefix });
      for (const { id, status } of children) {
        if (["running", "waiting", "paused"].includes(status)) yield* T3.cancel(id, reason);
      }
      return children.map(({ id, key }) => ({ id, key }));
    });

  // The session of each run. It is in memory only, so a server that has just started knows none, and a
  // run that was cancelled while T3 Code was down is told by it.
  const sessions = new Map();
  const planSessions = new Map();
  // Whether a run may have left something half-way: it started an agent or began to open a correction, or
  // nothing in memory tells.
  const mayHaveLeft = (session) => !session || session.stage !== null || session.opens;

  T3.workflow(
    REVIEW_WORKFLOW,
    {
      version: 1,
      payload: WORKFLOW_PAYLOAD,
      resumeAfter: [],
      onEnd: (input, { id, outcome, reason }) =>
        Effect.gen(function* () {
          yield* cancelAgents(`${id}/`, "The run that started this agent has ended.").pipe(Effect.catchCause(() => Effect.void));
          const session = sessions.get(id);
          sessions.delete(id);
          // The run itself tells how it went when it reaches its end.
          if (outcome === "completed") return;
          const unknown = promise(() => (mayHaveLeft(session) ? LEFT_UNKNOWN : null));
          const left = outcome === "cancelled" ? yield* leaveCancelled(input, id, session).pipe(Effect.catchCause(() => unknown)) : null;
          const profile =
            outcome === "cancelled"
              ? yield* promise(() => (session?.profile ? Promise.resolve(session.profile) : work.readRunProfileForInput(input, id))).pipe(
                  Effect.catchCause(() => promise(() => session?.profile ?? null)),
                )
              : null;
          const profileNote = outcome === "cancelled" ? formatProfileNote(profile) : null;
          const message = [reason ?? `The run was ${outcome}.`, left, profileNote].filter(Boolean).join(" ");
          yield* promise(() => host.notify(`Spartan ${input.task}: ${outcome}`, message)).pipe(Effect.catchCause(() => Effect.void));
        }).pipe(Effect.catchCause(() => Effect.void)),
    },
    Effect.fn(function* (input, run) {
      const allowed = yield* confirmRestartSetting("start", { afterCrash: false });
      const setup = yield* act("prepare", promise(() => work.prepare(input, host)), "settings");
      yield* T3.title(runTitle(input.task, setup.id));
      const ended = yield* begin(run, input, allowed, setup);
      if (ended.stop) return yield* T3.stop(stopMessage(input.task, ended.stop));
      return ended;
    }),
  );

  function* begin(run, input, allowed, setup) {
    if (allowed.stop) return setup.stop ? allowed : yield* tellHeld(setup, hold(allowed));
    if (setup.stop) return setup;
    return yield* T3.within(setup.pool, { limit: 1 }, Effect.gen(() => conductAndLeave(run, input, setup, allowed.server)));
  }

  // An exception in this file would pause the run without a word. It becomes a stop.
  function* guarded(body) {
    try {
      return yield* body;
    } catch (error) {
      return stop("unexpected", `The workflow failed. ${error?.message ?? error}`);
    }
  }

  // `session` is what a run knows besides its journal: the server on which its checks last passed, what
  // was seen of its last implementer, since when one may be there, the correction that is going on, the
  // earlier run that it goes on from, whether the checks passed for that one, its last stage, and whether
  // it may have opened a round. That is known from before the write that opens it. A run that began on
  // another server may have opened one there, and that is not known until its steps have all come back.
  function* conductAndLeave(run, input, setup, server) {
    const opens = server !== host.serverId();
    const session = {
      server,
      seen: { key: null, processes: [] },
      processesByKey: {},
      since: Infinity,
      round: null,
      earlier: null,
      cleared: true,
      stage: null,
      opens,
      selection: null,
      profile: null,
      cleanup: null,
      copyRegistered: false,
    };
    sessions.set(run.id, session);
    const entry = yield* act("account profile", promise(() => work.selectProfile({ setup, run: run.id }, host)));
    if (entry.stop) return yield* tellHeld(setup, hold(entry), run.id);
    session.selection = entry;
    if (entry.recordExists) yield* setProfile(setup, session, entry.profile);

    const context = { run, setup, session, confirmedLimit: input.confirmedLimit ?? null, command: startCommand(REVIEW_WORKFLOW, setup, input) };
    const ended = yield* guarded(conduct(context));
    if (!ended.stop) return ended;
    if (ended.stop.held) return withProfile(session, yield* tellHeld(setup, ended, run.id));
    const left = yield* guarded(leave(context, ended.stop));
    if (left.stop?.held) {
      const held = { stop: { ...left.stop, command: ended.stop.command } };
      return withProfile(session, yield* tellHeld(setup, addNotes(held, `The run had stopped before that (${ended.stop.code}): ${ended.stop.reason}`), run.id));
    }
    return withProfile(session, addNotes(ended, left.stop ? `The task was not looked at after the stop. ${left.stop.reason}` : left.note));
  }

  const withProfile = (session, stopped) =>
    session.profile ? { stop: { ...stopped.stop, profile: stopped.stop.profile ?? session.profile } } : stopped;

  function* setProfile(setup, session, profile) {
    session.profile = profile;
    yield* T3.title(runTitle(setup.task, setup.id, profile));
  }

  // Each start needs a key that is new, or T3 Code gives the run that already has it.
  const startCommand = (workflow, { command }, input) =>
    `${quoted(command)} workflow start ${workflow} --key "again-$(date +%s)" --input ${quoted(JSON.stringify(input))}`;
  const quoted = (text) => (/^[\w./-]+$/.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`);

  // From here on, no check of this run passes without the end of that earlier run's implementer.
  function follow(session, { run, since }) {
    if (session.earlier?.run !== run) Object.assign(session, { earlier: { run, since }, cleared: false });
  }

  function* conduct(context) {
    const { run, setup, session, confirmedLimit } = context;
    let startLimits = null;
    for (let turn = 1; ; turn += 1) {
      const mayInitialize = session.cleared && session.server === host.serverId();
      const request = { setup, run: run.id, confirmedLimit, startLimits, selection: session.selection, mayInitialize };
      const decided = yield* act(`decide ${turn}`, promise(() => work.decideNext(request, host)));
      if (decided.stop?.code === "confirmation" || decided.stop?.held) return hold(decided);
      if (decided.server !== session.server) {
        const checked = yield* goOn(`decide ${turn}`, context, decided.stop?.handoff ?? decided.decision?.handoff ?? null);
        if (checked.stop) return checked;
        continue;
      }
      if (decided.stop) return decided;
      if (decided.initialized) {
        session.selection = { ...session.selection, recordExists: true };
        yield* setProfile(setup, session, session.selection.profile);
      }
      startLimits ??= decided.limits;

      const { handoff, begun } = decided.decision;
      session.since = Math.min(session.since, decided.since, begun?.since ?? Infinity);
      if (begun && begun.run !== run.id) follow(session, begun);
      // An earlier run began the round before this action, so its agent may still be there. The task
      // may change during the checks, so the action is decided again after them.
      if (!session.cleared) {
        const checked = yield* goOn(`decide ${turn}`, context, handoff);
        if (checked.stop) return checked;
        continue;
      }
      const ended = yield* advance({ ...context, decided, turn });
      if (ended.stop) return ended.stop.handoff ? ended : { stop: { ...ended.stop, handoff } };
      if (["completed", "work"].includes(ended.outcome)) return yield* announce({ setup, decided, outcome: ended.outcome, profile: session.selection.profile });
    }
  }

  // Makes the one write that the task waits for, or conducts the stage of an agent.
  function* advance(request) {
    const { run, setup, decided, session, turn } = request;
    const { action, handoff, begun, edited } = decided.decision;
    session.round = action === "correct" ? work.roundOfRun(decided, begun.run) : null;

    if (["record", "resume"].includes(action)) {
      session.opens = true;
      const recorded = yield* write(`${handoff} ${action}`, request, handoff, () => work.record({ setup, decided, run: run.id }, host));
      session.round = recorded.round ?? null;
      return recorded;
    }
    // The turn keeps the name of the step new: a run may finish the block of an earlier one, and then its own correction.
    if (action === "finish") return yield* write(`${handoff} finish ${turn}`, request, handoff, () => work.finishCorrection({ setup, decided }, host));
    if (action !== "review" && begun.run !== run.id) {
      session.opens = true;
      const taken = yield* write(`${handoff}: take over`, request, handoff, () => work.takeOver({ setup, decided, run: run.id }, host));
      if (taken.stop) return taken;
      if (session.round) session.round = work.roundOfRun(decided, run.id);
    } else if (edited) return stop("resume", edited);
    return yield* conductStage(request);
  }

  // A stop of one of the three checks. After it the run writes nothing, neither in the task nor in the
  // state: writing beside an agent that may be there could dispute the file with it, and a block that
  // the workflow clears could hide one that the implementer asked for.
  const hold = ({ stop: stopped }, handoff = null) => ({ stop: { ...stopped, handoff: stopped.handoff ?? handoff, held: true } });

  function* tellHeld(setup, held, runId = null) {
    const { handoff, profile } = yield* act("look at the corrections", promise(() => work.readUnfinished({ setup, run: runId })));
    const result = addNotes(held, handoff ? halfway(handoff, held.stop) : null);
    return profile && !result.stop.profile ? { stop: { ...result.stop, profile } } : result;
  }
  const halfway = (handoff, { byHand }) =>
    `The corrections of ${handoff} are half-way, and nothing was written in the task or in the state.${byHand ? "" : " When this is solved, a new run goes on from there. It uses only an answer that was already saved, so read the implementer's conversation first."}`;

  /**
   * The only way on after T3 Code went down, and from the round of an earlier run. The limit was
   * confirmed when this run started. Then the agents that were there must have ended, those of the
   * earlier run too, and the restart setting must be off, both on the same server. Nothing is written
   * and no agent starts before that. `reviewer` is the one that T3 Code interrupted, whose end this same
   * run also confirms.
   */
  function* goOn(label, { run, setup, session }, handoff, reviewer = null) {
    const { earlier, cleared } = session;
    const schedule = cleared ? END_WAITS.crash : END_WAITS.idle;
    const runs = [{ id: run.id, reason: "T3 Code went down during this run." }];
    if (earlier) runs.unshift({ id: earlier.run, reason: "Another run goes on with this round." });
    for (let i = 1; ; i += 1) {
      const name = i === 1 ? label : `${label} again ${i}`;
      const children = [];
      for (const { id, reason } of runs) {
        const stopped = yield* act(`${name}: stop agent${id === run.id ? "" : " of the earlier run"}`, cancelAgents(`${id}/`, reason));
        if (stopped.stop) return hold(stopped, handoff);
        children.push(...stopped);
      }
      const since = Math.min(session.since, earlier?.since ?? Infinity);
      const agents = [
        {
          ...implementerEnd(setup, since, children.filter(isImplementer), session.seen, boundImplementer(session.selection), session.processesByKey),
          runs: runs.map(({ id }) => id),
          label: name,
        },
      ];
      if (reviewer) agents.push({ setup, ...reviewer, children: children.filter(({ key }) => key === reviewer.seen.key), label: `${name}: the reviewer` });
      const servers = new Set();
      for (const request of agents) {
        const ended = yield* confirmEnd(request, handoff, schedule);
        if (ended.stop) return hold(ended, handoff);
        servers.add(ended.server);
      }
      const alone = yield* confirmRestartSetting(name, { afterCrash: cleared });
      if (alone.stop) return hold(alone, handoff);
      let entry = null;
      if (session.selection.server !== alone.server) {
        entry = yield* act(
          `${name}: account profile`,
          promise(() => work.selectProfile({ setup, run: run.id, requireRecord: session.selection.recordExists, previous: session.selection }, host)),
        );
        if (entry.stop) return hold(entry, handoff);
        servers.add(entry.server);
      }
      if (servers.add(alone.server).size > 1) continue;
      if (entry) {
        session.selection = entry;
        if (entry.recordExists) yield* setProfile(setup, session, entry.profile);
      }
      session.server = alone.server;
      session.cleared = true;
      return {};
    }
  }

  // One step that writes. It looks first at whether the checks passed on this server, and makes them
  // when they did not. What it writes is the same every time, so it goes on however often T3 Code goes down.
  function* write(name, context, handoff, code) {
    for (let i = 1; ; i += 1) {
      const label = i === 1 ? name : `${name} ${i}`;
      const { server } = context.session;
      const made = yield* act(label, promise(() => work.findInterruption(server, host) ?? code()));
      if (!made?.interrupted) return made;
      const checked = yield* goOn(label, context, handoff);
      if (checked.stop) return checked;
    }
  }

  // The end that needs nothing from the human now: they only read what was done.
  function* announce({ setup, decided, outcome, profile }) {
    const { approved, number, limit } = decided.decision;
    const read = yield* act("notice", promise(() => work.readNotice({ setup, decided, outcome, profile })));
    const notice = read.stop ? `The task has its outcome in its file. ${read.stop.reason}` : read;
    const title = `Spartan ${setup.task}: ${outcome === "completed" ? "completed" : "approved, with work left"}`;
    yield* act("notify", promise(() => host.notify(title, notice)));
    return {
      task: setup.task,
      handoff: approved,
      verdict: "APPROVED",
      review: `${number} of ${limit}`,
      outcome,
      accountProfile: { alias: profile.alias, source: formatSource(profile.source) },
      notice,
    };
  }

  const makeSeen = (runId, label, server, route) => ({
    key: `${runId}/${label}`,
    server,
    title: threadTitle(route),
    child: null,
    threadId: null,
    processes: [],
  });

  function* makeStageCopy(label, setup, server, session) {
    const copied = yield* act(`${label}: copy`, promise(() => work.prepareCopy({ setup, server, register: !session.copyRegistered }, host)), "copy");
    if (!copied.interrupted && copied.turned) session.copyRegistered = true;
    return copied;
  }

  // One agent's review, correction or closing round. A run makes it once.
  function* conductStage({ run, setup, decided, session, command }) {
    const { decision, project } = decided;
    const { server } = session;
    const reviews = decision.action === "review";
    const role = reviews ? ROLES.review : ROLES.implement;
    const route = reviews ? project.reviewer : project.implementer;
    const label = stageName(decision, route);
    const folder = reviews ? setup.copy : setup.repository;
    const seen = makeSeen(run.id, label, server, route);
    if (!reviews) session.seen = seen;
    const stage = { run, setup, decided, session, command, reviews, role, route, label, folder, seen, server, active: true };
    session.stage = stage;
    const ended = yield* guarded(attempt(stage));
    if (ended.stop) return yield* halt(stage, ended);
    if (ended.interrupted) return yield* tellInterrupted(stage);
    stage.active = false;
    return ended;
  }

  // Starts one agent in its own child workflow and watches it until it ends, stops or is interrupted.
  function* runAgent({ workflow, setup, decision, route, mode, hours, label, folder, brief, server, seen, session }) {
    const { profile, bindings } = session.selection;
    const instance = bindings[route.binding].instanceId;
    const { effortOption } = hostDescriptor(route.host);
    const payload = {
      title: `${runTitle(setup.task, setup.id, profile)}: ${label}`,
      name: label,
      server,
      options: {
        project: folder,
        runtimeMode: mode,
        model: { instanceId: instance, model: route.model, options: [{ id: effortOption, value: route.effort }] },
        title: seen.title,
        timeout: `${hours} hours`,
        brief,
      },
    };
    const start = Effect.gen(function* () {
      const interrupted = work.findInterruption(server, host);
      if (interrupted) return interrupted;
      const { runId } = yield* T3.start(workflow, payload, { key: seen.key });
      return { child: runId, startedAt: host.now() };
    });
    const started = yield* act(label, start);
    if (!started.child) return started;
    seen.child = started.child;

    const limit = (hours + 0.25) * HOUR;
    const looked = yield* watch({ setup, decision, route, instance, profile, mode, label, server, limit, ...started }, seen, session);
    if (!looked.ended) return looked;
    const { outcome, reply, reason, attempts } = looked.ended;
    return outcome === "done" ? { done: { reply, attempts } } : stop("agent-failed", `The agent did not finish: ${reason}`);
  }

  // Starts the agent, watches it, and makes the checks that end the stage and save its result.
  function* attempt({ run, setup, decided, session, reviews, role, route, label, folder, seen, server }) {
    const { decision } = decided;
    let turned = null; // the links that the copy has in another form
    let copiedTask = null;
    if (reviews) {
      const copied = yield* makeStageCopy(label, setup, server, session);
      if (!copied.turned) return copied;
      ({ turned, copiedTask } = copied);
    }

    const ran = yield* runAgent({
      workflow: agentWorkflow,
      setup,
      decision,
      route,
      mode: role.mode,
      hours: role.hours,
      label,
      folder,
      brief: briefFor(setup, decided),
      server,
      seen,
      session,
    });
    if (!ran.done) return ran;

    const { reply, attempts } = ran.done;
    if (!reviews && attempts > 1) return stop("second-try", "The implementer's turn died, and T3 Code made a second try by itself.");
    const about = { setup, decided, server, reply, run: run.id, copy: folder, copiedTask, turned, attempts };
    const check = { review: work.checkReview, correct: work.checkCorrection, close: work.checkClosing }[decision.action];
    const checked = yield* act(`${label}: check`, promise(() => check(about, host)));
    // A check that failed on its way may not have compared the refs.
    return checked.stop && !checked.failed ? { ...checked, checked: true } : checked;
  }

  function briefFor(setup, { decision, project, original }) {
    const write = { review: reviewerBrief, correct: correctionBrief, close: closingBrief }[decision.action];
    return write({ decision, project, text: original.task, taskNumber: setup.task, taskFile: setup.taskFile, taskPath: setup.taskPath, repository: setup.repository });
  }

  function* watch(request, seen, session) {
    let unreadable = 0;
    for (let i = 1; ; i += 1) {
      const pause = i === 1 ? "15 seconds" : i <= 20 ? "30 seconds" : "1 minute";
      yield* T3.sleep(`${request.label}: wait ${i}`, pause);
      const looked = yield* act(`${request.label}: look ${i}`, promise(() => work.look(request, host)));
      seen.threadId = looked.threadId ?? seen.threadId;
      seen.processes = addProcesses(seen.processes, looked.processes ?? []);
      session.processesByKey[seen.key] = seen.processes;
      if (looked.unreadable === undefined) unreadable = 0;
      else if ((unreadable += 1) === UNREADABLE_LOOKS) return stop("unexpected", `T3 Code did not say how the agent is. ${looked.unreadable}`);
      if (looked.stop || looked.interrupted || looked.ended) return looked;
    }
  }

  // Ends the agent that a stop leaves behind. A stage that did not reach its own checks still gets the
  // one of HEAD and the refs: after the end of an implementer, or with the note that it is not confirmed.
  // The processes of Codex may be of other conversations too while T3 Code is up, so a reviewer gets only a pause.
  function* halt(stage, ended) {
    const { run, setup, decided, session, reviews, label, seen } = stage;
    const { code, reason } = ended.stop;
    const { handoff } = decided.decision;
    const children = yield* act(`${label}: stop agent`, cancelAgents(`${run.id}/${label}`, "The run stopped."));
    if (ended.checked) return addNotes(stop(code, reason, { handoff }), children.stop?.reason);
    let end = children;
    if (reviews) yield* T3.sleep(`${label}: settle`, "15 seconds");
    else if (!children.stop) {
      const bound = boundImplementer(session.selection);
      const plan = liveCleanup(session, bound, seen.key);
      end = yield* confirmEnd(
        {
          ...implementerEnd(setup, session.since, children, seen, bound, session.processesByKey),
          ...plan.request,
          runs: [run.id],
          stateHandoff: decided.decision.approved ?? handoff,
          label: `${label}: stopped`,
        },
        handoff,
        plan.schedule,
        plan.state,
      );
    }
    return addNotes(stop(code, reason, { handoff }), yield* tellRefs(stage), end.stop ? notEnded(end.stop.reason) : null);
  }
  const notEnded = (reason) => `HEAD and the refs may still change, because the end of the agent was not confirmed: ${reason}`;

  // T3 Code went down with the agent at work and its result not saved. The agent is stopped and the
  // checks are made. Then the run ends, and tells which conversation to read and how to start again.
  function* tellInterrupted(stage) {
    const { decided, reviews, route, label, folder, seen, command } = stage;
    const { action, handoff } = decided.decision;
    const reviewer = reviews ? { since: decided.since, agent: route.host, seen, folder } : null;
    const checked = yield* goOn(label, stage, handoff, reviewer);
    const unchecked = action === "close" ? " The workflow did not check how that round left the task." : "";
    const reason = `T3 Code went down while "${label}" was at work, and its result was not saved.${unchecked} ${work.tellUnread(seen)}`;
    if (checked.stop) return { stop: { ...checked.stop, reason: `${reason} ${checked.stop.reason}`, command } };
    return addNotes({ stop: { ...stop("interrupted", reason, { handoff }).stop, command } }, yield* tellRefs(stage));
  }

  // Only on the server on which the checks last passed, where no earlier agent can still change them.
  function* tellRefs({ setup, decided, session, label }) {
    const { server } = session;
    const refs = yield* act(`${label}: check refs`, promise(() => work.checkRefs({ setup, decided, server }, host)));
    return refs.stop?.reason ?? refs.note;
  }

  // After a stop, a correction that was going on is left as a block that says why, once its agent
  // has ended. Returns what to tell the human about it.
  function* leave(context, stopped) {
    const { run, setup, session, confirmedLimit } = context;
    const { round } = session;
    const found = yield* act("leave: look", promise(() => work.findHalfway({ setup, round, confirmedLimit }, host)));
    if (!found) return {};
    if (found.left === "stopped" && found.run !== run.id) return { note: LEFT_BEFORE };
    if (found.stop || !found.handoff) return tellLeft(found);
    const { handoff, since } = found;
    let end;
    let answer = null;
    if (found.run === run.id) {
      const children = yield* act("leave: stop agent", cancelAgents(`${run.id}/`, "The run stopped."));
      const bound = boundImplementer(session.selection);
      const { plan, targets, targetSeen } = interruptedImplementer(session, children.stop ? [] : children.filter(isImplementer), bound, found, run.id);
      end = children.stop
        ? children
        : yield* confirmEnd(
            {
              ...implementerEnd(setup, since, targets, targetSeen, bound, session.processesByKey),
              ...plan.request,
              runs: [run.id],
              stateHandoff: handoff,
              label: "leave",
            },
            handoff,
            plan.schedule,
            plan.state,
          );
      if (!children.stop && isOfRound(session.seen, children, run.id, handoff)) answer = { ...session.seen, reply: end.reply };
    } else {
      // The round of an earlier run, which this one may only write in after the three checks.
      if (found.unconfirmed) return hold(stop("confirmation", found.unconfirmed), handoff);
      follow(session, found);
      end = yield* goOn("leave", context, handoff);
      if (end.stop) return end;
    }
    const why = { code: stopped.code, reason: [stopped.reason, ...(stopped.notes ?? [])].join(" ") };
    const foundWithProject = session.selection?.project ? { ...found, project: session.selection.project } : found;
    const request = { setup, found: foundWithProject, stopped: why, confirmed: !end.stop, answer };
    const left = yield* write("leave: block the task", context, handoff, () => work.leaveHalfway(request, host));
    return left.stop?.held ? left : tellLeft(left);
  }

  // Whether the last implementer of the run was started, and in this round. The key of its agent tells the round.
  const isOfRound = ({ key, child }, children, run, handoff) =>
    Boolean(key?.startsWith(`${run}/${handoff} implementer`)) && (Boolean(child) || children.some((one) => one.key === key));
  const isImplementer = ({ key }) => key.includes(" implementer ");

  const boundImplementer = (selection) => ({
    host: selection?.bindings?.implementer?.host ?? null,
    instanceId: selection?.bindings?.implementer?.instanceId ?? null,
    model: selection?.project?.implementer?.model ?? null,
  });
  // One live cleanup budget and state shared across `halt`, `leave` and `leaveCancelled` for the
  // interrupted implementer stage on hosts with `settleOnStop`.
  const liveCleanup = (session, bound, key) => {
    const server = host.serverId();
    const live = session?.server === server;
    if (!live || !key || !hostDescriptor(bound.host)?.settleOnStop) {
      return { request: { settleServer: null, settleKey: null, deadline: null }, schedule: END_WAITS.idle, state: null };
    }
    const state =
      session.cleanup?.server === server && session.cleanup.key === key
        ? session.cleanup
        : (session.cleanup = { server, key, deadline: host.now() + SETTLE_CEILING_MS, settled: [], unconfirmedReason: null, result: null });
    return {
      request: { settleServer: server, settleKey: key, deadline: state.deadline },
      schedule: END_WAITS.settle,
      state,
    };
  };
  // Selects the interrupted implementer stage consistently across `leave` and `leaveCancelled`.
  const interruptedImplementer = (session, children, bound, found, id) => {
    const live = session?.server === host.serverId();
    const activeKey = live && session?.stage && !session.stage.reviews && session.stage.active ? session.stage.seen.key : null;
    const plan = liveCleanup(session, bound, activeKey);
    if (!live || !hostDescriptor(bound.host)?.settleOnStop) {
      return { plan, targets: children, targetSeen: session?.seen ?? { key: children.at(-1)?.key, title: "implementer", processes: [] } };
    }
    if (activeKey) return { plan, targets: children.filter(({ key }) => key === activeKey), targetSeen: session.stage.seen };
    const targets = found?.run === id && found.handoff ? children.filter(({ key }) => key.startsWith(`${id}/${found.handoff} implementer `)) : [];
    return { plan, targets, targetSeen: { key: null, title: "implementer", child: null, threadId: null, processes: [] } };
  };
  const nextPause = (planned, deadline) => {
    if (deadline === null) return planned;
    const remaining = deadline - host.now();
    if (remaining <= 1000) return null;
    const seconds = Math.min(Number.parseInt(planned, 10), Math.floor((remaining - 1000) / 1000));
    return seconds >= 1 ? `${seconds} seconds` : null;
  };
  const implementerEnd = (
    setup,
    since,
    children,
    seen,
    { host: agent = null, instanceId: instance = null, model = null } = {},
    processesByKey = null,
  ) => ({
    setup,
    since,
    agent,
    instance,
    model,
    children,
    seen,
    processesByKey,
    folder: setup.repository,
  });

  const tellLeft = (left) => {
    if (left.stop?.code === "task-changed" || left.changed) return { note: [left.gap, LEFT_CHANGED].filter(Boolean).join(" ") };
    if (left.stop) return { stop: { ...left.stop, reason: [left.gap, left.stop.reason].filter(Boolean).join(" ") } };
    return { note: [left.gap, left.lost ? LEFT_LOST : LEFT_AS[left.left]].filter(Boolean).join(" ") };
  };

  // The same after the human cancelled the run, whose body is gone by then. T3's `sleep` does not
  // exist here, and Effect's own waits as well. After a crash, T3 Code runs this again from its
  // beginning, so everything is looked at again, and the same checks come before the write.
  const leaveCancelled = (input, id, session) =>
    Effect.gen(function* () {
      const setup = yield* promise(() => work.prepare(input, host));
      if (setup.stop) return mayHaveLeft(session) ? `${LEFT_UNKNOWN} ${setup.stop.reason}` : null;
      const found = yield* promise(() => work.findHalfway({ setup }, host));
      const agents = yield* cancelAgents(`${id}/`, "The run that started this agent has ended.");
      // Without an agent, the run may still have opened a correction, by the state or, when that is gone, by what it knows itself.
      const opened = found && (found.run === id || session?.round?.run === id || (found.lost && mayHaveLeft(session)));
      if (agents.length === 0 && !session?.stage && !opened) return null;
      const children = agents.filter(isImplementer);
      const seen = session?.seen ?? { key: children.at(-1)?.key, title: "implementer", processes: [] };
      const kept = yield* promise(() => work.readKept({ setup, run: id }));
      const bound = session?.selection ? boundImplementer(session.selection) : yield* promise(() => work.readBoundImplementer(setup));
      const { plan, targets, targetSeen } = interruptedImplementer(session, children, bound, found, id);
      const stateHandoff = found?.handoff ?? session?.stage?.decided?.decision?.approved ?? session?.stage?.decided?.decision?.handoff ?? null;
      const request = {
        ...implementerEnd(setup, found?.since ?? session?.since ?? kept?.since ?? host.now(), targets, targetSeen, bound, session?.processesByKey ?? null),
        ...plan.request,
        runs: [id],
        stateHandoff,
      };
      const end = yield* pollEnd({
        request,
        schedule: plan.schedule,
        state: plan.state,
        sleep: (_i, pause) => Effect.sleep(pause),
        check: (_i, req) => promise(() => work.confirmEnd(req, host)),
      });
      const endReason = end.stop?.reason ?? end.reason;
      const { handoff } = found ?? {};
      if (!handoff || found.run !== id) {
        // Nothing is written, so the commits are told here.
        const refs = yield* promise(() => work.checkCancelledRefs({ setup, decided: session?.stage?.decided, kept }));
        const left = found && !handoff ? tellLeft({ ...found, gap: null }).note : null;
        return [refs.note, end.ended ? null : notEnded(endReason), left].filter(Boolean).join(" ");
      }
      let entryProject = session?.selection?.project ?? null;
      if (session?.server !== host.serverId()) {
        const held = end.ended ? yield* checkSettingAtEnd() : noEnd({ ...end, reason: endReason }, handoff);
        if (held.stop) return stopMessage(input.task, addNotes(hold(held, handoff), halfway(handoff, held.stop)).stop);
        const entry = yield* promise(() => work.selectProfile({ setup, run: id, requireRecord: true }, host));
        if (entry.stop) return stopMessage(input.task, addNotes(hold(entry, handoff), halfway(handoff, entry.stop)).stop);
        entryProject = entry.project;
      }
      const stopped = { code: "cancelled", reason: "The human cancelled the run." };
      const answer = isOfRound(seen, children, id, handoff) ? { ...seen, threadId: end.threadId ?? seen.threadId, reply: end.reply } : null;
      const foundWithProject = entryProject ? { ...found, project: entryProject } : found;
      const left = yield* promise(() => work.leaveHalfway({ setup, found: foundWithProject, stopped, confirmed: end.ended === true, answer }, host));
      return tellLeft(left).note ?? left.stop.reason;
    });

  const checkSettingAtEnd = () =>
    Effect.gen(function* () {
      const when = { afterCrash: true };
      let checked = {};
      for (let i = 1; i <= SETTING_CHECKS && !checked.stop && !checked.off; i += 1) {
        if (i > 1) yield* Effect.sleep("15 seconds");
        checked = yield* promise(() => work.checkRestartSetting(when, host));
      }
      return checked.stop || checked.off ? checked : unreadSetting(checked.reason, when);
    });

  // A server that has just started may resume this run before it writes the record of itself.
  function* confirmRestartSetting(label, when) {
    let reason = null;
    for (let i = 1; i <= SETTING_CHECKS; i += 1) {
      if (i > 1) yield* T3.sleep(`${label}: wait for the settings ${i}`, "15 seconds");
      const checked = yield* act(`${label}: restart setting ${i}`, promise(() => work.checkRestartSetting(when, host)), "settings");
      if (checked.stop || checked.off) return checked;
      reason = checked.reason;
    }
    return unreadSetting(reason, when);
  }

  const unreadSetting = (reason, when) => work.restartStop(`"Continue threads after restarts" cannot be read safely. ${reason}`, when);

  function* pollEnd({ request, schedule, state = null, sleep, check }) {
    if (state?.result) return state.result;
    let last = {};
    const settled = state ? state.settled : [];
    const deadline = request.deadline ?? null;
    for (let i = 1; i <= schedule.length + 1; i += 1) {
      if (i > 1) {
        const pause = nextPause(schedule[i - 2], deadline);
        if (!pause) break;
        yield* sleep(i, pause);
      }
      if (deadline !== null && host.now() >= deadline) break;
      const checked = yield* check(i, {
        ...request,
        settled,
        unconfirmedReason: state?.unconfirmedReason ?? last.unconfirmedReason ?? null,
        liveState: state,
      });
      // T3 Code may have made a second try, in another thread, after the last look.
      request.seen.threadId = checked.threadId ?? request.seen.threadId;
      if (state && Array.isArray(checked.settled)) {
        for (const thread of checked.settled) if (!state.settled.includes(thread)) state.settled.push(thread);
      }
      if (state && checked.unconfirmedReason) state.unconfirmedReason ??= checked.unconfirmedReason;
      if (checked.stop || checked.ended) return checked;
      // What was seen of the agent stays. Whether a new run can go on follows from this look alone.
      last = { ...last, byHand: false, ...checked };
      if (checked.unconfirmedReason) break;
    }
    return last;
  }

  function* confirmEnd({ label, ...request }, handoff, schedule, state = null) {
    const last = yield* pollEnd({
      request,
      schedule,
      state,
      sleep: (i, pause) => T3.sleep(`${label}: wait for the end ${i}`, pause),
      check: (i, req) => act(`${label}: confirm the end ${i}`, promise(() => work.confirmEnd(req, host))),
    });
    const outcome = last.stop || last.ended ? last : { ...noEnd(last, handoff), reply: last.reply, threadId: last.threadId };
    if (state) state.result = outcome;
    return outcome;
  }

  const noEnd = ({ reason, byHand = false }, handoff) => ({
    stop: { ...stop("crash-unconfirmed", `The end of the earlier agent cannot be confirmed. ${reason}`, { handoff }).stop, byHand },
  });

  // --- Plan review workflow ---

  const planConversation = (seen) => `Read its conversation in T3 Code, ${work.describeConversation(seen)}.`;
  const planStageKind = (stage, fallback = null) => (stage ? (stage.reviews ? "review" : "correct") : fallback);

  T3.workflow(
    PLAN_WORKFLOW,
    {
      version: 1,
      payload: WORKFLOW_PAYLOAD,
      resumeAfter: [],
      onEnd: (input, { id, outcome, reason }) =>
        Effect.gen(function* () {
          yield* cancelAgents(`${id}/`, "The run that started this agent has ended.", planAgentWorkflow).pipe(Effect.catchCause(() => Effect.void));
          const session = planSessions.get(id);
          planSessions.delete(id);
          if (outcome === "completed") return;
          const profileNote = outcome === "cancelled" ? formatProfileNote(session?.profile ?? null) : null;
          let cancelledNote = null;
          if (outcome === "cancelled") {
            const inspected = yield* promise(() =>
              work.inspectPlanExit({
                setup: session?.setup ?? null,
                original: session?.stage?.decided?.original ?? session?.original ?? null,
                handoff: session?.handoff ?? null,
                stageKind: planStageKind(session?.stage, session?.stageKind ?? null),
              }),
            ).pipe(Effect.catchCause(() => promise(() => ({ note: work.PLAN_UNCOMPARED }))));
            cancelledNote = [inspected.note, session?.stage && planConversation(session.stage.seen), (session?.stage || !session) && PLAN_CHECK_OLD]
              .filter(Boolean)
              .join(" ") || null;
          }
          const message = [reason ?? `The run was ${outcome}.`, cancelledNote, profileNote].filter(Boolean).join(" ");
          yield* promise(() => host.notify(`Spartan ${input.task}: ${outcome}`, message)).pipe(Effect.catchCause(() => Effect.void));
        }).pipe(Effect.catchCause(() => Effect.void)),
    },
    Effect.fn(function* (input, run) {
      const allowed = yield* confirmRestartSetting("start", { afterCrash: false });
      const setup = yield* act("prepare", promise(() => work.prepare(input, host)), "settings");
      yield* T3.title(runTitle(input.task, setup.id));
      const ended = yield* beginPlan(run, input, allowed, setup);
      if (ended.stop) return yield* T3.stop(stopMessage(input.task, { ...ended.stop, phase: "plan" }));
      return ended;
    }),
  );

  function* beginPlan(run, input, allowed, setup) {
    if (allowed.stop) return allowed;
    if (setup.stop) return setup;
    return yield* T3.within(setup.pool, { limit: 1 }, Effect.gen(() => conductPlanAndLeave(run, input, setup, allowed.server)));
  }

  function* conductPlanAndLeave(run, input, setup, server) {
    const session = { server, setup, selection: null, profile: null, stage: null, stageKind: null, original: null, handoff: null, copyRegistered: false, processesByKey: {} };
    planSessions.set(run.id, session);
    const command = startCommand(PLAN_WORKFLOW, setup, input);

    const entry = yield* act("account profile", promise(() => work.selectPlanProfile({ setup, server }, host)));
    if (entry.interrupted) return withProfile(session, yield* planInterrupted({ run, setup, session, command, handoff: null, stage: null }));
    if (entry.stop) return entry;
    session.selection = entry;
    yield* setProfile(setup, session, entry.profile);

    const ended = yield* guarded(conductPlan({ run, setup, session, confirmedLimit: input.confirmedLimit ?? null, command }));
    return ended.stop ? withProfile(session, ended) : ended;
  }

  function* conductPlan(context) {
    const { run, setup, session, confirmedLimit, command } = context;
    let startLimits = null;
    for (let turn = 1; ; turn += 1) {
      const decided = yield* act(
        `decide ${turn}`,
        promise(() => work.decideNextPlan({ setup, confirmedLimit, startLimits, selection: session.selection, server: session.server }, host)),
      );
      if (decided.interrupted) return yield* planInterrupted({ run, setup, session, command, handoff: session.handoff, stage: null });
      if (decided.stop) return decided;
      startLimits ??= decided.limits;
      const { decision } = decided;
      session.handoff = decision.handoff;
      session.original = decided.original;

      if (["approve", "arbitrate", "limit", "block"].includes(decision.action)) {
        session.stageKind = "outcome";
        const applied = yield* act(`${decision.handoff} ${decision.action}`, promise(() => work.applyPlanOutcome({ setup, decided, server: session.server }, host)));
        if (applied.interrupted) return yield* planInterrupted({ run, setup, session, command, handoff: decision.handoff, stage: null, stageKind: "outcome" });
        if (applied.stop) return applied;
        return yield* announcePlan({ run, setup, session, decided, command, profile: session.profile });
      }

      const ended = yield* conductPlanStage({ ...context, decided });
      if (ended.stop) return ended.stop.handoff ? ended : { stop: { ...ended.stop, handoff: decision.handoff } };
    }
  }

  function* conductPlanStage({ run, setup, decided, session, command }) {
    const { decision, project } = decided;
    const { server } = session;
    const reviews = decision.action === "review";
    const route = reviews ? project.reviewer : project.planner;
    const label = stageName(decision, route);
    const seen = makeSeen(run.id, label, server, route);
    const stage = { run, setup, decided, session, command, reviews, route, label, seen, server };
    session.stage = stage;
    session.stageKind = reviews ? "review" : "correct";
    const ended = yield* guarded(attemptPlan(stage));
    if (ended.interrupted) return yield* planInterrupted({ run, setup, session, command, handoff: decision.handoff, stage });
    if (ended.stop) return yield* haltPlan(stage, ended);
    session.stage = null;
    return ended;
  }

  function* attemptPlan({ setup, decided, session, reviews, route, label, seen, server }) {
    const { decision } = decided;
    const copied = yield* makeStageCopy(label, setup, server, session);
    if (copied.interrupted || !copied.turned) return copied;

    const brief = reviews
      ? reviewerBrief({ decision, project: decided.project, text: decided.original.task, taskNumber: setup.task, taskPath: setup.taskPath })
      : planCorrectionBrief({ decision, taskNumber: setup.task, copiedTask: copied.copiedTask, reply: decision.reply });
    const ran = yield* runAgent({
      workflow: planAgentWorkflow,
      setup,
      decision,
      route,
      mode: ROLES.implement.mode,
      hours: reviews ? ROLES.review.hours : ROLES.implement.hours,
      label,
      folder: setup.copy,
      brief,
      server,
      seen,
      session,
    });
    if (!ran.done) return ran;

    const { reply, attempts } = ran.done;
    const about = { setup, decided, server, copy: setup.copy, copiedTask: copied.copiedTask, turned: copied.turned, reply, attempts };
    const check = reviews ? work.checkPlanReview : work.checkPlanCorrection;
    return yield* act(`${label}: check`, promise(() => check(about, host)));
  }

  function* stopPlanStage({ label, prefix, cancelReason, stage, setup, original, handoff, stageKind, ignoreReplies = [] }) {
    const children = yield* act(`${label}: stop agent`, cancelAgents(prefix, cancelReason, planAgentWorkflow));
    const started = Boolean(stage && (stage.seen.child || (Array.isArray(children) && children.some(({ key }) => key === stage.seen.key))));
    if (stage?.reviews && started) yield* T3.sleep(`${label}: settle`, "15 seconds");
    const inspected = yield* act(
      `${label}: check original`,
      promise(() => work.inspectPlanExit({ setup, original, handoff, stageKind, ignoreReplies })),
    );
    return { children, started, inspected };
  }

  function* haltPlan(stage, ended) {
    const { run, setup, decided, label, seen, command } = stage;
    const { code, reason } = ended.stop;
    const { handoff } = decided.decision;
    const { children, started, inspected } = yield* stopPlanStage({
      label,
      prefix: `${run.id}/${label}`,
      cancelReason: "The run stopped.",
      stage,
      setup,
      original: decided.original,
      handoff,
      stageKind: planStageKind(stage),
      ignoreReplies: ended.keptReply ? [ended.keptReply] : [],
    });
    const sameOriginal = code === "original-changed" && inspected.changed?.length > 0 && reason.includes(inspected.changed.join(", "));
    const originalNote = inspected.stop?.reason ?? (inspected.unchanged || sameOriginal ? null : inspected.note);
    return addNotes(
      { stop: { ...stop(code, reason, { handoff }).stop, command: code === "blocked" ? null : command } },
      started ? planConversation(seen) : null,
      originalNote,
      children.stop?.reason,
    );
  }

  function* planInterrupted({ run, setup, session, command, handoff, stage, stageKind = null }) {
    const label = stage ? stage.label : "interrupted";
    const resolvedHandoff = handoff ?? session.handoff;
    const { children, inspected } = yield* stopPlanStage({
      label,
      prefix: `${run.id}/`,
      cancelReason: "T3 Code went down during this run.",
      stage,
      setup,
      original: stage?.decided?.original ?? session.original,
      handoff: resolvedHandoff,
      stageKind: stageKind ?? planStageKind(stage, session.stageKind),
    });
    const conv = stage
      ? `T3 Code went down while "${stage.label}" was at work. ${planConversation(stage.seen)}`
      : "T3 Code went down during this run, so it stopped and started no further agent.";
    return addNotes({ stop: { ...stop("interrupted", conv, { handoff: resolvedHandoff }).stop, command } }, inspected.stop?.reason ?? inspected.note, children.stop?.reason);
  }

  function* announcePlan({ run, setup, session, decided, command, profile }) {
    const { handoff, nextHandoff, number, limit } = decided.decision;
    const read = yield* act("notice", promise(() => work.readPlanNotice({ setup, decided, server: session.server, profile }, host)));
    if (read?.interrupted) return yield* planInterrupted({ run, setup, session, command, handoff, stage: null, stageKind: "outcome" });
    const notice = read.stop ? `The task has its outcome in its file. ${read.stop.reason}` : read;
    const notified = yield* act(
      "notify",
      promise(() => work.findInterruption(session.server, host) ?? host.notify(`Spartan ${setup.task}: plan approved`, notice)),
    );
    if (notified?.interrupted) return yield* planInterrupted({ run, setup, session, command, handoff, stage: null, stageKind: "outcome" });
    return {
      task: setup.task,
      handoff,
      nextHandoff,
      verdict: "APPROVED",
      review: `${number} of ${limit}`,
      outcome: "approved",
      accountProfile: { alias: profile.alias, source: formatSource(profile.source) },
      notice,
    };
  }
}

function addProcesses(known, found) {
  const isKnown = ({ pid, start }) => known.some((other) => other.pid === pid && other.start === start);
  return [...known, ...found.filter((one) => !isKnown(one))];
}
