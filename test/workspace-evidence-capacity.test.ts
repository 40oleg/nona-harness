import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { archiveLimits, canonical, evidenceReceipt, inside } from "../src/workspace-evidence.js";

const hostedCapacity = (env: NodeJS.ProcessEnv) => env.GITHUB_ACTIONS === "true" && env.RUNNER_ENVIRONMENT === "github-hosted";
test("private70 capacity gate requires both exact hosted signals", () => {
  for (const env of [{}, { GITHUB_ACTIONS: "true" }, { RUNNER_ENVIRONMENT: "github-hosted" },
    { GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "self-hosted" },
    { GITHUB_ACTIONS: "false", RUNNER_ENVIRONMENT: "github-hosted" }]) assert.equal(hostedCapacity(env), false);
  assert.equal(hostedCapacity({ GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "github-hosted" }), true);
});

test("private70 real installed dependency capacity and verified archive (hosted only)", {
  skip: hostedCapacity(process.env) ? false : "requires BOTH GITHUB_ACTIONS=true and RUNNER_ENVIRONMENT=github-hosted; no dependency inventory/read/copy",
}, async () => {
  // Nothing above this gate inventories dependencies or creates a disposable archive.
  assert.ok(process.platform === "win32" || process.platform === "linux");
  const started = Date.now();
  const checkDeadline = () => assert.ok(Date.now() - started < 60000, "real capacity exceeds existing 60-second deadline");
  const source = resolve("node_modules"); // actual npm-ci tree, never a symlink/fake source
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
  await preflight();
  assert.deepEqual(archiveLimits, { bytes: 805306368, fileBytes: 402653184, entries: 10000, ms: 60000 });
  const temp = await realpath(tmpdir());
  const owned = await mkdtemp(join(temp, "private70-hosted-capacity-"));
  const ownedIdentity = await lstat(owned);
  assert.ok(inside(temp, owned) && !inside(source, owned) && !inside(owned, source));
  try {
    const repositoryRoot = join(owned, "archive-repository"); await mkdir(repositoryRoot);
    const archive = await evidenceReceipt({ workspace: source, repositoryRoot, repository: "hosted-capacity-readonly",
      issue: 70, jobOutcome: "readonly-capacity-validation" });
    const outcome = { kind: "retained" as const, reason: "capacity-only filesystem/archive proof; real dependencies remain read-only",
      requestedPath: source, verifiedPath: source, removalAttempted: false, workspacePresent: true,
      archivePath: archive.archivePath, receiptPath: archive.receiptPath, receiptVerified: true };
    // Explicitly aligned with removeWorkspace: initial receipt, archive (including its
    // archive/source validation), verified receipt, pending receipt, archive/source
    // validation, caller/clean checks (excluded here), preflight, final inventory/
    // identity checks, observed-result receipt. Never dispatch real removal.
    await archive.record({ ...outcome, reason: "cleanup not verified", receiptVerified: false, archivePath: undefined });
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
    await archive.archive(items.map(e => e.path));
    const manifestPath = join(archive.archivePath, "manifest.json");
    const manifestBytes = await readFile(manifestPath);
    const manifest = JSON.parse(manifestBytes.toString("utf8"));
    assert.deepEqual(manifest.limits, archiveLimits);
    assert.deepEqual(manifest.entries.map(({ path, size, link }: Item) => ({ path, size, ...(link === undefined ? {} : { link }) })), items);
    assert.ok(manifest.entries.every((e: any) => /^[a-f0-9]{64}$/.test(e.sha256)));
    await archive.record({ ...outcome, reason: "archive bytes, manifest and receipt verified before removal" });
    await archive.record({ ...outcome, kind: "unknown", reason: "destructive removal dispatch pending" });
    assert.deepEqual(await inventory(), items, "complete source inventory unchanged after archival");
    await archive.verifySource(items.map(e => e.path));
    await preflight();
    assert.deepEqual(await inventory(), items);
    await archive.verifyBoundary(items.map(e => e.path)); archive.checkTime(); checkDeadline();
    assert.equal(archive.archiveVerified, true);
    await archive.record(outcome);
    const receipt = JSON.parse(await readFile(archive.receiptPath, "utf8"));
    assert.equal(receipt.manifestSha256, createHash("sha256").update(manifestBytes).digest("hex"));
    assert.equal(receipt.removalAttempted, false); assert.equal(receipt.kind, "retained");
    const finalRoot = await lstat(source);
    for (const k of ["dev", "ino", "mtimeMs", "ctimeMs"] as const) assert.equal(finalRoot[k], sourceRootIdentity[k]);
    checkDeadline();
    console.log(JSON.stringify({ proof: "private70-real-installed-dependency-capacity", platform: process.platform,
      entries: items.length, bytes: total, maximumFileBytes: maximum, links: items.filter(e => e.link !== undefined).length,
      limits: archiveLimits, manifestSha256: receipt.manifestSha256, archiveVerified: true, receiptVerified: true,
      timingScope: "capacity-only; includes filesystem preflight/inventory, actual production archive/source/archive cadence, bounded final identity checks and four receipt writes; excludes Git inventory/status/head processes and API guards",
      verificationCadence: "archive() then verifySource() then verifyBoundary(); no removal",
      sourceUnchanged: true, elapsedMs: Date.now() - started }));
  } finally {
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
  }
});
