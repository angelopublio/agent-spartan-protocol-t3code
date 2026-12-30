// Integration coverage for Codex + Antigravity and Codex + Claude Code host selection,
// version 1 compatibility, changed host/provider bindings, partial corrections, wrong-provider
// replies, session loss, cancellation and crash recovery.

import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import { parseAccountProfiles, profileDigest } from "../src/account-profiles.mjs";
import { sectionText } from "../src/task-file.mjs";
import { setFields, standIns, summaryText } from "./support/agents.mjs";
import { createServer, loseDisk } from "./support/engine.mjs";
import { agentsFile, CORRECTED, envelope, FREEZE, headingsOf, makeProject, TASK_PATH } from "./support/project.mjs";

const REVIEW = "HX-004 reviewer.implementation 1 of 3";
const CORRECT = "HX-004 implementer 1 of 3";
const agentsIn = (events) => events.filter((event) => event.startsWith("agent HX")).map((event) => event.slice(6));
const snapshot = async (project) => ({
  task: await project.readTask(),
  state: await readFile(project.stateFile, "utf8").catch(() => null),
  profile: await readFile(project.profileFile, "utf8").catch(() => null),
  replies: await project.replies(),
});

const AGY_ONLY_PROFILES = {
  default: "cobalt",
  profiles: {
    cobalt: { Codex: "codex-agy-1", Antigravity: "agy-instance-1" },
  },
};

const BOTH_PROFILES = {
  default: "cobalt",
  profiles: {
    cobalt: { Codex: "codex-1", "Claude Code": "claude-1", Antigravity: "agy-1" },
  },
};

const agyAgents = (overrides = {}) =>
  agentsFile({
    profile: "cobalt",
    reviewer: "Codex | cobalt | gpt-6.3-astra | high",
    implementer: "Antigravity | cobalt | gemini-4-neon | high",
    ...overrides,
  });

const agyEnvelope = (handoff, model = "gemini-4-neon") => `\`\`\`text
Recommended execution (human decides):
- Host: Antigravity (the repository binds implementer to Antigravity)
- Model and effort: ${model} at high effort
- Role: implementer
- Handoff: ${handoff}
- Permission: writable
- Invocation: Name the spartan skill and use the prompt below.
\`\`\`

\`\`\`text
Open \`${TASK_PATH}\` (handoff ${handoff}).

Act as implementer. Add the remaining test.
Run the relevant repository checks and update the same task file.

Return only the next handoff, or a completion notice if no work remains.
\`\`\``;

describe("Codex + Antigravity workflow end to end", { concurrency: 4 }, () => {
  it("runs review, Antigravity correction, re-review and closing without a Claude Code mapping", async (t) => {
    const project = await makeProject(t, { agents: agyAgents() });
    const server = createServer({
      agent: standIns({ verdicts: ["CHANGES_REQUESTED", "APPROVED"] }),
      profiles: AGY_ONLY_PROFILES,
    });
    const run = await server.start(project.input);

    assert.equal(run.status, "completed", run.detail);
    assert.deepEqual(run.result.accountProfile, { alias: "cobalt", source: "table" });
    assert.equal(run.title, "sp-0002 last-items [cobalt, table]");
    assert.deepEqual(agentsIn(server.events), [
      "HX-004 reviewer.implementation 1 of 3",
      "HX-004 implementer 1 of 3",
      "HX-005 reviewer.implementation 2 of 3",
      "HX-006 implementer 2 of 3",
    ]);

    const threads = [...server.threads.values()];
    assert.deepEqual(
      threads.map(({ thread }) => [thread.title, thread.runtimeMode, thread.providerInstanceId, thread.model]),
      [
        ["reviewer.implementation (codex astra)", "auto-accept-edits", "codex-agy-1", "gpt-6.3-astra"],
        ["implementer (antigravity neon)", "auto", "agy-instance-1", "gemini-4-neon"],
        ["reviewer.implementation (codex astra)", "auto-accept-edits", "codex-agy-1", "gpt-6.3-astra"],
        ["implementer (antigravity neon)", "auto", "agy-instance-1", "gemini-4-neon"],
      ],
    );
    assert.deepEqual(threads[0].options.model.options, [{ id: "reasoningEffort", value: "high" }]);
    assert.deepEqual(threads[1].options.model.options, [{ id: "thought_level", value: "high" }]);
    assert.deepEqual(threads[3].options.model.options, [{ id: "thought_level", value: "high" }]);
    assert.match(threads[3].options.brief, /^- Invocation: Name the spartan skill and use the prompt below\.$/m);
    assert.match(threads[3].options.brief, /Antigravity through T3 Code, gemini-4-neon, high effort, vendor Google/);
    assert.doesNotMatch(threads[1].options.brief, /Use the spartan skill|(?:^|\s)[/$]spartan\b/);

    const task = await project.readTask();
    assert.deepEqual(headingsOf(task), [
      "### Implementation review 1 of 3, HX-004: CHANGES_REQUESTED",
      "### Implementation review 2 of 3, HX-005: APPROVED",
    ]);
    assert.match(sectionText(task, "Work Completed"), /Antigravity through T3 Code, gemini-4-neon, high effort, vendor Google/);
    assert.equal(await readFile(path.join(project.repository, "src/last-items.mjs"), "utf8"), CORRECTED);
    assert.deepEqual(await project.readProfileRecord(), {
      version: 2,
      taskPath: TASK_PATH,
      alias: "cobalt",
      phases: {
        implementation: {
          "reviewer.implementation": { host: "Codex", instanceId: "codex-agy-1" },
          implementer: { host: "Antigravity", instanceId: "agy-instance-1" },
        },
      },
    });
  });

  it("supports Antigravity with an Anthropic model and work-left closing envelopes", async (t) => {
    const project = await makeProject(t, {
      agents: agyAgents({ implementer: "Antigravity | cobalt | claude-opus-5-6 | high" }),
    });
    let closingHandoffBeforeClose = "";
    const leaveWork = (text, handoff) => {
      closingHandoffBeforeClose = sectionText(text, "Next Handoff");
      return setFields(text, { handoff_id: handoff, next_handoff_id: "HX-006", next_role: "implementer" }).replace(
        /(## Next Action\n\n)[\s\S]*$/,
        () => `## Next Action\n\nThe implementer adds the remaining test.\n\n## Next Handoff\n\n${agyEnvelope("HX-006", "claude-opus-5-6")}\n`,
      );
    };
    const server = createServer({
      agent: standIns({ verdicts: ["APPROVED"], close: leaveWork }),
      profiles: AGY_ONLY_PROFILES,
    });
    const run = await server.start(project.input);
    assert.equal(run.status, "completed", run.detail);
    assert.equal(run.result.outcome, "work");
    const [, closer] = [...server.threads.values()];
    assert.equal(closer.thread.title, "implementer (antigravity opus)");
    assert.match(closingHandoffBeforeClose, /^- Model and effort: claude-opus-5-6 at high effort$/m);
    assert.match(closer.options.brief, /^- Model and effort: claude-opus-5-6 at high effort$/m);
    assert.match(closer.options.brief, /Antigravity through T3 Code, claude-opus-5-6, high effort, vendor Anthropic/);
    assert.match(sectionText(await project.readTask(), "Next Handoff"), /^- Model and effort: claude-opus-5-6 at high effort$/m);
  });

  it("stops before any agent starts on invalid pairings, unresolved Antigravity vendor or missing Antigravity mapping", async (t) => {
    const cases = [
      {
        name: "Antigravity as reviewer",
        agents: agyAgents({ reviewer: "Antigravity | cobalt | gemini-4-neon | high" }),
        profiles: AGY_ONLY_PROFILES,
        code: "route",
        reason: /"reviewer\.implementation".+Antigravity.+only Codex is supported/,
      },
      {
        name: "Grok Build as implementer",
        agents: agyAgents({ implementer: "Grok Build | cobalt | grok-4.7 | high" }),
        profiles: AGY_ONLY_PROFILES,
        code: "route",
        reason: /"implementer".+Grok Build.+Claude Code or Antigravity/,
      },
      {
        name: "Codex as implementer",
        agents: agyAgents({ implementer: "Codex | cobalt | gpt-6.3-astra | high" }),
        profiles: AGY_ONLY_PROFILES,
        code: "route",
        reason: /"implementer".+Codex.+Claude Code or Antigravity/,
      },
      {
        name: "unresolved vendor on Antigravity",
        agents: agyAgents({ implementer: "Antigravity | cobalt | gpt-6.3-astra | high" }),
        profiles: AGY_ONLY_PROFILES,
        code: "route",
        reason: /"implementer".+Antigravity.+gpt-6\.3-astra.+vendor cannot be resolved/,
      },
      {
        name: "missing Antigravity mapping in profile",
        agents: agyAgents(),
        profiles: { default: "cobalt", profiles: { cobalt: { Codex: "codex-1", "Claude Code": "claude-1" } } },
        code: "account-profile",
        reason: /"cobalt".+Antigravity \(binding "implementer"\)/,
      },
      {
        name: "same provider ID assigned to Codex and Antigravity",
        agents: agyAgents(),
        profiles: { default: "cobalt", profiles: { cobalt: { Codex: "same-provider-id", Antigravity: "same-provider-id" } } },
        code: "account-profile",
        reason: /same provider instance ID.+"reviewer\.implementation".+"implementer"/,
      },
      {
        name: "same provider ID assigned to Codex and Claude Code",
        agents: agentsFile({ profile: "cobalt" }),
        profiles: { default: "cobalt", profiles: { cobalt: { Codex: "same-provider-id", "Claude Code": "same-provider-id" } } },
        code: "account-profile",
        reason: /same provider instance ID.+"reviewer\.implementation".+"implementer"/,
      },
    ];
    for (const c of cases) {
      const project = await makeProject(t, { agents: c.agents });
      const before = await snapshot(project);
      const server = createServer({ agent: standIns({ verdicts: ["APPROVED"] }), profiles: c.profiles });
      const run = await server.start(project.input);
      assert.equal(run.status, "stopped", c.name);
      assert.match(run.detail, new RegExp(`stopped \\(${c.code}\\)`), `${c.name}: ${run.detail}`);
      assert.match(run.detail, c.reason, `${c.name}: ${run.detail}`);
      assert.deepEqual(agentsIn(server.events), [], c.name);
      assert.deepEqual(await snapshot(project), before, c.name);
    }
  });
});

describe("version 1 compatibility and version 2 binding protection", { concurrency: 4 }, () => {
  it("keeps reading version 1 records unchanged for Codex + Claude Code and refuses host switches", async (t) => {
    const project = await makeProject(t, { agents: agentsFile({ profile: "cobalt" }) });
    const v1Text = `${JSON.stringify({
      version: 1,
      taskPath: TASK_PATH,
      alias: "cobalt",
      digest: profileDigest({ Codex: "codex-1", "Claude Code": "claude-1" }),
    })}\n`;
    await mkdir(path.dirname(project.profileFile), { recursive: true });
    await writeFile(project.profileFile, v1Text);

    // Switching AGENTS.md to Antigravity on a v1 task stops without modifying anything.
    await writeFile(path.join(project.repository, "AGENTS.md"), agyAgents());
    const before = await snapshot(project);
    const refusedServer = createServer({ agent: standIns({ verdicts: ["APPROVED"] }), profiles: BOTH_PROFILES });
    const refused = await refusedServer.start(project.input);
    assert.equal(refused.status, "stopped");
    assert.match(refused.detail, /stopped \(account-profile-changed\).+version 1/);
    assert.deepEqual(agentsIn(refusedServer.events), []);
    assert.deepEqual(await snapshot(project), before);

    // Restoring Codex + Claude Code completes and leaves the v1 record byte-for-byte unchanged.
    await writeFile(path.join(project.repository, "AGENTS.md"), agentsFile({ profile: "cobalt" }));
    const server = createServer({ agent: standIns({ verdicts: ["CHANGES_REQUESTED", "APPROVED"] }), profiles: BOTH_PROFILES });
    const run = await server.start(project.input);
    assert.equal(run.status, "completed", run.detail);
    assert.equal(await readFile(project.profileFile, "utf8"), v1Text);
  });

  it("refuses implementer host switch mid-task (with no pending handoff) and remapped Antigravity ID, then resumes when restored", async (t) => {
    const project = await makeProject(t, { agents: agyAgents() });
    let registry = structuredClone(BOTH_PROFILES);
    const server = createServer({ agent: standIns({ verdicts: ["CHANGES_REQUESTED", "APPROVED"] }) });
    server.host.accountProfiles = async () => ({ ok: true, registry: { defaultProfile: "cobalt", defaultExplicit: true, profiles: registry.profiles } });

    const disk = loseDisk(server, "after task write 1", { fails: false });
    await server.start(project.input);
    disk.restore();
    const saved = await snapshot(project);
    assert.match(saved.task, /^next_handoff_id: none$/m, "correction is mid-task with no pending handoff");

    // Switching implementer from Antigravity to Claude Code is refused byte-for-byte.
    await writeFile(path.join(project.repository, "AGENTS.md"), agentsFile({ profile: "cobalt" }));
    const switched = await server.start(project.input);
    assert.equal(switched.status, "stopped");
    assert.match(switched.detail, /stopped \(account-profile-changed\).+bound to Antigravity for "implementer", not Claude Code/);
    assert.deepEqual(await snapshot(project), saved);

    // Restore Antigravity host, remap Antigravity instanceId -> refused byte-for-byte.
    await writeFile(path.join(project.repository, "AGENTS.md"), agyAgents());
    registry.profiles.cobalt.Antigravity = "agy-remapped";
    const remapped = await server.start(project.input);
    assert.equal(remapped.status, "stopped");
    assert.match(remapped.detail, /stopped \(account-profile-changed\).+required provider mappings.+changed.+"implementer" \/ Antigravity/);
    assert.deepEqual(await snapshot(project), saved);

    // Restore original Antigravity instanceId and move source from table -> machine -> completes!
    registry.profiles.cobalt.Antigravity = "agy-1";
    await writeFile(path.join(project.repository, "AGENTS.md"), agyAgents({ profile: "", reviewer: "Codex |  | gpt-6.3-astra | high", implementer: "Antigravity |  | gemini-4-neon | high" }));
    const done = await server.start(project.input);
    assert.equal(done.status, "completed", done.detail);
    assert.deepEqual(done.result.accountProfile, { alias: "cobalt", source: "machine" });
  });

  it("refuses registry changes across a crash before the profile record exists, while preserving source-only changes", async (t) => {
    for (const [name, agents, initial, changed] of [
      [
        "Codex + Antigravity",
        agyAgents(),
        { default: "cobalt", profiles: { cobalt: { Codex: "c1", Antigravity: "i1" } } },
        { default: "cobalt", profiles: { cobalt: { Codex: "c2", Antigravity: "i2" } } },
      ],
      [
        "Codex + Claude Code",
        agentsFile({ profile: "cobalt" }),
        { default: "cobalt", profiles: { cobalt: { Codex: "c1", "Claude Code": "i1" } } },
        { default: "cobalt", profiles: { cobalt: { Codex: "c2", "Claude Code": "i2" } } },
      ],
    ]) {
      const project = await makeProject(t, { agents });
      let current = initial;
      const server = createServer({
        agent: standIns({ verdicts: ["APPROVED"] }),
        crashes: ["before decide 1"],
      });
      server.host.accountProfiles = async () => parseAccountProfiles(JSON.stringify(current));
      server.beforeReturn = async () => {
        current = changed;
      };
      const run = await server.start(project.input);
      assert.equal(run.status, "stopped", name);
      assert.match(run.detail, /stopped \(account-profile-changed\)/, `${name}: ${run.detail}`);
      assert.deepEqual(agentsIn(server.events), [], name);
      assert.equal(await readFile(project.profileFile, "utf8").catch(() => null), null, name);
    }

    // Source-only change (table -> machine) across crash at `before decide 1` still succeeds.
    const project = await makeProject(t, { agents: agyAgents() });
    const server = createServer({
      agent: standIns({ verdicts: ["APPROVED"] }),
      crashes: ["before decide 1"],
      profiles: AGY_ONLY_PROFILES,
    });
    server.beforeReturn = async () => {
      await writeFile(
        path.join(project.repository, "AGENTS.md"),
        agyAgents({ profile: "", reviewer: "Codex |  | gpt-6.3-astra | high", implementer: "Antigravity |  | gemini-4-neon | high" }),
      );
    };
    const run = await server.start(project.input);
    assert.equal(run.status, "completed", run.detail);
    assert.deepEqual(run.result.accountProfile, { alias: "cobalt", source: "machine" });
  });

  it("holds when the binding record is lost after a stopped first review, without holding after a crash before record creation", async (t) => {
    // Review starts and stops on a pending request before first reply; deleting the binding record while run metadata stays holds rebinding.
    {
      const project = await makeProject(t, { agents: agyAgents() });
      let current = structuredClone(AGY_ONLY_PROFILES);
      const server = createServer({
        agent: standIns({
          verdicts: ["APPROVED"],
          on: {
            "reviewer: start": async ({ thread, waitForever }) => {
              thread.pendingRequestCount = 1;
              return waitForever();
            },
          },
        }),
      });
      server.host.accountProfiles = async () => parseAccountProfiles(JSON.stringify(current));

      const first = await server.start(project.input);
      assert.equal(first.status, "stopped");
      assert.match(first.detail, /stopped \(request\)/);
      assert.deepEqual(await project.replies(), []);

      await rm(project.profileFile);
      current.profiles.cobalt.Antigravity = "agy-other";
      const second = await server.start(project.input);
      assert.equal(second.status, "stopped");
      assert.match(second.detail, /stopped \(account-profile-changed\).+run metadata already exists/);
      assert.equal(await readFile(project.profileFile, "utf8").catch(() => null), null);
    }

    // Ordinary cancellation or crash+cancellation before the record exists leaves no run metadata, so a new run proceeds normally.
    for (const setupRun of [
      (srv) => {
        srv.cancelsAt = "before account profile";
      },
      (srv) => {
        srv.crashAt("before decide 1");
        srv.beforeReturn = () => srv.cancelAll("Not now.");
      },
    ]) {
      const project = await makeProject(t, { agents: agyAgents() });
      const s1 = createServer({ agent: standIns({ verdicts: ["APPROVED"] }), profiles: AGY_ONLY_PROFILES });
      setupRun(s1);
      assert.equal((await s1.start(project.input)).status, "cancelled");
      assert.equal(await readFile(project.profileFile, "utf8").catch(() => null), null);
      assert.equal(await readFile(project.runProfileFile, "utf8").catch(() => null), null);

      const s2 = createServer({ agent: standIns({ verdicts: ["APPROVED"] }), profiles: AGY_ONLY_PROFILES });
      assert.equal((await s2.start(project.input)).status, "completed");
    }
  });
});

describe("Antigravity partial corrections, monitoring, wrong-provider replies, session loss and crashes", { concurrency: 4 }, () => {
  const BLOCKED_REPLY = summaryText("HX-004", {
    result: "BLOCKED",
    work: "- UNTRUSTED-AGY-WORK",
    evidence: "- UNTRUSTED-AGY-EVIDENCE",
    blocker: "UNTRUSTED-AGY-BLOCKER",
  });
  const UNTRUSTED = /UNTRUSTED-AGY-(WORK|EVIDENCE|BLOCKER)/;

  it("stops on pending request at completion, blocks task, then resumes Antigravity with partial-edits warning", async (t) => {
    const project = await makeProject(t, { agents: agyAgents() });
    let askedOnce = false;
    const server = createServer({
      agent: standIns({
        verdicts: ["CHANGES_REQUESTED", "APPROVED"],
        on: {
          "corrector: corrected": async ({ thread }) => {
            if (askedOnce) return undefined;
            askedOnce = true;
            thread.pendingRequestCount = 1;
            return { outcome: "done", value: summaryText("HX-004", { work: "- UNADOPTED-DONE-WORK" }) };
          },
        },
      }),
      profiles: AGY_ONLY_PROFILES,
    });

    const first = await server.start(project.input);
    assert.equal(first.status, "stopped");
    assert.match(first.detail, /stopped \(request\)/);
    assert.doesNotMatch(await project.readTask(), /UNADOPTED-DONE-WORK/, "pending request took priority over DONE completion");
    assert.match(sectionText(await project.readTask(), "Blockers"), /^- Stopped by the workflow in the corrections of HX-004 \(request\):/);

    const second = await server.start(project.input);
    assert.equal(second.status, "completed", second.detail);
    const resumed = [...server.threads.values()].filter(({ thread }) => thread.title === "implementer (antigravity neon)")[1];
    assert.match(resumed.options.brief, /stopped before it ended.+half-made/);
  });

  it("stops on visible Antigravity runtimeMode downgrade before adopting completion", async (t) => {
    const project = await makeProject(t, { agents: agyAgents() });
    const server = createServer({
      agent: standIns({
        verdicts: ["CHANGES_REQUESTED"],
        on: {
          "corrector: start": async ({ thread }) => {
            thread.runtimeMode = "supervised";
          },
        },
      }),
      profiles: AGY_ONLY_PROFILES,
    });
    const run = await server.start(project.input);
    assert.equal(run.status, "stopped");
    assert.match(run.detail, /stopped \(mode\).+runtimeMode "supervised"; expected "auto"/);
    assert.match(sectionText(await project.readTask(), "Blockers"), /^- Stopped by the workflow in the corrections of HX-004 \(mode\):/);
  });

  it("discards wrong-provider Antigravity BLOCKED summary on mode mismatch, pending request and cancellation", async (t) => {
    const hooks = [
      { name: "mode mismatch", hook: async () => ({ outcome: "done", value: BLOCKED_REPLY }), status: "stopped", code: "mode" },
      {
        name: "pending request",
        hook: async ({ thread }) => ((thread.pendingRequestCount = 1), { outcome: "done", value: BLOCKED_REPLY }),
        status: "stopped",
        code: "request",
      },
      {
        name: "cancellation before look",
        hook: async ({ server }) => (server.cancelAll("Not now."), { outcome: "done", value: BLOCKED_REPLY }),
        status: "cancelled",
        code: "cancelled",
      },
    ];
    for (const h of hooks) {
      const project = await makeProject(t, { agents: agyAgents() });
      const server = createServer({
        agent: standIns({
          verdicts: ["CHANGES_REQUESTED"],
          on: {
            "corrector: start": async ({ thread }) => {
              thread.providerInstanceId = "wrong-agy-instance";
            },
            "corrector: corrected": h.hook,
          },
        }),
        profiles: AGY_ONLY_PROFILES,
      });
      const run = await server.start(project.input);
      assert.equal(run.status, h.status, h.name);
      assert.doesNotMatch(await project.readTask(), UNTRUSTED, h.name);
      assert.doesNotMatch(await readFile(project.stateFile, "utf8"), UNTRUSTED, h.name);
      assert.match(sectionText(await project.readTask(), "Blockers"), new RegExp(`^- Stopped by the workflow in the corrections of HX-004 \\(${h.code}\\):`), h.name);
    }
  });

  it("discards wrong-model BLOCKED summary on the same provider instance for both pairings, while preserving matching-model refusals", async (t) => {
    const hooks = [
      { name: "mode mismatch", hook: async () => ({ outcome: "done", value: BLOCKED_REPLY }), status: "stopped", code: "mode" },
      {
        name: "pending request",
        hook: async ({ thread }) => ((thread.pendingRequestCount = 1), { outcome: "done", value: BLOCKED_REPLY }),
        status: "stopped",
        code: "request",
      },
      {
        name: "cancellation before look",
        hook: async ({ server }) => (server.cancelAll("Not now."), { outcome: "done", value: BLOCKED_REPLY }),
        status: "cancelled",
        code: "cancelled",
      },
    ];
    for (const [pair, agents, profiles, wrongModel] of [
      ["Antigravity", agyAgents(), AGY_ONLY_PROFILES, "claude-opus-5-6"],
      ["Claude Code", agentsFile({ profile: "cobalt" }), BOTH_PROFILES, "claude-sonnet-4"],
    ]) {
      for (const h of hooks) {
        const project = await makeProject(t, { agents });
        const server = createServer({
          agent: standIns({
            verdicts: ["CHANGES_REQUESTED"],
            on: {
              "corrector: start": async ({ thread }) => {
                thread.model = wrongModel;
              },
              "corrector: corrected": h.hook,
            },
          }),
          profiles,
        });
        const run = await server.start(project.input);
        assert.equal(run.status, h.status, `${pair} / ${h.name}`);
        assert.doesNotMatch(await project.readTask(), UNTRUSTED, `${pair} / ${h.name}`);
        assert.doesNotMatch(await readFile(project.stateFile, "utf8"), UNTRUSTED, `${pair} / ${h.name}`);
        assert.match(sectionText(await project.readTask(), "Blockers"), new RegExp(`^- Stopped by the workflow in the corrections of HX-004 \\(${h.code}\\):`), `${pair} / ${h.name}`);
      }
    }

    // Matching provider AND matching model control on Antigravity preserves a genuine BLOCKED refusal on cancellation.
    const project = await makeProject(t, { agents: agyAgents() });
    const server = createServer({
      agent: standIns({
        verdicts: ["CHANGES_REQUESTED"],
        on: {
          "corrector: corrected": async ({ server: eng }) => {
            eng.cancelAll("Not now.");
            return { outcome: "done", value: BLOCKED_REPLY };
          },
        },
      }),
      profiles: AGY_ONLY_PROFILES,
    });
    const run = await server.start(project.input);
    assert.equal(run.status, "cancelled");
    assert.match(sectionText(await project.readTask(), "Blockers"), /UNTRUSTED-AGY-BLOCKER/);
    assert.match(sectionText(await project.readTask(), "Work Completed"), /Antigravity through T3 Code, gemini-4-neon, high effort, vendor Google/);
  });

  it("recovers bound Antigravity host and instance after session loss on cancellation, and keeps v1 Claude fail-closed", async (t) => {
    // v2 Antigravity: crash right before cancellation during correction so `sessions` map is empty in onEnd.
    {
      const project = await makeProject(t, { agents: agyAgents() });
      const seenHosts = [];
      const server = createServer({
        agent: standIns({ verdicts: ["CHANGES_REQUESTED", "APPROVED"] }),
        profiles: AGY_ONLY_PROFILES,
      });
      const origFind = server.host.findSurvivor;
      server.host.findSurvivor = (req) => {
        seenHosts.push(req.host);
        return origFind(req);
      };
      server.beforeReturn = () => server.cancelAll("Not now.");
      server.crashAt(`agent ${CORRECT}: corrected`);

      const run = await server.start(project.input);
      assert.equal(run.status, "cancelled");
      assert.ok(seenHosts.length > 0 && seenHosts.every((h) => h === "Antigravity"), `expected Antigravity in findSurvivor, saw ${JSON.stringify(seenHosts)}`);
      assert.match(server.notifications[0].message, /Account profile: cobalt \(source: table\)\./);
      assert.match(sectionText(await project.readTask(), "Blockers"), /^- Stopped by the workflow in the corrections of HX-004 \(cancelled\):/);
    }

    // v1 Claude Code: session loss on cancellation passes host "Claude Code" and never adopts an unsaved reply.
    {
      const project = await makeProject(t, { agents: agentsFile({ profile: "cobalt" }) });
      const v1Text = `${JSON.stringify({
        version: 1,
        taskPath: TASK_PATH,
        alias: "cobalt",
        digest: profileDigest({ Codex: "codex-1", "Claude Code": "claude-1" }),
      })}\n`;
      await mkdir(path.dirname(project.profileFile), { recursive: true });
      await writeFile(project.profileFile, v1Text);

      const seenHosts = [];
      const server = createServer({
        agent: standIns({ verdicts: ["CHANGES_REQUESTED", "APPROVED"] }),
        profiles: BOTH_PROFILES,
      });
      const origFind = server.host.findSurvivor;
      server.host.findSurvivor = (req) => {
        seenHosts.push(req.host);
        return origFind(req);
      };
      server.beforeReturn = () => server.cancelAll("Not now.");
      server.crashAt(`agent ${CORRECT}: corrected`);

      const run = await server.start(project.input);
      assert.equal(run.status, "cancelled");
      assert.ok(seenHosts.length > 0 && seenHosts.every((h) => h === "Claude Code"), `expected Claude Code in findSurvivor, saw ${JSON.stringify(seenHosts)}`);
      assert.equal(await readFile(project.profileFile, "utf8"), v1Text, "v1 record stayed unchanged");
    }
  });

  it("handles crash during Antigravity correction with surviving process and recovers cleanly on the next run", async (t) => {
    const project = await makeProject(t, { agents: agyAgents() });
    const server = createServer({
      agent: standIns({ verdicts: ["CHANGES_REQUESTED", "APPROVED"] }),
      crashes: [`agent ${CORRECT}: corrected`],
      survives: 1,
      profiles: AGY_ONLY_PROFILES,
    });
    const first = await server.start(project.input);
    assert.equal(first.status, "stopped");
    assert.match(first.detail, /stopped \(interrupted\).+implementer \(antigravity neon\)/);

    const second = await server.start(project.input);
    assert.equal(second.status, "completed", second.detail);
    assert.deepEqual(headingsOf(await project.readTask()), [
      "### Implementation review 1 of 3, HX-004: CHANGES_REQUESTED",
      "### Implementation review 2 of 3, HX-005: APPROVED",
    ]);
  });

  it("settles Antigravity on live cancellation and live stop, exits in seconds, and leaves a resumable stopped task", async (t) => {
    // 1. Live cancellation of an idle-lingering Antigravity process exits in seconds and a new run continues.
    {
      const project = await makeProject(t, { agents: agyAgents() });
      let cancelStart = 0;
      const server = createServer({
        agent: standIns({
          verdicts: ["CHANGES_REQUESTED", "APPROVED"],
          on: {
            "corrector: start": async ({ server: eng }) => {
              cancelStart = eng.clock;
              eng.cancelAll("Not now.");
              throw new Error("cancelled");
            },
          },
        }),
        lingers: 100,
        profiles: AGY_ONLY_PROFILES,
      });
      const first = await server.start(project.input);
      assert.equal(first.status, "cancelled");
      assert.equal(server.settledThreads.length, 1);
      assert.ok(server.settledThreads[0].startsWith("workflow:"));
      assert.ok(server.clock - cancelStart <= 15_000, `expected seconds, got ${server.clock - cancelStart}ms`);
      assert.equal(JSON.parse(await readFile(project.stateFile, "utf8")).kind, "stopped");
      assert.match(sectionText(await project.readTask(), "Blockers"), /^- Stopped by the workflow in the corrections of HX-004 \(cancelled\):/);

      // A new run resumes and completes the task cleanly, with no settle call on success.
      const resumer = createServer({
        agent: standIns({ verdicts: ["APPROVED"] }),
        lingers: 100,
        profiles: AGY_ONLY_PROFILES,
      });
      const second = await resumer.start(project.input);
      assert.equal(second.status, "completed", second.detail);
      assert.deepEqual(resumer.settledThreads, []);
    }

    // 2. Live stop (pending request) also settles once, confirms within seconds, and leaves resumable stopped state.
    {
      const project = await makeProject(t, { agents: agyAgents() });
      let stopStart = 0;
      const server = createServer({
        agent: standIns({
          verdicts: ["CHANGES_REQUESTED"],
          on: {
            "corrector: start": async ({ thread, wait, server: eng }) => {
              thread.pendingRequestCount = 1;
              stopStart = eng.clock;
              await wait();
            },
          },
        }),
        lingers: 100,
        profiles: AGY_ONLY_PROFILES,
      });
      const run = await server.start(project.input);
      assert.equal(run.status, "stopped");
      assert.match(run.detail, /stopped \(request\)/);
      assert.equal(server.settledThreads.length, 1);
      assert.ok(server.clock - stopStart <= 30_000, `expected prompt end, got ${server.clock - stopStart}ms`);
      assert.equal(JSON.parse(await readFile(project.stateFile, "utf8")).kind, "stopped");
      assert.match(sectionText(await project.readTask(), "Blockers"), /^- Stopped by the workflow in the corrections of HX-004 \(request\):/);
    }
  });

  it("blocks Antigravity as unconfirmed at the one-minute ceiling on settle refusal, command failure, or surviving process", async (t) => {
    const cases = [
      {
        name: "refused (approval pending)",
        lingers: 100,
        expectedCalls: 1,
        onSettle: async (id) => {
          throw new Error(`Thread ${id} is waiting on an approval or question.`);
        },
      },
      {
        name: "command failure",
        lingers: 100,
        expectedCalls: 1,
        onSettle: async () => {
          throw new Error("t3 thread settle exited with code 1");
        },
      },
      {
        name: "process still alive after settled: true",
        lingers: null,
        expectedCalls: 1,
        onSettle: async (id) => ({ threadId: id, settled: true }),
      },
      {
        name: "turn stays ending past ceiling",
        lingers: 100,
        expectedCalls: 9,
        onSettle: async (id) => {
          throw new Error(`Thread ${id} is still running. Stop it before settling.`);
        },
      },
    ];
    for (const c of cases) {
      const project = await makeProject(t, { agents: agyAgents() });
      let cancelAt = 0;
      const server = createServer({
        agent: standIns({
          verdicts: ["CHANGES_REQUESTED"],
          on: {
            "corrector: start": async ({ server: eng }) => {
              cancelAt = eng.clock;
              eng.cancelAll("Not now.");
              throw new Error("cancelled");
            },
          },
        }),
        lingers: c.lingers,
        profiles: AGY_ONLY_PROFILES,
      });
      server.onSettle = c.onSettle;
      const run = await server.start(project.input);
      assert.equal(run.status, "cancelled", c.name);
      assert.equal(server.settledThreads.length, c.expectedCalls, c.name);
      assert.ok(server.clock - cancelAt <= 60_000 && server.clock - cancelAt >= 55_000, `${c.name}: expected ~60s ceiling, got ${server.clock - cancelAt}ms`);
      assert.equal(JSON.parse(await readFile(project.stateFile, "utf8")).kind, "unconfirmed", c.name);
      assert.match(sectionText(await project.readTask(), "Blockers"), /could not be confirmed/, c.name);
    }

    // Transient "still running" refusal retries once while turn ends and then confirms within the ceiling.
    {
      const project = await makeProject(t, { agents: agyAgents() });
      let calls = 0;
      const server = createServer({
        agent: standIns({
          verdicts: ["CHANGES_REQUESTED"],
          on: {
            "corrector: start": async ({ server: eng }) => {
              eng.cancelAll("Not now.");
              throw new Error("cancelled");
            },
          },
        }),
        lingers: 100,
        profiles: AGY_ONLY_PROFILES,
      });
      server.onSettle = async (id, { processes }) => {
        calls += 1;
        if (calls === 1) throw new Error(`Thread ${id} is still running. Stop it before settling.`);
        for (const p of processes) p.checks = 1;
        return { threadId: id, settled: true };
      };
      const run = await server.start(project.input);
      assert.equal(run.status, "cancelled");
      assert.equal(calls, 2);
      assert.equal(JSON.parse(await readFile(project.stateFile, "utf8")).kind, "stopped");
    }
  });

  it("shares one deadline and settled set across halt, leave and live cancellation, including slow commands", async (t) => {
    // 1. F1: pending-request stop with refused settle waits once (~60s total) and calls settleThread once across halt + leave.
    {
      const project = await makeProject(t, { agents: agyAgents() });
      let stopAt = 0;
      const server = createServer({
        agent: standIns({
          verdicts: ["CHANGES_REQUESTED"],
          on: {
            "corrector: start": async ({ thread, wait, server: eng }) => {
              thread.pendingRequestCount = 1;
              stopAt = eng.clock;
              await wait();
            },
          },
        }),
        lingers: 100,
        profiles: AGY_ONLY_PROFILES,
      });
      server.onSettle = async (id) => {
        throw new Error(`Thread ${id} is waiting on an approval or question.`);
      };
      const run = await server.start(project.input);
      assert.equal(run.status, "stopped");
      assert.equal(server.settledThreads.length, 1, "halt and leave share attempted threads");
      // 15s initial watch wait + <= 60s cleanup deadline = <= 75s total (not 15s + 120s).
      assert.ok(server.clock - stopAt <= 75_000, `expected single 60s cleanup, got ${server.clock - stopAt}ms`);
      assert.equal(JSON.parse(await readFile(project.stateFile, "utf8")).kind, "unconfirmed");
    }

    // 2. F1: cancelling midway through halt's wait inherits the same deadline and settled set in leaveCancelled.
    {
      const project = await makeProject(t, { agents: agyAgents() });
      let stopAt = 0;
      const server = createServer({
        agent: standIns({
          verdicts: ["CHANGES_REQUESTED"],
          on: {
            "corrector: start": async ({ thread, wait, server: eng }) => {
              thread.pendingRequestCount = 1;
              stopAt = eng.clock;
              await wait();
            },
          },
        }),
        lingers: 100,
        profiles: AGY_ONLY_PROFILES,
      });
      server.onSettle = async (id) => {
        throw new Error(`Thread ${id} is waiting on an approval or question.`);
      };
      server.cancelsAt = `before ${CORRECT}: stopped: confirm the end 3`;
      const run = await server.start(project.input);
      assert.equal(run.status, "cancelled");
      assert.equal(server.settledThreads.length, 1, "cancellation during halt does not re-settle");
      assert.ok(server.clock - stopAt <= 75_000, `expected shared 60s ceiling, got ${server.clock - stopAt}ms`);
      assert.equal(JSON.parse(await readFile(project.stateFile, "utf8")).kind, "unconfirmed");
    }

    // 2b. F1: cancelling WHILE settleThread is executing never triggers a second settle call (success or permanent refusal).
    for (const outcome of ["succeed", "refuse"]) {
      const project = await makeProject(t, { agents: agyAgents() });
      const server = createServer({
        agent: standIns({
          verdicts: ["CHANGES_REQUESTED"],
          on: {
            "corrector: start": async ({ thread, wait }) => {
              thread.pendingRequestCount = 1;
              await wait();
            },
          },
        }),
        lingers: 100,
        profiles: AGY_ONLY_PROFILES,
      });
      server.onSettle = async (id, { server: eng, processes }) => {
        eng.cancelAll("Cancel mid-settle.");
        if (outcome === "refuse") throw new Error(`Thread ${id} is waiting on an approval or question.`);
        for (const p of processes) p.checks = 1;
        return { threadId: id, settled: true };
      };
      const run = await server.start(project.input);
      assert.equal(run.status, "cancelled", outcome);
      assert.equal(server.settledThreads.length, 1, `${outcome}: reserved before command so cancellation does not re-settle`);
      assert.equal(JSON.parse(await readFile(project.stateFile, "utf8")).kind, outcome === "succeed" ? "stopped" : "unconfirmed", outcome);
    }

    // 2c. F2: a slow final process check finishing past the 60s deadline is rejected and stays unconfirmed.
    {
      const project = await makeProject(t, { agents: agyAgents() });
      let cancelAt = 0;
      const server = createServer({
        agent: standIns({
          verdicts: ["CHANGES_REQUESTED"],
          on: {
            "corrector: start": async ({ server: eng }) => {
              cancelAt = eng.clock;
              eng.cancelAll("Not now.");
              throw new Error("cancelled");
            },
          },
        }),
        lingers: 100,
        profiles: AGY_ONLY_PROFILES,
      });
      server.onSettle = async (id) => ({ threadId: id, settled: true });
      const origFind = server.host.findSurvivor;
      server.host.findSurvivor = async (req) => {
        // Simulate a 19-second ps/lsof call starting at 59s that returns no survivor at 78s (past deadline).
        if (req.deadline !== undefined && req.deadline - server.clock <= 2000) {
          server.clock += 19_000;
          return null;
        }
        return origFind(req);
      };
      const run = await server.start(project.input);
      assert.equal(run.status, "cancelled");
      assert.ok(server.clock - cancelAt > 60_000, "simulated late finish past deadline");
      assert.equal(JSON.parse(await readFile(project.stateFile, "utf8")).kind, "unconfirmed", "late confirmation after deadline must not become stopped");
    }

    // 3. F2: slow settle commands (60s timeout or repeated 53s refusals) stay bounded by the one-minute deadline.
    for (const slow of [
      { name: "60s command timeout", duration: 60_000, message: "Command timed out" },
      { name: "repeated 53s turn-ending refusals", duration: 53_000, message: "Thread is still running. Stop it before settling." },
    ]) {
      const project = await makeProject(t, { agents: agyAgents() });
      let cancelAt = 0;
      const seenTimeouts = [];
      const server = createServer({
        agent: standIns({
          verdicts: ["CHANGES_REQUESTED"],
          on: {
            "corrector: start": async ({ server: eng }) => {
              cancelAt = eng.clock;
              eng.cancelAll("Not now.");
              throw new Error("cancelled");
            },
          },
        }),
        lingers: 100,
        profiles: AGY_ONLY_PROFILES,
      });
      server.onSettle = async (_id, { server: eng, timeout }) => {
        seenTimeouts.push(timeout);
        const spent = Math.min(slow.duration, timeout ?? slow.duration);
        eng.clock += spent;
        throw new Error(spent < slow.duration ? "Command timed out" : slow.message);
      };
      const run = await server.start(project.input);
      assert.equal(run.status, "cancelled", slow.name);
      assert.ok(seenTimeouts.every((t) => typeof t === "number" && t > 0 && t <= 60_000), `${slow.name}: ${JSON.stringify(seenTimeouts)}`);
      assert.ok(server.clock - cancelAt <= 60_000, `${slow.name}: elapsed ${server.clock - cancelAt}ms exceeded 60s`);
      assert.equal(JSON.parse(await readFile(project.stateFile, "utf8")).kind, "unconfirmed", slow.name);
    }
  });

  it("settles only the interrupted stage in second correction and closing, and never settles during a later Codex review", async (t) => {
    // 1. F3: cancel during second correction while first correction's Antigravity process is still open.
    {
      const project = await makeProject(t, { agents: agyAgents() });
      const threads = [];
      let cancelAt = 0;
      const server = createServer({
        agent: standIns({
          verdicts: ["CHANGES_REQUESTED", "CHANGES_REQUESTED", "APPROVED"],
          on: {
            "corrector: start": async ({ thread, wait, server: eng }) => {
              threads.push(thread.threadId);
              if (threads.length === 2) {
                await wait();
                cancelAt = eng.clock;
                eng.cancelAll("Not now.");
                throw new Error("cancelled");
              }
            },
          },
        }),
        lingers: 1000,
        profiles: AGY_ONLY_PROFILES,
      });
      const run = await server.start(project.input);
      assert.equal(run.status, "cancelled");
      assert.equal(threads.length, 2);
      assert.deepEqual(server.settledThreads, [threads[1]], "only the interrupted second correction thread is settled");
      assert.ok(server.clock - cancelAt <= 15_000, `expected seconds, got ${server.clock - cancelAt}ms`);
      assert.equal(JSON.parse(await readFile(project.stateFile, "utf8")).kind, "stopped");
      assert.match(sectionText(await project.readTask(), "Blockers"), /^- Stopped by the workflow in the corrections of HX-005 \(cancelled\):/);
    }

    // 2. F3: cancel during closing round while earlier correction's Antigravity process is still open.
    {
      const project = await makeProject(t, { agents: agyAgents() });
      const threads = [];
      let cancelAt = 0;
      const server = createServer({
        agent: standIns({
          verdicts: ["CHANGES_REQUESTED", "APPROVED"],
          on: {
            "corrector: start": async ({ thread }) => {
              threads.push(["correct", thread.threadId]);
            },
            "closer: start": async ({ thread, wait, server: eng }) => {
              threads.push(["close", thread.threadId]);
              await wait();
              cancelAt = eng.clock;
              eng.cancelAll("Not now.");
              throw new Error("cancelled");
            },
          },
        }),
        lingers: 1000,
        profiles: AGY_ONLY_PROFILES,
      });
      const run = await server.start(project.input);
      assert.equal(run.status, "cancelled");
      assert.equal(threads.length, 2);
      assert.deepEqual(server.settledThreads, [threads[1][1]], "only the interrupted closing thread is settled");
      assert.ok(server.clock - cancelAt <= 15_000, `expected seconds, got ${server.clock - cancelAt}ms`);
      assert.doesNotMatch(server.notifications.at(-1)?.message ?? "", /not confirmed/);
    }

    // 3. F3: cancel during a later Codex review while earlier correction's Antigravity process is still open.
    {
      const project = await makeProject(t, { agents: agyAgents() });
      let reviews = 0;
      const server = createServer({
        agent: standIns({
          verdicts: ["CHANGES_REQUESTED", "APPROVED"],
          on: {
            "reviewer: start": async ({ wait, server: eng }) => {
              reviews += 1;
              if (reviews === 2) {
                await wait();
                eng.cancelAll("Not now.");
                throw new Error("cancelled");
              }
            },
          },
        }),
        lingers: 1000,
        profiles: AGY_ONLY_PROFILES,
      });
      const run = await server.start(project.input);
      assert.equal(run.status, "cancelled");
      assert.deepEqual(server.settledThreads, [], "cancelling a Codex review never settles an earlier successful Antigravity thread");
      assert.doesNotMatch(server.notifications.at(-1)?.message ?? "", /not confirmed/);
    }
  });

  it("requires positive turn-end evidence before settling, and trusts findSurvivor when a process exits after refusal or failure", async (t) => {
    // 1. F4 first half: unreadable or incomplete thread status never calls settleThread and ends unconfirmed at the deadline.
    for (const badThread of [
      { name: "showThread throws", hook: async () => { throw new Error("t3 thread show failed"); } },
      { name: "empty status", hook: async () => ({ thread: {}, messages: [] }) },
      { name: "unknown status", hook: async () => ({ thread: { status: "mystery", activeRunId: null }, messages: [] }) },
    ]) {
      const project = await makeProject(t, { agents: agyAgents() });
      let cancelAt = 0;
      const server = createServer({
        agent: standIns({
          verdicts: ["CHANGES_REQUESTED"],
          on: {
            "corrector: start": async ({ server: eng }) => {
              cancelAt = eng.clock;
              eng.cancelAll("Not now.");
              throw new Error("cancelled");
            },
          },
        }),
        lingers: 100,
        profiles: AGY_ONLY_PROFILES,
      });
      const origShow = server.host.showThread;
      server.host.showThread = async (cmd, id, opts) => (cancelAt > 0 ? badThread.hook() : origShow(cmd, id, opts));
      const run = await server.start(project.input);
      assert.equal(run.status, "cancelled", badThread.name);
      assert.deepEqual(server.settledThreads, [], `${badThread.name}: must not settle without positive turn-end evidence`);
      assert.ok(server.clock - cancelAt <= 60_000, `${badThread.name}: bounded by 60s`);
      assert.equal(JSON.parse(await readFile(project.stateFile, "utf8")).kind, "unconfirmed", badThread.name);
    }

    // 2. F4 second half: refusal or command failure does not override findSurvivor when the process genuinely exits within the deadline.
    for (const mode of [
      { name: "refusal", onSettle: async (id) => { throw new Error(`Thread ${id} is waiting on an approval or question.`); } },
      { name: "command failure", onSettle: async () => { throw new Error("t3 exited with code 1"); } },
    ]) {
      const project = await makeProject(t, { agents: agyAgents() });
      const server = createServer({
        agent: standIns({
          verdicts: ["CHANGES_REQUESTED", "APPROVED"],
          on: {
            "corrector: start": async ({ server: eng }) => {
              eng.cancelAll("Not now.");
              throw new Error("cancelled");
            },
          },
        }),
        lingers: 2,
        profiles: AGY_ONLY_PROFILES,
      });
      server.onSettle = mode.onSettle;
      const first = await server.start(project.input);
      assert.equal(first.status, "cancelled", mode.name);
      assert.equal(server.settledThreads.length, 1, mode.name);
      assert.equal(JSON.parse(await readFile(project.stateFile, "utf8")).kind, "stopped", `${mode.name}: findSurvivor proved exit`);
      assert.match(sectionText(await project.readTask(), "Blockers"), /^- Stopped by the workflow in the corrections of HX-004 \(cancelled\):/, mode.name);

      const resumer = createServer({
        agent: standIns({ verdicts: ["APPROVED"] }),
        lingers: 100,
        profiles: AGY_ONLY_PROFILES,
      });
      const second = await resumer.start(project.input);
      assert.equal(second.status, "completed", `${mode.name}: ${second.detail}`);
    }

    // 3. F4 exception: explicit background-work refusal or unclassified refusal stays unconfirmed even if the ACP process exits.
    for (const mode of [
      {
        name: "explicit background-work refusal",
        onSettle: async (id) => {
          throw new Error(`Thread ${id} is still running background agents or commands, and settling would end them. Wait for them to finish, or press Stop, then settle.`);
        },
      },
      {
        name: "unclassified refusal text",
        onSettle: async (id) => {
          throw new Error(`Thread ${id} cannot settle: detached worker active.`);
        },
      },
    ]) {
      const project = await makeProject(t, { agents: agyAgents() });
      const server = createServer({
        agent: standIns({
          verdicts: ["CHANGES_REQUESTED"],
          on: {
            "corrector: start": async ({ server: eng }) => {
              eng.cancelAll("Not now.");
              throw new Error("cancelled");
            },
          },
        }),
        lingers: 2,
        profiles: AGY_ONLY_PROFILES,
      });
      server.onSettle = mode.onSettle;
      const run = await server.start(project.input);
      assert.equal(run.status, "cancelled", mode.name);
      assert.equal(server.settledThreads.length, 1, mode.name);
      assert.equal(JSON.parse(await readFile(project.stateFile, "utf8")).kind, "unconfirmed", `${mode.name}: must stay unconfirmed even after process exits`);
      assert.match(sectionText(await project.readTask(), "Blockers"), /could not be confirmed/, mode.name);
    }
  });

  it("settles both threads when Antigravity is retried, and skips settle when cancellation restarts after a crash", async (t) => {
    // 1. Thread changed by a retry (attempts === 2): both threads are settled and confirmed.
    {
      const project = await makeProject(t, { agents: agyAgents() });
      const threads = [];
      const server = createServer({
        agent: standIns({
          verdicts: ["CHANGES_REQUESTED"],
          on: {
            "corrector: start": async ({ thread, tryAgain }) => {
              threads.push(thread.threadId);
              const second = tryAgain();
              threads.push(second.threadId);
            },
          },
        }),
        lingers: 100,
        profiles: AGY_ONLY_PROFILES,
      });
      const run = await server.start(project.input);
      assert.equal(run.status, "stopped");
      assert.match(run.detail, /stopped \(second-try\)/);
      assert.deepEqual([...server.settledThreads].sort(), [...threads].sort());
      assert.equal(JSON.parse(await readFile(project.stateFile, "utf8")).kind, "stopped");
    }

    // 2. Crash during live cancellation's onEnd: server-1 settles once, server-2 restarts onEnd without settling again.
    {
      const project = await makeProject(t, { agents: agyAgents() });
      const settleBoots = [];
      const server = createServer({
        agent: standIns({
          verdicts: ["CHANGES_REQUESTED"],
          on: {
            "corrector: start": async ({ server: eng }) => {
              eng.cancelAll("Not now.");
              throw new Error("cancelled");
            },
          },
        }),
        lingers: 100,
        survives: 0,
        profiles: AGY_ONLY_PROFILES,
      });
      const origSettle = server.host.settleThread;
      server.host.settleThread = (cmd, id) => {
        settleBoots.push(server.boot);
        return origSettle(cmd, id);
      };
      server.crashAt("before state write 2");

      const run = await server.start(project.input);
      assert.equal(run.status, "cancelled");
      assert.equal(server.boot, 2, "crashed and restarted inside onEnd");
      assert.deepEqual(settleBoots, [1], "settle ran only on live server-1, never after crash on server-2");
      assert.equal(JSON.parse(await readFile(project.stateFile, "utf8")).kind, "stopped");
    }
  });

  it("never calls settleThread for Claude Code, for Codex, or after a successful Antigravity round", async (t) => {
    // 1. Claude Code live cancellation: zero settle calls and keeps the 5-minute idle wait ceiling.
    {
      const project = await makeProject(t, { agents: agentsFile({ profile: "cobalt" }) });
      let cancelAt = 0;
      const server = createServer({
        agent: standIns({
          verdicts: ["CHANGES_REQUESTED"],
          on: {
            "corrector: start": async ({ server: eng }) => {
              cancelAt = eng.clock;
              eng.cancelAll("Not now.");
              throw new Error("cancelled");
            },
          },
        }),
        lingers: null,
        profiles: BOTH_PROFILES,
      });
      const run = await server.start(project.input);
      assert.equal(run.status, "cancelled");
      assert.deepEqual(server.settledThreads, []);
      assert.equal(server.clock - cancelAt, 300_000, "Claude Code keeps the 5-minute idle wait");
      assert.equal(JSON.parse(await readFile(project.stateFile, "utf8")).kind, "unconfirmed");
    }

    // 2. Codex review stop (pending request) and review cancellation: zero settle calls.
    {
      const project = await makeProject(t, { agents: agyAgents() });
      const server = createServer({
        agent: standIns({
          verdicts: ["APPROVED"],
          on: {
            "reviewer: start": async ({ thread, wait }) => {
              thread.pendingRequestCount = 1;
              await wait();
            },
          },
        }),
        lingers: 100,
        profiles: AGY_ONLY_PROFILES,
      });
      const run = await server.start(project.input);
      assert.equal(run.status, "stopped");
      assert.match(run.detail, /stopped \(request\)/);
      assert.deepEqual(server.settledThreads, []);
    }

    // 3. Full successful Codex + Antigravity loop: zero settle calls.
    {
      const project = await makeProject(t, { agents: agyAgents() });
      const server = createServer({
        agent: standIns({ verdicts: ["CHANGES_REQUESTED", "APPROVED"] }),
        lingers: 100,
        profiles: AGY_ONLY_PROFILES,
      });
      const run = await server.start(project.input);
      assert.equal(run.status, "completed", run.detail);
      assert.deepEqual(server.settledThreads, []);
    }
  });

  describe("durable background-work settle refusal mark", () => {
    const bgRefusal = async (id) => {
      throw new Error(
        `Thread ${id} is still running background agents or commands, and settling would end them. Wait for them to finish, or press Stop, then settle.`,
      );
    };
    const agyReviewEnvelope = (handoff) => `\`\`\`text
Recommended execution (human decides):
- Host: Codex (the repository binds reviewer.implementation to Codex)
- Model and effort: gpt-6.3-astra at high effort
- Role: reviewer
- Handoff: ${handoff}
- Permission: read-only
- Invocation: \`$spartan\`, passing the prompt block below as the argument.
\`\`\`

\`\`\`text
Open \`${TASK_PATH}\` (handoff ${handoff}).

Act as reviewer. Review the implementation against the task's plan and acceptance criteria. Return exactly one APPROVED, CHANGES_REQUESTED, or BLOCKED verdict with findings, evidence, and the host, model, effort, and vendor you actually ran. Change no repository file. Run only checks that write nothing. A write failure from a check you could not run is not a product defect.
\`\`\``;

    it("keeps a cancelled correction unconfirmed after a crash between mark and block write, and blocks a new run", async (t) => {
      const project = await makeProject(t, { agents: agyAgents() });
      const server = createServer({
        agent: standIns({
          verdicts: ["CHANGES_REQUESTED", "APPROVED"],
          on: {
            "corrector: start": async ({ server: eng }) => {
              eng.cancelAll("Not now.");
              throw new Error("cancelled");
            },
          },
        }),
        lingers: 1,
        survives: 0,
        profiles: AGY_ONLY_PROFILES,
      });
      server.onSettle = bgRefusal;
      // state write 1 = record ("recorded"), state write 2 = durable settleRefused mark, state write 3 = leaveHalfway ("unconfirmed").
      server.crashAt("before state write 3");

      const first = await server.start(project.input);
      assert.equal(first.status, "cancelled");
      assert.equal(server.boot, 2, "crashed after storing the mark and before the block write");
      const saved = JSON.parse(await readFile(project.stateFile, "utf8"));
      assert.notEqual(saved.kind, "stopped", "replay with clean findSurvivor must not write stopped");
      assert.equal(saved.kind, "recorded", "hold after crash keeps recorded state valid with durable mark");
      assert.match(saved.settleRefused?.reason ?? "", /background agents or commands/);
      assert.match(server.notifications.at(-1)?.message ?? "", /stopped \(crash-unconfirmed\).*refused to settle/s);

      const eventsBefore = server.events.length;
      const next = await server.start(project.input);
      assert.equal(next.status, "stopped");
      assert.match(next.detail, /stopped \(crash-unconfirmed\).*refused to settle.*background agents or commands/s);
      assert.match(next.detail, /move the kept state file away/);
      assert.deepEqual(agentsIn(server.events.slice(eventsBefore)), [], "new run starts no implementer");
    });

    it("keeps a stopped correction unconfirmed after a crash between mark and block write, and blocks a new run", async (t) => {
      const project = await makeProject(t, { agents: agyAgents() });
      const server = createServer({
        agent: standIns({
          verdicts: ["CHANGES_REQUESTED", "APPROVED"],
          on: {
            "corrector: start": async ({ thread, wait }) => {
              thread.pendingRequestCount = 1;
              await wait();
            },
          },
        }),
        lingers: 1,
        survives: 0,
        profiles: AGY_ONLY_PROFILES,
      });
      server.onSettle = bgRefusal;
      server.crashAt("before leave: block the task");

      const first = await server.start(project.input);
      assert.equal(first.status, "stopped");
      assert.equal(server.boot, 2, "crashed after storing the mark and before the block write");
      assert.match(first.detail, /stopped \(crash-unconfirmed\).*refused to settle.*background agents or commands/s);
      const saved = JSON.parse(await readFile(project.stateFile, "utf8"));
      assert.notEqual(saved.kind, "stopped", "replay with clean findSurvivor must not write stopped");
      assert.equal(saved.kind, "recorded");
      assert.match(saved.settleRefused?.reason ?? "", /background agents or commands/);

      const eventsBefore = server.events.length;
      const next = await server.start(project.input);
      assert.equal(next.status, "stopped");
      assert.match(next.detail, /stopped \(crash-unconfirmed\).*refused to settle.*background agents or commands/s);
      assert.deepEqual(agentsIn(server.events.slice(eventsBefore)), [], "new run starts no implementer");
    });

    it("blocks a new run after a cancelled closing round with a background-work settle refusal", async (t) => {
      const project = await makeProject(t, { agents: agyAgents() });
      const server = createServer({
        agent: standIns({
          verdicts: ["APPROVED"],
          on: {
            "closer: start": async ({ server: eng }) => {
              eng.cancelAll("Not now.");
              throw new Error("cancelled");
            },
          },
        }),
        lingers: 1,
        survives: 0,
        profiles: AGY_ONLY_PROFILES,
      });
      server.onSettle = bgRefusal;

      const first = await server.start(project.input);
      assert.equal(first.status, "cancelled");
      assert.equal(server.boot, 1);
      const saved = JSON.parse(await readFile(project.stateFile, "utf8"));
      assert.equal(saved.kind, "closing");
      assert.match(saved.settleRefused?.reason ?? "", /background agents or commands/);

      const eventsBefore = server.events.length;
      const next = await server.start(project.input);
      assert.equal(next.status, "stopped");
      assert.match(next.detail, /stopped \(crash-unconfirmed\).*refused to settle.*background agents or commands/s);
      assert.match(next.detail, /move the kept state file away/);
      assert.deepEqual(agentsIn(server.events.slice(eventsBefore)), [], "new run starts no closer");
    });

    it("blocks a new run after a stopped closing round with a background-work settle refusal", async (t) => {
      const project = await makeProject(t, { agents: agyAgents() });
      const server = createServer({
        agent: standIns({
          verdicts: ["APPROVED"],
          on: {
            "closer: start": async ({ thread, wait }) => {
              thread.pendingRequestCount = 1;
              await wait();
            },
          },
        }),
        lingers: 1,
        survives: 0,
        profiles: AGY_ONLY_PROFILES,
      });
      server.onSettle = bgRefusal;

      const first = await server.start(project.input);
      assert.equal(first.status, "stopped");
      assert.match(first.detail, /stopped \(request\)/);
      assert.equal(server.boot, 1);
      const saved = JSON.parse(await readFile(project.stateFile, "utf8"));
      assert.equal(saved.kind, "closing");
      assert.match(saved.settleRefused?.reason ?? "", /background agents or commands/);

      const eventsBefore = server.events.length;
      const next = await server.start(project.input);
      assert.equal(next.status, "stopped");
      assert.match(next.detail, /stopped \(crash-unconfirmed\).*refused to settle.*background agents or commands/s);
      assert.match(next.detail, /move the kept state file away/);
      assert.deepEqual(agentsIn(server.events.slice(eventsBefore)), [], "new run starts no closer");
    });

    it("lets the human continue and clear the mark via the existing unconfirmed recovery paths in both corrections and closing", async (t) => {
      // 1. Crashed correction with durable mark: holds until state file is moved away, then reviews HX-005 and completes.
      {
        const project = await makeProject(t, { agents: agyAgents() });
        const server = createServer({
          agent: standIns({
            verdicts: ["CHANGES_REQUESTED", "APPROVED"],
            on: {
              "corrector: start": async ({ thread, wait }) => {
                thread.pendingRequestCount = 1;
                await wait();
              },
            },
          }),
          lingers: 1,
          survives: 0,
          profiles: AGY_ONLY_PROFILES,
        });
        server.onSettle = bgRefusal;
        server.crashAt("before leave: block the task");

        await server.start(project.input);
        await project.changeTask((text) =>
          text
            .replace(/^next_role: .*$/m, "next_role: reviewer")
            .replace(/^next_handoff_id: .*$/m, "next_handoff_id: HX-005")
            .replace(/(## Next Handoff\n\n)[\s\S]*$/, `$1${agyReviewEnvelope("HX-005")}\n`),
        );
        const beforeClear = await server.start(project.input);
        assert.equal(beforeClear.status, "stopped");
        assert.match(beforeClear.detail, /stopped \(crash-unconfirmed\).*refused to settle.*move the kept state file away/s);
        await rm(project.stateFile);
        const resumed = await server.start(project.input);
        assert.equal(resumed.status, "completed", resumed.detail);
        assert.equal(JSON.parse(await readFile(project.stateFile, "utf8")).settleRefused, undefined);
      }

      // 2. Ordinary non-crash correction unconfirmed block: way 2 clears the block, issues HX-005, and completes without moving state file.
      {
        const project = await makeProject(t, { agents: agyAgents() });
        const server = createServer({
          agent: standIns({
            verdicts: ["CHANGES_REQUESTED", "APPROVED"],
            on: {
              "corrector: start": async ({ server: eng }) => {
                eng.cancelAll("Not now.");
                throw new Error("cancelled");
              },
            },
          }),
          lingers: 1,
          survives: 0,
          profiles: AGY_ONLY_PROFILES,
        });
        server.onSettle = bgRefusal;

        const first = await server.start(project.input);
        assert.equal(first.status, "cancelled");
        assert.equal(JSON.parse(await readFile(project.stateFile, "utf8")).kind, "unconfirmed");
        await project.changeTask((text) =>
          text
            .replace(/^status: .*$/m, "status: active")
            .replace(/^next_role: .*$/m, "next_role: reviewer")
            .replace(/^next_handoff_id: .*$/m, "next_handoff_id: HX-005")
            .replace(/## Blockers\n\n[\s\S]*?\n\n## Next Action/, "## Blockers\n\nNone.\n\n## Next Action")
            .replace(/(## Next Handoff\n\n)[\s\S]*$/, `$1${agyReviewEnvelope("HX-005")}\n`),
        );
        const continued = await server.start(project.input);
        assert.equal(continued.status, "completed", continued.detail);
        assert.equal(JSON.parse(await readFile(project.stateFile, "utf8")).settleRefused, undefined);
      }

      // 3. Closing round with durable mark: holds until human finishes closing by hand and moves state file away, clearing the mark.
      {
        const project = await makeProject(t, { agents: agyAgents() });
        const server = createServer({
          agent: standIns({
            verdicts: ["APPROVED"],
            on: {
              "closer: start": async ({ server: eng }) => {
                eng.cancelAll("Not now.");
                throw new Error("cancelled");
              },
            },
          }),
          lingers: 1,
          survives: 0,
          profiles: AGY_ONLY_PROFILES,
        });
        server.onSettle = bgRefusal;

        await server.start(project.input);
        const blocked = await server.start(project.input);
        assert.equal(blocked.status, "stopped");
        assert.match(blocked.detail, /stopped \(crash-unconfirmed\).*refused to settle.*move the kept state file away/s);
        await project.changeTask((text) =>
          text
            .replace(/^status: .*$/m, "status: completed")
            .replace(/^phase: .*$/m, "phase: complete")
            .replace(/^next_role: .*$/m, "next_role: human-operator")
            .replace(/^next_handoff_id: .*$/m, "next_handoff_id: none")
            .replace(/(## Next Handoff\n\n)[\s\S]*$/, "$1None.\n"),
        );
        await rm(project.stateFile);
        assert.equal(await readFile(project.stateFile, "utf8").catch(() => null), null, "mark is cleared");
        const afterClose = await server.start(project.input);
        assert.equal(afterClose.status, "stopped");
        assert.match(afterClose.detail, /stopped \(task\).*"completed"/);
      }
    });
  });
});
