import assert from "node:assert/strict";
import { mock, test } from "node:test";
import * as crypto from "node:crypto";
import * as filesystem from "node:fs/promises";
import { lstat, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const hostedCapacity = (env: NodeJS.ProcessEnv) => env.GITHUB_ACTIONS === "true" && env.RUNNER_ENVIRONMENT === "github-hosted";

// Test-local observation only: no extra IO, payload retention or clock substitution.
function deadlineProfile(started: number, emit: (line: string) => void = line => console.log(line)) {
  const fsNames = ["lstat", "realpath", "readdir", "readlink", "mkdir", "mkdtemp", "rm", "readFile", "open"] as const;
  const handleNames = ["read", "write", "stat", "close", "truncate", "writeFile", "sync"] as const;
  type Leaf = { calls: number; completed: number; errors: number; bytes: number | null; awaitMs: number | null;
    syncMs: number | null; cpuMs: number | null; cpuSamples: number };
  const leaves: Record<string, Leaf> = Object.fromEntries([
    ...fsNames.map(n => `fs.${n}`), ...handleNames.map(n => `handle.${n}`), "hash.update", "hash.digest",
  ].map(n => [n, { calls: 0, completed: 0, errors: 0, bytes: null, awaitMs: null, syncMs: null, cpuMs: null, cpuSamples: 0 }]));
  const phaseNames = ["setup", "preflight", "ownedSetup", "receiptSetup", "initialReceipt", "inventory", "archive",
    "manifest", "verifiedReceipt", "pendingReceipt", "sourceInventory", "verifySource", "finalPreflight",
    "finalInventory", "boundary", "observedReceipt", "finalChecks"] as const;
  type Phase = typeof phaseNames[number];
  type Progress = { id: number; role: string; pass: number; mode: string; read: number | null; written: number | null; closed: boolean | null };
  const phases = Object.fromEntries(phaseNames.map(n => [n, null])) as Record<Phase, number | null>;
  const passes = { source: 0, archive: 0, manifest: 0, receipt: 0, other: 0 };
  let phase: Phase = "setup", phaseStarted = performance.now(), id = 0, emitted = false;
  let current: (Progress & { path: string | null }) | null = null, last: typeof current = null;
  const safe = (record: () => void) => { try { record(); } catch { profile.valid = false; } };
  const bytes = (value: any, encoding?: any): number | undefined => typeof value === "string"
    ? Buffer.byteLength(value, typeof encoding === "string" ? encoding as BufferEncoding : undefined)
    : ArrayBuffer.isView(value) ? value.byteLength : undefined;
  const addBytes = (leaf: Leaf, count: unknown) => {
    if (typeof count === "number" && Number.isFinite(count) && count >= 0) leaf.bytes = (leaf.bytes ?? 0) + count;
  };
  function observe(name: string, receiver: any, fn: Function, args: any[], after?: (value: any) => void): any {
    const began = performance.now(); safe(() => { leaves[name].calls++; });
    const elapsed = () => { leaves[name].awaitMs = (leaves[name].awaitMs ?? 0) + performance.now() - began; };
    const completed = (value: any) => {
      safe(() => { leaves[name].completed++; after?.(value); });
      safe(elapsed);
      return value;
    };
    const rejected = (error: unknown): never => { safe(() => { leaves[name].errors++; }); safe(elapsed); throw error; };
    let pending: any;
    try { pending = Reflect.apply(fn, receiver, args); } catch (error) { return rejected(error); }
    return pending && typeof pending.then === "function" ? pending.then(completed, rejected) : completed(pending);
  }
  function receiver<T extends object>(target: T, hash: boolean, file?: Progress): T {
    const proxy = new Proxy(target, { get(object, key) {
      const fn = Reflect.get(object, key, object);
      if (typeof fn !== "function") return fn;
      const name = `${hash ? "hash" : "handle"}.${String(key)}`;
      if (!(name in leaves)) return fn.bind(object); // Native methods keep their genuine receiver.
      return (...args: any[]) => {
        if (!hash) return observe(name, object, fn, args, value => {
          const count = key === "read" ? value?.bytesRead : key === "write" ? value?.bytesWritten
            : key === "writeFile" ? bytes(args[0], args[1]?.encoding ?? args[1]) : undefined;
          addBytes(leaves[name], count);
          if (file) {
            if (key === "read") file.read = (file.read ?? 0) + value.bytesRead;
            if ((key === "write" || key === "writeFile") && count !== undefined) file.written = (file.written ?? 0) + count;
            if (key === "close") file.closed = true;
            for (const item of [current, last]) if (item?.id === file.id) Object.assign(item, file);
          }
        });
        const began = performance.now(); let cpu: NodeJS.CpuUsage | undefined;
        safe(() => { leaves[name].calls++; if (leaves[name].cpuSamples < 16) cpu = process.cpuUsage(); });
        try {
          const value = Reflect.apply(fn, object, args);
          safe(() => { leaves[name].completed++; if (key === "update") addBytes(leaves[name], bytes(args[0], args[1])); });
          return value === object ? proxy : value;
        } catch (error) { safe(() => { leaves[name].errors++; }); throw error; }
        finally { safe(() => {
          leaves[name].syncMs = (leaves[name].syncMs ?? 0) + performance.now() - began;
          if (cpu) { const usage = process.cpuUsage(cpu); leaves[name].cpuSamples++;
            leaves[name].cpuMs = (leaves[name].cpuMs ?? 0) + (usage.user + usage.system) / 1000; }
        }); }
      };
    } });
    return proxy;
  }
  const profile = {
    leaves, phases, valid: true, source: "", archiveRoot: "", reportError: undefined as unknown,
    reportErrors: [] as unknown[], secondaryErrors: [] as unknown[],
    phase(next: Phase) {
      safe(() => { phases[phase] = (phases[phase] ?? 0) + performance.now() - phaseStarted;
        phase = next; phaseStarted = performance.now(); });
    },
    file(path: unknown, mode: unknown): Progress | undefined {
      let file: Progress | undefined;
      safe(() => {
        let role: keyof typeof passes = "other", pathName: string | null = null;
        if (typeof path === "string") {
          const fromSource = profile.source && relative(profile.source, path);
          const fromArchive = profile.archiveRoot && relative(profile.archiveRoot, path);
          const below = (p: string) => !!p && p !== ".." && !p.startsWith(`..${sep}`) && !isAbsolute(p);
          if (fromSource && below(fromSource)) { role = "source"; pathName = fromSource; }
          else if (fromArchive && below(fromArchive)) {
            role = fromArchive === "manifest.json" ? "manifest" : fromArchive === "receipt.json" ? "receipt" : "archive";
            pathName = fromArchive;
          }
        }
        file = { id: ++id, role, pass: ++passes[role], mode: mode === "r" ? "read" : mode === "wx" ? "exclusive-write" : "other",
          read: null, written: null, closed: null };
        last = current; current = { ...file, path: pathName?.split(sep).join("/").slice(0, 240) ?? null };
      });
      return file;
    },
    handle: <T extends object>(target: T, file?: Progress) => receiver(target, false, file),
    hash: <T extends object>(target: T) => receiver(target, true),
    fs(target: Record<string, any>) {
      const { default: _default, ...exports } = target;
      for (const name of fsNames) exports[name] = (...args: any[]) => {
        const file = name === "open" || name === "readFile" ? profile.file(args[0], name === "readFile" ? "r" : args[1]) : undefined;
        const pending = observe(`fs.${name}`, target, target[name], args, value => {
          if (name === "readFile") {
            const count = bytes(value, args[1]?.encoding ?? args[1]); addBytes(leaves[`fs.${name}`], count);
            if (file && count !== undefined) { file.read = count; if (current?.id === file.id) Object.assign(current, file); }
          }
        });
        return name !== "open" ? pending : pending.then((value: any) => {
          try { return profile.handle(value, file); } catch { profile.valid = false; return value; }
        });
      };
      return exports;
    },
    report(status: "completed" | "failed") {
      if (emitted) return;
      emitted = true;
      let line: string;
      // Only fixed internal strings: emergency reporting must not depend on a working serializer.
      const fallback = (reason: "summary exceeded 32768 bytes" | "summary serialization failed") =>
        `{"diagnostic":"private70-hosted-deadline-profile-v5","ordinaryCapacityAcceptance":false,"status":"${status}","diagnosticValid":false,"reason":"${reason}","cleanup":"not-yet-observed"}`;
      try {
        phases[phase] = (phases[phase] ?? 0) + performance.now() - phaseStarted;
        line = JSON.stringify({ diagnostic: "private70-hosted-deadline-profile-v5", ordinaryCapacityAcceptance: false,
          status, diagnosticValid: profile.valid, elapsedMs: Date.now() - started, phase, phases, leaves, current, last,
          cleanup: "not-yet-observed", restoration: "not-yet-observed",
          interpretation: "await includes scheduling; inclusive phases and nested leaf times overlap and cannot be summed; hash syncMs is wall elapsed; cpuMs samples only the first 16 calls per hash bucket, is process-wide and includes observation overhead",
          unavailable: "cleanup/restoration happen after emission; unlisted operations and internal helper subphases unmeasured; observation overhead not independently measured; pass is role-wide open/readFile ordinal" });
        if (Buffer.byteLength(line) > 32768) { profile.valid = false; line = fallback("summary exceeded 32768 bytes"); }
      } catch (error) { profile.valid = false; profile.reportErrors.push(error); profile.reportError = profile.reportErrors[0]; line = fallback("summary serialization failed"); }
      try { emit(line); } catch (error) { profile.valid = false; profile.reportErrors.push(error); profile.reportError = profile.reportErrors[0]; }
    },
    async run<T>(body: () => Promise<T>, cleanup: () => Promise<void>, restore: () => void): Promise<T> {
      let failed = false, original: unknown, value: T | undefined;
      try { value = await body(); } catch (error) { failed = true; original = error; }
      finally {
        profile.report(failed ? "failed" : "completed"); // Always before owned cleanup, including setup/import errors.
        profile.secondaryErrors.push(...profile.reportErrors);
        try { await cleanup(); } catch (error) { profile.secondaryErrors.push(error); }
        finally { try { restore(); } catch (error) { profile.secondaryErrors.push(error); } }
      }
      if (failed) {
        // Keep Error identity and primary failure; retain later failures without logging paths/stacks.
        if (profile.secondaryErrors.length) safe(() => { if (original && typeof original === "object")
          Object.defineProperty(original, "private70ProfileSecondaryErrors", { value: profile.secondaryErrors, configurable: true }); });
        throw original;
      }
      if (profile.secondaryErrors.length) throw profile.secondaryErrors[0];
      return value as T;
    },
  };
  return profile;
}

function installProfile(profile: ReturnType<typeof deadlineProfile>, fs: Record<string, any>, hashModule: Record<string, any>,
  modules: Array<{ restore(): void }>) {
  const { default: _default, ...hashExports } = hashModule;
  const profiledFS = profile.fs(fs), profiledCrypto = { ...hashExports,
    createHash: (...args: any[]) => profile.hash(Reflect.apply(hashModule.createHash, hashModule, args)) };
  // A fresh default object avoids redefining nonconfigurable properties on native exports.
  modules.push(mock.module("node:fs/promises", { namedExports: profiledFS, defaultExport: profiledFS }));
  modules.push(mock.module("node:crypto", { namedExports: profiledCrypto, defaultExport: profiledCrypto }));
  return { fs: profiledFS as typeof filesystem, createHash: profiledCrypto.createHash as typeof crypto.createHash };
}

function restoreProfile(modules: Array<{ restore(): void }>) {
  const errors: unknown[] = [];
  for (const module of modules.reverse()) try { module.restore(); } catch (error) { errors.push(error); }
  if (errors.length) throw new AggregateError(errors, "Profile module restoration failed");
}
test("private70 profile binding has no eager production helper import", async () => {
  // An eager import caches the helper before mock.module can bind its leaf IO.
  const source = await readFile(new URL(import.meta.url), "utf8");
  assert.doesNotMatch(source, /^import\s+(?!type\b).*from\s+["']\.\.\/src\/workspace-evidence\.js["']/m);
});
test("private70 capacity gate requires both exact hosted signals", () => {
  for (const env of [{}, { GITHUB_ACTIONS: "true" }, { RUNNER_ENVIRONMENT: "github-hosted" },
    { GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "self-hosted" },
    { GITHUB_ACTIONS: "false", RUNNER_ENVIRONMENT: "github-hosted" }]) assert.equal(hostedCapacity(env), false);
  assert.equal(hostedCapacity({ GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "github-hosted" }), true);
});

test("private70 profile preserves receivers, partial IO, values, fluent hashes and original errors", async () => {
  const profile = deadlineProfile(Date.now(), () => {});
  const buffer = Buffer.from("ab"), result = { bytesRead: 1, buffer }, written = { bytesWritten: 1, buffer };
  const failure = new Error("tiny control"), syncFailure = new Error("tiny synchronous control");
  let calls = 0;
  const handle = {
    read(...args: unknown[]) { assert.equal(this, handle); assert.deepEqual(args, [buffer, 0, 2, 0]); calls++; return Promise.resolve(result); },
    write(...args: unknown[]) { assert.equal(this, handle); assert.deepEqual(args, [buffer, 0, 2, 0]); return Promise.resolve(written); },
    stat() { assert.equal(this, handle); throw syncFailure; },
    close() { assert.equal(this, handle); return Promise.reject(failure); },
    untouched() { assert.equal(this, handle); return buffer; },
  };
  const wrapped = profile.handle(handle);
  assert.equal(await wrapped.read(buffer, 0, 2, 0), result);
  assert.equal(await wrapped.write(buffer, 0, 2, 0), written);
  assert.equal(wrapped.untouched(), buffer);
  assert.throws(() => wrapped.stat(), e => e === syncFailure);
  await assert.rejects(wrapped.close(), e => e === failure);
  assert.equal(calls, 1);
  assert.equal(profile.leaves["handle.read"].bytes, 1);
  assert.equal(profile.leaves["handle.write"].bytes, 1);
  assert.equal(profile.leaves["handle.close"].errors, 1);
  assert.equal(profile.leaves["handle.sync"].awaitMs, null);
  const fakeFS = {
    open(...args: unknown[]) { assert.equal(this, fakeFS); assert.deepEqual(args, ["fake-file", "r"]); return Promise.resolve(handle); },
    readFile(...args: unknown[]) { assert.equal(this, fakeFS); assert.deepEqual(args, ["fake-metadata", "utf8"]); return Promise.resolve(buffer); },
  };
  const fs = profile.fs(fakeFS);
  const opened = await fs.open("fake-file", "r");
  assert.equal(await opened.read(buffer, 0, 2, 0), result);
  assert.equal(await fs.readFile("fake-metadata", "utf8"), buffer);
  assert.equal(profile.leaves["fs.readFile"].bytes, 2);
  const hash = crypto.createHash("sha256");
  const digest = profile.hash(hash);
  assert.equal(digest.update(buffer), digest);
  assert.equal(digest.digest("hex"), "fb8e20fc2e4c3f248c60c39bd652f3c1347298bb977b8b4d5903b85055620603");
  const broken = profile.hash({ update() { throw failure; } });
  assert.throws(() => broken.update(buffer), e => e === failure);
  assert.equal(profile.leaves["hash.update"].errors, 1);
  const sampling = profile.hash(crypto.createHash("sha256"));
  for (let i = 0; i < 100; i++) sampling.update(buffer);
  assert.equal(profile.leaves["hash.update"].cpuSamples, 16);
  assert.equal(profile.leaves["hash.update"].bytes, 202);
  // Recorder faults must not replace a real operation's value or error.
  Object.defineProperty(profile.leaves["handle.read"], "calls", { set() { throw syncFailure; } });
  assert.equal(await wrapped.read(buffer, 0, 2, 0), result);
  assert.equal(profile.valid, false);
});

test("private70 profile bounds paths and emits once before cleanup while preserving failures and restoration", async () => {
  const lines: string[] = [], events: string[] = [];
  const profile = deadlineProfile(Date.now(), line => { events.push("report"); lines.push(line); });
  profile.source = resolve("work/private70-deadline-profile/fake-source");
  for (let i = 0; i < 100; i++) profile.file(join(profile.source, `${"я".repeat(400)}-${i}`), "r");
  const original = new Error("body"), cleanup = new Error("cleanup");
  await assert.rejects(profile.run(async () => { throw original; }, async () => { events.push("cleanup"); throw cleanup; },
    () => { events.push("restore"); }), e => e === original);
  profile.report("failed");
  assert.deepEqual(events, ["report", "cleanup", "restore"]);
  assert.equal(lines.length, 1);
  assert.ok(Buffer.byteLength(lines[0]) <= 32768);
  const summary = JSON.parse(lines[0]);
  assert.equal(summary.ordinaryCapacityAcceptance, false);
  assert.equal(summary.cleanup, "not-yet-observed");
  assert.equal(summary.phases.archive, null);
  assert.equal(summary.current.path.length, 240);
  assert.equal(summary.last.path.length, 240);
  assert.ok(!lines[0].includes(profile.source));
  assert.equal(profile.secondaryErrors[0], cleanup);
  assert.equal((original as any).private70ProfileSecondaryErrors[0], cleanup);
  const reporting = new Error("reporting"); let restored = 0, cleaned = 0;
  const broken = deadlineProfile(Date.now(), () => { throw reporting; });
  await assert.rejects(broken.run(async () => { throw original; }, async () => { cleaned++; }, () => { restored++; }), e => e === original);
  assert.equal(broken.reportError, reporting); assert.equal(cleaned, 1); assert.equal(restored, 1);
  const failedReport = deadlineProfile(Date.now(), () => { throw reporting; });
  await assert.rejects(failedReport.run(async () => 17, async () => { cleaned++; }, () => { restored++; }), e => e === reporting);
  assert.equal(cleaned, 2); assert.equal(restored, 2);
  const success = deadlineProfile(Date.now(), () => {});
  assert.equal(await success.run(async () => 17, async () => {}, () => { restored++; }), 17);
  assert.equal(restored, 3);
  const fallback: string[] = [], unserializable = deadlineProfile(Date.now(), line => fallback.push(line));
  (unserializable.leaves["fs.open"] as any).calls = 1n;
  await assert.rejects(unserializable.run(async () => { throw original; }, async () => {}, () => { restored++; }), e => e === original);
  assert.equal(fallback.length, 1);
  assert.equal(JSON.parse(fallback[0]).diagnosticValid, false);
  assert.ok(Buffer.byteLength(fallback[0]) <= 32768);
  assert.equal(restored, 4);
  const firstRestore = new Error("first restore"), secondRestore = new Error("second restore");
  const modules = [{ restore() { restored++; throw firstRestore; } }, { restore() { restored++; throw secondRestore; } }];
  assert.throws(() => restoreProfile(modules), (error: any) => {
    assert.deepEqual(error.errors, [secondRestore, firstRestore]); return true;
  });
  assert.equal(restored, 6);
  const serialization = new Error("serializer unavailable"), emergency: string[] = [];
  const noSerializer = deadlineProfile(Date.now(), line => emergency.push(line));
  const serializer = mock.method(JSON, "stringify", () => { throw serialization; });
  try {
    await assert.rejects(noSerializer.run(async () => { throw original; }, async () => { cleaned++; }, () => { restored++; }), e => e === original);
  } finally { serializer.mock.restore(); }
  assert.equal(emergency.length, 1);
  assert.equal(JSON.parse(emergency[0]).diagnosticValid, false);
  assert.equal(cleaned, 3); assert.equal(restored, 7);
});

test("private70 profile binds the actual helper to fake leaf IO then restores module mocks", async () => {
  const profile = deadlineProfile(Date.now(), () => {}), sentinel = new Error("fake canonical stop");
  let calls = 0;
  const fake = { lstat(...args: unknown[]) {
    assert.equal(this, fake); assert.deepEqual(args, [resolve("work/private70-deadline-profile/fake-source")]);
    calls++; return Promise.reject(sentinel);
  } };
  const modules: Array<{ restore(): void }> = [];
  await assert.rejects(profile.run(async () => {
    installProfile(profile, fake, crypto, modules);
    // Separate URL keeps this fake-only control out of the actual hosted target's cache.
    const targetUrl = "../src/workspace-evidence.js?private70-profile-binding-control";
    const target = await import(targetUrl);
    await assert.rejects(target.canonical(resolve("work/private70-deadline-profile/fake-source")), e => e === sentinel);
    assert.equal(calls, 1); assert.equal(profile.leaves["fs.lstat"].calls, 1);
    throw sentinel; // Actual mock restoration must also survive a setup/body rejection.
  }, async () => {}, () => restoreProfile(modules)), e => e === sentinel);
  const restored = await import("node:fs/promises");
  assert.equal(restored.lstat, filesystem.lstat);
  assert.equal((await import("node:crypto")).createHash, crypto.createHash);
});

test("private70 real installed dependency capacity and verified archive (hosted only)", {
  skip: hostedCapacity(process.env) ? false : "requires BOTH GITHUB_ACTIONS=true and RUNNER_ENVIRONMENT=github-hosted; no dependency inventory/read/copy",
}, async () => {
  // Nothing above this gate inventories dependencies or creates a disposable archive.
  assert.ok(process.platform === "win32" || process.platform === "linux");
  const started = Date.now();
  const checkDeadline = () => assert.ok(Date.now() - started < 60000, "real capacity exceeds existing 60-second deadline");
  const source = resolve("node_modules"); // actual npm-ci tree, never a symlink/fake source
  const profile = deadlineProfile(started); profile.source = source;
  const modules: Array<{ restore(): void }> = [];
  let owned: string | undefined, temp: string | undefined, ownedIdentity: Awaited<ReturnType<typeof lstat>> | undefined;
  let helper: typeof import("../src/workspace-evidence.js") | undefined;
  await profile.run(async () => {
  const { fs, createHash } = installProfile(profile, filesystem, crypto, modules);
  const { lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath } = fs;
  const { archiveLimits, canonical, evidenceReceipt, inside } = helper = await import("../src/workspace-evidence.js");
  await canonical(source); assert.ok((await lstat(source)).isDirectory());
  const sourceRootIdentity = await lstat(source);
  type Item = { path: string; size: number; link?: string };
  async function inventory(): Promise<Item[]> {
    const items: Item[] = [];
    async function visit(dir: string) {
      checkDeadline(); await canonical(dir);
      for (const name of await readdir(dir)) {
        checkDeadline(); const path = join(dir, name), stat = await lstat(path);
        assert.ok(inside(source, path));
        if (stat.isDirectory()) await visit(path);
        else {
          const entry = relative(source, path).split(sep).join("/");
          if (stat.isSymbolicLink()) {
            const link = await readlink(path); items.push({ path: entry, size: Buffer.byteLength(link), link });
          } else {
            assert.ok(stat.isFile(), `unexpected dependency entry ${entry}`);
            items.push({ path: entry, size: stat.size });
          }
          assert.ok(items.length <= 10000, "complete dependency inventory must fit default entry limit");
        }
      }
    }
    await visit(source); return items.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  }
  async function preflight(dir = source): Promise<void> {
    checkDeadline();
    if (dir === source) await canonical(source);
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      checkDeadline(); const path = join(dir, entry.name), stat = await lstat(path);
      if (stat.isSymbolicLink()) {
        const destination = resolve(dirname(path), await readlink(path));
        assert.ok(inside(source, destination) && (await lstat(destination)).isFile());
        assert.equal(await realpath(destination), destination);
      } else {
        assert.equal((await realpath(path)).toLowerCase(), path.toLowerCase());
        if (entry.isDirectory()) await preflight(path);
      }
    }
  }
  profile.phase("preflight"); await preflight();
  assert.deepEqual(archiveLimits, { bytes: 805306368, fileBytes: 402653184, entries: 10000, ms: 60000 });
  profile.phase("ownedSetup");
  temp = await realpath(tmpdir());
  owned = await mkdtemp(join(temp, "private70-hosted-capacity-"));
  ownedIdentity = await lstat(owned);
  assert.ok(inside(temp, owned) && !inside(source, owned) && !inside(owned, source));
    const repositoryRoot = join(owned, "archive-repository"); await mkdir(repositoryRoot);
    profile.phase("receiptSetup");
    const archive = await evidenceReceipt({ workspace: source, repositoryRoot, repository: "hosted-capacity-readonly",
      issue: 70, jobOutcome: "readonly-capacity-validation" });
    profile.archiveRoot = archive.archivePath;
    const outcome = { kind: "retained" as const, reason: "capacity-only filesystem/archive proof; real dependencies remain read-only",
      requestedPath: source, verifiedPath: source, removalAttempted: false, workspacePresent: true,
      archivePath: archive.archivePath, receiptPath: archive.receiptPath, receiptVerified: true };
    // Explicitly aligned with removeWorkspace: initial receipt, archive (including its
    // archive/source validation), verified receipt, pending receipt, archive/source
    // validation, caller/clean checks (excluded here), preflight, final inventory/
    // identity checks, observed-result receipt. Never dispatch real removal.
    profile.phase("initialReceipt");
    await archive.record({ ...outcome, reason: "cleanup not verified", receiptVerified: false, archivePath: undefined });
    profile.phase("inventory");
    const items = await inventory();
    const total = items.reduce((n, e) => n + e.size, 0), maximum = Math.max(...items.map(e => e.size));
    // Bounded metadata only, before assertions: this measurement is not an archive proof.
    const sdkPackagePaths = [...new Set(items.flatMap(e => {
      const match = e.path.match(/^(@anthropic-ai\/claude-agent-sdk(?:-[^/]+)?)\//);
      return match ? [match[1]] : [];
    }))].sort();
    console.log(JSON.stringify({ measurement: "private70-installed-dependency-inventory", platform: process.platform, arch: process.arch,
      entries: items.length, bytes: total, maximumFileBytes: maximum, links: items.filter(e => e.link !== undefined).length,
      limits: archiveLimits, sdkPackageCount: sdkPackagePaths.length, sdkPackagesOmitted: Math.max(0, sdkPackagePaths.length - 16),
      sdkPackages: sdkPackagePaths.slice(0, 16).map(path => {
        const entries = items.filter(e => e.path.startsWith(`${path}/`));
        return { path: path.slice(0, 240), pathTruncated: path.length > 240,
          entries: entries.length, bytes: entries.reduce((n, e) => n + e.size, 0) };
      }),
      largestFiles: items.filter(e => e.link === undefined).sort((a, b) => b.size - a.size || a.path.localeCompare(b.path)).slice(0, 5)
        .map(e => ({ path: e.path.slice(0, 240), pathTruncated: e.path.length > 240, bytes: e.size })) }));
    assert.ok(items.some(e => e.path.startsWith("@anthropic-ai/claude-agent-sdk/")), "actual npm-ci dependency installation required");
    assert.ok(total > 0 && total <= archiveLimits.bytes,
      `installed dependency bytes=${total}, maximumFileBytes=${maximum}; require 0 < bytes <= ${archiveLimits.bytes}, maximumFileBytes <= ${archiveLimits.fileBytes}`);
    assert.ok(maximum <= archiveLimits.fileBytes,
      `installed dependency maximumFileBytes=${maximum}, bytes=${total}; limits fileBytes=${archiveLimits.fileBytes}, bytes=${archiveLimits.bytes}`);
    profile.phase("archive"); await archive.archive(items.map(e => e.path));
    profile.phase("manifest");
    const manifestPath = join(archive.archivePath, "manifest.json");
    const manifestBytes = await readFile(manifestPath);
    const manifest = JSON.parse(manifestBytes.toString("utf8"));
    assert.deepEqual(manifest.limits, archiveLimits);
    assert.deepEqual(manifest.entries.map(({ path, size, link }: Item) => ({ path, size, ...(link === undefined ? {} : { link }) })), items);
    assert.ok(manifest.entries.every((e: any) => /^[a-f0-9]{64}$/.test(e.sha256)));
    profile.phase("verifiedReceipt");
    await archive.record({ ...outcome, reason: "archive bytes, manifest and receipt verified before removal" });
    profile.phase("pendingReceipt");
    await archive.record({ ...outcome, kind: "unknown", reason: "destructive removal dispatch pending" });
    profile.phase("sourceInventory");
    assert.deepEqual(await inventory(), items, "complete source inventory unchanged after archival");
    profile.phase("verifySource"); await archive.verifySource(items.map(e => e.path));
    profile.phase("finalPreflight"); await preflight();
    profile.phase("finalInventory");
    assert.deepEqual(await inventory(), items);
    profile.phase("boundary");
    await archive.verifyBoundary(items.map(e => e.path)); archive.checkTime(); checkDeadline();
    assert.equal(archive.archiveVerified, true);
    profile.phase("observedReceipt"); await archive.record(outcome);
    profile.phase("finalChecks");
    const receipt = JSON.parse(await readFile(archive.receiptPath, "utf8"));
    assert.equal(receipt.manifestSha256, createHash("sha256").update(manifestBytes).digest("hex"));
    assert.equal(receipt.removalAttempted, false); assert.equal(receipt.kind, "retained");
    const finalRoot = await lstat(source);
    for (const k of ["dev", "ino", "mtimeMs", "ctimeMs"] as const) assert.equal(finalRoot[k], sourceRootIdentity[k]);
    checkDeadline();
    console.log(JSON.stringify({ proof: "private70-real-installed-dependency-capacity", platform: process.platform,
      diagnosticInstrumented: true, ordinaryCapacityAcceptance: false,
      entries: items.length, bytes: total, maximumFileBytes: maximum, links: items.filter(e => e.link !== undefined).length,
      limits: archiveLimits, manifestSha256: receipt.manifestSha256, archiveVerified: true, receiptVerified: true,
      timingScope: "capacity-only; includes filesystem preflight/inventory, actual production archive/source/archive cadence, bounded final identity checks and four receipt writes; excludes Git inventory/status/head processes and API guards",
      verificationCadence: "archive() then verifySource() then verifyBoundary(); no removal",
      sourceUnchanged: true, elapsedMs: Date.now() - started }));
  }, async () => {
    if (owned === undefined || temp === undefined || ownedIdentity === undefined || helper === undefined) return;
    const { canonical, inside } = helper;
    // Delete only this exclusively created external archive root, never source/dependencies.
    const target = resolve(owned);
    assert.ok(inside(temp, target) && dirname(target) === temp);
    assert.ok(target.startsWith(join(temp, "private70-hosted-capacity-")));
    assert.ok(target !== source && !inside(target, source) && !inside(source, target));
    await canonical(target); assert.equal((await realpath(target)).toLowerCase(), target.toLowerCase());
    const stat = await lstat(target); assert.equal(stat.dev, ownedIdentity.dev); assert.equal(stat.ino, ownedIdentity.ino);
    // Archive helper materializes regular files and metadata only. Refuse unexpected links.
    async function checkTree(dir: string) {
      for (const name of await readdir(dir)) {
        const child = join(dir, name); assert.ok(inside(target, child));
        const s = await lstat(child); assert.equal(s.isSymbolicLink(), false);
        if (s.isDirectory()) await checkTree(child);
      }
    }
    await checkTree(target); await rm(target, { recursive: true });
  }, () => restoreProfile(modules));
});
