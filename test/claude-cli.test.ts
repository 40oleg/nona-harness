import assert from "node:assert/strict";
import { spawn, type SpawnOptions } from "node:child_process";
import { after, mock, test } from "node:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";

const directory = mkdtempSync(join(tmpdir(), "nona-claude-cli-"));
Object.assign(process.env, { NONA_REPO: "owner/fixture", NONA_PROVIDER: "claude", NONA_WORKDIR: directory });
after(() => rmSync(directory, { recursive: true, force: true }));
const fixture = `
  const { spawn } = require("node:child_process");
  const { writeFileSync, renameSync } = require("node:fs");
  let prompt = ""; process.stdin.on("data", d => prompt += d);
  process.stdin.on("end", () => {
    const {scenario, file} = JSON.parse(prompt);
    if (scenario === "wait") {
      const worker = spawn(process.execPath, ["-e", "setTimeout(()=>{}, 8000)"], { stdio: "ignore", windowsHide: true });
      writeFileSync(file + ".tmp", String(worker.pid)); renameSync(file + ".tmp", file);
    }
    if (scenario === "rate_limit" || scenario === "billing_error")
      console.log(JSON.stringify({type: "assistant", error: scenario}));
    const answer = {type: "result", subtype: "success", result: "done", num_turns: 1, total_cost_usd: 0.1};
    if (scenario === "malformed") console.log("{bad json");
    if (scenario === "ambiguous-flag") answer.is_error = 0;
    if (scenario === "stream-error") console.log(JSON.stringify({type: "error", error: {type: "rate_limit_error", message: "Rate limit reached"}}));
    if (scenario === "missing") return;
    if (scenario === "empty") answer.result = " ";
    if (scenario === "invalid-text") answer.result = {incomplete: true};
    if (scenario === "invalid-cost") answer.total_cost_usd = "unavailable";
    if (scenario === "overloaded") console.log(JSON.stringify({type: "assistant", error: "overloaded"}));
    console.log(JSON.stringify(answer));
    if (scenario === "duplicate") console.log(JSON.stringify({...answer, is_error: true}));
    if (["nonzero", "wait", "rate_limit", "billing_error"].includes(scenario)) process.exitCode = 9;
  });
`;
let launches = 0;
mock.module("node:child_process", { namedExports: { spawn: (cmd: string, args: string[], options: SpawnOptions) => {
  if (cmd !== "claude-fixture") return spawn(cmd, args, options);
  launches++;
  return spawn(process.execPath, ["-e", fixture], options);
} } });
process.env.NONA_CLAUDE_BIN = "claude-fixture";
const { runAgent } = await import("../src/agent.js");
function run(scenario: string, signal = new AbortController().signal, file?: string) {
  return runAgent({ issue: 1, label: "cli", log: { info() {}, warn() {}, error() {} },
    prompt: JSON.stringify({ scenario, file }), cwd: directory, model: "fixture", mode: "subscription", signal });
}

test("an already cancelled CLI request never launches an agent", async () => {
  const before = launches;
  const result = await run("ok", AbortSignal.abort());
  assert.equal(launches, before);
  assert.equal(result.ok, false);
  assert.match(result.text, /abort/i);
});
test("a successful Claude event cannot hide a nonzero exit", async () => {
  const result = await run("nonzero");
  assert.equal(result.ok, false);
  assert.equal(result.costUsd, 0.1);
  assert.match(result.text, /code 9/);
});
for (const [error, stop] of [["rate_limit", "rate_limit"], ["billing_error", "billing"]]) {
  test(`a nonzero exit retains Claude's ${stop} classification`, async () => {
    const result = await run(error);
    assert.equal(result.ok, false);
    assert.equal(result.stop, stop);
  });
}
test("cancelling a CLI request after its success event terminates its working descendant", async () => {
  const controller = new AbortController();
  const file = join(directory, "child.pid");
  const pending = run("wait", controller.signal, file);
  try {
    for (let i = 0; i < 150 && !existsSync(file); i++) await pause(20);
    const pid = Number(readFileSync(file, "utf8"));
    assert.ok(Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid);
    controller.abort();
    const result = await pending;
    let gone = false;
    for (let i = 0; i < 100 && !gone; i++) {
      try { process.kill(pid, 0); } catch (error) {
        assert.equal((error as NodeJS.ErrnoException).code, "ESRCH");
        gone = true;
      }
      if (!gone) await pause(20);
    }
    assert.ok(gone, "the CLI's descendant must be gone before cancellation settles");
    assert.equal(result.ok, false);
    assert.match(result.text, /abort/i);
  } finally { controller.abort(); await pending; }
});

for (const scenario of ["duplicate", "empty", "invalid-text", "ambiguous-flag", "malformed", "missing"]) {
  test("Claude rejects " + scenario + " protocol results even on zero exit", async () => {
    const result = await run(scenario);
    assert.equal(result.ok, false);
    assert.equal(result.error, "protocol_error");
    assert.match(result.text, /protocol|invalid|missing/i);
  });
}
test("an assistant error cannot be published as a successful implementation", async () => {
  const result = await run("overloaded");
  assert.equal(result.ok, false);
  assert.equal(result.error, "overloaded");
});
test("invalid usage metadata does not crash the controller or corrupt cost totals", async () => {
  const result = await run("invalid-cost");
  assert.equal(result.ok, true);
  assert.equal(result.costKnown, false);
  assert.equal(result.costUsd, 0);
});

test("Claude stream errors keep their cause when followed by a success result", async () => {
  const result = await run("stream-error");
  assert.equal(result.ok, false);
  assert.equal(result.stop, "rate_limit");
  assert.match(result.text, /Rate limit reached/);
});
