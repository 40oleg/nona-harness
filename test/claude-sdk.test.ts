import assert from "node:assert/strict";
import { mock, test } from "node:test";

Object.assign(process.env, { NONA_REPO: "owner/sdk-fixture", NONA_PROVIDER: "claude" });
const calls: any[] = [];
let interrupt: (() => void) | undefined;
mock.module("@anthropic-ai/claude-agent-sdk", { namedExports: {
  query: async function* ({ options }: any) {
    calls.push(options);
    interrupt?.();
    yield { type: "result", subtype: "success", result: "done", num_turns: 1, total_cost_usd: 0.2 };
  },
} });
const { runAgent } = await import("../src/agent.js");
function run(signal: AbortSignal, readOnly = false) {
  return runAgent({ issue: 1, label: "sdk", log: { info() {}, warn() {}, error() {} },
    prompt: "fixture", cwd: ".", model: "fixture", mode: "api", signal, readOnly });
}
test("the SDK is never invoked for cancelled work", async () => {
  const result = await run(AbortSignal.abort());
  assert.equal(calls.length, 0);
  assert.equal(result.ok, false);
});
test("cancellation wins even if the SDK ends by yielding success", async () => {
  const controller = new AbortController();
  interrupt = () => controller.abort();
  try { assert.equal((await run(controller.signal)).ok, false); }
  finally { interrupt = undefined; }
});
for (const readOnly of [true, false]) {
  test("SDK foreground and tool restrictions for readOnly=" + readOnly, async () => {
    assert.equal((await run(new AbortController().signal, readOnly)).ok, true);
    const opts = calls.at(-1);
    assert.equal(opts.env?.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS, "1");
    assert.ok(opts.disallowedTools.includes("Monitor"));
    assert.equal(opts.disallowedTools.includes("Edit"), readOnly);
  });
}
