import { log } from "./log.js";
import { config } from "./config.js";

/** Model tiers, cheapest → strongest. */
export type Tier = "haiku" | "sonnet" | "opus" | "fable";

/** Model id passed to the agent per tier. Aliases resolve to the latest model the CLI/SDK knows. */
export const MODEL: Record<Tier, string> = {
  haiku: process.env.NONA_MODEL_HAIKU || (config.provider === "codex" ? process.env.NONA_CODEX_MODEL || "" : "haiku"),
  sonnet: process.env.NONA_MODEL_SONNET || (config.provider === "codex" ? process.env.NONA_CODEX_MODEL || "" : "sonnet"),
  opus: process.env.NONA_MODEL_OPUS || (config.provider === "codex" ? process.env.NONA_CODEX_MODEL || "" : "opus"),
  fable: process.env.NONA_MODEL_FABLE || (config.provider === "codex" ? process.env.NONA_CODEX_MODEL || "" : "claude-fable-5-1"),
};

/** The requested policy can differ from the account's verified CLI catalog. */
export const MODEL_ROUTING = ([
  ["Simple", "haiku"],
  ["Standard", "sonnet"],
  ["Complex", "opus"],
  ["Review", "fable"],
] as const).map(([difficulty, tier]) => ({
  difficulty,
  requested: process.env[`NONA_MODEL_DESIRED_${tier.toUpperCase()}`] || MODEL[tier],
  effective: MODEL[tier],
}));

/** How hard a single subtask is, as judged by the planner. */
export type Difficulty = "trivial" | "standard" | "hard";

/** Who implements a subtask of a given difficulty. */
export const IMPLEMENTER: Record<Difficulty, Tier> = {
  trivial: "haiku", // mechanical edits, docs, config, renames, adding a small file
  standard: "sonnet", // a normal bug fix / feature in a few files with a clear approach
  hard: "opus", // cross-cutting changes, tricky algorithms, concurrency, unclear root cause
};

/** Planning: cheap triage first; complex issues get re-planned by a stronger model. */
export const TRIAGE: Tier = "sonnet";
export const DEEP_PLANNER: Tier = "opus";

/** Reviewer for complex work: Fable, falling back to Opus when Fable is unavailable / out of limits. */
export const REVIEWERS: Tier[] = ["fable", "opus"];
/** Fixes requested by the reviewer are applied by this tier. */
export const FIXER: Tier = "opus";

// ---- availability --------------------------------------------------------------------------

const unavailableUntil = new Map<Tier, number>();

export function isAvailable(t: Tier): boolean {
  return (unavailableUntil.get(t) ?? 0) <= Date.now();
}

export function markUnavailable(t: Tier, until: number, why: string): void {
  unavailableUntil.set(t, until);
  log("warn", "models", `${t} unavailable until ${new Date(until).toLocaleString()} (${why})`);
}

/** Agent errors after which we try the next model in a fallback chain instead of giving up. */
export const FALLBACK_ERRORS = new Set(["rate_limit", "model_not_found", "overloaded", "server_error"]);
