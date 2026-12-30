// Every `spartan.*` setting comes only from the repository's own Git configuration, and a
// setting that is a path is absolute. The user's own Git configuration is a temporary one here.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { prepare } from "../src/work.mjs";
import { git, makeProject, testCopiesRoot } from "./support/project.mjs";

const HOST = { reviewCopiesFolder: testCopiesRoot };
// Each key, what `prepare` makes of its value, and what a run says without it.
const KEYS = {
  opsRoot: { path: true, read: ({ taskFile }, { opsRoot }) => taskFile.startsWith(`${opsRoot}/`) },
  t3Command: { path: true, optional: true, read: ({ command }) => command === "/opt/t3" },
};

let home;
const { HOME, XDG_CONFIG_HOME } = process.env;
before(async () => {
  home = await mkdtemp(path.join(await realpath(os.tmpdir()), "spartan-home-"));
  Object.assign(process.env, { HOME: home, XDG_CONFIG_HOME: home });
});
after(async () => {
  Object.assign(process.env, { HOME, ...(XDG_CONFIG_HOME === undefined ? {} : { XDG_CONFIG_HOME }) });
  await rm(home, { recursive: true, force: true });
});

describe("each spartan.* setting", () => {
  for (const [key, { path: isPath = false, optional = false, read }] of Object.entries(KEYS)) {
    const name = `spartan.${key}`;
    const project = async (t) => {
      const made = await makeProject(t);
      await git(made.repository, "config", "spartan.t3Command", "/opt/t3");
      return made;
    };
    const says = (setup, reason) => (assert.equal(setup.stop?.code, "settings", JSON.stringify(setup)), assert.match(setup.stop.reason, reason));

    it(`${name}: is read from the repository, also from a linked worktree`, async (t) => {
      const made = await project(t);
      assert.ok(read(await prepare(made.input, HOST), made));
      const tree = path.join(made.folder, "tree");
      await git(made.repository, "worktree", "add", "-q", tree);
      assert.ok(read(await prepare({ ...made.input, repository: tree }, HOST), made));
    });

    it(`${name}: a value of the user's own configuration is not taken`, async (t) => {
      const made = await project(t);
      const value = await git(made.repository, "config", name);
      await git(made.repository, "config", "--unset", name);
      await writeFile(path.join(home, ".gitconfig"), `[spartan]\n\t${key} = ${value}\n`);
      t.after(() => rm(path.join(home, ".gitconfig")));
      assert.equal(await git(made.repository, "config", name), value, "Git itself would take it");
      const setup = await prepare(made.input, HOST);
      if (optional) assert.equal(setup.command, "t3");
      else says(setup, new RegExp(`\`${name}\` is not set`));
    });

    it(`${name}: an empty value is no value`, async (t) => {
      const made = await project(t);
      await git(made.repository, "config", name, "");
      const setup = await prepare(made.input, HOST);
      if (optional) assert.equal(setup.command, "t3");
      else says(setup, new RegExp(`\`${name}\` is not set`));
    });

    if (!isPath) continue;
    it(`${name}: a path that is not absolute is refused, also when it leads somewhere from here`, async (t) => {
      const made = await project(t);
      const real = await git(made.repository, "config", name);
      for (const value of [path.relative(process.cwd(), real), "./t3/ops", "~/ops"]) {
        await git(made.repository, "config", name, value);
        const setup = await prepare(made.input, HOST);
        says(setup, new RegExp(`\`${name}\` is ".+"; expected an absolute path`));
        assert.ok(setup.stop.reason.includes(value));
      }
    });
  }

  it("spartan.t3Command: a name without a folder is found by the server", async (t) => {
    const made = await makeProject(t);
    await git(made.repository, "config", "spartan.t3Command", "t3-next");
    assert.equal((await prepare(made.input, HOST)).command, "t3-next");
  });

  it("the operations root of another project, set for the user: its task is not taken", async (t) => {
    const [made, other] = [await makeProject(t), await makeProject(t)];
    await git(made.repository, "config", "--unset", "spartan.opsRoot");
    await mkdir(home, { recursive: true });
    await writeFile(path.join(home, ".gitconfig"), `[spartan]\n\topsRoot = ${other.opsRoot}\n`);
    t.after(() => rm(path.join(home, ".gitconfig")));
    assert.match((await prepare(made.input, HOST)).stop?.reason ?? "it was taken", /spartan\.opsRoot` is not set/);
  });

  it("creates one copy folder per project: worktrees share it and two checkouts with the same name do not", async (t) => {
    const [first, second] = [await makeProject(t), await makeProject(t)];
    const tree = path.join(first.folder, "tree");
    await git(first.repository, "worktree", "add", "-q", tree);
    const parent = await testCopiesRoot();

    const s1 = await prepare(first.input, HOST);
    const sTree = await prepare({ ...first.input, repository: tree }, HOST);
    const s2 = await prepare(second.input, HOST);
    assert.equal(s1.copy, first.copy);
    assert.equal(path.dirname(s1.copy), parent);
    assert.match(path.basename(s1.copy), /^code-[0-9a-f]{12}$/);
    assert.equal(sTree.copy, s1.copy, "worktree shares the main checkout's copy folder");
    assert.equal(sTree.projectName, "code");
    assert.notEqual(s2.copy, s1.copy, "two projects with the same basename get distinct folders");
    assert.match(path.basename(s2.copy), /^code-[0-9a-f]{12}$/);
  });
});
