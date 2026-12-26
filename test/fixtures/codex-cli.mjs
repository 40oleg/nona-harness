import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";

let input = "";
for await (const chunk of process.stdin) input += chunk;
const request = JSON.parse(input);
const args = process.argv.slice(2);
const emit = (value) => process.stdout.write(JSON.stringify(value) + "\n");
if (request.capture) writeFileSync(request.capture, JSON.stringify({ args, cwd: process.cwd() }));
const outputAt = args.indexOf("--output-last-message");
const output = outputAt < 0 ? null : args[outputAt + 1];
emit({ type: "thread.started", thread_id: "fixture-thread" });
if (request.scenario !== "missing-start") emit({ type: "turn.started" });
if (request.scenario === "reconnect") {
  for (const event of request.events) emit(event);
  if (output && request.text !== undefined) writeFileSync(output, request.text);
  process.exitCode = request.exitCode ?? 0;
} else if (request.scenario === "wait") {
  if (request.descendant) {
    const descendant = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore", windowsHide: true });
    const ready = request.descendant + ".tmp";
    writeFileSync(ready, String(descendant.pid));
    renameSync(ready, request.descendant);
  }
  emit({ type: "item.started", item: { id: "work", type: "command_execution", command: "fixture-only", status: "in_progress" } });
  setInterval(() => {}, 1000);
} else if (request.scenario === "rate-limit") {
  emit({ type: "turn.failed", error: { message: "Usage limit reached, try again later." } });
} else if (request.scenario === "model-error") {
  emit({ type: "error", message: "Model fixture-model is not supported." });
} else if (request.scenario === "malformed") {
  process.stdout.write("{broken json\n");
} else if (request.scenario === "invalid-shape") {
  process.stdout.write("null\n");
} else if (request.scenario === "incomplete") {
  emit({ type: "item.completed", item: { id: "partial", type: "agent_message", text: "Partial response" } });
} else {
  if (request.scenario === "invalid-message") emit({ type: "item.completed", item: { type: "agent_message", text: null } });
  if (request.scenario === "empty-error") emit({ type: "error", message: "" });
  if (request.scenario === "empty-turn-failure") emit({ type: "turn.failed", error: { message: "" } });
  emit({ type: "item.completed", item: { id: "progress", type: "agent_message", text: "Progress is not the final answer" } });
  emit({ type: "item.completed", item: { id: "final", type: "agent_message", text: request.text ?? "Final answer" } });
  if (output) writeFileSync(output, request.text ?? "Final answer");
  emit({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 7 } });
  if (request.scenario === "unfinished-second-turn") emit({ type: "turn.started" });
  if (request.scenario === "late-message") emit({ type: "item.completed", item: { type: "agent_message", text: "late" } });
  if (request.scenario === "duplicate-completion") emit({ type: "turn.completed" });
  if (request.scenario === "nonzero") process.exitCode = 9;
}
