// Persistent harness state (<workdir>/state.json). Node built-ins only, so tests can import it without config.
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export interface State {
  /** USD spent in api mode, across restarts. Subscription runs don't count. */
  apiSpentUsd: number;
}

export interface StateStore {
  read(): Promise<State>;
  /** Adds to the persisted api spend and returns the new total. Values <= 0 or not finite are ignored. */
  addApiSpend(usd: number): Promise<number>;
}

/** True when a cap is set and it has been reached. */
export function budgetReached(spent: number, cap: number | undefined): boolean {
  return cap !== undefined && spent >= cap;
}

/** Raw file contents; unknown fields are kept when writing back. Missing or corrupt file → {}. */
async function readRaw(file: string): Promise<Record<string, unknown>> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (e: any) {
    if (e.code === "ENOENT") return {};
    throw e;
  }
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

function spentOf(raw: Record<string, unknown>): number {
  const v = raw.apiSpentUsd;
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
}

/** Write to a temp file, then rename over the target. Rename can hit EPERM/EBUSY on Windows → retry. */
async function writeAtomic(file: string, data: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(tmp, data, "utf8");
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(tmp, file);
      return;
    } catch (e: any) {
      if (attempt >= 9 || !["EPERM", "EBUSY", "EACCES"].includes(e.code)) {
        await rm(tmp, { force: true }).catch(() => {});
        throw e;
      }
      await sleep(20 * (attempt + 1));
    }
  }
}

const stores = new Map<string, StateStore>();

/** One store per path, so all callers share the same lock. */
export function createStateStore(file: string): StateStore {
  const existing = stores.get(file);
  if (existing) return existing;

  // Promise-chain mutex: every read-modify-write runs after the previous one settled.
  let chain: Promise<unknown> = Promise.resolve();
  function locked<T>(fn: () => Promise<T>): Promise<T> {
    const run = chain.then(fn);
    chain = run.catch(() => {}); // one failure must not break later updates
    return run;
  }

  const store: StateStore = {
    read: () => locked(async () => ({ apiSpentUsd: spentOf(await readRaw(file)) })),
    addApiSpend: (usd) =>
      locked(async () => {
        const raw = await readRaw(file);
        const spent = spentOf(raw);
        if (!Number.isFinite(usd) || usd <= 0) return spent;
        const total = spent + usd;
        await writeAtomic(file, JSON.stringify({ ...raw, apiSpentUsd: total }, null, 2) + "\n");
        return total;
      }),
  };
  stores.set(file, store);
  return store;
}
