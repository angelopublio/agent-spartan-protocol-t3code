// Reads the machine's account profile registry, resolves the required provider instances, and keeps
// the task's record of the account profile and the provider instances that its last run started with.

import { readFile } from "node:fs/promises";
import path from "node:path";

import { createWhole } from "./replies.mjs";

export const IMPLEMENTATION_BINDINGS = ["reviewer.implementation", "implementer"];
export const IMPLICIT_DEFAULT = "personal";
const RECORD_VERSION = 2;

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
export function resolveProfile({ tableProfile, registryResult, routes }) {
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

/** Parses and validates a version 2 task account profile record. */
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

/** Reads the task's account profile record (`.spartan-t3code/NNNN-account-profile.json`). */
export async function readProfileRecord(file) {
  let text;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    return error.code === "ENOENT" ? { status: "missing" } : { status: "invalid", reason: "The task's account profile record cannot be read." };
  }
  return parseProfileRecord(text);
}

/**
 * Compares a record with the task, the account profile and the bindings that a new run starts with.
 * With `changes: "hosts"`, a role may have another host. `same` tells whether nothing differs.
 */
export function verifyProfileRecord(record, { taskPath, alias, source, bindings, changes = "none" }) {
  if (record.taskPath !== taskPath) {
    return { ok: false, reason: `The task's account profile record belongs to "${record.taskPath}", not "${taskPath}".` };
  }
  if (record.alias !== alias) {
    return { ok: false, reason: `This task is bound to account profile "${record.alias}", not "${alias}" (from ${describeSource(source)}).` };
  }
  let same = true;
  for (const binding of IMPLEMENTATION_BINDINGS) {
    const expected = record.phases.implementation[binding];
    const actual = bindings[binding];
    if (expected.host !== actual?.host) {
      if (changes !== "hosts") return { ok: false, reason: `This task is bound to ${expected.host} for "${binding}", not ${actual?.host}.` };
      same = false;
    } else if (expected.instanceId !== actual?.instanceId) {
      return {
        ok: false,
        reason: `The required provider mappings for account profile "${record.alias}" changed since this task started ("${binding}" / ${expected.host}).`,
      };
    }
  }
  return { ok: true, same };
}

function recordText({ taskPath, alias, bindings }) {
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
  return `${JSON.stringify(payload)}\n`;
}

/** Creates the record whole, and keeps its draft beside it. Returns false when another one is there. */
export const createProfileRecord = (file, binding) =>
  createWhole(path.dirname(file), path.basename(file), recordText(binding), { draftDir: path.dirname(file) });

/** Writes the record whole over whatever is there, with what a run that may differ from it started with. */
export const replaceProfileRecord = (file, binding, host) => host.replaceFile(file, recordText(binding));
