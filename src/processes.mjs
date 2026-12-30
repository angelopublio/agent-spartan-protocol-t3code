// Finds the processes of an agent, and tells whether they have ended after T3 Code went down.
// Only macOS is supported. Anywhere else, and whenever something is missing, the answer is that
// the end cannot be confirmed.

import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { promisify } from "node:util";

const run = promisify(execFile);
const OPTIONS = { env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LC_ALL: "C" }, maxBuffer: 256 * 1024 * 1024, timeout: 20_000 };
const optionsFor = (timeout) => (timeout === undefined ? OPTIONS : { ...OPTIONS, timeout: Math.max(1, Math.min(OPTIONS.timeout, Math.ceil(timeout))) });
const THREAD = "T3CODE_THREAD_ID";
const CODEX_SERVER = /codex\S*\s(?:.*\s)?app-server\b/;

/** The system's processes: a list, the ones that carry a thread's id, and their folders. */
export const system = {
  supported: process.platform === "darwin",

  async list(timeout) {
    const { stdout } = await run("ps", ["-axww", "-o", "pid=,ppid=,pgid=,lstart=,command="], optionsFor(timeout));
    return stdout.split("\n").flatMap((line) => {
      const [, pid, ppid, pgid, start, command] = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d+)\s+(.*)$/) ?? [];
      return pid ? [{ pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), start: Date.parse(start), command }] : [];
    });
  },

  // The environment of other processes may hold secrets: only the numbers leave this function.
  async withThread(threadId, timeout) {
    const { stdout } = await run("ps", ["-axEww", "-o", "pid=,command="], optionsFor(timeout));
    const mark = `${THREAD}=${threadId}`;
    return stdout.split("\n").filter((line) => line.split(/\s+/).includes(mark)).map((line) => Number.parseInt(line, 10));
  },

  /** The working folder of each process, as a map. One that has ended meanwhile is left out. */
  async foldersOf(pids, timeout) {
    if (pids.length === 0) return new Map();
    // lsof fails when any of the processes is gone, and still prints the others.
    const { stdout } = await run("lsof", ["-a", "-d", "cwd", "-Fpn", "-p", pids.join(",")], optionsFor(timeout)).catch((error) => {
      if (typeof error.stdout === "string" && error.code === 1) return error;
      throw error;
    });
    const folders = new Map();
    let pid = null;
    for (const line of stdout.split("\n")) {
      if (line.startsWith("p")) pid = Number(line.slice(1));
      else if (line.startsWith("n")) folders.set(pid, line.slice(1));
    }
    return folders;
  },
};

function withDescendants(list, pids) {
  const found = new Set(pids);
  for (let size = -1; size !== found.size; ) {
    size = found.size;
    for (const { pid, ppid } of list) if (found.has(ppid)) found.add(pid);
  }
  return list.filter(({ pid }) => found.has(pid));
}

/** The processes that work for an agent now, to be recognized after T3 Code goes down. */
export async function agentProcesses({ host, threadId, serverPid }, processes = system) {
  if (!processes.supported) return [];
  const [list, marked] = [await processes.list(), await processes.withThread(threadId)];
  // Codex's own server does not carry the thread's id, only the commands it starts do.
  const servers =
    host === "Codex" ? withDescendants(list, [serverPid]).filter(({ command }) => CODEX_SERVER.test(command)).map(({ pid }) => pid) : [];
  return withDescendants(list, [...marked, ...servers]).map(({ pid, pgid, start, command }) => ({
    pid,
    pgid,
    start,
    server: CODEX_SERVER.test(command),
  }));
}

/**
 * Why the end of an agent cannot be confirmed yet, or null when it has ended. `recorded` is what
 * `agentProcesses` saw while it worked, `since` is when its stage started, and `folders` are the
 * ones it worked in.
 */
export async function findSurvivor({ host, threadId, recorded, since, folders, deadline = null, now = Date.now }, processes = system) {
  if (!processes.supported) return "The end of an agent can only be confirmed on macOS.";
  if (!threadId) return "The agent's thread is not known.";
  if (host === "Codex" && !recorded.some(({ server }) => server)) return "Codex's process was not seen before T3 Code went down.";
  const EXPIRED = "The one-minute wait for the agent to end expired.";
  const left = () => (deadline === null ? undefined : Math.max(0, deadline - now()));
  const arg = (ms) => (ms === undefined ? [] : [ms]);

  const tList = left();
  if (tList === 0) return EXPIRED;
  const list = await processes.list(...arg(tList));
  const tThread = left();
  if (tThread === 0) return EXPIRED;
  if ((await processes.withThread(threadId, ...arg(tThread))).length > 0) return "A process of the agent's thread is still running.";
  const pids = new Set(recorded.map(({ pid }) => pid));
  if (list.some((live) => recorded.some(({ pid, start }) => pid === live.pid && start === live.start))) {
    return "A process of the agent is still running.";
  }
  const groups = new Set(recorded.filter(({ pgid }) => pids.has(pgid)).map(({ pgid }) => pgid));
  if (list.some(({ pgid }) => groups.has(pgid))) return "A process of the agent's group is still running.";

  // A command that outlived its agent, started by a program that hides its environment. `ps`
  // gives whole seconds.
  const orphans = list.filter(({ ppid, start }) => ppid === 1 && start >= since - 1000).map(({ pid }) => pid);
  const homes = await Promise.all(folders.map((folder) => realpath(folder).catch(() => folder)));
  const tFolders = left();
  if (tFolders === 0) return EXPIRED;
  const places = await processes.foldersOf(orphans, ...arg(tFolders));
  const leftRunning = [...places.values()].some((place) => homes.some((home) => place === home || place.startsWith(`${home}/`)));
  if (leftRunning) return "A command started during the stage is still running in its folder.";
  return left() === 0 ? EXPIRED : null;
}
