// For the tests that cut a run at every point it goes through.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { checkReply } from "../../src/replies.mjs";
import { parseTask } from "../../src/task-file.mjs";
import { standIns } from "./agents.mjs";
import { createServer, loseDisk } from "./engine.mjs";
import { headingsOf, makeProject } from "./project.mjs";

export const FIRST = "### Implementation review 1 of 3, HX-004: CHANGES_REQUESTED";
export const SECOND = "### Implementation review 2 of 3, HX-005: APPROVED";
const ROUTE = { host: "Codex", model: "model-astra", effort: "medium" };
const AT_ONCE = 10;

/** What must be true of the files whenever a run has ended. */
export async function checkFiles(project, expected) {
  const text = await project.readTask();
  assert.deepEqual(parseTask(text).problems, []);
  const headings = headingsOf(text);
  assert.deepEqual(headings, expected.slice(0, headings.length));
  for (const name of await project.replies()) {
    assert.match(name, /^HX-00[45]-implementation-review\.txt$/, "only complete replies are stored here");
    const reply = await readFile(path.join(project.repliesFolder, name), "utf8");
    assert.ok(checkReply(reply, { handoff: name.slice(0, 6), route: ROUTE }).ok, `${name} is not whole`);
  }
  return { text, headings };
}

/** Every point that a run without a crash goes through, or only those of its own writes. */
export async function pointsOf(t, options, { onlyWrites = false, task = {}, input = {} } = {}) {
  const project = await makeProject(t, { task });
  const server = createServer({ agent: standIns(options(project)) });
  await server.start({ ...project.input, ...input });
  return [...new Set(server.points)].filter((point) => !onlyWrites || / (task|state) write \d+$/.test(point));
}

/** Runs `check` for each name, some at once, and reports every failure. */
export async function forEach(names, check) {
  const left = [...names];
  const failures = [];
  const work = async () => {
    for (let name = left.shift(); name !== undefined; name = left.shift()) await check(name).catch((error) => failures.push(`${name}: ${error.message}`));
  };
  await Promise.all(Array.from({ length: AT_ONCE }, work));
  assert.deepEqual(failures, []);
}

/**
 * T3 Code goes down at each of `points`. After the last one, with `gone`, that run writes nothing more
 * and does not come back.
 */
export function interrupt(server, points, { gone = false, meanwhile = async () => {} } = {}) {
  const { replaceFile } = server.host;
  const cut = { down: false, restore: () => Object.assign(server.host, { replaceFile }) };
  let left = points.length;
  server.beforeReturn = async () => {
    if ((left -= 1) > 0) return;
    cut.down = true;
    server.beforeReturn = null;
    await meanwhile();
    if (!gone) return;
    server.cancelAll("T3 Code did not bring it back.");
    server.host.replaceFile = async () => {
      throw new Error("The disk is gone.");
    };
  };
  points.forEach((point) => server.crashAt(point));
  return cut;
}

/** The stand-ins, which also leave a mark in the events when an agent has answered. */
export function noting(options, engine) {
  const agent = standIns(options);
  return async (...request) => {
    const answer = await agent(...request);
    engine().events.push(`answer to ${request[1].step.name}`);
    return answer;
  };
}

/**
 * An answer that the workflow saved is used, and its agent never starts again. One that T3 Code went
 * down with is not used, and the round is made again once, by a run that the human started.
 */
export function checkAnswerOf(round, { events }) {
  const answer = events.findIndex((event) => event.startsWith(`answer to ${round}`));
  assert.ok(answer >= 0, "it did not answer");
  const later = events.slice(answer + 1);
  const isSaved = later.find((event) => /^(state write|crash|step decide 1$)/.test(event))?.startsWith("state write");
  const started = later.filter((event) => event.startsWith(`agent ${round}`));
  assert.equal(started.length, isSaved ? 0 : 1, `${isSaved ? "saved" : "not saved"}: ${started.join(", ")}`);
}

/**
 * Runs `check` for each point that a run without a crash goes through, and reports every failure.
 * With `dies`, the run never writes again after a point, which is then only one of its own writes.
 */
export async function atEachPoint(t, { options, from = null, least, dies = false }, check) {
  const all = await pointsOf(t, options, { onlyWrites: dies });
  const points = from ? all.slice(all.indexOf(from)) : all;
  assert.ok(points.length >= least, `only ${points.length} points`);
  await forEach(points, async (point) => {
    const cut = await makeProject(t);
    const engine = createServer({ agent: noting(options(cut), () => engine), crashes: dies ? [] : [point] });
    const disk = dies ? loseDisk(engine, point) : null;
    const run = await engine.start(cut.input);
    assert.ok(disk ? disk.lost : engine.events.includes("crash"), "it did not go down");
    disk?.restore();
    assert.deepEqual(engine.working(), []);
    await check(cut, run, engine);
  });
}
