// A synthetic project with one Spartan task, in a temporary folder.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, cp, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { createProfileRecord } from "../../src/account-profiles.mjs";
import { ensureDirectGit } from "./git-path.mjs";

const run = promisify(execFile);
const TASK_FILE = "0002-last-items.md";
export const TASK_PATH = `spartan/tasks/${TASK_FILE}`;
export const DEFAULT_INSTANCES = { Codex: "codex-instance", "Claude Code": "claude-instance" };
export const DEFAULT_PROFILES = { default: "example", profiles: { example: DEFAULT_INSTANCES } };
export const FREEZE = "- Implementation review limit: 3 (source: project `AGENTS.md`, `Review cycles: 3`, policy: review-v1)";
/** A change of the limit. Unless told otherwise, it was added while the review before `review` was going on. */
export const limitChange = (from, to, review, counted = Math.max(0, review - 2)) =>
  `- Implementation review limit change: ${from} to ${to}, from review ${review} (source: human override, operator: owner, reason: test, reviews counted: ${counted}, policy: review-v1)`;

export const git = async (folder, ...args) => {
  await ensureDirectGit();
  const identity = ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false"];
  return (await run("git", ["-C", folder, ...identity, ...args])).stdout.trim();
};

export const agentsFile = ({
  cycles = "3",
  profile = "example",
  implementer = `Claude Code | ${profile} | claude-opus-5 | high`,
  reviewer = `Codex | ${profile} | model-astra | medium`,
} = {}) => `# Example

## Agent hosts

| Binding | Host | Account profile | Model | Effort |
| --- | --- | --- | --- | --- |
| implementer | ${implementer} |
| reviewer.implementation | ${reviewer} |

## Spartan tasks

Storage: external
Review cycles: ${cycles}
`;

export function envelope(handoff, { role = "reviewer", permission = "read-only", host = "Codex", taskPath = TASK_PATH, prompt = null } = {}) {
  const text = `Open \`${taskPath}\` (handoff ${handoff}).

Act as ${role}. Review the implementation against the plan.

Return the structured result. Write nothing.`;
  return `\`\`\`text
Recommended execution (human decides):
- Host: ${host} (bound by the repository)
- Model and effort: model-astra at medium effort
- Role: ${role}
- Handoff: ${handoff}
- Permission: ${permission}
- Invocation: \`$spartan\`, passing the prompt block below as the argument
\`\`\`

\`\`\`text
${prompt ?? text}
\`\`\``;
}

/** The text of a task whose implementation is waiting for its first review, unless told otherwise. */
export function taskText(options = {}) {
  const {
    status = "active",
    type = "implementation",
    accepted = "HX-003",
    next = "HX-004",
    role = "reviewer",
    limits = [],
    entries = [],
    handoff = next === "none" ? "No handoff is pending." : envelope(next, { role }),
    verdict = entries.at(-1)?.match(/[A-Z_]+$/)?.[0] ?? "PENDING",
    details = "Adopted, not written here.\n\n- Finding with `code` and a list.\n\nExecution: Codex, model-astra, medium effort, vendor OpenAI.",
    criteria = ["- [ ] A1. It returns the last items.", "- [ ] A2. A test covers it."],
    evidence = "- `npm test`: 1 passed.",
    blockers = "None.",
  } = options;
  return `---
protocol: "1.4.0"
id: last-items
status: ${status}
phase: reviewing # planning | implementing | reviewing | verifying | complete
task_type: ${type}
current_role: implementer
next_role: ${role}
updated_at: 2026-01-02
handoff_id: ${accepted}
next_handoff_id: ${next}
---

# Last items

## Objective

Return the last items of a list.

## Acceptance Criteria

${criteria.join("\n")}

## Decisions

- **D1.** Keep it small.
  - Plan review limit: 3 (source: project \`AGENTS.md\`, \`Review cycles: 3\`, policy: review-v1)
${limits.map((line) => `${line}\n`).join("")}
## Work Completed

- First version.

## Evidence

${evidence}

## Review

Verdict: ${verdict}

The review headings below are protected state.

### Plan review 1 of 3, HX-002: APPROVED

${details}
${entries.map((heading) => `\n${heading}\n\n${details}\n`).join("")}
## Blockers

${blockers}

## Next Action

Review the implementation.

## Next Handoff

${handoff}
`;
}

const FIRST = `export const lastItems = (list, count) => list.slice(-count);\n`;
export const CORRECTED = `export const lastItems = (list, count) => (count === 0 ? [] : list.slice(-count));\n`;

let template = null;
let copiesRoot = null;

/** Temporary parent folder for review copies in tests, cleaned up on process exit. */
export function testCopiesRoot() {
  copiesRoot ??= realpath(os.tmpdir())
    .then((tmp) => mkdtemp(path.join(tmp, "spartan-copies-")))
    .then((dir) => {
      process.once("exit", () => run("rm", ["-rf", dir]).catch(() => {}));
      return dir;
    });
  return copiesRoot;
}

async function makeTemplate() {
  await ensureDirectGit();
  const folder = await mkdtemp(path.join(await realpath(os.tmpdir()), "spartan-template-"));
  const repository = path.join(folder, "code");
  await mkdir(path.join(repository, "src"), { recursive: true });
  await run("git", ["init", "-q", "-b", "main", repository]);
  await writeFile(path.join(repository, "AGENTS.md"), agentsFile());
  await writeFile(path.join(repository, ".gitignore"), "node_modules/\n");
  await writeFile(path.join(repository, "src/other.mjs"), "export const other = 1;\n");
  await writeFile(path.join(repository, "src/last-items.mjs"), "export const lastItems = () => [];\n");
  await git(repository, "add", ".");
  await git(repository, "commit", "-qm", "base");
  process.once("exit", () => run("rm", ["-rf", folder]).catch(() => {}));
  return folder;
}

/** Makes the project. `t` removes it when the test ends. */
export async function makeProject(t, { task = {}, worktree = false, agents = null } = {}) {
  template ??= makeTemplate();
  const folder = await mkdtemp(path.join(await realpath(os.tmpdir()), "spartan-test-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  await cp(await template, folder, { recursive: true });
  let repository = path.join(folder, "code");
  if (worktree) {
    await git(repository, "worktree", "add", "-q", "-b", "feature", path.join(folder, "tree"));
    repository = path.join(folder, "tree");
  }
  if (agents !== null) await writeFile(path.join(repository, "AGENTS.md"), agents);
  // The work under review is not committed: one changed file, one staged and one untracked.
  await writeFile(path.join(repository, "src/last-items.mjs"), FIRST);
  await writeFile(path.join(repository, "src/staged.mjs"), "export const staged = true;\n");
  await git(repository, "add", "src/staged.mjs");
  await writeFile(path.join(repository, "src/new.mjs"), "export const fresh = true;\n");
  await mkdir(path.join(repository, "node_modules/dependency"), { recursive: true });
  await writeFile(path.join(repository, "node_modules/dependency/index.js"), "// needed by the checks\n");

  const opsRoot = path.join(folder, "ops");
  const taskFile = path.join(opsRoot, TASK_PATH);
  const repliesFolder = path.join(opsRoot, ".spartan-t3code/0002");
  const stateFile = path.join(opsRoot, ".spartan-t3code/0002-state.json");
  const profileFile = path.join(opsRoot, ".spartan-t3code/0002-account-profile.json");
  const runProfileFile = path.join(opsRoot, ".spartan-t3code/0002-run.json");
  await mkdir(path.dirname(taskFile), { recursive: true });
  await writeFile(taskFile, taskText(task));
  const shared = await realpath(path.join(folder, "code/.git"));
  const hash = createHash("sha256").update(shared).digest("hex").slice(0, 12);
  const copy = path.join(await testCopiesRoot(), `code-${hash}`);
  t.after(() => rm(copy, { recursive: true, force: true }));
  await appendFile(path.join(folder, "code/.git/config"), `[spartan]\n\topsRoot = ${opsRoot}\n`);

  const replyFile = (handoff) => path.join(repliesFolder, `${handoff}-implementation-review.txt`);
  return {
    folder,
    repository,
    opsRoot,
    taskFile,
    repliesFolder,
    stateFile,
    profileFile,
    runProfileFile,
    readState: async () => JSON.parse(await readFile(stateFile, "utf8")),
    changeState: async (change) => writeFile(stateFile, JSON.stringify(change(JSON.parse(await readFile(stateFile, "utf8"))))),
    readProfileRecord: async () => JSON.parse(await readFile(profileFile, "utf8")),
    readRunProfile: async () => JSON.parse(await readFile(runProfileFile, "utf8")),
    copy,
    input: { repository, task: "0002" },
    replyFile,
    readTask: () => readFile(taskFile, "utf8"),
    writeTask: (text) => writeWhole(taskFile, text),
    changeTask: async (change) => writeWhole(taskFile, change(await readFile(taskFile, "utf8"))),
    replies: async () => (await readdir(repliesFolder).catch(() => [])).sort(),
    async storeReply(handoff, verdict, options = {}) {
      await mkdir(repliesFolder, { recursive: true });
      await writeFile(replyFile(handoff), replyText(handoff, verdict, options));
      if (options.withProfile !== false) {
        const alias = options.profileAlias ?? "example";
        const instances = options.profileInstances ?? DEFAULT_INSTANCES;
        const bindings = options.profileBindings ?? {
          "reviewer.implementation": { host: "Codex", instanceId: instances.Codex },
          implementer: { host: "Claude Code", instanceId: instances["Claude Code"] },
        };
        await createProfileRecord(profileFile, { taskPath: TASK_PATH, alias, bindings }).catch(() => {});
      }
    },
  };
}

export async function writeWhole(file, text) {
  await writeFile(`${file}.new`, text);
  await rename(`${file}.new`, file);
}

export const replyText = (handoff, verdict, { execution = "Codex, model-astra, medium, OpenAI", body = "Findings: see above." } = {}) =>
  `${body}

SPARTAN-HANDOFF: ${handoff}
SPARTAN-EXECUTION: ${execution}
SPARTAN-VERDICT: ${verdict}
`;

/** Adds a line to `## Decisions`, as the human does to change the limit. */
export const addDecision = (line) => (text) => text.replace("\n## Work Completed", `${line}\n\n## Work Completed`);
export const headingsOf = (text) => text.split("\n").filter((line) => line.startsWith("### Implementation"));
