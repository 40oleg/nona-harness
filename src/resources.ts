import { constants as osConstants, setPriority } from "node:os";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { config, isNona } from "./config.js";
import { log } from "./log.js";

/** Lower our own priority; on Windows and Unix, agents, builds and tests we spawn inherit it. */
export function lowerPriority(): void {
  if (isNona && process.platform === "win32") {
    execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File",
      fileURLToPath(new URL("../scripts/limit-process.ps1", import.meta.url)), String(process.pid),
      String(config.cpuAffinityMask)], { windowsHide: true });
    return;
  }
  if (config.priority === "normal") return;
  const p = config.priority === "low" ? osConstants.priority.PRIORITY_LOW : osConstants.priority.PRIORITY_BELOW_NORMAL;
  try {
    setPriority(p);
  } catch (e: any) {
    log("warn", "nona", `could not lower process priority: ${e.message}`);
  }
}

/**
 * Keep Windows from going to sleep on idle while the harness runs (on battery the laptop slept after
 * 15 min and froze agents, CI fixes and merges for hours). Closing the lid or choosing Sleep still
 * works. A helper process holds ES_SYSTEM_REQUIRED and dies with the harness.
 */
export function preventSleep(): (() => void) | undefined {
  if (process.platform !== "win32" || !config.preventSleep) return;
  const ps = `Add-Type -Name P -Namespace W -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint f);';` +
    `[W.P]::SetThreadExecutionState([uint32]2147483649) | Out-Null; [Console]::OpenStandardInput().ReadByte() | Out-Null`;
  try {
    const child = spawn("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
    child.on("error", (e) => log("warn", "nona", `could not keep the computer awake: ${e.message}`));
    const stop = () => { try { child.kill(); } catch { /* already gone */ } };
    log("info", "nona", "keeping the computer awake while running (NONA_PREVENT_SLEEP=false to allow sleep)");
    return stop;
  } catch (e: any) {
    log("warn", "nona", `could not keep the computer awake: ${e.message}`);
  }
}
