import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";

const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("NONA_")));
function checkout() {
  // Nested under the tests so --import tsx resolves the installed package. No live harness files.
  const root = mkdtempSync(resolve("test", "operator fixture "));
  cpSync(resolve("scripts"), join(root, "scripts"), { recursive: true });
  mkdirSync(join(root, "src"));
  cpSync(resolve("src/config.ts"), join(root, "src/config.ts"));
  cpSync(resolve("src/nona-target.ts"), join(root, "src/nona-target.ts"));
  writeFileSync(join(root, ".env"), "NONA_REPO=40oleg/nona\nNONA_WORKDIR=operator-data\n");
  writeFileSync(join(root, "src/main.ts"), `
    import { spawn } from "node:child_process";
    import { writeFileSync } from "node:fs";
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore", windowsHide: true });
    writeFileSync("fixture-child.pid", String(child.pid));
  `);
  return root;
}
function bg(root: string, action: string, ...args: string[]) {
  return spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File",
    join(root, "scripts/bg.ps1"), action, ...args], { cwd: root, encoding: "utf8", env, windowsHide: true, timeout: 14000 });
}
test("the log follower uses the same .env work directory and honors an environment override", async () => {
  const root = checkout();
  try {
    for (const directory of ["operator-data", "override"]) {
      mkdirSync(join(root, directory, "logs"), { recursive: true });
      writeFileSync(join(root, directory, "logs/issue-5.log"), `log from ${directory}\n`);
      const child = spawn(process.execPath, [join(root, "scripts/logs.mjs"), "#5"], { cwd: root, windowsHide: true,
        env: directory === "override" ? { ...env, NONA_WORKDIR: "override" } : env });
      let output = "";
      const closed = once(child, "close");
      const deadline = setTimeout(() => child.kill(), 4000);
      child.stdout.on("data", data => {
        output += data;
        if (output.includes(`log from ${directory}`)) child.kill();
      });
      try { await closed; } finally { clearTimeout(deadline); child.kill(); }
      assert.ok(output.includes(`log from ${directory}`), output);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("operator status and stop still find the configured logs when the repository name becomes invalid", () => {
  const root = checkout();
  try {
    for (const action of ["status", "stop", "start"]) {
      const result = spawnSync(process.execPath, ["--import", "tsx", "scripts/background-config.mjs", action],
        { cwd: root, env: { ...env, NONA_REPO: "bad/owner/name" }, encoding: "utf8", timeout: 5000 });
      if (action === "start") {
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /NONA_REPO/);
      } else {
        assert.equal(result.status, 0, result.stderr);
        assert.equal(JSON.parse(result.stdout).workDir, join(root, "operator-data"));
      }
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("background status finds the operator log configured only in .env", { skip: process.platform !== "win32" }, () => {
  const root = checkout();
  try {
    mkdirSync(join(root, "operator-data/logs"), { recursive: true });
    writeFileSync(join(root, "operator-data/logs/nona.log"), "operator log sentinel");
    const result = bg(root, "status");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /operator log sentinel/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("matching executable, PID and timestamp cannot authorize stopping a lookalike command", { skip: process.platform !== "win32" }, () => {
  const root = checkout();
  const decoy = spawn(process.execPath, ["-e", "setTimeout(() => {}, 15000)", "--", join(root, "src/main.ts")],
    { stdio: "ignore", windowsHide: true });
  try {
    assert.ok(decoy.pid && decoy.pid > 0);
    const info = spawnSync("powershell", ["-NoProfile", "-Command",
      `(Get-Process -Id ${decoy.pid}).StartTime.ToUniversalTime().ToString("o")`], { encoding: "utf8" });
    assert.equal(info.status, 0, info.stderr);
    mkdirSync(join(root, ".nona"));
    writeFileSync(join(root, ".nona/harness-process.json"), JSON.stringify({ pid: decoy.pid,
      startedUtc: info.stdout.trim(), checkout: root, executable: process.execPath }));
    const stopped = bg(root, "stop");
    assert.notEqual(stopped.status, 0);
    assert.match(stopped.stderr, /not this checkout's controller/i);
    assert.ok(process.kill(decoy.pid, 0));
  } finally { decoy.kill(); rmSync(root, { recursive: true, force: true }); }
});
test("background start, held restart and verified tree stop operate only on the recorded controller", { skip: process.platform !== "win32" }, () => {
  const root = checkout();
  writeFileSync(join(root, ".env"), "NONA_CPU_AFFINITY_MASK=1\n", { flag: "a" });
  const recordPath = join(root, ".nona/harness-process.json");
  let original = "";
  try {
    const start = bg(root, "start", "-Parallel", "20");
    assert.equal(start.status, 0, start.stderr);
    assert.ok(existsSync(join(root, "operator-data/logs/bg-stderr.log")));
    original = readFileSync(recordPath, "utf8");
    const record = JSON.parse(original);
    const childPid = Number(readFileSync(join(root, "fixture-child.pid"), "utf8"));
    assert.ok(Number.isSafeInteger(record.pid) && record.pid > 0 && record.pid !== process.pid);
    assert.ok(Number.isSafeInteger(childPid) && childPid > 0 && childPid !== process.pid);
    assert.ok(process.kill(childPid, 0));
    assert.equal(record.checkout, root);
    assert.match(bg(root, "status").stdout, new RegExp(`running .*\\b${record.pid}\\b`, "i"));
    assert.equal(record.parallel, 20);
    assert.equal(record.processorAffinity, 1);
    const policy = spawnSync("powershell", ["-NoProfile", "-Command",
      `Get-Process -Id ${record.pid},${childPid} | ForEach-Object { "$($_.ProcessorAffinity.ToInt64()) $($_.PriorityClass)" }`], { encoding: "utf8" });
    assert.deepEqual(policy.stdout.trim().split(/\r?\n/), ["1 BelowNormal", "1 BelowNormal"], policy.stderr);
    assert.equal(bg(root, "start").status, 0);
    assert.equal(readFileSync(recordPath, "utf8"), original);
    for (const dir of [".nona", "operator-data"]) {
      const hold = join(root, dir, "operator-hold.json");
      writeFileSync(hold, "{}");
      const held = bg(root, "restart");
      assert.notEqual(held.status, 0);
      assert.match(held.stderr, /operator-hold\.json/);
      assert.ok(process.kill(record.pid, 0));
      rmSync(hold);
    }
    const overLimit = bg(root, "restart", "-Parallel", "21");
    assert.notEqual(overLimit.status, 0);
    assert.match(overLimit.stderr, /NONA_MAX_PARALLEL/);
    assert.equal(readFileSync(recordPath, "utf8"), original);
    assert.ok(process.kill(record.pid, 0));
    assert.ok(process.kill(childPid, 0));
    for (const change of [{ startedUtc: "2000-01-01T00:00:00Z" }, { executable: process.execPath + "-wrong" },
      { checkout: root + "-other" }]) {
      writeFileSync(recordPath, JSON.stringify({ ...record, ...change }));
      assert.notEqual(bg(root, "stop").status, 0);
      assert.ok(process.kill(record.pid, 0));
    }
    writeFileSync(recordPath, original);
    const stop = bg(root, "stop");
    assert.equal(stop.status, 0, stop.stderr);
    assert.throws(() => process.kill(record.pid, 0), /ESRCH/);
    assert.throws(() => process.kill(childPid, 0), /ESRCH/);
    assert.ok(JSON.parse(readFileSync(recordPath, "utf8")).stoppedUtc);
    original = "";
  } finally {
    if (original) { writeFileSync(recordPath, original); bg(root, "stop"); }
    rmSync(root, { recursive: true, force: true });
  }
});
