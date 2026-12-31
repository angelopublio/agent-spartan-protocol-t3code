// Reads what the workflow needs from a Spartan task file and from `AGENTS.md`.
// It only reads: nothing here guesses a value that is missing or malformed. What the workflow
// writes in a task is in task-text.mjs.

import { blankCodeBlocks } from "./route-check.mjs";

const HANDOFF = "HX-(?:(?!000)\\d{3}|[1-9]\\d{3,})";
const ENTRY_FORMS = [
  { kind: "review", form: new RegExp(`^(Plan|Implementation) review ([1-9]\\d*) of ([1-9]\\d*), (${HANDOFF}): (APPROVED|CHANGES_REQUESTED)$`) },
  { kind: "not-counted", form: new RegExp(`^(Plan|Implementation) review not counted, (${HANDOFF}): (BLOCKED)$`) },
  { kind: "arbitration", form: new RegExp(`^(Plan) arbitration, (${HANDOFF}): (APPROVED|CHANGES_REQUESTED|BLOCKED)$`) },
];
const REVIEW_ROLES = ["reviewer", "independent-reviewer"];

export const isHandoffId = (value) => new RegExp(`^${HANDOFF}$`).test(value ?? "");
export const handoffNumber = (id) => Number(id.slice(3));
export const nextHandoffId = (id) => `HX-${String(handoffNumber(id) + 1).padStart(3, "0")}`;

const phaseLabel = (phase) => (phase === "plan" ? "Plan" : "Implementation");

/** The heading that records one review of `phase`. A BLOCKED review is not counted. */
export function reviewHeading({ phase = "implementation", number, limit, handoff, verdict }) {
  const label = phaseLabel(phase);
  return verdict === "BLOCKED"
    ? `### ${label} review not counted, ${handoff}: BLOCKED`
    : `### ${label} review ${number} of ${limit}, ${handoff}: ${verdict}`;
}

/** The record that freezes the limit of a phase that has none yet. */
export const firstLimitRecord = (limit, phase = "implementation") =>
  `- ${phaseLabel(phase)} review limit: ${limit} (source: project \`AGENTS.md\`, \`Review cycles: ${limit}\`, policy: review-v1)`;

// The sections that the protocol asks for and that the workflow reads or writes. `Next Handoff` may
// be left out when no handoff is pending.
const SECTIONS = ["Acceptance Criteria", "Decisions", "Work Completed", "Evidence", "Review", "Blockers", "Next Action"];

/** The lines of a task, the same ones with every code block blank, and where a section is. */
export function outline(text) {
  const lines = text.split(/\r?\n/);
  const visible = blankCodeBlocks(lines, { indented: false });
  // A comment of the frontmatter is no heading.
  const body = lines[0] === "---" ? lines.indexOf("---", 1) + 1 : 0;
  return { lines, visible, find: (title) => findSections(visible, title, body) };
}

/** The text of one section, or an empty one when the task does not have it. */
export function sectionText(text, title) {
  const { lines, find } = outline(text);
  const [found] = find(title);
  return found ? lines.slice(found.start, found.end).join("\n").trim() : "";
}

// A line that starts as one of the forms below has that exact form, or it stops the run. Where it
// starts is told without what Markdown or a quotation puts before its first word. A text in the middle
// of a line is prose.
const QUOTES = "\"'“”‘’";
const startOf = (others) => {
  const marks = new RegExp(`^(?:[\\s>${QUOTES}*_${others}+-]|\\d+[.)])+`);
  return (line) => line.replace(marks, "");
};
const promptStart = startOf("`");
const sectionStart = startOf("`#");
/** Where a line of a summary starts. A label in inline code is only cited. */
export const summaryStart = startOf("#");

// What may stand around a word, and between two of them.
const AROUND = `[*_\`${QUOTES}]*`;
const GAP = `${AROUND}\\s+${AROUND}`;
const ENTRY_START = new RegExp(`^(?:Plan|Implementation)${GAP}(?:review|arbitration)`, "i");
const LIMIT_START = new RegExp(`^(Plan|Implementation)${GAP}review${GAP}limit`, "i");
const ENTRY_END = new RegExp(`HX-\\d+${AROUND}:[\\s*_\`${QUOTES}]*(?:APPROVED?|CHANGES(?:_REQUESTED)?|BLOCKED|PENDING)[\\s#*_\`${QUOTES}]*$`, "i");
const VERDICT = /^Verdict: (?:PENDING|APPROVED|CHANGES_REQUESTED|BLOCKED)\s*$/;
const VERDICT_START = new RegExp(`^Verdict${AROUND}\\s*:`, "i");
// The handoff that a prompt names after its path.
const REFERENCE = `\\([\\s*_\`${QUOTES}]*handoff${GAP}(HX-\\d+)`;
const PROMPT_START = new RegExp(`^Open${GAP}(?:\\./)*([^\\s*\`${QUOTES}]+?)${GAP}${REFERENCE}`, "i");

// Four columns or more are the text that the workflow quotes, or code.
const isIndented = (line) => /^(?: {4}| {0,3}\t)/.test(line);
const isEntryLike = (line) => /^\s*#{1,3}(?!#)/.test(line) || ENTRY_START.test(sectionStart(line));
// Outside `## Review`, prose may start with the name of a review. A heading or the end of an entry may not.
const isLostEntry = (line) => ENTRY_START.test(sectionStart(line)) && /HX-/i.test(line) && (promptStart(line).startsWith("#") || ENTRY_END.test(line));

// The task and the handoff of a prompt that starts at a line, which may go on in the next ones.
function readPrompt(lines, i) {
  const start = sectionStart(lines[i]);
  if (!/^open/i.test(start)) return null;
  const [, path, handoff] = [start, ...lines.slice(i + 1, i + 4)].join("\n").match(PROMPT_START) ?? [];
  return path ? { path, handoff: handoff.toUpperCase() } : null;
}

/** Whether a line of a text would be read as a lost entry or as a prompt, if the task had it. */
export const hasTaskLine = (text) => text.split(/\r?\n/).some((line, i, lines) => isLostEntry(line) || readPrompt(lines, i) !== null);

/** Where the first entry of `## Review` is, or the end of the section. */
export function firstEntry(visible, { start, end }) {
  const first = visible.findIndex((line, i) => i >= start && i < end && line.startsWith("### "));
  return first === -1 ? end : first;
}

/** The lines before the first entry of `## Review` that start as its `Verdict:` line, and whether each one is exact. */
export function findVerdicts(visible, review) {
  return visible
    .slice(review.start, firstEntry(visible, review))
    .flatMap((line, i) => (VERDICT_START.test(sectionStart(line)) ? { at: review.start + i, line: line.trim(), isExact: VERDICT.test(line) } : []));
}

/**
 * `problems` lists everything that keeps the file from being read safely. When it is not empty,
 * the other fields must not be used to decide anything.
 */
export function parseTask(text) {
  const { lines, visible, find } = outline(text);
  const problems = [];
  const meta = readFrontmatter(lines, problems);
  if (!meta) problems.push("The file has no frontmatter.");
  const { handoff_id: accepted, next_handoff_id: proposed } = meta ?? {};
  for (const [field, value] of [["handoff_id", accepted], ["next_handoff_id", proposed]]) {
    if (value !== "none" && !isHandoffId(value)) problems.push(`\`${field}\` is not a handoff identifier or \`none\`.`);
  }

  const sections = {};
  for (const title of SECTIONS) {
    const found = find(title);
    if (found.length !== 1) problems.push(`The file has ${found.length} "## ${title}" sections; expected one.`);
    sections[title] = found[0] ?? { start: 0, end: 0 };
  }
  const { Review: review, Decisions: decisions } = sections;

  const entries = readEntries(visible, review, problems);
  checkEntries(entries, accepted, problems);
  const verdicts = findVerdicts(visible, review);
  for (const { line, isExact } of verdicts) if (!isExact) problems.push(`The line "${line}" is not \`Verdict: <verdict>\`.`);
  if (verdicts.length !== 1) problems.push(`\`## Review\` has ${verdicts.length} \`Verdict:\` lines before its entries; expected one.`);

  const envelopes = find("Next Handoff");
  if (envelopes.length > 1) problems.push(`The file has ${envelopes.length} "## Next Handoff" sections; expected one.`);
  const next = envelopes.length === 1 ? lines.slice(envelopes[0].start, envelopes[0].end) : [];

  const task = {
    meta: meta ?? {},
    entries,
    limits: readLimits(visible.slice(decisions.start, decisions.end), problems),
    envelope: readEnvelope(next),
    next,
    // Every prompt in the file, also in a code block. An entry of the review may quote one, so that section is left out.
    prompts: lines.flatMap((line, i) => ((i >= review.start && i < review.end) || isIndented(line) ? [] : (readPrompt(lines, i) ?? []))),
    problems,
  };
  problems.push(...findLimitConflicts(task, null, "plan"), ...findLimitConflicts(task, null, "implementation"));
  return task;
}

// A field that is there twice, or a line that is no field, blank or comment, would leave what the
// workflow reads apart from what it changes or from what a person reads.
function readFrontmatter(lines, problems) {
  const end = lines.indexOf("---", 1);
  if (lines[0] !== "---" || end === -1) return null;
  // Without a prototype, `__proto__` is a name like any other.
  const fields = Object.create(null);
  for (const line of lines.slice(1, end)) {
    if (/^\s*(?:#.*)?$/.test(line)) continue;
    const [, key, value] = line.match(/^([A-Za-z_][\w-]*):(?:\s+(.*?))?\s*(?:\s#.*)?$/) ?? [];
    if (!key) problems.push(`The frontmatter line "${line.trim()}" is not \`field: value\`.`);
    else if (Object.hasOwn(fields, key)) problems.push(`The frontmatter has \`${key}\` more than once.`);
    else fields[key] = (value ?? "").replace(/^(["'])(.*)\1$/, "$2");
  }
  return fields;
}

// The lines below each `## <title>` heading, up to the next heading of the same or a higher level.
function findSections(visible, title, from = 0) {
  const sections = [];
  let open = null;
  visible.forEach((line, i) => {
    const heading = line.match(/^ {0,3}##?\s+(.*?)(?:\s+#+)?\s*$/);
    if (i < from || !heading) return;
    if (open) open.end = i;
    open = null;
    if (/^ {0,3}##\s/.test(line) && heading[1] === title) sections.push((open = { start: i + 1, end: visible.length }));
  });
  return sections;
}

function readEntries(visible, section, problems) {
  const entries = [];
  visible.forEach((line, i) => {
    // A heading of the first level ends the section, and is no section of a task either.
    const inReview = i >= section.start && (i < section.end || (i === section.end && /^ {0,3}#\s/.test(line)));
    if (inReview ? !isEntryLike(line) : isIndented(line) || !isLostEntry(line)) return;
    const [heading, title] = line.trimEnd().match(/^### (.*)$/) ?? [];
    const entry = inReview && heading ? readEntry(title) : null;
    if (entry) entries.push({ heading, ...entry });
    else problems.push(`The review entry "${line.trim()}" does not follow the format.`);
  });
  return entries;
}

function readEntry(title) {
  for (const { kind, form } of ENTRY_FORMS) {
    const [, phase, ...rest] = title.match(form) ?? [];
    if (!phase) continue;
    const [handoff, verdict] = rest.slice(-2);
    const counted = kind === "review" ? { number: Number(rest[0]), limit: Number(rest[1]) } : {};
    return { kind, phase: phase.toLowerCase(), handoff, verdict, ...counted };
  }
  return null;
}

// Numbers start at 1 in each phase without gaps and identifiers only grow, so an entry that was
// lost from the middle, repeated or renumbered shows.
function checkEntries(entries, accepted, problems) {
  const counts = { plan: 0, implementation: 0 };
  let last = 0;
  for (const { kind, phase, number, limit, handoff, heading } of entries) {
    if (kind === "review") {
      counts[phase] += 1;
      if (number !== counts[phase]) problems.push(`"${heading}" should be number ${counts[phase]} of its phase.`);
      if (number > limit) problems.push(`"${heading}" is beyond its own limit.`);
    }
    if (handoffNumber(handoff) <= last) problems.push(`"${heading}" repeats a handoff or is out of order.`);
    last = handoffNumber(handoff);
  }
  if (last > (isHandoffId(accepted) ? handoffNumber(accepted) : 0)) {
    problems.push(`The last review entry is newer than \`handoff_id\` (${accepted}).`);
  }
}

/**
 * The phase of a limit record and what it says, or null for any other line. It may be an item of any
 * list, and in inline code. `rest` is empty when the record does not start with its exact name.
 */
export function readRecord(line) {
  const phase = sectionStart(line).match(LIMIT_START)?.[1];
  if (!phase) return null;
  const record = line.trim().replace(/^(?:[-*+]|\d+[.)])\s+/, "").replace(/^`(.*)`$/, "$1");
  return { phase: phase.toLowerCase(), rest: record.match(/^(?:Plan|Implementation) review limit(.*)$/)?.[1] ?? "" };
}

// A record that cannot be read is a problem, and keeps `limit: null`.
function readLimits(lines, problems) {
  const limits = [];
  for (const line of lines) {
    const { phase, rest } = readRecord(line) ?? {};
    if (!phase) continue;
    const first = !limits.some((other) => other.phase === phase);
    const change = !first || /source:\s*human override/i.test(rest) || !rest.startsWith(":");
    const read = readLimit(rest, first);
    if (!read) problems.push(`The limit record "${line.trim()}" does not follow the format, or is not the first of its phase.`);
    limits.push({ raw: line.trim(), phase, change, ...(read ?? { limit: null, from: null }) });
  }
  return limits;
}

function readLimit(rest, first) {
  const setting = (value) => (value === "manual" ? value : /^[1-9]\d*$/.test(value) ? Number(value) : null);
  const initial = rest.match(/^: (\S+) \(source: .+, policy: \S+\)\.?$/);
  if (initial && first && setting(initial[1])) return { limit: setting(initial[1]), from: 1 };
  const changed = rest.match(
    /^ change: (\S+) to (\S+), from review ([1-9]\d*) \(source: human override, operator: .+, reason: .+, reviews counted: (\d+), policy: \S+\)\.?$/,
  );
  if (changed && setting(changed[1]) && setting(changed[2])) {
    return { limit: setting(changed[2]), from: Number(changed[3]), previous: setting(changed[1]), counted: Number(changed[4]) };
  }
  return null;
}

/**
 * Where the limits of `phase` contradict each other or the reviews already recorded. A change
 * follows from the limit before it, and never reaches a review that is already counted. `cycles` is
 * the limit when the task records none; without it, only the records are compared.
 */
export function findLimitConflicts(task, cycles = null, phase = "implementation") {
  const problems = [];
  const total = countReviews(task, phase);
  let [previous, counted] = [cycles, 0];
  for (const record of task.limits.filter((one) => one.phase === phase)) {
    if (record.previous !== undefined) {
      const say = (what) => problems.push(`"${record.raw}" ${what}`);
      if (previous !== null && record.previous !== previous) say(`changes the limit from ${record.previous}, and the limit before it is ${previous}.`);
      if (record.counted > total) say(`says ${record.counted} reviews counted, and the task has ${total}.`);
      if (record.counted < counted) say(`says ${record.counted} reviews counted, and the change before it has ${counted}.`);
      if (record.from <= record.counted) say(`applies from review ${record.from}, and ${record.counted} reviews were already counted.`);
      counted = record.counted;
    }
    previous = record.limit;
  }
  for (const { heading, kind, phase: entryPhase, number, limit } of task.entries) {
    if (kind !== "review" || entryPhase !== phase) continue;
    const applied = limitOfReview(task, cycles, number, phase);
    if (applied !== null && applied !== limit) problems.push(`"${heading}" was recorded, and the limit of that review is ${applied} by the limit records.`);
  }
  return problems;
}

// The exact lines of the two blocks of a handoff.
const TITLE = "Recommended execution (human decides):";
const ROLE = "(human-operator|investigator|planner|implementer|reviewer|independent-reviewer|verifier|arbiter)";
const FIELD = /^- (Host|Model and effort|Role|Handoff|Permission|Invocation): (\S.*)$/;
const OPEN = new RegExp(`^Open (\`?)([^\`\\s]+)\\1 \\(handoff (${HANDOFF})\\)\\.$`);
const ACT_AS = new RegExp(`^Act as ${ROLE}\\.(?=\\s|$)`);
// How a line of the prompt's text would start as one of them again, for any value.
const AGAIN = [
  new RegExp(`^(?:Host|Model${GAP}and${GAP}effort|Role|Handoff|Permission|Invocation)${AROUND}\\s*:`, "i"),
  new RegExp(`^Open${GAP}(?:[^\\n]*?|\\S+\\s+)(?:tasks/\\d{4}-|${REFERENCE})`, "i"),
  new RegExp(`^Act${GAP}as${GAP}(?:(?:an?|the)${GAP})?${ROLE}(?![a-z0-9-]|_[a-z0-9])`, "i"),
];

// The fenced blocks of a section, the lines before the first one, and whether the last one is left open.
function readBlocks(lines) {
  const blocks = [];
  const before = [];
  let fence = null;
  for (const line of lines) {
    const mark = line.match(/^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/)?.[1];
    if (fence && mark?.startsWith(fence) && line.trim() === mark) fence = null;
    else if (fence) blocks.at(-1).push(line);
    else if (mark) {
      fence = mark;
      blocks.push([]);
    } else if (blocks.length === 0) before.push(line);
  }
  return { blocks, before, isOpen: fence !== null };
}

// The two blocks of an outstanding proposal: the advisory one, then the prompt. `problem` tells the
// first line that is not in its form, and then no other value may be used.
function readEnvelope(section) {
  const { blocks, isOpen } = readBlocks(section);
  if (blocks.length !== 2 || isOpen) return null;
  const [advisory, prompt] = blocks.map((lines) => lines.map((line) => line.trimEnd()));
  let problem = null;
  const refuse = (what, line) => (problem ??= `${what}: "${line.trim()}".`);

  const fields = {};
  let hasTitle = false;
  for (const line of advisory) {
    const [, name, value] = line.match(FIELD) ?? [];
    if (line === TITLE && !hasTitle && Object.keys(fields).length === 0) hasTitle = true;
    else if (name && !Object.hasOwn(fields, name)) fields[name] = value;
    else if (line !== "") refuse(name ? `The advisory block has "${name}" more than once` : "A line of the advisory block is not `- <Field>: <value>`", line);
  }

  const [first, second = -1] = prompt.flatMap((line, i) => (line === "" ? [] : i));
  const [opens, acts] = [prompt[first] ?? "", prompt[second] ?? ""];
  const [, , path = null, handoff = null] = opens.match(OPEN) ?? [];
  const [, role = null] = acts.match(ACT_AS) ?? [];
  if (!path) refuse("The prompt does not start with `Open <path> (handoff HX-NNN).`", opens);
  if (!role) refuse("The second line of the prompt does not start with `Act as <role>.`", acts);
  prompt.forEach((line, i) => {
    const text = [promptStart(line), ...prompt.slice(i + 1, i + 4)].join("\n");
    if (i > second && AGAIN.some((form) => form.test(text))) refuse("A line of the prompt starts as a part of the handoff", line);
  });
  return { problem, host: fields.Host ?? null, role: fields.Role ?? null, handoff: fields.Handoff ?? null, permission: fields.Permission ?? null, prompt: { text: blocks[1].join("\n").trim(), path, handoff, role } };
}

export const isReviewHandoff = ({ meta }) => meta.next_handoff_id !== "none" && REVIEW_ROLES.includes(meta.next_role);

/** Whether the task waits for its first implementation: its implementer handoff is pending, and it has no implementation entry. */
export const awaitsImplementation = ({ meta, entries }) =>
  isHandoffId(meta.next_handoff_id) && meta.next_role === "implementer" && meta.phase === "implementing" && !entries.some(({ phase }) => phase === "implementation");

// A handoff that was already accepted must be gone from the whole file, whatever its section is called.
function findConsumed({ meta, prompts }, taskPath) {
  const accepted = isHandoffId(meta.handoff_id) ? handoffNumber(meta.handoff_id) : 0;
  const found = prompts.find(({ path, handoff }) => path.toLowerCase() === taskPath.toLowerCase() && handoffNumber(handoff) <= accepted);
  return found ? `The prompt of ${found.handoff} is still in the file, and that handoff was already accepted.` : null;
}

/**
 * Why the pending handoff must not be followed, or null when its three copies agree and it is for
 * the host and the permission asked for. The caller looks at the role.
 */
export function findHandoffProblem(task, { taskPath, host, permission }) {
  const { meta, envelope } = task;
  if (!envelope) return "`## Next Handoff` does not hold exactly two blocks.";
  const { prompt, problem } = envelope;
  if (problem) return problem;
  const id = meta.next_handoff_id;
  if (meta.handoff_id !== "none" && handoffNumber(id) <= handoffNumber(meta.handoff_id)) {
    return `\`next_handoff_id\` (${id}) is not newer than \`handoff_id\` (${meta.handoff_id}).`;
  }
  if (envelope.handoff !== id || prompt.handoff !== id) {
    return `The identifiers disagree: ${id} in the frontmatter, ${envelope.handoff} and ${prompt.handoff} in the handoff.`;
  }
  if (envelope.role !== meta.next_role || prompt.role !== meta.next_role) {
    return `The roles disagree: ${meta.next_role} in the frontmatter, ${envelope.role} and ${prompt.role} in the handoff.`;
  }
  if (envelope.permission !== permission) return `The permission is ${envelope.permission}; expected ${permission}.`;
  if (prompt.path !== taskPath) return `The handoff opens ${prompt.path}, not ${taskPath}.`;
  const named = envelope.host ?? "";
  if (!named.startsWith(host) || /^[\w-]/.test(named.slice(host.length))) {
    return `The handoff names the host "${named}"; the Agent hosts table binds ${host}.`;
  }
  return findConsumed(task, taskPath);
}

/** Whether a line says that what follows it is only a suggestion for other work, which the protocol lets stay. */
export const isSuggestion = (line) => /^non-binding suggestion/i.test(sectionStart(line));

/** What is left of an earlier handoff although none is pending, or null. */
export function findLeftover(task, taskPath) {
  const { next } = task;
  if (/HX-\d/.test(next.join("\n"))) return "No handoff is pending, and `## Next Handoff` still names a handoff.";
  const consumed = findConsumed(task, taskPath);
  if (consumed) return consumed;
  const { blocks, before } = readBlocks(next);
  if (blocks.length === 0) return null;
  // The task's own path, whatever is between it and the word that opens it.
  const reopens = new RegExp(`open${GAP}(?:\\./)*${taskPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "i");
  const suggests = before.some(isSuggestion) && !blocks.some((block) => reopens.test(block.join("\n")));
  return suggests ? null : "No handoff is pending, and `## Next Handoff` still holds a block.";
}

// The value of every line of the `## Spartan tasks` section that has this name.
function readSetting(agentsText, name) {
  const lines = blankCodeBlocks(agentsText.split(/\r?\n/));
  const form = new RegExp(`^(?:[-*+]\\s+)?${name}:\\s*(.*?)\\s*$`);
  return findSections(lines, "Spartan tasks").flatMap(({ start, end }) => lines.slice(start, end).flatMap((line) => line.match(form)?.[1] ?? []));
}

/** `Review cycles` from the `## Spartan tasks` section, or null when it is not one positive integer. */
export function readReviewCycles(agentsText) {
  const values = readSetting(agentsText, "Review cycles");
  return values.length === 1 && /^[1-9]\d*$/.test(values[0]) ? Number(values[0]) : null;
}

/** What may differ from one run of a task to the next, in the order from the narrowest value. */
export const MID_TASK_CHANGES = ["none", "hosts", "hosts and account profile"];

/** `Mid-task changes allowed` from the same section: `none` without a line, or null when it is not one of the values. */
export function readMidTaskChanges(agentsText) {
  const values = readSetting(agentsText, "Mid-task changes allowed");
  if (values.length === 0) return "none";
  return values.length === 1 && MID_TASK_CHANGES.includes(values[0]) ? values[0] : null;
}

/** Who starts the first implementation of a plan that a run approved: the same run, or a person. */
export const IMPLEMENTATION_STARTS = ["automatic", "manual"];

/** `Implementation start` from the same section: `manual` without a line, or null when it is not one of the values. */
export function readImplementationStart(agentsText) {
  const values = readSetting(agentsText, "Implementation start");
  if (values.length === 0) return "manual";
  return values.length === 1 && IMPLEMENTATION_STARTS.includes(values[0]) ? values[0] : null;
}

/** The limit of `phase` that applies to review `number`; null when it cannot be told. */
export function limitOfReview(task, cycles, number, phase = "implementation") {
  const records = task.limits.filter((one) => one.phase === phase);
  if (records.some(({ limit }) => limit === null)) return null;
  return records.findLast(({ from }) => from <= number)?.limit ?? cycles;
}

/** The latest limit of `phase`, whatever review it applies from; null when it cannot be told. */
export function latestLimit(task, cycles, phase = "implementation") {
  const records = task.limits.filter((one) => one.phase === phase);
  return records.length === 0 ? cycles : records.at(-1).limit;
}

export const countReviews = (task, phase = "implementation") =>
  task.entries.filter((entry) => entry.kind === "review" && entry.phase === phase).length;

/** Whether another review of `phase` fits once `counted` reviews are counted. Never with a missing or manual limit. */
export function anotherReviewFits(task, cycles, counted, phase = "implementation") {
  const limits = [latestLimit(task, cycles, phase), limitOfReview(task, cycles, counted + 1, phase)];
  return limits.every((limit) => Number.isInteger(limit) && counted < limit);
}

/**
 * Whether the only difference between two versions of a task is one added entry that changes the
 * implementation limit from a review after `number` on, and that agrees with the rest of the task and
 * with `cycles`, the limit when the task records none.
 */
export function isOnlyLaterLimitChange(before, after, number, cycles) {
  const [old, now] = [before, after].map((text) => text.split("\n"));
  let head = 0;
  while (head < old.length && old[head] === now[head]) head += 1;
  const added = now.length - old.length;
  if (added < 1 || old.slice(head).join("\n") !== now.slice(head + added).join("\n")) return false;
  if (now.slice(head, head + added).filter((line) => line.trim() !== "").length !== 1) return false;

  const task = parseTask(after);
  const { limits } = task;
  const oldLimits = parseTask(before).limits;
  const change = limits.at(-1);
  return (
    task.problems.length === 0 &&
    findLimitConflicts(task, cycles).length === 0 &&
    limits.length === oldLimits.length + 1 &&
    oldLimits.every(({ raw }, i) => raw === limits[i].raw) &&
    change.phase === "implementation" &&
    change.change &&
    change.limit !== null &&
    change.from > number
  );
}
