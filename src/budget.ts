import { join } from "node:path";
import { config } from "./config.js";
import { createStateStore } from "./state.js";

/** Shared store for <workdir>/state.json (persisted api spend for NONA_BUDGET_USD). */
export const stateStore = createStateStore(join(config.workDir, "state.json"));
