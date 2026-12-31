// How the workflow writes a file that a person or another tool may also write: whole, and only over
// the text that was read.

import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, open, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import path from "node:path";

export const hashOf = (text) => createHash("sha256").update(text).digest("hex");

/**
 * Replaces a file whole: the text goes to a new file in the same folder, which then takes the name.
 * With `expected`, a file that has another content is left alone, and the answer is false, and a
 * symbolic link stays one, because the file it leads to is the one that was read. Without it, nothing
 * was compared, so a link itself is replaced and the file it leads to is never written. Only the file
 * made here is ever removed: one that a crash leaves behind stays, because a name does not prove whose
 * it is.
 */
export async function replaceFile(file, text, expected = null) {
  await mkdir(path.dirname(file), { recursive: true });
  const target = expected === null ? file : await realpath(file).catch(() => file);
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
