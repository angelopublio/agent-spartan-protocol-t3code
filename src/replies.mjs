// The reviewer's reply: what makes it valid, and the files that keep it. Also the summary with which
// the implementer ends a correction.

import { randomUUID } from "node:crypto";
import { link, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { resolveVendor } from "./hosts.mjs";
import { blankCodeBlocks } from "./route-check.mjs";
import { isHandoffId, summaryStart } from "./task-file.mjs";

const SUFFIX = "-implementation-review";
const LABELS = ["SPARTAN-HANDOFF", "SPARTAN-EXECUTION", "SPARTAN-VERDICT"];

/** The three closing lines, or the reason they cannot be trusted. */
export function readReply(text) {
  for (const label of LABELS) {
    const count = text.split(`${label}:`).length - 1;
    if (count !== 1) return { ok: false, reason: `"${label}:" appears ${count} times; expected one.` };
  }
  const lines = text.trimEnd().split(/\r?\n/).slice(-3);
  const values = lines.map((line, i) => (line.startsWith(`${LABELS[i]}: `) ? line.slice(LABELS[i].length + 2).trimEnd() : null));
  if (lines.length < 3 || values.includes(null)) return { ok: false, reason: "The reply does not end with the three SPARTAN lines." };

  const [handoff, execution, verdict] = values;
  const [host, model, effort, vendor, ...rest] = execution.split(",").map((part) => part.trim());
  if (!isHandoffId(handoff)) return { ok: false, reason: `"${handoff}" is not a handoff identifier.` };
  if (!host || !model || !effort || !vendor || rest.length > 0) {
    return { ok: false, reason: "The execution line does not name one host, model, effort and vendor." };
  }
  if (!["APPROVED", "CHANGES_REQUESTED", "BLOCKED"].includes(verdict)) return { ok: false, reason: `"${verdict}" is not a verdict.` };
  return { ok: true, handoff, host, model, effort, vendor, verdict };
}

/** A reply is valid for one handoff and one route. */
export function checkReply(text, { handoff, route }) {
  const reply = readReply(text);
  if (!reply.ok) return reply;
  if (reply.handoff !== handoff) return { ok: false, reason: `The reply is for ${reply.handoff}, not ${handoff}.` };
  for (const field of ["host", "model", "effort"]) {
    if (reply[field] !== route[field]) {
      return { ok: false, reason: `The reply names the ${field} "${reply[field]}"; the Agent hosts table binds "${route[field]}".` };
    }
  }
  const vendor = route.vendor ?? resolveVendor(route.host, route.model);
  if (!vendor || reply.vendor !== vendor) {
    return { ok: false, reason: `The reply names the vendor "${reply.vendor}"; expected "${vendor ?? "unknown"}" for ${route.host} (${route.model}).` };
  }
  return reply;
}

const SUMMARY = ["SPARTAN-RESULT", "SPARTAN-WORK-COMPLETED", "SPARTAN-EVIDENCE", "SPARTAN-BLOCKER", "SPARTAN-END"];

/**
 * The summary that ends a correction, or the reason it cannot be used. Text before it is ignored,
 * and so is a code block around it. The labels stand at the start of a line, once each, in order, and
 * no other line may start as a label.
 */
export function readSummary(text, handoff) {
  const refuse = (reason) => ({ ok: false, reason });
  const lines = text.trimEnd().split(/\r?\n/);
  // The last line goes only when it closes the block that was open where the summary starts, and no line
  // before it did.
  const start = lines.findIndex((line) => line.startsWith(`${SUMMARY[0]}:`));
  const staysOpen = (...line) => blankCodeBlocks([...lines.slice(0, start), ...line, SUMMARY[0]], { indented: false }).at(-1) === "";
  if (staysOpen() && lines.slice(start, -1).every((line) => staysOpen(line)) && !staysOpen(lines.at(-1))) lines.pop();
  const places = SUMMARY.map((label) => lines.flatMap((line, i) => (line.startsWith(`${label}:`) ? i : [])));
  const [result, work, evidence, blocker, end] = places;
  for (const [i, found] of places.entries()) {
    const optional = SUMMARY[i] === "SPARTAN-BLOCKER";
    if (found.length > 1 || (found.length === 0 && !optional)) return refuse(`"${SUMMARY[i]}:" starts ${found.length} lines; expected one.`);
  }
  const order = places.flat();
  if (order.some((at, i) => i > 0 && at < order[i - 1])) return refuse("The parts of the summary are out of order.");
  const isOdd = (line, i) => !order.includes(i) && (/^SPARTAN-/i.test(summaryStart(line)) || (i < work[0] && line.trim() !== ""));
  const odd = lines.find((line, i) => i > result[0] && isOdd(line, i));
  if (odd !== undefined) return refuse(`The line "${odd.trim()}" is not a part of the summary where it is.`);
  if (end[0] !== lines.findLastIndex((line) => line.trim() !== "")) return refuse('There is text after "SPARTAN-END:".');
  const value = (at) => lines[at].slice(lines[at].indexOf(":") + 1).trim();
  if (value(end[0]) !== handoff) return refuse(`The summary is for "${value(end[0])}", not ${handoff}.`);

  const part = (from, to) => [value(from), ...lines.slice(from + 1, to)].join("\n").replace(/^(?:[ \t]*\n)+/, "").trimEnd();
  const summary = {
    result: value(result[0]),
    work: part(work[0], evidence[0]),
    evidence: part(evidence[0], blocker[0] ?? end[0]),
    blocker: blocker.length > 0 ? part(blocker[0], end[0]) : "",
  };
  if (!["DONE", "BLOCKED"].includes(summary.result)) return refuse(`"${summary.result}" is not DONE or BLOCKED.`);
  if (summary.work === "" || summary.evidence === "") return refuse("Work Completed or Evidence is empty.");
  if (summary.result === "BLOCKED" && summary.blocker === "") return refuse("It says BLOCKED without a reason.");
  if (summary.result === "DONE" && !["", "none", "none."].includes(summary.blocker.toLowerCase())) return refuse("It says DONE and names a blocker.");
  return { ok: true, ...summary };
}

const replyPath =(folder, handoff) => path.join(folder, `${handoff}${SUFFIX}.txt`);

async function keepRefused(folder, handoff, suffix, text) {
  for (let i = 1; ; i += 1) {
    const name = `${handoff}${suffix}.not-captured${i === 1 ? "" : `-${i}`}.txt`;
    const status = await writeWhole(folder, name, text);
    if (status !== "other") return { file: path.join(folder, name), created: status === "created" };
  }
}

/** Every stored reply of the task, by handoff. Files kept as `.not-captured` are not replies. */
export async function listReplies(folder) {
  const names = await namesIn(folder);
  const replies = [];
  for (const name of names) {
    if (!name.endsWith(`${SUFFIX}.txt`)) continue;
    replies.push({ handoff: name.slice(0, -`${SUFFIX}.txt`.length), text: await readFile(path.join(folder, name), "utf8") });
  }
  return replies;
}

/** Stores a reply whole or not at all. Returns false when another reply is already there. */
export const storeReply = (folder, handoff, text) => createWhole(folder, `${handoff}${SUFFIX}.txt`, text);

/** Keeps a refused reply for the human, under a name that nothing reads back. */
export const keepRefusedReply = async (folder, handoff, text) => (await keepRefused(folder, handoff, SUFFIX, text)).file;

const PLAN_SUFFIX = "-plan-review";
const PLAN_FILE = /^(HX-(?:(?!000)\d{3}|[1-9]\d{3,}))-([0-9a-f]{12})-limit-([1-9]\d*)-plan-review\.txt$/;

/** Every stored plan reply of the task, with its handoff, reviewed task hash prefix, and effective limit. */
export async function listPlanReplies(folder) {
  const names = await namesIn(folder);
  const replies = [];
  for (const name of names) {
    if (!name.endsWith(`${PLAN_SUFFIX}.txt`)) continue;
    const text = await readFile(path.join(folder, name), "utf8");
    const match = name.match(PLAN_FILE);
    if (!match) {
      const handoff = name.match(/^(HX-\d+)-/)?.[1] ?? name;
      replies.push({ handoff, taskHash: null, limit: null, name, invalidName: true, text });
      continue;
    }
    replies.push({ handoff: match[1], taskHash: match[2], limit: Number(match[3]), name, text });
  }
  return replies;
}

/** Stores a plan reply whole under `<handoff>-<taskHash>-limit-<limit>-plan-review.txt`. Returns false if another reply for `handoff` exists. */
export async function storePlanReply(folder, handoff, taskHash, limit, text) {
  const target = `${handoff}-${taskHash}-limit-${limit}${PLAN_SUFFIX}.txt`;
  const existing = (await namesIn(folder)).filter((name) => {
    if (!name.endsWith(`${PLAN_SUFFIX}.txt`) || name === target) return false;
    const match = name.match(PLAN_FILE);
    return (match ? match[1] : name.match(/^(HX-\d+)-/)?.[1]) === handoff;
  });
  if (existing.length > 0) return false;
  return createWhole(folder, target, text);
}

/** Keeps a refused plan reply for the human, under a name that nothing reads back. */
export const keepRefusedPlanReply = (folder, handoff, text) => keepRefused(folder, handoff, PLAN_SUFFIX, text);

export async function namesIn(folder) {
  try {
    return (await readdir(folder)).sort();
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

// The file is written under another name first and then linked, because a link never replaces an
// existing file and never shows a partial one. The draft stays in `draftDir` (by default the
// target folder's parent), so a crash between the two leaves the target folder as it was. A crash
// after the link leaves the draft as a second name of the stored file, so every draft is a new
// file and no earlier one is written to.
async function writeWhole(folder, name, text, { draftDir = path.dirname(folder) } = {}) {
  await mkdir(folder, { recursive: true });
  await mkdir(draftDir, { recursive: true });
  const target = path.join(folder, name);
  const draft = path.join(draftDir, `.draft-${path.basename(folder)}-${randomUUID()}`);
  await writeFile(draft, text, { flag: "wx" });
  try {
    await link(draft, target);
    return "created";
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    // The same text is the same file: a step cut by a crash runs again.
    return (await readFile(target, "utf8")) === text ? "same" : "other";
  } finally {
    await rm(draft, { force: true });
  }
}

export const createWhole = async (folder, name, text, options) => (await writeWhole(folder, name, text, options)) !== "other";
