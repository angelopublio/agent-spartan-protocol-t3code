// No agent starts while "Continue threads after restarts" is on in T3 Code, or cannot be read.

import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { createHost } from "../src/host.mjs";
import { readRestartSetting } from "../src/restart-setting.mjs";
import { standIns } from "./support/agents.mjs";
import { createServer } from "./support/engine.mjs";
import { headingsOf, makeProject } from "./support/project.mjs";

const KEY = "continueThreadsAfterServerUpdate";
const PID = 4242;
const REVIEW = "HX-004 reviewer.implementation 1 of 3";
const ROUND = "HX-004 implementer 1 of 3";
const CLOSING = "HX-006 implementer 2 of 3";
const agentsOf = (events) => events.filter((event) => event.startsWith("agent HX"));

/** A data folder of T3 Code. A text is written as it is, and `null` leaves the file out. */
async function makeHome(t, { server = { pid: PID, managedPolicy: null }, settings }) {
  const home = await mkdtemp(path.join(await realpath(os.tmpdir()), "spartan-t3-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(path.join(home, "userdata"));
  for (const [name, value] of Object.entries({ "server-runtime.json": server, "settings.json": settings })) {
    if (value !== null) await writeFile(path.join(home, "userdata", name), typeof value === "string" ? value : JSON.stringify(value));
  }
  return home;
}

describe("reading the setting", () => {
  const read = {
    "off": [{ settings: { [KEY]: false } }, { on: false }],
    "off, also in a project": [{ settings: { [KEY]: false, projectSettingsOverrides: { a: { [KEY]: false }, b: { other: 1 } } } }, { on: false }],
    "on": [{ settings: { [KEY]: true } }, { on: true, where: "for all projects" }],
    "on in one project only": [{ settings: { [KEY]: false, projectSettingsOverrides: { a: {}, b: { [KEY]: true } } } }, { on: true, where: "for at least one project" }],
    "never changed, among other settings": [{ settings: { workflowsEnabled: true } }, { on: true, where: "by default" }],
    "never changed, with no settings file": [{ settings: null }, { on: true, where: "by default" }],
  };
  for (const [name, [files, expected]] of Object.entries(read)) {
    it(name, async (t) => assert.deepEqual(await readRestartSetting({ home: await makeHome(t, files), pid: PID }), expected));
  }

  const off = { [KEY]: false };
  const unreadable = {
    "the settings are not valid JSON": [{ settings: `{"${KEY}": false, "token": "secret-value"` }, /settings\.json is not valid JSON/],
    "the settings are not an object": [{ settings: "[]" }, /not an object/],
    "the value is not on or off": [{ settings: { [KEY]: "false" } }, /neither on nor off/],
    "the value of a project is not on or off": [{ settings: { ...off, projectSettingsOverrides: { a: { [KEY]: null } } } }, /neither on nor off/],
    "the projects have another form": [{ settings: { ...off, projectSettingsOverrides: [off] } }, /expected form/],
    "an administrator's policy is loaded": [{ settings: off, server: { pid: PID, managedPolicy: { organization: "example" } } }, /policy/],
    "the server does not tell about a policy": [{ settings: off, server: { pid: PID } }, /policy/],
    "the server has no record": [{ settings: off, server: null }, /record/, true],
    "the record is of another server": [{ settings: off, server: { pid: PID + 1, managedPolicy: null } }, /not of the T3 Code server/, true],
  };
  for (const [name, [files, reason, early]] of Object.entries(unreadable)) {
    it(`unreadable: ${name}`, async (t) => {
      const found = await readRestartSetting({ home: await makeHome(t, files), pid: PID });
      assert.equal(found.on, undefined);
      assert.match(found.unreadable, reason);
      assert.doesNotMatch(found.unreadable, /secret-value/);
      assert.equal(found.early, early);
    });
  }

  it("unreadable: the file cannot be opened", { skip: process.getuid?.() === 0 && "root opens every file" }, async (t) => {
    const home = await makeHome(t, { settings: off });
    await chmod(path.join(home, "userdata/settings.json"), 0o000);
    assert.match((await readRestartSetting({ home, pid: PID })).unreadable, /EACCES/);
  });

  it("the host reads the folder and the process of its own server", async (t) => {
    const before = process.env.T3CODE_HOME;
    t.after(() => (before === undefined ? delete process.env.T3CODE_HOME : (process.env.T3CODE_HOME = before)));
    process.env.T3CODE_HOME = await makeHome(t, { settings: off, server: { pid: process.pid, managedPolicy: null } });
    assert.deepEqual(await createHost().restartSetting(), { on: false });
  });
});

/** Runs the loop with the setting that `setting(server)` gives at each look. */
async function start(t, setting, { crashes = [] } = {}) {
  const project = await makeProject(t);
  const server = createServer({ agent: standIns({ verdicts: ["CHANGES_REQUESTED", "APPROVED"] }), crashes });
  let looks = 0;
  server.host.restartSetting = async () => setting(server, (looks += 1));
  const run = await server.start(project.input);
  return { project, server, run, after: server.events.slice(server.events.indexOf("crash") + 1), looks };
}

describe("the workflow and the setting", { concurrency: 8 }, () => {
  const ON = { on: true, where: "for all projects" };
  const stops = {
    "on": [ON, /is on in T3 Code, for all projects/],
    "never changed": [{ on: true, where: "by default" }, /is on in T3 Code, by default/],
    "unreadable": [{ unreadable: "The file is broken." }, /cannot be read safely\. The file is broken\./],
    "unreadable, also after the wait": [{ unreadable: "No record.", early: true }, /cannot be read safely\. No record\./],
  };
  for (const [name, [setting, reason]] of Object.entries(stops)) {
    it(`${name}: stops before any agent and says how to turn it off`, async (t) => {
      const { run, server, project } = await start(t, () => setting);
      assert.equal(run.status, "stopped");
      assert.match(run.detail, /stopped \(settings\)/);
      assert.match(run.detail, reason);
      assert.match(run.detail, /Turn it off in Settings, Maintenance.+Next step:/);
      assert.doesNotMatch(run.detail, /went down/);
      assert.deepEqual(agentsOf(server.events), []);
      assert.deepEqual(await project.replies(), []);
      assert.equal(server.notifications.length, 1);
    });
  }

  it("a reading that fails is a stop and not a paused run", async (t) => {
    const { run, server } = await start(t, () => Promise.reject(new Error("no such thing")));
    assert.match(run.detail, /stopped \(settings\).+no such thing/);
    assert.deepEqual(agentsOf(server.events), []);
  });

  it("off: goes on, and looks once when nothing goes down", async (t) => {
    const { run, looks } = await start(t, () => ({ on: false }));
    assert.equal(run.status, "completed", run.detail);
    assert.equal(looks, 1);
  });

  it("a server that has just started: waits for its record", async (t) => {
    const { run, looks } = await start(t, (server, look) => (look < 3 ? { unreadable: "No record.", early: true } : { on: false }));
    assert.equal(run.status, "completed", run.detail);
    assert.equal(looks, 3);
  });

  // The places where a crash leaves the run, with the agents that had started before it.
  const crashes = {
    "a review is unfinished": [`agent ${REVIEW}: working`, 1, { interrupted: true }],
    "a review is finished": [`lost ${REVIEW}: check`, 1],
    "a round is unfinished": [`agent ${ROUND}: start`, 2, { interrupted: true }],
    "a round is finished": [`lost ${ROUND}: check`, 2],
    "a closing round is unfinished": [`agent ${CLOSING}: start`, 4, { interrupted: true }],
    "a closing round is finished": [`agent ${CLOSING}: closed`, 4, { interrupted: true }],
    "a review is being recorded": ["after task write 1", 1],
    "the run is between the settings and the first review": ["lost prepare", 0],
    "the run is about to start the first review": [`before ${REVIEW}`, 0, { interrupted: true }],
    "the run is between two stages": [`before decide 2`, 1],
  };
  const changes = { "turned on": ON, "made unreadable": { unreadable: "The file is broken." } };
  for (const [when, [point, agents, { interrupted = false } = {}]] of Object.entries(crashes)) {
    for (const [change, setting] of Object.entries(changes)) {
      it(`${change} during a crash, when ${when}: stops before another agent`, async (t) => {
        const { run, server, after, project } = await start(t, ({ boot }) => (boot === 1 ? { on: false } : setting), { crashes: [point] });
        // Nothing is written until the setting is off, and the human reads that the corrections wait.
        assert.deepEqual(after.filter((event) => /^(task|state) write/.test(event)), []);
        if (when === "a round is unfinished") {
          assert.match(run.detail, /corrections of HX-004 are half-way, and nothing was written.+Next step:/);
          assert.match(await project.readTask(), /^status: active$/m);
        }
        assert.match(run.detail, /stopped \(settings\).+went down during this run.+check its thread/);
        assert.match(run.detail, /^Task 0002, HX-00/);
        assert.deepEqual(agentsOf(after), []);
        assert.equal(agentsOf(server.events).length, agents);
        assert.deepEqual(server.working(), []);
      });
    }

    it(`still off after a crash, when ${when}: looks again and ${interrupted ? "tells which agent was at work" : "goes on"}`, async (t) => {
      const { run, looks, project, after } = await start(t, () => ({ on: false }), { crashes: [point] });
      assert.equal(looks, 2);
      if (interrupted) {
        assert.match(run.detail, /stopped \(interrupted\)/);
        assert.deepEqual(agentsOf(after), []);
        return;
      }
      assert.equal(run.status, "completed", run.detail);
      assert.equal(headingsOf(await project.readTask()).length, 2);
    });
  }

  it("turned on with no crash: the run is not disturbed", async (t) => {
    const { run } = await start(t, (server, look) => (look === 1 ? { on: false } : ON));
    assert.equal(run.status, "completed", run.detail);
  });
});
