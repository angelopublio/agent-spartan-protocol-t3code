// `Implementation start: automatic`: one run of `spartan-plan-review` goes from the plan review to the end of
// the implementation review. What it checks before any agent, how the first implementation ends, and what
// is left when the run stops, is cancelled or loses T3 Code at any point of it.

import assert from "node:assert/strict";
import fs, { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { describe, it } from "node:test";

import { awaitsImplementation, parseTask, sectionText } from "../src/task-file.mjs";
import { hashOf } from "../src/task-store.mjs";
import { finishByHand, setFields, summaryText } from "./support/agents.mjs";
import { createServer } from "./support/engine.mjs";
import { automaticStandIns, makePlanProject, PLAN_FREEZE, PLAN_PROFILES, planAgentsFile, planLimitChange } from "./support/plan.mjs";
import { git, limitChange, replyText, TASK_PATH } from "./support/project.mjs";

const CLAUDE = "Claude Code | example | claude-opus-5-6 | high";
const ANTIGRAVITY = "Antigravity | example | gemini-4-neon | high";
const FIRST = "HX-003 implementer";
const HEADINGS = [
  "### Plan review 1 of 3, HX-001: CHANGES_REQUESTED",
  "### Plan review 2 of 4, HX-002: APPROVED",
  "### Implementation review 1 of 3, HX-004: CHANGES_REQUESTED",
  "### Implementation review 2 of 3, HX-005: APPROVED",
];
const AGENTS = [
  "HX-001 reviewer.plan 1 of 3",
  "HX-001 planner 1 of 3",
  "HX-002 reviewer.plan 2 of 4",
  FIRST,
  "HX-004 reviewer.implementation 1 of 3",
  "HX-004 implementer 1 of 3",
  "HX-005 reviewer.implementation 2 of 3",
  "HX-006 implementer 2 of 3",
];
// The limit that the human confirms here is the one of the plan.
const LIMITS = [PLAN_FREEZE, planLimitChange(3, 4, 2, 0)];
const WAY = /The plan is approved, and its implementer handoff is still pending in the task\. Finish the implementation: .+only then start a run of `spartan-implementation-review`, which reviews\./;

const agentsIn = (events) => events.filter((event) => event.startsWith("agent HX")).map((event) => event.slice(6));
const writesIn = (events) => events.filter((event) => /^(task|record) write/.test(event));
const headingsOf = (text) => parseTask(text).entries.map(({ heading }) => heading);
const recordOf = ({ profileFile }) => readFile(profileFile, "utf8").then(JSON.parse, () => null);

/** A project whose plan waits for its first review, with nothing implemented or uncommitted unless `isClean` is false. */
async function setup(t, { agents = {}, task = {}, plan = ["CHANGES_REQUESTED", "APPROVED"], implementation = ["CHANGES_REQUESTED", "APPROVED"], on = {}, onPlan = {}, isClean = true, profiles = PLAN_PROFILES } = {}) {
  const project = await makePlanProject(t, { agents: planAgentsFile({ start: "automatic", implementer: CLAUDE, ...agents }), task: { limits: LIMITS, ...task } });
  if (isClean) {
    await git(project.repository, "checkout", "-q", "HEAD", "--", "src/last-items.mjs");
    await git(project.repository, "add", "-A");
    await git(project.repository, "commit", "-qm", "everything");
  }
  const bind = (points) => Object.fromEntries(Object.entries(points).map(([point, action]) => [point, (request) => action({ ...request, project })]));
  const server = createServer({ agent: automaticStandIns({ plan: { verdicts: plan, on: bind(onPlan) }, implementation: { verdicts: implementation, on: bind(on) } }), profiles });
  return { project, server, input: { ...project.input, confirmedLimit: 4 } };
}

/** The same with only the approval before the first implementation, whose handoff is then HX-002. */
const setupShort = (t, options = {}) => setup(t, { plan: ["APPROVED"], implementation: ["APPROVED"], ...options });
const SHORT = "HX-002 implementer";

/** The command of a notice: its workflow and its input. */
function commandOf(message) {
  const [, workflow, input] = message.match(/Command: t3 workflow start (\S+) --key "again-\$\(date \+%s\)" --input '(\{.+?\})'/) ?? [];
  return workflow ? { workflow, input: JSON.parse(input) } : null;
}

describe("the whole run", { concurrency: 4 }, () => {
  for (const [name, implementer, mode] of [["Claude Code", CLAUDE, "claude-instance"], ["Antigravity", ANTIGRAVITY, "agy-instance"]]) {
    it(`with ${name} as the implementer: from a pending plan review to a completed task, with one notification`, async (t) => {
      let seen = null;
      const look = async ({ project, options }) => void (seen = { text: await project.readTask(), record: await recordOf(project), brief: options.brief });
      const { project, server, input } = await setup(t, { agents: { implementer }, on: { "implementer: start": look } });
      const head = await git(project.repository, "rev-parse", "HEAD");
      const run = await server.startPlan(input);
      assert.equal(run.status, "completed", run.detail);
      assert.deepEqual(agentsIn(server.events), AGENTS);
      const text = await project.readTask();
      const { meta, problems } = parseTask(text);
      assert.deepEqual([problems, meta.status, headingsOf(text)], [[], "completed", HEADINGS]);
      assert.equal(await git(project.repository, "rev-parse", "HEAD"), head);

      // Each stage has a new conversation, and only the copies are not the real checkout.
      const threads = [...server.threads.values()];
      assert.equal(threads.length, AGENTS.length);
      const first = threads.find(({ step }) => step === FIRST);
      assert.deepEqual([first.options.project, first.options.timeout, first.thread.runtimeMode, first.thread.providerInstanceId], [project.repository, "3 hours", "auto", mode]);
      assert.deepEqual(threads.filter(({ options }) => options.project === project.repository).map(({ step }) => step), AGENTS.filter((one) => one.includes("implementer")));

      // The account profile record is there before the implementer starts, and says what the run uses.
      assert.deepEqual(Object.keys(seen.record.phases.implementation).sort(), ["implementer", "reviewer.implementation"]);
      assert.equal(seen.record.phases.implementation.implementer.instanceId, mode);

      assert.deepEqual(server.notifications.map(({ title }) => title), ["Spartan 0002: completed"]);
      assert.deepEqual([run.result.handoff, run.result.review, run.result.outcome], ["HX-005", "2 of 3", "completed"]);

      // Until the first implementation ends, the task is the one that manual mode leaves, also on a checkout with changes.
      const manual = await setup(t, { agents: { implementer, start: "manual" }, isClean: false });
      const ended = await manual.server.startPlan(manual.input);
      assert.equal(ended.status, "completed", ended.detail);
      assert.equal(await manual.project.readTask(), seen.text);
      assert.deepEqual(agentsIn(manual.server.events), AGENTS.slice(0, 3));
      assert.equal(await recordOf(manual.project), null);
      assert.deepEqual(manual.server.notifications.map(({ title }) => title), ["Spartan 0002: plan approved"]);

      // The brief is the workflow's own, and names no review.
      assert.match(seen.brief, /^Act as implementer\. Implement the approved plan of a task\./);
      assert.match(seen.brief, /^Handoff: HX-003\nRole: implementer\nPermission: writable, in the code repository only\nVerdict: APPROVED for the plan, already recorded$/m);
      assert.match(seen.brief, /- Do not commit, push,.+[\s\S]+SPARTAN-END: HX-003[\s\S]+is one that the task keeps for a person or a later round, which the summary names\./);
      assert.doesNotMatch(seen.brief, /^Review: |update the same task file/m);
    });
  }

  it("a task that records an implementation limit change stops for the human after the first implementation", async (t) => {
    const { project, server, input } = await setupShort(t, { task: { limits: [...LIMITS, limitChange(3, 5, 2, 0)] } });
    const run = await server.startPlan(input);
    assert.match(run.detail, /HX-003: stopped \(confirmation\).+latest implementation limit in the task is yours/);
    assert.deepEqual(agentsIn(server.events), ["HX-001 reviewer.plan 1 of 3", SHORT]);
    const { meta } = parseTask(await project.readTask());
    assert.deepEqual([meta.phase, meta.next_role, meta.next_handoff_id], ["reviewing", "reviewer", "HX-003"]);
    assert.equal((await server.start({ ...project.input, confirmedLimit: 5 })).status, "completed");
  });
});

/** A run that stopped before any agent and wrote nothing. */
async function stopsAtStart({ project, server, input }, code, reason) {
  const text = await project.readTask();
  const record = await recordOf(project);
  const run = await server.startPlan(input);
  assert.equal(run.status, "stopped");
  assert.match(run.detail, new RegExp(`stopped \\(${code}\\)`));
  assert.match(run.detail, reason);
  assert.deepEqual([agentsIn(server.events), writesIn(server.events)], [[], []]);
  assert.equal(await project.readTask(), text);
  assert.deepEqual(await recordOf(project), record);
  return run.detail;
}

describe("before the first agent, everything that stops an implementation review stops the run", { concurrency: 4 }, () => {
  const without = { default: "example", profiles: { example: { "Claude Code": "claude-instance", Antigravity: "agy-instance" } } };
  const other = async ({ project }) => {
    const bindings = { "reviewer.implementation": { host: "Codex", instanceId: "codex-instance" }, implementer: { host: "Claude Code", instanceId: "another-instance" } };
    await mkdir(path.dirname(project.profileFile), { recursive: true });
    await writeFile(project.profileFile, `${JSON.stringify({ taskPath: project.taskFile.slice(project.opsRoot.length + 1), alias: "example", phases: { implementation: bindings } })}\n`);
  };
  const cases = {
    "two lines `Implementation start`": [{ agents: { start: ["automatic", "manual"] } }, "route", /`automatic`, `manual`/],
    "another value of it": [{ agents: { start: "yes" } }, "route", /`automatic`, `manual`/],
    "an implementer that is not supported": [{ agents: { implementer: "Grok Build | example | grok-4.7 | high" } }, "route", /"implementer" is bound to Grok Build/],
    "no row for the implementation reviewer": [{ agents: { reviewerImpl: null } }, "route", /reviewer\.implementation/],
    "a model of no known vendor": [{ agents: { implementer: "Antigravity | example | model-x | high" } }, "route", /vendor cannot be resolved/],
    "another value of `Mid-task changes allowed`": [{ agents: { changes: "all" } }, "route", /Mid-task changes allowed/],
    "a host with no account": [{ profiles: without }, "account-profile", /Codex/],
    "another account in the task's record": [{}, "account-profile-changed", /./, other],
  };
  for (const [name, [options, code, reason, before]] of Object.entries(cases)) {
    it(name, async (t) => {
      const made = await setup(t, options);
      await before?.(made);
      await stopsAtStart(made, code, reason);
    });
  }

  it("with `manual`, none of the implementation side is asked for", async (t) => {
    const { server, input } = await setupShort(t, { agents: { start: "manual", implementer: "Grok Build | example | grok-4.7 | high", changes: "all" }, profiles: without });
    assert.equal((await server.startPlan(input)).status, "completed");
  });
});

it("the accounts of both sides come from one reading of the registry, also when it changes right after it", async (t) => {
  const { example } = PLAN_PROFILES.profiles;
  const later = Object.fromEntries(Object.entries(example).map(([host, id]) => [host, `later-${id}`]));
  const { project, server, input } = await setup(t, { agents: { profile: "", implementer: "Claude Code |  | claude-opus-5-6 | high" }, profiles: { default: "example", profiles: { example, later } } });
  const { accountProfiles } = server.host;
  let reads = 0;
  server.host.accountProfiles = async () => {
    const result = await accountProfiles();
    reads += 1;
    if (reads > 1) result.registry.defaultProfile = "later";
    return result;
  };
  const run = await server.startPlan(input);
  assert.equal(run.status, "completed", run.detail);
  assert.equal(reads, 1);
  assert.deepEqual([...new Set([...server.threads.values()].map(({ options }) => options.model.instanceId))].sort(), Object.values(example).sort());
  assert.deepEqual([(await recordOf(project)).alias, run.result.accountProfile.alias], ["example", "example"]);
});

describe("an implementation reply that is stored before the first implementation", { concurrency: 4 }, () => {
  // The reply of the review that would come first, for code that nobody has written yet.
  const early = (project) => project.storeReply("HX-003", "APPROVED", { execution: "Codex, gpt-6.3-astra, high, OpenAI", withProfile: false });

  it("stops the run before the first agent, and the reply stays", async (t) => {
    const made = await setupShort(t, { agents: { changes: "hosts and account profile" } });
    await early(made.project);
    const reply = await readFile(made.project.replyFile("HX-003"), "utf8");
    await stopsAtStart(made, "state", /implementation replies are already stored in .+: HX-003\. .+the run did not go on/);
    assert.equal(await readFile(made.project.replyFile("HX-003"), "utf8"), reply);
  });

  it("stops the run before the first implementer when it appears during the plan review, and the reply stays", async (t) => {
    const { project, server, input } = await setupShort(t, { onPlan: { "reviewer: working": ({ project: at }) => early(at) } });
    const run = await server.startPlan(input);
    assert.match(run.detail, /HX-002: stopped \(state\)\. .+already stored in .+: HX-003\./);
    assert.match(run.detail, WAY);
    assert.deepEqual([agentsIn(server.events), writesIn(server.events)], [["HX-001 reviewer.plan 1 of 3"], ["task write 1"]]);
    assert.ok(awaitsImplementation(parseTask(await project.readTask())));
    assert.deepEqual([await recordOf(project), await project.replies()], [null, ["HX-003-implementation-review.txt"]]);
  });

  // The write that ends the first implementation is the second one of the run, and it issues HX-003.
  const afterTheEnd = ({ project, server }) => {
    const { replaceFile } = server.host;
    let count = 0;
    server.host.replaceFile = async (...request) => {
      const written = await replaceFile(...request);
      if ((count += 1) === 2) await early(project);
      return written;
    };
  };
  for (const [name, limits, confirmed] of [["", LIMITS, {}], [", also when a limit change would stop the run there", [...LIMITS, limitChange(3, 5, 2, 0)], { confirmedLimit: 5 }]]) {
    it(`stops the run before the first review when it appears right after the implementation${name}`, async (t) => {
      const made = await setupShort(t, { task: { limits } });
      const { project, server, input } = made;
      afterTheEnd(made);
      const run = await server.startPlan(input);
      assert.match(run.detail, /HX-003: stopped \(state\)\. The first implementation has just ended, .+already stored in .+: HX-003\..+move them out of that folder\. The new run after that is one of `spartan-implementation-review`\./);
      assert.doesNotMatch(run.detail, /spartan-plan-review/);
      assert.deepEqual([agentsIn(server.events), writesIn(server.events)], [["HX-001 reviewer.plan 1 of 3", SHORT], ["task write 1", "task write 2"]]);
      const text = await project.readTask();
      assert.deepEqual([parseTask(text).meta.next_handoff_id, headingsOf(text).length], ["HX-003", 1]);
      assert.deepEqual(await project.replies(), ["HX-003-implementation-review.txt"]);

      // Once a person moved it away, a new run makes the review.
      await rm(project.replyFile("HX-003"));
      const from = server.events.length;
      const again = await server.start({ ...project.input, ...confirmed });
      assert.equal(again.status, "completed", again.detail);
      assert.match(agentsIn(server.events.slice(from))[0], /^HX-003 reviewer\.implementation 1 of /);
    });
  }

  // One at a time, because each one replaces `readdir` for the whole process.
  describe("that appears during the first decision after it", { concurrency: 1 }, () => {
    // That decision lists the folder twice: for the picture of the original, and for what it decides.
    const moments = {
      "between its two listings of the folder": [1, /stopped \(state\)\. The first implementation has just ended/, []],
      "after both of them": [2, /stopped \(original-changed\)\..+: the stored replies\./, ["HX-003 reviewer.implementation 1 of 3"]],
    };
    for (const [name, [listing, reason, reviewers]] of Object.entries(moments)) {
      it(`is never recorded: ${name}`, async (t) => {
        const { project, server, input } = await setupShort(t);
        const { replaceFile } = server.host;
        const { readdir } = fs;
        let writes = 0;
        let listings = 0;
        server.host.replaceFile = async (...request) => {
          const written = await replaceFile(...request);
          writes += 1;
          return written;
        };
        t.after(() => {
          fs.readdir = readdir;
          syncBuiltinESMExports();
        });
        fs.readdir = async (folder, ...options) => {
          const isCounted = folder === project.repliesFolder && writes === 2;
          try {
            return await readdir(folder, ...options);
          } finally {
            if (isCounted && (listings += 1) === listing) await early(project);
          }
        };
        syncBuiltinESMExports();

        const run = await server.startPlan(input);
        assert.match(run.detail, reason);
        assert.deepEqual([agentsIn(server.events), writesIn(server.events)], [["HX-001 reviewer.plan 1 of 3", SHORT, ...reviewers], ["task write 1", "task write 2"]]);
        const text = await project.readTask();
        assert.deepEqual([parseTask(text).meta.next_handoff_id, headingsOf(text).length], ["HX-003", 1]);
        assert.ok((await project.replies()).includes("HX-003-implementation-review.txt"));
      });
    }
  });
});

describe("the account profile record that changes during the plan review", { concurrency: 4 }, () => {
  const bindings = { "reviewer.implementation": { host: "Codex", instanceId: "codex-instance" }, implementer: { host: "Claude Code", instanceId: "claude-instance" } };
  const recordText = (alias, implementation = bindings) => `${JSON.stringify({ version: 2, taskPath: TASK_PATH, alias, phases: { implementation } })}\n`;
  const write = async (project, text) => {
    await mkdir(path.dirname(project.profileFile), { recursive: true });
    await writeFile(project.profileFile, text);
  };
  /** One run whose record is the matching one when it starts, and is changed while the plan reviewer works. */
  async function runWith(t, change, agents = {}) {
    const made = await setupShort(t, { agents, onPlan: { "reviewer: working": ({ project }) => change(project) } });
    await write(made.project, recordText("example"));
    return { ...made, run: await made.server.startPlan(made.input) };
  }

  it("a record that is gone is written again before the first implementer", async (t) => {
    const { project, run } = await runWith(t, (at) => rm(at.profileFile));
    assert.equal(run.status, "completed", run.detail);
    assert.equal(await readFile(project.profileFile, "utf8"), recordText("example"));
  });

  const others = {
    "another alias": [recordText("other"), /bound to account profile "other", not "example"/],
    "another host": [recordText("example", { ...bindings, implementer: { host: "Antigravity", instanceId: "agy-instance" } }), /bound to Antigravity for "implementer", not Claude Code/],
    "no valid text": ["{", /not valid JSON/],
  };
  for (const [name, [text, reason]] of Object.entries(others)) {
    it(`a record with ${name} stops the run before the first implementer, and stays`, async (t) => {
      const { project, server, run } = await runWith(t, (at) => write(at, text));
      assert.match(run.detail, /HX-002: stopped \(account-profile-changed\)/);
      assert.match(run.detail, reason);
      assert.match(run.detail, WAY);
      assert.deepEqual([agentsIn(server.events), writesIn(server.events)], [["HX-001 reviewer.plan 1 of 3"], ["task write 1"]]);
      assert.equal(await readFile(project.profileFile, "utf8"), text);
    });
  }

  it("another host is replaced when `Mid-task changes allowed` is `hosts`", async (t) => {
    const { project, run } = await runWith(t, (at) => write(at, others["another host"][0]), { changes: "hosts" });
    assert.equal(run.status, "completed", run.detail);
    assert.equal(await readFile(project.profileFile, "utf8"), recordText("example"));
  });
});

describe("changes that are not committed", { concurrency: 4 }, () => {
  it("a changed, a staged, a deleted and an untracked file are named, and an ignored one is not", async (t) => {
    const made = await setup(t);
    const { repository } = made.project;
    await writeFile(path.join(repository, "src/other.mjs"), "changed\n");
    await rm(path.join(repository, "src/new.mjs"));
    await writeFile(path.join(repository, "src/staged now.mjs"), "staged\n");
    await git(repository, "add", "src/staged now.mjs");
    await mkdir(path.join(repository, "notes"));
    await writeFile(path.join(repository, "notes/é.md"), "untracked\n");
    const detail = await stopsAtStart(made, "uncommitted", /has 4 changes that are not committed: .+`\. Account profile/);
    for (const name of ["src/other.mjs", "src/new.mjs", "src/staged now.mjs", "notes/é.md"]) assert.ok(detail.includes(`\`${name}\``), `${name}: ${detail}`);
    assert.doesNotMatch(detail, /node_modules|Command:/);
    assert.match(detail, /Next step: Commit or put away the changes that the reason above names, or set the line `Implementation start` to `manual`, and start a new run\.$/);
  });

  it("ten files are named and the others are counted, and one change is told as one", async (t) => {
    const made = await setup(t);
    const names = Array.from({ length: 12 }, (_, i) => `new-${String(i + 1).padStart(2, "0")}.txt`);
    for (const name of names) await writeFile(path.join(made.project.repository, name), "x\n");
    const listed = names.slice(0, 10).map((name) => `\`${name}\``).join(", ");
    await stopsAtStart(made, "uncommitted", new RegExp(`has 12 changes that are not committed: ${listed.replaceAll(".", "\\.")}, and 2 more\\.`));
    for (const name of names.slice(1)) await rm(path.join(made.project.repository, name));
    await stopsAtStart(made, "uncommitted", /has 1 change that is not committed: `new-01\.txt`\./);
  });

  it("long names are listed whole, as many as fit, and the others are still counted", async (t) => {
    const made = await setup(t);
    const names = Array.from({ length: 12 }, (_, i) => `${String(i + 1).padStart(2, "0")}-${"long".repeat(25)}.txt`);
    for (const name of names) await writeFile(path.join(made.project.repository, name), "x\n");
    const detail = await stopsAtStart(made, "uncommitted", /has 12 changes that are not committed: /);
    const [, listed, left] = detail.match(/not committed: (.+), and (\d+) more\. Account profile/);
    const shown = listed.split(", ").map((name) => name.slice(1, -1));
    assert.ok(shown.length > 1 && shown.length < 10, detail);
    assert.deepEqual(shown, names.slice(0, shown.length));
    assert.equal(Number(left), names.length - shown.length);
    for (const name of names) await rm(path.join(made.project.repository, name));

    const deep = path.join(...Array.from({ length: 4 }, () => "d".repeat(220)));
    await mkdir(path.join(made.project.repository, deep), { recursive: true });
    await writeFile(path.join(made.project.repository, deep, "a.txt"), "x\n");
    await stopsAtStart(made, "uncommitted", /has 1 change that is not committed\. No path is short enough to be named here: `git status` lists them\./);
    await writeFile(path.join(made.project.repository, "short.txt"), "x\n");
    await stopsAtStart(made, "uncommitted", /has 2 changes that are not committed: `short\.txt`, and 1 more\./);
  });

  it("a stored reply is not recorded, and a task in another state stops with its own code", async (t) => {
    const made = await setup(t, { isClean: false });
    const { project } = made;
    await mkdir(project.planRepliesFolder, { recursive: true });
    const name = `HX-001-${hashOf(await project.readTask()).slice(0, 12)}-limit-3-plan-review.txt`;
    await writeFile(path.join(project.planRepliesFolder, name), replyText("HX-001", "APPROVED", { execution: "Antigravity, gemini-4-neon, high, Google" }));
    await stopsAtStart(made, "uncommitted", /has 4 changes/);
    await project.changeTask((text) => setFields(text, { status: "blocked" }));
    await stopsAtStart(made, "task", /"blocked"/);
  });

  it("a file that appears during the plan review stops the run after the approval, before the record and the implementer", async (t) => {
    const { project, server, input } = await setupShort(t);
    const { replaceFile } = server.host;
    let approval = null;
    server.host.replaceFile = async (...request) => {
      const written = await replaceFile(...request);
      approval = await project.readTask();
      await writeFile(path.join(project.repository, "mine.txt"), "mine\n");
      return written;
    };
    const run = await server.startPlan(input);
    assert.match(run.detail, /HX-002: stopped \(uncommitted\)\. The code repository has 1 change that is not committed: `mine\.txt`\./);
    assert.match(run.detail, /Next step: Commit or put away .+ No implementer started\. .+start it by hand in the implementer.+start a run of `spartan-implementation-review`/);
    assert.doesNotMatch(run.detail, /spartan-plan-review|Implementation start|Command:/);
    assert.deepEqual([agentsIn(server.events), writesIn(server.events)], [["HX-001 reviewer.plan 1 of 3"], ["task write 1"]]);
    assert.equal(await project.readTask(), approval);
    assert.equal(await recordOf(project), null);
    await stopsInBoth({ project, server, input });
  });
});

/** A plan is approved and its first implementation is not there: no new run starts an agent or writes. */
async function stopsInBoth({ project, server, input }) {
  const text = await project.readTask();
  const from = server.events.length;
  assert.match((await server.startPlan(input)).detail, /stopped \(task\)/);
  assert.match((await server.start(project.input)).detail, /HX-00\d: stopped \(unfinished\).+starts no implementer/);
  const events = server.events.slice(from);
  assert.deepEqual([agentsIn(events), writesIn(events)], [[], []]);
  assert.equal(await project.readTask(), text);
}

describe("each way in which the first implementation can end", { concurrency: 4 }, () => {
  const commit = (...args) => async ({ project }) => void (await git(project.repository, ...args));
  const done = (value) => async () => ({ outcome: "done", value });
  const planReply = async (project) => path.join(project.planRepliesFolder, (await project.planReplies())[0]);
  const stays = {
    "T3 Code made a second try": ["second-try", async ({ tryAgain }) => void tryAgain(), /second try/],
    "it committed": ["refs-changed", commit("commit", "-qam", "not allowed"), /changed HEAD and a Git ref/],
    "it made a tag": ["refs-changed", commit("tag", "v1"), /changed a Git ref/],
    "it stored a reply": ["state", ({ project }) => project.storeReply("HX-003", "APPROVED"), /Correct what the reason above names\. Check in T3 Code/],
    "it changed the stored approval of the plan": ["state", async ({ project }) => void (await writeFile(await planReply(project), "changed")), /changed the stored replies/],
    "it removed the stored approval of the plan": ["state", async ({ project }) => void (await rm(await planReply(project))), /changed the stored replies/],
    "it failed": ["agent-failed", async () => ({ outcome: "failed", reason: "You hit your usage limit." }), /usage limit/],
    "it asked for an approval": ["request", async ({ thread, waitForever }) => ((thread.pendingRequestCount = 1), waitForever()), /did not answer/],
    "it never ended": ["agent-failed", ({ waitForever }) => waitForever(), /time limit/],
  };
  for (const [name, [code, action, says]] of Object.entries(stays)) {
    it(`${name}: the task stays as the approval left it, and the notice says how to finish by hand`, async (t) => {
      let approval = null;
      const { project, server, input } = await setupShort(t, { on: { "implementer: start": async ({ project: at }) => void (approval = await at.readTask()), "implementer: implemented": action } });
      const run = await server.startPlan(input);
      assert.match(run.detail, new RegExp(`HX-002: stopped \\(${code}\\)`));
      assert.match(run.detail, says);
      assert.match(run.detail, WAY);
      assert.ok(run.detail.includes("Read its conversation in T3 Code, \"implementer (claude opus)\" (thread workflow:"), run.detail);
      assert.deepEqual(commandOf(run.detail), { workflow: "spartan-implementation-review", input: project.input });
      assert.equal(await project.readTask(), approval);
      assert.deepEqual([agentsIn(server.events).at(-1), server.working(), server.notifications.length], [SHORT, [], 1]);
    });
  }

  const blocked = {
    BLOCKED: ["blocked", done(summaryText("HX-002", { result: "BLOCKED", blocker: "An API is missing." })), /did not finish the implementation of HX-002:\n +An API is missing\./],
    "a summary that is not valid": ["unfinished", done("All done!"), /did not finish the implementation of HX-002:\n +Its summary is not valid\./],
  };
  for (const [name, [code, action, says]] of Object.entries(blocked)) {
    it(`${name}: one write blocks the task, and no review starts`, async (t) => {
      const { project, server, input } = await setupShort(t, { on: { "implementer: implemented": action } });
      const run = await server.startPlan(input);
      assert.match(run.detail, new RegExp(`stopped \\(${code}\\)\\. The implementer did not finish the implementation, and the task is blocked\\.`));
      assert.match(run.detail, /already updated and is blocked.+clear the block and issue the handoff of the next review/);
      assert.equal(commandOf(run.detail), null);
      const text = await project.readTask();
      const { meta, problems } = parseTask(text);
      assert.deepEqual([problems, meta.status, meta.handoff_id, meta.next_handoff_id], [[], "blocked", "HX-002", "none"]);
      assert.match(sectionText(text, "Blockers"), says);
      assert.equal(sectionText(text, "Next Handoff"), "No proposal is outstanding.");
      assert.deepEqual([writesIn(server.events), agentsIn(server.events).at(-1)], [["task write 1", "task write 2"], SHORT]);
    });
  }

  it("a correction of the same run may not change the stored replies of the plan either", async (t) => {
    const { project, server, input } = await setupShort(t, {
      implementation: ["CHANGES_REQUESTED", "APPROVED"],
      on: { "corrector: corrected": async ({ project: at }) => void (await writeFile(await planReply(at), "changed")) },
    });
    assert.match((await server.startPlan(input)).detail, /HX-003: stopped \(state\)\. The round changed the stored replies\./);
    assert.deepEqual(writesIn(server.events), ["task write 1", "task write 2", "task write 3"]);
    assert.equal(parseTask(await project.readTask()).meta.next_handoff_id, "none");
  });

  it("a person edits the task before each of the two new steps, and nothing is written over it", async (t) => {
    const edit = (project) => project.changeTask((text) => text.replace("Keep it small.", "Keep it very small."));
    const writes = { "after the approval": [1, "after"], "while the end is written": [2, "before"] };
    for (const [name, [number, when]] of Object.entries(writes)) {
      const { project, server, input } = await setupShort(t);
      const { replaceFile } = server.host;
      let count = 0;
      server.host.replaceFile = async (...request) => {
        count += 1;
        if (count === number && when === "before") await edit(project);
        const written = await replaceFile(...request);
        if (count === number && when === "after") await edit(project);
        return written;
      };
      const run = await server.startPlan(input);
      assert.match(run.detail, /HX-002: stopped \(task-changed\).+wrote nothing in it/, name);
      assert.match(run.detail, WAY, name);
      const text = await project.readTask();
      assert.match(text, /Keep it very small\./, name);
      assert.ok(awaitsImplementation(parseTask(text)), name);
      assert.deepEqual(writesIn(server.events), ["task write 1"], name);
      assert.equal(agentsIn(server.events).includes(SHORT), number === 2, name);
      assert.equal((await recordOf(project)) !== null, number === 2, name);
    }
    const { project, server, input } = await setupShort(t, { on: { "implementer: implemented": ({ project: at }) => edit(at) } });
    assert.match((await server.startPlan(input)).detail, /stopped \(task-changed\)/);
    assert.deepEqual([writesIn(server.events), sectionText(await project.readTask(), "Work Completed")], [["task write 1"], "- Drafted initial plan."]);
  });

  it("a person finishes it by hand and issues the first review, and a new run reviews", async (t) => {
    const { project, server, input } = await setupShort(t);
    server.crashAt(`agent ${SHORT}: implemented`);
    assert.match((await server.startPlan(input)).detail, /stopped \(interrupted\)/);
    await stopsInBoth({ project, server, input });
    await project.changeTask((text) => setFields(finishByHand("HX-003")(text), { handoff_id: "HX-002" }));
    const run = await server.start(project.input);
    assert.equal(run.status, "completed", run.detail);
    assert.deepEqual(headingsOf(await project.readTask()).slice(1), ["### Implementation review 1 of 3, HX-003: APPROVED"]);
  });
});

// --- At every point of the whole run ---

/** Runs `check` for each name, some at once, and reports every failure. */
async function forEach(names, check) {
  const left = [...names];
  const failures = [];
  const work = async () => {
    for (let name = left.shift(); name !== undefined; name = left.shift()) await check(name).catch((error) => failures.push(`${name}: ${error.message}`));
  };
  await Promise.all(Array.from({ length: 10 }, work));
  assert.deepEqual(failures, []);
}

async function pointsOf(t) {
  const { server, input } = await setup(t);
  assert.equal((await server.startPlan(input)).status, "completed");
  const points = [...new Set(server.points)];
  assert.ok(points.length > 130, `only ${points.length} points`);
  return points;
}

/** Where the task is: at its plan, waiting for the first implementation, or after it. */
const sideOf = (task) => (task.meta.task_type === "planning" ? "plan" : awaitsImplementation(task) ? "implement" : "implementation");

/** The task and the stored replies are whole, and no review is there twice. */
async function checkFiles(project) {
  const text = await project.readTask();
  const task = parseTask(text);
  assert.deepEqual(task.problems, []);
  assert.deepEqual(headingsOf(text), HEADINGS.slice(0, headingsOf(text).length));
  for (const name of [...(await project.planReplies()), ...(await project.replies())]) assert.match(name, /^HX-00[1245]-.*(plan|implementation)-review\.txt$/, "only complete replies are stored");
  return { text, task, side: sideOf(task) };
}

/** The workflow that a notice sends the human to, and how the first implementation goes on. */
function checkNotice(message, { project, input }, side) {
  const command = commandOf(message);
  assert.ok(message.length < 2000);
  if (side === "plan") {
    if (command) assert.deepEqual(command, { workflow: "spartan-plan-review", input });
    return assert.doesNotMatch(message, /spartan-implementation-review/);
  }
  if (command) assert.deepEqual(command, { workflow: "spartan-implementation-review", input: project.input });
  assert.doesNotMatch(message, /spartan-plan-review|makes an unfinished correction again/);
  if (side === "implement") return assert.ok(WAY.test(message) && command, message);
  return assert.doesNotMatch(message, WAY);
}

/** What a new run of each workflow does with what is on disk. */
async function checkNewRuns({ project, server, input }) {
  const { text, task, side } = await checkFiles(project);
  if (side === "implement") return stopsInBoth({ project, server, input });
  const from = server.events.length;
  if (side === "plan") {
    assert.match((await server.start(project.input)).detail, /stopped \(task\)/);
    assert.equal((await server.startPlan(input)).status, "completed");
  } else {
    assert.match((await server.startPlan(input)).detail, /stopped \(task\)/);
    const run = await server.start(project.input);
    const goesOn = task.meta.status === "active" && task.meta.next_role === "reviewer";
    assert.equal(run.status, goesOn ? "completed" : "stopped", run.detail);
    if (!goesOn) return assert.equal(await project.readTask(), text);
  }
  const { text: end } = await checkFiles(project);
  assert.deepEqual(headingsOf(end), HEADINGS, "each review is counted once");
  // A round that is in the task, or whose reply is stored, is not made again.
  const again = agentsIn(server.events.slice(from)).filter((name) => headingsOf(text).some((heading) => heading.includes(name.slice(0, 6))));
  return assert.deepEqual(again.filter((name) => name.includes("reviewer")), []);
}

describe("at every point of the whole run", () => {
  it("T3 Code goes down: the run writes nothing more, starts no agent, and its notice says how to go on from what is on disk", async (t) => {
    await forEach(await pointsOf(t), async (point) => {
      const made = await setup(t);
      const { project, server, input } = made;
      server.crashAt(point);
      const run = await server.startPlan(input);
      const crash = server.events.indexOf("crash");
      assert.ok(crash >= 0, "it did not go down");
      assert.deepEqual(server.working(), []);
      const { side } = await checkFiles(project);
      if (/ start: restart setting 1$/.test(point)) return assert.equal(run.status, "completed", run.detail);
      const after = server.events.slice(crash);
      assert.deepEqual([agentsIn(after), writesIn(after)], [[], []]);
      assert.match(run.detail, /stopped \(interrupted\)\. T3 Code went down /);
      checkNotice(run.detail, made, side);
      return checkNewRuns(made);
    });
  });

  it("the human cancels: the same", async (t) => {
    await forEach(await pointsOf(t), async (point) => {
      const made = await setup(t);
      const { project, server, input } = made;
      server.cancelsAt = point;
      const run = await server.startPlan(input);
      server.cancelsAt = null;
      assert.equal(run.status, "cancelled", run.detail);
      assert.deepEqual(server.working(), []);
      const { side } = await checkFiles(project);
      const { message } = server.notifications.at(-1);
      assert.match(message, /^Not now\. /);
      checkNotice(message, made, side);
      if (side !== "implementation") return checkNewRuns(made);
    });
  });

  it("the human cancels while T3 Code is down: the notice names the last agent, and the workflow that goes on from it", async (t) => {
    await forEach(await pointsOf(t), async (point) => {
      const { project, server, input } = await setup(t);
      server.beforeReturn = () => server.cancelAll("Not now.");
      server.crashAt(point);
      const run = await server.startPlan(input);
      assert.equal(run.status, "cancelled", run.detail);
      assert.deepEqual(server.working(), []);
      await checkFiles(project);
      const { message } = server.notifications.at(-1);
      const last = [...server.runs.values()].findLast(({ key }) => key.startsWith(`${run.id}/`))?.key.slice(run.id.length + 1);
      assert.ok(message.includes(last ? `The last agent that it started was "${last}"` : "T3 Code lists no agent that this run started"), message);
      if (AGENTS.indexOf(last) >= AGENTS.indexOf(FIRST)) assert.match(message, /If a review is pending, start a new run of `spartan-implementation-review`\. If not, finish the round by hand\./);
      else assert.match(message, /Check in T3 Code that the old conversation has ended before starting a new run/);
      assert.equal(commandOf(message), null);
    });
  });
});

it("the write of the run reached the task before T3 Code went down: the notice says so, and how it goes on from there", async (t) => {
  const cases = [
    ["after task write 2", /already moved to implementation/, WAY],
    ["before begin implementation", /already moved to implementation/, WAY],
    ["lost begin implementation", /already moved to implementation/, WAY],
    [`before ${FIRST}`, /repository, task and stored replies are unchanged\./, WAY],
    [`agent ${FIRST}: implemented`, /The original changed: a tracked file\./, WAY],
    ["after task write 3", /already records HX-003 \(next handoff HX-004\), and these changed too: a tracked file/, /It records a reply that is already stored, or reviews again/],
    [`lost ${FIRST}: check`, /already records HX-003 \(next handoff HX-004\)/, /It records a reply that is already stored, or reviews again/],
    ["before decide implementation 1", /already records HX-003 \(next handoff HX-004\)/, /It records a reply that is already stored, or reviews again/],
  ];
  for (const [point, disk, next] of cases) {
    const { server, input } = await setup(t);
    server.crashAt(point);
    const { detail } = await server.startPlan(input);
    assert.match(detail, disk, point);
    assert.match(detail, next, point);
  }
});
