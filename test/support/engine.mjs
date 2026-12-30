// A stand-in for the T3 Code server: it runs the workflow definitions themselves, keeps the result
// of each step, replays a run after a crash and refuses what the real engine refuses. No provider,
// no `t3` command and no real waiting.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { parseAccountProfiles, readAccountProfiles } from "../../src/account-profiles.mjs";
import { agentProcesses, findSurvivor } from "../../src/processes.mjs";
import { replaceFile } from "../../src/task-store.mjs";
import { AGENT_WORKFLOW, defineWorkflows, PLAN_WORKFLOW, REVIEW_WORKFLOW } from "../../src/workflow.mjs";
import { DEFAULT_PROFILES, testCopiesRoot } from "./project.mjs";

/**
 * From one point on, such as `before task write 2`, no write of the workflow works any more, until
 * `restore`. It is a run that ends without another word in its files. With `fails: false`, the write
 * right before the point does not tell.
 */
export function loseDisk(server, point, { fails = true } = {}) {
  const { host } = server;
  const write = host.replaceFile;
  const writes = { task: 0, state: 0 };
  const disk = { lost: false, restore: () => (host.replaceFile = write) };
  const gone = () => {
    disk.lost = true;
    throw new Error("The disk is gone.");
  };
  host.replaceFile = async (file, ...rest) => {
    const kind = file.endsWith(".md") ? "task" : "state";
    const name = `${kind} write ${(writes[kind] += 1)}`;
    if (disk.lost || point === `before ${name}`) gone();
    const written = await write(file, ...rest);
    if (point === `after ${name}`) {
      if (fails) gone();
      disk.lost = true;
    }
    return written;
  };
  return disk;
}

class Crash extends Error {}
class Cancelled extends Error {}
class Stopped extends Error {}

// --- Effect, as far as the workflow uses it ---

function effect(run) {
  return {
    run,
    pipe(...changes) {
      return changes.reduce((value, change) => change(value), this);
    },
    *[Symbol.iterator]() {
      return yield this;
    },
  };
}

const Effect = {
  void: effect(async () => undefined),
  // Only for the code that T3 Code runs when a run ends, where T3's own `sleep` does not exist.
  sleep: (duration) =>
    effect(async (context) => {
      assert.ok(context.ending, "Effect.sleep was used outside onEnd");
      context.pass(duration);
    }),
  tryPromise: ({ try: start, catch: change }) =>
    effect(async () => {
      try {
        return await start();
      } catch (error) {
        throw change(error);
      }
    }),
  // A failed effect ends the generator. As in Effect, it is not thrown into it.
  gen: (body) =>
    effect(async (context) => {
      const steps = body();
      for (let next = steps.next(); ; ) {
        if (next.done) return next.value;
        next = steps.next(await next.value.run(context));
      }
    }),
  fn: (body) => (...args) => Effect.gen(() => body(...args)),
  catchCause: (recover) => (tried) =>
    effect(async (context) => {
      try {
        return await tried.run(context);
      } catch (error) {
        if (error instanceof Crash || error instanceof Cancelled) throw error;
        return recover(error).run(context);
      }
    }),
};

const Schema = {
  String: "string",
  Number: "number",
  Json: "json",
  Literal: (literal) => ({ literal }),
  Union: (types) => ({ types }),
  optional: (type) => ({ optional: type }),
  Struct: (fields) => ({ fields }),
};

const isOfType = (type, value) => {
  if (type.optional) return value === undefined || isOfType(type.optional, value);
  if (type.types) return type.types.some((one) => isOfType(one, value));
  if ("literal" in Object(type)) return value === type.literal;
  return type === "json" || typeof value === type;
};

function checkPayload({ fields }, payload) {
  for (const [name, type] of Object.entries(fields)) assert.ok(isOfType(type, payload[name]), `payload.${name}`);
}

// JSON has no undefined, and the real engine fails a step that returns one.
function checkJson(value, at = "the result") {
  if (value === undefined) throw new Error(`${at} is undefined`);
  if (value !== null && typeof value === "object") for (const [key, field] of Object.entries(value)) checkJson(field, `${at}.${key}`);
}

const AGENT_OPTIONS = ["brief", "project", "runtimeMode", "model", "title", "timeout"];
const UNITS = { second: 1000, minute: 60_000, hour: 3_600_000 };
const SERVER_PID = 100;
let launched = 0; // no two runs have the same id, not even on different servers
const turn = () => new Promise((resolve) => setImmediate(resolve));

/**
 * @param {object} options
 * @param {(options: object, api: object) => Promise<object>} options.agent The stand-in for every agent.
 * @param {string[]} [options.crashes] The points at which the server goes down, once each and in order.
 * @param {number | null} [options.survives] For how many checks an agent's process outlives a crash; null for ever.
 * @param {number | null} [options.lingers] The same after the agent's turn, with the server up: T3 Code keeps an idle agent for a while.
 */
export function createServer({ agent, crashes = [], survives = 0, lingers = 8, reviewCopiesFolder = null, profiles = DEFAULT_PROFILES, profilesFile = null }) {
  const server = {
    boot: 1,
    clock: Date.now(),
    runs: new Map(),
    threads: new Map(),
    projects: new Map(),
    projectAdds: [],
    onAddProject: null,
    points: [], // every point a crash can be asked for, in the order it was reached
    events: [], // what happened, for the assertions
    notifications: [],
    settledThreads: [],
    onSettle: null,
    beforeReturn: null, // what happens while the server is down
    cancelsAt: null, // the point at which the human cancels the run
    onReplay: null, // what happens when a step gives its kept result again, by its name
  };
  const definitions = new Map();
  const pending = [...crashes];
  const parked = new Set();
  const locks = new Map();
  let busy = 0; // agent runs that are doing something
  let processes = []; // { pid, ppid, pgid, start, command, threadId, checks }

  function crash() {
    server.boot += 1;
    pass("2 seconds");
    server.events.push("crash");
    load(); // The new process has nothing in memory of what the workflow knew.
    for (const process of processes) process.checks = survives ?? Infinity;
    for (const place of [...parked]) place.end(new Crash());
  }

  function at(point) {
    server.points.push(point);
    if (server.cancelsAt === point) server.cancelAll("Not now.");
    if (pending[0] !== point) return;
    pending.shift();
    crash();
    throw new Crash();
  }

  const pass = (duration) => {
    const [, count, unit] = duration.match(/^(\d+) (second|minute|hour)s?$/);
    server.clock += Number(count) * UNITS[unit];
  };

  const settle = async () => {
    while (busy > 0) await turn();
  };

  // Holds an agent's run until the workflow looks again, or for good.
  const park = (run, forever) => {
    busy -= 1;
    return new Promise((resolve, reject) => {
      const leave = (settled) => {
        parked.delete(place);
        busy += 1;
        settled();
      };
      const place = {
        run,
        go: () => forever || leave(resolve),
        end: (error) => leave(() => reject(error)),
      };
      parked.add(place);
    });
  };

  const alive = (context) => {
    if (context.run.cancelled) throw new Cancelled();
    if (context.boot !== server.boot) throw new Crash();
  };

  const inBody = (name, code) =>
    effect(async (context) => {
      assert.ok(!context.inStep, `${name} was called inside a step`);
      alive(context);
      const result = await code(context);
      alive(context);
      return result;
    });
  const inStep = (name, code) =>
    effect(async (context) => {
      assert.ok(context.inStep, `${name} was called outside a step`);
      alive(context);
      return code(context);
    });

  const claim = ({ names, run }, name) => {
    if (names.has(name)) throw new Error(`Two steps in workflow ${run.workflow} are named "${name}".`);
    names.add(name);
  };

  const stepOf = (run, name, kind) => {
    if (!run.steps.has(name)) run.steps.set(name, { name, kind, status: "running", attempts: 0, detail: null, threadId: null });
    return run.steps.get(name);
  };

  const T3 = {
    title: (text) =>
      inBody("title", async ({ run }) => {
        run.title = text;
      }),
    stop: (reason) =>
      inBody("stop", async () => {
        throw new Stopped(reason);
      }),

    step: {
      try: (name, options, work) =>
        inBody(`step ${name}`, async (context) => {
          assert.deepEqual(Object.keys(options), ["returns"]);
          claim(context, name);
          const { run } = context;
          if (run.journal.has(name)) {
            server.onReplay?.(name);
            return structuredClone(run.journal.get(name));
          }
          at(`before ${name}`);
          const step = stepOf(run, name, "step");
          step.attempts += 1;
          let result;
          try {
            const value = await work.run({ ...context, inStep: true });
            checkJson(value);
            result = { outcome: "done", value: structuredClone(value) };
          } catch (error) {
            if (error instanceof Crash || error instanceof Cancelled) throw error;
            result = { outcome: "failed", reason: error.message };
          }
          alive(context);
          // After the effect, before its result is kept.
          at(`lost ${name}`);
          run.journal.set(name, result);
          server.events.push(`step ${name}`);
          step.status = "completed";
          return structuredClone(result);
        }),
    },

    sleep: (name, duration) =>
      inBody(`sleep ${name}`, async (context) => {
        claim(context, name);
        if (context.run.journal.has(name)) return;
        pass(duration);
        await settle();
        for (const place of [...parked]) place.go();
        await settle();
        alive(context);
        context.run.journal.set(name, true);
      }),

    within: (pool, { limit }, body) =>
      effect(async (context) => {
        assert.equal(limit, 1);
        while (locks.has(pool) && locks.get(pool) !== context.run) await turn();
        locks.set(pool, context.run);
        try {
          const value = await body.run(context);
          locks.delete(pool);
          return value;
        } catch (error) {
          if (!(error instanceof Crash)) locks.delete(pool);
          throw error;
        }
      }),

    agent: {
      try: (name, options) =>
        inBody(`agent ${name}`, async (context) => {
          for (const key of Object.keys(options)) assert.ok(AGENT_OPTIONS.includes(key), `an agent takes no option "${key}"`);
          assert.notEqual(options.runtimeMode, "full-access");
          claim(context, name);
          const { run } = context;
          if (run.journal.has(name)) return run.journal.get(name);
          const step = stepOf(run, name, "agent");
          const result = step.attempts > 0 ? { outcome: "failed", reason: "the agent's turn was stopped: cancelled" } : await startAgent(context, step, options);
          alive(context);
          run.journal.set(name, result);
          Object.assign(step, { status: result.outcome === "done" ? "completed" : "failed", detail: result.reason ?? null });
          return result;
        }),
    },

    start: (definition, payload, options) =>
      inStep("start", async () => {
        assert.deepEqual(Object.keys(options), ["key"]);
        return { runId: launch(definition, payload, options.key).id };
      }),
    runs: ({ workflow, keyPrefix }) =>
      inStep("runs", async () =>
        [...server.runs.values()]
          .filter((run) => run.workflow === workflow.name && run.key.startsWith(keyPrefix))
          .map(({ id, key, status }) => ({ id, key, status })),
      ),
    cancel: (id, reason) =>
      inStep("cancel", async ({ run: caller }) => {
        assert.notEqual(id, caller.id, "a run cannot cancel itself");
        const run = server.runs.get(id);
        if (run.ended) return;
        run.cancelled = true;
        run.detail = reason;
        server.events.push(`cancel ${run.key.split("/").at(-1)}`);
        for (const step of run.steps.values()) {
          if (step.kind !== "agent" || step.status !== "running") continue;
          Object.assign(step, { status: "failed", detail: "cancelled" });
          // Nobody can answer the agent any more.
          if (step.threadId) server.threads.get(step.threadId).thread.pendingRequestCount = 0;
        }
        for (const place of [...parked]) if (place.run === run) place.end(new Cancelled());
        await run.done;
      }),

    workflow: (name, options, body) => {
      assert.deepEqual(options.resumeAfter, [], "a paused run must not resume by itself");
      const definition = { name, options, body };
      definitions.set(name, definition);
      return definition;
    },
  };

  // One try of an agent: 0 is the first, and 1 the one that T3 Code makes by itself after its turn died.
  // The thread of each follows from the run, the step and the number, as in T3 Code 0.1.18.
  function makeTry({ run }, step, options, number) {
    step.attempts += 1;
    const threadId = `workflow:${createHash("sha256").update(`${run.id}/${step.name}/${number}`).digest("hex")}`;
    const pid = 1000 + server.threads.size * 10;
    const thread = {
      threadId,
      title: options.title,
      providerInstanceId: options.model.instanceId,
      model: options.model.model,
      runtimeMode: options.runtimeMode,
      pendingRequestCount: 0,
      status: "running",
    };
    const messages = [];
    server.threads.set(threadId, { thread, messages, options, step: step.name });
    step.threadId = threadId;
    const command =
      options.runtimeMode === "auto-accept-edits"
        ? "/opt/codex app-server"
        : options.title?.includes("(antigravity ")
          ? "/opt/agy acp"
          : "/opt/claude";
    const process = { pid, ppid: SERVER_PID, pgid: pid, start: server.clock, command, threadId, checks: Infinity };
    processes.push(process);
    return { process, thread, messages };
  }

  async function startAgent(context, step, options) {
    const { run } = context;
    let { process, thread, messages } = makeTry(context, step, options, 0);
    server.events.push(`agent ${step.name}`);
    try {
      return await agent(options, {
        server,
        step,
        thread,
        messages,
        /** The turn died, and T3 Code tries again on another thread. */
        tryAgain: () => {
          thread.status = "idle";
          process.checks = lingers ?? Infinity;
          ({ process, thread, messages } = makeTry(context, step, options, 1));
          return thread;
        },
        at: async (point) => {
          alive(context);
          at(`agent ${step.name}: ${point}`);
        },
        wait: () => park(run, false),
        waitForever: () => park(run, true),
      });
    } catch (error) {
      if (error instanceof Crash || error instanceof Cancelled) throw error;
      return { outcome: "failed", reason: error.message };
    } finally {
      if (context.boot === server.boot) process.checks = lingers ?? Infinity;
      thread.status = "idle";
      server.events.push(`agent ended ${step.name}`);
    }
  }

  function launch(definition, payload, key) {
    const known = [...server.runs.values()].find((run) => run.workflow === definition.name && run.key === key);
    if (known) return known;
    checkPayload(definition.options.payload, payload);
    const run = {
      id: `run-${(launched += 1)}`,
      workflow: definition.name,
      key,
      payload: structuredClone(payload),
      title: null,
      status: "running",
      detail: null,
      result: null,
      journal: new Map(),
      steps: new Map(),
      cancelled: false,
      ended: false,
    };
    server.runs.set(run.id, run);
    run.done = execute(definition, run);
    return run;
  }

  async function execute(definition, run) {
    const isAgent = ![REVIEW_WORKFLOW, PLAN_WORKFLOW].includes(definition.name);
    if (isAgent) busy += 1;
    try {
      for (;;) {
        definition = definitions.get(run.workflow);
        const context = { run, boot: server.boot, names: new Set(), inStep: false };
        try {
          // The agent's run is there, and nothing of its body has happened yet.
          if (isAgent && run.journal.size === 0) at(`begin ${run.key.split("/").at(-1)}`);
          run.result = (await definition.body(structuredClone(run.payload), { id: run.id }).run(context)) ?? null;
          run.status = "completed";
        } catch (error) {
          if (error instanceof Crash) {
            if (!isAgent) await server.beforeReturn?.();
            // The agents' runs come back first, which is the order that would hurt most.
            if (!isAgent) await settle();
            continue;
          }
          run.status = error instanceof Stopped ? "stopped" : error instanceof Cancelled ? "cancelled" : "paused";
          if (!(error instanceof Cancelled)) run.detail = error.message;
        }
        break;
      }
      // A run that was cancelled while the server was down gives its place in the queue back too.
      for (const [pool, holder] of locks) if (holder === run) locks.delete(pool);
      // T3 Code runs it again from its beginning when the server goes down before it ends.
      while (run.status !== "paused" && definition.options.onEnd) {
        const context = { run: { ...run, cancelled: false }, boot: server.boot, names: new Set(), inStep: true, ending: true, pass };
        try {
          await definitions.get(run.workflow).options.onEnd(run.payload, { id: run.id, outcome: run.status, reason: run.detail ?? undefined }).run(context);
          break;
        } catch (error) {
          if (!(error instanceof Crash)) throw error;
          await server.beforeReturn?.();
        }
      }
      run.ended = run.status !== "paused";
    } finally {
      if (isAgent) busy -= 1;
    }
  }

  const fakeSystem = {
    supported: true,
    list: async () => {
      processes = processes.filter(({ checks }) => checks > 0);
      const listed = processes.map((process) => ({ ...process }));
      for (const process of processes) process.checks -= 1;
      return listed;
    },
    withThread: async (threadId) => processes.filter((process) => process.threadId === threadId).map(({ pid }) => pid),
    foldersOf: async () => new Map(),
  };

  const host = {
    serverId: () => `server-${server.boot}`,
    now: () => server.clock,
    reviewCopiesFolder: async () => reviewCopiesFolder ?? testCopiesRoot(),
    addProject: async (command, folder, title) => {
      server.projectAdds.push({ command, folder, title });
      if (server.onAddProject) return server.onAddProject({ command, folder, title, server });
      if (server.projects.has(folder)) {
        const error = new Error(`Command failed: ${command} project add ${folder} --title ${title}\nAn active project already exists for ${folder}`);
        error.code = 1;
        error.stderr = `An active project already exists for ${folder}\n`;
        throw error;
      }
      server.projects.set(folder, title);
    },
    restartSetting: async () => ({ on: false }),
    accountProfiles: async () =>
      profilesFile !== null
        ? readAccountProfiles(profilesFile)
        : typeof profiles === "string"
          ? parseAccountProfiles(profiles)
          : parseAccountProfiles(JSON.stringify(profiles)),
    showRun: async (command, id, options) => {
      const { status, detail, result, steps } = server.runs.get(id);
      return structuredClone({ run: { runId: id, status, detail, result }, steps: [...steps.values()] });
    },
    showThread: async (command, id, options) => {
      const { thread, messages } = server.threads.get(id);
      return structuredClone({ thread, messages, error: null });
    },
    settleThread: async (command, id, options) => {
      server.settledThreads.push(id);
      server.events.push(`settle ${id}`);
      const record = server.threads.get(id);
      if (server.onSettle) return server.onSettle(id, { server, record, timeout: options?.timeout, processes: processes.filter((p) => p.threadId === id) });
      if (record?.thread?.status === "running" || record?.thread?.activeRunId) {
        throw new Error(`Thread ${id} is still running. Stop it before settling.`);
      }
      for (const process of processes) {
        if (process.threadId === id && process.checks !== Infinity) process.checks = Math.min(process.checks, 1);
      }
      return { threadId: id, settled: true };
    },
    agentProcesses: (request) => agentProcesses({ ...request, serverPid: SERVER_PID }, fakeSystem),
    findSurvivor: (request) => {
      server.events.push("confirm the end");
      return findSurvivor(request, fakeSystem);
    },
    notify: async (title, message) => {
      server.notifications.push({ title, message });
    },
    // The writes of the workflow, numbered for each file. A crash can come right before and right
    // after each one.
    replaceFile: async (file, ...rest) => {
      const kind = file.endsWith(".md") ? "task" : "state";
      const name = `${kind} write ${(writes[kind] += 1)}`;
      at(`before ${name}`);
      const written = await replaceFile(file, ...rest);
      if (written) server.events.push(name);
      at(`after ${name}`);
      return written;
    },
  };
  const writes = { task: 0, state: 0 };

  server.host = host;
  const load = () => defineWorkflows({ T3, Effect, Schema }, host);
  load();

  let started = 0;
  /** Starts a run, as the human would, without waiting for it. */
  server.begin = (payload) => launch(definitions.get(REVIEW_WORKFLOW), payload, `human-${(started += 1)}`);
  /** Starts a run and waits until it ends. */
  server.start = async (payload) => {
    const run = server.begin(payload);
    await run.done;
    return run;
  };
  /** Starts a plan review run without waiting for it. */
  server.beginPlan = (payload) => launch(definitions.get(PLAN_WORKFLOW), payload, `human-plan-${(started += 1)}`);
  /** Starts a plan review run and waits until it ends. */
  server.startPlan = async (payload) => {
    const run = server.beginPlan(payload);
    await run.done;
    return run;
  };
  /** Cancels the runs that the human started, as the human would. */
  server.cancelAll = (reason) => {
    for (const run of server.runs.values()) {
      if ([REVIEW_WORKFLOW, PLAN_WORKFLOW].includes(run.workflow)) Object.assign(run, { cancelled: true, detail: reason });
    }
  };
  /** Asks for one more crash, for a server that already worked without any. */
  server.crashAt = (point) => pending.push(point);
  /** Adds the ended run of an agent that gave no answer, as T3 Code keeps it. */
  server.addAgentRun = (key) => {
    const id = `run-${(launched += 1)}`;
    const step = { name: key.split("/").at(-1), kind: "agent", status: "cancelled", attempts: 1, detail: null, threadId: "workflow:0" };
    server.runs.set(id, { id, workflow: AGENT_WORKFLOW, key, status: "cancelled", detail: null, result: null, steps: new Map([[step.name, step]]), ended: true });
  };
  server.working = () => [...server.runs.values()].filter((run) => !run.ended);
  /** Whether a process of an implementer is there, and the human who ends every process. */
  server.hasImplementer = () => processes.some(({ checks, command }) => checks > 0 && !command.includes("codex"));
  server.endProcesses = () => {
    processes = [];
    survives = 0;
    lingers = 0;
  };
  return server;
}
