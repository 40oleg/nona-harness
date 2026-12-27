import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const config = new URL("../src/config.ts", import.meta.url).href;
const main = new URL("../src/main.ts", import.meta.url).href;
const tempRoot = realpathSync.native(tmpdir());
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("NONA_")));
function execute(cwd: string, expression: string, env: Record<string, string> = {}) {
  return spawnSync(process.execPath, ["--experimental-test-module-mocks", "--import", import.meta.resolve("tsx"), "--input-type=module", "-e", expression, "--", "--once"], {
    cwd, encoding: "utf8", timeout: 6000, env: { ...cleanEnv, NONA_REPO: "40oleg/nona", NONA_WORKDIR: "active", ...env },
  });
}
for (const fail of [false, true]) {
  test(`Windows releases its keep-awake helper on ${fail ? "startup failure" : "--once completion"}`, { skip: process.platform !== "win32" }, () => {
    const cwd = mkdtempSync(join(tempRoot, "nona-keep-awake-"));
    const sh = new URL("../src/sh.ts", import.meta.url).href;
    const release = new URL("../src/release.ts", import.meta.url).href;
    // Only external boundaries are substituted. A real bounded child exposes the helper's lifetime.
    const script = `
      import { mock } from "node:test";
      import * as processes from "node:child_process";
      mock.module("node:child_process", { namedExports: { ...processes, spawn(cmd, args, opts) {
        if (cmd !== "powershell") throw Error("unexpected command " + cmd);
        const child = processes.spawn(process.execPath, ["-e", "setTimeout(() => process.exit(42), 1800)"], opts);
        child.on("close", (code, signal) => console.log("helper closed", code, signal));
        return child;
      } } });
      mock.module(${JSON.stringify(sh)}, { namedExports: { sh: async (cmd, args) => {
        if (args[0] === "api" && args[1] === "user") {
          if (${fail}) throw Error("startup failure fixture");
          return "owner";
        }
        if (cmd === "git" && args[0] === "remote") return "https://github.com/owner/fixture.git";
        return "[]";
      } } });
      mock.module(${JSON.stringify(release)}, { namedExports: {
        currentVersion: async () => undefined, maintainPRs: async () => [], tendCurrentVersion() {},
        workAheadVersions: async () => [], dashboardReleaseScopes: async () => [], isReleaseIssue: () => false,
        ensureMilestone() {}, manageReleases() {}, releaseGate() {}
      } });
      await import(${JSON.stringify(main)});
    `;
    try {
      const result = execute(cwd, script, { NONA_REPO: "owner/fixture", NONA_PRIORITY: "normal", NONA_BASE_BRANCH: "main" });
      assert.equal(result.status, fail ? 1 : 0, result.stderr);
      assert.match(result.stdout, /helper closed/);
      assert.doesNotMatch(result.stdout, /helper closed 42/);
      if (!fail) assert.match(result.stdout, /bye/);
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });
}
test("Nona startup verifies the canonical repository and its stable ID", () => {
  const cwd = mkdtempSync(join(tmpdir(), "nona-repository-"));
  const github = new URL("../src/github.ts", import.meta.url).href;
  const sh = new URL("../src/sh.ts", import.meta.url).href;
  const repository = { id: 1386264067, full_name: "nona-friends/nona" };
  try {
    for (const response of [repository, { ...repository, id: 1 }, { ...repository, full_name: "another-owner/nona" }]) {
      const expression = `
        import assert from "node:assert/strict";
        import { mock } from "node:test";
        mock.module(${JSON.stringify(sh)}, { namedExports: { sh: async (cmd, args) => {
          assert.equal(cmd, "gh");
          assert.deepEqual(args.slice(0, 2), ["api", "repos/nona-friends/nona"]);
          return JSON.stringify(${JSON.stringify(response)});
        } } });
        const { verifyTargetRepository } = await import(${JSON.stringify(github)});
        await verifyTargetRepository();
      `;
      const result = execute(cwd, expression, { NONA_REPO: repository.full_name });
      assert.equal(result.status, response === repository ? 0 : 1, result.stderr);
      if (response !== repository) assert.match(result.stderr, /repository identity does not match/);
    }
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});
test("Nona startup defaults to targeted concurrency one and rejects invalid local resource settings", () => {
  const cwd = mkdtempSync(join(tempRoot, "nona-startup-"));
  const expression = `const {config} = await import(${JSON.stringify(config)}); console.log(config.testConcurrency)`;
  try {
    assert.equal(execute(cwd, expression).stdout.trim(), "1");
    const atLimit = execute(cwd, expression, { NONA_REPO: "nona-friends/nona", NONA_MAX_PARALLEL: "20" });
    assert.equal(atLimit.status, 0, atLimit.stderr);
    assert.equal(atLimit.stdout.trim(), "1");
    for (const repo of ["40oleg/nona", "nona-friends/nona"]) {
      for (const slots of ["10", "11", "20"]) {
        const result = execute(cwd, expression.replace("config.testConcurrency", "config.maxParallel"),
          { NONA_REPO: repo, NONA_MAX_PARALLEL: slots });
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout.trim(), slots);
      }
      assert.notEqual(execute(cwd, expression, { NONA_REPO: repo, NONA_MAX_PARALLEL: "21" }).status, 0);
    }
    for (const [key, value] of Object.entries({ NONA_MAX_PARALLEL: "21", NONA_TEST_POLICY: "full",
      NONA_TEST_CONCURRENCY: "2", NONA_PRIORITY: "normal" })) {
      const result = execute(cwd, expression, { [key]: value });
      assert.notEqual(result.status, 0, key);
      assert.match(result.stderr, new RegExp(key));
      assert.equal(execute(cwd, expression, { [key]: value, NONA_REPO: "owner/other" }).status, 0);
    }
    const mask = expression.replace("config.testConcurrency", "config.cpuAffinityMask");
    assert.equal(execute(cwd, mask).stdout.trim(), "3");
    assert.equal(execute(cwd, mask, { NONA_CPU_AFFINITY_MASK: "1073741823" }).stdout.trim(), "1073741823");
    for (const value of ["0", "-1", "0.5", "NaN", "3.1"]) {
      assert.notEqual(execute(cwd, expression, { NONA_MAX_PARALLEL: value }).status, 0);
      assert.notEqual(execute(cwd, mask, { NONA_CPU_AFFINITY_MASK: value }).status, 0);
    }
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});
for (const location of [".nona", "active"]) {
  test(`the real controller honors a hold in ${location} before creating logs or contacting GitHub`, () => {
    const cwd = mkdtempSync(join(tempRoot, "nona-controller-hold-"));
    mkdirSync(join(cwd, location));
    writeFileSync(join(cwd, location, "operator-hold.json"), "{}");
    try {
      // An empty PATH makes any unexpected attempt at gh/git or helper startup harmless.
      const result = execute(cwd, `await import(${JSON.stringify(main)})`, { PATH: cwd });
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /operator-hold\.json/);
      assert.equal(existsSync(resolve(cwd, "active/logs")), false);
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });
}

for (const kind of ["missing workspace", "logs"] as const) {
  test("startup refuses a redirected path before creating " + kind, () => {
    const cwd = mkdtempSync(join(tempRoot, "nona-startup-path-"));
    const target = join(cwd, "untouched");
    mkdirSync(target);
    mkdirSync(join(cwd, "active"));
    try {
      const link = kind === "logs" ? join(cwd, "active", "logs") : join(cwd, "link");
      symlinkSync(target, link, "junction");
      const workDir = kind === "logs" ? "active" : join(link, "missing", "work");
      const result = execute(cwd, `await import(${JSON.stringify(main)})`,
        { PATH: cwd, NONA_WORKDIR: workDir, NONA_PREVENT_SLEEP: "false" });
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /redirected/);
      assert.deepEqual(readdirSync(target), []);
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });
}
