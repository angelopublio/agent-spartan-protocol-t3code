// The original checkout: a fingerprint of everything a round must leave alone, and the
// disposable copy a reviewer works in.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { appendFile, chmod, copyFile, cp, lstat, mkdir, readdir, readFile, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { namesIn } from "./replies.mjs";

const run = promisify(execFile);
const AT_ONCE = 32;
const MARKER = "spartan-review-copy";
const markerText = (projectHash) => `Disposable. Its contents are replaced before each review.\nproject: ${projectHash}\n`;
const COPY_OPS_ROOT = ".spartan-ops";
// Settings that change how Git reads the working files. Remotes, hooks and the rest stay behind.
const KEPT_SETTINGS = ["core.autocrlf", "core.eol", "core.filemode", "core.ignorecase", "core.symlinks", "core.precomposeunicode"];

/** Runs Git in `folder` alone: no variable of the caller points it at another repository. */
export async function git(folder, ...args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  const { stdout } = await run("git", ["-C", folder, ...args], {
    env: { ...env, GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" },
    maxBuffer: 256 * 1024 * 1024,
  });
  return stdout;
}

/** The value of a setting in the repository's own configuration, or null. Git's other scopes do not count. */
export async function gitSetting(folder, name) {
  try {
    return (await git(folder, "config", "--local", "--get", name)).trim() || null;
  } catch (error) {
    if (error.code === 1) return null;
    throw error;
  }
}

const digest = (value) => createHash("sha256").update(value).digest("hex");
export const projectHashFromCommonDir = (shared) => digest(shared).slice(0, 12);
export async function projectHashOf(repository) {
  const shared = await realFolder(path.resolve(repository, (await git(repository, "rev-parse", "--git-common-dir")).trimEnd()));
  return projectHashFromCommonDir(shared);
}
const records = (output) => output.split("\0").filter(Boolean);

async function mapInBatches(items, change) {
  const results = [];
  for (let i = 0; i < items.length; i += AT_ONCE) results.push(...(await Promise.all(items.slice(i, i + AT_ONCE).map(change))));
  return results;
}

const listTracked = async (repository) => [...new Set(records(await git(repository, "ls-files", "-z")))];
const listUntracked = async (repository) => records(await git(repository, "ls-files", "--others", "--exclude-standard", "-z"));

/** The files that differ from `HEAD`, staged or not, and the untracked ones that Git does not ignore. */
export async function listUncommitted(repository) {
  const entries = records(await git(repository, "status", "--porcelain", "-z", "--untracked-files=all", "--no-renames"));
  return entries.map((entry) => entry.slice(3));
}

// Content, kind and executable bit: what Git would see.
async function fileState(folder, name) {
  const file = path.join(folder, name);
  try {
    const stat = await lstat(file);
    if (stat.isSymbolicLink()) return `link ${await readlink(file)}`;
    if (!stat.isFile()) return "not a file";
    return `${stat.mode & 0o100 ? "executable" : "file"} ${digest(await readFile(file))}`;
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return "absent";
    throw error;
  }
}

async function filesState(folder, names) {
  const states = await mapInBatches(names, (name) => fileState(folder, name));
  return digest(JSON.stringify(names.map((name, i) => [name, states[i]])));
}

/** Every ref of the repository and what it points to, except the ones T3 Code writes for itself. */
async function readRefs(repository) {
  const refs = await git(repository, "for-each-ref", "--format=%(refname) %(objectname) %(symref)");
  return digest(refs.split("\n").filter((ref) => !/^refs\/(t3|t3code)\//.test(ref)).join("\n"));
}

async function readHead(repository) {
  const branch = await git(repository, "symbolic-ref", "--quiet", "HEAD").catch(() => "detached");
  const commit = await git(repository, "rev-parse", "--verify", "--quiet", "HEAD").catch(() => "none");
  return `${branch.trim()} ${commit.trim()}`;
}

/** What an implementer round may not move: HEAD and every ref but T3 Code's own. */
async function readRefState(repository) {
  const [head, refs] = await Promise.all([readHead(repository), readRefs(repository)]);
  return { head, refs };
}

/**
 * A nested repository has state of its own that this fingerprint would not see, so a checkout
 * that holds one is not supported. Returns its path, or null.
 */
export async function findNestedRepository(repository) {
  const link = records(await git(repository, "ls-files", "--stage", "-z")).find((entry) => entry.startsWith("160000 "));
  return link?.split("\t")[1] ?? (await listUntracked(repository)).find((name) => name.endsWith("/")) ?? null;
}

/**
 * The original as it is now. The task is kept as text, because one change to it can be allowed. The stored
 * replies are the ones of `repliesFolder` and, when it is given, of `planRepliesFolder`.
 */
export async function readOriginal({ repository, taskFile, repliesFolder, planRepliesFolder = null, ignoreReplies = [] }) {
  // One entry of the index is `<flag> <mode> <object> <stage>\t<name>`.
  const entries = await git(repository, "ls-files", "--stage", "-v", "-z");
  const names = [...new Set(records(entries).map((entry) => entry.slice(entry.indexOf("\t") + 1)))];
  const repliesIn = async (folder) => filesState(folder, (await namesIn(folder)).filter((name) => !ignoreReplies.includes(name)));
  const [{ head, refs }, tracked, untracked, task, ...replies] = await Promise.all([
    readRefState(repository),
    filesState(repository, names),
    listUntracked(repository).then((names) => filesState(repository, names)),
    readFile(taskFile, "utf8"),
    ...[repliesFolder, planRepliesFolder].filter(Boolean).map(repliesIn),
  ]);
  return { head, refs, index: digest(entries), tracked, untracked, task, replies: replies.join(" ") };
}

const PARTS = {
  head: "HEAD",
  refs: "a Git ref",
  index: "the index",
  tracked: "a tracked file",
  untracked: "an untracked file",
  task: "the task file",
  replies: "the stored replies",
};

/** The parts of the original that are the project itself. */
export const PROJECT = ["head", "refs", "index", "tracked", "untracked"];

/** The parts of the original that differ, by name, among the ones asked for. */
export const changedParts = (before, now, parts = Object.keys(PARTS)) =>
  parts.filter((part) => before[part] !== now[part]).map((part) => PARTS[part]);

const listReviewed = async (repository) => [...(await listTracked(repository)), ...(await listUntracked(repository))];

/** The files under review that the copy no longer holds as it was made. `turned` is what `makeCopy` returned. */
export async function changedInCopy(repository, copy, turned) {
  const names = await listReviewed(repository);
  const made = (name) => (Object.hasOwn(turned, name) ? `link ${turned[name]}` : fileState(repository, name));
  const same = await mapInBatches(names, async (name) => (await made(name)) === (await fileState(copy, name)));
  return names.filter((_, i) => !same[i]);
}

/**
 * Makes `copy` a repository of its own with the checkout as it is now, ignored files included, so
 * that the project's checks run there. It shares nothing with the original: no Git directory, no
 * worktree record, no remote, no hook, and no link that leads back. Returns the files under review
 * that are not as in the original for that reason: links, by name, with where they lead now.
 */
export async function makeCopy({ repository, copy, projectHash = null, taskFile, taskPath }) {
  const hash = projectHash ?? (await projectHashOf(repository));
  const gitFolder = path.join(copy, ".git");
  await emptyCopy(copy, gitFolder, hash);
  await writeFile(path.join(gitFolder, MARKER), markerText(hash));
  const format = (await git(repository, "rev-parse", "--show-object-format")).trim();
  await git(copy, "init", "--quiet", "--template=", `--object-format=${format}`);
  const copiedOps = path.join(copy, await findFreeName(repository));
  await copyHistory(repository, gitFolder);
  await appendFile(path.join(gitFolder, "info/exclude"), `\n/${path.basename(copiedOps)}/\n`);
  await copyRefs(repository, copy);

  for (const [name, value] of Object.entries(await readKeptSettings(repository))) await git(copy, "config", name, value);
  await git(copy, "config", "spartan.opsRoot", copiedOps);

  const links = await copyTree(repository, copy);
  const task = path.join(copiedOps, taskPath);
  await mkdir(path.dirname(task), { recursive: true });
  await copyFile(taskFile, task);
  if (links.length === 0) return {};

  const shared = path.resolve(repository, (await git(repository, "rev-parse", "--git-common-dir")).trimEnd());
  const opsRoot = taskFile.slice(0, -taskPath.length - 1);
  const places = [[repository, copy], [opsRoot, copiedOps], [await realpath(shared), gitFolder]];
  const turned = await turnLinks(repository, copy, links, places);
  const reviewed = new Set(await listReviewed(repository));
  return Object.fromEntries(Object.entries(turned).filter(([name]) => reviewed.has(name)));
}

// The copied task gets a folder for itself, with a name that the project does not have in any case.
async function findFreeName(repository) {
  const tracked = (await listTracked(repository)).map((name) => name.split("/")[0]);
  const taken = new Set([...(await namesIn(repository)), ...tracked].map((name) => name.toLowerCase()));
  let name = COPY_OPS_ROOT;
  for (let i = 2; taken.has(name); i += 1) name = `${COPY_OPS_ROOT}-${i}`;
  return name;
}

// The last value of a setting that is there more than once is the one Git uses.
async function readKeptSettings(repository) {
  const all = records(await git(repository, "config", "--list", "-z")).map((entry) => entry.split("\n"));
  return Object.fromEntries(all.filter(([name, value]) => KEPT_SETTINGS.includes(name) && value !== undefined));
}

const lstatIfPresent = (target) => lstat(target).catch((error) => (error.code === "ENOENT" ? null : Promise.reject(error)));

/**
 * Throws when `copy` is a symbolic link, is not a folder, or is non-empty without a regular
 * `.git/spartan-review-copy` marker proving ownership by `projectHash`. Repairs nothing.
 */
export async function checkCopyFolder(copy, projectHash) {
  const stat = await lstatIfPresent(copy);
  if (!stat) return;
  if (stat.isSymbolicLink()) throw new Error(`${copy} is a symbolic link and cannot be used as a review copy.`);
  if (!stat.isDirectory()) throw new Error(`${copy} is not a folder.`);
  const names = await namesIn(copy);
  if (names.length === 0) return;
  if (typeof projectHash !== "string" || projectHash === "") throw new Error(`Expected a project hash to verify ${copy}.`);

  const gitFolder = path.join(copy, ".git");
  const gitStat = await lstatIfPresent(gitFolder);
  if (!gitStat) throw new Error(`${copy} is not empty and was not made by a review.`);
  if (gitStat.isSymbolicLink()) throw new Error(`${gitFolder} is a symbolic link and cannot be cleared as a review copy.`);
  if (!gitStat.isDirectory()) throw new Error(`${copy} is not empty and was not made by a review.`);

  const marker = path.join(gitFolder, MARKER);
  const markerStat = await lstatIfPresent(marker);
  if (!markerStat) throw new Error(`${copy} is not empty and was not made by a review.`);
  if (markerStat.isSymbolicLink()) throw new Error(`${marker} is a symbolic link and cannot prove ownership of the review copy.`);
  if (!markerStat.isFile()) throw new Error(`${marker} is not a regular file.`);
  if ((await readFile(marker, "utf8")) !== markerText(projectHash)) {
    throw new Error(`${copy} belongs to another project or has an invalid review-copy marker.`);
  }
}

// Only a folder that is empty or that an earlier review of this project made is ever cleared.
async function emptyCopy(copy, gitFolder, projectHash) {
  await checkCopyFolder(copy, projectHash);
  const stat = await lstatIfPresent(copy);
  if (!stat) await mkdir(copy, { recursive: true });
  await checkCopyFolder(copy, projectHash);
  const names = await namesIn(copy);
  if (names.length === 0) {
    await mkdir(gitFolder);
    return;
  }
  for (const name of names) if (name !== ".git") await rm(path.join(copy, name), { recursive: true, force: true });
  for (const name of await namesIn(gitFolder)) {
    if (name !== MARKER) await rm(path.join(gitFolder, name), { recursive: true, force: true });
  }
}

// Objects are copied whole, because staged content belongs to no commit. The index is per worktree.
async function copyHistory(repository, gitFolder) {
  const at = async (name) => path.resolve(repository, (await git(repository, "rev-parse", "--git-path", name)).trimEnd());
  const objects = await at("objects");
  // A link in it is copied as what it leads to, so that nothing below is written through it.
  await cp(objects, path.join(gitFolder, "objects"), { recursive: true, dereference: true, mode: constants.COPYFILE_FICLONE });
  const alternates = path.join(gitFolder, "objects/info/alternates");
  const borrowed = await readFile(alternates, "utf8").catch(() => null);
  if (borrowed !== null) {
    // A relative path here is relative to the folder of objects it came from.
    const found = borrowed.split("\n").filter(Boolean).map((line) => path.resolve(objects, line));
    await chmod(alternates, 0o644);
    await writeFile(alternates, `${found.join("\n")}\n`);
  }

  const index = await at("index");
  const beside = (await namesIn(path.dirname(index))).filter((name) => name.startsWith("sharedindex."));
  const files = [index, ...beside.map((name) => path.join(path.dirname(index), name)), await at("shallow"), await at("info/exclude")];
  await mkdir(path.join(gitFolder, "info"), { recursive: true });
  for (const file of files) {
    const target = path.join(gitFolder, path.basename(file) === "exclude" ? "info/exclude" : path.basename(file));
    await copyFile(file, target).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

async function copyRefs(repository, copy) {
  const refs = (await git(repository, "for-each-ref", "--format=%(refname) %(objectname)")).split("\n").filter(Boolean);
  for (const ref of refs) {
    if (/^refs\/(t3|t3code)\//.test(ref)) continue;
    const [name, object] = ref.split(" ");
    const file = path.join(copy, ".git", name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `${object}\n`);
  }
  const [branch, commit] = (await readHead(repository)).split(" ");
  await writeFile(path.join(copy, ".git/HEAD"), branch === "detached" ? `${commit}\n` : `ref: ${branch}\n`);
}

// A `.git` at any depth stays behind: an ignored worktree inside the checkout has one that leads
// back to the original. Returns the names of the links, which are copied as they are.
async function copyTree(source, target, below = "") {
  const entries = (await readdir(path.join(source, below), { withFileTypes: true })).filter(({ name }) => name !== ".git");
  const links = [];
  await mapInBatches(entries.filter((entry) => !entry.isDirectory()), async (entry) => {
    const name = path.join(below, entry.name);
    const [old, copied] = [path.join(source, name), path.join(target, name)];
    if (entry.isSymbolicLink()) {
      await symlink(await readlink(old), copied);
      links.push(name);
    } else if (entry.isFile()) {
      await copyFile(old, copied, constants.COPYFILE_FICLONE);
    }
  });
  for (const entry of entries.filter((candidate) => candidate.isDirectory())) {
    const name = path.join(below, entry.name);
    await mkdir(path.join(target, name), { recursive: true });
    links.push(...(await copyTree(source, target, name)));
  }
  return links;
}

/**
 * Turns each link of the copy that leads into the original to the same place in the copy, and
 * returns what it wrote, by name. Every other link stays as it is. `places` pairs the folders of the
 * original with theirs in the copy.
 */
async function turnLinks(repository, copy, links, places) {
  const inCopy = (place) => {
    const [from, to] = places.find(([folder]) => place === folder || place.startsWith(`${folder}/`)) ?? [];
    return from ? path.join(to, path.relative(from, place)) : null;
  };
  const turned = {};
  for (const name of links) {
    const link = path.join(copy, name);
    if (inCopy(await findPlace(link)) === null) continue;
    // A relative link may lead into the original only from the copy's folder.
    const place = await findPlace(path.join(repository, name));
    turned[name] = inCopy(place) ?? place;
    await rm(link);
    await symlink(turned[name], link);
  }
  return turned;
}

// Where a path ends once every link on the way is followed. Writing through a link to nothing makes
// the file there, so a path that leads to nothing yet has a place too.
async function findPlace(file) {
  const whole = await realpath(file).catch(() => null);
  if (whole !== null) return whole;
  let place = "/";
  let hops = 0;
  const left = file.split("/");
  while (left.length > 0) {
    const next = path.join(place, left.shift());
    const found = await realpath(next).catch(() => null);
    const leads = found === null ? await readlink(next).catch(() => null) : null;
    if (leads === null) place = found ?? next;
    else if ((hops += 1) > 40) return next; // It only leads to itself.
    else {
      if (path.isAbsolute(leads)) place = "/";
      left.unshift(...leads.split("/"));
    }
  }
  return place;
}

/** The path of the copied task file inside `copy`. */
export async function copiedTaskFile(copy, taskPath) {
  const opsRoot = (await git(copy, "config", "spartan.opsRoot")).trimEnd();
  return path.join(opsRoot, taskPath);
}

/** Why `copy` cannot hold a reviewer's copy, or null. All folders are real paths. */
export function findCopyProblem(copy, { repository, opsRoot }) {
  const within = (folder) => copy === folder || copy.startsWith(`${folder}/`);
  const around = (folder) => folder.startsWith(`${copy}/`);
  for (const folder of [repository, opsRoot]) {
    if (within(folder) || around(folder)) return `${copy} must be outside the code repository and the operations root.`;
  }
  return null;
}

export const realFolder = async (folder) => {
  const found = await realpath(folder);
  if (!(await lstat(found)).isDirectory()) throw new Error(`${folder} is not a folder.`);
  return found;
};
