// Reads "Continue threads after restarts" as the T3 Code server that runs this workflow has it.
// T3 Code 0.1.18 has no command for that. Its server saves its settings in one file, follows every
// change of that file and reads it again at each start. It also keeps a record of itself beside
// that file, which proves that the file is the one of this server.

import { readFile } from "node:fs/promises";
import path from "node:path";

const KEY = "continueThreadsAfterServerUpdate";
const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

async function readRecord(file) {
  const text = await readFile(file, "utf8");
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    // The message of the parser quotes the file, which can hold a credential.
    throw new Error(`${path.basename(file)} is not valid JSON`);
  }
  if (!isRecord(value)) throw new Error(`${path.basename(file)} is not an object`);
  return value;
}

/**
 * `{ on }`, or `{ unreadable }` with the reason. `early` in the result means that a server which has
 * just started may not have written its record yet. `where` names what keeps the option on.
 *
 * @param {{ home: string, pid: number }} server T3 Code's data folder and the server's process.
 */
export async function readRestartSetting({ home, pid }) {
  const folder = path.join(home, "userdata");
  let server;
  try {
    server = await readRecord(path.join(folder, "server-runtime.json"));
  } catch (error) {
    return { unreadable: `T3 Code's record of its server cannot be read in ${folder}: ${error.message}.`, early: true };
  }
  if (server.pid !== pid) {
    return { unreadable: `The record in ${folder} is not of the T3 Code server that runs this workflow, so its settings may be in another folder.`, early: true };
  }
  if (server.managedPolicy !== null) return { unreadable: "T3 Code has an administrator's policy, or does not say whether it has one, and a policy can replace the setting." };

  let settings;
  try {
    settings = await readRecord(path.join(folder, "settings.json"));
  } catch (error) {
    // T3 Code saves only what differs from its defaults, and this option is on by default.
    if (error.code === "ENOENT") return { on: true, where: "by default" };
    return { unreadable: `T3 Code's settings cannot be read in ${folder}: ${error.message}.` };
  }
  const { [KEY]: value, projectSettingsOverrides: projects = {} } = settings;
  if (value === undefined) return { on: true, where: "by default" };
  if (!isRecord(projects) || !Object.values(projects).every(isRecord)) return { unreadable: "The settings of T3 Code's projects are not in the expected form." };
  const values = [value, ...Object.values(projects).map((project) => project[KEY]).filter((one) => one !== undefined)];
  if (!values.every((one) => typeof one === "boolean")) return { unreadable: "The setting is neither on nor off in T3 Code's file." };
  if (value) return { on: true, where: "for all projects" };
  return values.includes(true) ? { on: true, where: "for at least one project" } : { on: false };
}
