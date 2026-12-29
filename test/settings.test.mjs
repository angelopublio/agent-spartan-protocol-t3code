// Every `spartan.*` setting comes only from the repository's own Git configuration, and a
// setting that is a path is absolute. The user's own Git configuration is a temporary one here.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { readLocalSetting } from "../src/checkout.mjs";
import { prepare } from "../src/work.mjs";
import { git, makeProject } from "./support/project.mjs";

const HOST = { temporaryFolders: async () => [] };
// Each key, what `prepare` makes of its value, and what a run says without it.
const KEYS = {
  opsRoot: { path: true, read: ({ taskFile }, { opsRoot }) => taskFile.startsWith(`${opsRoot}/`) },
  t3ReviewCopies: { path: true, read: ({ copy }, project) => copy === project.copy },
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

  it("spartan.t3AccountProfile: distinguishes absent, set, blank, duplicate and ignores global Git", async (t) => {
    const made = await makeProject(t);
    assert.deepEqual(await readLocalSetting(made.repository, "spartan.t3AccountProfile"), { status: "absent" });

    // A global value is ignored: local setting remains absent.
    await mkdir(home, { recursive: true });
    await writeFile(path.join(home, ".gitconfig"), "[spartan]\n\tt3AccountProfile = global-only\n");
    t.after(() => rm(path.join(home, ".gitconfig"), { force: true }));
    assert.equal(await git(made.repository, "config", "spartan.t3AccountProfile"), "global-only");
    assert.deepEqual(await readLocalSetting(made.repository, "spartan.t3AccountProfile"), { status: "absent" });

    // Local value is read, including from a linked worktree.
    await git(made.repository, "config", "--local", "spartan.t3AccountProfile", "client-blue");
    assert.deepEqual(await readLocalSetting(made.repository, "spartan.t3AccountProfile"), { status: "set", value: "client-blue" });
    const tree = path.join(made.folder, "tree");
    await git(made.repository, "worktree", "add", "-q", tree);
    assert.deepEqual(await readLocalSetting(tree, "spartan.t3AccountProfile"), { status: "set", value: "client-blue" });

    // Blank / whitespace value is rejected (not treated as absent).
    for (const blank of ["", "   "]) {
      await git(made.repository, "config", "--local", "spartan.t3AccountProfile", blank);
      const res = await readLocalSetting(made.repository, "spartan.t3AccountProfile");
      assert.equal(res.status, "blank", JSON.stringify(blank));
    }

    // Duplicate local values are ambiguous (rejected).
    await git(made.repository, "config", "--local", "spartan.t3AccountProfile", "alpha");
    await git(made.repository, "config", "--local", "--add", "spartan.t3AccountProfile", "beta");
    const dup = await readLocalSetting(made.repository, "spartan.t3AccountProfile");
    assert.equal(dup.status, "ambiguous");
  });

  it("obsolete spartan.t3Context, spartan.t3Codex and spartan.t3Claude are ignored by prepare", async (t) => {
    const made = await makeProject(t);
    await git(made.repository, "config", "--local", "spartan.t3Context", "legacy");
    await git(made.repository, "config", "--local", "spartan.t3Codex", "legacy-codex");
    await git(made.repository, "config", "--local", "spartan.t3Claude", "legacy-claude");
    const setup = await prepare(made.input, HOST);
    assert.equal(setup.stop, undefined);
    assert.equal("context" in setup, false);
    assert.equal("instances" in setup, false);
  });
});
