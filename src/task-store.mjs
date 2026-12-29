// How the workflow writes a task file, and the state it keeps to go on by itself in the middle of a
// round. The state is one file beside the task's stored replies. The task never depends on it:
// without the state, this workflow stops, and anyone else goes on from the task alone.

import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, open, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import path from "node:path";

export const hashOf = (text) => createHash("sha256").update(text).digest("hex");

/**
 * Replaces a file whole: the text goes to a new file in the same folder, which then takes the name.
 * With `expected`, a file that has another content is left alone, and the answer is false. Only the
 * file made here is ever removed: one that a crash leaves behind stays, because a name does not
 * prove whose it is.
 */
export async function replaceFile(file, text, expected = null) {
  await mkdir(path.dirname(file), { recursive: true });
  const target = await realpath(file).catch(() => file);
  const draft = path.join(path.dirname(target), `.${path.basename(target)}.${randomUUID()}.tmp`);
  const made = await open(draft, "wx");
  try {
    await made.writeFile(text).finally(() => made.close());
    if (expected !== null) {
      await chmod(draft, (await stat(target)).mode & 0o7777);
      if (!(await readFile(target)).equals(Buffer.from(expected))) return false;
    }
    await rename(draft, target);
    return true;
  } finally {
    await rm(draft, { force: true });
  }
}

/** The state of the task's current round, or null when there is none that can be read. */
export async function readState(file) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT" || error instanceof SyntaxError) return null;
    throw error;
  }
}

const FIELDS = ["handoff", "kind", "run", "since", "project", "partial", "from", "expected"];

/**
 * What is in the place of the state: `free`, `own` for a state of the workflow, or `foreign`. One that
 * lost a few of its fields is still its own, and only its use is refused.
 */
export async function placeOfState(file) {
  const there = await stat(file).then(() => true, (error) => {
    if (error.code === "ENOENT") return false;
    throw error;
  });
  if (!there) return "free";
  const state = await readState(file);
  return FIELDS.filter((name) => state?.[name] !== undefined).length > FIELDS.length / 2 ? "own" : "foreign";
}

/**
 * Makes one write of the task, in the order that lets a crash be understood: first the state, with the
 * hashes of the task before and after the write, then the task. A state that is null is there already.
 * Returns false, with the task as it was, when it is no longer the text that was read.
 */
export async function commit({ taskFile, stateFile }, { before, after, state }, host) {
  if (state !== null) await host.replaceFile(stateFile, JSON.stringify(state));
  return host.replaceFile(taskFile, after, before);
}
