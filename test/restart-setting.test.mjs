// No agent starts while "Continue threads after restarts" is on in T3 Code, or cannot be read.

import assert from "node:assert/strict";
import { access, chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { createHost } from "../src/host.mjs";
import { readRestartSetting } from "../src/restart-setting.mjs";
import { standIns } from "./support/agents.mjs";
import { createServer } from "./support/engine.mjs";
import { makeProject } from "./support/project.mjs";

const KEY = "continueThreadsAfterServerUpdate";
const PID = 4242;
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

/** Runs the loop with the setting that `setting(look)` gives at each look. */
async function start(t, setting) {
  const project = await makeProject(t);
  const server = createServer({ agent: standIns({ verdicts: ["CHANGES_REQUESTED", "APPROVED"] }) });
  let looks = 0;
  server.host.restartSetting = async () => setting((looks += 1));
  const run = await server.start(project.input);
  return { project, server, run, looks };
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

  it("off: goes on, and looks once", async (t) => {
    const { run, looks } = await start(t, (look) => (look === 1 ? { on: false } : ON));
    assert.equal(run.status, "completed", run.detail);
    assert.equal(looks, 1);
  });

  it("a server that has just started: waits for its record", async (t) => {
    const { run, looks } = await start(t, (look) => (look < 3 ? { unreadable: "No record.", early: true } : { on: false }));
    assert.equal(run.status, "completed", run.detail);
    assert.equal(looks, 3);
  });

  it("T3 Code goes down between two looks, or before the preparation: the run stays with its first server and stops", async (t) => {
    const cases = [
      ["before start: restart setting 2", 1],
      ["lost start: restart setting 2", 2],
      ["before start: restart setting 3", 2],
      ["before prepare", 3],
      ["lost prepare", 3],
    ];
    for (const plan of [false, true]) {
      for (const [point, expected] of cases) {
        const project = await makeProject(t);
        const before = await project.readTask();
        const server = createServer({ agent: standIns({ verdicts: ["APPROVED"] }), crashes: [point] });
        let looks = 0;
        server.host.restartSetting = async () => ((looks += 1) < 3 ? { unreadable: "No record.", early: true } : { on: false });
        const run = await (plan ? server.startPlan(project.input) : server.start(project.input));
        assert.ok(server.events.includes("crash"), point);
        assert.match(run.detail, /stopped \(interrupted\)\. T3 Code went down while this run was starting.+Next step: /, point);
        assert.equal(looks, expected, `${point}: the new server is not asked`);
        assert.deepEqual(agentsOf(server.events), [], point);
        assert.equal(run.journal.has("account profile"), false, point);
        assert.equal(await project.readTask(), before, point);
        assert.deepEqual(await project.replies(), [], point);
        assert.equal(server.notifications.length, 1, point);
      }
    }
  });

  it("a stop here prepares nothing, also when T3 Code goes down right after it", async (t) => {
    const settings = { ...Object.fromEntries(Object.entries(stops).map(([name, [setting]]) => [name, () => setting])), "a reading that fails": () => Promise.reject(new Error("no such thing")) };
    for (const plan of [false, true]) {
      for (const [name, setting] of Object.entries(settings)) {
        for (const crash of [null, "lost start: restart setting 1", "before prepare", "lost prepare"]) {
          const project = await makeProject(t);
          const before = await project.readTask();
          const server = createServer({ agent: standIns({ verdicts: [] }), crashes: crash ? [crash] : [] });
          server.host.restartSetting = async () => setting();
          // The first thing that the preparation asks for.
          server.host.reviewCopiesFolder = async () => assert.fail("it was prepared");
          const run = await (plan ? server.startPlan(project.input) : server.start(project.input));
          assert.match(run.detail, /stopped \(settings\)|stopped \(interrupted\)/, name);
          assert.equal(run.journal.has("prepare"), false, `${name}, ${crash}`);
          assert.equal(server.points.some((point) => point.endsWith(" prepare")), false, `${name}, ${crash}`);
          await assert.rejects(access(project.copy), { code: "ENOENT" }, `${name}, ${crash}`);
          assert.equal(await project.readTask(), before);
          assert.deepEqual(agentsOf(server.events), []);
        }
      }
    }
  });
});
