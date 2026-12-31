// Integration coverage for Codex + Antigravity and Codex + Claude Code: host selection, changed
// provider bindings, and what the workflow watches while an implementer is at work.

import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import { sectionText } from "../src/task-file.mjs";
import { setFields, standIns, summaryText } from "./support/agents.mjs";
import { createServer } from "./support/engine.mjs";
import { agentsFile, CORRECTED, headingsOf, makeProject, TASK_PATH } from "./support/project.mjs";

const agentsIn = (events) => events.filter((event) => event.startsWith("agent HX")).map((event) => event.slice(6));
const snapshot = async (project) => ({
  task: await project.readTask(),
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

it("refuses a remapped Antigravity ID after a stop, and goes on when it is restored", async (t) => {
  const project = await makeProject(t, { agents: agyAgents() });
  const { profiles } = structuredClone(BOTH_PROFILES);
  let asked = false;
  const asksOnce = async ({ thread, waitForever }) => {
    if (asked) return undefined;
    asked = true;
    thread.pendingRequestCount = 1;
    return waitForever();
  };
  const server = createServer({ agent: standIns({ verdicts: ["CHANGES_REQUESTED", "APPROVED"], on: { "reviewer: start": asksOnce } }) });
  server.host.accountProfiles = async () => ({ ok: true, registry: { defaultProfile: "cobalt", defaultExplicit: true, profiles } });
  assert.match((await server.start(project.input)).detail, /stopped \(request\)/);
  const saved = await snapshot(project);

  profiles.cobalt.Antigravity = "agy-remapped";
  const remapped = await server.start(project.input);
  assert.match(remapped.detail, /stopped \(account-profile-changed\).+required provider mappings.+changed.+"implementer" \/ Antigravity/);
  assert.deepEqual(await snapshot(project), saved);

  // The original ID is back, and the profile comes from the machine and no longer from the table.
  profiles.cobalt.Antigravity = "agy-1";
  await writeFile(
    path.join(project.repository, "AGENTS.md"),
    agyAgents({ profile: "", reviewer: "Codex |  | gpt-6.3-astra | high", implementer: "Antigravity |  | gemini-4-neon | high" }),
  );
  const done = await server.start(project.input);
  assert.equal(done.status, "completed", done.detail);
  assert.deepEqual(done.result.accountProfile, { alias: "cobalt", source: "machine" });
});

describe("an implementer that is not the one that was asked for", { concurrency: 4 }, () => {
  const BLOCKED_REPLY = summaryText("HX-004", {
    result: "BLOCKED",
    work: "- UNTRUSTED-WORK",
    evidence: "- UNTRUSTED-EVIDENCE",
    blocker: "UNTRUSTED-BLOCKER",
  });
  const PAIRS = {
    Antigravity: { agents: agyAgents(), profiles: AGY_ONLY_PROFILES, wrongModel: "claude-opus-5-6" },
    "Claude Code": { agents: agentsFile({ profile: "cobalt" }), profiles: BOTH_PROFILES, wrongModel: "claude-sonnet-4" },
  };
  /** Runs until the first correction, whose agent changes its thread at the start and ends as `hook` says. */
  async function correct(t, { agents, profiles }, change, hook) {
    const project = await makeProject(t, { agents });
    const on = { "corrector: start": async ({ thread }) => void Object.assign(thread, change), "corrector: corrected": hook };
    const server = createServer({ agent: standIns({ verdicts: ["CHANGES_REQUESTED"], on }), profiles });
    return { project, run: await server.start(project.input) };
  }

  const ENDS = {
    mode: async () => ({ outcome: "done", value: BLOCKED_REPLY }),
    request: async ({ thread }) => ((thread.pendingRequestCount = 1), { outcome: "done", value: BLOCKED_REPLY }),
    cancelled: async ({ server }) => (server.cancelAll("Not now."), { outcome: "done", value: BLOCKED_REPLY }),
  };
  for (const [host, pair] of Object.entries(PAIRS)) {
    for (const [what, change] of [["provider", { providerInstanceId: "wrong-instance" }], ["model", { model: pair.wrongModel }]]) {
      for (const [code, hook] of Object.entries(ENDS)) {
        it(`${host}, another ${what}, ${code}: its answer never reaches the task`, async (t) => {
          const { project, run } = await correct(t, pair, change, hook);
          assert.equal(run.status, code === "cancelled" ? "cancelled" : "stopped");
          if (code !== "cancelled") assert.match(run.detail, new RegExp(`stopped \\(${code}\\)`));
          const task = await project.readTask();
          assert.doesNotMatch(task, /UNTRUSTED/);
          assert.match(task, /^status: active$/m);
          assert.match(task, /^next_handoff_id: none$/m);
          assert.equal(sectionText(task, "Blockers").trim(), "None.");
        });
      }
    }

    it(`${host}, a lower permission mode: stops before the answer is used`, async (t) => {
      const { project, run } = await correct(t, pair, { runtimeMode: "supervised" }, async () => undefined);
      assert.match(run.detail, /stopped \(mode\).+runtimeMode "supervised"; expected "auto"/);
      assert.doesNotMatch(sectionText(await project.readTask(), "Work Completed"), /a count of 0/);
    });

    it(`${host}, a pending request at the end: stops before the answer is used`, async (t) => {
      const asks = async ({ thread }) => ((thread.pendingRequestCount = 1), { outcome: "done", value: summaryText("HX-004", { work: "- UNTRUSTED-WORK" }) });
      const { project, run } = await correct(t, pair, {}, asks);
      assert.match(run.detail, /stopped \(request\)/);
      assert.doesNotMatch(await project.readTask(), /UNTRUSTED/);
    });
  }
});
