import { setTimeout as sleep } from "node:timers/promises";
import { solveIssue } from "./agent.js";
import { config } from "./config.js";
import { createWorkspace, ensureClone, finalize, push, removeWorkspace } from "./git.js";
import * as gh from "./github.js";

const once = process.argv.includes("--once");
const running = new Map<number, Promise<void>>();
const shutdown = new AbortController();

async function handle(issue: gh.Issue, base: string): Promise<void> {
  const tag = `#${issue.number}`;
  console.log(`[${tag}] start: ${issue.title}`);
  await gh.claim(issue);
  const ws = await createWorkspace(issue.number, base);
  try {
    const result = await solveIssue(issue, ws.dir, shutdown.signal);
    if (shutdown.signal.aborted) throw new Error("harness shutting down");
    const hasChanges = await finalize(ws, `nona: resolve #${issue.number}`);
    if (!result.ok) throw new Error(result.summary);
    if (!hasChanges) throw new Error(`Agent made no changes.\n\n${result.summary}`);
    await push(ws);
    const prUrl = await gh.openPR(issue, ws.branch, base, result.summary);
    await gh.markDone(issue, prUrl);
    console.log(`[${tag}] PR: ${prUrl}`);
  } catch (e: any) {
    console.error(`[${tag}] failed: ${e.message}`);
    // On shutdown, hand the issue back to the queue instead of marking it failed.
    const mark = shutdown.signal.aborted ? gh.release(issue) : gh.markFailed(issue, e.message);
    await mark.catch((err) => console.error(`[${tag}] could not mark failed: ${err.message}`));
  } finally {
    await removeWorkspace(ws);
  }
}

async function tick(base: string): Promise<void> {
  const free = config.maxParallel - running.size;
  if (free <= 0) return;
  const issues = (await gh.listFreeIssues()).filter((i) => !running.has(i.number));
  for (const issue of issues.slice(0, free)) {
    const job = handle(issue, base)
      .catch((e) => console.error(`[#${issue.number}] crashed: ${e.message}`))
      .finally(() => running.delete(issue.number));
    running.set(issue.number, job);
  }
}

async function main(): Promise<void> {
  console.log(`nona: repo=${config.repo} label=${config.label} parallel=${config.maxParallel}`);
  await gh.ensureLabels();
  await ensureClone();
  const base = config.baseBranch || (await gh.defaultBranch());

  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.once(sig, () => {
      console.log(`\nnona: ${sig}, stopping ${running.size} agent(s)...`);
      shutdown.abort();
    });
  }

  while (!shutdown.signal.aborted) {
    try {
      await tick(base);
    } catch (e: any) {
      console.error(`nona: poll failed: ${e.message}`);
    }
    if (once) break;
    await sleep(config.pollIntervalSec * 1000, undefined, { signal: shutdown.signal }).catch(() => {});
  }

  await Promise.allSettled(running.values());
  console.log("nona: bye");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
