// Account profile selection, duplicate-key rejection, entry-only continuity, the record of the task
// and cancellation visibility.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { createProfileRecord, parseAccountProfiles, readAccountProfiles } from "../src/account-profiles.mjs";
import { standIns } from "./support/agents.mjs";
import { createServer } from "./support/engine.mjs";
import { agentsFile, envelope, FREEZE, headingsOf, makeProject, TASK_PATH } from "./support/project.mjs";

const REVIEW = "HX-004 reviewer.implementation 1 of 3";
const agentsIn = (events) => events.filter((event) => event.startsWith("agent HX")).map((event) => event.slice(6));

const CUSTOM_SINGLE = {
  default: "cobalt",
  profiles: {
    cobalt: { Codex: "opaque-codex-11", "Claude Code": "opaque-claude-22" },
  },
};

const CUSTOM_MULTI = {
  default: "amber",
  profiles: {
    cobalt: { Codex: "opaque-codex-11", "Claude Code": "opaque-claude-22", Antigravity: "unused-1" },
    amber: { Codex: "opaque-codex-33", "Claude Code": "opaque-claude-44" },
    constructor: { Codex: "opaque-codex-55", "Claude Code": "opaque-claude-66" },
  },
};

describe("account profiles registry parsing and duplicate-key rejection", () => {
  it("reports missing and unreadable registry files safely", async (t) => {
    const folder = await mkdtemp(path.join(await realpath(os.tmpdir()), "spartan-prof-"));
    t.after(() => rm(folder, { recursive: true, force: true }));
    const missing = await readAccountProfiles(path.join(folder, "profiles.json"));
    assert.equal(missing.ok, false);
    assert.match(missing.reason, /missing/);

    if (process.getuid?.() !== 0) {
      const locked = path.join(folder, "locked.json");
      await writeFile(locked, JSON.stringify(CUSTOM_SINGLE));
      await chmod(locked, 0o000);
      t.after(() => chmod(locked, 0o644).catch(() => {}));
      const unreadable = await readAccountProfiles(locked);
      assert.equal(unreadable.ok, false);
      assert.match(unreadable.reason, /cannot be read/);
    }
  });
});

describe("precedence order, custom profiles and entry-only execution", { concurrency: 4 }, () => {
  it("single custom profile and constructor alias work without personal or work", async (t) => {
    for (const [alias, profiles, expected] of [
      ["cobalt", CUSTOM_SINGLE, ["opaque-codex-11", "opaque-claude-22"]],
      ["constructor", CUSTOM_MULTI, ["opaque-codex-55", "opaque-claude-66"]],
    ]) {
      const project = await makeProject(t, { agents: agentsFile({ profile: alias }) });
      const server = createServer({ agent: standIns({ verdicts: ["APPROVED"] }), profiles });
      const run = await server.start(project.input);
      assert.equal(run.status, "completed", run.detail);
      assert.deepEqual(run.result.accountProfile, { alias, source: "table" });
      assert.equal(run.title, `sp-0002 last-items [${alias}, table]`);
      assert.deepEqual([...server.threads.values()].map(({ options }) => options.model.instanceId), expected);
    }
  });

  it("covers the full precedence order: table > custom machine default > implicit personal", async (t) => {
    const withPersonal = {
      profiles: {
        personal: { Codex: "imp-codex", "Claude Code": "imp-claude" },
        cobalt: { Codex: "opaque-codex-11", "Claude Code": "opaque-claude-22" },
        amber: { Codex: "opaque-codex-33", "Claude Code": "opaque-claude-44" },
      },
    };
    {
      const project = await makeProject(t, { agents: agentsFile({ profile: "cobalt" }) });
      const server = createServer({ agent: standIns({ verdicts: ["APPROVED"] }), profiles: CUSTOM_MULTI });
      const run = await server.start(project.input);
      assert.equal(run.status, "completed", run.detail);
      assert.deepEqual(run.result.accountProfile, { alias: "cobalt", source: "table" });
      assert.deepEqual([...server.threads.values()].map(({ options }) => options.model.instanceId), ["opaque-codex-11", "opaque-claude-22"]);
    }
    {
      const project = await makeProject(t, { agents: agentsFile({ profile: "" }) });
      const server = createServer({ agent: standIns({ verdicts: ["APPROVED"] }), profiles: CUSTOM_MULTI });
      const run = await server.start(project.input);
      assert.equal(run.status, "completed", run.detail);
      assert.deepEqual(run.result.accountProfile, { alias: "amber", source: "machine" });
      assert.equal(run.title, "sp-0002 last-items [amber, machine]");
      assert.deepEqual([...server.threads.values()].map(({ options }) => options.model.instanceId), ["opaque-codex-33", "opaque-claude-44"]);
    }
    {
      const project = await makeProject(t, { agents: agentsFile({ profile: "" }) });
      const server = createServer({ agent: standIns({ verdicts: ["APPROVED"] }), profiles: withPersonal });
      const run = await server.start(project.input);
      assert.equal(run.status, "completed", run.detail);
      assert.deepEqual(run.result.accountProfile, { alias: "personal", source: "machine (implicit default)" });
      assert.equal(run.title, "sp-0002 last-items [personal, machine (implicit default)]");
      assert.match(run.result.notice, /Account profile: personal \(source: machine \(implicit default\)\)\./);
      assert.deepEqual([...server.threads.values()].map(({ options }) => options.model.instanceId), ["imp-codex", "imp-claude"]);
    }
  });

  it("changing only the repeated table name switches both providers on first use", async (t) => {
    const project = await makeProject(t, { agents: agentsFile({ profile: "cobalt" }) });
    await writeFile(path.join(project.repository, "AGENTS.md"), agentsFile({ profile: "constructor" }));
    const server = createServer({ agent: standIns({ verdicts: ["APPROVED"] }), profiles: CUSTOM_MULTI });
    const run = await server.start(project.input);
    assert.equal(run.status, "completed", run.detail);
    assert.deepEqual([...server.threads.values()].map(({ options }) => options.model.instanceId), ["opaque-codex-55", "opaque-claude-66"]);
  });

  it("keeps starting instances, title and source across edits during correction and closing without further registry reads", async (t) => {
    const project = await makeProject(t, { agents: agentsFile({ profile: "cobalt" }) });
    const regFile = path.join(project.folder, "profiles.json");
    await writeFile(regFile, JSON.stringify(CUSTOM_MULTI));

    let registryReads = 0;
    const titlesSeen = [];
    const server = createServer({
      agent: standIns({
        verdicts: ["CHANGES_REQUESTED", "APPROVED"],
        on: {
          "reviewer: start": async ({ server: eng }) => {
            const main = [...eng.runs.values()].find((r) => r.key === "human-1");
            titlesSeen.push(main.title);
          },
          "corrector: start": async () => {
            // Mutate table and break profiles.json mid-run!
            await writeFile(path.join(project.repository, "AGENTS.md"), agentsFile({ profile: "amber" }));
            await writeFile(regFile, "{broken-mid-run");
          },
          "closer: start": async () => {
            await writeFile(regFile, '{"default":"amber","default":"amber","profiles":{}}');
          },
        },
      }),
      profilesFile: regFile,
    });
    const origRead = server.host.accountProfiles;
    server.host.accountProfiles = async () => {
      registryReads += 1;
      return origRead();
    };

    const run = await server.start(project.input);
    assert.equal(run.status, "completed", run.detail);
    assert.equal(registryReads, 1, "registry is read exactly once at entry");
    assert.deepEqual(titlesSeen, ["sp-0002 last-items [cobalt, table]", "sp-0002 last-items [cobalt, table]"]);
    assert.equal(run.title, "sp-0002 last-items [cobalt, table]");
    assert.deepEqual(run.result.accountProfile, { alias: "cobalt", source: "table" });
    assert.deepEqual([...server.threads.values()].map(({ options }) => options.model.instanceId), [
      "opaque-codex-11",
      "opaque-claude-22",
      "opaque-codex-11",
      "opaque-claude-22",
    ]);
  });

  it("preserves independent original-changed check when AGENTS.md changes during a review", async (t) => {
    const project = await makeProject(t, { agents: agentsFile({ profile: "cobalt" }) });
    const server = createServer({
      agent: standIns({
        verdicts: ["APPROVED"],
        on: {
          "reviewer: working": async () => {
            await writeFile(path.join(project.repository, "AGENTS.md"), agentsFile({ profile: "amber" }));
          },
        },
      }),
      profiles: CUSTOM_MULTI,
    });
    const run = await server.start(project.input);
    assert.equal(run.status, "stopped");
    assert.match(run.detail, /stopped \(original-changed\).+a tracked file.+Account profile: cobalt \(source: table\)\./);
  });

  it("enters after a manual review with absent or blank id, preserves count and shows source-only change on next run", async (t) => {
    for (const idChange of [(text) => text.replace(/^id: last-items\n/m, ""), (text) => text.replace(/^id: last-items$/m, "id:")]) {
      const manual = {
        accepted: "HX-004",
        next: "HX-005",
        entries: ["### Implementation review 1 of 3, HX-004: CHANGES_REQUESTED"],
        limits: [FREEZE],
        handoff: envelope("HX-005"),
      };
      const project = await makeProject(t, { task: manual, agents: agentsFile({ profile: "cobalt" }) });
      await project.changeTask(idChange);

      const s1 = createServer({
        agent: standIns({ verdicts: ["APPROVED"] }),
        crashes: ["agent HX-005 reviewer.implementation 2 of 3: working"],
        profiles: CUSTOM_MULTI,
      });
      const r1 = await s1.start(project.input);
      assert.match(r1.detail, /stopped \(interrupted\).+Account profile: cobalt \(source: table\)\./);
      assert.equal(r1.title, "sp-0002 [cobalt, table]");

      // Move same alias from table -> machine default and edit unrelated host/profile in registry.
      await writeFile(path.join(project.repository, "AGENTS.md"), agentsFile({ profile: "" }));
      const editedRegistry = {
        ...CUSTOM_MULTI,
        default: "cobalt",
        profiles: {
          ...CUSTOM_MULTI.profiles,
          cobalt: { ...CUSTOM_MULTI.profiles.cobalt, Antigravity: "unused-updated" },
          extra: { Codex: "e-c", "Claude Code": "e-l" },
        },
      };
      const s2 = createServer({ agent: standIns({ verdicts: ["APPROVED"] }), profiles: editedRegistry });
      const r2 = await s2.start(project.input);
      assert.equal(r2.status, "completed", r2.detail);
      assert.equal(r2.title, "sp-0002 [cobalt, machine]");
      assert.deepEqual(r2.result.accountProfile, { alias: "cobalt", source: "machine" });
      assert.equal(r2.result.review, "2 of 3");
      assert.deepEqual(headingsOf(await project.readTask()), [
        "### Implementation review 1 of 3, HX-004: CHANGES_REQUESTED",
        "### Implementation review 2 of 3, HX-005: APPROVED",
      ]);
      assert.deepEqual(await project.readProfileRecord(), {
        version: 2,
        taskPath: TASK_PATH,
        alias: "cobalt",
        phases: {
          implementation: {
            "reviewer.implementation": { host: "Codex", instanceId: "opaque-codex-11" },
            implementer: { host: "Claude Code", instanceId: "opaque-claude-22" },
          },
        },
      });
      assert.deepEqual([...s2.threads.values()].map(({ options }) => options.model.instanceId), ["opaque-codex-11", "opaque-claude-22"]);
    }
  });
});

describe("rejections at entry without fallback", { concurrency: 4 }, () => {
  it("stops before binding or dispatch on duplicate keys, bad headers, unused conflicts, missing host and typos", async (t) => {
    const cases = [
      {
        name: "duplicate JSON keys in registry",
        agents: agentsFile({ profile: "cobalt" }),
        profiles: '{"default":"cobalt","profiles":{"cobalt":{"Codex":"c1","C\\u006fdex":"c2","Claude Code":"cl1"}}}',
        code: "account-profile",
        reason: /duplicate keys/,
      },
      {
        name: "unused row conflicts in table",
        agents: `${agentsFile({ profile: "cobalt" }).replace("| reviewer.implementation", "| arbiter.plan | Antigravity | amber | m | high |\n| reviewer.implementation")}`,
        code: "route",
        reason: /more than one account profile/,
      },
      {
        name: "typo in table does not fall back to machine default",
        agents: agentsFile({ profile: "coblat" }),
        code: "account-profile",
        reason: /"coblat".+table.+not registered/,
      },
      {
        name: "unregistered custom machine default",
        agents: agentsFile({ profile: "" }),
        profiles: { default: "missing-default", profiles: { cobalt: CUSTOM_SINGLE.profiles.cobalt } },
        code: "account-profile",
        reason: /"missing-default".+machine default.+not registered/,
      },
      {
        name: "unregistered implicit personal",
        agents: agentsFile({ profile: "" }),
        profiles: { profiles: { cobalt: CUSTOM_SINGLE.profiles.cobalt } },
        code: "account-profile",
        reason: /"personal".+implicit machine default.+not registered/,
      },
      {
        name: "unknown top-level key fails even when personal is registered",
        agents: agentsFile({ profile: "" }),
        profiles: { defaults: "cobalt", profiles: { personal: CUSTOM_SINGLE.profiles.cobalt } },
        code: "account-profile",
        reason: /unsupported top-level key/,
      },
      {
        name: "missing implementer mapping stops BEFORE reviewer starts",
        agents: agentsFile({ profile: "only-codex" }),
        profiles: {
          default: "amber",
          profiles: {
            "only-codex": { Codex: "opaque-codex-11" },
            amber: { Codex: "opaque-codex-33", "Claude Code": "opaque-claude-44" },
          },
        },
        code: "account-profile",
        reason: /"only-codex".+Claude Code/,
      },
    ];

    for (const c of cases) {
      const project = await makeProject(t, { agents: c.agents });
      const server = createServer({ agent: standIns({ verdicts: ["APPROVED"] }), profiles: c.profiles ?? CUSTOM_MULTI });
      const run = await server.start(project.input);
      assert.equal(run.status, "stopped", c.name);
      assert.match(run.detail, new RegExp(`stopped \\(${c.code}\\)`), `${c.name}: ${run.detail}`);
      assert.match(run.detail, c.reason, `${c.name}: ${run.detail}`);
      assert.equal(run.title, "sp-0002 last-items", `${c.name}: failed selection leaves title without profile`);
      assert.doesNotMatch(run.detail, /Account profile: /, `${c.name}: must not claim an account was used`);
      assert.deepEqual(agentsIn(server.events), [], c.name);
      assert.equal(await readFile(project.profileFile, "utf8").catch(() => null), null, `${c.name}: no profile record created`);
    }
  });
});

describe("the record of the task", { concurrency: 4 }, () => {
  it("pins alias and required instances before first reply, rejects alias/ID changes even with identical IDs, and resumes when restored", async (t) => {
    const project = await makeProject(t, { agents: agentsFile({ profile: "cobalt" }) });
    let registry = structuredClone(CUSTOM_MULTI);
    // Add an alias with identical IDs to verify a different alias still fails!
    registry.profiles.twin = { ...registry.profiles.cobalt };
    const server = createServer({
      agent: standIns({ verdicts: ["APPROVED"] }),
      crashes: [`agent ${REVIEW}: working`],
    });
    server.host.accountProfiles = async () => parseAccountProfiles(JSON.stringify(registry));

    const first = await server.start(project.input);
    assert.match(first.detail, /stopped \(interrupted\)/);
    assert.deepEqual(await project.replies(), [], "stopped before first reply");
    assert.equal((await project.readProfileRecord()).alias, "cobalt");

    // Different alias with identical provider IDs still fails!
    await writeFile(path.join(project.repository, "AGENTS.md"), agentsFile({ profile: "twin" }));
    const wrongAlias = await server.start(project.input);
    assert.match(wrongAlias.detail, /stopped \(account-profile-changed\).+bound to account profile "cobalt", not "twin"/);
    assert.doesNotMatch(wrongAlias.detail, /Account profile: /, "new run failed before verifying selection");

    // Restore alias, remap required Claude Code ID -> stops with account-profile-changed.
    await writeFile(path.join(project.repository, "AGENTS.md"), agentsFile({ profile: "cobalt" }));
    registry.profiles.cobalt["Claude Code"] = "remapped-claude-id";
    const remapped = await server.start(project.input);
    assert.match(remapped.detail, /stopped \(account-profile-changed\).+required provider mappings.+changed/);

    // Restore original mapping -> succeeds!
    registry.profiles.cobalt["Claude Code"] = "opaque-claude-22";
    const done = await server.start(project.input);
    assert.equal(done.status, "completed", done.detail);
  });

  it("stops on corrupt record, wrong taskPath, or missing record alongside stored replies", async (t) => {
    {
      const project = await makeProject(t);
      await mkdir(path.dirname(project.profileFile), { recursive: true });
      await writeFile(project.profileFile, "{broken");
      const run = await createServer({ agent: standIns({ verdicts: ["APPROVED"] }) }).start(project.input);
      assert.match(run.detail, /stopped \(account-profile-changed\).+not valid JSON/);
    }
    {
      const project = await makeProject(t);
      await createProfileRecord(project.profileFile, {
        taskPath: "spartan/tasks/0002-other-slug.md",
        alias: "example",
        bindings: {
          "reviewer.implementation": { host: "Codex", instanceId: "codex-instance" },
          implementer: { host: "Claude Code", instanceId: "claude-instance" },
        },
      });
      const run = await createServer({ agent: standIns({ verdicts: ["APPROVED"] }) }).start(project.input);
      assert.match(run.detail, /stopped \(account-profile-changed\).+0002-other-slug\.md/);
    }
    for (const filename of ["HX-004-implementation-review.txt", "HX-004-implementation-review.not-captured.txt"]) {
      const project = await makeProject(t);
      await mkdir(project.repliesFolder, { recursive: true });
      await writeFile(path.join(project.repliesFolder, filename), "reply");
      const run = await createServer({ agent: standIns({ verdicts: ["APPROVED"] }) }).start(project.input);
      assert.match(run.detail, /stopped \(account-profile-changed\).+missing, while replies are already stored/);
      assert.equal(await readFile(project.profileFile, "utf8").catch(() => null), null);
    }
  });

  it("keeps account profile record drafts inside .spartan-t3code across crashes", async (t) => {
    const opsRoot = await mkdtemp(path.join(await realpath(os.tmpdir()), "spartan-draft-"));
    t.after(() => rm(opsRoot, { recursive: true, force: true }));
    const metaDir = path.join(opsRoot, ".spartan-t3code");
    const target = path.join(metaDir, "0002-account-profile.json");
    const record = {
      taskPath: TASK_PATH,
      alias: "cobalt",
      bindings: {
        "reviewer.implementation": { host: "Codex", instanceId: "c1" },
        implementer: { host: "Claude Code", instanceId: "cl1" },
      },
    };

    for (const effect of ["link", "rm"]) {
      const sub = path.join(opsRoot, `run-${effect}`);
      const subMeta = path.join(sub, ".spartan-t3code");
      const subTarget = path.join(subMeta, "0002-account-profile.json");
      const script = `
        import fs from "node:fs/promises";
        import { syncBuiltinESMExports } from "node:module";
        fs.${effect} = () => (process.kill(process.pid, "SIGKILL"), new Promise(() => {}));
        syncBuiltinESMExports();
        const { createProfileRecord } = await import(${JSON.stringify(new URL("../src/account-profiles.mjs", import.meta.url).href)});
        await createProfileRecord(${JSON.stringify(subTarget)}, ${JSON.stringify(record)});`;
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: "ignore" });
      const [, signal] = await once(child, "exit");
      assert.equal(signal, "SIGKILL");
      assert.deepEqual(await readdir(sub), [".spartan-t3code"], `cut at ${effect}: no draft in opsRoot`);
      assert.ok((await readdir(subMeta)).some((name) => name.startsWith(".draft-")), `cut at ${effect}: draft stayed in .spartan-t3code`);
    }
    assert.equal(await createProfileRecord(target, record), true);
    assert.equal(await createProfileRecord(target, record), true, "identical replay succeeds");
    assert.equal(await createProfileRecord(target, { ...record, alias: "amber" }), false, "never replaces existing different record");
  });
});

describe("cancellation visibility", { concurrency: 4 }, () => {
  it("reports 'no profile selected' when cancelled before selection, also in a task that had a run", async (t) => {
    const project = await makeProject(t, { agents: agentsFile({ profile: "cobalt" }) });
    const s1 = createServer({ agent: standIns({ verdicts: ["APPROVED"] }), profiles: CUSTOM_MULTI });
    assert.equal((await s1.start(project.input)).status, "completed");

    const s2 = createServer({ agent: standIns({ verdicts: [] }), profiles: CUSTOM_MULTI });
    s2.cancelsAt = "before prepare";
    const r2 = await s2.start(project.input);
    assert.equal(r2.status, "cancelled");
    assert.equal(s2.notifications.length, 1);
    assert.match(s2.notifications[0].message, /Account profile: no profile selected\./);
    assert.doesNotMatch(s2.notifications[0].message, /cobalt/);
  });

  it("reports the profile when cancelled between stages, and none when T3 Code was down", async (t) => {
    const cancelled = async (prepare) => {
      const project = await makeProject(t, { agents: agentsFile({ profile: "cobalt" }) });
      const server = createServer({ agent: standIns({ verdicts: ["CHANGES_REQUESTED", "APPROVED"] }), profiles: CUSTOM_MULTI });
      prepare(server);
      assert.equal((await server.start(project.input)).status, "cancelled");
      return server.notifications[0].message;
    };
    assert.match(await cancelled((server) => (server.cancelsAt = "before decide 2")), /Account profile: cobalt \(source: table\)\./);
    const whileDown = (server) => {
      server.beforeReturn = () => server.cancelAll("Not now.");
      server.crashAt("before HX-005 reviewer.implementation 2 of 3");
    };
    assert.match(await cancelled(whileDown), /Account profile: no profile selected\./);
  });
});
