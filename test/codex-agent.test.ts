import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";

const directory = mkdtempSync(join(tmpdir(), "nona-codex-provider-"));
process.env.NONA_REPO = "40oleg/provider-fixture";
process.env.NONA_PROVIDER = "codex";
process.env.NONA_CODEX_BIN = process.execPath;
process.env.NONA_CODEX_ARGS = JSON.stringify([resolve("test/fixtures/codex-cli.mjs")]);
process.env.NONA_CODEX_CONFIG = JSON.stringify(['windows.sandbox="mxc"', "sandbox_workspace_write.network_access=true"]);
process.env.NONA_WORKDIR = join(directory, "harness");
let runAgent: typeof import("../src/agent.js").runAgent;
let config: typeof import("../src/config.js").config;
const messages: string[] = [];
const log = {
  info: (message: string) => messages.push(message),
  warn: (message: string) => messages.push(message),
  error: (message: string) => messages.push(message),
};
before(async () => {
  ({ runAgent } = await import("../src/agent.js"));
  ({ config } = await import("../src/config.js"));
});
after(() => rmSync(directory, { recursive: true, force: true }));
function run(scenario: string, extras: Record<string, unknown> = {}, options: Record<string, unknown> = {}) {
  return runAgent({
    issue: 1, log, label: "test", prompt: JSON.stringify({ scenario, ...extras }),
    cwd: directory, model: "", mode: "codex" as any,
    signal: new AbortController().signal, ...options,
  });
}

test("Codex provider returns final text and real token usage without a fabricated dollar cost", async () => {
  const result = await run("success", { text: '{"subtasks":[{"title":"fixture"}]}' });
  assert.equal(result.ok, true, result.text);
  assert.equal(result.text, '{"subtasks":[{"title":"fixture"}]}');
  assert.equal((result as any).costKnown, false);
  assert.deepEqual((result as any).usage, { input_tokens: 100, cached_input_tokens: 40, output_tokens: 7 });
  assert.equal(result.turns, 1);
});

test("Codex invocation honors read-only and avoids Claude model aliases and flags", async () => {
  const capture = join(directory, "read-only.json");
  const result = await run("success", { capture }, { readOnly: true });
  assert.equal(result.ok, true, result.text);
  const { args, cwd } = JSON.parse(readFileSync(capture, "utf8"));
  assert.equal(cwd, directory);
  assert.equal(args[0], "exec");
  assert.equal(args[args.indexOf("--sandbox") + 1], "read-only");
  assert.ok(args.includes("--json"));
  assert.ok(args.includes("--ephemeral"));
  assert.ok(args.includes("approval_policy=\"never\""));
  assert.ok(args.includes("features.multi_agent=false"));
  assert.ok(args.includes('windows.sandbox="mxc"'), "Codex configuration must reach exec rather than launcher arguments");
  assert.ok(args.includes("sandbox_workspace_write.network_access=true"));
  assert.ok(!args.includes("--model"));
  assert.ok(!args.includes("--max-turns"));
  assert.ok(!args.includes("--dangerously-skip-permissions"));
});

test("Codex explicit model and write sandbox are forwarded to the Codex CLI", async () => {
  const capture = join(directory, "write.json");
  const result = await run("success", { capture }, { model: "fixture-model" });
  assert.equal(result.ok, true, result.text);
  const { args } = JSON.parse(readFileSync(capture, "utf8"));
  assert.equal(args[args.indexOf("--model") + 1], "fixture-model");
  assert.equal(args[args.indexOf("--sandbox") + 1], "workspace-write");
});

test("Codex nonzero process exit cannot be hidden by successful JSON events", async () => {
  const result = await run("nonzero");
  assert.equal(result.ok, false);
  assert.match(result.text, /9/);
});
for (const scenario of ["empty-error", "empty-turn-failure"]) {
  test("Codex " + scenario + " remains a failure after a completed turn", async () => {
    const result = await run(scenario);
    assert.equal(result.ok, false);
    assert.match(result.text, /failed/i);
  });
}
for (const scenario of ["incomplete", "malformed", "invalid-shape"]) {
  test("Codex " + scenario + " stream is not reported as a successful turn", async () => {
    const result = await run(scenario);
    assert.equal(result.ok, false);
    assert.match(result.text, /incomplete|JSON|protocol/i);
  });
}
test("Codex usage limit returns the existing rate-limit stop contract", async () => {
  const result = await run("rate-limit");
  assert.equal(result.ok, false);
  assert.equal(result.stop, "rate_limit");
});
test("Codex unsupported model participates in the existing model fallback", async () => {
  const result = await run("model-error");
  assert.equal(result.ok, false);
  assert.equal(result.error, "model_not_found");
});
test("Codex abort terminates the real child and its descendant", async () => {
  const descendant = join(directory, "descendant.pid");
  const controller = new AbortController();
  const pending = run("wait", { descendant }, { signal: controller.signal });
  for (let attempt = 0; attempt < 100 && !existsSync(descendant); attempt++) await pause(20);
  assert.ok(existsSync(descendant), "fixture child must be running before abort");
  const pid = Number(readFileSync(descendant, "utf8"));
  try {
    controller.abort();
    const result = await pending;
    assert.equal(result.ok, false);
    for (let attempt = 0; attempt < 100; attempt++) {
      try { process.kill(pid, 0); } catch { return; }
      await pause(20);
    }
    assert.fail("Codex descendant survived cancellation");
  } finally {
    try { process.kill(pid); } catch {}
  }
});
test("Codex timeout returns failure and the timeout marker", async () => {
  const previous = config.agentTimeoutMin;
  config.agentTimeoutMin = 0.003;
  try {
    const result = await run("wait");
    assert.equal(result.ok, false);
    assert.equal(result.timedOut, true);
  } finally {
    config.agentTimeoutMin = previous;
  }
});
