// `Mid-task changes allowed`: what may change in `AGENTS.md` between two runs of the same task.

import assert from "node:assert/strict";
import { lstat, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import { finishByHand, standIns } from "./support/agents.mjs";
import { createServer } from "./support/engine.mjs";
import { agentsFile, git, headingsOf, makeProject } from "./support/project.mjs";

const PROFILES = {
  default: "cobalt",
  profiles: {
    cobalt: { Codex: "codex-1", "Claude Code": "claude-1", Antigravity: "agy-1" },
    amber: { Codex: "codex-2", "Claude Code": "claude-2", Antigravity: "agy-2" },
    bare: { Codex: "codex-3" },
  },
};
const MODELS = { "Claude Code": "claude-opus-5", Antigravity: "gemini-4-neon" };
/** The table with one implementer and one profile, and the values of the line. */
const table = ({ host = "Claude Code", profile = "cobalt", changes = [], model = MODELS[host] ?? "gpt-6.3-astra", effort = "high" } = {}) =>
  agentsFile({ profile, implementer: `${host} | ${profile} | ${model} | ${effort}`, changes });

const agentsIn = (events) => events.filter((event) => event.startsWith("agent HX")).map((event) => event.slice(6));
const fails = async () => Promise.reject(new Error("You hit your usage limit."));
const snapshot = async (project) => ({
  task: await project.readTask(),
  profile: await readFile(project.profileFile, "utf8").catch(() => null),
  replies: await project.replies(),
});
const implementerIn = async (project) => {
  const { alias, phases } = await project.readProfileRecord();
  return [alias, phases.implementation.implementer.host, phases.implementation.implementer.instanceId];
};

/** A new run, on a new server, with this table. Gives the instance of each agent that it started. */
async function runWith(project, agents, { verdicts = ["APPROVED"], on = {}, profiles = PROFILES } = {}) {
  if (agents) await writeFile(path.join(project.repository, "AGENTS.md"), agents);
  const server = createServer({ agent: standIns({ verdicts, on }), profiles });
  const run = await server.start(project.input);
  return { run, server, agents: agentsIn(server.events), instances: [...server.threads.values()].map(({ options }) => options.model.instanceId) };
}

/** A task whose first run stopped in its review, so that its record exists and the review is still pending. */
async function startedWith(t, agents) {
  const project = await makeProject(t, { agents });
  const { run } = await runWith(project, null, { on: { "reviewer: start": fails } });
  assert.match(run.detail, /stopped \(agent-failed\)/);
  return project;
}

/** Asserts that a run stops for the change, with no agent and no write. */
async function refuses(project, agents, reason, { code = "account-profile-changed", ...options } = {}) {
  const before = await snapshot(project);
  const { run, agents: started } = await runWith(project, agents, options);
  assert.match(run.detail, new RegExp(`stopped \\(${code}\\)`));
  assert.match(run.detail, reason);
  assert.deepEqual(started, []);
  assert.deepEqual(await snapshot(project), before, "nothing is written");
  return run;
}

describe("the implementer changes after a correction that stopped", { concurrency: 4 }, () => {
  const CHANGES = [
    ["Antigravity", "Claude Code", "hosts", "cobalt", true],
    ["Claude Code", "Antigravity", "hosts", "cobalt", false],
    ["Antigravity", "Claude Code", "hosts and account profile", "amber", false],
    ["Claude Code", "Antigravity", "hosts and account profile", "amber", true],
  ];
  for (const [from, to, changes, profile, isCommitted] of CHANGES) {
    it(`${from} to ${to}, with ${changes}, and the edit ${isCommitted ? "committed" : "not committed"}`, async (t) => {
      const project = await makeProject(t, { agents: table({ host: from }) });
      const first = await runWith(project, null, { verdicts: ["CHANGES_REQUESTED"], on: { "corrector: start": fails } });
      assert.match(first.run.detail, /stopped \(agent-failed\)/);
      assert.deepEqual(await implementerIn(project), ["cobalt", from, PROFILES.profiles.cobalt[from]]);

      // The person finishes the correction, and names another implementer or another profile.
      await project.changeTask(finishByHand("HX-005"));
      await refuses(project, table({ host: to }), new RegExp(`bound to ${from} for "implementer", not ${to}`));
      await refuses(project, table({ host: from, profile: "amber" }), /bound to account profile "cobalt", not "amber"/);
      await refuses(project, table({ host: to, profile: "amber", changes: "hosts" }), /bound to account profile "cobalt", not "amber"/);
      await writeFile(path.join(project.repository, "AGENTS.md"), table({ host: to, profile, changes }));
      if (isCommitted) await git(project.repository, "commit", "-qm", "another implementer", "AGENTS.md");

      const second = await runWith(project, null, { verdicts: ["CHANGES_REQUESTED", "APPROVED"] });
      assert.equal(second.run.status, "completed", second.run.detail);
      assert.deepEqual(second.agents, [
        "HX-005 reviewer.implementation 2 of 3",
        "HX-005 implementer 2 of 3",
        "HX-006 reviewer.implementation 3 of 3",
        "HX-007 implementer 3 of 3",
      ]);
      const { Codex: codex, [to]: next } = PROFILES.profiles[profile];
      assert.deepEqual(second.instances, [codex, next, codex, next]);
      assert.deepEqual(await implementerIn(project), [profile, to, next]);
      assert.deepEqual(headingsOf(await project.readTask()), [
        "### Implementation review 1 of 3, HX-004: CHANGES_REQUESTED",
        "### Implementation review 2 of 3, HX-005: CHANGES_REQUESTED",
        "### Implementation review 3 of 3, HX-006: APPROVED",
      ]);
    });
  }
});

describe("each value", { concurrency: 8 }, () => {
  const other = { host: "Antigravity" };

  for (const changes of [[], "none"]) {
    it(`${changes.length ? changes : "no line"}: another host or another profile stops, and the message names the line and its values`, async (t) => {
      const project = await startedWith(t, table({ changes }));
      const allowed = /Mid-task changes allowed.+`none`.+`hosts`.+`hosts and account profile`/;
      const host = await refuses(project, table({ ...other, changes }), /bound to Claude Code for "implementer", not Antigravity/);
      assert.match(host.detail, allowed);
      const profile = await refuses(project, table({ profile: "amber", changes }), /bound to account profile "cobalt", not "amber"/);
      assert.match(profile.detail, allowed);
    });

    it(`${changes.length ? changes : "no line"}: the model and the effort may change`, async (t) => {
      const project = await startedWith(t, table({ changes }));
      const { run, server } = await runWith(project, table({ changes, model: "claude-sonnet-5", effort: "low" }));
      assert.equal(run.status, "completed", run.detail);
      assert.equal([...server.threads.values()].at(-1).options.model.model, "claude-sonnet-5");
    });
  }

  it("hosts: another host goes on, but not another profile, nor another account of a host that stays", async (t) => {
    const project = await startedWith(t, table({ changes: "hosts" }));
    await refuses(project, table({ ...other, profile: "amber", changes: "hosts" }), /bound to account profile "cobalt", not "amber"/);
    const profiles = structuredClone(PROFILES);
    profiles.profiles.cobalt.Codex = "codex-remapped";
    await refuses(project, table({ ...other, changes: "hosts" }), /required provider mappings.+changed.+"reviewer\.implementation" \/ Codex/, { profiles });
    const { run, instances } = await runWith(project, table({ ...other, changes: "hosts" }));
    assert.equal(run.status, "completed", run.detail);
    assert.deepEqual(instances, ["codex-1", "agy-1"]);
    assert.deepEqual(await implementerIn(project), ["cobalt", "Antigravity", "agy-1"]);
  });

  it("hosts and account profile: another host and another profile go on, and the record has both", async (t) => {
    const project = await startedWith(t, table());
    const { run, instances } = await runWith(project, table({ ...other, profile: "amber", changes: "hosts and account profile" }));
    assert.equal(run.status, "completed", run.detail);
    assert.deepEqual(instances, ["codex-2", "agy-2"]);
    assert.deepEqual(await implementerIn(project), ["amber", "Antigravity", "agy-2"]);
    assert.equal((await project.readProfileRecord()).phases.implementation["reviewer.implementation"].instanceId, "codex-2");
  });

  it("a value that is not one of the three, or two lines: stops before anything", async (t) => {
    const project = await startedWith(t, table());
    for (const changes of ["host", "Hosts", "all", "", ["hosts", "hosts"], ["none", "hosts"]]) {
      await refuses(project, table({ changes }), /Mid-task changes allowed.+none.+hosts.+hosts and account profile/, { code: "route" });
    }
  });

  it("no value allows a pairing, a profile or a host that the workflow cannot use", async (t) => {
    for (const changes of ["none", "hosts", "hosts and account profile"]) {
      const project = await startedWith(t, table({ changes }));
      await refuses(project, table({ host: "Grok Build", model: "grok-4.7", changes }), /Claude Code or Antigravity/, { code: "route" });
      await refuses(project, table({ profile: "missing", changes }), /"missing".+not registered/, { code: "account-profile" });
      await refuses(project, table({ profile: "bare", changes }), /"bare".+Claude Code/, { code: "account-profile" });
    }
  });
});

describe("the record follows the run that started", { concurrency: 8 }, () => {
  it("a reply that was stored before the change is recorded once, as the first action", async (t) => {
    const project = await makeProject(t, { agents: table({ host: "Antigravity", changes: "hosts" }) });
    await project.storeReply("HX-004", "CHANGES_REQUESTED", { profileAlias: "cobalt", profileInstances: PROFILES.profiles.cobalt });
    assert.deepEqual(await implementerIn(project), ["cobalt", "Claude Code", "claude-1"]);
    const { run, agents, instances } = await runWith(project, null);
    assert.equal(run.status, "completed", run.detail);
    assert.deepEqual(agents, ["HX-004 implementer 1 of 3", "HX-005 reviewer.implementation 2 of 3", "HX-006 implementer 2 of 3"]);
    assert.deepEqual(instances, ["agy-1", "codex-1", "agy-1"]);
    assert.deepEqual(await implementerIn(project), ["cobalt", "Antigravity", "agy-1"]);
    assert.equal(headingsOf(await project.readTask()).filter((line) => line.includes("HX-004")).length, 1);
  });

  it("a record that is missing beside replies, or cannot be read, is replaced only with the widest value", async (t) => {
    for (const text of [null, "{broken"]) {
      const project = await makeProject(t, { agents: table() });
      await project.storeReply("HX-004", "APPROVED", { withProfile: false });
      if (text) await writeFile(project.profileFile, text);
      for (const changes of ["none", "hosts"]) await refuses(project, table({ changes }), text ? /not valid JSON/ : /missing, while replies/);
      const { run, agents } = await runWith(project, table({ changes: "hosts and account profile" }));
      assert.equal(run.status, "completed", run.detail);
      assert.deepEqual(agents, ["HX-005 implementer 1 of 3"], "the stored review is not made again");
      assert.deepEqual(await implementerIn(project), ["cobalt", "Claude Code", "claude-1"]);
    }
  });

  it("a record that is a symbolic link is replaced itself, and never the task or the stored verdict that it leads to", async (t) => {
    for (const leadsTo of ["task", "reply"]) {
      const project = await makeProject(t, { agents: table({ changes: "hosts and account profile" }) });
      await project.storeReply("HX-004", "APPROVED", { withProfile: false });
      const reply = path.join(project.repliesFolder, (await project.replies())[0]);
      const file = leadsTo === "task" ? project.taskFile : reply;
      const before = await readFile(file, "utf8");
      await symlink(file, project.profileFile);
      // The run stops right after its first action, which wrote the record.
      const server = createServer({ agent: standIns({ verdicts: [] }), profiles: PROFILES, crashes: ["lost decide 1"] });
      assert.match((await server.start(project.input)).detail, /stopped \(interrupted\)/);
      assert.equal(await readFile(file, "utf8"), before, leadsTo);
      assert.ok((await lstat(project.profileFile)).isFile(), "the link is gone");
      assert.deepEqual(await implementerIn(project), ["cobalt", "Claude Code", "claude-1"]);
      const { run } = await runWith(project, null);
      assert.equal(run.status, "completed", run.detail);
      assert.deepEqual(headingsOf(await project.readTask()), ["### Implementation review 1 of 3, HX-004: APPROVED"]);
    }
  });

  it("a narrower value later: the same table goes on, and another change stops", async (t) => {
    const project = await startedWith(t, table());
    const second = await runWith(project, table({ host: "Antigravity", changes: "hosts" }), { on: { "reviewer: start": fails } });
    assert.match(second.run.detail, /stopped \(agent-failed\)/);
    await refuses(project, table({ changes: "none" }), /bound to Antigravity for "implementer", not Claude Code/);
    const { run, instances } = await runWith(project, table({ host: "Antigravity", changes: "none" }));
    assert.equal(run.status, "completed", run.detail);
    assert.deepEqual(instances, ["codex-1", "agy-1"]);
  });

  it("a run that stops before its first action leaves the record as it was", async (t) => {
    const project = await startedWith(t, table());
    await project.changeTask((text) => text.replace(/^status: active$/m, "status: blocked"));
    await refuses(project, table({ host: "Antigravity", changes: "hosts" }), /status is "blocked"/, { code: "task" });
  });

  it("an edit of AGENTS.md during a run does not change that run", async (t) => {
    const project = await makeProject(t, { agents: table({ changes: "hosts" }) });
    const edit = () => writeFile(path.join(project.repository, "AGENTS.md"), table({ host: "Antigravity", changes: "hosts and account profile" }));
    const { run, instances } = await runWith(project, null, { verdicts: ["CHANGES_REQUESTED", "APPROVED"], on: { "corrector: start": edit } });
    assert.equal(run.status, "completed", run.detail);
    assert.deepEqual(instances, ["codex-1", "claude-1", "codex-1", "claude-1"]);
    assert.deepEqual(await implementerIn(project), ["cobalt", "Claude Code", "claude-1"]);
  });
});
