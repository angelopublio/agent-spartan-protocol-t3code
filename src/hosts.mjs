// Supported agent hosts, model vendor resolution, and allowed active pairings for the
// implementation review workflow.

const ANTIGRAVITY_VENDORS = [
  [/^gemini-[a-z0-9]/i, "Google"],
  [/^claude-[a-z0-9]/i, "Anthropic"],
];

/** Small host descriptors for the enabled hosts only. */
export const HOSTS = Object.freeze({
  Codex: Object.freeze({
    kind: "codex",
    effortOption: "reasoningEffort",
    invocation: Object.freeze({ kind: "command", value: "$spartan" }),
    settleOnStop: false,
    vendor: () => "OpenAI",
  }),
  "Claude Code": Object.freeze({
    kind: "claude",
    effortOption: "effort",
    invocation: Object.freeze({ kind: "command", value: "/spartan" }),
    settleOnStop: false,
    vendor: () => "Anthropic",
  }),
  Antigravity: Object.freeze({
    kind: "antigravity",
    effortOption: "thought_level",
    invocation: Object.freeze({ kind: "prose", value: "Name the spartan skill and use the prompt below." }),
    settleOnStop: true,
    vendor: (model) => {
      if (typeof model !== "string") return null;
      const found = ANTIGRAVITY_VENDORS.find(([pattern]) => pattern.test(model.trim()));
      return found ? found[1] : null;
    },
  }),
});

/** Allowed active (reviewer, implementer) host pairings, separate from host descriptions. */
export const ACTIVE_PAIRS = Object.freeze([
  Object.freeze({ "reviewer.implementation": "Codex", implementer: "Claude Code" }),
  Object.freeze({ "reviewer.implementation": "Codex", implementer: "Antigravity" }),
]);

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

const describePairs = (pairs) =>
  pairs.map((pair) => `${pair["reviewer.implementation"]} reviewing ${pair.implementer}`).join(", or ");

/**
 * Validates the active reviewer and implementer routes against the allowed pairings and vendor
 * independence rules. Returns `{ ok: true, reviewer, implementer }` with resolved `vendor`, or
 * `{ ok: false, reason }` naming the affected binding, host, reason and supported choice.
 */
export function checkActiveRoutes({ reviewer, implementer }, allowedPairs = ACTIVE_PAIRS) {
  const reviewerHosts = [...new Set(allowedPairs.map((pair) => pair["reviewer.implementation"]))];
  if (!reviewerHosts.includes(reviewer.host)) {
    return {
      ok: false,
      reason: `"reviewer.implementation" is bound to ${reviewer.host}, which is not supported for implementation review; only ${joinChoices(reviewerHosts)} is supported.`,
    };
  }

  const implementerHosts = [...new Set(allowedPairs.map((pair) => pair.implementer))];
  if (!implementerHosts.includes(implementer.host)) {
    return {
      ok: false,
      reason: `"implementer" is bound to ${implementer.host}, which is not supported for implementation; only ${joinChoices(implementerHosts)} is supported.`,
    };
  }

  if (!allowedPairs.some((pair) => pair["reviewer.implementation"] === reviewer.host && pair.implementer === implementer.host)) {
    return {
      ok: false,
      reason: `The pairing of "reviewer.implementation" (${reviewer.host}) and "implementer" (${implementer.host}) is not supported; supported choices: ${describePairs(allowedPairs)}.`,
    };
  }

  const reviewerVendor = resolveVendor(reviewer.host, reviewer.model);
  if (!reviewerVendor) {
    return {
      ok: false,
      reason: `"reviewer.implementation" is bound to ${reviewer.host} with model "${reviewer.model}", whose vendor cannot be resolved; use a recognized model or ${joinChoices(reviewerHosts)}.`,
    };
  }

  const implementerVendor = resolveVendor(implementer.host, implementer.model);
  if (!implementerVendor) {
    const choice =
      implementer.host === "Antigravity"
        ? "use a Gemini (gemini-*) or Claude (claude-*) model on Antigravity, or switch implementer to Claude Code"
        : `use a recognized model or ${joinChoices(implementerHosts)}`;
    return {
      ok: false,
      reason: `"implementer" is bound to ${implementer.host} with model "${implementer.model}", whose vendor cannot be resolved; ${choice}.`,
    };
  }

  if (reviewerVendor === implementerVendor) {
    return {
      ok: false,
      reason: `"reviewer.implementation" (${reviewer.host}, model "${reviewer.model}") and "implementer" (${implementer.host}, model "${implementer.model}") share vendor ${reviewerVendor}; same-vendor implementation review is not supported. Supported choices: ${describePairs(allowedPairs)} with different model vendors.`,
    };
  }

  return {
    ok: true,
    reviewer: { ...reviewer, vendor: reviewerVendor },
    implementer: { ...implementer, vendor: implementerVendor },
  };
}
