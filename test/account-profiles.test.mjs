// Account profile selection, duplicate-key rejection, entry-only continuity, restart checks,
// wrong-provider reply rejection and cancellation visibility.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { createProfileRecord, parseAccountProfiles, profileDigest, readAccountProfiles } from "../src/account-profiles.mjs";
import { sectionText } from "../src/task-file.mjs";
import { standIns, summaryText } from "./support/agents.mjs";
import { createServer, loseDisk } from "./support/engine.mjs";
import { agentsFile, envelope, FREEZE, git, headingsOf, makeProject, TASK_PATH } from "./support/project.mjs";

const REVIEW = "HX-004 reviewer.implementation 1 of 3";
const CORRECT = "HX-004 implementer 1 of 3";
const agentsIn = (events) => events.filter((event) => event.startsWith("agent HX")).map((event) => event.slice(6));
const snapshot = async (project) => ({
  task: await project.readTask(),
  state: await readFile(project.stateFile, "utf8").catch(() => null),
  profile: await readFile(project.profileFile, "utf8").catch(() => null),
  replies: await project.replies(),
});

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
  it("accepts valid single, multiple and constructor profile aliases without personal or work", () => {
    const single = parseAccountProfiles(JSON.stringify(CUSTOM_SINGLE));
    assert.equal(single.ok, true);
    assert.equal(single.registry.defaultProfile, "cobalt");
    assert.equal(single.registry.defaultExplicit, true);
    assert.equal(single.registry.profiles.cobalt.Codex, "opaque-codex-11");

    const multi = parseAccountProfiles(JSON.stringify(CUSTOM_MULTI));
    assert.equal(multi.ok, true);
    assert.equal(Object.hasOwn(multi.registry.profiles, "constructor"), true);
    assert.equal(multi.registry.profiles.constructor["Claude Code"], "opaque-claude-66");
  });

  it("applies implicit personal only when default key is omitted", () => {
    const res = parseAccountProfiles(JSON.stringify({ profiles: { personal: { Codex: "c1", "Claude Code": "cl1" } } }));
    assert.equal(res.ok, true);
    assert.equal(res.registry.defaultProfile, "personal");
    assert.equal(res.registry.defaultExplicit, false);
  });

  it("rejects duplicate keys at root, alias and host levels including JSON escapes and identical values", () => {
    const cases = [
      '{"default":"cobalt","default":"amber","profiles":{"cobalt":{"Codex":"c1","Claude Code":"cl1"}}}',
      '{"default":"cobalt","\\u0064efault":"cobalt","profiles":{"cobalt":{"Codex":"c1","Claude Code":"cl1"}}}',
      '{"profiles":{"cobalt":{"Codex":"c1","Claude Code":"cl1"}},"pr\\u006ffiles":{"amber":{"Codex":"c2","Claude Code":"cl2"}}}',
      '{"profiles":{"cobalt":{"Codex":"c1","Claude Code":"cl1"},"cobalt":{"Codex":"c2","Claude Code":"cl2"}}}',
      '{"profiles":{"cobalt":{"Codex":"c1","Claude Code":"cl1"},"c\\u006fbalt":{"Codex":"c1","Claude Code":"cl1"}}}',
      '{"profiles":{"cobalt":{"Codex":"c1","Codex":"c2","Claude Code":"cl1"}}}',
      '{"profiles":{"cobalt":{"Codex":"c1","C\\u006fdex":"c1","Claude Code":"cl1"}}}',
      // Duplicate inside an unused profile is still rejected.
      '{"default":"cobalt","profiles":{"cobalt":{"Codex":"c1","Claude Code":"cl1"},"other":{"Codex":"secret-dup","Codex":"secret-dup"}}}',
    ];
    for (const raw of cases) {
      const res = parseAccountProfiles(raw);
      assert.equal(res.ok, false, raw);
      assert.match(res.reason, /duplicate keys/);
      assert.doesNotMatch(res.reason, /secret-dup/);
    }
    // Same host names under separate aliases remain valid, including strings containing braces/colons.
    const valid = parseAccountProfiles(
      '{"profiles":{"a":{"Codex":"c1","Claude Code":"cl1","Note":"{\\"k\\":\\"v\\",\\"k\\":\\"v\\"}"},"b":{"Codex":"c2","Claude Code":"cl2"}}}',
    );
    assert.equal(valid.ok, true, valid.reason);
  });

  it("rejects unknown top-level keys even when personal is registered", () => {
    const base = { personal: { Codex: "c1", "Claude Code": "cl1" } };
    for (const bad of [
      JSON.stringify({ defaults: "cobalt", profiles: base }),
      JSON.stringify({ defaultProfile: "cobalt", profiles: base }),
      `{"__proto__":"secret-proto","profiles":${JSON.stringify(base)}}`,
      JSON.stringify({ default: "personal", extra: "secret-val", profiles: base }),
    ]) {
      const res = parseAccountProfiles(bad);
      assert.equal(res.ok, false, bad);
      assert.match(res.reason, /unsupported top-level key/);
      assert.doesNotMatch(res.reason, /secret-proto|secret-val/);
    }
  });

  it("rejects malformed JSON without quoting parser excerpts or registry contents", () => {
    const res = parseAccountProfiles('{"profiles":{"cobalt":{"Codex":"secret-token-xyz"');
    assert.equal(res.ok, false);
    assert.match(res.reason, /not valid JSON/);
    assert.doesNotMatch(res.reason, /secret-token-xyz|cobalt|Codex/);
  });

  it("rejects invalid structures, blank names and blank IDs", () => {
    const cases = [
      "[]",
      '"text"',
      "null",
      "{}",
      JSON.stringify({ default: "", profiles: {} }),
      JSON.stringify({ default: "  ", profiles: {} }),
      JSON.stringify({ default: " cobalt", profiles: {} }),
      JSON.stringify({ default: 123, profiles: {} }),
      JSON.stringify({ profiles: [] }),
      JSON.stringify({ profiles: { "": { Codex: "c1" } } }),
      JSON.stringify({ profiles: { " cobalt ": { Codex: "c1" } } }),
      JSON.stringify({ profiles: { cobalt: "not-an-object" } }),
      JSON.stringify({ profiles: { cobalt: { "": "c1" } } }),
      JSON.stringify({ profiles: { cobalt: { Codex: "" } } }),
      JSON.stringify({ profiles: { cobalt: { Codex: "  " } } }),
      JSON.stringify({ profiles: { cobalt: { Codex: " c1 " } } }),
      JSON.stringify({ profiles: { cobalt: { Codex: 42 } } }),
    ];
    for (const raw of cases) {
      const res = parseAccountProfiles(raw);
      assert.equal(res.ok, false, raw);
    }
  });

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
  let home;
  const { HOME, XDG_CONFIG_HOME } = process.env;
  before(async () => {
    home = await mkdtemp(path.join(await realpath(os.tmpdir()), "spartan-prof-home-"));
    Object.assign(process.env, { HOME: home, XDG_CONFIG_HOME: home });
  });
  after(async () => {
    Object.assign(process.env, { HOME, ...(XDG_CONFIG_HOME === undefined ? {} : { XDG_CONFIG_HOME }) });
    await rm(home, { recursive: true, force: true });
  });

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

  it("covers the full precedence order: table > project > custom machine default > implicit personal", async (t) => {
    const withPersonal = {
      profiles: {
        personal: { Codex: "imp-codex", "Claude Code": "imp-claude" },
        cobalt: { Codex: "opaque-codex-11", "Claude Code": "opaque-claude-22" },
        amber: { Codex: "opaque-codex-33", "Claude Code": "opaque-claude-44" },
      },
    };
    {
      const project = await makeProject(t, { agents: agentsFile({ profile: "cobalt" }), accountProfile: "amber" });
      const server = createServer({ agent: standIns({ verdicts: ["APPROVED"] }), profiles: CUSTOM_MULTI });
      const run = await server.start(project.input);
      assert.equal(run.status, "completed", run.detail);
      assert.deepEqual(run.result.accountProfile, { alias: "cobalt", source: "table" });
      assert.deepEqual([...server.threads.values()].map(({ options }) => options.model.instanceId), ["opaque-codex-11", "opaque-claude-22"]);
    }
    {
      const project = await makeProject(t, { agents: agentsFile({ profile: "" }), accountProfile: "cobalt" });
      const server = createServer({ agent: standIns({ verdicts: ["APPROVED"] }), profiles: CUSTOM_MULTI });
      const run = await server.start(project.input);
      assert.equal(run.status, "completed", run.detail);
      assert.deepEqual(run.result.accountProfile, { alias: "cobalt", source: "project" });
      assert.equal(run.title, "sp-0002 last-items [cobalt, project]");
      assert.deepEqual([...server.threads.values()].map(({ options }) => options.model.instanceId), ["opaque-codex-11", "opaque-claude-22"]);
    }
    {
      const project = await makeProject(t, { agents: agentsFile({ profile: "" }) });
      await writeFile(path.join(home, ".gitconfig"), "[spartan]\n\tt3AccountProfile = cobalt\n");
      t.after(() => rm(path.join(home, ".gitconfig"), { force: true }));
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

  it("changing only the repeated table name switches both providers on first use despite a different project default", async (t) => {
    const project = await makeProject(t, { agents: agentsFile({ profile: "cobalt" }), accountProfile: "amber" });
    await writeFile(path.join(project.repository, "AGENTS.md"), agentsFile({ profile: "constructor" }));
    const server = createServer({ agent: standIns({ verdicts: ["APPROVED"] }), profiles: CUSTOM_MULTI });
    const run = await server.start(project.input);
    assert.equal(run.status, "completed", run.detail);
    assert.deepEqual([...server.threads.values()].map(({ options }) => options.model.instanceId), ["opaque-codex-55", "opaque-claude-66"]);
  });

  it("obsolete Git settings cannot select an account when registry lacks the profile", async (t) => {
    const project = await makeProject(t, { agents: agentsFile({ profile: "ghost" }) });
    await git(project.repository, "config", "--local", "spartan.t3Context", "ghost");
    await git(project.repository, "config", "--local", "spartan.t3Codex", "legacy-codex");
    await git(project.repository, "config", "--local", "spartan.t3Claude", "legacy-claude");
    const server = createServer({ agent: standIns({ verdicts: ["APPROVED"] }), profiles: CUSTOM_SINGLE });
    const run = await server.start(project.input);
    assert.equal(run.status, "stopped");
    assert.match(run.detail, /stopped \(account-profile\).+"ghost"/);
    assert.deepEqual(agentsIn(server.events), []);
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
            // Mutate table, project setting and break profiles.json mid-run!
            await writeFile(path.join(project.repository, "AGENTS.md"), agentsFile({ profile: "amber" }));
            await git(project.repository, "config", "--local", "spartan.t3AccountProfile", "amber");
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

      // Move same alias from table -> project setting and edit unrelated host/profile in registry.
      await writeFile(path.join(project.repository, "AGENTS.md"), agentsFile({ profile: "" }));
      await git(project.repository, "config", "--local", "spartan.t3AccountProfile", "cobalt");
      const editedRegistry = {
        ...CUSTOM_MULTI,
        profiles: {
          ...CUSTOM_MULTI.profiles,
          cobalt: { ...CUSTOM_MULTI.profiles.cobalt, Antigravity: "unused-updated" },
          extra: { Codex: "e-c", "Claude Code": "e-l" },
        },
      };
      const s2 = createServer({ agent: standIns({ verdicts: ["APPROVED"] }), profiles: editedRegistry });
      const r2 = await s2.start(project.input);
      assert.equal(r2.status, "completed", r2.detail);
      assert.equal(r2.title, "sp-0002 [cobalt, project]");
      assert.deepEqual(r2.result.accountProfile, { alias: "cobalt", source: "project" });
      assert.equal(r2.result.review, "2 of 3");
      assert.deepEqual(headingsOf(await project.readTask()), [
        "### Implementation review 1 of 3, HX-004: CHANGES_REQUESTED",
        "### Implementation review 2 of 3, HX-005: APPROVED",
      ]);
      assert.deepEqual(await project.readProfileRecord(), {
        version: 1,
        taskPath: TASK_PATH,
        alias: "cobalt",
        digest: profileDigest({ Codex: "opaque-codex-11", "Claude Code": "opaque-claude-22" }),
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
        name: "both Account profile and Client context headers",
        agents: agentsFile({ profile: "cobalt" })
          .replace("| Effort |", "| Client context | Effort |")
          .replace("| --- |", "| --- | --- |")
          .replace(/\| high \|/g, "| cobalt | high |")
          .replace(/\| medium \|/g, "| cobalt | medium |"),
        code: "route",
        reason: /remove the "Client context" column/,
      },
      {
        name: "obsolete Client context header alone",
        agents: agentsFile({ profile: "cobalt" }).replace("Account profile", "Client context"),
        code: "route",
        reason: /rename it to "Account profile"/,
      },
      {
        name: "typo in table does not fall back to project setting or machine default",
        agents: agentsFile({ profile: "coblat" }),
        accountProfile: "cobalt",
        code: "account-profile",
        reason: /"coblat".+table.+not registered/,
      },
      {
        name: "typo in project setting does not fall back to machine default",
        agents: agentsFile({ profile: "" }),
        accountProfile: "coblat",
        code: "account-profile",
        reason: /"coblat".+spartan\.t3AccountProfile.+not registered/,
      },
      {
        name: "blank local project setting does not fall back to machine default",
        agents: agentsFile({ profile: "" }),
        accountProfile: "   ",
        code: "settings",
        reason: /spartan\.t3AccountProfile.+blank/,
      },
      {
        name: "duplicate local project setting does not fall back to machine default",
        agents: agentsFile({ profile: "" }),
        before: async (project) => {
          await git(project.repository, "config", "--local", "spartan.t3AccountProfile", "cobalt");
          await git(project.repository, "config", "--local", "--add", "spartan.t3AccountProfile", "amber");
        },
        code: "settings",
        reason: /spartan\.t3AccountProfile.+2 times/,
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
      const project = await makeProject(t, { agents: c.agents, accountProfile: c.accountProfile ?? null });
      await c.before?.(project);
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

describe("continuity, restart resumption and byte-for-byte holds", { concurrency: 4 }, () => {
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

  it("stops on corrupt record, wrong taskPath, or missing record alongside workflow evidence", async (t) => {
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
        digest: profileDigest({ Codex: "codex-instance", "Claude Code": "claude-instance" }),
      });
      const run = await createServer({ agent: standIns({ verdicts: ["APPROVED"] }) }).start(project.input);
      assert.match(run.detail, /stopped \(account-profile-changed\).+0002-other-slug\.md/);
    }
    for (const filename of ["HX-004-implementation-review.txt", "HX-004-implementation-review.not-captured.txt"]) {
      const project = await makeProject(t);
      await mkdir(project.repliesFolder, { recursive: true });
      await writeFile(path.join(project.repliesFolder, filename), "reply");
      const run = await createServer({ agent: standIns({ verdicts: ["APPROVED"] }) }).start(project.input);
      assert.match(run.detail, /stopped \(account-profile-changed\).+missing, while workflow state or replies already exist/);
      assert.equal(await readFile(project.profileFile, "utf8").catch(() => null), null);
    }
  });

  it("keeps account profile record drafts inside .spartan-t3code across crashes", async (t) => {
    const opsRoot = await mkdtemp(path.join(await realpath(os.tmpdir()), "spartan-draft-"));
    t.after(() => rm(opsRoot, { recursive: true, force: true }));
    const metaDir = path.join(opsRoot, ".spartan-t3code");
    const target = path.join(metaDir, "0002-account-profile.json");
    const record = { taskPath: TASK_PATH, alias: "cobalt", digest: profileDigest({ Codex: "c1", "Claude Code": "cl1" }) };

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

  it("same-ID crash replay with cached decisions holds on profile failure, preserves finished & recorded states byte-for-byte, and shows source-only change on resumption", async (t) => {
    // 1. Crash at before task write 2 with saved `finished` state (same run AND new run).
    for (const sameRun of [true, false]) {
      const project = await makeProject(t, { agents: agentsFile({ profile: "cobalt" }) });
      let broken = false;
      const server = createServer({
        agent: standIns({ verdicts: ["CHANGES_REQUESTED", "APPROVED"] }),
        crashes: sameRun ? ["before task write 2"] : [],
      });
      server.host.accountProfiles = async () =>
        broken ? parseAccountProfiles('{"defaults":"cobalt","profiles":{}}') : parseAccountProfiles(JSON.stringify(CUSTOM_MULTI));

      let saved = null;
      const breakRegistry = async () => {
        broken = true;
        saved = await snapshot(project);
        assert.equal(JSON.parse(saved.state).kind, "finished");
      };

      if (sameRun) {
        server.beforeReturn = breakRegistry;
        const run = await server.start(project.input);
        assert.equal(run.status, "stopped");
        assert.match(run.detail, /stopped \(account-profile\).+Account profile: cobalt \(source: table\)\..+half-way, and nothing was written/);
        assert.deepEqual(await snapshot(project), saved, "same-run crash preserved finished state & task byte-for-byte");
      } else {
        const disk = loseDisk(server, "before task write 2");
        await server.start(project.input);
        assert.ok(disk.lost);
        disk.restore();
        await breakRegistry();
        const run = await server.start(project.input);
        assert.equal(run.status, "stopped");
        assert.match(run.detail, /stopped \(account-profile\).+half-way, and nothing was written/);
        assert.doesNotMatch(run.detail, /Account profile: /, "new run failed before verifying selection");
        assert.deepEqual(await snapshot(project), saved, "new-run preserved finished state & task byte-for-byte");
      }

      // Restore registry -> completes without repeating the saved correction!
      broken = false;
      const from = server.events.length;
      const done = await server.start(project.input);
      assert.equal(done.status, "completed", done.detail);
      assert.ok(!agentsIn(server.events.slice(from)).includes(CORRECT), "saved correction was not repeated");
    }

    // 2. Crash at `lost decide 1` after binding initialized -> rejected resumption still reports prior selection.
    {
      const project = await makeProject(t, { agents: agentsFile({ profile: "cobalt" }) });
      let broken = false;
      const server = createServer({ agent: standIns({ verdicts: ["APPROVED"] }), crashes: ["lost decide 1"] });
      server.host.accountProfiles = async () =>
        broken ? parseAccountProfiles('{"profiles":{"cobalt":{"Codex":"c1","Codex":"c2"}}}') : parseAccountProfiles(JSON.stringify(CUSTOM_MULTI));
      server.beforeReturn = async () => {
        broken = true;
      };
      const run = await server.start(project.input);
      assert.equal(run.status, "stopped");
      assert.match(run.detail, /stopped \(account-profile\).+duplicate keys.+Account profile: cobalt \(source: table\)\./);
      assert.deepEqual(agentsIn(server.events), []);
    }

    // 3. Same-ID crash replay at `before task write 1` with source-only change (`table` -> `project`) succeeds and shows new source!
    {
      const project = await makeProject(t, { agents: agentsFile({ profile: "" }), accountProfile: "cobalt" });
      let registry = structuredClone(CUSTOM_MULTI);
      registry.default = "cobalt";
      const server = createServer({ agent: standIns({ verdicts: ["APPROVED"] }), crashes: ["before task write 1"] });
      server.host.accountProfiles = async () => parseAccountProfiles(JSON.stringify(registry));
      server.beforeReturn = async () => {
        // Move source from project -> machine default (no tracked file edit so review stays valid).
        await git(project.repository, "config", "--local", "--unset", "spartan.t3AccountProfile");
      };
      const run = await server.start(project.input);
      assert.equal(run.status, "completed", run.detail);
      assert.equal(run.title, "sp-0002 last-items [cobalt, machine]");
      assert.deepEqual(run.result.accountProfile, { alias: "cobalt", source: "machine" });
    }

    // 4. Earlier `recorded` state protected byte-for-byte on a new run with broken profile.
    {
      const project = await makeProject(t, { agents: agentsFile({ profile: "cobalt" }) });
      let broken = false;
      const server = createServer({ agent: standIns({ verdicts: ["CHANGES_REQUESTED", "APPROVED"] }) });
      server.host.accountProfiles = async () =>
        broken ? parseAccountProfiles("{bad") : parseAccountProfiles(JSON.stringify(CUSTOM_MULTI));
      const disk = loseDisk(server, "after task write 1", { fails: false });
      await server.start(project.input);
      disk.restore();
      const saved = await snapshot(project);
      assert.equal(JSON.parse(saved.state).kind, "recorded");

      broken = true;
      const held = await server.start(project.input);
      assert.match(held.detail, /stopped \(account-profile\).+half-way, and nothing was written/);
      assert.deepEqual(await snapshot(project), saved, "earlier recorded state preserved byte-for-byte");
    }

    // 5. Cancellation during recovery after crash at `before task write 2` with broken profile preserves finished state byte-for-byte.
    {
      const project = await makeProject(t, { agents: agentsFile({ profile: "cobalt" }) });
      let broken = false;
      let saved = null;
      const server = createServer({ agent: standIns({ verdicts: ["CHANGES_REQUESTED", "APPROVED"] }) });
      server.host.accountProfiles = async () =>
        broken ? parseAccountProfiles("{bad") : parseAccountProfiles(JSON.stringify(CUSTOM_MULTI));

      server.beforeReturn = async () => {
        broken = true;
        saved = await snapshot(project);
        assert.equal(JSON.parse(saved.state).kind, "finished");
        server.cancelAll("Not now.");
      };
      server.crashAt("before task write 2");

      const run = await server.start(project.input);
      assert.equal(run.status, "cancelled");
      assert.ok(saved);
      assert.deepEqual(await snapshot(project), saved, "cancellation during crash recovery did not advance task or overwrite state");
      assert.match(server.notifications[0].message, /stopped \(account-profile\).+half-way, and nothing was written/);
      assert.match(server.notifications[0].message, /Account profile: cobalt \(source: table\)\./);
    }
  });
});

describe("wrong-provider reply adoption protection", { concurrency: 4 }, () => {
  const BLOCKED_REPLY = summaryText("HX-004", {
    result: "BLOCKED",
    work: "- UNTRUSTED-WORK-MARKER",
    evidence: "- UNTRUSTED-EVIDENCE-MARKER",
    blocker: "UNTRUSTED-BLOCKER-MARKER",
  });
  const UNTRUSTED = /UNTRUSTED-(WORK|EVIDENCE|BLOCKER)-MARKER/;

  const runCase = async (t, { wrongProvider, hook, failShowThread = false }) => {
    const project = await makeProject(t, { agents: agentsFile({ profile: "cobalt" }) });
    const server = createServer({
      agent: standIns({
        verdicts: ["CHANGES_REQUESTED"],
        on: {
          "corrector: start": async ({ thread }) => {
            if (wrongProvider) thread.providerInstanceId = "wrong-claude-instance";
          },
          "corrector: corrected": hook,
        },
      }),
      profiles: CUSTOM_MULTI,
    });
    if (failShowThread) {
      const orig = server.host.showThread;
      server.host.showThread = async (...args) => {
        if (server.runs.get([...server.runs.keys()].at(-1))?.key.includes("implementer")) throw new Error("thread lookup failed");
        return orig(...args);
      };
    }
    const run = await server.start(project.input);
    return { project, server, run, task: await project.readTask(), state: await readFile(project.stateFile, "utf8") };
  };

  it("discards a valid BLOCKED summary from a wrong provider on ordinary stop, pending request and cancellation (including before thread observation)", async (t) => {
    const scenarios = [
      {
        name: "ordinary stop (mode mismatch)",
        hook: async () => ({ outcome: "done", value: BLOCKED_REPLY }),
        status: "stopped",
        code: "mode",
      },
      {
        name: "pending request masking provider mismatch",
        hook: async ({ thread }) => {
          thread.pendingRequestCount = 1;
          return { outcome: "done", value: BLOCKED_REPLY };
        },
        status: "stopped",
        code: "request",
      },
      {
        name: "cancellation before look observes thread",
        hook: async ({ server }) => {
          server.cancelAll("Not now.");
          return { outcome: "done", value: BLOCKED_REPLY };
        },
        status: "cancelled",
        code: "cancelled",
        noLook: true,
      },
    ];

    for (const s of scenarios) {
      const { run, server, task, state } = await runCase(t, { wrongProvider: true, hook: s.hook });
      assert.equal(run.status, s.status, s.name);
      if (s.noLook) {
        assert.equal(server.events.some((e) => e.startsWith(`step ${CORRECT}: look`)), false, "cancelled before look observed thread");
      }
      assert.doesNotMatch(task, UNTRUSTED, `${s.name}: wrong-provider reply must never reach task`);
      assert.doesNotMatch(state, UNTRUSTED, `${s.name}: wrong-provider reply must never reach saved state`);
      assert.match(sectionText(task, "Blockers"), new RegExp(`^- Stopped by the workflow in the corrections of HX-004 \\(${s.code}\\):`), s.name);
    }
  });

  it("discards reply when answering thread provider cannot be verified", async (t) => {
    const { run, task, state } = await runCase(t, {
      wrongProvider: false,
      failShowThread: true,
      hook: async ({ server }) => {
        server.cancelAll("Not now.");
        return { outcome: "done", value: BLOCKED_REPLY };
      },
    });
    assert.equal(run.status, "cancelled");
    assert.doesNotMatch(task, UNTRUSTED);
    assert.doesNotMatch(state, UNTRUSTED);
    assert.match(sectionText(task, "Blockers"), /^- Stopped by the workflow in the corrections of HX-004 \(cancelled\):/);
  });

  it("matching-provider control preserves a valid BLOCKED summary on cancellation", async (t) => {
    const { run, task } = await runCase(t, {
      wrongProvider: false,
      hook: async ({ server }) => {
        server.cancelAll("Not now.");
        return { outcome: "done", value: BLOCKED_REPLY };
      },
    });
    assert.equal(run.status, "cancelled");
    assert.match(sectionText(task, "Blockers"), /UNTRUSTED-BLOCKER-MARKER/);
    assert.match(sectionText(task, "Work Completed"), /UNTRUSTED-WORK-MARKER/);
  });
});

describe("cancellation visibility", { concurrency: 4 }, () => {
  it("reports 'no profile selected' when cancelled before selection, even if an earlier run wrote run details", async (t) => {
    const project = await makeProject(t, { agents: agentsFile({ profile: "cobalt" }) });
    const s1 = createServer({ agent: standIns({ verdicts: ["APPROVED"] }), profiles: CUSTOM_MULTI });
    assert.equal((await s1.start(project.input)).status, "completed");
    assert.equal((await project.readRunProfile()).alias, "cobalt");

    const s2 = createServer({ agent: standIns({ verdicts: [] }), profiles: CUSTOM_MULTI });
    s2.cancelsAt = "before prepare";
    const r2 = await s2.start(project.input);
    assert.equal(r2.status, "cancelled");
    assert.equal(s2.notifications.length, 1);
    assert.match(s2.notifications[0].message, /Account profile: no profile selected\./);
    assert.doesNotMatch(s2.notifications[0].message, /cobalt/);
  });

  it("reports verified profile and entry source when cancelled between stages or after session loss", async (t) => {
    {
      const project = await makeProject(t, { agents: agentsFile({ profile: "cobalt" }) });
      const server = createServer({ agent: standIns({ verdicts: ["CHANGES_REQUESTED"] }), profiles: CUSTOM_MULTI });
      server.cancelsAt = "before decide 2";
      const run = await server.start(project.input);
      assert.equal(run.status, "cancelled");
      assert.match(server.notifications[0].message, /Account profile: cobalt \(source: table\)\./);
    }
    {
      const project = await makeProject(t, { agents: agentsFile({ profile: "" }), accountProfile: "cobalt" });
      const server = createServer({ agent: standIns({ verdicts: ["CHANGES_REQUESTED", "APPROVED"] }), profiles: CUSTOM_MULTI });
      server.beforeReturn = () => server.cancelAll("Not now.");
      server.crashAt("before HX-005 reviewer.implementation 2 of 3");
      const run = await server.start(project.input);
      assert.equal(run.status, "cancelled");
      assert.match(server.notifications[0].message, /Account profile: cobalt \(source: project\)\./);
    }
  });
});
