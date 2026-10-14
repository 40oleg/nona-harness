import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Run a command without a shell and return trimmed stdout. Throws on non-zero exit. */
export async function sh(cmd: string, args: string[], cwd?: string): Promise<string> {
  try {
    const { stdout } = await run(cmd, args, { cwd, maxBuffer: 64 * 1024 * 1024 });
    return stdout.trim();
  } catch (e: any) {
    const msg = (e.stderr || e.stdout || e.message || "").toString().trim();
    throw new Error(`${cmd} ${args.join(" ")} failed: ${msg}`);
  }
}
