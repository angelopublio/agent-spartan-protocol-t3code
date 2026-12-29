// The end of the earlier agent cannot be confirmed when a run goes on. See support/checks.mjs.

import { crossCheck } from "./support/checks.mjs";

crossCheck("end", { sameRun: true });
