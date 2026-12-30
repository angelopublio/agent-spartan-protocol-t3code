// What the workflow needs from the machine it runs on. The tests replace it. Every call is
// asynchronous, because this code runs inside the T3 Code server that answers the `t3` command.

import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";

import { readAccountProfiles } from "./account-profiles.mjs";
import { agentProcesses, findSurvivor } from "./processes.mjs";
import { readRestartSetting } from "./restart-setting.mjs";
import { replaceFile } from "./task-store.mjs";

const run = promisify(execFile);
const NOTIFY = 'on run argv\ndisplay notification (item 2 of argv) with title (item 1 of argv)\nend run';

export function createHost() {
  const t3 = async (command, args, timeout = 60_000) => {
    const { stdout } = await run(command, args, { maxBuffer: 64 * 1024 * 1024, timeout: Math.max(1, Math.ceil(timeout)) });
    return JSON.parse(stdout);
  };
  return {
    /** Another value after every start of the T3 Code server. */
    serverId: () => `${process.pid}-${performance.timeOrigin}`,
    now: () => Date.now(),
    restartSetting: () => readRestartSetting({ home: process.env.T3CODE_HOME?.trim() || path.join(os.homedir(), ".t3"), pid: process.pid }),
    accountProfiles: () => readAccountProfiles(path.join(os.homedir(), ".spartan-account-profiles", "profiles.json")),
    reviewCopiesFolder: () => path.join(os.homedir(), ".cache", "spartan-t3code"),
    addProject: async (command, folder, title, { timeout = 60_000 } = {}) => {
      await run(command, ["project", "add", folder, "--title", title], { maxBuffer: 64 * 1024 * 1024, timeout: Math.max(1, Math.ceil(timeout)) });
    },
    showRun: (command, runId, { timeout } = {}) => t3(command, ["workflow", "show", runId, "--json"], timeout),
    showThread: (command, threadId, { timeout } = {}) => t3(command, ["thread", "show", threadId, "--json", "--messages", "20"], timeout),
    settleThread: (command, threadId, { timeout } = {}) => t3(command, ["thread", "settle", threadId, "--json"], timeout),
    agentProcesses: (request) => agentProcesses({ ...request, serverPid: process.pid }),
    findSurvivor: (request) => findSurvivor(request),
    replaceFile,

    async notify(title, message) {
      if (process.platform === "darwin") await run("osascript", ["-e", NOTIFY, title, message], { timeout: 20_000 });
    },
  };
}
