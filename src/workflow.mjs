// The workflows themselves: which step comes after which. The work of each step is in work.mjs.
//
// Three rules hold everywhere here, because this code runs inside the T3 Code server:
// - Waiting uses T3's own `sleep`, and every effect is a step that returns its failure as data,
//   so that no failure pauses the run or takes the server down.
// - An agent runs in a small run of its own. A run cannot see that its agent is waiting for an
//   approval, and it cannot cancel itself, but it can watch and cancel another run.
// - A run goes on only on the server where it started, and every step looks at that first. T3 Code goes
//   on by itself after a restart, but the run does not: it ends its agents, writes nothing and stops.

import { formatProfileNote, formatSource } from "./account-profiles.mjs";
import { hostDescriptor } from "./hosts.mjs";
import { closingBrief, correctionBrief, implementationBrief, planCorrectionBrief, reviewerBrief, runTitle, stageName, threadTitle } from "./prompts.mjs";
import { addNotes, CHECK_OLD, stop, stopMessage, wayOn } from "./stops.mjs";
import * as work from "./work.mjs";

export const REVIEW_WORKFLOW = "spartan-implementation-review";
export const AGENT_WORKFLOW = "spartan-implementation-review-agent";
export const PLAN_WORKFLOW = "spartan-plan-review";
export const PLAN_AGENT_WORKFLOW = "spartan-plan-review-agent";

const ROLES = {
  review: { mode: "auto-accept-edits", hours: 1 },
  implement: { mode: "auto", hours: 3 },
};
// The agent of each stage, by phase and action. One that `copies` works in the review copy.
const STAGES = {
  implementation: {
    implement: { ...ROLES.implement, copies: false, write: implementationBrief, check: work.checkCorrection },
    review: { ...ROLES.review, copies: true, write: reviewerBrief, check: work.checkReview },
    correct: { ...ROLES.implement, copies: false, write: correctionBrief, check: work.checkCorrection },
    close: { ...ROLES.implement, copies: false, write: closingBrief, check: work.checkClosing },
  },
  plan: {
    review: { ...ROLES.review, copies: true, write: reviewerBrief, check: work.checkPlanReview },
    correct: { ...ROLES.implement, copies: true, write: planCorrectionBrief, check: work.checkPlanCorrection },
  },
};
const HOUR = 3_600_000;
const UNREADABLE_LOOKS = 3;
const SETTING_CHECKS = 5;
// The pause between the end of an agent and the comparison of what it left.
const SETTLE = "15 seconds";

/** Registers both workflows with the globals that T3 Code gives to a workflow file. */
export function defineWorkflows({ T3, Effect, Schema }, host) {
  // One step whose failure, whatever it is, comes back as a stop.
  function* act(name, effect, code = "unexpected") {
    const done = yield* T3.step.try(name, { returns: Schema.Json }, effect);
    return done.outcome === "done" ? done.value : stop(code, `The step "${name}" failed. ${done.reason}`);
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

  const agentWorkflows = { implementation: defineAgentWorkflow(AGENT_WORKFLOW), plan: defineAgentWorkflow(PLAN_AGENT_WORKFLOW) };

  // Ends every agent whose key starts with `prefix`, and returns their runs, the newest first: in a run
  // that has both, the agents of the implementation come after the ones of the plan.
  const cancelAgents = (prefix, reason) =>
    Effect.gen(function* () {
      const ended = [];
      for (const phase of ["implementation", "plan"]) {
        for (const { id, key, status } of yield* T3.runs({ workflow: agentWorkflows[phase], keyPrefix: prefix })) {
          if (["running", "waiting", "paused"].includes(status)) yield* T3.cancel(id, reason);
          ended.push({ id, key, phase });
        }
      }
      return ended;
    });

  // What each run knows, for the message of a cancelled one. It is in memory only, so a server that has
  // just started knows none.
  const sessions = new Map();

  const defineReview = (name, phase, { selectProfile, conduct }) =>
    T3.workflow(
      name,
      {
        version: 1,
        payload: Schema.Struct({
          repository: Schema.String,
          task: Schema.String,
          confirmedLimit: Schema.optional(Schema.Union([Schema.Number, Schema.Literal("manual")])),
        }),
        resumeAfter: [],
        onEnd: (input, { id, outcome, reason }) =>
          Effect.gen(function* () {
            const children = yield* cancelAgents(`${id}/`, "The run that started this agent has ended.").pipe(Effect.catchCause(() => promise(() => null)));
            const kept = sessions.get(id);
            sessions.delete(id);
            // After a restart the body runs again from its beginning, and until it is where it was it knows an older place.
            const session = kept && (kept.isBack || kept.server === host.serverId()) ? kept : null;
            // The run itself tells how it went when it reaches its end.
            if (outcome === "completed") return;
            const notes = outcome === "cancelled" ? yield* tellCancelled(phase, session, { id, repository: input.repository, children }) : [];
            const message = [reason ?? `The run was ${outcome}.`, ...notes].filter(Boolean).join(" ");
            yield* promise(() => host.notify(`Spartan ${input.task}: ${outcome}`, message)).pipe(Effect.catchCause(() => Effect.void));
          }).pipe(Effect.catchCause(() => Effect.void)),
      },
      Effect.fn(function* (input, run) {
        const allowed = yield* confirmRestartSetting();
        // Preparing makes a folder, so nothing is prepared after a stop here.
        const prepare = () => work.findInterruption(allowed.server, host) ?? work.prepare(input, host);
        const setup = allowed.stop || allowed.interrupted ? allowed : yield* act("prepare", promise(prepare), "settings");
        yield* T3.title(runTitle(input.task, setup.id));
        let ended = setup;
        if (setup.interrupted) ended = stop("interrupted", "T3 Code went down while this run was starting, so it stopped and started no agent.");
        if (!ended.stop) {
          const { repository, task, confirmedLimit = null } = input;
          // An automatic run ends with the second one, whose limit is another than the one confirmed here.
          const commands = { phase, command: startCommand(name, setup, input), reviewCommand: startCommand(REVIEW_WORKFLOW, setup, { repository, task }) };
          ended = yield* T3.within(setup.pool, { limit: 1 }, Effect.gen(() => enter({ run, setup, confirmedLimit }, { ...commands, server: allowed.server }, { selectProfile, conduct })));
        }
        if (ended.stop) return yield* T3.stop(stopMessage(input.task, { phase, ...ended.stop }));
        return ended;
      }),
    );

  // An exception in this file would pause the run without a word. It becomes a stop.
  function* guarded(body) {
    try {
      return yield* body;
    } catch (error) {
      return stop("unexpected", `The workflow failed. ${error?.message ?? error}`);
    }
  }

  // Each start needs a key that is new, or T3 Code gives the run that already has it.
  const startCommand = (workflow, { command }, input) =>
    `${quoted(command)} workflow start ${workflow} --key "again-$(date +%s)" --input ${quoted(JSON.stringify(input))}`;
  const quoted = (text) => (/^[\w./-]+$/.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`);

  // A server that has just started may start this run before it writes the record of itself. The run
  // belongs to the server of its first look, also when another one makes a later look.
  function* confirmRestartSetting() {
    let server = null;
    let reason = null;
    for (let i = 1; i <= SETTING_CHECKS; i += 1) {
      if (i > 1) yield* T3.sleep(`start: wait for the settings ${i}`, "15 seconds");
      const checked = yield* act(`start: restart setting ${i}`, promise(() => work.checkRestartSetting(host, server)), "settings");
      if (checked.interrupted || checked.stop || checked.off) return checked;
      server ??= checked.server;
      reason = checked.reason;
    }
    return work.unreadRestartSetting(reason);
  }

  // `session` is what a run knows besides its journal: its server, what it started with, the stage whose
  // agent is at work, and where the task is: `stageKind` with the text and the files before it, `original`.
  // Its phase, and the command of a new run, change once, after the approval of an automatic run.
  function* enter(given, start, { selectProfile, conduct }) {
    const { run, setup } = given;
    const { server } = start;
    const session = { ...start, setup, selection: null, profile: null, stage: null, stageKind: null, original: null, handoff: null, copyRegistered: false, isBack: false };
    sessions.set(run.id, session);
    const context = { ...given, session };
    const selection = yield* act("account profile", promise(() => selectProfile({ setup, server }, host)));
    if (selection.interrupted) return yield* tellInterrupted(context);
    if (selection.stop) return selection;
    Object.assign(session, { selection, profile: selection.profile });
    yield* T3.title(runTitle(setup.task, setup.id, session.profile));

    const ended = yield* guarded(conduct(context));
    if (!ended.stop) return ended;
    const { handoff, at, ...stopped } = ended.stop;
    return { stop: { ...stopped, handoff: handoff ?? session.handoff, at: at ?? session.stageKind, phase: session.phase, profile: session.profile } };
  }

  // Notes where the run is, for whatever ends it from here on.
  const enterDecision = (session, { decision, original }) => Object.assign(session, { handoff: decision.handoff, original });

  // An automatic run is on the side of the implementation from the write of the approval on, whoever finds that write.
  const enterImplementation = (session) => {
    const { selection, reviewCommand } = session;
    Object.assign(session, { phase: "implementation", stageKind: "implement", command: reviewCommand, selection: selection.implementation });
  };

  // The rest of an automatic run: only the run that recorded the approval starts the first implementation.
  function* conductAfterApproval(context, { nextHandoff }, task) {
    const { setup, session } = context;
    enterImplementation(session);
    const { server, selection } = session;
    const begun = yield* act("begin implementation", promise(() => work.beginImplementation({ setup, server, selection, handoff: nextHandoff, task }, host)));
    if (begun.interrupted) return yield* tellInterrupted(context);
    if (begun.stop) return begun;
    enterDecision(session, begun);
    session.selection = { ...selection, record: "same" };
    const ended = yield* conductStage(context, begun);
    if (ended.stop) return ended;
    session.stageKind = "review";
    return yield* conductImplementation({ ...context, confirmedLimit: null }, { label: "decide implementation", issued: begun.decision.nextHandoff });
  }

  // `label` names its decisions, because a run has every step name once. `issued` is the handoff of the first
  // review when this run made the implementation before it.
  function* conductImplementation(context, { label = "decide", issued = null } = {}) {
    const { setup, session, confirmedLimit } = context;
    const { server, selection } = session;
    let startLimits = null;
    // The review that this run recorded, which alone lets its implementer start.
    let recorded = null;
    for (let turn = 1; ; turn += 1) {
      const decided = yield* act(`${label} ${turn}`, promise(() => work.decideNext({ setup, server, confirmedLimit, startLimits, selection, recorded, issued: turn === 1 ? issued : null }, host)));
      if (decided.interrupted) return yield* tellInterrupted(context);
      if (decided.stop) return decided;
      startLimits ??= decided.limits;
      enterDecision(session, decided);
      const { action, handoff, then } = decided.decision;

      if (action === "record") {
        session.stageKind = "record";
        const made = yield* act(`${handoff} record`, promise(() => work.record({ setup, decided, server }, host)));
        if (made.interrupted) return yield* tellInterrupted(context);
        if (made.stop) return made;
        recorded = handoff;
        session.stageKind = then;
        continue;
      }
      recorded = null;
      const ended = yield* conductStage(context, decided);
      if (ended.stop) return ended;
      if (ended.outcome === "next") session.stageKind = "review";
      if (["completed", "work"].includes(ended.outcome)) return yield* announceImplementation(context, decided, ended.outcome);
    }
  }

  function* conductPlan(context) {
    const { setup, session, confirmedLimit } = context;
    const { server, selection } = session;
    let startLimits = null;
    for (let turn = 1; ; turn += 1) {
      const decided = yield* act(`decide ${turn}`, promise(() => work.decideNextPlan({ setup, confirmedLimit, startLimits, selection, server }, host)));
      if (decided.interrupted) return yield* tellInterrupted(context);
      if (decided.stop) return decided;
      startLimits ??= decided.limits;
      enterDecision(session, decided);
      const { action, handoff } = decided.decision;

      if (["approve", "arbitrate", "limit", "block"].includes(action)) {
        session.stageKind = "record";
        const applied = yield* act(`${handoff} ${action}`, promise(() => work.applyPlanOutcome({ setup, decided, server }, host)));
        if (applied.interrupted) return yield* tellInterrupted(context);
        if (applied.stop) return applied;
        return yield* selection.implementation ? conductAfterApproval(context, decided.decision, applied.task) : announcePlan(context, decided);
      }
      const ended = yield* conductStage(context, decided);
      if (ended.stop) return ended;
    }
  }

  // One agent's review, implementation, correction or closing round. A run makes it once.
  function* conductStage(context, decided) {
    const { run, session } = context;
    const { phase } = session;
    const { decision, project } = decided;
    const kind = decision.action;
    const route = kind === "review" ? project.reviewer : phase === "plan" ? project.planner : project.implementer;
    const label = stageName(decision, route);
    const seen = { key: `${run.id}/${label}`, title: threadTitle(route), child: null, threadId: null };
    // A planner works in a copy that nobody reads after a stop, so its end needs no pause.
    const stage = { ...STAGES[phase][kind], decided, route, label, seen, pauses: route.binding !== "planner" };
    if (kind === "review") stage.mode = hostDescriptor(route.host).reviewMode ?? stage.mode;
    Object.assign(session, { stage, stageKind: kind });
    const ended = yield* guarded(attempt(context, stage));
    if (ended.interrupted) return yield* tellInterrupted(context);
    if (ended.stop) return yield* halt(context, ended);
    session.stage = null;
    return ended;
  }

  // Starts the agent, watches it, and makes the checks that end the stage and save its result.
  function* attempt(context, stage) {
    const { setup, session } = context;
    const { decided, label, copies, write, check } = stage;
    const { server } = session;
    const { decision, project, original } = decided;
    let copied = { turned: null, copiedTask: null };
    if (copies) {
      copied = yield* act(`${label}: copy`, promise(() => work.prepareCopy({ setup, server, register: !session.copyRegistered }, host)), "copy");
      if (!copied.turned) return copied;
      session.copyRegistered = true;
    }
    const { turned, copiedTask } = copied;
    const { task: taskNumber, taskFile, taskPath, repository, copy } = setup;
    const brief = write({ decision, project, text: original.task, taskNumber, taskFile, taskPath, repository, copiedTask, reply: decision.reply });
    const ran = yield* runAgent(context, stage, { folder: copies ? copy : repository, brief });
    if (!ran.done) return ran;
    return yield* act(`${label}: check`, promise(() => check({ setup, decided, server, copy, copiedTask, turned, ...ran.done }, host)));
  }

  // Starts one agent in its own child workflow and watches it until it ends, stops or is interrupted.
  function* runAgent({ setup, session }, { decided, route, mode, hours, label, seen }, { folder, brief }) {
    const { phase, server, selection } = session;
    const { profile, bindings } = selection;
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
      const { runId } = yield* T3.start(agentWorkflows[phase], payload, { key: seen.key });
      return { child: runId, startedAt: host.now() };
    });
    const started = yield* act(label, start);
    if (!started.child) return started;
    seen.child = started.child;

    const limit = (hours + 0.25) * HOUR;
    const looked = yield* watch({ setup, decision: decided.decision, route, instance, profile, mode, label, server, limit, ...started }, seen);
    if (!looked.ended) return looked;
    const { outcome, reply, reason, attempts } = looked.ended;
    return outcome === "done" ? { done: { reply, attempts } } : stop("agent-failed", `The agent did not finish: ${reason}`);
  }

  function* watch(request, seen) {
    let unreadable = 0;
    for (let i = 1; ; i += 1) {
      const pause = i === 1 ? "15 seconds" : i <= 20 ? "30 seconds" : "1 minute";
      yield* T3.sleep(`${request.label}: wait ${i}`, pause);
      const looked = yield* act(`${request.label}: look ${i}`, promise(() => work.look(request, host)));
      seen.threadId = looked.threadId ?? seen.threadId;
      if (looked.unreadable === undefined) unreadable = 0;
      else if ((unreadable += 1) === UNREADABLE_LOOKS) return stop("unexpected", `T3 Code did not say how the agent is. ${looked.unreadable}`);
      if (looked.stop || looked.interrupted || looked.ended) return looked;
    }
  }

  // --- The one way out of a run that does not reach its end: a stop, an interruption or a cancellation ---

  const tellConversation = ({ seen }) => `Read its conversation in T3 Code, ${work.describeConversation(seen)}.`;
  const hasStarted = ({ seen }, children) => Boolean(seen.child || (Array.isArray(children) && children.some(({ key }) => key === seen.key)));
  const inspect = (session, ignoreReplies = []) => {
    const { setup = null, original = null, handoff = null, stageKind = null, selection = null } = session ?? {};
    return promise(() => work.inspectExit({ setup, original, handoff, stageKind, automatic: Boolean(selection?.implementation), ignoreReplies }));
  };
  // The step of the approval may not have returned, and then only the disk tells that it was written.
  const followApproval = (session, { at }) => {
    if (at === "implement" && session.phase === "plan") enterImplementation(session);
  };

  // The thread of the stage's agent, also when the run ends before a look had shown it.
  const findThread = ({ setup, stage }, children) => promise(() => (stage ? work.findThread(setup.command, stage.seen, children, host) : null));

  // Ends the agents whose key starts with `prefix`, waits, and compares. Nothing is written.
  function* leave({ session }, label, prefix, reason, ignoreReplies) {
    const { stage } = session;
    // The run does not go on from here, so what it knows is no older place any more.
    session.isBack = true;
    const end = Effect.gen(function* () {
      const children = yield* cancelAgents(prefix, reason);
      return { children, threadId: yield* findThread(session, children) };
    });
    const agents = yield* act(`${label}: stop agent`, end);
    if (stage) stage.seen.threadId ??= agents.threadId ?? null;
    const started = Boolean(stage && hasStarted(stage, agents.children));
    if (started && stage.pauses) yield* T3.sleep(`${label}: settle`, SETTLE);
    const inspected = yield* act(`${label}: check original`, inspect(session, ignoreReplies));
    followApproval(session, inspected);
    return { started, inspected, failure: agents.stop?.reason };
  }

  // A stop in a stage. What it already says of the original is not said twice.
  function* halt(context, ended) {
    const { run, session } = context;
    const { stage } = session;
    const { code, reason, at = null } = ended.stop;
    const { started, inspected, failure } = yield* leave(context, stage.label, `${run.id}/${stage.label}`, "The run stopped.", ended.keptReply ? [ended.keptReply] : []);
    const { phase, command } = session;
    const note = inspected.stop?.reason ?? inspected.note;
    const conversation = started ? tellConversation(stage) : null;
    // Not a step: T3 Code may have gone down in any of the steps above, and none comes after them.
    if (work.findInterruption(session.server, host)) {
      const why = [`T3 Code went down while the run was ending "${stage.label}".`, conversation, `It had already stopped (${code}): ${reason}`].filter(Boolean).join(" ");
      return addNotes({ stop: { ...stop("interrupted", why, { handoff: session.handoff, at: inspected.at ?? at }).stop, command } }, note, failure);
    }
    const isSaid = code === "original-changed" && inspected.changed?.length > 0 && reason.includes(inspected.changed.join(", "));
    // A stop of the plan review says nothing when nothing changed: its planner and its reviewer work in a copy.
    const isTold = isSaid || (phase === "plan" && inspected.unchanged);
    return addNotes(
      { stop: { ...stop(code, reason, { handoff: session.handoff, at }).stop, command } },
      conversation,
      inspected.stop || !isTold ? note : null,
      failure,
    );
  }

  // T3 Code went down. The task may have the last write of the run, and then that tells how it goes on.
  function* tellInterrupted(context) {
    const { run, session } = context;
    const { stage, handoff } = session;
    const { inspected, failure } = yield* leave(context, stage ? stage.label : "interrupted", `${run.id}/`, "T3 Code went down during this run.");
    const reason = stage
      ? `T3 Code went down while "${stage.label}" was at work. ${tellConversation(stage)}`
      : "T3 Code went down during this run, so it stopped and started no further agent.";
    const stopped = { stop: { ...stop("interrupted", reason, { handoff, at: inspected.at ?? null }).stop, profile: session.profile, command: session.command } };
    return addNotes(stopped, inspected.stop?.reason ?? inspected.note, failure);
  }

  // The same after the human cancelled the run, whose body is gone by then. T3's `sleep` does not exist
  // here, and Effect's own waits as well.
  const tellCancelled = (phase, session, { id, repository, children }) =>
    Effect.gen(function* () {
      const stage = session?.stage ?? null;
      const started = Boolean(stage && hasStarted(stage, children));
      if (started && stage.pauses) yield* Effect.sleep(SETTLE);
      const inspected = yield* inspect(session).pipe(Effect.catchCause(() => promise(() => ({ note: work.UNCOMPARED }))));
      if (session) followApproval(session, inspected);
      let where = null;
      if (!session) where = yield* promise(() => work.describeLastAgent({ id, repository, children }, host));
      else if (stage) {
        stage.seen.threadId ??= yield* findThread(session, children);
        where = `The run was in "${stage.label}". ${started || !children ? tellConversation(stage) : "Its agent had not started."}`;
      } else if (session.handoff) where = `The run was at ${session.handoff}, with no agent at work.`;
      const at = session ? (inspected.at ?? session.stageKind) : "unknown";
      // With nothing left in memory, an agent of the implementation tells that an automatic run was there.
      const side = session?.phase ?? children?.[0]?.phase ?? phase;
      const next = side === "implementation" ? `Next step: ${wayOn({ phase: side, at, command: session?.command })}` : stage || !session ? CHECK_OLD : null;
      return [inspected.note, where, next, formatProfileNote(session?.profile ?? null)];
    });

  // --- The end that needs nothing from the human now: they only read what was done ---

  function* announce(context, read, title, result) {
    const { setup, session } = context;
    const { server, profile } = session;
    const found = yield* act("notice", promise(read));
    if (found?.interrupted) return yield* tellInterrupted(context);
    const notice = found.stop ? `The task has its outcome in its file. ${found.stop.reason}` : found;
    const notified = yield* act("notify", promise(() => work.findInterruption(server, host) ?? host.notify(`Spartan ${setup.task}: ${title}`, notice)));
    if (notified?.interrupted) return yield* tellInterrupted(context);
    return { task: setup.task, verdict: "APPROVED", ...result, accountProfile: { alias: profile.alias, source: formatSource(profile.source) }, notice };
  }

  function announceImplementation(context, decided, outcome) {
    const { approved, number, limit } = decided.decision;
    const { setup, session } = context;
    const read = () => work.readNotice({ setup, decided, server: session.server, outcome, profile: session.profile }, host);
    return announce(context, read, outcome === "completed" ? "completed" : "approved, with work left", { handoff: approved, review: `${number} of ${limit}`, outcome });
  }

  function announcePlan(context, decided) {
    const { handoff, nextHandoff, number, limit } = decided.decision;
    const { setup, session } = context;
    const read = () => work.readPlanNotice({ setup, decided, server: session.server, profile: session.profile }, host);
    return announce(context, read, "plan approved", { handoff, nextHandoff, review: `${number} of ${limit}`, outcome: "approved" });
  }

  defineReview(REVIEW_WORKFLOW, "implementation", { selectProfile: work.selectProfile, conduct: conductImplementation });
  defineReview(PLAN_WORKFLOW, "plan", { selectProfile: work.selectPlanProfile, conduct: conductPlan });
}
