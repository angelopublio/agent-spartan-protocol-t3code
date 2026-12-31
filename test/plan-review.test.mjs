// Integration tests for `spartan-plan-review` (routing, adoption, crashes, cancellations and handoff to implementation review).

import assert from "node:assert/strict";
import { mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import { findHandoffProblem, parseTask, sectionText } from "../src/task-file.mjs";
import { hashOf } from "../src/task-store.mjs";
import { standIns, summaryText } from "./support/agents.mjs";
import { createServer } from "./support/engine.mjs";
import { defaultPlanEdit, makePlanProject, PLAN_FREEZE, PLAN_PROFILES, planAgentsFile, planEnvelope, planStandIns } from "./support/plan.mjs";
import { addDecision, envelope, git, headingsOf, replyText, TASK_PATH } from "./support/project.mjs";

const PLAN_ONLY_PROFILES = {
  default: "example",
  profiles: {
    example: { "Claude Code": "claude-instance", Antigravity: "agy-instance" },
  },
};

const planHeadingsOf = (text) => text.split("\n").filter((line) => line.startsWith("### Plan"));
const agentsOf = (server) => server.events.filter((event) => event.startsWith("agent HX"));

describe("spartan-plan-review end to end", { concurrency: 4 }, () => {
  it("takes a pending plan review through correction and re-review to approval, with no kept state and new conversations per stage", async (t) => {
    const project = await makePlanProject(t);
    const server = createServer({ agent: planStandIns({ verdicts: ["CHANGES_REQUESTED", "APPROVED"] }), profiles: PLAN_ONLY_PROFILES });
    const run = await server.startPlan(project.input);

    assert.equal(run.status, "completed", run.detail);
    assert.deepEqual(
      { task: run.result.task, handoff: run.result.handoff, nextHandoff: run.result.nextHandoff, verdict: run.result.verdict, review: run.result.review, outcome: run.result.outcome, accountProfile: run.result.accountProfile },
      { task: "0002", handoff: "HX-002", nextHandoff: "HX-003", verdict: "APPROVED", review: "2 of 3", outcome: "approved", accountProfile: { alias: "example", source: "table" } },
    );
    assert.equal(run.title, "sp-0002 plan-demo [example, table]");
    assert.deepEqual(agentsOf(server), [
      "agent HX-001 reviewer.plan 1 of 3",
      "agent HX-001 planner 1 of 3",
      "agent HX-002 reviewer.plan 2 of 3",
    ]);

    // Every stage opens a new conversation (distinct threadId, no `thread` option).
    const threads = [...server.threads.values()];
    assert.equal(new Set(threads.map(({ thread }) => thread.threadId)).size, 3);
    assert.ok(threads.every(({ options }) => !Object.hasOwn(options, "thread")));
    assert.deepEqual(
      threads.map(({ thread, options }) => [thread.title, thread.runtimeMode, thread.providerInstanceId, thread.model, options.project]),
      [
        ["reviewer.plan (antigravity neon)", "auto", "agy-instance", "gemini-4-neon", project.copy],
        ["planner (claude opus)", "auto", "claude-instance", "claude-opus-5-6", project.copy],
        ["reviewer.plan (antigravity neon)", "auto", "agy-instance", "gemini-4-neon", project.copy],
      ],
    );

    // Registration ran once before the first copy even though three stages copied.
    assert.equal(server.projectAdds.length, 1);
    assert.equal(server.projectAdds[0].folder, project.copy);

    // Only the replies are kept: no account profile record and no other file.
    assert.deepEqual(await readdir(path.join(project.opsRoot, ".spartan-t3code")), ["plan"]);
    const stored = await project.planReplies();
    assert.equal(stored.length, 2);
    assert.match(stored[0], /^HX-001-[0-9a-f]{12}-limit-3-plan-review\.txt$/);
    assert.match(stored[1], /^HX-002-[0-9a-f]{12}-limit-3-plan-review\.txt$/);

    const text = await project.readTask();
    const parsed = parseTask(text);
    assert.deepEqual(parsed.problems, []);
    assert.equal(parsed.meta.status, "active");
    assert.equal(parsed.meta.task_type, "implementation");
    assert.equal(parsed.meta.phase, "implementing");
    assert.equal(parsed.meta.next_role, "implementer");
    assert.equal(parsed.meta.handoff_id, "HX-002");
    assert.equal(parsed.meta.next_handoff_id, "HX-003");
    assert.equal(findHandoffProblem(parsed, { taskPath: TASK_PATH, host: "Antigravity", permission: "writable" }), null);
    assert.deepEqual(planHeadingsOf(text), [
      "### Plan review 1 of 3, HX-001: CHANGES_REQUESTED",
      "### Plan review 2 of 3, HX-002: APPROVED",
    ]);
    assert.match(text, /resolved HX-001/);
    assert.equal(server.notifications.length, 1);
    assert.equal(server.notifications[0].title, "Spartan 0002: plan approved");
    assert.match(server.notifications[0].message, /HX-003 ready for Antigravity/);
    // Cut accepted by human: notice does not list changed sections.
    assert.doesNotMatch(server.notifications[0].message, /sections? changed/i);
  });

  it("a task approved by spartan-plan-review completes through spartan-implementation-review for both pairings, with new conversations per stage", async (t) => {
    for (const [label, implementerRow] of [
      ["Codex + Antigravity", "Antigravity | example | gemini-4-neon | high"],
      ["Codex + Claude Code", "Claude Code | example | claude-opus-5-6 | high"],
    ]) {
      const project = await makePlanProject(t, {
        agents: planAgentsFile({ implementer: implementerRow }),
        task: {
          limits: [
            "- Plan review limit: 3 (source: project `AGENTS.md`, `Review cycles: 3`, policy: review-v1)",
            "- Plan review limit change: 3 to 4, from review 2 (source: human override, operator: owner, reason: extra, reviews counted: 0, policy: review-v1)",
          ],
        },
      });
      const planServer = createServer({ agent: planStandIns({ verdicts: ["CHANGES_REQUESTED", "APPROVED"] }), profiles: PLAN_PROFILES });
      const planRun = await planServer.startPlan({ ...project.input, confirmedLimit: 4 });
      assert.equal(planRun.status, "completed", `${label}: ${planRun.detail}`);

      // Simulate the manual implementer round that implements the plan and issues HX-004 for implementation review 1 of 3.
      await project.changeTask((text) =>
        text
          .replace(/^phase: .*$/m, "phase: reviewing")
          .replace(/^current_role: .*$/m, "current_role: implementer")
          .replace(/^next_role: .*$/m, "next_role: reviewer")
          .replace(/^handoff_id: .*$/m, "handoff_id: HX-003")
          .replace(/^next_handoff_id: .*$/m, "next_handoff_id: HX-004")
          .replace(/(## Next Handoff\n\n)[\s\S]*$/, `$1${envelope("HX-004", { host: "Codex" })}\n`),
      );

      // Implementation review runs without needing confirmedLimit for the plan limit change.
      const implServer = createServer({ agent: standIns({ verdicts: ["CHANGES_REQUESTED", "APPROVED"] }), profiles: PLAN_PROFILES });
      const implRun = await implServer.start(project.input);
      assert.equal(implRun.status, "completed", `${label}: ${implRun.detail}`);
      assert.deepEqual(headingsOf(await project.readTask()), [
        "### Implementation review 1 of 3, HX-004: CHANGES_REQUESTED",
        "### Implementation review 2 of 3, HX-005: APPROVED",
      ]);

      // Every stage across both workflows opened a distinct thread with no `thread` option.
      const implThreads = [...implServer.threads.values()];
      assert.equal(implThreads.length, 4, label);
      assert.equal(new Set(implThreads.map(({ thread }) => thread.threadId)).size, 4, label);
      assert.ok(implThreads.every(({ options }) => !Object.hasOwn(options, "thread")), label);
      const allIds = [...planServer.threads.keys(), ...implServer.threads.keys()];
      assert.equal(new Set(allIds).size, allIds.length, `${label}: no thread reused across workflows`);
    }
  });
});

describe("another reviewer of the plan, and a plan that changed after its approval", { concurrency: 2 }, () => {
  it("Codex reviews the plan of Claude Code, through review, correction and approval, in the mode of its host", async (t) => {
    const project = await makePlanProject(t, { agents: planAgentsFile({ reviewerPlan: "Codex | example | gpt-6.3-astra | high" }), task: { handoff: planEnvelope("HX-001", { host: "Codex" }) } });
    const server = createServer({ agent: planStandIns({ verdicts: ["CHANGES_REQUESTED", "APPROVED"] }), profiles: PLAN_PROFILES });
    const run = await server.startPlan(project.input);
    assert.equal(run.status, "completed", run.detail);
    assert.deepEqual(
      [...server.threads.values()].map(({ thread, options }) => [thread.title, thread.runtimeMode, thread.providerInstanceId, options.model.options[0].id, options.project]),
      [
        ["reviewer.plan (codex astra)", "auto-accept-edits", "codex-instance", "reasoningEffort", project.copy],
        ["planner (claude opus)", "auto", "claude-instance", "effort", project.copy],
        ["reviewer.plan (codex astra)", "auto-accept-edits", "codex-instance", "reasoningEffort", project.copy],
      ],
    );
    const text = await project.readTask();
    assert.deepEqual(parseTask(text).problems, []);
    assert.deepEqual(planHeadingsOf(text), ["### Plan review 1 of 3, HX-001: CHANGES_REQUESTED", "### Plan review 2 of 3, HX-002: APPROVED"]);
    assert.match(sectionText(text, "Review"), /Execution: Codex through T3 Code, gpt-6\.3-astra, high effort, vendor OpenAI, read-only\./);
  });

  it("a plan that a person returned to planning after its approval is reviewed again, as the next number", async (t) => {
    const project = await makePlanProject(t, { task: { accepted: "HX-002", next: "HX-003", entries: ["### Plan review 1 of 3, HX-001: APPROVED"], limits: [PLAN_FREEZE] } });
    const server = createServer({ agent: planStandIns({ verdicts: ["CHANGES_REQUESTED", "APPROVED"] }), profiles: PLAN_ONLY_PROFILES });
    const run = await server.startPlan(project.input);
    assert.equal(run.status, "completed", run.detail);
    const text = await project.readTask();
    assert.deepEqual(planHeadingsOf(text), ["### Plan review 1 of 3, HX-001: APPROVED", "### Plan review 2 of 3, HX-003: CHANGES_REQUESTED", "### Plan review 3 of 3, HX-004: APPROVED"]);
    const { meta, problems } = parseTask(text);
    assert.deepEqual([problems, meta.task_type, meta.next_role, meta.next_handoff_id], [[], "implementation", "implementer", "HX-005"]);
  });
});

describe("stored replies, strict review check and adoption rules", { concurrency: 4 }, () => {
  it("reuses a stored plan reply without repeating the review, and stops with task-changed when task text differs", async (t) => {
    const project = await makePlanProject(t);
    const firstText = await project.readTask();
    await mkdir(project.planRepliesFolder, { recursive: true });
    await writeFile(
      path.join(project.planRepliesFolder, `HX-001-${hashOf(firstText).slice(0, 12)}-limit-3-plan-review.txt`),
      replyText("HX-001", "APPROVED", { execution: "Antigravity, gemini-4-neon, high, Google" }),
    );

    // Edited task text -> stops with task-changed and writes nothing.
    await project.changeTask((text) => text.replace("Keep it small.", "Keep it very small."));
    const s1 = createServer({ agent: planStandIns({ verdicts: ["APPROVED"] }), profiles: PLAN_ONLY_PROFILES });
    const r1 = await s1.startPlan(project.input);
    assert.equal(r1.status, "stopped");
    assert.match(r1.detail, /stopped \(task-changed\)/);
    assert.deepEqual(agentsOf(s1), []);

    // Restore original text -> uses stored reply without starting reviewer!
    await project.writeTask(firstText);
    const s2 = createServer({ agent: planStandIns({ verdicts: [] }), profiles: PLAN_ONLY_PROFILES });
    const r2 = await s2.startPlan(project.input);
    assert.equal(r2.status, "completed", r2.detail);
    assert.deepEqual(agentsOf(s2), [], "stored review was not repeated");
  });

  it("refuses a reviewer reply when the reviewer modifies, deletes, or replaces the copied task with a symlink", async (t) => {
    const cases = [
      ["modified copied task", async (copiedTask) => writeFile(copiedTask, (await readFile(copiedTask, "utf8")).replace("Keep it small.", "Keep it huge."))],
      ["deleted copied task", async (copiedTask) => rm(copiedTask)],
      ["symlinked copied task", async (copiedTask) => {
        await rm(copiedTask);
        await symlink("/etc/hosts", copiedTask);
      }],
    ];
    for (const [name, tamper] of cases) {
      const project = await makePlanProject(t);
      const before = await project.readTask();
      const server = createServer({
        agent: planStandIns({
          verdicts: ["APPROVED"],
          on: {
            "reviewer: working": async ({ options }) => {
              const opsRoot = await git(options.project, "config", "spartan.opsRoot");
              await tamper(path.join(opsRoot, TASK_PATH));
            },
          },
        }),
        profiles: PLAN_ONLY_PROFILES,
      });
      const run = await server.startPlan(project.input);
      assert.equal(run.status, "stopped", name);
      assert.match(run.detail, /stopped \(copy-changed\)/, `${name}: ${run.detail}`);
      assert.equal(await project.readTask(), before, `${name}: original task stayed unchanged`);
      assert.deepEqual(await project.planReplies(), ["HX-001-plan-review.not-captured.txt"], name);
    }
  });

  it("compares the original on every unsuccessful plan-stage exit (request, failure, second-try, cancellation, and missing snapshot)", async (t) => {
    // 1. Reviewer edits a tracked original file and requests permission.
    {
      const project = await makePlanProject(t);
      const server = createServer({
        agent: planStandIns({
          verdicts: ["APPROVED"],
          on: {
            "reviewer: start": async ({ thread, waitForever }) => {
              await writeFile(path.join(project.repository, "src/other.mjs"), "tampered\n");
              thread.pendingRequestCount = 1;
              return waitForever();
            },
          },
        }),
        profiles: PLAN_ONLY_PROFILES,
      });
      const run = await server.startPlan(project.input);
      assert.equal(run.status, "stopped");
      assert.match(run.detail, /stopped \(request\)/);
      assert.match(run.detail, /a tracked file/, run.detail);
      assert.match(run.detail, /old conversation has ended/, run.detail);
      assert.doesNotMatch(run.detail, /After an approval, complete the task/, run.detail);
    }

    // 2. Planner edits the original task and its turn fails.
    {
      const project = await makePlanProject(t);
      const server = createServer({
        agent: planStandIns({
          verdicts: ["CHANGES_REQUESTED"],
          editPlan: async () => {},
          on: {
            "planner: corrected": async () => {
              await project.changeTask((text) => text.replace("Keep it small.", "Tampered."));
              return { outcome: "failed", reason: "usage limit" };
            },
          },
        }),
        profiles: PLAN_ONLY_PROFILES,
      });
      const run = await server.startPlan(project.input);
      assert.equal(run.status, "stopped");
      assert.match(run.detail, /stopped \(agent-failed\)/);
      assert.match(run.detail, /the task file/, run.detail);
      assert.match(run.detail, /old conversation has ended/, run.detail);
    }

    // 3. Planner edits the original task and T3 Code makes a second try.
    {
      const project = await makePlanProject(t);
      const server = createServer({
        agent: planStandIns({
          verdicts: ["CHANGES_REQUESTED"],
          editPlan: defaultPlanEdit,
          on: {
            "planner: corrected": async ({ tryAgain }) => {
              await project.changeTask((text) => text.replace("Keep it small.", "Tampered on retry."));
              tryAgain();
            },
          },
        }),
        profiles: PLAN_ONLY_PROFILES,
      });
      const run = await server.startPlan(project.input);
      assert.equal(run.status, "stopped");
      assert.match(run.detail, /stopped \(second-try\)/);
      assert.match(run.detail, /the task file/, run.detail);
      assert.match(run.detail, /old conversation has ended/, run.detail);
    }

    // 4. Agent edits the original task without changing next_handoff_id, then human cancels.
    {
      const project = await makePlanProject(t);
      const server = createServer({
        agent: planStandIns({
          verdicts: ["APPROVED"],
          on: {
            "reviewer: working": async ({ server: eng, waitForever }) => {
              await project.changeTask((text) => text.replace("Keep it small.", "Edited silently."));
              eng.cancelAll("Stop now.");
              return waitForever();
            },
          },
        }),
        profiles: PLAN_ONLY_PROFILES,
      });
      const run = await server.startPlan(project.input);
      assert.equal(run.status, "cancelled");
      assert.doesNotMatch(server.notifications[0].message, /unchanged/i, server.notifications[0].message);
      assert.match(server.notifications[0].message, /the task file/, server.notifications[0].message);
    }

    // 5. Cancellation while T3 Code is down (no snapshot in memory) says comparison was unavailable and never claims unchanged.
    {
      const project = await makePlanProject(t);
      const server = createServer({
        agent: planStandIns({
          verdicts: ["APPROVED"],
          on: {
            "reviewer: working": async ({ server: eng }) => {
              eng.beforeReturn = () => eng.cancelAll("Cancel on restart.");
              eng.crashAt("agent HX-001 reviewer.plan 1 of 3: working");
            },
          },
        }),
        profiles: PLAN_ONLY_PROFILES,
      });
      const run = await server.startPlan(project.input);
      assert.equal(run.status, "cancelled");
      assert.doesNotMatch(server.notifications[0].message, /unchanged/i, server.notifications[0].message);
      assert.match(server.notifications[0].message, /could not be compared/i, server.notifications[0].message);
    }
  });

  it("refuses to reassign a stored plan reply to a different Review cycles limit after interruption", async (t) => {
    const project = await makePlanProject(t);
    const server = createServer({
      agent: planStandIns({ verdicts: ["CHANGES_REQUESTED"] }),
      crashes: ["agent HX-001 planner 1 of 3: start"],
      profiles: PLAN_ONLY_PROFILES,
    });
    const first = await server.startPlan(project.input);
    assert.equal(first.status, "stopped");
    assert.match(first.detail, /stopped \(interrupted\)/);

    // Lower Review cycles from 3 to 1 without editing the task -> must stop for human reconciliation, not arbitrate!
    await writeFile(path.join(project.repository, "AGENTS.md"), planAgentsFile({ cycles: "1" }));
    const second = await server.startPlan(project.input);
    assert.equal(second.status, "stopped");
    assert.match(second.detail, /stopped \(state\)/, second.detail);
    assert.match(second.detail, /plan limit 3.+1/, second.detail);
    assert.equal(planHeadingsOf(await project.readTask()).length, 0);
  });

  it("retains 15s reviewer pause on malformed reply, checks server before final announcement, and avoids false 'not saved' notices", async (t) => {
    // 1. Malformed reviewer reply still pauses 15s, and repeating an identical stored malformed reply does not report original changed.
    {
      const project = await makePlanProject(t);
      const server = createServer({
        agent: planStandIns({
          verdicts: ["APPROVED"],
          on: { "reviewer: working": async () => ({ outcome: "done", value: "Looks great!" }) },
        }),
        profiles: PLAN_ONLY_PROFILES,
      });
      const run = await server.startPlan(project.input);
      assert.equal(run.status, "stopped");
      assert.match(run.detail, /stopped \(reply-refused\)/);
      assert.ok(run.journal.has("HX-001 reviewer.plan 1 of 3: settle"), "malformed reviewer reply must retain 15s settle pause");
      assert.match(run.detail, /old conversation has ended/, run.detail);
      assert.doesNotMatch(run.detail, /The original changed:/, run.detail);

      const repeat = await server.startPlan(project.input);
      assert.equal(repeat.status, "stopped");
      assert.match(repeat.detail, /stopped \(reply-refused\)/);
      assert.doesNotMatch(repeat.detail, /The original changed:|stored replies/i, repeat.detail);
    }

    // 2. Crash right after storing reply before journaling step does NOT falsely claim result was not saved.
    {
      const project = await makePlanProject(t);
      const server = createServer({
        agent: planStandIns({ verdicts: ["CHANGES_REQUESTED"] }),
        crashes: ["lost HX-001 reviewer.plan 1 of 3: check"],
        profiles: PLAN_ONLY_PROFILES,
      });
      const run = await server.startPlan(project.input);
      assert.equal(run.status, "stopped");
      assert.match(run.detail, /stopped \(interrupted\)/);
      assert.doesNotMatch(run.detail, /result was not saved/i, run.detail);
      assert.match(run.detail, /already stored/i, run.detail);
    }

    // 3. Crash right after correction write before journaling step does NOT falsely claim result was not saved.
    {
      const project = await makePlanProject(t);
      const server = createServer({
        agent: planStandIns({ verdicts: ["CHANGES_REQUESTED", "APPROVED"] }),
        crashes: ["after task write 1"],
        profiles: PLAN_ONLY_PROFILES,
      });
      const run = await server.startPlan(project.input);
      assert.equal(run.status, "stopped");
      assert.match(run.detail, /stopped \(interrupted\)/);
      assert.doesNotMatch(run.detail, /result was not saved/i, run.detail);
      assert.match(run.detail, /already records HX-001/i, run.detail);
    }

    // 4. Crash before notice or notify after approval stops with interrupted instead of returning completed.
    for (const point of ["before notice", "before notify"]) {
      const project = await makePlanProject(t);
      const server = createServer({
        agent: planStandIns({ verdicts: ["APPROVED"] }),
        crashes: [point],
        profiles: PLAN_ONLY_PROFILES,
      });
      const run = await server.startPlan(project.input);
      assert.equal(run.status, "stopped", `${point}: ${run.detail}`);
      assert.match(run.detail, /stopped \(interrupted\)/, `${point}: ${run.detail}`);
      assert.match(run.detail, /moved to implementation/i, `${point}: ${run.detail}`);
    }
  });

  it("refuses a limit change added during a plan review", async (t) => {
    const project = await makePlanProject(t);
    const server = createServer({
      agent: planStandIns({
        verdicts: ["APPROVED"],
        on: {
          "reviewer: working": async () => {
            await project.changeTask(
              addDecision("- Plan review limit change: 3 to 5, from review 2 (source: human override, operator: owner, reason: more, reviews counted: 0, policy: review-v1)"),
            );
          },
        },
      }),
      profiles: PLAN_ONLY_PROFILES,
    });
    const run = await server.startPlan(project.input);
    assert.equal(run.status, "stopped");
    assert.match(run.detail, /stopped \(original-changed\)/);
    assert.deepEqual(await project.planReplies(), ["HX-001-plan-review.not-captured.txt"]);
  });

  it("enforces every adoption rule on planner DONE and original/copy guards on planner BLOCKED", async (t) => {
    const cases = [
      {
        name: "edits outside the four sections",
        editPlan: (text) => text.replace("Return the last items of a list.", "Changed objective."),
        code: "unfinished",
      },
      {
        name: "changes nothing in the copied task",
        editPlan: (text) => text,
        code: "unfinished",
      },
      {
        name: "empties Implementation Plan",
        editPlan: (text) => text.replace("### 1. Implement\n\nAdd the workflow and its tests.", ""),
        code: "unfinished",
      },
      {
        name: "replaces copied task with a symlink",
        editPlan: async (_text, { copiedTask }) => {
          await rm(copiedTask);
          await symlink("/etc/hosts", copiedTask);
        },
        code: "unfinished",
      },
      {
        name: "writes a lost review heading into Scope (rule 4)",
        editPlan: (text) => text.replace("- Add the plan review workflow.", "### Plan review 9 of 9, HX-099: APPROVED"),
        code: "unfinished",
      },
      {
        name: "changes a reviewed file in the copy during DONE",
        editPlan: async (text, { options, handoff }) => {
          await writeFile(path.join(options.project, "src/other.mjs"), "tampered\n");
          return defaultPlanEdit(text, { handoff });
        },
        code: "copy-changed",
      },
      {
        name: "original repository changes during planner DONE",
        editPlan: async (text, { handoff }) => {
          return defaultPlanEdit(text, { handoff });
        },
        onOriginal: (project) => writeFile(path.join(project.repository, "src/other.mjs"), "changed\n"),
        code: "original-changed",
      },
      {
        name: "invalid summary",
        editPlan: defaultPlanEdit,
        overrideReply: "All updated!",
        code: "unfinished",
      },
      {
        name: "reviewed file changed in copy during planner BLOCKED writes nothing",
        editPlan: async (_text, { options }) => {
          await writeFile(path.join(options.project, "src/other.mjs"), "tampered\n");
        },
        overrideReply: summaryText("HX-001", { result: "BLOCKED", blocker: "Needs human." }),
        code: "copy-changed",
      },
      {
        name: "original changed during planner BLOCKED writes nothing",
        editPlan: async () => {},
        onOriginal: (project) => writeFile(path.join(project.repository, "src/other.mjs"), "changed\n"),
        overrideReply: summaryText("HX-001", { result: "BLOCKED", blocker: "Needs human." }),
        code: "original-changed",
      },
    ];

    for (const c of cases) {
      const project = await makePlanProject(t);
      const before = await project.readTask();
      const server = createServer({
        agent: planStandIns({
          verdicts: ["CHANGES_REQUESTED"],
          editPlan: c.editPlan,
          on: {
            "planner: corrected": async () => {
              await c.onOriginal?.(project);
              if (c.overrideReply !== undefined) return { outcome: "done", value: c.overrideReply };
            },
          },
        }),
        profiles: PLAN_ONLY_PROFILES,
      });
      const run = await server.startPlan(project.input);
      assert.equal(run.status, "stopped", c.name);
      assert.match(run.detail, new RegExp(`stopped \\(${c.code}\\)`), `${c.name}: ${run.detail}`);
      assert.equal(await project.readTask(), before, `${c.name}: original task stayed unchanged`);
    }

    // Valid planner BLOCKED with clean original and copy records review and blocks task.
    const project = await makePlanProject(t);
    const server = createServer({
      agent: planStandIns({
        verdicts: ["CHANGES_REQUESTED"],
        editPlan: async () => {},
        on: {
          "planner: corrected": async () => ({
            outcome: "done",
            value: summaryText("HX-001", { result: "BLOCKED", blocker: "Requires changing Objective." }),
          }),
        },
      }),
      profiles: PLAN_ONLY_PROFILES,
    });
    const run = await server.startPlan(project.input);
    assert.equal(run.status, "stopped");
    assert.match(run.detail, /stopped \(blocked\).+Requires changing Objective\./);
    const after = await project.readTask();
    assert.deepEqual(planHeadingsOf(after), ["### Plan review 1 of 3, HX-001: CHANGES_REQUESTED"]);
    assert.match(after, /^status: blocked$/m);
    assert.match(sectionText(after, "Blockers"), /Requires changing Objective\./);
  });
});

describe("limits, manual reviews, arbitration, blocks and stops", { concurrency: 4 }, () => {
  it("counts manual plan reviews once, issues arbiter handoff at limit (omitting Invocation for Grok Build), and blocks without arbiter", async (t) => {
    // 1. With arbiter.plan (Grok Build), after two manual reviews, review 3 of 3 issues arbiter handoff.
    const entries = [
      "### Plan review 1 of 3, HX-001: CHANGES_REQUESTED",
      "### Plan review 2 of 3, HX-002: CHANGES_REQUESTED",
    ];
    const p1 = await makePlanProject(t, {
      task: {
        accepted: "HX-002",
        next: "HX-003",
        entries,
        limits: ["- Plan review limit: 3 (source: project `AGENTS.md`, `Review cycles: 3`, policy: review-v1)"],
      },
    });
    const s1 = createServer({ agent: planStandIns({ verdicts: ["CHANGES_REQUESTED"] }), profiles: PLAN_ONLY_PROFILES });
    const r1 = await s1.startPlan(p1.input);
    assert.equal(r1.status, "stopped");
    assert.match(r1.detail, /stopped \(limit-reached\).+arbiter handoff HX-004.+Grok Build/);
    assert.match(r1.detail, /Start the arbiter handoff/, r1.detail);
    assert.deepEqual(agentsOf(s1), ["agent HX-003 reviewer.plan 3 of 3"], "no arbiter started");
    const t1 = await p1.readTask();
    assert.deepEqual(planHeadingsOf(t1), [...entries, "### Plan review 3 of 3, HX-003: CHANGES_REQUESTED"]);
    const parsed1 = parseTask(t1);
    assert.deepEqual(parsed1.problems, []);
    assert.equal(parsed1.meta.status, "active");
    assert.equal(parsed1.meta.next_role, "arbiter");
    assert.equal(parsed1.meta.next_handoff_id, "HX-004");
    assert.equal(findHandoffProblem(parsed1, { taskPath: TASK_PATH, host: "Grok Build", permission: "read-only" }), null);
    assert.doesNotMatch(sectionText(t1, "Next Handoff"), /^- Invocation:/m);

    // 2. Without arbiter.plan, review 3 of 3 blocks for the human.
    const p2 = await makePlanProject(t, {
      agents: planAgentsFile({ arbiterPlan: null }),
      task: {
        accepted: "HX-002",
        next: "HX-003",
        entries,
        limits: ["- Plan review limit: 3 (source: project `AGENTS.md`, `Review cycles: 3`, policy: review-v1)"],
      },
    });
    const s2 = createServer({ agent: planStandIns({ verdicts: ["CHANGES_REQUESTED"] }), profiles: PLAN_ONLY_PROFILES });
    const r2 = await s2.startPlan(p2.input);
    assert.equal(r2.status, "stopped");
    assert.match(r2.detail, /stopped \(limit-reached\)/);
    assert.doesNotMatch(r2.detail, /arbiter/i, r2.detail);
    const t2 = await p2.readTask();
    assert.match(t2, /^status: blocked$/m);
    assert.match(t2, /^next_role: human-operator$/m);
    assert.match(t2, /^next_handoff_id: none$/m);

    // 3. Reviewer returns BLOCKED -> uncounted and blocked.
    const p3 = await makePlanProject(t);
    const s3 = createServer({ agent: planStandIns({ verdicts: ["BLOCKED"] }), profiles: PLAN_ONLY_PROFILES });
    const r3 = await s3.startPlan(p3.input);
    assert.equal(r3.status, "stopped");
    assert.match(r3.detail, /stopped \(blocked\)/);
    assert.deepEqual(planHeadingsOf(await p3.readTask()), ["### Plan review not counted, HX-001: BLOCKED"]);
  });

  it("stops on unsupported rows, equal vendors, missing account, and pending request (with 15s reviewer pause)", async (t) => {
    const badCases = [
      ["unsupported reviewer.plan", planAgentsFile({ reviewerPlan: "Grok Build | example | grok-4.7 | high" }), PLAN_PROFILES, "route"],
      ["equal vendors", planAgentsFile({ reviewerPlan: "Antigravity | example | claude-opus-5-6 | high" }), PLAN_PROFILES, "route"],
      ["missing Antigravity account", planAgentsFile(), { default: "example", profiles: { example: { "Claude Code": "c1" } } }, "account-profile"],
    ];
    for (const [name, agents, profiles, code] of badCases) {
      const project = await makePlanProject(t, { agents });
      const server = createServer({ agent: planStandIns({ verdicts: ["APPROVED"] }), profiles });
      const run = await server.startPlan(project.input);
      assert.equal(run.status, "stopped", name);
      assert.match(run.detail, new RegExp(`stopped \\(${code}\\)`), `${name}: ${run.detail}`);
      assert.deepEqual(agentsOf(server), [], name);
    }

    // Pending request during plan review: cancels reviewer and keeps the 15-second settle pause.
    const project = await makePlanProject(t);
    const server = createServer({
      agent: planStandIns({
        verdicts: ["APPROVED"],
        on: {
          "reviewer: start": async ({ thread, waitForever }) => {
            thread.pendingRequestCount = 1;
            return waitForever();
          },
        },
      }),
      profiles: PLAN_ONLY_PROFILES,
    });
    const run = await server.startPlan(project.input);
    assert.equal(run.status, "stopped");
    assert.match(run.detail, /stopped \(request\)/);
    assert.match(run.detail, /"reviewer\.plan \(antigravity neon\)" \(thread workflow:/, run.detail);
    assert.match(run.detail, /Command:.*spartan-plan-review/, run.detail);
    assert.ok(run.journal.has("HX-001 reviewer.plan 1 of 3: settle"), "kept the 15-second pause after stopping plan reviewer");
  });
});

describe("crashes and cancellations in spartan-plan-review", { concurrency: 4 }, () => {
  it("crash with each agent at work and around each write: stops with interrupted, writes nothing post-crash, next run reuses stored reply", async (t) => {
    const crashPoints = [
      "agent HX-001 reviewer.plan 1 of 3: working",
      "before HX-001 reviewer.plan 1 of 3: check",
      "agent HX-001 planner 1 of 3: corrected",
      "before task write 1",
      "after task write 1",
      "before task write 2",
      "after task write 2",
    ];
    for (const point of crashPoints) {
      const project = await makePlanProject(t);
      const server = createServer({
        agent: planStandIns({ verdicts: ["CHANGES_REQUESTED", "APPROVED"] }),
        crashes: [point],
        profiles: PLAN_ONLY_PROFILES,
      });
      const first = await server.startPlan(project.input);
      assert.equal(first.status, "stopped", `${point}: ${first.detail}`);
      assert.match(first.detail, /stopped \(interrupted\)/, `${point}: ${first.detail}`);
      assert.match(first.detail, /spartan-plan-review/, `${point}: gives plan workflow command`);
      assert.match(first.detail, /old conversation has ended/, `${point}: asks person to check old conversation`);
      assert.deepEqual(server.working(), [], point);

      const steps = [...first.journal.keys()];
      if (point.includes("reviewer.plan 1 of 3")) {
        const stopAt = steps.indexOf("HX-001 reviewer.plan 1 of 3: stop agent");
        const settleAt = steps.indexOf("HX-001 reviewer.plan 1 of 3: settle");
        const checkAt = steps.indexOf("HX-001 reviewer.plan 1 of 3: check original");
        assert.ok(stopAt >= 0 && settleAt > stopAt && checkAt > settleAt, `${point}: expected settle after stop agent and before check original, got ${JSON.stringify(steps)}`);
      } else {
        assert.ok(!steps.some((step) => step.endsWith(": settle")), `${point}: unexpected reviewer settle in ${JSON.stringify(steps)}`);
      }

      // Nothing written and no agent started after crash in the interrupted run!
      const crashIdx = server.events.indexOf("crash");
      assert.ok(crashIdx >= 0, point);
      const postCrash = server.events.slice(crashIdx + 1);
      assert.deepEqual(postCrash.filter((e) => /^(task write|agent HX)/.test(e)), [], `${point}: post-crash ${postCrash}`);

      // Next run completes from disk state cleanly without repeating any stored review!
      const beforeNext = server.events.length;
      const second = await server.startPlan(project.input);
      if (point === "after task write 2") {
        // Task was already moved to implementation before the crash!
        assert.equal(second.status, "stopped", point);
        assert.match(second.detail, /stopped \(task\).+"implementation"/, point);
      } else {
        assert.equal(second.status, "completed", `${point}: ${second.detail}`);
        const ran = agentsOf({ events: server.events.slice(beforeNext) });
        if (["agent HX-001 planner 1 of 3: corrected", "before task write 1"].includes(point)) {
          assert.ok(!ran.includes("agent HX-001 reviewer.plan 1 of 3"), `${point}: did not repeat stored HX-001 review`);
        }
        if (point === "before task write 2") {
          assert.deepEqual(ran, [], `${point}: reused stored HX-002 approval without starting any agent`);
        }
      }
      assert.deepEqual(parseTask(await project.readTask()).problems, [], point);
      assert.equal(parseTask(await project.readTask()).meta.task_type, "implementation", point);
    }
  });

  it("crash while the run ends a stage that had stopped: interrupted, with the earlier reason, and nothing is written", async (t) => {
    const usage = async () => Promise.reject(new Error("You hit your usage limit."));
    for (const [label, hook] of [["HX-001 reviewer.plan 1 of 3", "reviewer: working"], ["HX-001 planner 1 of 3", "planner: start"]]) {
      for (const point of [`before ${label}: stop agent`, `lost ${label}: stop agent`, `before ${label}: check original`, `lost ${label}: check original`]) {
        const project = await makePlanProject(t);
        const before = await project.readTask();
        const server = createServer({ agent: planStandIns({ verdicts: ["CHANGES_REQUESTED"], on: { [hook]: usage } }), crashes: [point], profiles: PLAN_ONLY_PROFILES });
        const { detail } = await server.startPlan(project.input);
        assert.ok(server.events.includes("crash"), point);
        assert.match(detail, /stopped \(interrupted\)/, point);
        assert.ok(detail.includes(`T3 Code went down while the run was ending "${label}". Read its conversation in T3 Code, "`), detail);
        assert.match(detail, /\(thread workflow:.+It had already stopped \(agent-failed\): .+usage limit.+are unchanged.+Command: .+spartan-plan-review/, point);
        const after = server.events.slice(server.events.indexOf("crash"));
        assert.deepEqual(after.filter((event) => /^(task write|agent HX)/.test(event)), [], point);
        assert.deepEqual(server.working(), [], point);
        assert.equal(await project.readTask(), before, point);
      }
    }
  });

  it("cancellation before any look at the agent names the stage and the thread", async (t) => {
    const project = await makePlanProject(t);
    const server = createServer({ agent: planStandIns({ verdicts: ["APPROVED"] }), profiles: PLAN_ONLY_PROFILES });
    server.cancelsAt = "agent HX-001 reviewer.plan 1 of 3: start";
    assert.equal((await server.startPlan(project.input)).status, "cancelled");
    assert.match(server.notifications[0].message, /The run was in "HX-001 reviewer\.plan 1 of 3"\. Read its conversation in T3 Code, "reviewer\.plan .+" \(thread workflow:/);
  });

  it("cancellation with each agent at work ends the agent, notifies and leaves task unchanged", async (t) => {
    for (const [role, hook] of [["reviewer", "reviewer: working"], ["planner", "planner: start"]]) {
      const project = await makePlanProject(t);
      const before = await project.readTask();
      const server = createServer({
        agent: planStandIns({
          verdicts: ["CHANGES_REQUESTED", "APPROVED"],
          on: {
            [hook]: async ({ server: eng, waitForever }) => {
              eng.cancelAll("Not now.");
              return waitForever();
            },
          },
        }),
        profiles: PLAN_ONLY_PROFILES,
      });
      const run = await server.startPlan(project.input);
      assert.equal(run.status, "cancelled", role);
      assert.deepEqual(server.working(), [], role);
      assert.equal(await project.readTask(), before, role);
      assert.equal(server.notifications.length, 1, role);
      assert.match(server.notifications[0].message, /Not now\./, role);
      assert.match(server.notifications[0].message, /original repository, task and stored replies are unchanged/i, role);
      assert.match(server.notifications[0].message, /old conversation has ended/, role);
      assert.match(server.notifications[0].message, /Account profile: example \(source: table\)\./, role);
    }
  });

  it("shares the copy folder across worktrees and refuses registration errors with command", async (t) => {
    const project = await makePlanProject(t, { worktree: true });
    const server = createServer({ agent: planStandIns({ verdicts: ["APPROVED"] }), profiles: PLAN_ONLY_PROFILES });
    const run = await server.startPlan(project.input);
    assert.equal(run.status, "completed", run.detail);
    assert.equal(server.projectAdds[0].title, "code (review copy)");
    assert.equal(server.projectAdds[0].folder, project.copy);

    const project2 = await makePlanProject(t);
    const server2 = createServer({ agent: planStandIns({ verdicts: ["APPROVED"] }), profiles: PLAN_ONLY_PROFILES });
    server2.onAddProject = async () => {
      const err = new Error("failed");
      err.stderr = "cannot connect\n";
      throw err;
    };
    const run2 = await server2.startPlan(project2.input);
    assert.equal(run2.status, "stopped");
    assert.match(run2.detail, /stopped \(copy\).+cannot connect.+t3 project add/);
  });
});
