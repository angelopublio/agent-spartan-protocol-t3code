// Supported agent hosts, model vendor resolution, and allowed active pairings for the
// implementation review workflow.

const ANTIGRAVITY_VENDORS = [
  [/^gemini-[a-z0-9]/i, "Google", "Gemini (gemini-*)"],
  [/^claude-[a-z0-9]/i, "Anthropic", "Claude (claude-*)"],
];

/** Small host descriptors for the enabled hosts only. */
export const HOSTS = Object.freeze({
  Codex: Object.freeze({
    kind: "codex",
    effortOption: "reasoningEffort",
    invocation: Object.freeze({ kind: "command", value: "$spartan" }),
    vendor: () => "OpenAI",
  }),
  "Claude Code": Object.freeze({
    kind: "claude",
    effortOption: "effort",
    invocation: Object.freeze({ kind: "command", value: "/spartan" }),
    vendor: () => "Anthropic",
  }),
  Antigravity: Object.freeze({
    kind: "antigravity",
    effortOption: "thought_level",
    // Its reviewer works in this permission mode, and any other one in the mode of the stage.
    reviewMode: "auto",
    invocation: Object.freeze({ kind: "prose", value: "Name the spartan skill and use the prompt below." }),
    vendor: (model) => {
      if (typeof model !== "string") return null;
      const found = ANTIGRAVITY_VENDORS.find(([pattern]) => pattern.test(model.trim()));
      return found ? found[1] : null;
    },
  }),
});

/** Allowed active (reviewer, implementer) host pairings for the implementation review workflow. */
export const ACTIVE_PAIRS = Object.freeze([
  Object.freeze({ "reviewer.implementation": "Codex", implementer: "Claude Code" }),
  Object.freeze({ "reviewer.implementation": "Codex", implementer: "Antigravity" }),
]);

/** Allowed active (reviewer, planner) host pairings for the plan review workflow. */
export const PLAN_PAIRS = Object.freeze([
  Object.freeze({ "reviewer.plan": "Antigravity", planner: "Claude Code" }),
  Object.freeze({ "reviewer.plan": "Codex", planner: "Claude Code" }),
]);

const PHASE_ROLES = Object.freeze({
  implementation: Object.freeze({
    reviewerBinding: "reviewer.implementation",
    producerBinding: "implementer",
    reviewLabel: "implementation review",
    producerLabel: "implementation",
    pairs: ACTIVE_PAIRS,
  }),
  plan: Object.freeze({
    reviewerBinding: "reviewer.plan",
    producerBinding: "planner",
    reviewLabel: "plan review",
    producerLabel: "planning",
    pairs: PLAN_PAIRS,
  }),
});

/** Returns the descriptor for an enabled host, or null. */
export const hostDescriptor = (host) => (Object.hasOwn(HOSTS, host) ? HOSTS[host] : null);

/** Resolves the model vendor for a supported host and model, or null when unknown. */
export function resolveVendor(host, model) {
  const descriptor = hostDescriptor(host);
  return descriptor ? descriptor.vendor(model) : null;
}

/** Formats a host's invocation line value for a handoff advisory block. */
export function formatInvocation(invocation) {
  if (typeof invocation === "string") {
    return invocation.startsWith("/") || invocation.startsWith("$")
      ? `\`${invocation}\`, passing the prompt block below as the argument`
      : invocation;
  }
  return invocation.kind === "command"
    ? `\`${invocation.value}\`, passing the prompt block below as the argument`
    : invocation.value;
}

const joinChoices = (choices) => (choices.length === 1 ? choices[0] : `${choices.slice(0, -1).join(", ")} or ${choices.at(-1)}`);

const describePairs = (pairs, reviewerBinding, producerBinding) =>
  pairs.map((pair) => `${pair[reviewerBinding]} reviewing ${pair[producerBinding]}`).join(", or ");

/**
 * Validates the active reviewer and producer routes for `phase` against the allowed pairings and
 * vendor independence rules. Returns `{ ok: true, reviewer, producer }` with resolved `vendor`, or
 * `{ ok: false, reason }` naming the affected binding, host, reason and supported choice.
 */
export function checkPhaseRoutes(phase, { reviewer, producer }, allowedPairs = null) {
  const config = PHASE_ROLES[phase];
  const { reviewerBinding, producerBinding, reviewLabel, producerLabel } = config;
  const pairs = allowedPairs ?? config.pairs;

  const reviewerHosts = [...new Set(pairs.map((pair) => pair[reviewerBinding]))];
  if (!reviewerHosts.includes(reviewer.host)) {
    return {
      ok: false,
      reason: `"${reviewerBinding}" is bound to ${reviewer.host}, which is not supported for ${reviewLabel}; only ${joinChoices(reviewerHosts)} is supported.`,
    };
  }

  const producerHosts = [...new Set(pairs.map((pair) => pair[producerBinding]))];
  if (!producerHosts.includes(producer.host)) {
    return {
      ok: false,
      reason: `"${producerBinding}" is bound to ${producer.host}, which is not supported for ${producerLabel}; only ${joinChoices(producerHosts)} is supported.`,
    };
  }

  if (!pairs.some((pair) => pair[reviewerBinding] === reviewer.host && pair[producerBinding] === producer.host)) {
    return {
      ok: false,
      reason: `The pairing of "${reviewerBinding}" (${reviewer.host}) and "${producerBinding}" (${producer.host}) is not supported; supported choices: ${describePairs(pairs, reviewerBinding, producerBinding)}.`,
    };
  }

  const vendors = [];
  for (const [binding, route, other, allowedHosts, switchHint] of [
    [reviewerBinding, reviewer, producer, reviewerHosts, ""],
    [producerBinding, producer, reviewer, producerHosts, ", or switch implementer to Claude Code"],
  ]) {
    const vendor = resolveVendor(route.host, route.model);
    if (!vendor) {
      const otherVendor = resolveVendor(other.host, other.model);
      const agyModels = ANTIGRAVITY_VENDORS.filter(([, v]) => v !== otherVendor).map(([, , label]) => label);
      const choice =
        route.host === "Antigravity"
          ? `use a ${joinChoices(agyModels)} model on Antigravity${switchHint}`
          : `use a recognized model or ${joinChoices(allowedHosts)}`;
      return {
        ok: false,
        reason: `"${binding}" is bound to ${route.host} with model "${route.model}", whose vendor cannot be resolved; ${choice}.`,
      };
    }
    vendors.push(vendor);
  }
  const [reviewerVendor, producerVendor] = vendors;

  if (reviewerVendor === producerVendor) {
    return {
      ok: false,
      reason: `"${reviewerBinding}" (${reviewer.host}, model "${reviewer.model}") and "${producerBinding}" (${producer.host}, model "${producer.model}") share vendor ${reviewerVendor}; same-vendor ${reviewLabel} is not supported. Supported choices: ${describePairs(pairs, reviewerBinding, producerBinding)} with different model vendors.`,
    };
  }

  return {
    ok: true,
    reviewer: { ...reviewer, vendor: reviewerVendor },
    producer: { ...producer, vendor: producerVendor },
  };
}

/**
 * Validates the active implementation reviewer and implementer routes against the allowed pairings
 * and vendor independence rules.
 */
export function checkActiveRoutes({ reviewer, implementer }, allowedPairs = ACTIVE_PAIRS) {
  const checked = checkPhaseRoutes("implementation", { reviewer, producer: implementer }, allowedPairs);
  return checked.ok ? { ok: true, reviewer: checked.reviewer, implementer: checked.producer } : checked;
}
