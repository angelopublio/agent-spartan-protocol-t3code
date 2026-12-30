// Shared synthetic fixtures for plan-review unit and integration tests.

import { TASK_PATH } from "./project.mjs";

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
} = {}) {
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
`;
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
