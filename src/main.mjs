// Loaded by the workflow file in T3 Code's folder, which provides `T3`, `Effect` and `Schema`.

import { createHost } from "./host.mjs";
import { defineWorkflows } from "./workflow.mjs";

defineWorkflows(globalThis, createHost());
