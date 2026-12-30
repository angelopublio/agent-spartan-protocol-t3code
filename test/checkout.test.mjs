// The reviewer's copy, the original, and the refs that an implementer must not move.

import assert from "node:assert/strict";
import { lstat, mkdir, readdir, readFile, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import { changedInCopy, makeCopy, readOriginal } from "../src/checkout.mjs";
import { standIns } from "./support/agents.mjs";
import { createServer } from "./support/engine.mjs";
import { addDecision, FREEZE, git, headingsOf, limitChange, makeProject, TASK_PATH, taskText } from "./support/project.mjs";

const NOT_CAPTURED = ["HX-004-implementation-review.not-captured.txt"];
const start = async (project, options) => {
  const server = createServer({ agent: standIns({ verdicts: ["CHANGES_REQUESTED", "APPROVED"], ...options }) });
  return { server, run: await server.start(project.input) };
};

describe("the reviewer's copy", { concurrency: 4 }, () => {
  for (const worktree of [false, true]) {
    it(`from a ${worktree ? "linked worktree" : "normal checkout"}: nothing done in it reaches the original`, async (t) => {
      const project = await makeProject(t, { worktree });
      const { repository } = project;
      await symlink(path.join(repository, "src/other.mjs"), path.join(repository, "src/link.mjs"));
      const before = await readOriginal(project);
      const status = await git(repository, "status", "--porcelain");
      let reviewed = false;

      const on = {
        "reviewer: start": async ({ options }) => {
          if (reviewed) return;
          reviewed = true;
          const copy = options.project;
          assert.equal(await git(copy, "status", "--porcelain"), status, "the copy starts with the same changes");
          assert.equal(await git(copy, "rev-parse", "HEAD"), await git(repository, "rev-parse", "HEAD"));
          assert.equal(await readFile(path.join(copy, "node_modules/dependency/index.js"), "utf8"), "// needed by the checks\n");
          assert.equal(await readlink(path.join(copy, "src/link.mjs")), path.join(copy, "src/other.mjs"));
          assert.equal(await git(copy, "remote"), "");
          const opsRoot = await git(copy, "config", "spartan.opsRoot");
          assert.equal(await readFile(path.join(opsRoot, "spartan/tasks/0002-last-items.md"), "utf8"), await project.readTask());

          await writeFile(path.join(opsRoot, "spartan/tasks/0002-last-items.md"), "changed\n");
          await writeFile(path.join(copy, "src/link.mjs"), "changed through the link\n");
          await git(copy, "add", ".");
          await git(copy, "commit", "-qm", "in the copy");
          await git(copy, "branch", "another");
          await git(copy, "tag", "a-tag");
          await git(copy, "stash", "list");
          await git(copy, "checkout", "-q", "--detach");
          await git(copy, "gc", "-q", "--prune=now");
          assert.deepEqual(await readOriginal(project), before);
        },
      };
      const { run } = await start(project, { on });
      assert.ok(reviewed);
      // The copy changed a file under review, so its reply is refused. The original is as it was.
      assert.match(run.detail, /stopped \(copy-changed\)/);
      assert.equal(await git(repository, "status", "--porcelain"), status);
      await rm(path.join(project.repliesFolder, NOT_CAPTURED[0]));
      assert.deepEqual(await readOriginal(project), before);
      await git(repository, "fsck", "--strict");
    });
  }

  for (const worktree of [false, true]) {
    const from = worktree ? "linked worktree" : "normal checkout";

    // Every way a link can lead back: absolute, relative, to nothing yet, through another link, to
    // a folder, and to the parts of the original that are not in the checkout.
    it(`from a ${from}: no link in it leads back to the original`, async (t) => {
      const project = await makeProject(t, { worktree });
      const { folder, repository, opsRoot, taskFile } = project;
      const common = path.join(folder, "code/.git");
      const outside = path.join(folder, "outside");
      const copy = path.join(folder, "copy"); // Beside the checkout, so `../<checkout>` leads back from both.
      await mkdir(outside);
      await mkdir(path.join(repository, "node_modules/linked"));
      await writeFile(path.join(outside, "file.txt"), "outside\n");
      await symlink(path.join(repository, "src/other.mjs"), path.join(outside, "back"));
      const base = path.basename(repository);
      const links = {
        "src/absolute.mjs": [path.join(repository, "src/other.mjs"), path.join(copy, "src/other.mjs")],
        "src/returns.mjs": [`../../${base}/src/other.mjs`, path.join(copy, "src/other.mjs")],
        "src/missing.mjs": [path.join(repository, "src/not-there.mjs"), path.join(copy, "src/not-there.mjs")],
        "src/hop.mjs": [path.join(outside, "back"), path.join(copy, "src/other.mjs")],
        "src/task.md": [taskFile, path.join(copy, ".spartan-ops", TASK_PATH)],
        "src/config": [path.join(common, "config"), path.join(copy, ".git/config")],
        "node_modules/linked/self": [`../../../${base}`, copy],
        "node_modules/linked/source": [path.join(repository, "src"), path.join(copy, "src")],
        "src/inside.mjs": ["other.mjs", "other.mjs"],
        "src/through.mjs": ["../node_modules/dependency/../../src/other.mjs", "../node_modules/dependency/../../src/other.mjs"],
        "src/outside.txt": [path.join(outside, "file.txt"), path.join(outside, "file.txt")],
      };
      const upper = path.join(folder, base.toUpperCase());
      const ignoresCase = await lstat(upper).then(() => true, () => false);
      if (ignoresCase) links["src/upper.mjs"] = [path.join(upper, "src/other.mjs"), path.join(copy, "src/other.mjs")];
      for (const [name, [leads]] of Object.entries(links)) await symlink(leads, path.join(repository, name));
      await git(repository, "add", "src/returns.mjs", "src/inside.mjs");

      const before = await readOriginal(project);
      const config = await readFile(path.join(common, "config"), "utf8");
      const copied = await makeCopy({ repository, copy, taskFile, taskPath: TASK_PATH });
      for (const [name, [, expected]] of Object.entries(links)) assert.equal(await readlink(path.join(copy, name)), expected, name);
      assert.deepEqual(await changedInCopy(repository, copy, copied), [], "an untouched copy is as it should be");

      for (const name of Object.keys(links)) {
        if (name === "src/outside.txt") continue;
        const link = path.join(copy, name);
        const isFolder = await stat(link).then((found) => found.isDirectory(), () => false);
        await writeFile(isFolder ? path.join(link, "made.txt") : link, "written through the link\n");
      }
      assert.deepEqual(await readOriginal(project), before);
      assert.equal(await readFile(path.join(common, "config"), "utf8"), config);
      assert.equal(await readFile(path.join(opsRoot, TASK_PATH), "utf8"), before.task);
      assert.deepEqual(await readdir(outside), ["back", "file.txt"]);
    });

    it(`from a ${from}: links that nobody touched do not refuse the reply, and one that is turned back does`, async (t) => {
      for (const turned of [false, true]) {
        const project = await makeProject(t, { worktree });
        const { repository } = project;
        const target = path.join(repository, "src/other.mjs");
        await symlink(target, path.join(repository, "src/tracked.mjs"));
        await git(repository, "add", "src/tracked.mjs");
        await symlink(target, path.join(repository, "src/untracked.mjs"));
        await symlink("other.mjs", path.join(repository, "src/relative.mjs"));
        const on = {
          "reviewer: working": async ({ options }) => {
            if (!turned) return;
            const link = path.join(options.project, "src/untracked.mjs");
            await rm(link);
            await symlink(target, link);
          },
        };
        const { run } = await start(project, { on });
        if (turned) assert.match(run.detail, /stopped \(copy-changed\).+src\/untracked\.mjs/);
        else assert.equal(run.status, "completed", run.detail);
      }
    });
  }

  // The name that the copied task normally gets is taken by the project itself, in some form.
  const taken = {
    "a tracked file": async ({ repository }) => {
      await writeFile(path.join(repository, ".spartan-ops"), "of the project\n");
      await git(repository, "add", ".spartan-ops");
    },
    "a folder with a tracked and an untracked file, in another case": async ({ repository }) => {
      await mkdir(path.join(repository, ".Spartan-Ops"));
      for (const name of ["tracked.txt", "untracked.txt"]) await writeFile(path.join(repository, ".Spartan-Ops", name), "of the project\n");
      await git(repository, "add", ".Spartan-Ops/tracked.txt");
    },
    "a folder with an untracked file, and the next name too": async ({ repository }) => {
      for (const name of [".spartan-ops", ".spartan-ops-2"]) {
        await mkdir(path.join(repository, name));
        await writeFile(path.join(repository, name, "file.txt"), "of the project\n");
      }
    },
    "a tracked file that was deleted": async ({ repository }) => {
      await mkdir(path.join(repository, ".spartan-ops"));
      await writeFile(path.join(repository, ".spartan-ops/file.txt"), "of the project\n");
      await git(repository, "add", ".spartan-ops");
      await rm(path.join(repository, ".spartan-ops"), { recursive: true });
    },
    "a link to another folder": async ({ folder, repository }) => {
      await mkdir(path.join(folder, "outside"));
      await symlink(path.join(folder, "outside"), path.join(repository, ".spartan-ops"));
    },
  };
  for (const [name, take] of Object.entries(taken)) {
    for (const worktree of [false, true]) {
      it(`has every file of the project, and the task in another folder, with ${name} (${worktree ? "linked worktree" : "normal checkout"})`, async (t) => {
        const project = await makeProject(t, { worktree });
        const { folder, repository, taskFile } = project;
        await take(project);
        const before = await readOriginal(project);
        const copy = path.join(folder, "copy");
        const turned = await makeCopy({ repository, copy, taskFile, taskPath: TASK_PATH });

        assert.deepEqual(await changedInCopy(repository, copy, turned), []);
        assert.equal(await git(copy, "status", "--porcelain", "-uall"), await git(repository, "status", "--porcelain", "-uall"));
        const opsRoot = await git(copy, "config", "spartan.opsRoot");
        assert.equal(path.dirname(opsRoot), copy);
        assert.equal(await readFile(path.join(opsRoot, TASK_PATH), "utf8"), await project.readTask());
        assert.deepEqual(await readdir(path.join(folder, "outside")).catch(() => []), []);
        assert.deepEqual(await readOriginal(project), before);

        // The reply of an untouched copy is used.
        const { run } = await start(project);
        assert.equal(run.status, "completed", run.detail);
      });
    }
  }

  it("is made without writing through a link in the folder of objects", async (t) => {
    const { folder, repository, taskFile } = await makeProject(t);
    const [alternates, lender, copy] = ["alternates", "lender.git", "copy"].map((name) => path.join(folder, name));
    await mkdir(lender);
    await git(lender, "init", "-q", "--bare");
    const borrowed = "../../../lender.git/objects\n";
    await writeFile(alternates, borrowed);
    await symlink(alternates, path.join(repository, ".git/objects/info/alternates"));
    await makeCopy({ repository, copy, taskFile, taskPath: TASK_PATH });
    assert.equal(await readFile(alternates, "utf8"), borrowed);
    assert.equal(await readFile(path.join(copy, ".git/objects/info/alternates"), "utf8"), `${path.join(lender, "objects")}\n`);
    await git(copy, "fsck", "--strict");
  });

  it("holds nothing of the earlier review when it is made again", async (t) => {
    const project = await makeProject(t);
    const { run } = await start(project);
    assert.equal(run.status, "completed", run.detail);
    await rm(path.join(project.repository, "src/new.mjs"));
    await project.writeTask(taskText({ accepted: "HX-005", next: "HX-006", limits: [FREEZE], entries: headingsOf(await project.readTask()).map((line) => line.replace("APPROVED", "CHANGES_REQUESTED")) }));
    await project.storeReply("HX-005", "CHANGES_REQUESTED");
    const on = {
      "reviewer: start": async ({ options }) => {
        await assert.rejects(readFile(path.join(options.project, "coverage/report.txt")));
        await assert.rejects(readFile(path.join(options.project, "src/new.mjs")));
      },
    };
    const again = await start(project, { on, verdicts: ["APPROVED"] });
    assert.equal(again.run.status, "completed", again.run.detail);
  });
});

const allowedChange = addDecision(limitChange(3, 5, 2));

describe("changes during a review", { concurrency: 8 }, () => {
  it("only the limit entry that is allowed: recorded under the earlier limit, and the run stops before the next review", async (t) => {
    const project = await makeProject(t);
    const { run, server } = await start(project, { on: { "reviewer: working": () => project.changeTask(allowedChange) } });
    assert.match(run.detail, /stopped \(limit-changed\)/);
    assert.deepEqual(headingsOf(await project.readTask()), ["### Implementation review 1 of 3, HX-004: CHANGES_REQUESTED"]);
    assert.equal(server.threads.size, 2);
  });

  const write = (name, text) => ({ repository }) => writeFile(path.join(repository, name), text);
  const changes = {
    "another edit of the task": (project) => project.changeTask((text) => text.replace("Keep it small", "Keep it large")),
    "the limit entry with another edit": (project) => project.changeTask((text) => allowedChange(text).replace("None.", "One.")),
    "a limit entry that applies to this review": (project) => project.changeTask(addDecision(limitChange(3, 5, 1))),
    "a limit entry with another previous limit": (project) => project.changeTask(addDecision(limitChange(4, 5, 2))),
    "a limit entry that counts a review that is not there": (project) => project.changeTask(addDecision(limitChange(3, 5, 3, 1))),
    "the limit entry with a tracked file": async (project) => {
      await project.changeTask(allowedChange);
      await write("src/other.mjs", "changed\n")(project);
    },
    "a tracked file": write("src/other.mjs", "changed\n"),
    "a deleted file": ({ repository }) => rm(path.join(repository, "src/other.mjs")),
    "an untracked file": write("src/new.mjs", "changed\n"),
    "a new file": write("src/more.mjs", "more\n"),
    "the index": ({ repository }) => git(repository, "add", "src/new.mjs"),
    "a commit": ({ repository }) => git(repository, "commit", "-qm", "during the review"),
    "a new branch": ({ repository }) => git(repository, "branch", "another"),
    "the stored replies": (project) => project.storeReply("HX-009", "APPROVED"),
  };
  for (const [name, change] of Object.entries(changes)) {
    it(`${name}: the reply is refused`, async (t) => {
      const project = await makeProject(t);
      const on = {
        "reviewer: working": async () => {
          await change(project);
        },
      };
      const { run, server } = await start(project, { on });
      assert.match(run.detail, /stopped \(original-changed\)/);
      assert.ok((await project.replies()).includes(NOT_CAPTURED[0]));
      assert.ok(!(await project.replies()).includes("HX-004-implementation-review.txt"));
      assert.equal(server.threads.size, 1);
      assert.deepEqual(headingsOf(await project.readTask()), []);
    });
  }

  const inCopy = {
    "a tracked file changed": (copy) => writeFile(path.join(copy, "src/other.mjs"), "changed\n"),
    "a tracked file deleted": (copy) => rm(path.join(copy, "src/other.mjs")),
    "an untracked file changed": (copy) => writeFile(path.join(copy, "src/new.mjs"), "changed\n"),
    "an untracked file deleted": (copy) => rm(path.join(copy, "src/new.mjs")),
  };
  for (const [name, change] of Object.entries(inCopy)) {
    it(`${name} in the copy: the reply is refused`, async (t) => {
      const project = await makeProject(t);
      const { run } = await start(project, { on: { "reviewer: working": ({ options }) => change(options.project) } });
      assert.match(run.detail, /stopped \(copy-changed\).+src\/(other|new)\.mjs/);
      assert.deepEqual(await project.replies(), NOT_CAPTURED);
    });
  }

  it("implementation reviewer modifying, deleting, or symlinking the copied task is refused with copy-changed", async (t) => {
    const cases = [
      ["modified copied task", async (copiedTask) => writeFile(copiedTask, (await readFile(copiedTask, "utf8")).replace("Keep it small.", "Keep it huge."))],
      ["deleted copied task", async (copiedTask) => rm(copiedTask)],
      ["symlinked copied task", async (copiedTask) => {
        await rm(copiedTask);
        await symlink("/etc/hosts", copiedTask);
      }],
    ];
    for (const [name, tamper] of cases) {
      const project = await makeProject(t);
      const { run } = await start(project, {
        verdicts: ["APPROVED"],
        on: {
          "reviewer: working": async ({ options }) => {
            const opsRoot = await git(options.project, "config", "spartan.opsRoot");
            await tamper(path.join(opsRoot, TASK_PATH));
          },
        },
      });
      assert.equal(run.status, "stopped", name);
      assert.match(run.detail, /stopped \(copy-changed\)/, `${name}: ${run.detail}`);
      assert.deepEqual(await project.replies(), NOT_CAPTURED, name);
    }
  });

  it("refuses symlinks at copy directory, .git or marker, and refuses a marker owned by another project", async (t) => {
    const projectB = await makeProject(t);
    await makeCopy({ repository: projectB.repository, copy: projectB.copy, taskFile: projectB.taskFile, taskPath: TASK_PATH });
    const sentinel = path.join(projectB.copy, "keep-me.txt");
    await writeFile(sentinel, "belongs to B\n");

    // 1. Project A's expected copy directory is a symlink pointing to project B's marked copy.
    {
      const projectA = await makeProject(t);
      await symlink(projectB.copy, projectA.copy);
      const { run, server } = await start(projectA, { verdicts: ["APPROVED"] });
      assert.equal(run.status, "stopped");
      assert.match(run.detail, /stopped \(copy\)/, run.detail);
      assert.equal(server.projectAdds.length, 0, "must not register B's directory");
      assert.equal(await readFile(sentinel, "utf8"), "belongs to B\n", "must not clear B's copy");
    }

    // 2. Project A's copy directory contains unrelated files and a .git symlink to project B's .git.
    {
      const projectA = await makeProject(t);
      await mkdir(projectA.copy, { recursive: true });
      const unrelated = path.join(projectA.copy, "unrelated.txt");
      await writeFile(unrelated, "mine\n");
      await symlink(path.join(projectB.copy, ".git"), path.join(projectA.copy, ".git"));
      const { run, server } = await start(projectA, { verdicts: ["APPROVED"] });
      assert.equal(run.status, "stopped");
      assert.match(run.detail, /stopped \(copy\)/, run.detail);
      assert.equal(server.projectAdds.length, 0, "must not register directory with symlinked .git");
      assert.equal(await readFile(unrelated, "utf8"), "mine\n", "must not delete unrelated files");
      assert.equal(await readFile(path.join(projectB.copy, ".git/HEAD"), "utf8").catch(() => null) !== null, true);
    }

    // 3. Project A's copy directory has a real .git whose marker is a symlink or belongs to project B.
    {
      const projectA = await makeProject(t);
      await mkdir(path.join(projectA.copy, ".git"), { recursive: true });
      await writeFile(path.join(projectA.copy, "unrelated.txt"), "mine\n");
      await symlink(path.join(projectB.copy, ".git/spartan-review-copy"), path.join(projectA.copy, ".git/spartan-review-copy"));
      const { run } = await start(projectA, { verdicts: ["APPROVED"] });
      assert.equal(run.status, "stopped");
      assert.match(run.detail, /stopped \(copy\)/, run.detail);
      assert.equal(await readFile(path.join(projectA.copy, "unrelated.txt"), "utf8"), "mine\n");
    }

    // 4. Project A's copy directory has a real regular marker file copied from project B (wrong project hash).
    {
      const projectA = await makeProject(t);
      await mkdir(path.join(projectA.copy, ".git"), { recursive: true });
      await writeFile(path.join(projectA.copy, "unrelated.txt"), "mine\n");
      await writeFile(path.join(projectA.copy, ".git/spartan-review-copy"), await readFile(path.join(projectB.copy, ".git/spartan-review-copy"), "utf8"));
      const { run } = await start(projectA, { verdicts: ["APPROVED"] });
      assert.equal(run.status, "stopped");
      assert.match(run.detail, /stopped \(copy\)/, run.detail);
      assert.equal(await readFile(path.join(projectA.copy, "unrelated.txt"), "utf8"), "mine\n");
    }
  });

  it("new and ignored files in the copy do not stop it", async (t) => {
    const project = await makeProject(t);
    const on = {
      "reviewer: working": async ({ options }) => {
        await writeFile(path.join(options.project, "src/made-by-a-test.mjs"), "new\n");
        await writeFile(path.join(options.project, "node_modules/dependency/index.js"), "rebuilt\n");
      },
    };
    const { run } = await start(project, { on });
    assert.equal(run.status, "completed", run.detail);
  });
});

describe("HEAD and the refs during an implementer round", { concurrency: 8 }, () => {
  const withRemote = async (t) => {
    const project = await makeProject(t);
    const remote = path.join(project.folder, "remote.git");
    await mkdir(remote);
    await git(remote, "init", "-q", "--bare");
    await git(project.repository, "remote", "add", "origin", remote);
    await git(project.repository, "push", "-q", "origin", "main");
    await git(project.repository, "branch", "ahead", await git(project.repository, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "ahead"));
    return project;
  };
  const round = async (t, act, point = "corrector: corrected") => {
    const project = await withRemote(t);
    return { project, ...(await start(project, { on: { [point]: async () => void (await act(project.repository)) } })) };
  };

  const forbidden = {
    "a commit on the current branch": (repository) => git(repository, "commit", "-qam", "not allowed"),
    "a commit on another branch": async (repository) => {
      const commit = await git(repository, "commit-tree", "HEAD^{tree}", "-p", "ahead", "-m", "not allowed");
      await git(repository, "update-ref", "refs/heads/ahead", commit);
    },
    "a push that moves a remote-tracking ref": (repository) => git(repository, "push", "-q", "origin", "ahead:main"),
    "a new tag": (repository) => git(repository, "tag", "not-allowed"),
    "a deleted branch": (repository) => git(repository, "branch", "-qD", "ahead"),
    "a stash": (repository) => git(repository, "stash", "push", "-q", "--", "src/other.mjs", "src/last-items.mjs"),
    "another branch at the same commit": (repository) => git(repository, "switch", "-q", "-c", "other"),
  };
  for (const [name, act] of Object.entries(forbidden)) {
    it(`${name} stops the run`, async (t) => {
      const { run, server } = await round(t, act);
      assert.match(run.detail, /stopped \(refs-changed\)/);
      assert.equal(server.threads.size, 2);
      const closing = await round(t, act, "closer: closed");
      assert.match(closing.run.detail, /HX-006: stopped \(refs-changed\)/, "in the closing round too");
    });
  }

  it("T3 Code's own refs do not", async (t) => {
    const { run } = await round(t, async (repository) => {
      await git(repository, "update-ref", "refs/t3/checkpoints/1", "HEAD");
      await git(repository, "update-ref", "refs/t3code/checkpoints/1", "HEAD");
    });
    assert.equal(run.status, "completed", run.detail);
  });
});
