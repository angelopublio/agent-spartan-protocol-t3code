// "Continue threads after restarts" is on in T3 Code when a run goes on. See support/checks.mjs.

import { crossCheck } from "./support/checks.mjs";

crossCheck("setting", { sameRun: true });
