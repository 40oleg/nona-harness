import assert from "node:assert/strict";
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, mock, test } from "node:test";
import { once } from "node:events";

const directory = mkdtempSync(join(tmpdir(), "nona-agent-cleanup-"));
Object.assign(process.env, { NONA_REPO: "owner/fixture", NONA_WORKDIR: directory,
  NONA_PROVIDER: "claude", NONA_CLAUDE_BIN: "cleanup-fixture", NONA_CODEX_BIN: "cleanup-fixture" });
after(() => rmSync(directory, { recursive: true, force: true }));
let agent: ChildProcess | undefined, killer: ChildProcess | undefined;
let scenario = "nonzero";
mock.module("node:child_process", { namedExports: { spawn: (cmd: string, args: string[], opts: SpawnOptions) => {
  if (cmd === "cleanup-fixture") {
    // Finite real worker stays alive on taskkill failure. Only fixture teardown can signal it.
    agent = spawn(process.execPath, ["-e", "setTimeout(()=>{}, 12000)"], opts);
    mock.method(agent, "kill", () => false);
    return agent;
  }
  assert.equal(cmd, "taskkill");
  assert.deepEqual(args, ["/PID", String(agent!.pid), "/T", "/F"]);
  const body = scenario === "stuck" ? "setTimeout(()=>{}, 12000)" : `process.exit(${scenario === "false-success" ? 0 : 5})`;
  killer = spawn(process.execPath, ["-e", body], { windowsHide: true, stdio: "ignore" });
  return killer;
} } });
const { runAgent } = await import("../src/agent.js");
const { config } = await import("../src/config.js");
const log = { info() {}, warn() {}, error() {} };
async function withDeadline<T>(work: Promise<T>, ms: number) {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(Error("adapter still waiting on live child's close")), ms);
    })]);
  } finally { clearTimeout(timer); }
}
async function reap() {
  mock.restoreAll();
  for (const process of [agent, killer]) {
    if (process && process.exitCode === null && process.signalCode === null) {
      process.ref();
      const exit = once(process, "exit");
      process.kill("SIGKILL");
      await exit;
    }
  }
}
for (const provider of ["claude", "codex"] as const) {
  test(`${provider} reports failed taskkill even if the root never closes`, { skip: process.platform !== "win32" }, async () => {
    config.provider = provider;
    config.agentTimeoutMin = 0.003;
    scenario = "nonzero";
    try {
      const result = await withDeadline(runAgent({ issue: 1, label: "cleanup", log, prompt: "", cwd: directory,
        model: "", mode: provider === "codex" ? "codex" : "subscription", signal: new AbortController().signal }), 3000);
      assert.equal(result.ok, false);
      assert.equal(result.timedOut, true);
      assert.equal(result.error, "cleanup_failed");
      assert.match(result.text, /taskkill.*5/i);
      assert.ok(result.text.includes(String(agent!.pid)));
      assert.equal(agent!.exitCode, null);
    } finally { await reap(); }
  });
}
for (const failure of ["stuck", "false-success"]) {
  test(`taskkill ${failure} cannot report a dead agent tree`, { skip: process.platform !== "win32" }, async () => {
    config.provider = "codex"; config.agentTimeoutMin = 0.003;
    scenario = failure;
    try {
      const result = await withDeadline(runAgent({ issue: 1, label: "cleanup", log, prompt: "", cwd: directory,
        model: "", mode: "codex", signal: new AbortController().signal }), 7500);
      assert.equal(result.error, "cleanup_failed");
      assert.equal(result.ok, false);
      assert.equal(agent!.exitCode, null);
    } finally { await reap(); }
  });
}
