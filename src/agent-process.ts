import { spawn, type ChildProcess } from "node:child_process";
import { setTimeout as pause } from "node:timers/promises";

export class AgentCleanupError extends Error {}

const cleanupDeadlineMs = 5000;
type Exit = { code: number | null; exitSignal: NodeJS.Signals | null };

async function stopGroup(pid: number, signal: AbortSignal): Promise<void> {
  try {
    process.kill(-pid, "SIGTERM");
    await pause(150, undefined, { signal });
    process.kill(-pid, "SIGKILL");
    // A signal was sent. Wait until the OS confirms there are no more members.
    for (;;) {
      process.kill(-pid, 0);
      await pause(50, undefined, { signal });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

/** On abort require both successful tree termination and the owned child's close event. */
export async function waitForAgentExit(child: ChildProcess, signal: AbortSignal): Promise<Exit> {
  const closed = new Promise<Exit>(resolve => child.once("close", (code, exitSignal) => resolve({ code, exitSignal })));
  let abort!: () => void;
  const cancelled = new Promise<void>(resolve => { abort = () => resolve(); });
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  let killer: ChildProcess | undefined;
  let deadline: NodeJS.Timeout | undefined;
  const cancelProbe = new AbortController();
  try {
    const exit = await Promise.race([closed, cancelled]);
    if (exit) return exit;
    const stop = async () => {
      if (!child.pid) return; // Spawn failed, no process tree was created.
      if (process.platform !== "win32") return stopGroup(child.pid, cancelProbe.signal);
      if (child.exitCode !== null || child.signalCode !== null) throw Error("root already exited before taskkill could verify its tree");
      await new Promise<void>((resolve, reject) => {
        killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
        killer.once("error", reject);
        killer.once("close", (code, sig) => code === 0 ? resolve() : reject(Error(`taskkill exited with ${sig ?? "code " + code}`)));
      });
    };
    const timeout = new Promise<never>((_, reject) => {
      deadline = setTimeout(() => reject(Error("tree termination was not confirmed before the cleanup deadline")), cleanupDeadlineMs);
    });
    const [outcome] = await Promise.race([Promise.all([closed, stop()]), timeout]);
    return outcome;
  } catch (error) {
    // Best effort for our direct child only. Descendants may survive a failed tree kill.
    child.kill("SIGKILL");
    for (const stream of [child.stdin, child.stdout, child.stderr]) stream?.destroy();
    child.unref();
    throw new AgentCleanupError(`Agent process tree cleanup failed (PID ${child.pid ?? "unknown"}): ${(error as Error).message}`);
  } finally {
    clearTimeout(deadline);
    cancelProbe.abort();
    if (killer && killer.exitCode === null && killer.signalCode === null) {
      killer.kill("SIGKILL");
      killer.unref();
    }
    signal.removeEventListener("abort", abort);
  }
}
