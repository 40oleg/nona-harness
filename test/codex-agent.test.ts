import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { after, before, mock, test } from "node:test";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";

// Windows runners may expose the temporary directory through its short path.
const directory = mkdtempSync(join(realpathSync.native(tmpdir()), "nona-codex-provider-"));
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
function isSafeDescendantPid(pid: number): boolean {
  return Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid;
}
function signalDescendant(pid: number, signal?: NodeJS.Signals | number): boolean {
  assert.ok(isSafeDescendantPid(pid), "refusing to signal an invalid or self PID");
  return process.kill(pid, signal);
}

test("a separate process sees only a live local turn, never its raw label or stale heartbeat", async () => {
  const { standaloneWorkers } = await import("../src/local-activity.js");
  const ctl = new AbortController();
  const dir = join(config.workDir, "local-activity");
  const { assertWorkDirectory } = await import("../src/config.js");
  assertWorkDirectory(dir);
  const previous = config.dashboard;
  config.dashboard = true;
  const pending = run("wait", {}, { signal: ctl.signal, label: "review private-label" });
  try {
    const records = () => existsSync(dir) ? readdirSync(dir).filter(x => x.endsWith(".json")) : [];
    for (let i = 0; i < 200 && !records().length; i++) await pause(25);
    assert.equal(records().length, 1);
    assert.doesNotMatch(readFileSync(join(dir, records()[0]), "utf8"), /private-label|fixture-only/);
    assert.deepEqual(standaloneWorkers(), []);
    const output = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
      `import { standaloneWorkers as read } from "./src/local-activity.ts";
       import { config } from "./src/config.ts";
       const current = read(), expired = read(Date.now() + 20000);
       config.repo = "owner/other";
       console.log(JSON.stringify([current, expired, read()]));`], { encoding: "utf8", timeout: 10000 });
    const [active, expired, foreign] = JSON.parse(output);
    assert.equal(active.length, 1);
    assert.equal(active[0].issue, 1);
    assert.equal(active[0].phase, "review");
    assert.deepEqual(expired, []);
    assert.deepEqual(foreign, []);
  } finally {
    ctl.abort();
    await pending;
    config.dashboard = previous;
  }
  assert.deepEqual(readdirSync(dir), []);
});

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
const reconnect = { type: "error", message: "Reconnecting... 2/5 (unexpected status 403 Forbidden: <html>\n  <head>\n</head>)" };
const answer = { type: "item.completed", item: { type: "agent_message", text: "Recovered answer" } };
const completed = { type: "turn.completed", usage: { output_tokens: 17 } };

test("Codex accepts a completed turn with a fresh answer after reconnect notices", async () => {
  const result = await run("reconnect", {
    events: [reconnect, { type: "error", message: "Reconnecting... 3/5" }, answer, completed],
    text: answer.item.text,
  });
  assert.equal(result.ok, true, result.text);
  assert.equal(result.text, answer.item.text);
  assert.equal(result.turns, 1);
  assert.deepEqual(result.usage, { output_tokens: 17 });
});

test("Codex reconnect cannot reuse a partial answer or another turn", async () => {
  const stale = await run("reconnect", { events: [reconnect, answer, completed], text: "Earlier output" });
  assert.equal(stale.ok, false);
  assert.equal(stale.error, "protocol_error");
  for (const events of [
    [answer, reconnect, completed],
    [reconnect, answer],
    [reconnect, completed, { type: "turn.started" }, answer, completed],
    [answer, completed, reconnect],
  ]) {
    const result = await run("reconnect", { events, text: answer.item.text });
    assert.equal(result.ok, false, JSON.stringify(events));
  }
});

test("Codex reconnect never clears a terminal failure, unrelated error or nonzero exit", async () => {
  const fatal = { type: "error", message: "Model requested is not supported." };
  for (const events of [
    [fatal, reconnect, answer, completed],
    [reconnect, fatal, answer, completed],
    [reconnect, { type: "turn.failed", error: { message: "Usage limit reached" } }, answer, completed],
    [{ ...reconnect, type: "turn.failed" }, answer, completed],
    [{ type: "error", message: "Reconnecting... 7/5" }, answer, completed],
    [{ type: "error", message: "Reconnecting... 1/3 failed" }, answer, completed],
  ]) {
    assert.equal((await run("reconnect", { events })).ok, false, JSON.stringify(events));
  }
  const result = await run("reconnect", { events: [reconnect, answer, completed], exitCode: 9 });
  assert.equal(result.ok, false);
  assert.match(result.text, /code 9/);
  const limit = await run("reconnect", {
    events: [reconnect, { type: "turn.failed", error: { message: "Usage limit reached" } }],
  });
  assert.equal(limit.ok, false);
  assert.equal(limit.stop, "rate_limit");
});

for (const scenario of ["empty-error", "empty-turn-failure"]) {
  test("Codex " + scenario + " remains a failure after a completed turn", async () => {
    const result = await run(scenario);
    assert.equal(result.ok, false);
    assert.match(result.text, /failed/i);
  });
}
for (const scenario of ["incomplete", "malformed", "invalid-shape", "missing-start", "unfinished-second-turn", "duplicate-completion", "late-message", "invalid-message"]) {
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
test("incomplete or invalid PID-file contents never reach native process signalling", () => {
  const sent: { pid: number; signal?: string | number }[] = [];
  const kill = mock.method(process, "kill", (pid: number, signal?: string | number) => { sent.push({ pid, signal }); return true; });
  try {
    for (const contents of ["", "0", "not-a-pid", "-1", "1.5", String(process.pid), String(Number.MAX_SAFE_INTEGER + 1)]) {
      try { signalDescendant(Number(contents), 0); } catch { /* rejected before signalling */ }
    }
    assert.deepEqual(sent, [], "an empty read becomes PID 0; no unsafe PID may reach process.kill");
    const validPid = process.pid + 1;
    signalDescendant(validPid, 0);
    assert.deepEqual(sent, [{ pid: validPid, signal: 0 }], "valid descendant probes must reach the native boundary");
  } finally {
    kill.mock.restore();
  }
});
test("Codex abort terminates the real child and its descendant", async () => {
  const descendant = join(directory, "descendant.pid");
  const controller = new AbortController();
  const pending = run("wait", { descendant }, { signal: controller.signal });
  let pid: number | undefined;
  try {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (existsSync(descendant)) {
        const candidate = Number(readFileSync(descendant, "utf8"));
        if (isSafeDescendantPid(candidate)) { pid = candidate; break; }
      }
      await pause(20);
    }
    assert.ok(pid !== undefined, "fixture child must publish a valid positive non-self PID before abort");
    controller.abort();
    const result = await pending;
    assert.equal(result.ok, false);
    for (let attempt = 0; attempt < 100; attempt++) {
      try { signalDescendant(pid, 0); } catch { return; }
      await pause(20);
    }
    assert.fail("Codex descendant survived cancellation");
  } finally {
    controller.abort();
    await pending.catch(() => {});
    if (pid !== undefined) try { signalDescendant(pid); } catch {}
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

test("Codex must deliver a nonempty final answer before publication", async () => {
  const result = await run("success", { text: "  " });
  assert.equal(result.ok, false);
  assert.equal(result.error, "protocol_error");
});
