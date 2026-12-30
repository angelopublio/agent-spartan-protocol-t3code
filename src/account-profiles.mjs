// Reads the machine's account profile registry, resolves the required provider instances, and
// stores the task's immutable profile binding and the run's verified profile details.

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { createWhole } from "./replies.mjs";
import { replaceFile } from "./task-store.mjs";

export const REQUIRED_HOSTS = ["Codex", "Claude Code"];
export const IMPLEMENTATION_BINDINGS = ["reviewer.implementation", "implementer"];
export const IMPLICIT_DEFAULT = "personal";
const LEGACY_VERSION = 1;
const RECORD_VERSION = 2;
// "project" is retained only for reading NNNN-run.json files saved before the project-default level was removed.
const READABLE_RUN_SOURCES = ["table", "machine", "machine-implicit", "project"];
const HASH = /^[0-9a-f]{64}$/;

const DEFAULT_ROUTES = [
  { binding: "reviewer.implementation", host: "Codex" },
  { binding: "implementer", host: "Claude Code" },
];

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isExactName = (value) => typeof value === "string" && value.trim() !== "" && value.trim() === value;
const defineOwn = (target, key, value) => Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
const hasExactKeys = (value, keys) => {
  if (!isPlainObject(value)) return false;
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
};

// Scans valid JSON text and reports whether any object repeats a decoded member name.
function hasDuplicateJsonKey(text) {
  let i = 0;
  const skipWs = () => {
    while (i < text.length && " \t\r\n".includes(text[i])) i += 1;
  };
  const readString = () => {
    const start = i++;
    while (i < text.length) {
      const ch = text[i++];
      if (ch === "\\") i += 1;
      else if (ch === '"') return JSON.parse(text.slice(start, i));
    }
    return "";
  };
  const scanValue = () => {
    skipWs();
    const ch = text[i];
    if (ch === '"') return (readString(), false);
    if (ch !== "{" && ch !== "[") {
      while (i < text.length && !",}] \t\r\n".includes(text[i])) i += 1;
      return false;
    }
    const close = ch === "{" ? "}" : "]";
    const keys = ch === "{" ? new Set() : null;
    i += 1;
    skipWs();
    if (text[i] === close) return ((i += 1), false);
    for (;;) {
      skipWs();
      if (keys) {
        const key = readString();
        if (keys.has(key)) return true;
        keys.add(key);
        skipWs();
        i += 1; // ':'
      }
      if (scanValue()) return true;
      skipWs();
      if (text[i++] === ",") continue;
      return false;
    }
  };
  return scanValue();
}

/**
 * Parses and validates `profiles.json`, rejecting duplicate keys at every object level without
 * quoting JSON parser excerpts.
 */
export function parseAccountProfiles(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, reason: "The account profiles registry (profiles.json) is not valid JSON." };
  }
  if (hasDuplicateJsonKey(text)) return { ok: false, reason: "The account profiles registry (profiles.json) contains duplicate keys." };
  if (!isPlainObject(parsed)) return { ok: false, reason: "The account profiles registry (profiles.json) must be a JSON object." };
  if (Object.keys(parsed).some((key) => key !== "profiles" && key !== "default")) {
    return { ok: false, reason: 'The account profiles registry has an unsupported top-level key; only "profiles" and optional "default" are allowed.' };
  }
  if (!Object.hasOwn(parsed, "profiles")) return { ok: false, reason: 'The account profiles registry is missing the required "profiles" object.' };
  const defaultExplicit = Object.hasOwn(parsed, "default");
  if (defaultExplicit && !isExactName(parsed.default)) {
    return { ok: false, reason: 'The account profiles registry "default" must be a non-empty profile name without surrounding spaces.' };
  }
  if (!isPlainObject(parsed.profiles)) return { ok: false, reason: 'The account profiles registry "profiles" field must be a JSON object.' };

  const profiles = Object.create(null);
  for (const [alias, hosts] of Object.entries(parsed.profiles)) {
    if (!isExactName(alias)) return { ok: false, reason: "An account profile name in the registry is blank or has surrounding spaces." };
    if (!isPlainObject(hosts)) return { ok: false, reason: 'Each entry under "profiles" in the account profiles registry must be a JSON object.' };
    const mapping = Object.create(null);
    for (const [hostName, instanceId] of Object.entries(hosts)) {
      if (!isExactName(hostName)) return { ok: false, reason: "A host name in the account profiles registry is blank or has surrounding spaces." };
      if (!isExactName(instanceId)) return { ok: false, reason: "A provider instance ID in the account profiles registry is blank or has surrounding spaces." };
      defineOwn(mapping, hostName, instanceId);
    }
    defineOwn(profiles, alias, mapping);
  }
  return { ok: true, registry: { defaultProfile: defaultExplicit ? parsed.default : IMPLICIT_DEFAULT, defaultExplicit, profiles } };
}

/** Reads `~/.spartan-account-profiles/profiles.json` asynchronously without leaking file contents. */
export async function readAccountProfiles(file) {
  try {
    return parseAccountProfiles(await readFile(file, "utf8"));
  } catch (error) {
    return {
      ok: false,
      reason:
        error.code === "ENOENT"
          ? "The account profiles registry (profiles.json) is missing."
          : `The account profiles registry (profiles.json) cannot be read (${error.code ?? "read error"}).`,
    };
  }
}

/** Stable SHA-256 digest of the legacy ordered host/instanceId pairs (Codex first, Claude Code second). */
export const profileDigest = (instances) =>
  createHash("sha256").update(JSON.stringify(REQUIRED_HOSTS.map((host) => [host, instances[host]]))).digest("hex");

export const formatSource = (source) => (source === "machine-implicit" ? "machine (implicit default)" : source);
export const formatProfileNote = (profile) =>
  profile ? `Account profile: ${profile.alias} (source: ${formatSource(profile.source)}).` : "Account profile: no profile selected.";

export const describeSource = (source) =>
  ({
    table: "the `## Agent hosts` table",
    machine: "the machine default in `profiles.json`",
    "machine-implicit": "the implicit machine default",
  })[source];

/** Resolves the selected account profile and the active routes' provider instance IDs without fallback. */
export function resolveProfile({ tableProfile, registryResult, routes = DEFAULT_ROUTES }) {
  if (!registryResult?.ok) {
    return { ok: false, code: "account-profile", reason: registryResult?.reason ?? "The account profiles registry cannot be read." };
  }
  const { defaultProfile, defaultExplicit, profiles } = registryResult.registry;
  const alias = tableProfile ?? defaultProfile;
  const source = tableProfile !== null ? "table" : defaultExplicit ? "machine" : "machine-implicit";
  if (!isPlainObject(profiles) || !Object.hasOwn(profiles, alias)) {
    return { ok: false, code: "account-profile", reason: `Account profile "${alias}" (from ${describeSource(source)}) is not registered in the account profiles registry.` };
  }
  const mapping = profiles[alias];
  const missing = routes.filter(({ host }) => !isPlainObject(mapping) || !Object.hasOwn(mapping, host) || !isExactName(mapping[host]));
  if (missing.length > 0) {
    const details = missing.map(({ binding, host }) => `${host} (binding "${binding}")`).join(", ");
    return {
      ok: false,
      code: "account-profile",
      reason: `Account profile "${alias}" (from ${describeSource(source)}) is missing required provider mappings for: ${details}. Add the missing mapping to profiles.json or choose a supported host that is mapped.`,
    };
  }
  const byInstance = new Map();
  for (const { binding, host } of routes) {
    const id = mapping[host];
    const other = byInstance.get(id);
    if (other) {
      return {
        ok: false,
        code: "account-profile",
        reason: `Account profile "${alias}" (from ${describeSource(source)}) assigns the same provider instance ID to both "${other.binding}" (${other.host}) and "${binding}" (${host}). Configure distinct provider instance IDs in profiles.json.`,
      };
    }
    byInstance.set(id, { binding, host });
  }
  const instances = Object.create(null);
  const bindings = Object.create(null);
  for (const { binding, host } of routes) {
    defineOwn(instances, host, mapping[host]);
    defineOwn(bindings, binding, { host, instanceId: mapping[host] });
  }
  return { ok: true, profile: { alias, source }, instances, bindings };
}

/** Parses and validates a version 1 or version 2 task account profile record. */
export function parseProfileRecord(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { status: "invalid", reason: "The task's account profile record is not valid JSON." };
  }
  if (hasDuplicateJsonKey(text)) {
    return { status: "invalid", reason: "The task's account profile record contains duplicate keys." };
  }
  if (!isPlainObject(parsed)) {
    return { status: "invalid", reason: "The task's account profile record is missing required fields or is not valid." };
  }

  if (parsed.version === LEGACY_VERSION) {
    if (
      !hasExactKeys(parsed, ["version", "taskPath", "alias", "digest"]) ||
      !isExactName(parsed.taskPath) ||
      !isExactName(parsed.alias) ||
      typeof parsed.digest !== "string" ||
      !HASH.test(parsed.digest)
    ) {
      return { status: "invalid", reason: "The task's account profile record is missing required fields or is not valid." };
    }
    return { status: "valid", record: { version: LEGACY_VERSION, taskPath: parsed.taskPath, alias: parsed.alias, digest: parsed.digest } };
  }

  if (parsed.version === RECORD_VERSION) {
    if (
      !hasExactKeys(parsed, ["version", "taskPath", "alias", "phases"]) ||
      !isExactName(parsed.taskPath) ||
      !isExactName(parsed.alias) ||
      !hasExactKeys(parsed.phases, ["implementation"]) ||
      !hasExactKeys(parsed.phases.implementation, IMPLEMENTATION_BINDINGS)
    ) {
      return { status: "invalid", reason: "The task's account profile record is missing required fields or is not valid." };
    }
    const implementation = Object.create(null);
    for (const binding of IMPLEMENTATION_BINDINGS) {
      const entry = parsed.phases.implementation[binding];
      if (!hasExactKeys(entry, ["host", "instanceId"]) || !isExactName(entry.host) || !isExactName(entry.instanceId)) {
        return { status: "invalid", reason: "The task's account profile record is missing required fields or is not valid." };
      }
      defineOwn(implementation, binding, { host: entry.host, instanceId: entry.instanceId });
    }
    return {
      status: "valid",
      record: {
        version: RECORD_VERSION,
        taskPath: parsed.taskPath,
        alias: parsed.alias,
        phases: { implementation },
      },
    };
  }

  return { status: "invalid", reason: "The task's account profile record is missing required fields or is not valid." };
}

/** Reads the task's immutable account profile record (`.spartan-t3code/NNNN-account-profile.json`). */
export async function readProfileRecord(file) {
  let text;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    return error.code === "ENOENT" ? { status: "missing" } : { status: "invalid", reason: "The task's account profile record cannot be read." };
  }
  return parseProfileRecord(text);
}

/** Verifies an existing version 1 or version 2 record against the current task, alias and role bindings. */
export function verifyProfileRecord(record, { taskPath, alias, source, bindings }) {
  if (record.taskPath !== taskPath) {
    return { ok: false, reason: `The task's account profile record belongs to "${record.taskPath}", not "${taskPath}".` };
  }
  if (record.alias !== alias) {
    return { ok: false, reason: `This task is bound to account profile "${record.alias}", not "${alias}" (from ${describeSource(source)}).` };
  }
  if (record.version === LEGACY_VERSION) {
    const reviewer = bindings["reviewer.implementation"];
    const implementer = bindings.implementer;
    if (reviewer?.host !== "Codex" || implementer?.host !== "Claude Code") {
      return {
        ok: false,
        reason: `This task has a version 1 account profile record bound to Codex ("reviewer.implementation") and Claude Code ("implementer"); it cannot be used with ${reviewer?.host} ("reviewer.implementation") and ${implementer?.host} ("implementer").`,
      };
    }
    const digest = profileDigest({ Codex: reviewer.instanceId, "Claude Code": implementer.instanceId });
    if (record.digest !== digest) {
      return { ok: false, reason: `The required provider mappings for account profile "${record.alias}" changed since this task started.` };
    }
    return { ok: true };
  }
  if (record.version === RECORD_VERSION) {
    const saved = record.phases.implementation;
    for (const binding of IMPLEMENTATION_BINDINGS) {
      const expected = saved[binding];
      const actual = bindings[binding];
      if (expected.host !== actual?.host) {
        return { ok: false, reason: `This task is bound to ${expected.host} for "${binding}", not ${actual?.host}.` };
      }
      if (expected.instanceId !== actual?.instanceId) {
        return {
          ok: false,
          reason: `The required provider mappings for account profile "${record.alias}" changed since this task started ("${binding}" / ${expected.host}).`,
        };
      }
    }
    return { ok: true };
  }
  return { ok: false, reason: "The task's account profile record is missing required fields or is not valid." };
}

/** Extracts the bound implementer host and (when stored) instanceId from a valid record. */
export function boundImplementerFromRecord(record) {
  if (record?.version === RECORD_VERSION) {
    const { host, instanceId } = record.phases.implementation.implementer;
    return { host, instanceId };
  }
  if (record?.version === LEGACY_VERSION) return { host: "Claude Code", instanceId: null };
  return { host: null, instanceId: null };
}

/** Creates the task's immutable version 2 account profile record whole, keeping drafts inside `.spartan-t3code/`. */
export function createProfileRecord(file, { taskPath, alias, bindings }) {
  const payload = {
    version: RECORD_VERSION,
    taskPath,
    alias,
    phases: {
      implementation: {
        "reviewer.implementation": {
          host: bindings["reviewer.implementation"].host,
          instanceId: bindings["reviewer.implementation"].instanceId,
        },
        implementer: {
          host: bindings.implementer.host,
          instanceId: bindings.implementer.instanceId,
        },
      },
    },
  };
  return createWhole(path.dirname(file), path.basename(file), `${JSON.stringify(payload)}\n`, { draftDir: path.dirname(file) });
}

/** Reads durable run profile details for `runId` alone. Returns null for any other run or error. */
export async function readRunProfile(file, runId) {
  if (!isExactName(runId)) return null;
  try {
    const parsed = JSON.parse(await readFile(file, "utf8"));
    return isPlainObject(parsed) && parsed.runId === runId && isExactName(parsed.alias) && READABLE_RUN_SOURCES.includes(parsed.source)
      ? { alias: parsed.alias, source: parsed.source }
      : null;
  } catch {
    return null;
  }
}

/** Saves durable run profile details (`.spartan-t3code/NNNN-run.json`), separate from round state. */
export const saveRunProfile = (file, { runId, alias, source }) => replaceFile(file, `${JSON.stringify({ runId, alias, source })}\n`);
