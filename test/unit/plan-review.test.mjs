// Unit tests for plan-phase routing, decision table, adoption rules, task editing and briefs.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { checkPhaseRoutes, PLAN_PAIRS } from "../../src/hosts.mjs";
import { planCorrectionBrief, reviewerBrief } from "../../src/prompts.mjs";
import { decidePlan, readProject } from "../../src/rules.mjs";
import { findHandoffProblem, parseTask, sectionText } from "../../src/task-file.mjs";
import { hashOf } from "../../src/task-store.mjs";
import { checkPlanEdits, recordPlanApproval, recordPlanArbitration, recordPlanBlock, recordPlanCorrection } from "../../src/task-text.mjs";
import { PLAN_FREEZE, planAgentsFile, planLimitChange, planTaskText } from "../support/plan.mjs";
import { replyText, TASK_PATH } from "../support/project.mjs";

const project = readProject(planAgentsFile(), "plan");
const planReply = (handoff, verdict, taskText, { limit = 3, ...extra } = {}) => ({
  handoff,
  taskHash: hashOf(taskText).slice(0, 12),
  limit,
  text: replyText(handoff, verdict, { execution: "Antigravity, gemini-4-neon, high, Google", ...extra }),
});

describe("plan phase routing and vendor independence", () => {
  it("accepts Antigravity (Gemini) reviewing Claude Code with optional arbiter.plan", () => {
    assert.deepEqual(PLAN_PAIRS.map((pair) => [pair["reviewer.plan"], pair.planner]), [["Antigravity", "Claude Code"], ["Codex", "Claude Code"]]);
    assert.equal(readProject(planAgentsFile({ reviewerPlan: "Codex | example | gpt-6.3-astra | high" }), "plan").reviewer.vendor, "OpenAI");
    assert.equal(project.stop, undefined);
    assert.equal(project.reviewer.vendor, "Google");
    assert.equal(project.planner.vendor, "Anthropic");
    assert.equal(project.arbiter.host, "Grok Build");
    assert.equal(project.implementer.host, "Antigravity");

    const noArbiter = readProject(planAgentsFile({ arbiterPlan: null }), "plan");
    assert.equal(noArbiter.stop, undefined);
    assert.equal(noArbiter.arbiter, null);

    // Non-enabled implementer host is allowed in plan phase (only planner + reviewer.plan are checked against PLAN_PAIRS).
    const grokImpl = readProject(planAgentsFile({ implementer: "Grok Build | example | grok-4.7 | high" }), "plan");
    assert.equal(grokImpl.stop, undefined);
    assert.equal(grokImpl.implementer.host, "Grok Build");
  });

  it("refuses unsupported hosts, unresolved Antigravity vendor, same-vendor pairs, and missing rows, naming the row", () => {
    for (const host of ["Claude Code", "Grok Build", "Cursor"]) {
      const res = readProject(planAgentsFile({ reviewerPlan: `${host} | example | model-x | high` }), "plan");
      assert.equal(res.stop?.code, "route", host);
      assert.match(res.stop.reason, /"reviewer\.plan"/);
      assert.ok(res.stop.reason.includes(host));
    }
    for (const host of ["Codex", "Antigravity", "Grok Build", "Cursor"]) {
      const res = readProject(planAgentsFile({ planner: `${host} | example | gemini-4-neon | high` }), "plan");
      assert.equal(res.stop?.code, "route", host);
      assert.match(res.stop.reason, /"planner"/);
      assert.ok(res.stop.reason.includes(host));
    }
    const unresolved = readProject(planAgentsFile({ reviewerPlan: "Antigravity | example | gpt-6.3-astra | high" }), "plan");
    assert.equal(unresolved.stop?.code, "route");
    assert.match(unresolved.stop.reason, /"reviewer\.plan".+vendor cannot be resolved.+Gemini \(gemini-\*\)/);
    assert.doesNotMatch(unresolved.stop.reason, /Claude|claude-\*/);

    const sameVendor = readProject(planAgentsFile({ reviewerPlan: "Antigravity | example | claude-opus-5-6 | high" }), "plan");
    assert.equal(sameVendor.stop?.code, "route");
    assert.match(sameVendor.stop.reason, /"reviewer\.plan".+"planner".+share vendor Anthropic/);

    const missingImpl = readProject(planAgentsFile({ implementer: null }), "plan");
    assert.equal(missingImpl.stop?.code, "route");
    assert.match(missingImpl.stop.reason, /"implementer"/);

    const direct = checkPhaseRoutes("plan", {
      reviewer: { host: "Antigravity", model: "claude-opus-5-6" },
      producer: { host: "Claude Code", model: "claude-opus-5-6" },
    });
    assert.equal(direct.ok, false);
    assert.match(direct.reason, /same-vendor plan review/);
  });
});

describe("decidePlan table, limits and arbitration guards", () => {
  const ask = (taskOpts = {}, { replies = [], proj = project, confirmed = null, start = null, text = planTaskText(taskOpts) } = {}) =>
    decidePlan({ text, taskPath: TASK_PATH, replies, project: proj, confirmedLimit: confirmed, startLimits: start });

  it("handles every row of the decision table", () => {
    const text = planTaskText();
    // 1. No reply, fits -> review
    assert.equal(ask({}, { text }).action, "review");
    // 2. No reply, does not fit -> limit-reached
    const full = planTaskText({
      accepted: "HX-001",
      next: "HX-002",
      entries: ["### Plan review 1 of 1, HX-001: CHANGES_REQUESTED"],
      limits: [PLAN_FREEZE.replaceAll("3", "1")],
    });
    assert.equal(ask({}, { text: full }).stop?.code, "limit-reached");
    // 3. Stored reply for another task text -> task-changed
    assert.equal(ask({}, { text, replies: [planReply("HX-001", "APPROVED", `${text}\nchanged`)] }).stop?.code, "task-changed");
    // 4. Stored APPROVED -> approve
    assert.equal(ask({}, { text, replies: [planReply("HX-001", "APPROVED", text)] }).action, "approve");
    // 5. Stored CHANGES_REQUESTED below limit -> correct
    assert.equal(ask({}, { text, replies: [planReply("HX-001", "CHANGES_REQUESTED", text)] }).action, "correct");
    // 6. Stored CHANGES_REQUESTED at limit with arbiter.plan -> arbitrate; without -> limit
    const atLimit = planTaskText({
      accepted: "HX-002",
      next: "HX-003",
      entries: ["### Plan review 1 of 3, HX-001: CHANGES_REQUESTED", "### Plan review 2 of 3, HX-002: CHANGES_REQUESTED"],
      limits: [PLAN_FREEZE],
    });
    assert.equal(ask({}, { text: atLimit, replies: [planReply("HX-003", "CHANGES_REQUESTED", atLimit)] }).action, "arbitrate");
    const noArbiter = readProject(planAgentsFile({ arbiterPlan: null }), "plan");
    assert.equal(ask({}, { text: atLimit, proj: noArbiter, replies: [planReply("HX-003", "CHANGES_REQUESTED", atLimit)] }).action, "limit");
    // 7. Stored BLOCKED -> block
    const blk = ask({}, { text, replies: [planReply("HX-001", "BLOCKED", text)] });
    assert.equal(blk.action, "block");
    assert.equal(blk.heading, "### Plan review not counted, HX-001: BLOCKED");
  });

  it("does not arbitrate when a lower or manual limit starts at the next review", () => {
    // Review 2 of 5 requested changes, and a human lowered the limit to 2 from review 3.
    const lowered = planTaskText({
      accepted: "HX-001",
      next: "HX-002",
      entries: ["### Plan review 1 of 5, HX-001: CHANGES_REQUESTED"],
      limits: [PLAN_FREEZE.replaceAll("3", "5"), planLimitChange(5, 2, 3, 1)],
    });
    const resLower = ask({}, { text: lowered, confirmed: 2, replies: [planReply("HX-002", "CHANGES_REQUESTED", lowered, { limit: 5 })] });
    assert.equal(resLower.action, "limit");

    // Review 3 of 3 requested changes, and a human switched to manual from review 4.
    const manual = planTaskText({
      accepted: "HX-002",
      next: "HX-003",
      entries: ["### Plan review 1 of 3, HX-001: CHANGES_REQUESTED", "### Plan review 2 of 3, HX-002: CHANGES_REQUESTED"],
      limits: [PLAN_FREEZE, planLimitChange(3, "manual", 4, 2)],
    });
    const resManual = ask({}, { text: manual, confirmed: "manual", replies: [planReply("HX-003", "CHANGES_REQUESTED", manual)] });
    assert.equal(resManual.action, "limit");
  });

  it("rejects a stored plan reply whose effective limit disagrees with the current limit", () => {
    const text = planTaskText();
    const storedLimit3 = { ...planReply("HX-001", "CHANGES_REQUESTED", text), limit: 3 };
    const cycles1 = readProject(planAgentsFile({ cycles: "1" }), "plan");
    const res = ask({}, { text, proj: cycles1, replies: [storedLimit3] });
    assert.equal(res.stop?.code, "state");
    assert.match(res.stop.reason, /plan limit 3.+current limit.+1/);

    const storedLimit1 = { ...planReply("HX-001", "CHANGES_REQUESTED", text), limit: 1 };
    const resReverse = ask({}, { text, proj: project, replies: [storedLimit1] });
    assert.equal(resReverse.stop?.code, "state");
    assert.match(resReverse.stop.reason, /plan limit 1.+current limit.+3/);
  });

  it("requires phase: planning and states review phase in briefs", () => {
    assert.equal(ask({ phase: "implementing" }).stop?.code, "task");
    assert.equal(ask({ phase: "reviewing" }).stop?.code, "task");

    const revBrief = reviewerBrief({
      decision: { handoff: "HX-001", number: 1, limit: 3, role: "reviewer" },
      project,
      text: planTaskText(),
      taskNumber: "0002",
      taskPath: TASK_PATH,
    });
    assert.match(revBrief, /^Review phase: plan$/m);

    const corrBrief = planCorrectionBrief({
      decision: { handoff: "HX-001", number: 1, limit: 3 },
      taskNumber: "0002",
      copiedTask: "/copy/.spartan-ops/spartan/tasks/0002-last-items.md",
      reply: "Fix it.\n\nSPARTAN-HANDOFF: HX-001\nSPARTAN-EXECUTION: Antigravity, gemini-4-neon, high, Google\nSPARTAN-VERDICT: CHANGES_REQUESTED\n",
    });
    assert.match(corrBrief, /^Review phase: plan$/m);
  });

  it("enforces entry guards and phase-scoped limit confirmation", () => {
    assert.equal(ask({ status: "blocked" }).stop?.code, "task");
    assert.equal(ask({ type: "implementation" }).stop?.code, "task");
    assert.equal(ask({ next: "none", accepted: "HX-001" }).stop?.code, "handoff");
    assert.equal(ask({ role: "planner" }).stop?.code, "handoff");
    // A plan that went back to planning after its approval is reviewed again, as the next number under the limit.
    const approved = ["### Plan review 1 of 3, HX-001: APPROVED"];
    const again = ask({ accepted: "HX-001", next: "HX-002", entries: approved, limits: [PLAN_FREEZE] });
    assert.deepEqual([again.action, again.handoff, again.number, again.limit], ["review", "HX-002", 2, 3]);
    assert.equal(ask({ accepted: "HX-001", next: "HX-002", entries: approved.map((one) => one.replace("of 3", "of 1")), limits: [PLAN_FREEZE.replaceAll("3", "1")] }).stop?.code, "limit-reached");
    assert.equal(ask({ accepted: "HX-001", next: "HX-001", entries: approved }).stop?.code, "state");
    assert.equal(ask({ accepted: "HX-001", next: "HX-002", entries: ["### Plan arbitration, HX-001: APPROVED"] }).stop?.code, "state");
    assert.equal(ask({ accepted: "HX-001", next: "HX-002", entries: ["### Implementation review 1 of 3, HX-001: CHANGES_REQUESTED"] }).stop?.code, "state");

    // Plan limit change needs confirmedLimit; implementation limit change does NOT block plan review.
    const planChanged = planTaskText({ limits: [PLAN_FREEZE, planLimitChange(3, 5, 2, 0)] });
    assert.equal(ask({}, { text: planChanged }).stop?.code, "confirmation");
    assert.equal(ask({}, { text: planChanged, confirmed: 5 }).action, "review");

    const implChanged = planTaskText({ limits: ["- Implementation review limit change: 3 to 5, from review 2 (source: human override, operator: owner, reason: test, reviews counted: 0, policy: review-v1)"] });
    assert.equal(ask({}, { text: implChanged }).action, "review");
  });
});

describe("checkPlanEdits and task writers", () => {
  const base = planTaskText();

  it("accepts changes restricted to the four allowed sections and rejects any other difference", () => {
    const edited = base
      .replace("- Add the plan review workflow.", "- Add the plan review workflow and shared runner.")
      .replace("- Automatic arbitration.", "- Automatic arbitration and live pilot.")
      .replace("- [ ] A2. Tests pass.", "- [ ] A2. Unit and integration tests pass.")
      .replace("Add the workflow and its tests.", "Add the workflow, shared runner and tests.");
    const ok = checkPlanEdits(base, edited);
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.changed, ["Scope", "Out of Scope", "Acceptance Criteria", "Implementation Plan"]);

    // Rejects no change, empty Acceptance Criteria / Implementation Plan, edits outside the 4 sections, added/removed headings.
    assert.equal(checkPlanEdits(base, base).ok, false);
    assert.equal(checkPlanEdits(base, base.replace("- [ ] A1. Plan review completes.\n- [ ] A2. Tests pass.", "")).ok, false);
    assert.equal(checkPlanEdits(base, base.replace("### 1. Implement\n\nAdd the workflow and its tests.", "")).ok, false);
    assert.equal(checkPlanEdits(base, edited.replace("Return the last items of a list.", "Changed objective.")).ok, false);
    assert.equal(checkPlanEdits(base, edited.replace("Keep it small.", "Changed decision.")).ok, false);
    assert.equal(checkPlanEdits(base, edited.replace("id: plan-demo", "id: hijacked")).ok, false);
    assert.equal(checkPlanEdits(base, edited.replace("Add the workflow", "## Extra Section\n\nAdd the workflow")).ok, false);
    assert.equal(checkPlanEdits(base, edited.replace("## Out of Scope\n\n- Automatic arbitration and live pilot.\n\n", "")).ok, false);

    // Task without Out of Scope allows editing Scope, rejects adding Out of Scope.
    const noOos = planTaskText({ outOfScope: null });
    assert.equal(checkPlanEdits(noOos, noOos.replace("Add the plan review workflow.", "Add it.")).ok, true);
    assert.equal(checkPlanEdits(noOos, noOos.replace("## Acceptance Criteria", "## Out of Scope\n\n- Added.\n\n## Acceptance Criteria")).ok, false);
  });

  it("emits valid envelopes for hosts outside HOSTS (omitting - Invocation:) and for enabled hosts", () => {
    const atLimit = planTaskText({
      accepted: "HX-002",
      next: "HX-003",
      entries: ["### Plan review 1 of 3, HX-001: CHANGES_REQUESTED", "### Plan review 2 of 3, HX-002: CHANGES_REQUESTED"],
      limits: [PLAN_FREEZE],
    });
    const rep = planReply("HX-003", "CHANGES_REQUESTED", atLimit);
    const decision = decidePlan({ text: atLimit, taskPath: TASK_PATH, replies: [rep], project });
    assert.equal(decision.action, "arbitrate");
    const afterArb = recordPlanArbitration(atLimit, { decision, reply: rep.text, project, taskPath: TASK_PATH, today: "2026-12-30" });
    const parsedArb = parseTask(afterArb);
    assert.deepEqual(parsedArb.problems, []);
    assert.equal(findHandoffProblem(parsedArb, { taskPath: TASK_PATH, host: "Grok Build", permission: "read-only" }), null);
    assert.doesNotMatch(sectionText(afterArb, "Next Handoff"), /^- Invocation:/m);
    assert.match(sectionText(afterArb, "Next Handoff"), /Act as arbiter\. The review that reached this phase's effective review limit returned CHANGES_REQUESTED\./);

    // Approval with Antigravity implementer includes prose invocation; with Grok Build omits Invocation.
    const appRep = planReply("HX-001", "APPROVED", base);
    const appDec = decidePlan({ text: base, taskPath: TASK_PATH, replies: [appRep], project });
    const afterApp = recordPlanApproval(base, { decision: appDec, reply: appRep.text, project, taskPath: TASK_PATH, today: "2026-12-30" });
    const parsedApp = parseTask(afterApp);
    assert.deepEqual(parsedApp.problems, []);
    assert.equal(parsedApp.meta.task_type, "implementation");
    assert.equal(parsedApp.meta.phase, "implementing");
    assert.equal(parsedApp.meta.next_role, "implementer");
    assert.equal(findHandoffProblem(parsedApp, { taskPath: TASK_PATH, host: "Antigravity", permission: "writable" }), null);
    assert.match(sectionText(afterApp, "Next Handoff"), /^- Invocation: Name the spartan skill and use the prompt below\.$/m);

    const grokProject = readProject(planAgentsFile({ implementer: "Grok Build | example | grok-4.7 | high" }), "plan");
    const afterGrok = recordPlanApproval(base, { decision: appDec, reply: appRep.text, project: grokProject, taskPath: TASK_PATH, today: "2026-12-30" });
    assert.deepEqual(parseTask(afterGrok).problems, []);
    assert.doesNotMatch(sectionText(afterGrok, "Next Handoff"), /^- Invocation:/m);
  });

  it("writes plan correction and planner block cleanly, and builds planCorrectionBrief without skill tokens", () => {
    const rep = planReply("HX-001", "CHANGES_REQUESTED", base);
    const decision = decidePlan({ text: base, taskPath: TASK_PATH, replies: [rep], project });
    const edited = base.replace("- Add the plan review workflow.", "- Add `spartan-plan-review`.");
    const afterCorr = recordPlanCorrection(edited, {
      decision,
      reply: rep.text,
      summary: { work: "- Tightened scope.", evidence: "- Verified against codebase." },
      project,
      taskPath: TASK_PATH,
      today: "2026-12-30",
    });
    const parsed = parseTask(afterCorr);
    assert.deepEqual(parsed.problems, []);
    assert.equal(parsed.meta.handoff_id, "HX-001");
    assert.equal(parsed.meta.next_handoff_id, "HX-002");
    assert.equal(parsed.meta.next_role, "reviewer");
    assert.equal(findHandoffProblem(parsed, { taskPath: TASK_PATH, host: "Antigravity", permission: "read-only" }), null);
    assert.match(sectionText(afterCorr, "Next Handoff"), /Since the previous review, the plan was corrected to resolve the findings of HX-001\./);

    const afterBlk = recordPlanBlock(base, {
      decision,
      reply: rep.text,
      project,
      today: "2026-12-30",
      kind: "planner",
      summary: { work: "- Checked constraints.", evidence: "- Requires objective change.", blocker: "Objective must change." },
    });
    assert.deepEqual(parseTask(afterBlk).problems, []);
    assert.match(sectionText(afterBlk, "Blockers"), /Objective must change\./);

    const brief = planCorrectionBrief({ decision, taskNumber: "0002", copiedTask: "/copy/.spartan-ops/spartan/tasks/0002-last-items.md", reply: rep.text });
    assert.match(brief, /## Scope[\s\S]*## Out of Scope[\s\S]*## Acceptance Criteria[\s\S]*## Implementation Plan/);
    assert.match(brief, /\/copy\/\.spartan-ops\/spartan\/tasks\/0002-last-items\.md/);
    assert.doesNotMatch(brief, /Use the spartan skill|(?:^|\s)[/$]spartan\b/);
  });
});
