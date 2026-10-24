import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

/**
 * Run a command without a shell and return trimmed stdout. Throws on non-zero exit, and kills the
 * command after `timeoutMs`: a gh call stuck on a dropped connection once froze the whole poll loop
 * for four and a half hours.
 */
export async function sh(cmd: string, args: string[], cwd?: string, timeoutMs = 15 * 60_000): Promise<string> {
  try {
    const { stdout } = await run(cmd, args, { cwd, maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs, killSignal: "SIGKILL" });
    return stdout.trim();
  } catch (e: any) {
    const shown = args.map((a) => (a.length > 80 ? a.slice(0, 80) + "…" : a)).join(" ");
    if (e.killed && e.signal) throw new Error(`${cmd} ${shown} failed: timed out after ${Math.round(timeoutMs / 1000)}s (network?)`);
    const msg = (e.stderr || e.stdout || e.message || "").toString().trim();
    throw new Error(`${cmd} ${shown} failed: ${msg}`);
  }
}
