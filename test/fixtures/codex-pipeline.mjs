// A deterministic, offline Codex CLI for a complete review and repair cycle.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

let prompt = "";
for await (const chunk of process.stdin) prompt += chunk;
const arg = name => process.argv[process.argv.indexOf(name) + 1];
assert.match(prompt, /Never read, list, write or execute files outside this worktree/);
const file = "src/runtime/value.ts";
const value = n => "export const value = " + n + ";\n";
let reply;
if (prompt.startsWith("You are the planner")) {
  assert.equal(arg("--sandbox"), "read-only");
  reply = JSON.stringify({ complexity: "complex", rationale: "Requires review",
    subtasks: [{ title: "Add runtime value", instructions: "Use the required value", difficulty: "hard" }] });
} else if (prompt.startsWith("You are implementing")) {
  assert.equal(arg("--sandbox"), "workspace-write");
  mkdirSync("src/runtime", { recursive: true });
  writeFileSync(file, value(1));
  reply = "Implemented the runtime value.";
} else if (prompt.startsWith("You are a senior code reviewer")) {
  assert.equal(arg("--sandbox"), "read-only");
  reply = JSON.stringify(readFileSync(file, "utf8") === value(2)
    ? { verdict: "approve", summary: "Verified value 2.", findings: [] }
    : { verdict: "request_changes", summary: "Incorrect value.",
        findings: [{ file, severity: "blocking", comment: "Set the value to 2." }] });
} else {
  assert.equal(arg("--sandbox"), "workspace-write");
  assert.match(prompt, /^A reviewer requested changes/);
  assert.ok(prompt.includes("Set the value to 2."));
  writeFileSync(file, value(2));
  reply = "Fixed the value.";
}
for (const event of [{ type: "turn.started" },
  { type: "item.completed", item: { type: "agent_message", text: reply } }, { type: "turn.completed" }])
  console.log(JSON.stringify(event));
writeFileSync(arg("--output-last-message"), reply);
