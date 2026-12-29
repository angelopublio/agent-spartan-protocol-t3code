// Reads the machine's account profile registry, resolves the required provider instances, and
// stores the task's immutable profile binding and the run's verified profile details.

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { createWhole } from "./replies.mjs";
import { replaceFile } from "./task-store.mjs";

export const REQUIRED_HOSTS = ["Codex", "Claude Code"];
export const IMPLICIT_DEFAULT = "personal";
const RECORD_VERSION = 1;
const SOURCES = ["table", "project", "machine", "machine-implicit"];
const HASH = /^[0-9a-f]{64}$/;

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isExactName = (value) => typeof value === "string" && value.trim() !== "" && value.trim() === value;
const defineOwn = (target, key, value) => Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });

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

/** Stable SHA-256 digest of the ordered required host/instanceId pairs. */
export const profileDigest = (instances) =>
  createHash("sha256").update(JSON.stringify(REQUIRED_HOSTS.map((host) => [host, instances[host]]))).digest("hex");

export const formatSource = (source) => (source === "machine-implicit" ? "machine (implicit default)" : source);
export const formatProfileNote = (profile) =>
  profile ? `Account profile: ${profile.alias} (source: ${formatSource(profile.source)}).` : "Account profile: no profile selected.";

export const describeSource = (source) =>
  ({
    table: "the `## Agent hosts` table",
    project: "the local Git setting `spartan.t3AccountProfile`",
    machine: "the machine default in `profiles.json`",
    "machine-implicit": "the implicit machine default",
  })[source];

/** Resolves the selected account profile and both required provider instance IDs without fallback. */
export function resolveProfile({ tableProfile, projectSetting, registryResult }) {
  let alias = tableProfile;
  let source = tableProfile !== null ? "table" : null;
  if (alias === null) {
    if (projectSetting.status === "set") [alias, source] = [projectSetting.value, "project"];
    else if (projectSetting.status !== "absent") return { ok: false, code: "settings", reason: projectSetting.reason };
  }
  if (!registryResult?.ok) {
    return { ok: false, code: "account-profile", reason: registryResult?.reason ?? "The account profiles registry cannot be read." };
  }
  const { defaultProfile, defaultExplicit, profiles } = registryResult.registry;
  if (alias === null) [alias, source] = [defaultProfile, defaultExplicit ? "machine" : "machine-implicit"];
  if (!isPlainObject(profiles) || !Object.hasOwn(profiles, alias)) {
    return { ok: false, code: "account-profile", reason: `Account profile "${alias}" (from ${describeSource(source)}) is not registered in the account profiles registry.` };
  }
  const mapping = profiles[alias];
  const missing = REQUIRED_HOSTS.filter((host) => !isPlainObject(mapping) || !Object.hasOwn(mapping, host) || !isExactName(mapping[host]));
  if (missing.length > 0) {
    return { ok: false, code: "account-profile", reason: `Account profile "${alias}" (from ${describeSource(source)}) is missing required provider mappings for: ${missing.join(", ")}.` };
  }
  const instances = Object.create(null);
  for (const host of REQUIRED_HOSTS) defineOwn(instances, host, mapping[host]);
  return { ok: true, profile: { alias, source, digest: profileDigest(instances) }, instances };
}

/** Reads the task's immutable account profile record (`.spartan-t3code/NNNN-account-profile.json`). */
export async function readProfileRecord(file) {
  let text;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    return error.code === "ENOENT" ? { status: "missing" } : { status: "invalid", reason: "The task's account profile record cannot be read." };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { status: "invalid", reason: "The task's account profile record is not valid JSON." };
  }
  if (
    !isPlainObject(parsed) ||
    Object.keys(parsed).length !== 4 ||
    parsed.version !== RECORD_VERSION ||
    !isExactName(parsed.taskPath) ||
    !isExactName(parsed.alias) ||
    typeof parsed.digest !== "string" ||
    !HASH.test(parsed.digest)
  ) {
    return { status: "invalid", reason: "The task's account profile record is missing required fields or is not valid." };
  }
  return { status: "valid", record: { version: RECORD_VERSION, taskPath: parsed.taskPath, alias: parsed.alias, digest: parsed.digest } };
}

/** Creates the task's immutable account profile record whole, keeping drafts inside `.spartan-t3code/`. */
export const createProfileRecord = (file, { taskPath, alias, digest }) =>
  createWhole(path.dirname(file), path.basename(file), `${JSON.stringify({ version: RECORD_VERSION, taskPath, alias, digest })}\n`, { draftDir: path.dirname(file) });

/** Reads durable run profile details for `runId` alone. Returns null for any other run or error. */
export async function readRunProfile(file, runId) {
  if (!isExactName(runId)) return null;
  try {
    const parsed = JSON.parse(await readFile(file, "utf8"));
    return isPlainObject(parsed) && parsed.runId === runId && isExactName(parsed.alias) && SOURCES.includes(parsed.source)
      ? { alias: parsed.alias, source: parsed.source }
      : null;
  } catch {
    return null;
  }
}

/** Saves durable run profile details (`.spartan-t3code/NNNN-run.json`), separate from round state. */
export const saveRunProfile = (file, { runId, alias, source }) => replaceFile(file, `${JSON.stringify({ runId, alias, source })}\n`);
