// Atomic replacement of a task file on disk.

import assert from "node:assert/strict";
import { chmod, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { replaceFile } from "../src/task-store.mjs";

test("a file is replaced whole, only when it is the one that was read", async (t) => {
  const folder = await mkdtemp(path.join(await realpath(os.tmpdir()), "spartan-store-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const file = path.join(folder, "task.md");
  await writeFile(file, "first");
  await chmod(file, 0o640);
  // Files of others, also with a name like the one of a draft.
  const others = [".other.md.1.tmp", ".task.md.0b0e7a52-6f0c-4c53-9d2e-2f1f0a1f7c11.tmp", ".task.md.editor.tmp", ".task.md.swp", "task.md.tmp"];
  for (const name of others) await writeFile(path.join(folder, name), "not ours");
  const contents = async () => Promise.all(others.map((name) => readFile(path.join(folder, name), "utf8")));
  assert.equal(await replaceFile(file, "second", "first"), true);
  assert.equal(await readFile(file, "utf8"), "second");
  assert.equal((await stat(file)).mode & 0o777, 0o640);
  assert.equal(await replaceFile(file, "third", "first"), false);
  assert.equal(await readFile(file, "utf8"), "second");
  assert.deepEqual((await readdir(folder)).sort(), [...others, "task.md"].sort(), "no draft is left, and nothing else is gone");
  assert.deepEqual(await contents(), others.map(() => "not ours"));
  await assert.rejects(replaceFile(path.join(folder, "gone.md"), "text", "text"), { code: "ENOENT" });
  assert.equal((await readdir(folder)).length, others.length + 1, "a write that fails leaves no draft either");
  const link = path.join(folder, "link.md");
  await symlink(file, link);
  assert.equal(await replaceFile(link, "fourth", "second"), true);
  assert.equal(await readFile(file, "utf8"), "fourth", "a link stays a link");
  assert.equal(await replaceFile(link, "fifth"), true);
  assert.equal(await readFile(link, "utf8"), "fifth");
  assert.equal(await readFile(file, "utf8"), "fourth", "a write that compares nothing replaces the link, and not what it leads to");
});
