// Resolves macOS's `/usr/bin/git` launcher to the active developer tool directory
// once per test process, lazily before real Git commands run.

import { execFile } from "node:child_process";
import { access, constants, lstat, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const SYSTEM_GIT = "/usr/bin/git";
const XCRUN = "/usr/bin/xcrun";

async function isExecutableFile(filePath) {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return false;
    await access(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function findExecutableOnPath(command, pathValue, delimiter) {
  for (const entry of pathValue.split(delimiter)) {
    const dir = entry === "" ? "." : entry;
    const candidate = path.join(dir, command);
    if (await isExecutableFile(candidate)) return candidate;
  }
  return null;
}

async function isSystemShim(candidate, shimPath) {
  try {
    // Preserve any user-managed symlink earlier on PATH, even if it points at the shim.
    const info = await lstat(candidate);
    if (!info.isFile()) return false;
    const [candidateDir, shimDir] = await Promise.all([
      realpath(path.dirname(candidate)),
      realpath(path.dirname(shimPath)),
    ]);
    return path.join(candidateDir, path.basename(candidate)) === path.join(shimDir, path.basename(shimPath));
  } catch {
    return false;
  }
}

async function defaultFindGit(env) {
  const { stdout } = await run(XCRUN, ["--find", "git"], { env });
  return stdout.trim();
}

/**
 * Resolves the direct Git directory when `platform` is macOS and `PATH` resolves `git`
 * to `shimPath`. Returns `null` when normal `PATH` lookup must stay unchanged.
 */
export async function resolveDirectGitDir({
  platform = process.platform,
  pathValue = process.env.PATH,
  env = process.env,
  shimPath = SYSTEM_GIT,
  findGit = defaultFindGit,
  delimiter = path.delimiter,
} = {}) {
  if (platform !== "darwin") return null;
  if (typeof pathValue !== "string" || pathValue.length === 0) return null;

  const first = await findExecutableOnPath("git", pathValue, delimiter);
  if (!first || !(await isSystemShim(first, shimPath))) return null;

  let resolved;
  try {
    resolved = await findGit(env);
  } catch {
    return null;
  }
  if (typeof resolved !== "string" || resolved.length === 0) return null;
  if (!path.isAbsolute(resolved) || path.basename(resolved) !== "git") return null;
  if (!(await isExecutableFile(resolved))) return null;

  try {
    const [realFound, realShim] = await Promise.all([realpath(resolved), realpath(shimPath)]);
    if (realFound === realShim) return null;
  } catch {
    return null;
  }

  const dir = path.dirname(resolved);
  if (dir.includes(delimiter)) return null;
  return dir;
}

/** Prepends the resolved direct Git directory to `env.PATH` when applicable. */
export async function configureDirectGitPath({
  env = process.env,
  platform = process.platform,
  shimPath = SYSTEM_GIT,
  findGit = defaultFindGit,
  delimiter = path.delimiter,
} = {}) {
  const pathValue = env.PATH;
  const dir = await resolveDirectGitDir({ platform, pathValue, env, shimPath, findGit, delimiter });
  if (dir === null) return { changed: false, dir: null };
  env.PATH = `${dir}${delimiter}${pathValue}`;
  return { changed: true, dir };
}

/** Memoizes one lazy configuration call so concurrent callers wait on the same promise. */
export function createDirectGitEnsurer(configure = configureDirectGitPath) {
  let pending = null;
  return () => {
    pending ??= Promise.resolve()
      .then(() => configure())
      .catch(() => ({ changed: false, dir: null }));
    return pending;
  };
}

export const ensureDirectGit = createDirectGitEnsurer();
