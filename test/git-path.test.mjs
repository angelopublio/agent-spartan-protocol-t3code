// Direct Git path resolution for test processes without requiring Apple tools.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";

import { configureDirectGitPath, createDirectGitEnsurer } from "./support/git-path.mjs";

const run = promisify(execFile);

async function makeTempDir(t) {
  const folder = await mkdtemp(path.join(await realpath(os.tmpdir()), "spartan-git-path-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  return folder;
}

async function makeScript(filePath, marker, mode = 0o755) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `#!/bin/sh\nprintf '%s\\n' ${JSON.stringify(marker)}\n`);
  await chmod(filePath, mode);
}

describe("direct Git path resolution", () => {
  it("prepends the discovered developer tool directory when macOS resolves git to the system shim", async (t) => {
    const root = await makeTempDir(t);
    const shimDir = path.join(root, "usr", "bin");
    const shimGit = path.join(shimDir, "git");
    const nonExecDir = path.join(root, "non-exec");
    const dirNamedGit = path.join(root, "dir-entry");
    const directDir = path.join(root, "Applications", "Xcode 16.app", "Developer", "usr", "bin");
    const directGit = path.join(directDir, "git");

    await makeScript(shimGit, "system-shim");
    await makeScript(path.join(nonExecDir, "git"), "non-executable", 0o644);
    await mkdir(path.join(dirNamedGit, "git"), { recursive: true });
    await makeScript(directGit, "direct-git");

    const variants = [
      [path.join(root, "missing"), nonExecDir, dirNamedGit, `${shimDir}/`].join(path.delimiter),
      [path.join(shimDir, "."), "/bin"].join(path.delimiter),
    ];
    const upperDir = path.join(root, "USR", "bin");
    if (await lstat(upperDir).then(() => true, () => false)) {
      variants.push([upperDir, "/bin"].join(path.delimiter));
    }

    for (const initialPath of variants) {
      let lookups = 0;
      const env = { PATH: initialPath };
      const result = await configureDirectGitPath({
        env,
        platform: "darwin",
        shimPath: shimGit,
        findGit: async () => {
          lookups += 1;
          return directGit;
        },
      });
      assert.deepEqual(result, { changed: true, dir: directDir });
      assert.equal(lookups, 1);
      assert.equal(env.PATH, `${directDir}${path.delimiter}${initialPath}`);
      const { stdout } = await run("git", ["--version"], { env });
      assert.equal(stdout.trim(), "direct-git");
    }
  });

  it("preserves custom Git installations and user symlinks earlier on PATH", async (t) => {
    const root = await makeTempDir(t);
    const shimDir = path.join(root, "usr", "bin");
    const shimGit = path.join(shimDir, "git");
    const customDir = path.join(root, "custom", "bin");
    const customGit = path.join(customDir, "git");
    const linkDir = path.join(root, "linked", "bin");
    const linkGit = path.join(linkDir, "git");
    const directGit = path.join(root, "direct", "bin", "git");

    await makeScript(shimGit, "system-shim");
    await makeScript(customGit, "custom-git");
    await mkdir(linkDir, { recursive: true });
    await symlink(shimGit, linkGit);
    await makeScript(directGit, "direct-git");

    for (const [entryDir, expected] of [
      [customDir, "custom-git"],
      [linkDir, "system-shim"],
    ]) {
      let lookups = 0;
      const initialPath = [entryDir, shimDir].join(path.delimiter);
      const env = { PATH: initialPath };
      const result = await configureDirectGitPath({
        env,
        platform: "darwin",
        shimPath: shimGit,
        findGit: async () => {
          lookups += 1;
          return directGit;
        },
      });
      assert.deepEqual(result, { changed: false, dir: null });
      assert.equal(lookups, 0);
      assert.equal(env.PATH, initialPath);
      const { stdout } = await run("git", ["--version"], { env });
      assert.equal(stdout.trim(), expected);
    }
  });

  it("leaves PATH unchanged on non-macOS systems, empty or missing PATH, or when git is absent", async (t) => {
    const root = await makeTempDir(t);
    const shimDir = path.join(root, "usr", "bin");
    const shimGit = path.join(shimDir, "git");
    const directGit = path.join(root, "direct", "bin", "git");
    await makeScript(shimGit, "system-shim");
    await makeScript(directGit, "direct-git");

    const cases = [
      { name: "linux platform", platform: "linux", env: { PATH: shimDir } },
      { name: "win32 platform", platform: "win32", env: { PATH: shimDir } },
      { name: "missing PATH", platform: "darwin", env: {} },
      { name: "empty PATH", platform: "darwin", env: { PATH: "" } },
      { name: "no git on PATH", platform: "darwin", env: { PATH: path.join(root, "missing") } },
    ];

    for (const item of cases) {
      let lookups = 0;
      const before = item.env.PATH;
      const hasPath = Object.hasOwn(item.env, "PATH");
      const result = await configureDirectGitPath({
        env: item.env,
        platform: item.platform,
        shimPath: shimGit,
        findGit: async () => {
          lookups += 1;
          return directGit;
        },
      });
      assert.deepEqual(result, { changed: false, dir: null }, item.name);
      assert.equal(lookups, 0, item.name);
      assert.equal(Object.hasOwn(item.env, "PATH"), hasPath, item.name);
      assert.equal(item.env.PATH, before, item.name);
    }
  });

  it("falls back safely when lookup fails or returns an unusable executable path", async (t) => {
    const root = await makeTempDir(t);
    const shimDir = path.join(root, "usr", "bin");
    const shimGit = path.join(shimDir, "git");
    const nonExecGit = path.join(root, "non-exec", "git");
    const otherName = path.join(root, "other", "git-real");
    const shimLink = path.join(root, "link-to-shim", "git");
    const delimDir = path.join(root, `dir${path.delimiter}with${path.delimiter}delim`);
    const delimGit = path.join(delimDir, "git");
    const dirTarget = path.join(root, "dir-target", "git");

    await makeScript(shimGit, "system-shim");
    await makeScript(nonExecGit, "not-exec", 0o644);
    await makeScript(otherName, "wrong-name");
    await mkdir(path.dirname(shimLink), { recursive: true });
    await symlink(shimGit, shimLink);
    await makeScript(delimGit, "delim-dir");
    await mkdir(dirTarget, { recursive: true });

    const cases = [
      ["lookup rejects", async () => { throw new Error("xcrun unavailable"); }],
      ["empty string", async () => ""],
      ["relative path", async () => "direct/bin/git"],
      ["missing file", async () => path.join(root, "absent", "git")],
      ["directory", async () => dirTarget],
      ["non-executable file", async () => nonExecGit],
      ["non-git basename", async () => otherName],
      ["shim itself", async () => shimGit],
      ["symlink to shim", async () => shimLink],
      ["parent dir contains PATH delimiter", async () => delimGit],
    ];

    for (const [name, findGit] of cases) {
      const env = { PATH: shimDir };
      const result = await configureDirectGitPath({
        env,
        platform: "darwin",
        shimPath: shimGit,
        findGit,
      });
      assert.deepEqual(result, { changed: false, dir: null }, name);
      assert.equal(env.PATH, shimDir, name);
    }
  });

  it("memoizes one lazy setup across concurrent callers and stays idle when importing text helpers", async () => {
    let calls = 0;
    const ensure = createDirectGitEnsurer(async () => {
      calls += 1;
      await Promise.resolve();
      return { changed: true, dir: "/example/bin" };
    });
    const results = await Promise.all([ensure(), ensure(), ensure()]);
    assert.equal(calls, 1);
    assert.deepEqual(results, [
      { changed: true, dir: "/example/bin" },
      { changed: true, dir: "/example/bin" },
      { changed: true, dir: "/example/bin" },
    ]);

    const projectUrl = new URL("./support/project.mjs", import.meta.url).href;
    const script = `
      const before = process.env.PATH;
      const mod = await import(${JSON.stringify(projectUrl)});
      const sample = mod.taskText();
      console.log(JSON.stringify({ same: process.env.PATH === before, hasTitle: sample.includes("# Last items") }));
    `;
    const { stdout } = await run(process.execPath, ["--input-type=module", "-e", script]);
    assert.deepEqual(JSON.parse(stdout.trim()), { same: true, hasTitle: true });
  });
});
