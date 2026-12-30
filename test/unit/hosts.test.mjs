// Unit coverage for host descriptors, active pair matrix, vendor resolution, dispatch options,
// handoff envelopes, visible signals, reply vendor checks, and v1/v2 account profile records.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";

import {
  boundImplementerFromRecord,
  parseAccountProfiles,
  parseProfileRecord,
  profileDigest,
  resolveProfile,
  verifyProfileRecord,
} from "../../src/account-profiles.mjs";
import { ACTIVE_PAIRS, checkActiveRoutes, formatInvocation, hostDescriptor, HOSTS, resolveVendor } from "../../src/hosts.mjs";
import { closingBrief, correctionBrief, reviewerBrief, shortModel, threadTitle } from "../../src/prompts.mjs";
import { checkReply } from "../../src/replies.mjs";
import { checkRoute } from "../../src/route-check.mjs";
import { decide, readProject } from "../../src/rules.mjs";
import { findHandoffProblem, parseTask } from "../../src/task-file.mjs";
import { hashOf } from "../../src/task-store.mjs";
import { attribution, blockCorrection, envelope, issueReview, recordReview } from "../../src/task-text.mjs";
import { confirmEnd, look } from "../../src/work.mjs";
import { agentsFile, replyText, TASK_PATH, taskText } from "../support/project.mjs";

const CODE = { head: "main 1", refs: "1", index: "1", tracked: "1", untracked: "1" };

describe("host descriptors, pair matrix and vendor independence", () => {
  it("defines descriptors only for the three enabled hosts", () => {
    assert.deepEqual(Object.keys(HOSTS).sort(), ["Antigravity", "Claude Code", "Codex"]);
    assert.equal(hostDescriptor("Grok Build"), null);
    assert.equal(hostDescriptor("Cursor"), null);
    assert.equal(hostDescriptor("Codex").effortOption, "reasoningEffort");
    assert.equal(hostDescriptor("Claude Code").effortOption, "effort");
    assert.equal(hostDescriptor("Antigravity").effortOption, "thought_level");
    assert.equal(hostDescriptor("Codex").settleOnStop, false);
    assert.equal(hostDescriptor("Claude Code").settleOnStop, false);
    assert.equal(hostDescriptor("Antigravity").settleOnStop, true);
    assert.equal(ACTIVE_PAIRS.length, 2);
  });

  it("accepts both supported pairings and resolves vendors from host and model", () => {
    const cases = [
      {
        name: "Codex + Claude Code (synthetic and standard models)",
        reviewer: "Codex | example | model-astra | medium",
        implementer: "Claude Code | example | claude-opus-5 | high",
        vendors: ["OpenAI", "Anthropic"],
      },
      {
        name: "Codex + Antigravity (Gemini model)",
        reviewer: "Codex | example | gpt-6.3-astra | high",
        implementer: "Antigravity | example | gemini-4-neon | high",
        vendors: ["OpenAI", "Google"],
      },
      {
        name: "Codex + Antigravity (Claude model)",
        reviewer: "Codex | example | gpt-6.3-astra | medium",
        implementer: "Antigravity | example | claude-opus-5-6 | high",
        vendors: ["OpenAI", "Anthropic"],
      },
    ];
    for (const c of cases) {
      const project = readProject(agentsFile({ reviewer: c.reviewer, implementer: c.implementer }));
      assert.equal(project.stop, undefined, `${c.name}: ${JSON.stringify(project)}`);
      assert.deepEqual([project.reviewer.vendor, project.implementer.vendor], c.vendors, c.name);
    }
    // Single-vendor hosts keep host-fixed attribution for future or synthetic slugs.
    assert.equal(resolveVendor("Codex", "future-model"), "OpenAI");
    assert.equal(resolveVendor("Claude Code", "future-model"), "Anthropic");
    assert.equal(resolveVendor("Antigravity", "gemini-3-pro"), "Google");
    assert.equal(resolveVendor("Antigravity", "claude-sonnet-4"), "Anthropic");
  });

  it("refuses every unsupported host, pairing or unresolved vendor while keeping checkRoute pure", () => {
    const unsupportedReviewers = ["Claude Code", "Antigravity", "Grok Build", "Cursor"];
    for (const host of unsupportedReviewers) {
      const text = agentsFile({ reviewer: `${host} | example | gemini-4-neon | high` });
      assert.equal(checkRoute(text, { binding: "reviewer.implementation" }).ok, true, `checkRoute stays pure for ${host}`);
      const res = readProject(text);
      assert.equal(res.stop?.code, "route", host);
      assert.match(res.stop.reason, /"reviewer\.implementation"/);
      assert.ok(res.stop.reason.includes(host), res.stop.reason);
      assert.match(res.stop.reason, /not supported/);
      assert.match(res.stop.reason, /only Codex is supported/);
    }

    const unsupportedImplementers = ["Codex", "Grok Build", "Cursor"];
    for (const host of unsupportedImplementers) {
      const text = agentsFile({ implementer: `${host} | example | model-x | high` });
      assert.equal(checkRoute(text, { binding: "implementer" }).ok, true, `checkRoute stays pure for ${host}`);
      const res = readProject(text);
      assert.equal(res.stop?.code, "route", host);
      assert.match(res.stop.reason, /"implementer"/);
      assert.ok(res.stop.reason.includes(host), res.stop.reason);
      assert.match(res.stop.reason, /not supported/);
      assert.match(res.stop.reason, /Claude Code or Antigravity/);
    }

    for (const model of ["gpt-6.3-astra", "grok-4.7", "model-custom", "gemini", "gemini-", "claude", "claude-"]) {
      const res = readProject(agentsFile({ implementer: `Antigravity | example | ${model} | high` }));
      assert.equal(res.stop?.code, "route", model);
      assert.match(res.stop.reason, /"implementer"/);
      assert.match(res.stop.reason, /Antigravity/);
      assert.ok(res.stop.reason.includes(model), res.stop.reason);
      assert.match(res.stop.reason, /vendor cannot be resolved/);
      assert.match(res.stop.reason, /gemini-\*|Claude Code/);
    }
  });

  it("refuses same-vendor and non-allowed pairings in checkActiveRoutes", () => {
    const sameVendorCases = [
      {
        name: "Codex reviewing Codex",
        reviewer: { host: "Codex", model: "gpt-6.3-astra" },
        implementer: { host: "Codex", model: "gpt-6.3-astra" },
        pairs: [{ "reviewer.implementation": "Codex", implementer: "Codex" }],
        vendor: "OpenAI",
      },
      {
        name: "Claude Code reviewing Claude Code",
        reviewer: { host: "Claude Code", model: "claude-opus-5-6" },
        implementer: { host: "Claude Code", model: "claude-sonnet-4" },
        pairs: [{ "reviewer.implementation": "Claude Code", implementer: "Claude Code" }],
        vendor: "Anthropic",
      },
      {
        name: "Claude Code reviewing Antigravity running Claude",
        reviewer: { host: "Claude Code", model: "claude-opus-5-6" },
        implementer: { host: "Antigravity", model: "claude-opus-5-6" },
        pairs: [{ "reviewer.implementation": "Claude Code", implementer: "Antigravity" }],
        vendor: "Anthropic",
      },
      {
        name: "Antigravity Gemini reviewing Antigravity Gemini",
        reviewer: { host: "Antigravity", model: "gemini-4-neon" },
        implementer: { host: "Antigravity", model: "gemini-3-pro" },
        pairs: [{ "reviewer.implementation": "Antigravity", implementer: "Antigravity" }],
        vendor: "Google",
      },
    ];
    for (const c of sameVendorCases) {
      const res = checkActiveRoutes({ reviewer: c.reviewer, implementer: c.implementer }, c.pairs);
      assert.equal(res.ok, false, c.name);
      assert.match(res.reason, /same-vendor/i, c.name);
      assert.ok(res.reason.includes(c.vendor), `${c.name}: ${res.reason}`);
      assert.match(res.reason, /"reviewer\.implementation"/);
      assert.match(res.reason, /"implementer"/);
    }

    const disallowedPair = checkActiveRoutes(
      { reviewer: { host: "Codex", model: "gpt-6.3-astra" }, implementer: { host: "Antigravity", model: "gemini-4-neon" } },
      [
        { "reviewer.implementation": "Codex", implementer: "Claude Code" },
        { "reviewer.implementation": "Claude Code", implementer: "Antigravity" },
      ],
    );
    assert.equal(disallowedPair.ok, false);
    assert.match(disallowedPair.reason, /not supported/);
  });
});

describe("titles, envelopes, briefs and reply vendor validation", () => {
  const agyProject = readProject(agentsFile({ implementer: "Antigravity | example | gemini-4-neon | high" }));
  const claudeProject = readProject(agentsFile());

  it("derives thread titles and short model names for Codex, Claude Code and Antigravity", () => {
    assert.equal(threadTitle({ binding: "reviewer.implementation", host: "Codex", model: "model-astra" }), "reviewer.implementation (codex model-astra)");
    assert.equal(threadTitle({ binding: "reviewer.implementation", host: "Codex", model: "gpt-6.3-astra" }), "reviewer.implementation (codex astra)");
    assert.equal(threadTitle({ binding: "implementer", host: "Claude Code", model: "claude-opus-5-6" }), "implementer (claude opus)");
    assert.equal(threadTitle({ binding: "implementer", host: "Antigravity", model: "gemini-4-neon" }), "implementer (antigravity neon)");
    assert.equal(threadTitle({ binding: "implementer", host: "Antigravity", model: "claude-opus-5-6" }), "implementer (antigravity opus)");
    assert.equal(shortModel("antigravity", "gemini-2.5"), "gemini-2.5");
  });

  it("renders prose invocation without command backticks for Antigravity and preserves command formatting for Codex and Claude Code", () => {
    assert.equal(formatInvocation(hostDescriptor("Codex").invocation), "`$spartan`, passing the prompt block below as the argument");
    assert.equal(formatInvocation(hostDescriptor("Claude Code").invocation), "`/spartan`, passing the prompt block below as the argument");
    assert.equal(formatInvocation(hostDescriptor("Antigravity").invocation), "Name the spartan skill and use the prompt below.");

    const agyEnv = envelope({
      route: agyProject.implementer,
      binding: "implementer",
      role: "implementer",
      handoff: "HX-005",
      permission: "writable",
      prompt: `Open \`${TASK_PATH}\` (handoff HX-005).\n\nAct as implementer. Close the task.`,
    });
    assert.match(agyEnv, /^- Invocation: Name the spartan skill and use the prompt below\.$/m);
    assert.doesNotMatch(agyEnv, /^- Invocation: `.*`$/m);

    const task = parseTask(taskText({ accepted: "HX-004", next: "HX-005", role: "implementer", handoff: agyEnv }));
    assert.deepEqual(task.problems, []);
    assert.equal(findHandoffProblem(task, { taskPath: TASK_PATH, host: "Antigravity", permission: "writable" }), null);

    // Approved review writes Antigravity closing envelope and closingBrief emits Antigravity work-left envelope + attribution.
    const reply = replyText("HX-004", "APPROVED");
    const decision = decide({ text: taskText(), taskPath: TASK_PATH, replies: [{ handoff: "HX-004", text: reply }], project: agyProject, confirmedLimit: null, startLimits: null, code: CODE });
    const after = recordReview(taskText(), { decision, reply, project: agyProject, taskPath: TASK_PATH, today: "2026-12-29" });
    assert.match(after, /^- Host: Antigravity \(the repository binds implementer to Antigravity\)$/m);
    assert.match(after, /^- Invocation: Name the spartan skill and use the prompt below\.$/m);
    assert.deepEqual(parseTask(after).problems, []);

    const closeDecision = decide({
      text: after,
      taskPath: TASK_PATH,
      replies: [{ handoff: "HX-004", text: reply }],
      project: agyProject,
      confirmedLimit: null,
      startLimits: null,
      state: { handoff: "HX-004", kind: "closing", run: "run-1", since: 1, project: CODE, partial: false, from: hashOf("before"), expected: hashOf(after) },
      code: CODE,
    });
    assert.equal(closeDecision.action, "close");
    const brief = closingBrief({ decision: closeDecision, project: agyProject, text: after, taskNumber: "0002", taskFile: "/ops/task.md", taskPath: TASK_PATH, repository: "/repo" });
    assert.match(brief, /^- Invocation: Name the spartan skill and use the prompt below\.$/m);
    assert.match(brief, /Antigravity through T3 Code, gemini-4-neon, high effort, vendor Google/);
    assert.doesNotMatch(brief, /\/spartan/);

    // Claude Code closingBrief keeps /spartan.
    const claudeBrief = closingBrief({ decision: closeDecision, project: claudeProject, text: after, taskNumber: "0002", taskFile: "/ops/task.md", taskPath: TASK_PATH, repository: "/repo" });
    assert.match(claudeBrief, /^- Invocation: `\/spartan`, passing the prompt block below as the argument$/m);

    // Correction brief keeps no skill command, and issueReview / blockCorrection attribute Antigravity with resolved vendor.
    const corrBrief = correctionBrief({ decision: { handoff: "HX-004", number: 1, limit: 3, heading: "### Implementation review 1 of 3, HX-004: CHANGES_REQUESTED", partial: false }, taskNumber: "0002", taskFile: "/ops/task.md", repository: "/repo" });
    assert.doesNotMatch(corrBrief, /Use the spartan skill|(?:^|\s)[/$]spartan\b/);

    const chgReply = replyText("HX-004", "CHANGES_REQUESTED");
    const chgDecision = decide({ text: taskText(), taskPath: TASK_PATH, replies: [{ handoff: "HX-004", text: chgReply }], project: agyProject, confirmedLimit: null, startLimits: null, code: CODE });
    const recorded = recordReview(taskText(), { decision: chgDecision, reply: chgReply, project: agyProject, taskPath: TASK_PATH, today: "2026-12-29" });
    const issued = issueReview(recorded, { decision: { handoff: "HX-004", nextHandoff: "HX-005" }, summary: { work: "- Fixed.", evidence: "- Passed." }, project: agyProject, taskPath: TASK_PATH, today: "2026-12-29" });
    assert.match(issued, /Antigravity through T3 Code, gemini-4-neon, high effort, vendor Google/);
    assert.match(issued, /^- Invocation: `\$spartan`/m);

    const blocked = blockCorrection(recorded, { decision: { handoff: "HX-004" }, summary: { work: "- Partial.", evidence: "- Failed." }, reason: "Needs choice.", project: agyProject, today: "2026-12-29" });
    assert.match(blocked, /Antigravity through T3 Code, gemini-4-neon, high effort, vendor Google/);

    // reviewerBrief includes resolved vendor.
    const revBrief = reviewerBrief({ decision: { handoff: "HX-004", number: 1, limit: 3, role: "reviewer" }, project: agyProject, text: taskText(), taskNumber: "0002", taskPath: TASK_PATH });
    assert.match(revBrief, /^SPARTAN-EXECUTION: Codex, model-astra, medium, OpenAI$/m);
    assert.equal(attribution({ host: "Antigravity", model: "claude-opus-5-6", effort: "high" }), "Antigravity through T3 Code, claude-opus-5-6, high effort, vendor Anthropic");
  });

  it("rejects mismatched reply vendor in both fresh checkReply and stored reply decide()", () => {
    const wrongVendor = replyText("HX-004", "APPROVED", { execution: "Codex, model-astra, medium, Anthropic" });
    const checked = checkReply(wrongVendor, { handoff: "HX-004", route: agyProject.reviewer });
    assert.equal(checked.ok, false);
    assert.match(checked.reason, /vendor "Anthropic".+expected "OpenAI"/);

    const decision = decide({
      run: "run-1",
      text: taskText(),
      taskPath: TASK_PATH,
      replies: [{ handoff: "HX-004", text: wrongVendor }],
      project: agyProject,
      confirmedLimit: null,
      startLimits: null,
      code: CODE,
    });
    assert.equal(decision.stop?.code, "state");
    assert.match(decision.stop.reason, /vendor "Anthropic"/);
  });
});

describe("visible signals in work.look for Antigravity", () => {
  const ROUTE = { binding: "implementer", host: "Antigravity", model: "gemini-4-neon", effort: "high", vendor: "Google" };
  const LABEL = "HX-004 implementer 1 of 3";

  const inspect = ({ status = "completed", result = { outcome: "done", reply: "Done." }, thread = {} }) =>
    look(
      {
        setup: { command: "t3" },
        decision: { handoff: "HX-004" },
        route: ROUTE,
        instance: "antigravity-instance",
        profile: { alias: "cobalt", source: "table" },
        mode: "auto",
        label: LABEL,
        child: "run-2",
        server: "server-1",
        startedAt: 0,
        limit: 50,
      },
      {
        serverId: () => "server-1",
        now: () => 1,
        showRun: async () => ({ run: { status, result }, steps: [{ kind: "agent", name: LABEL, attempts: 1, threadId: "thread-agy" }] }),
        showThread: async () => ({
          thread: {
            providerInstanceId: "antigravity-instance",
            model: "gemini-4-neon",
            runtimeMode: "auto",
            pendingRequestCount: 0,
            ...thread,
          },
          messages: [],
        }),
        agentProcesses: async () => [],
      },
    );

  it("accepts matching Antigravity thread on completion with zero pending requests", async () => {
    const res = await inspect({});
    assert.equal(res.stop, undefined);
    assert.deepEqual(res.ended, { outcome: "done", reply: "Done.", attempts: 1 });
  });

  it("prioritizes pending requests even at completion and stops on visible downgrade or wrong provider", async () => {
    const pendingAtDone = await inspect({ thread: { pendingRequestCount: 1 } });
    assert.equal(pendingAtDone.stop?.code, "request");
    assert.equal(pendingAtDone.ended, undefined);

    const downgraded = await inspect({ thread: { runtimeMode: "supervised" } });
    assert.equal(downgraded.stop?.code, "mode");
    assert.match(downgraded.stop.reason, /runtimeMode "supervised"; expected "auto"/);

    const wrongProvider = await inspect({ thread: { providerInstanceId: "other-agy" } });
    assert.equal(wrongProvider.stop?.code, "mode");
    assert.match(wrongProvider.stop.reason, /other-agy.+Antigravity.+antigravity-instance.+cobalt/);

    const badCount = await inspect({ thread: { pendingRequestCount: null } });
    assert.equal(badCount.stop?.code, "unexpected");
  });
});

describe("version 2 and version 1 account profile records and role-swap protection", () => {
  const V2_AGY = {
    version: 2,
    taskPath: TASK_PATH,
    alias: "cobalt",
    phases: {
      implementation: {
        "reviewer.implementation": { host: "Codex", instanceId: "codex-1" },
        implementer: { host: "Antigravity", instanceId: "agy-1" },
      },
    },
  };

  const V1_CLAUDE = {
    version: 1,
    taskPath: TASK_PATH,
    alias: "cobalt",
    digest: profileDigest({ Codex: "codex-1", "Claude Code": "claude-1" }),
  };

  it("parses and verifies valid v2 and v1 records and extracts bound implementer", () => {
    const parsedV2 = parseProfileRecord(JSON.stringify(V2_AGY));
    assert.equal(parsedV2.status, "valid");
    assert.deepEqual(boundImplementerFromRecord(parsedV2.record), { host: "Antigravity", instanceId: "agy-1" });
    assert.deepEqual(
      verifyProfileRecord(parsedV2.record, {
        taskPath: TASK_PATH,
        alias: "cobalt",
        source: "machine",
        bindings: V2_AGY.phases.implementation,
      }),
      { ok: true },
    );

    const parsedV1 = parseProfileRecord(JSON.stringify(V1_CLAUDE));
    assert.equal(parsedV1.status, "valid");
    assert.deepEqual(boundImplementerFromRecord(parsedV1.record), { host: "Claude Code", instanceId: null });
    assert.deepEqual(
      verifyProfileRecord(parsedV1.record, {
        taskPath: TASK_PATH,
        alias: "cobalt",
        source: "table",
        bindings: {
          "reviewer.implementation": { host: "Codex", instanceId: "codex-1" },
          implementer: { host: "Claude Code", instanceId: "claude-1" },
        },
      }),
      { ok: true },
    );
  });

  it("rejects role swaps with the same host and instance set (even with no handoff) on both v2 and v1", () => {
    const parsedV2 = parseProfileRecord(JSON.stringify(V2_AGY)).record;
    const swappedV2 = verifyProfileRecord(parsedV2, {
      taskPath: TASK_PATH,
      alias: "cobalt",
      source: "table",
      bindings: {
        "reviewer.implementation": { host: "Antigravity", instanceId: "agy-1" },
        implementer: { host: "Codex", instanceId: "codex-1" },
      },
    });
    assert.equal(swappedV2.ok, false);
    assert.match(swappedV2.reason, /bound to Codex for "reviewer\.implementation", not Antigravity/);

    const parsedV1 = parseProfileRecord(JSON.stringify(V1_CLAUDE)).record;
    const swappedV1 = verifyProfileRecord(parsedV1, {
      taskPath: TASK_PATH,
      alias: "cobalt",
      source: "table",
      bindings: {
        "reviewer.implementation": { host: "Claude Code", instanceId: "claude-1" },
        implementer: { host: "Codex", instanceId: "codex-1" },
      },
    });
    assert.equal(swappedV1.ok, false);
    assert.match(swappedV1.reason, /version 1/);

    // Reversed digest order does not match v1.
    const reversedDigest = createHash("sha256")
      .update(JSON.stringify([["Claude Code", "claude-1"], ["Codex", "codex-1"]]))
      .digest("hex");
    const wrongOrder = verifyProfileRecord({ ...V1_CLAUDE, digest: reversedDigest }, {
      taskPath: TASK_PATH,
      alias: "cobalt",
      source: "table",
      bindings: {
        "reviewer.implementation": { host: "Codex", instanceId: "codex-1" },
        implementer: { host: "Claude Code", instanceId: "claude-1" },
      },
    });
    assert.equal(wrongOrder.ok, false);
    assert.match(wrongOrder.reason, /required provider mappings.+changed/);

    // v1 cannot be used with Antigravity.
    const v1WithAgy = verifyProfileRecord(parsedV1, {
      taskPath: TASK_PATH,
      alias: "cobalt",
      source: "table",
      bindings: V2_AGY.phases.implementation,
    });
    assert.equal(v1WithAgy.ok, false);
    assert.match(v1WithAgy.reason, /version 1/);
  });

  it("rejects duplicate JSON keys and unknown or missing fields in v2 and v1 records", () => {
    const invalid = [
      '{"version":2,"version":2,"taskPath":"spartan/tasks/0002-last-items.md","alias":"cobalt","phases":{"implementation":{"reviewer.implementation":{"host":"Codex","instanceId":"c1"},"implementer":{"host":"Antigravity","instanceId":"a1"}}}}',
      '{"version":2,"taskPath":"spartan/tasks/0002-last-items.md","alias":"cobalt","phases":{"implementation":{"reviewer.implementation":{"host":"Codex","h\\u006fst":"Codex","instanceId":"c1"},"implementer":{"host":"Antigravity","instanceId":"a1"}}}}',
      '{"version":1,"alias":"cobalt","\\u0061lias":"cobalt","taskPath":"spartan/tasks/0002-last-items.md","digest":"' + V1_CLAUDE.digest + '"}',
      JSON.stringify({ ...V2_AGY, extra: true }),
      JSON.stringify({ ...V2_AGY, version: 3 }),
      JSON.stringify({ ...V2_AGY, phases: { implementation: V2_AGY.phases.implementation, plan: {} } }),
      JSON.stringify({ ...V2_AGY, phases: {} }),
      JSON.stringify({ ...V2_AGY, phases: { implementation: { implementer: { host: "Antigravity", instanceId: "a1" } } } }),
      JSON.stringify({ ...V2_AGY, phases: { implementation: { ...V2_AGY.phases.implementation, extra: { host: "Codex", instanceId: "c1" } } } }),
      JSON.stringify({ ...V2_AGY, phases: { implementation: { ...V2_AGY.phases.implementation, implementer: { host: "Antigravity", instanceId: "a1", extra: 1 } } } }),
      JSON.stringify({ ...V2_AGY, phases: { implementation: { ...V2_AGY.phases.implementation, implementer: { host: " ", instanceId: "a1" } } } }),
    ];
    for (const raw of invalid) {
      assert.equal(parseProfileRecord(raw).status, "invalid", raw);
    }
  });

  it("resolves only active hosts in resolveProfile so unused hosts need no mapping, and refuses duplicate instance IDs across active roles", () => {
    const agyOnlyRegistry = parseAccountProfiles(
      JSON.stringify({ profiles: { cobalt: { Codex: "codex-1", Antigravity: "agy-1" } } }),
    );
    const routes = [
      { binding: "reviewer.implementation", host: "Codex" },
      { binding: "implementer", host: "Antigravity" },
    ];
    const ok = resolveProfile({ tableProfile: "cobalt", registryResult: agyOnlyRegistry, routes });
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.bindings.implementer, { host: "Antigravity", instanceId: "agy-1" });

    const claudeOnlyRegistry = parseAccountProfiles(
      JSON.stringify({ profiles: { cobalt: { Codex: "codex-1", "Claude Code": "claude-1" } } }),
    );
    const missing = resolveProfile({ tableProfile: "cobalt", registryResult: claudeOnlyRegistry, routes });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, "account-profile");
    assert.match(missing.reason, /Antigravity \(binding "implementer"\)/);

    for (const active of [
      routes,
      [
        { binding: "reviewer.implementation", host: "Codex" },
        { binding: "implementer", host: "Claude Code" },
      ],
    ]) {
      const sameIdRegistry = parseAccountProfiles(
        JSON.stringify({ profiles: { cobalt: { Codex: "shared-id", "Claude Code": "shared-id", Antigravity: "shared-id" } } }),
      );
      const dup = resolveProfile({ tableProfile: "cobalt", registryResult: sameIdRegistry, routes: active });
      assert.equal(dup.ok, false);
      assert.equal(dup.code, "account-profile");
      assert.match(dup.reason, /"reviewer\.implementation"/);
      assert.match(dup.reason, /"implementer"/);
      assert.doesNotMatch(dup.reason, /shared-id/);
    }

    // An unused host sharing an ID does not block active distinct bindings.
    const unusedDup = parseAccountProfiles(
      JSON.stringify({ profiles: { cobalt: { Codex: "codex-1", Antigravity: "agy-1", "Claude Code": "codex-1" } } }),
    );
    assert.equal(resolveProfile({ tableProfile: "cobalt", registryResult: unusedDup, routes }).ok, true);
  });

  it("verifies both providerInstanceId and model before confirmEnd adopts a reply", async () => {
    const runReply = async ({ instance, model, actualInstance = "agy-1", actualModel = "gemini-4-neon" }) =>
      confirmEnd(
        {
          setup: { command: "t3" },
          since: 1,
          agent: "Antigravity",
          instance,
          model,
          children: [{ id: "run-2", key: "run-1/HX-004 implementer 1 of 3" }],
          seen: { key: "run-1/HX-004 implementer 1 of 3", child: "run-2", threadId: "t-1", processes: [] },
          folder: "/repo",
        },
        {
          serverId: () => "server-1",
          showRun: async () => ({
            run: { status: "completed", result: { outcome: "done", reply: "Refusal text." } },
            steps: [{ kind: "agent", name: "HX-004 implementer 1 of 3", attempts: 1, threadId: "t-1" }],
          }),
          showThread: async () => ({ thread: { providerInstanceId: actualInstance, model: actualModel }, messages: [] }),
          findSurvivor: async () => null,
        },
      );

    assert.equal((await runReply({ instance: "agy-1", model: "gemini-4-neon" })).reply, "Refusal text.");
    assert.equal((await runReply({ instance: "agy-1", model: "gemini-4-neon", actualModel: "claude-opus-5-6" })).reply, null);
    assert.equal((await runReply({ instance: "agy-1", model: "gemini-4-neon", actualInstance: "other-agy" })).reply, null);
    assert.equal((await runReply({ instance: "agy-1", model: null })).reply, null);
  });

  it("settles only a host with settleOnStop on the same live server after its turn ends, and never trusts settle alone", async () => {
    const firstHash = `workflow:${createHash("sha256").update("run-2/HX-004 implementer 1 of 3/0").digest("hex")}`;
    const base = {
      setup: { command: "t3" },
      since: 1,
      agent: "Antigravity",
      children: [{ id: "run-2", key: "run-1/HX-004 implementer 1 of 3" }],
      seen: { key: "run-1/HX-004 implementer 1 of 3", child: "run-2", threadId: "workflow:t1", processes: [] },
      folder: "/repo",
      settleServer: "server-1",
    };

    // 1. Settled and exited immediately, vs settled but process still alive (settle alone is never proof).
    {
      const calls = [];
      let alive = true;
      const res = await confirmEnd(base, {
        serverId: () => "server-1",
        showRun: async () => ({ run: { status: "cancelled" }, steps: [{ kind: "agent", name: "HX-004 implementer 1 of 3", attempts: 1, threadId: "workflow:t1" }] }),
        showThread: async () => ({ thread: { status: "interrupted", activeRunId: null }, messages: [] }),
        settleThread: async (cmd, tid) => (calls.push([cmd, tid]), (alive = false), { threadId: tid, settled: true }),
        findSurvivor: async () => (alive ? "A process of the agent's thread is still running." : null),
      });
      assert.equal(res.ended, true);
      assert.deepEqual(calls, [["t3", "workflow:t1"]]);
      assert.deepEqual(res.settled, ["workflow:t1"]);

      const stillAlive = await confirmEnd(base, {
        serverId: () => "server-1",
        showRun: async () => ({ run: { status: "cancelled" }, steps: [{ kind: "agent", name: "HX-004 implementer 1 of 3", attempts: 1, threadId: "workflow:t1" }] }),
        showThread: async () => ({ thread: { status: "interrupted", activeRunId: null }, messages: [] }),
        settleThread: async (cmd, tid) => ({ threadId: tid, settled: true }),
        findSurvivor: async () => "A process of the agent's thread is still running.",
      });
      assert.equal(stillAlive.ended, undefined);
      assert.match(stillAlive.reason, /still running/);
      assert.deepEqual(stillAlive.settled, ["workflow:t1"]);
    }

    // 2. Never settles before run or turn ends; retries transient "still running" refusal, but not permanent refusal or failure.
    {
      const calls = [];
      const runningRun = await confirmEnd(base, {
        serverId: () => "server-1",
        showRun: async () => ({ run: { status: "running" }, steps: [{ kind: "agent", name: "HX-004 implementer 1 of 3", attempts: 1, threadId: "workflow:t1" }] }),
        showThread: async () => ({ thread: { status: "running" }, messages: [] }),
        settleThread: async (cmd, tid) => (calls.push(tid), { threadId: tid, settled: true }),
        findSurvivor: async () => "A process of the agent's thread is still running.",
      });
      assert.equal(runningRun.ended, undefined);
      assert.deepEqual(calls, []);

      const runningTurn = await confirmEnd(base, {
        serverId: () => "server-1",
        showRun: async () => ({ run: { status: "cancelled" }, steps: [{ kind: "agent", name: "HX-004 implementer 1 of 3", attempts: 1, threadId: "workflow:t1" }] }),
        showThread: async () => ({ thread: { status: "running", activeRunId: "r-1" }, messages: [] }),
        settleThread: async (cmd, tid) => (calls.push(tid), { threadId: tid, settled: true }),
        findSurvivor: async () => "A process of the agent's thread is still running.",
      });
      assert.equal(runningTurn.ended, undefined);
      assert.deepEqual(calls, []);
      assert.deepEqual(runningTurn.settled, []);

      // Positive evidence required: unreadable, missing, unknown status, or non-null activeRunId never triggers settle.
      for (const showThread of [
        async () => {
          throw new Error("unreadable");
        },
        async () => ({ thread: {} }),
        async () => ({ thread: { status: "mystery", activeRunId: null } }),
        async () => ({ thread: { status: "interrupted", activeRunId: "active-1" } }),
      ]) {
        const res = await confirmEnd(base, {
          serverId: () => "server-1",
          showRun: async () => ({ run: { status: "cancelled" }, steps: [{ kind: "agent", name: "HX-004 implementer 1 of 3", attempts: 1, threadId: "workflow:t1" }] }),
          showThread,
          settleThread: async (cmd, tid) => (calls.push(tid), { threadId: tid, settled: true }),
          findSurvivor: async () => "A process of the agent's thread is still running.",
        });
        assert.equal(res.ended, undefined);
        assert.deepEqual(calls, []);
      }

      const endingRace = await confirmEnd(base, {
        serverId: () => "server-1",
        showRun: async () => ({ run: { status: "cancelled" }, steps: [{ kind: "agent", name: "HX-004 implementer 1 of 3", attempts: 1, threadId: "workflow:t1" }] }),
        showThread: async () => ({ thread: { status: "interrupted", activeRunId: null }, messages: [] }),
        settleThread: async (cmd, tid) => {
          calls.push(tid);
          throw new Error(`Thread ${tid} is still running. Stop it before settling.`);
        },
        findSurvivor: async () => "A process of the agent's thread is still running.",
      });
      assert.deepEqual(endingRace.settled, [], "turn-ending refusal leaves thread eligible to retry");

      for (const [settleThread, expectedUnconfirmed] of [
        [async () => { throw new Error("Thread workflow:t1 is waiting on an approval or question."); }, false],
        [async () => { throw new Error("Thread workflow:t1 is still running background agents or commands, and settling would end them. Wait for them to finish, or press Stop, then settle."); }, true],
        [async () => { throw new Error("The delegate still has a running background command."); }, true],
        [async () => { throw new Error("Thread workflow:t1 cannot settle because an unclassified worker is active."); }, true],
        [async () => ({ threadId: "workflow:t1", settled: false }), false],
        [async () => { throw new Error("t3 exited with code 1"); }, false],
      ]) {
        const res = await confirmEnd(base, {
          serverId: () => "server-1",
          showRun: async () => ({ run: { status: "cancelled" }, steps: [{ kind: "agent", name: "HX-004 implementer 1 of 3", attempts: 1, threadId: "workflow:t1" }] }),
          showThread: async () => ({ thread: { status: "interrupted", activeRunId: null }, messages: [] }),
          settleThread,
          findSurvivor: async () => "A process of the agent's thread is still running.",
        });
        assert.equal(res.ended, undefined);
        assert.deepEqual(res.settled, ["workflow:t1"], "permanent refusal or command failure is not retried");
        assert.equal(Boolean(res.unconfirmedReason), expectedUnconfirmed);
        if (expectedUnconfirmed) {
          // Even if findSurvivor later sees no process, background-work or unclassified refusal stays unconfirmed.
          const afterExit = await confirmEnd(
            { ...base, settled: res.settled, unconfirmedReason: res.unconfirmedReason },
            {
              serverId: () => "server-1",
              showRun: async () => ({ run: { status: "cancelled" }, steps: [{ kind: "agent", name: "HX-004 implementer 1 of 3", attempts: 1, threadId: "workflow:t1" }] }),
              showThread: async () => ({ thread: { status: "interrupted", activeRunId: null }, messages: [] }),
              settleThread: async () => { throw new Error("must not retry"); },
              findSurvivor: async () => null,
            },
          );
          assert.equal(afterExit.ended, undefined);
          assert.match(afterExit.reason, /refused to settle/);
        }
      }
    }

    // 3. Thread changed by a retry (attempts === 2): settles both threads and confirms both via findSurvivor.
    {
      const calls = [];
      const alive = new Set(["workflow:t2", firstHash]);
      const res = await confirmEnd(
        { ...base, seen: { ...base.seen, threadId: "workflow:t2" } },
        {
          serverId: () => "server-1",
          showRun: async () => ({ run: { status: "cancelled" }, steps: [{ kind: "agent", name: "HX-004 implementer 1 of 3", attempts: 2, threadId: "workflow:t2" }] }),
          showThread: async () => ({ thread: { status: "interrupted", activeRunId: null }, messages: [] }),
          settleThread: async (_cmd, tid) => (calls.push(tid), alive.delete(tid), { threadId: tid, settled: true }),
          findSurvivor: async ({ threadId }) => (alive.has(threadId) ? "still running" : null),
        },
      );
      assert.equal(res.ended, true);
      assert.deepEqual(calls, ["workflow:t2", firstHash]);
    }

    // 4. Never settles for Claude Code, Codex, or after a crash (mismatched/null settleServer).
    for (const override of [
      { agent: "Claude Code" },
      { agent: "Codex" },
      { settleServer: null },
      { settleServer: "server-old" },
    ]) {
      const calls = [];
      const res = await confirmEnd(
        { ...base, ...override },
        {
          serverId: () => "server-1",
          showRun: async () => ({ run: { status: "cancelled" }, steps: [{ kind: "agent", name: "HX-004 implementer 1 of 3", attempts: 1, threadId: "workflow:t1" }] }),
          showThread: async () => ({ thread: { status: "interrupted", activeRunId: null }, messages: [] }),
          settleThread: async (_cmd, tid) => (calls.push(tid), { threadId: tid, settled: true }),
          findSurvivor: async () => "still running",
        },
      );
      assert.equal(res.ended, undefined);
      assert.deepEqual(calls, [], JSON.stringify(override));
    }

    // 5. Stage scoping (settleKey + processesByKey) and remaining deadline budget passed to commands.
    {
      const calls = [];
      const timeouts = [];
      let clock = 1000;
      const res = await confirmEnd(
        {
          ...base,
          children: [
            { id: "run-old", key: "run-1/HX-004 implementer 1 of 3" },
            { id: "run-cur", key: "run-1/HX-005 implementer 2 of 3" },
          ],
          seen: { key: "run-1/HX-005 implementer 2 of 3", child: "run-cur", threadId: "workflow:cur", processes: [{ pid: 2, start: 1 }] },
          processesByKey: {
            "run-1/HX-004 implementer 1 of 3": [{ pid: 1, start: 1 }],
            "run-1/HX-005 implementer 2 of 3": [{ pid: 2, start: 1 }],
          },
          settleKey: "run-1/HX-005 implementer 2 of 3",
          deadline: 5000,
        },
        {
          serverId: () => "server-1",
          now: () => clock,
          showRun: async (_cmd, id, opts) => {
            timeouts.push(["showRun", id, opts?.timeout]);
            return {
              run: { status: id === "run-old" ? "completed" : "cancelled" },
              steps: [{ kind: "agent", name: id === "run-old" ? "HX-004 implementer 1 of 3" : "HX-005 implementer 2 of 3", attempts: 1, threadId: id === "run-old" ? "workflow:old" : "workflow:cur" }],
            };
          },
          showThread: async (_cmd, tid, opts) => {
            timeouts.push(["showThread", tid, opts?.timeout]);
            return { thread: { status: "interrupted", activeRunId: null }, messages: [] };
          },
          settleThread: async (_cmd, tid, opts) => {
            timeouts.push(["settleThread", tid, opts?.timeout]);
            calls.push(tid);
            clock = 5000;
            return { threadId: tid, settled: true };
          },
          findSurvivor: async ({ threadId, recorded }) => {
            if (threadId === "workflow:old") assert.deepEqual(recorded, [{ pid: 1, start: 1 }]);
            if (threadId === "workflow:cur") assert.deepEqual(recorded, [{ pid: 2, start: 1 }]);
            return "still running";
          },
        },
      );
      assert.equal(res.ended, undefined);
      assert.deepEqual(calls, ["workflow:cur"], "earlier stage survivor does not hide current stage or get settled");
      assert.ok(timeouts.every(([, , t]) => t === 4000));
    }
  });
});
