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
import { agentProcesses, findSurvivor, system } from "../src/processes.mjs";
import { shortModel, threadTitle } from "../src/prompts.mjs";
import { keepRefusedReply, storeReply } from "../src/replies.mjs";
import { classifySettleError } from "../src/work.mjs";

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
    `#!/bin/sh\n[ "$3" = slow ] && { sleep 2; exit 0; }\n[ "$3" = missing ] && { echo "no such run" >&2; exit 1; }\n[ "$1" = project ] && { printf '%s\n' "$*" >> ${JSON.stringify(log)}; exit 0; }\nprintf '{"arguments":"%s"}' "$*"\n`,
  );
  await chmod(command, 0o755);
  const host = createHost();
  assert.deepEqual(await host.showRun(command, "run-1"), { arguments: "workflow show run-1 --json" });
  assert.deepEqual(await host.showThread(command, "workflow:1"), { arguments: "thread show workflow:1 --json --messages 20" });
  assert.deepEqual(await host.settleThread(command, "workflow:1"), { arguments: "thread settle workflow:1 --json" });
  await host.addProject(command, "/cache/my-app-1234", "my-app (review copy)");
  assert.equal((await readFile(log, "utf8")).trim(), "project add /cache/my-app-1234 --title my-app (review copy)");
  await assert.rejects(host.settleThread(command, "slow", { timeout: 100 }));
  await assert.rejects(host.showRun(command, "missing"), /no such run/);
  // A real execFile error with `--json` among its arguments and an unclassified refusal on stderr.
  const settleError = await host.settleThread(command, "missing").catch((error) => error);
  assert.match(settleError.message, /--json/);
  assert.equal(classifySettleError(settleError), "unconfirmed");
  assert.equal(host.serverId(), createHost().serverId());
  assert.equal(host.reviewCopiesFolder(), path.join(os.homedir(), ".cache", "spartan-t3code"));
});

test("an agent's processes are found by its thread, and their end is noticed", { skip: process.platform !== "darwin" && "only macOS is supported" }, async (t) => {
  const folder = await temporary(t);
  const threadId = `workflow:test-${process.pid}`;
  const start = (script, env) => spawn(process.execPath, ["-e", script], { cwd: folder, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "ignore"], detached: true });
  const child = start("process.stdout.write('up'); setInterval(() => {}, 1000)", { T3CODE_THREAD_ID: threadId });
  t.after(() => child.kill("SIGKILL"));
  await once(child.stdout, "data");

  const since = Date.now() - 5000;
  const recorded = await agentProcesses({ host: "Claude Code", threadId, serverPid: process.pid });
  assert.deepEqual(recorded.map(({ pid }) => pid), [child.pid]);
  const request = { host: "Claude Code", threadId, recorded, since, folders: [folder] };
  assert.match(await findSurvivor(request), /still running/);
  assert.match(await findSurvivor({ ...request, recorded: [] }), /still running/, "the thread's id is enough");
  child.kill("SIGKILL");
  await once(child, "exit");
  assert.equal(await findSurvivor(request), null);
  assert.ok((await system.foldersOf([process.pid])).get(process.pid));
});

test("what cannot be seen cannot be confirmed", async () => {
  const at = Date.parse("Wed Dec 23 04:24:26 2026");
  const machine = (list, { marked = [], folders = {} } = {}) => ({
    supported: true,
    list: async () => list.map((one) => ({ ppid: 1, pgid: one.pid, start: at, command: "tool", ...one })),
    withThread: async () => marked,
    foldersOf: async (pids) => new Map(pids.filter((pid) => folders[pid]).map((pid) => [pid, folders[pid]])),
  });
  const request = { host: "Codex", threadId: "workflow:1", since: at, folders: ["/work/copy"] };
  const working = machine([
    { pid: 10, command: "t3 serve" },
    { pid: 11, ppid: 10, command: "/opt/codex app-server -c x=1" },
    { pid: 12, ppid: 11, command: "zsh" },
    { pid: 13, command: "/other/codex app-server" },
    { pid: 14, ppid: 10, command: "/opt/claude" },
  ]);
  const recorded = await agentProcesses({ host: "Codex", threadId: "workflow:1", serverPid: 10 }, working);
  assert.deepEqual(recorded.map(({ pid, server }) => [pid, server]), [[11, true], [12, false]]);

  const check = (machineNow, changes = {}) => findSurvivor({ ...request, recorded, ...changes }, machineNow);
  assert.equal(await check(machine([{ pid: 13, command: "/other/codex app-server" }])), null);
  assert.match(await check(machine([{ pid: 11 }])), /still running/);
  assert.equal(await check(machine([{ pid: 11, pgid: 5, start: at + 60_000 }])), null, "the number belongs to another process now");
  assert.match(await check(machine([{ pid: 20, pgid: 11 }])), /group/);
  assert.match(await check(machine([{ pid: 20 }], { marked: [20] })), /thread/);
  assert.match(await check(machine([{ pid: 20 }], { folders: { 20: "/work/copy/src" } })), /in its folder/);
  assert.equal(await check(machine([{ pid: 20, start: at - 60_000 }], { folders: { 20: "/work/copy" } })), null, "older than the stage");
  assert.equal(await check(machine([{ pid: 20 }], { folders: { 20: "/work/copy-2" } })), null);
  assert.match(await check(machine([]), { recorded: [] }), /not seen/);
  assert.match(await check(machine([]), { threadId: null }), /not known/);
  assert.match(await check({ supported: false }), /only be confirmed on macOS/);

  // Deadline caps each system call timeout and rejects late confirmation after expiration.
  const seenTimeouts = [];
  let clock = 59_000;
  const timed = {
    supported: true,
    list: async (timeout) => (seenTimeouts.push(["list", timeout]), (clock += 500), []),
    withThread: async (_id, timeout) => (seenTimeouts.push(["withThread", timeout]), (clock += 19_000), []),
    foldersOf: async (_pids, timeout) => (seenTimeouts.push(["foldersOf", timeout]), new Map()),
  };
  const late = await findSurvivor(
    { host: "Antigravity", threadId: "workflow:1", recorded: [], since: at, folders: ["/work/copy"], deadline: 60_000, now: () => clock },
    timed,
  );
  assert.match(late ?? "", /expired/);
  assert.deepEqual(seenTimeouts, [["list", 1000], ["withThread", 500]]);
});

test("a reply is stored whole, once, and never replaced", async (t) => {
  const folder = path.join(await temporary(t), "0002");
  assert.equal(await storeReply(folder, "HX-004", "first"), true);
  assert.equal(await storeReply(folder, "HX-004", "first"), true, "the same step run again");
  assert.equal(await storeReply(folder, "HX-004", "second"), false);
  assert.equal(path.basename(await keepRefusedReply(folder, "HX-004", "a")), "HX-004-implementation-review.not-captured.txt");
  assert.equal(path.basename(await keepRefusedReply(folder, "HX-004", "b")), "HX-004-implementation-review.not-captured-2.txt");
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
