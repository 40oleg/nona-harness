import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Use the rejected request's own quota window, never a separate rate_limit
 * observation. Secondary throttles, missing headers and bad clocks fail closed. */
export function githubResetAt(response: string, now = Date.now()): number | undefined {
  const [headers, body] = response.split(/\r?\n\r?\n/, 2);
  if (body === undefined || !/^HTTP\/[\d.]+ (403|429)\b/.test(headers)) return;
  const values = (name: string) => headers.split(/\r?\n/)
    .filter(line => line.toLowerCase().startsWith(name + ":")).map(line => line.slice(name.length + 1).trim());
  if (values("retry-after").length || values("x-ratelimit-resource").join() !== "core" ||
      values("x-ratelimit-remaining").join() !== "0") return;
  const raw = values("x-ratelimit-reset").join();
  if (!/^\d+$/.test(raw)) return;
  const reset = Number(raw) * 1000;
  if (reset > now && reset <= now + 3_600_000) return reset + 1000;
}

/**
 * Run a command without a shell and return trimmed stdout. Throws on non-zero exit, and kills the
 * command after `timeoutMs`: a gh call stuck on a dropped connection once froze the whole poll loop
 * for four and a half hours.
 */
export async function sh(cmd: string, args: string[], cwd?: string, timeoutMs = 15 * 60_000): Promise<string> {
  const identity = cmd === "gh" && args.length === 2 && args[0] === "api" && args[1] === "user";
  try {
    const { stdout } = await run(cmd, identity ? [...args, "--include"] : args,
      { cwd, maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs, killSignal: "SIGKILL" });
    if (identity) return stdout.replace(/^HTTP\/[\s\S]*?\r?\n\r?\n/, "").trim();
    return stdout.trim();
  } catch (e: any) {
    const shown = args.map((a) => (a.length > 80 ? a.slice(0, 80) + "…" : a)).join(" ");
    if (e.killed && e.signal) throw new Error(`${cmd} ${shown} failed: timed out after ${Math.round(timeoutMs / 1000)}s (network?)`);
    if (identity) {
      const reset = githubResetAt(String(e.stdout ?? ""));
      if (reset) throw Object.assign(new Error("gh api user failed: API rate limit exceeded"), { githubResetAt: reset });
      // Do not put response headers or account data into the worker log.
      throw new Error("gh api user failed: " + (String(e.stderr ?? "").trim() || "identity unavailable"));
    }
    const msg = (e.stderr || e.stdout || e.message || "").toString().trim();
    throw new Error(`${cmd} ${shown} failed: ${msg}`);
  }
}
