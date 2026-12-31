// Shared synthetic fixtures for plan-review unit and integration tests, and the stand-in agents of a plan.

import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { standIns, summaryText } from "./agents.mjs";
import { makeProject, TASK_PATH } from "./project.mjs";

/** The account of each host that takes part in the two workflows. */
export const PLAN_PROFILES = {
  default: "example",
  profiles: {
    example: { Codex: "codex-instance", "Claude Code": "claude-instance", Antigravity: "agy-instance" },
  },
};

/** The stand-ins of the plan review: its reviewer, and the planner that corrects the copied task. */
export function planStandIns({ verdicts, body = "Findings of the plan review.", on = {}, editPlan = defaultPlanEdit }) {
  const given = new Map();
  const left = [...verdicts];
  return async (options, api) => {
    const isPlanner = options.brief.includes("SPARTAN-RESULT");
    const role = isPlanner ? "planner" : "reviewer";
    const reach = async (point) => {
      const special = await on[`${role}: ${point}`]?.({ options, ...api });
      await api.at(point);
      return special;
    };
    if (isPlanner) {
      await reach("start");
      await api.wait();
      const copiedTask = options.brief.match(/^Task \d+: (.+)$/m)[1];
      const handoff = options.brief.match(/^Handoff: (HX-\d+)$/m)[1];
      const current = await readFile(copiedTask, "utf8");
      const edited = await editPlan(current, { copiedTask, handoff, options, ...api });
      if (typeof edited === "string") await writeFile(copiedTask, edited);
      const special = await reach("corrected");
      return (
        special ?? {
          outcome: "done",
          value: `Plan updated.\n\n${summaryText(handoff, { work: "- Tightened scope and plan steps.", evidence: "- Checked codebase files." })}`,
        }
      );
    }

    const handoff = options.brief.match(/^SPARTAN-HANDOFF: (HX-\d+)$/m)[1];
    if (!given.has(handoff)) given.set(handoff, left.shift());
    await reach("start");
    await api.wait();
    await api.wait();
    const special = await reach("working");
    const lines = options.brief.match(/^SPARTAN-(HANDOFF|EXECUTION): .*$/gm).join("\n");
    return special ?? { outcome: "done", value: `${body}\n\n${lines}\nSPARTAN-VERDICT: ${given.get(handoff)}\n` };
  };
}

export function defaultPlanEdit(text, { handoff }) {
  return text.replace("Add the workflow and its tests.", `Add the workflow and its tests (resolved ${handoff}).`);
}

/** The stand-ins of a whole automatic run: `plan` and `implementation` are the options of each side. */
export function automaticStandIns({ plan, implementation }) {
  const [planner, implementer] = [planStandIns(plan), standIns(implementation)];
  return (options, api) => (/^Review phase: plan$/m.test(options.brief) ? planner : implementer)(options, api);
}

export async function makePlanProject(t, { task = {}, agents = planAgentsFile(), worktree = false } = {}) {
  const project = await makeProject(t, { agents, worktree });
  await project.writeTask(planTaskText(task));
  const planRepliesFolder = path.join(project.opsRoot, ".spartan-t3code", "plan", "0002");
  return {
    ...project,
    planRepliesFolder,
    planReplies: async () => (await readdir(planRepliesFolder).catch(() => [])).sort(),
  };
}

export const PLAN_FREEZE = "- Plan review limit: 3 (source: project `AGENTS.md`, `Review cycles: 3`, policy: review-v1)";

export const planLimitChange = (from, to, review, counted = Math.max(0, review - 2)) =>
  `- Plan review limit change: ${from} to ${to}, from review ${review} (source: human override, operator: owner, reason: test, reviews counted: ${counted}, policy: review-v1)`;

export function planAgentsFile({
  cycles = "3",
  profile = "example",
  planner = `Claude Code | ${profile} | claude-opus-5-6 | high`,
  reviewerPlan = `Antigravity | ${profile} | gemini-4-neon | high`,
  arbiterPlan = `Grok Build | ${profile} | grok-4.7 | high`,
  implementer = `Antigravity | ${profile} | gemini-4-neon | high`,
  reviewerImpl = `Codex | ${profile} | gpt-6.3-astra | high`,
  start = [],
  changes = [],
} = {}) {
  const lines = [...[start].flat().map((value) => `Implementation start: ${value}`), ...[changes].flat().map((value) => `Mid-task changes allowed: ${value}`)];
  const rows = [
    planner !== null ? `| planner | ${planner} |` : null,
    reviewerPlan !== null ? `| reviewer.plan | ${reviewerPlan} |` : null,
    arbiterPlan !== null ? `| arbiter.plan | ${arbiterPlan} |` : null,
    implementer !== null ? `| implementer | ${implementer} |` : null,
    reviewerImpl !== null ? `| reviewer.implementation | ${reviewerImpl} |` : null,
  ].filter(Boolean);
  return `# Example

## Agent hosts

| Binding | Host | Account profile | Model | Effort |
| --- | --- | --- | --- | --- |
${rows.join("\n")}

## Spartan tasks

Storage: external
Review cycles: ${cycles}
${lines.map((line) => `${line}\n`).join("")}`;
}

export function planEnvelope(handoff, { role = "reviewer", permission = "read-only", host = "Antigravity", taskPath = TASK_PATH } = {}) {
  return `\`\`\`text
Recommended execution (human decides):
- Host: ${host} (the repository binds reviewer.plan to ${host})
- Model and effort: gemini-4-neon at high effort
- Role: ${role}
- Handoff: ${handoff}
- Permission: ${permission}
- Invocation: Name the spartan skill and use the prompt below.
\`\`\`

\`\`\`text
Open \`${taskPath}\` (handoff ${handoff}).

Act as ${role}. Review the plan as a whole. Return exactly one APPROVED, CHANGES_REQUESTED, or BLOCKED verdict with findings, evidence, and the host, model, effort, and vendor you actually ran. Change no repository file. Run only checks that write nothing. A write failure from a check you could not run is not a product defect.
\`\`\``;
}

export function planTaskText(options = {}) {
  const {
    status = "active",
    phase = "planning",
    type = "planning",
    accepted = "none",
    next = "HX-001",
    role = "reviewer",
    limits = [],
    entries = [],
    scope = "- Add the plan review workflow.",
    outOfScope = "- Automatic arbitration.",
    criteria = ["- [ ] A1. Plan review completes.", "- [ ] A2. Tests pass."],
    plan = "### 1. Implement\n\nAdd the workflow and its tests.",
    handoff = next === "none" ? "No proposal is outstanding." : planEnvelope(next, { role }),
    verdict = entries.at(-1)?.match(/[A-Z_]+$/)?.[0] ?? "PENDING",
    details = "Adopted, not authored here.\n\n- Finding.\n\nExecution: Antigravity, gemini-4-neon, high effort, vendor Google.",
    blockers = "None.",
  } = options;
  return `---
protocol: "1.4.0"
id: plan-demo
status: ${status}
phase: ${phase}
task_type: ${type}
current_role: planner
next_role: ${role}
updated_at: 2026-01-02
handoff_id: ${accepted}
next_handoff_id: ${next}
---

# Plan demo

## Objective

Return the last items of a list.

## Scope

${scope}

${outOfScope === null ? "" : `## Out of Scope\n\n${outOfScope}\n\n`}## Acceptance Criteria

${criteria.join("\n")}

## Decisions

- **D1.** Keep it small.
${limits.map((line) => `${line}\n`).join("")}
## Implementation Plan

${plan}

## Work Completed

- Drafted initial plan.

## Evidence

- Code read.

## Review

Verdict: ${verdict}

The review headings below are protected state.
${entries.map((heading) => `\n${heading}\n\n${details}\n`).join("")}
## Blockers

${blockers}

## Next Action

Review the plan.

## Next Handoff

${handoff}
`;
}
