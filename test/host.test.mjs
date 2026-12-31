// The parts that the stand-in engine replaces: the machine itself. No provider and no T3 Code.
// Also a reading of the workflow code, for what may never be in it.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createHost } from "../src/host.mjs";
import { shortModel, threadTitle } from "../src/prompts.mjs";
import { keepRefusedReply, storeReply } from "../src/replies.mjs";

const SOURCE = fileURLToPath(new URL("../src/", import.meta.url));
const temporary = async (t) => {
  const folder = await mkdtemp(path.join(await realpath(os.tmpdir()), "spartan-host-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  return folder;
};

test("the workflow code has no timer, no Full access and no synchronous command", async () => {
  const files = (await readdir(SOURCE)).filter((name) => name.endsWith(".mjs"));
  assert.ok(files.includes("workflow.mjs"));
  const forbidden = {
    "a timer": /\bset(Timeout|Interval|Immediate)\b|timers\b|\bnextTick\b|queueMicrotask/,
    "Full access": /full[-_ ]?access/i,
    "a synchronous command or file call": /\b\w+Sync\b/,
    "a loose callback": /\.on\(|\.once\(|\bvoid \w+\(/,
  };
  for (const name of files) {
    const text = await readFile(path.join(SOURCE, name), "utf8");
    for (const [what, pattern] of Object.entries(forbidden)) assert.doesNotMatch(text, pattern, `${name} has ${what}`);
  }
  const workflow = await readFile(path.join(SOURCE, "workflow.mjs"), "utf8");
  assert.deepEqual([...workflow.matchAll(/mode: "([^"]+)"/g)].map(([, mode]) => mode), ["auto-accept-edits", "auto"]);
  // A step or an agent that is not a `try` pauses the run when it fails.
  assert.doesNotMatch(workflow, /T3\.(step|agent)\(/);
});

test("the host reads T3 Code's answers and reports a command that fails", async (t) => {
  const folder = await temporary(t);
  const command = path.join(folder, "t3");
  const log = path.join(folder, "calls.log");
  await writeFile(
    command,
    `#!/bin/sh\n[ "$3" = missing ] && { echo "no such run" >&2; exit 1; }\n[ "$1" = project ] && { printf '%s\n' "$*" >> ${JSON.stringify(log)}; exit 0; }\nprintf '{"arguments":"%s"}' "$*"\n`,
  );
  await chmod(command, 0o755);
  const host = createHost();
  assert.deepEqual(await host.showRun(command, "run-1"), { arguments: "workflow show run-1 --json" });
  assert.deepEqual(await host.showThread(command, "workflow:1"), { arguments: "thread show workflow:1 --json --messages 20" });
  await host.addProject(command, "/cache/my-app-1234", "my-app (review copy)");
  assert.equal((await readFile(log, "utf8")).trim(), "project add /cache/my-app-1234 --title my-app (review copy)");
  await assert.rejects(host.showRun(command, "missing"), /no such run/);
  assert.equal(host.serverId(), createHost().serverId());
  assert.equal(host.reviewCopiesFolder(), path.join(os.homedir(), ".cache", "spartan-t3code"));
});

test("a reply is stored whole, once, and never replaced", async (t) => {
  const folder = path.join(await temporary(t), "0002");
  assert.equal(await storeReply(folder, "HX-004", "first"), true);
  assert.equal(await storeReply(folder, "HX-004", "first"), true, "the same step run again");
  assert.equal(await storeReply(folder, "HX-004", "second"), false);
  const refuse = async (text) => {
    const { file, created } = await keepRefusedReply(folder, "HX-004", text);
    return [path.basename(file), created];
  };
  assert.deepEqual(await refuse("a"), ["HX-004-implementation-review.not-captured.txt", true]);
  assert.deepEqual(await refuse("b"), ["HX-004-implementation-review.not-captured-2.txt", true]);
  assert.deepEqual(await refuse("a"), ["HX-004-implementation-review.not-captured.txt", false]);
  assert.equal(await readFile(path.join(folder, "HX-004-implementation-review.txt"), "utf8"), "first");
  assert.deepEqual(await readdir(path.dirname(folder)), ["0002"], "no draft is left");
});

test("a reply that is cut while it is stored never damages another one", async (t) => {
  // The process dies for real at the effect named here: before the reply gets its name, and
  // between that and the removal of the draft.
  const storeAndDie = async (folder, effect) => {
    const script = `
      import fs from "node:fs/promises";
      import { syncBuiltinESMExports } from "node:module";
      fs.${effect} = () => (process.kill(process.pid, "SIGKILL"), new Promise(() => {}));
      syncBuiltinESMExports();
      const { storeReply } = await import(${JSON.stringify(new URL("../src/replies.mjs", import.meta.url).href)});
      await storeReply(${JSON.stringify(folder)}, "HX-004", "the first reply");`;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: "ignore" });
    const [, signal] = await once(child, "exit");
    assert.equal(signal, "SIGKILL");
  };
  const FIRST = "HX-004-implementation-review.txt";
  for (const [effect, stored] of [["link", []], ["rm", [FIRST]]]) {
    const folder = path.join(await temporary(t), "0002");
    await storeAndDie(folder, effect);
    assert.deepEqual(await readdir(folder), stored, `cut at ${effect}`);

    if (stored.length === 0) assert.equal(await storeReply(folder, "HX-004", "the first reply"), true);
    await keepRefusedReply(folder, "HX-005", "refused");
    assert.equal(await readFile(path.join(folder, FIRST), "utf8"), "the first reply", `cut at ${effect}`);
    assert.equal(await storeReply(folder, "HX-005", "a second reply"), true);
    assert.equal(await storeReply(folder, "HX-004", "the first reply"), true, "the step may run again");
    assert.equal(await readFile(path.join(folder, FIRST), "utf8"), "the first reply", `cut at ${effect}`);
    assert.equal(await readFile(path.join(folder, "HX-005-implementation-review.txt"), "utf8"), "a second reply");
    assert.equal(await readFile(path.join(folder, "HX-005-implementation-review.not-captured.txt"), "utf8"), "refused");
  }
});

test("names are derived from the route binding", () => {
  const cases = [["codex", "gpt-5-astra", "astra"], ["claude", "claude-opus-5-6", "opus"], ["claude", "claude-sonnet-5-high", "sonnet"], ["codex", "gpt-5", "gpt-5"], ["codex", "codex-5", "5"]];
  for (const [kind, model, short] of cases) assert.equal(shortModel(kind, model), short, model);
  assert.equal(threadTitle({ binding: "reviewer.implementation", host: "Codex", model: "gpt-5-astra" }), "reviewer.implementation (codex astra)");
  assert.equal(threadTitle({ binding: "implementer", host: "Claude Code", model: "claude-opus-5-6" }), "implementer (claude opus)");
});
