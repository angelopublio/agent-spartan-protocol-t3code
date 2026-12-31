// What the workflow needs from the machine it runs on. The tests replace it. Every call is
// asynchronous, because this code runs inside the T3 Code server that answers the `t3` command.

import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";

import { readAccountProfiles } from "./account-profiles.mjs";
import { readRestartSetting } from "./restart-setting.mjs";
import { replaceFile } from "./task-store.mjs";

const run = promisify(execFile);
const CALL = { maxBuffer: 64 * 1024 * 1024, timeout: 60_000 };
const NOTIFY = 'on run argv\ndisplay notification (item 2 of argv) with title (item 1 of argv)\nend run';

export function createHost() {
  const t3 = async (command, args) => JSON.parse((await run(command, args, CALL)).stdout);
  return {
    /** Another value after every start of the T3 Code server. */
    serverId: () => `${process.pid}-${performance.timeOrigin}`,
    now: () => Date.now(),
    restartSetting: () => readRestartSetting({ home: process.env.T3CODE_HOME?.trim() || path.join(os.homedir(), ".t3"), pid: process.pid }),
    accountProfiles: () => readAccountProfiles(path.join(os.homedir(), ".spartan-account-profiles", "profiles.json")),
    reviewCopiesFolder: () => path.join(os.homedir(), ".cache", "spartan-t3code"),
    addProject: async (command, folder, title) => {
      await run(command, ["project", "add", folder, "--title", title], CALL);
    },
    showRun: (command, runId) => t3(command, ["workflow", "show", runId, "--json"]),
    showThread: (command, threadId) => t3(command, ["thread", "show", threadId, "--json", "--messages", "20"]),
    replaceFile,

    async notify(title, message) {
      if (process.platform === "darwin") await run("osascript", ["-e", NOTIFY, title, message], { timeout: 20_000 });
    },
  };
}
