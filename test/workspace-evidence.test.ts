import assert from "node:assert/strict";
import { after, beforeEach, mock, test } from "node:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { setImmediate as turn } from "node:timers/promises";
import * as filesystem from "node:fs/promises";
import { createHash } from "node:crypto";

const root = mkdtempSync(join(tmpdir(), "private70-archive-"));
Object.assign(process.env, { NONA_REPO: "40oleg/archive-fixture", NONA_WORKDIR: root, NONA_PROVIDER: "codex" });
const repo = join(root, "repos", "40oleg__archive-fixture");
const ws = { dir: join(repo, "worktrees", "issue-70"), branch: "nona/issue-70", base: "main", resumed: false };
const head = "a".repeat(40);
let paths: string[], untracked: string[], dirty: string, branch: string, localHead: string, merge: boolean;
let removal: string, removeCalls: number, gate: (() => Promise<void>) | undefined;
let releaseRemoval: (() => void) | undefined, removalEntered: boolean;
let fault = "", fakeLink = "", linkTarget = "";
let rawBuffer = false;
let advanceClock: (() => void) | undefined;
let payloadIO: ((p: string, mode: string, handle: filesystem.FileHandle) => filesystem.FileHandle) | undefined;
let finalArchiveRead: (() => void) | undefined;
function injectFinalArchiveRead(p: string) {
  if (!finalArchiveRead || !p.includes(`${sep}evidence${sep}`)) return;
  const attempt = p.slice(0, p.indexOf(`${sep}files${sep}`) >= 0 ? p.indexOf(`${sep}files${sep}`) : p.lastIndexOf(sep));
  const receipt = join(attempt, "receipt.json");
  if (existsSync(receipt) && JSON.parse(readFileSync(receipt, "utf8")).reason === "destructive removal dispatch pending") {
    const inject = finalArchiveRead; finalArchiveRead = undefined; inject();
  }
}
mock.module("node:fs/promises", { namedExports: {
  ...filesystem,
  readdir: async (p: string, options: any) => { if (p === ws.dir) advanceClock?.(); return filesystem.readdir(p, options); },
  lstat: async (p: string) => {
    if (fault === "receipt-collision" && p.endsWith("receipt.json") && !existsSync(p)) writeFileSync(p, "foreign receipt sentinel\r\n", { flag: "wx" });
    const s = await filesystem.lstat(p);
    if (p === fakeLink) { s.isSymbolicLink = () => true; s.isFile = () => false; s.isDirectory = () => false; }
    return s;
  },
  readlink: async (p: string) => p === fakeLink ? linkTarget : filesystem.readlink(p),
  realpath: async (p: string) => fault === "destination-reparse" && p.includes(`${sep}evidence`)
    ? root : filesystem.realpath(p),
  open: async (p: string, mode: any) => {
    if (fault === "unreadable" && p === join(ws.dir, paths[0])) throw new Error("unreadable evidence");
    if (fault === "hash" && mode === "r" && p.includes(`${sep}evidence${sep}`) && p.includes(`${sep}files${sep}`))
      await filesystem.writeFile(p, "incorrect bytes");
    if ((fault === "write" && p.includes(`${sep}files${sep}`)) || (fault === "receipt-write" && p.endsWith("receipt.json")) ||
      (fault === "final-receipt" && removalEntered && p.endsWith("receipt.json"))) throw new Error("injected evidence write failure");
    const handle = await filesystem.open(p, mode);
    if (mode === "r" && p.includes(`${sep}files${sep}`) && finalArchiveRead) return wrapHandle(handle, {
      read: async (...args: any[]) => { const bytes = await (handle.read as any)(...args); injectFinalArchiveRead(p); return bytes; },
    });
    return payloadIO ? payloadIO(p, mode, handle) : handle;
  },
  readFile: async (p: string, ...args: any[]) => {
    if (fault !== "payload-boundary" && p.endsWith("manifest.json")) injectFinalArchiveRead(p);
    if (payloadIO && !p.endsWith("manifest.json") && !p.endsWith("receipt.json")) throw new Error("whole-payload readFile forbidden");
    if (fault === "unreadable" && p === join(ws.dir, paths[0])) throw new Error("unreadable evidence");
    if (fault === "hash" && p.includes(`${sep}evidence${sep}`) && p.includes(`${sep}files${sep}`)) return Buffer.from("incorrect bytes");
    if ((fault === "receipt-readback" && p.endsWith("receipt.json")) || (fault === "manifest-readback" && p.endsWith("manifest.json"))) return "invalid readback";
    return (filesystem.readFile as any)(p, ...args);
  },
} });
function safeRemove(path: string) {
  assert.ok(resolve(path) === resolve(root) || resolve(path).startsWith(resolve(root) + sep));
  assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep + "private70-archive-"));
  assert.equal(realpathSync(path).toLowerCase(), resolve(path).toLowerCase());
  const check = (p: string) => { for (const e of readdirSync(p, { withFileTypes: true })) {
    const child = join(p, e.name); assert.equal(lstatSync(child).isSymbolicLink(), false); if (e.isDirectory()) check(child);
  } }; check(path); rmSync(path, { recursive: true });
}
// Raw NUL-delimited output is deliberately not passed through sh().trim().
mock.module("node:child_process", { namedExports: {
  execFile: (_cmd: string, args: string[], _options: any, callback: any) => {
    let output = "";
    if (args[0] === "ls-files") output = (args.includes("--ignored") ? paths : untracked).map(p => p + "\0").join("");
    else throw new Error(`unexpected raw command ${args}`);
    callback(null, rawBuffer ? Buffer.from(output) : output, ""); return {};
  },
} });
mock.module("../src/sh.ts", { namedExports: { sh: async (_cmd: string, args: string[]) => {
  if (args[0] === "status") return dirty;
  if (args[0] === "rev-parse") {
    if (args.includes("--abbrev-ref")) return branch;
    if (args.includes("--git-path")) return join(ws.dir, merge ? "MERGE_HEAD" : "absent-merge");
    return localHead;
  }
  if (args[0] === "worktree" && args[1] === "remove") {
    assert.equal(resolve(args[3]), resolve(ws.dir), "only the exact owned disposable issue root may reach recursive removal");
    removeCalls++; removalEntered = true;
    if (removal === "pending") await new Promise<void>(done => { releaseRemoval = done; });
    if (removal === "error-before") throw new Error("dispatched remove failed before deletion");
    if (removal === "partial-timeout") {
      rmSync(join(ws.dir, paths[0])); // exact validated leaf, remaining workspace still exists
      throw new Error("dispatched remove timed out after partial deletion and subprocess settlement");
    }
    safeRemove(ws.dir);
    if (removal === "error-after") throw new Error("dispatched remove lost acknowledgement");
  }
  if (args[1] === "prune" && removal === "prune-error") throw new Error("prune failed");
  return "";
} } });
const git = await import("../src/git.js");
const { evidenceReceipt, archiveLimits } = await import("../src/workspace-evidence.js");
beforeEach(() => {
  if (existsSync(ws.dir)) safeRemove(ws.dir);
  mkdirSync(join(ws.dir, "work"), { recursive: true });
  paths = ["work/RED.log", "work/GREEN.log", "node_modules/package/index.js", " leading λ .log "];
  if (process.platform !== "win32") paths.push("work/new\nline.log");
  for (const p of paths) { mkdirSync(dirname(join(ws.dir, p)), { recursive: true }); writeFileSync(join(ws.dir, p), Buffer.from(`raw ${p}\r\n\0`)); }
  writeFileSync(join(ws.dir, "MERGE_HEAD"), "merge sentinel");
  untracked = []; dirty = ""; branch = ws.branch; localHead = head; merge = false; removal = "ok"; removeCalls = 0; gate = undefined; removalEntered = false;
  fault = fakeLink = linkTarget = "";
  rawBuffer = false;
  advanceClock = undefined;
  payloadIO = undefined;
  finalArchiveRead = undefined;
});
after(() => safeRemove(root));
const guard = async () => { await gate?.(); };
test("private70 raw Git Buffer preserves first whitespace/BOM filename without trimming or decoding loss", async () => {
  const name = "\ufeff leading λ.log"; paths.unshift(name); writeFileSync(join(ws.dir, name), "first raw filename bytes\r\n");
  rawBuffer = true;
  const result = await git.removeWorkspace(ws, head, guard);
  assert.equal(result.kind, "removed", result.reason);
  assert.equal(readFileSync(join(result.archivePath!, "files", name), "utf8"), "first raw filename bytes\r\n");
});
test("private70 initial path observation is inside the exact 60-second cleanup budget", async () => {
  const base = Date.now(); let offset = 0;
  const time = mock.method(Date, "now", () => base + offset);
  advanceClock = () => { offset = 60000; };
  try {
    const result = await git.removeWorkspace(ws, head, guard);
    assert.equal(result.kind, "retained", result.reason); assert.equal(removeCalls, 0);
    assert.match(result.reason, /time limit/); assert.ok(existsSync(join(ws.dir, paths[0])));
  } finally { time.mock.restore(); }
});
test("private70 verified archive preserves ignored bytes and raw names before exact removal", async () => {
  const expected = paths.map(p => [p, readFileSync(join(ws.dir, p))] as const);
  const result = await git.removeWorkspace(ws, head, guard);
  assert.equal(result.kind, "removed"); assert.equal(result.removalAttempted, true); assert.equal(result.receiptVerified, true);
  assert.equal(existsSync(ws.dir), false);
  for (const [p, bytes] of expected) assert.deepEqual(readFileSync(join(result.archivePath!, "files", p)), bytes);
  const receipt = JSON.parse(readFileSync(result.receiptPath!, "utf8"));
  assert.equal(receipt.kind, "removed"); assert.equal(receipt.removalAttempted, true);
  const manifest = JSON.parse(readFileSync(join(result.archivePath!, "manifest.json"), "utf8"));
  assert.deepEqual(manifest.entries.map((e: any) => e.path).sort(), paths.slice().sort());
  // The fixed issue directory is available again; preparation uses the real refusal/add seam.
  await git.createWorkspace(70, "main");
});
for (const state of ["dirty", "staged", "merge", "head", "branch", "untracked", "unpublished", "unguarded"]) {
  test(`private70 ${state} keeps original ignored bytes`, async () => {
    const original = readFileSync(join(ws.dir, paths[0]));
    if (state === "dirty") dirty = " M source.ts";
    if (state === "staged") dirty = "M  source.ts";
    if (state === "merge") merge = true;
    if (state === "head") localHead = "b".repeat(40);
    if (state === "branch") branch = "foreign";
    if (state === "untracked") untracked = ["product.ts"];
    const result = await git.removeWorkspace(ws, state === "unpublished" ? undefined : head, state === "unguarded" ? undefined : guard);
    assert.equal(result.kind, "retained"); assert.equal(removeCalls, 0);
    assert.deepEqual(readFileSync(join(ws.dir, paths[0])), original);
  });
}
test("private70 caller guard is repeated after archival and blocks handoff", async () => {
  let checks = 0; gate = async () => { if (++checks === 2) throw new Error("claim handed off during archive"); };
  const result = await git.removeWorkspace(ws, head, guard);
  assert.equal(result.kind, "retained"); assert.match(result.reason, /handed off/); assert.equal(removeCalls, 0);
  assert.ok(existsSync(join(ws.dir, paths[0])));
});
for (const mode of ["error-before", "error-after", "partial-timeout", "prune-error"]) test(`private70 dispatched ${mode} is observed honestly`, async () => {
  removal = mode;
  const result = await git.removeWorkspace(ws, head, guard);
  assert.equal(result.kind, mode === "prune-error" ? "removed" : "unknown");
  assert.equal(result.removalAttempted, true); assert.equal(removeCalls, 1);
  assert.equal(result.workspacePresent, mode === "error-before" || mode === "partial-timeout");
  assert.ok(result.archivePath); assert.ok(existsSync(join(result.archivePath!, "manifest.json")));
  assert.deepEqual(readFileSync(join(result.archivePath!, "files", paths[0])), Buffer.from(`raw ${paths[0]}\r\n\0`));
});
test("private70 serialized cleanup waits for destructive settlement before another slot progresses", async () => {
  removal = "pending";
  const first = git.removeWorkspace(ws, head, guard);
  while (!removalEntered) await turn();
  let nextSettled = false;
  const next = git.createWorkspace(71, "main").then(() => { nextSettled = true; });
  await turn(); assert.equal(nextSettled, false);
  releaseRemoval!(); await first; await next; assert.equal(nextSettled, true);
});
for (const mode of ["write", "receipt-write", "receipt-readback", "manifest-readback", "hash", "unreadable", "destination-reparse"]) {
  test(`private70 archive ${mode} refuses removal and preserves exact source`, async () => {
    const bytes = readFileSync(join(ws.dir, paths[0])); fault = mode;
    const result = await git.removeWorkspace(ws, head, guard);
    assert.equal(result.kind, "retained"); assert.equal(result.removalAttempted, false); assert.equal(removeCalls, 0);
    assert.deepEqual(readFileSync(join(ws.dir, paths[0])), bytes);
    assert.equal(result.archivePath, undefined, "failed archives must never be advertised as verified");
  });
}
test("private70 observed absence stays removed if final receipt update fails", async () => {
  fault = "final-receipt";
  const result = await git.removeWorkspace(ws, head, guard);
  assert.equal(result.kind, "removed"); assert.equal(result.workspacePresent, false); assert.equal(result.receiptVerified, false);
  assert.match(result.reason, /receipt update unverified/); assert.ok(result.archivePath);
});
test("private70 archive tampering during caller await retains originals", async () => {
  let checks = 0;
  gate = async () => {
    if (++checks !== 2) return;
    const attempts = readdirSync(join(repo, "evidence"));
    const attempt = attempts.findLast(a => existsSync(join(repo, "evidence", a, "files", paths[0])));
    assert.ok(attempt); writeFileSync(join(repo, "evidence", attempt, "files", paths[0]), "corrupted verified archive");
  };
  const result = await git.removeWorkspace(ws, head, guard);
  assert.equal(result.kind, "retained"); assert.equal(removeCalls, 0);
  assert.deepEqual(readFileSync(join(ws.dir, paths[0])), Buffer.from(`raw ${paths[0]}\r\n\0`));
});
for (const mode of ["bytes", "inventory", "path-substitution", "head", "dirty"]) test(`private70 final guard observes changed ${mode} after asynchronous archive`, async () => {
  let checks = 0;
  gate = async () => { if (++checks !== 2) return;
    if (mode === "bytes") writeFileSync(join(ws.dir, paths[0]), "changed evidence");
    if (mode === "inventory") { paths.push("work/new.log"); writeFileSync(join(ws.dir, "work/new.log"), "new"); }
    if (mode === "path-substitution") { const p = join(ws.dir, paths[0]); rmSync(p); writeFileSync(p, "substituted evidence"); }
    if (mode === "head") localHead = "b".repeat(40);
    if (mode === "dirty") dirty = " M product.ts";
  };
  const result = await git.removeWorkspace(ws, head, guard);
  assert.equal(result.kind, "retained"); assert.equal(removeCalls, 0); assert.ok(existsSync(ws.dir));
});
for (const unsafe of [false, true]) test(`private70 dependency internal file-link metadata (${unsafe ? "escape retained" : "normal archived"})`, async () => {
  fakeLink = join(ws.dir, "node_modules/.bin/tool"); mkdirSync(dirname(fakeLink), { recursive: true }); writeFileSync(fakeLink, "metadata fixture");
  paths.push("node_modules/.bin/tool"); linkTarget = unsafe ? root : "../package/index.js";
  const result = await git.removeWorkspace(ws, head, guard);
  assert.equal(result.kind, unsafe ? "retained" : "removed");
  if (!unsafe) {
    const manifest = JSON.parse(readFileSync(join(result.archivePath!, "manifest.json"), "utf8"));
    assert.equal(manifest.entries.find((e: any) => e.path === "node_modules/.bin/tool").link, linkTarget);
    assert.deepEqual(readFileSync(join(result.archivePath!, "files/node_modules/package/index.js")), Buffer.from("raw node_modules/package/index.js\r\n\0"));
  }
});

for (const read of ["manifest", "payload"]) for (const mutation of ["bytes", "dirty", "caller"]) {
  test(`private70 R1 pending-dispatch final ${read} read observes ${mutation} and retains exact source`, async () => {
    const changed = Buffer.from("late original diagnostic\r\n\0changed bytes");
    let injected = false, callerChanged = false;
    const inject = () => { injected = true;
      if (mutation === "bytes") writeFileSync(join(ws.dir, paths[0]), changed);
      if (mutation === "dirty") dirty = " M product.ts";
      if (mutation === "caller") callerChanged = true;
    };
    finalArchiveRead = () => { if (read === "manifest") inject(); };
    if (read === "payload") {
      finalArchiveRead = inject;
      // Manifest interception is disabled for this case; the actual streamed payload read injects.
      fault = "payload-boundary";
    }
    gate = async () => { if (callerChanged) throw new Error("late caller ownership changed"); };
    const result = await git.removeWorkspace(ws, head, guard);
    assert.equal(injected, true, `must inject after the real pending-dispatch receipt: ${result.reason}`);
    assert.equal(removeCalls, 0, result.reason);
    assert.equal(result.kind, "retained"); assert.equal(result.removalAttempted, false);
    assert.deepEqual(readFileSync(join(ws.dir, paths[0])), mutation === "bytes" ? changed : Buffer.from(`raw ${paths[0]}\r\n\0`));
  });
}
test("private70 R2 first receipt collision rejects without changing sentinel", async () => {
  const archive = await evidenceReceipt({ workspace: ws.dir, repositoryRoot: repo, repository: "fixture", issue: 70, jobOutcome: "failed" });
  const sentinel = Buffer.from("foreign receipt sentinel\r\n\0"); writeFileSync(archive.receiptPath, sentinel, { flag: "wx" });
  await assert.rejects(archive.record({ kind: "retained", reason: "original error", requestedPath: ws.dir, removalAttempted: false, receiptVerified: false }), /exist|receipt|collision/i);
  assert.deepEqual(readFileSync(archive.receiptPath), sentinel);
});
test("private70 R2 caller receipt collision keeps source and sentinel without removal", async () => {
  fault = "receipt-collision";
  const expected = readFileSync(join(ws.dir, paths[0]));
  const result = await git.removeWorkspace(ws, head, guard);
  assert.equal(removeCalls, 0); assert.equal(result.kind, "retained"); assert.equal(result.receiptVerified, false);
  assert.deepEqual(readFileSync(join(ws.dir, paths[0])), expected);
  assert.equal(readFileSync(result.receiptPath!, "utf8"), "foreign receipt sentinel\r\n");
});
for (const mutation of ["own-update", "modified", "linked", "replaced"]) test(`private70 R2 receipt ${mutation} ownership`, async () => {
  const archive = await evidenceReceipt({ workspace: ws.dir, repositoryRoot: repo, repository: "fixture", issue: 70, jobOutcome: "failed" });
  const outcome = { kind: "retained" as const, reason: "original error", requestedPath: ws.dir, removalAttempted: false, receiptVerified: false };
  await archive.record(outcome);
  const first = readFileSync(archive.receiptPath);
  if (mutation === "modified") writeFileSync(archive.receiptPath, "foreign changed receipt");
  if (mutation === "linked") fakeLink = archive.receiptPath;
  if (mutation === "replaced") { rmSync(archive.receiptPath); writeFileSync(archive.receiptPath, first); utimesSync(archive.receiptPath, 0, 0); }
  const expected = readFileSync(archive.receiptPath);
  if (mutation === "own-update") { await archive.record({ ...outcome, reason: "own later update" }); assert.equal(JSON.parse(readFileSync(archive.receiptPath, "utf8")).reason, "own later update"); }
  else { await assert.rejects(archive.record({ ...outcome, reason: "must not overwrite" }), /receipt|identity/i); assert.deepEqual(readFileSync(archive.receiptPath), expected); }
});
test("private70 exact production bounds and tiny injected byte/file/entry/time boundaries", async () => {
  assert.deepEqual(archiveLimits, { bytes: 805306368, entries: 10000, fileBytes: 402653184, ms: 60000 });
  const one = "work/tiny"; writeFileSync(join(ws.dir, one), "1234");
  const make = (limits: typeof archiveLimits, attempt?: string) => evidenceReceipt({ workspace: ws.dir, repositoryRoot: repo, repository: "40oleg/archive-fixture", issue: 70, jobOutcome: "published", attempt }, limits);
  const exact = await make({ bytes: 4, entries: 1, fileBytes: 4, ms: 60000 }); await exact.archive([one]);
  for (const limits of [{ bytes: 3, entries: 1, fileBytes: 4, ms: 60000 }, { bytes: 4, entries: 1, fileBytes: 3, ms: 60000 }, { bytes: 4, entries: 0, fileBytes: 4, ms: 60000 }, { bytes: 4, entries: 1, fileBytes: 4, ms: 0 }]) {
    const limited = await make(limits); await assert.rejects(limited.archive([one]), /limit/);
    assert.equal(readFileSync(join(ws.dir, one), "utf8"), "1234");
  }
  await make(archiveLimits, "collision"); await assert.rejects(make(archiveLimits, "collision"), /EEXIST/);
});

const chunkBytes = 65536;
const tinyLimits = { bytes: 3 * chunkBytes, entries: 2, fileBytes: 3 * chunkBytes, ms: 60000 };
const fixtureName = "work/multi-chunk.bin";
function tinyPayload() {
  mkdirSync(dirname(join(ws.dir, fixtureName)), { recursive: true });
  const bytes = Buffer.alloc(2 * chunkBytes + 29);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + 17) % 256;
  writeFileSync(join(ws.dir, fixtureName), bytes); return bytes;
}
const makeCapacity = (limits = tinyLimits) => evidenceReceipt({ workspace: ws.dir, repositoryRoot: repo,
  repository: "40oleg/archive-fixture", issue: 70, jobOutcome: "published" }, limits);
function wrapHandle(handle: filesystem.FileHandle, methods: Record<string, unknown>) {
  return new Proxy(handle, { get(target, key) {
    if (typeof key === "string" && key in methods) return methods[key];
    const value = Reflect.get(target, key, target); return typeof value === "function" ? value.bind(target) : value;
  } });
}
// Numeric observations only: Linux run 41505487716/job 125483602101 at fff592f4;
// prior Windows metadata is a fit control, not archive throughput acceptance.
for (const measured of [
  { platform: "Linux", bytes: 610130574, maximumFileBytes: 265342136 },
  { platform: "Windows", bytes: 343923554, maximumFileBytes: 269231264 },
]) test(`private70 capacity defaults fit recorded ${measured.platform} installed metadata without reading dependencies`, () => {
  assert.ok(measured.bytes <= archiveLimits.bytes,
    `${measured.platform} recorded total ${measured.bytes} must fit default ${archiveLimits.bytes}`);
  assert.ok(measured.maximumFileBytes <= archiveLimits.fileBytes,
    `${measured.platform} recorded largest file ${measured.maximumFileBytes} must fit default ${archiveLimits.fileBytes}`);
});
test("private70 capacity streaming forbids whole-payload accumulation in every archive pass", async () => {
  const expected = tinyPayload(); const other = "work/second.bin"; writeFileSync(join(ws.dir, other), "second payload");
  const archive = await makeCapacity();
  const concat = mock.method(Buffer, "concat", () => { throw new Error("whole-payload Buffer.concat forbidden"); });
  const allocate = Buffer.alloc.bind(Buffer), unsafe = Buffer.allocUnsafe.bind(Buffer);
  const alloc = mock.method(Buffer, "alloc", (size: number, ...args: any[]) => {
    assert.ok(size <= chunkBytes, `payload allocation exceeds 64KiB: ${size}`); return (allocate as any)(size, ...args);
  });
  const allocUnsafe = mock.method(Buffer, "allocUnsafe", (size: number) => {
    assert.ok(size <= chunkBytes, `unsafe allocation exceeds 64KiB: ${size}`); return unsafe(size);
  });
  let reads = 0, writes = 0, active = 0;
  payloadIO = (p, mode, handle) => {
    if (![fixtureName, other].some(name => p.endsWith(name.replaceAll("/", sep)))) return handle;
    let reused: Buffer | undefined;
    return wrapHandle(handle, {
      read: async (buffer: Buffer, offset: number, length: number, position: number) => {
        assert.ok(buffer.length <= chunkBytes && length > 0 && length <= chunkBytes);
        if (reused) assert.equal(buffer, reused, "a payload pass must reuse one bounded buffer");
        reused = buffer;
        assert.equal(++active, 1); reads++;
        try { return await handle.read(buffer, offset, length, position); } finally { active--; }
      },
      write: async (buffer: Buffer, offset: number, length: number, position: number) => {
        assert.ok(buffer.length <= chunkBytes && length <= chunkBytes); assert.equal(++active, 1); writes++;
        try { return await handle.write(buffer, offset, length, position); } finally { active--; }
      },
      readFile: async () => { throw new Error("whole-payload handle read forbidden"); },
      writeFile: async () => { throw new Error("whole-payload handle write forbidden"); },
    });
  };
  try { await archive.archive([fixtureName, other]); await archive.verifySource([fixtureName, other]); }
  finally { concat.mock.restore(); alloc.mock.restore(); allocUnsafe.mock.restore(); payloadIO = undefined; }
  assert.ok(reads >= 18 && writes >= 3, "all hashing/copy/readback/final passes use chunks");
  assert.deepEqual(readFileSync(join(archive.archivePath, "files", fixtureName)), expected);
  assert.equal(readFileSync(join(archive.archivePath, "files", other), "utf8"), "second payload");
});
test("private70 capacity exact multi-chunk bytes/hash survive short reads and partial writes", async () => {
  const expected = tinyPayload(); let readCalls = 0, writeCalls = 0;
  payloadIO = (p, mode, handle) => p.endsWith(fixtureName.replaceAll("/", sep)) ? wrapHandle(handle, {
    read: async (b: Buffer, o: number, n: number, pos: number) => { readCalls++; return handle.read(b, o, Math.min(n, 4093), pos); },
    write: async (b: Buffer, o: number, n: number, pos: number) => { writeCalls++; return handle.write(b, o, Math.min(n, 997), pos); },
  }) : handle;
  const archive = await makeCapacity(); await archive.archive([fixtureName]); await archive.verifySource([fixtureName]);
  assert.equal(archive.archiveVerified, true);
  assert.deepEqual(readFileSync(join(archive.archivePath, "files", fixtureName)), expected);
  const manifest = JSON.parse(readFileSync(join(archive.archivePath, "manifest.json"), "utf8"));
  assert.equal(manifest.entries[0].size, 131101);
  assert.equal(manifest.entries[0].sha256, createHash("sha256").update(expected).digest("hex"));
  assert.ok(readCalls > 150 && writeCalls > 130, "partial I/O must actually be exercised");
});
for (const phase of ["inventory", "copy", "readback", "final-source", "final-archive"]) {
  test(`private70 capacity ${phase} read failure never verifies or changes source`, async () => {
    const expected = tinyPayload(); let sourceOpens = 0, archiveOpens = 0;
    payloadIO = (p, mode, handle) => {
      if (mode !== "r" || !p.endsWith(fixtureName.replaceAll("/", sep))) return handle;
      const source = p.startsWith(ws.dir + sep);
      const pass = source ? ++sourceOpens : ++archiveOpens;
      const fail = source ? pass === ({ inventory: 1, copy: 2, "final-source": 3 } as any)[phase]
        : pass === ({ readback: 1, "final-archive": 2 } as any)[phase];
      return fail ? wrapHandle(handle, { read: async () => { throw new Error(`injected ${phase} read failure`); } }) : handle;
    };
    const archive = await makeCapacity(); await assert.rejects(archive.archive([fixtureName]), /read failure/);
    assert.equal(archive.archiveVerified, false); assert.deepEqual(readFileSync(join(ws.dir, fixtureName)), expected);
  });
}
for (const failure of ["zero", "throw"]) test(`private70 capacity ${failure} partial write fails closed`, async () => {
  const expected = tinyPayload(); let calls = 0;
  payloadIO = (p, mode, handle) => mode === "wx" && p.endsWith(fixtureName.replaceAll("/", sep)) ? wrapHandle(handle, {
    write: async (b: Buffer, o: number, n: number, pos: number) => {
      if (++calls === 1) return handle.write(b, o, Math.min(19, n), pos);
      if (failure === "throw") throw new Error("injected partial write error");
      return { bytesWritten: 0, buffer: b };
    },
  }) : handle;
  const archive = await makeCapacity(); await assert.rejects(archive.archive([fixtureName]), /write/);
  assert.equal(archive.archiveVerified, false); assert.deepEqual(readFileSync(join(ws.dir, fixtureName)), expected);
});
for (const phase of ["inventory", "copy", "readback", "final-source", "final-archive"]) {
  test(`private70 capacity ${phase} chunk deadline aborts before verification`, async () => {
    const expected = tinyPayload(); const base = Date.now(); let offset = 0, sourceOpens = 0, archiveOpens = 0;
    const clock = mock.method(Date, "now", () => base + offset);
    payloadIO = (p, mode, handle) => {
      if (mode !== "r" || !p.endsWith(fixtureName.replaceAll("/", sep))) return handle;
      const source = p.startsWith(ws.dir + sep), pass = source ? ++sourceOpens : ++archiveOpens;
      const expire = source ? pass === ({ inventory: 1, copy: 2, "final-source": 3 } as any)[phase]
        : pass === ({ readback: 1, "final-archive": 2 } as any)[phase];
      return expire ? wrapHandle(handle, { read: async (b: Buffer, o: number, n: number, pos: number) => {
        const result = await handle.read(b, o, n, pos); offset = 60000; return result;
      } }) : handle;
    };
    try {
      const archive = await makeCapacity(); await assert.rejects(archive.archive([fixtureName]), /time limit/);
      assert.equal(archive.archiveVerified, false); assert.deepEqual(readFileSync(join(ws.dir, fixtureName)), expected);
    } finally { clock.mock.restore(); }
  });
}
test("private70 capacity growth after initial stat is bounded and leaves no verified archive", async () => {
  const expected = tinyPayload(); let grown = false;
  payloadIO = (p, mode, handle) => mode === "r" && p === join(ws.dir, fixtureName) ? wrapHandle(handle, {
    read: async (b: Buffer, o: number, n: number, pos: number) => {
      const result = await handle.read(b, o, n, pos);
      if (!grown) { grown = true; await filesystem.appendFile(p, Buffer.alloc(chunkBytes)); }
      assert.ok(n <= chunkBytes); return result;
    },
  }) : handle;
  const archive = await makeCapacity({ ...tinyLimits, bytes: expected.length, fileBytes: expected.length });
  await assert.rejects(archive.archive([fixtureName]), /limit|changed/); assert.equal(archive.archiveVerified, false);
  assert.deepEqual(readFileSync(join(ws.dir, fixtureName)).subarray(0, expected.length), expected);
});
for (const target of ["source", "archive"]) test(`private70 capacity changed ${target} invalidates prior verification`, async () => {
  tinyPayload(); const archive = await makeCapacity(); await archive.archive([fixtureName]);
  assert.equal(archive.archiveVerified, true);
  writeFileSync(join(target === "source" ? ws.dir : join(archive.archivePath, "files"), fixtureName), "changed bytes");
  await assert.rejects(archive.verifySource([fixtureName]), /changed/);
  assert.equal(archive.archiveVerified, false);
});
