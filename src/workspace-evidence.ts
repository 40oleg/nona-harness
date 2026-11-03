import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, readlink, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export interface ArchiveLimits { readonly bytes: number; readonly entries: number; readonly fileBytes: number; readonly ms: number }
export const archiveLimits: ArchiveLimits = Object.freeze({ bytes: 768 * 1024 * 1024, entries: 10000, fileBytes: 384 * 1024 * 1024, ms: 60000 });
export interface CleanupOutcome {
  kind: "removed" | "retained" | "unknown";
  reason: string;
  requestedPath: string;
  verifiedPath?: string;
  removalAttempted: boolean;
  workspacePresent?: boolean;
  archivePath?: string;
  receiptPath?: string;
  receiptVerified: boolean;
}
const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
export const inside = (root: string, path: string) => {
  const r = relative(root, path);
  return !!r && r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r);
};
export async function canonical(path: string): Promise<void> {
  for (let p = resolve(path); ; p = dirname(p)) {
    const s = await lstat(p);
    if (s.isSymbolicLink() || (await realpath(p)).toLowerCase() !== p.toLowerCase())
      throw new Error(`Refusing reparse/redirected path: ${p}`);
    if (dirname(p) === p) break;
  }
}
async function directory(path: string): Promise<void> {
  await canonical(dirname(path));
  await mkdir(path).catch((e: NodeJS.ErrnoException) => { if (e.code !== "EEXIST") throw e; });
  await canonical(path);
  if (!(await lstat(path)).isDirectory()) throw new Error(`Not an evidence directory: ${path}`);
}
function identity(s: Awaited<ReturnType<typeof lstat>>) {
  return [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs, s.birthtimeMs, s.mode];
}
type Entry = { path: string; size: number; sha256: string; link?: string; identity: unknown };
interface EvidenceInput {
  workspace: string; repositoryRoot: string; repository: string; issue: number;
  publication?: unknown; jobOutcome: string; attempt?: string;
}

/** Local evidence only. Every write is read back; this helper never removes a source. */
export async function evidenceReceipt(input: EvidenceInput, limits: ArchiveLimits = archiveLimits) {
  const began = Date.now();
  const checkTime = () => { if (Date.now() - began >= limits.ms) throw new Error("Evidence archive observation time limit exceeded"); };
  const sourceIdentity = identity(await lstat(input.workspace));
  const storage = resolve(input.repositoryRoot, "evidence");
  if (inside(input.workspace, storage) || storage === input.workspace || inside(storage, input.workspace))
    throw new Error("Evidence storage overlaps workspace removal root");
  await directory(storage);
  const attempt = input.attempt ?? `${input.issue}-${Date.now()}-${process.pid}-${randomUUID()}`;
  if (!/^[a-zA-Z0-9-]+$/.test(attempt)) throw new Error("Unsafe evidence attempt identity");
  const archivePath = join(storage, attempt);
  await mkdir(archivePath); // exclusive: an existing attempt is never adopted or overwritten
  await canonical(archivePath);
  const receiptPath = join(archivePath, "receipt.json");
  let manifestHash: string | undefined;
  let manifestBody: string | undefined, receiptBody: string | undefined;
  let receiptIdentity: unknown;
  let archiveIdentities = new Map<string, unknown>();
  let archiveVerified = false;
  const streamFile = async (path: string, ceiling = limits.fileBytes,
    output?: Awaited<ReturnType<typeof open>>, expectedIdentity?: unknown) => {
    checkTime();
    await canonical(path);
    const stat = await lstat(path);
    if (!stat.isFile()) throw new Error("Evidence byte read requires a regular file");
    if (stat.size > ceiling) throw new Error("Evidence archive/per-file byte limit exceeded");
    const same = (s: Awaited<ReturnType<typeof lstat>>) => JSON.stringify(identity(s)) === JSON.stringify(identity(stat));
    if (expectedIdentity !== undefined && JSON.stringify(identity(stat)) !== JSON.stringify(expectedIdentity))
      throw new Error("Evidence source identity changed before copy");
    const file = await open(path, "r");
    try {
      if (!same(await file.stat())) throw new Error("Evidence opened file identity changed");
      const digest = createHash("sha256"); let size = 0;
      // One reusable chunk, including an EOF/growth probe; never retain payload chunks.
      const chunk = Buffer.alloc(Math.min(64 * 1024, stat.size + 1, ceiling + 1));
      for (;;) {
        checkTime();
        const length = Math.min(chunk.length, stat.size + 1 - size, ceiling + 1 - size);
        const { bytesRead } = await file.read(chunk, 0, length, size);
        checkTime();
        if (!Number.isInteger(bytesRead) || bytesRead < 0 || bytesRead > length) throw new Error("Invalid evidence read count");
        const position = size;
        size += bytesRead;
        if (size > ceiling) throw new Error("Evidence archive/per-file byte limit exceeded while reading");
        if (size > stat.size) throw new Error("Evidence source grew while reading");
        if (!bytesRead) break;
        digest.update(chunk.subarray(0, bytesRead));
        if (output) {
          let written = 0;
          while (written < bytesRead) {
            checkTime();
            const { bytesWritten } = await output.write(chunk, written, bytesRead - written, position + written);
            checkTime();
            if (!Number.isInteger(bytesWritten) || bytesWritten <= 0 || bytesWritten > bytesRead - written)
              throw new Error("Invalid evidence partial write count");
            written += bytesWritten;
          }
        }
      }
      if (size !== stat.size || !same(await file.stat()) || !same(await lstat(path)))
        throw new Error("Evidence source changed while reading");
      await canonical(path); checkTime();
      return { size, sha256: digest.digest("hex"), identity: identity(stat) };
    } finally { await file.close(); }
  };
  const record = async (outcome: CleanupOutcome, publication = input.publication) => {
    const body = JSON.stringify({ schemaVersion: 1, repository: input.repository, issue: input.issue, attempt,
      jobOutcome: input.jobOutcome, publication, manifestSha256: manifestHash, ...outcome }, null, 2) + "\n";
    await canonical(archivePath);
    // Reopen only our regular receipt, never an unexpected link or redirected path.
    const exists = await lstat(receiptPath).then(s => {
      if (!s.isFile() || s.isSymbolicLink()) throw new Error("Unsafe evidence receipt"); return true;
    }, (e: NodeJS.ErrnoException) => { if (e.code !== "ENOENT") throw e; return false; });
    if (exists) {
      if (receiptBody === undefined) throw new Error("Evidence receipt collision before first record");
      await canonical(receiptPath);
      if (JSON.stringify(identity(await lstat(receiptPath))) !== JSON.stringify(receiptIdentity) ||
          (await readFile(receiptPath, "utf8")) !== receiptBody) throw new Error("Evidence receipt changed before update");
    }
    if (receiptBody !== undefined && !exists) throw new Error("Evidence owned receipt disappeared before update");
    const file = await open(receiptPath, receiptBody === undefined ? "wx" : "r+");
    let writtenIdentity: unknown;
    try {
      if (receiptBody !== undefined && JSON.stringify(identity(await file.stat())) !== JSON.stringify(receiptIdentity))
        throw new Error("Evidence opened receipt identity changed");
      await file.truncate(0); await file.writeFile(body); await file.sync();
      writtenIdentity = identity(await file.stat());
    } finally { await file.close(); }
    await canonical(receiptPath);
    if ((await readFile(receiptPath, "utf8")) !== body ||
        JSON.stringify(identity(await lstat(receiptPath))) !== JSON.stringify(writtenIdentity)) throw new Error("Evidence receipt readback mismatch");
    receiptBody = body; receiptIdentity = writtenIdentity;
  };
  let verified: Entry[] = [];
  const inventory = async (paths: string[]): Promise<Entry[]> => {
    checkTime(); await canonical(input.workspace);
    if (JSON.stringify(identity(await lstat(input.workspace))) !== JSON.stringify(sourceIdentity)) {
      // Creating files below the root can change directory mtime: any observed writer is a hold.
      throw new Error("Workspace source identity changed");
    }
    if (paths.length > limits.entries || new Set(paths).size !== paths.length) throw new Error("Evidence entry limit or duplicate inventory");
    const entries: Entry[] = []; let total = 0;
    for (const path of paths.slice().sort()) {
      checkTime();
      const source = resolve(input.workspace, path);
      if (!path || path.includes("\0") || isAbsolute(path) || !inside(input.workspace, source) || path.split(/[\\/]/).includes(".."))
        throw new Error("Unsafe evidence inventory name");
      await canonical(dirname(source));
      const stat = await lstat(source);
      let payload: { size: number; sha256: string }; let link: string | undefined;
      if (stat.isSymbolicLink()) {
        link = await readlink(source);
        const destination = resolve(dirname(source), link);
        if (!inside(input.workspace, destination) || !(await lstat(destination)).isFile()) throw new Error("Unsafe evidence file link");
        await canonical(destination);
        // Store link metadata as JSON, and include target bytes in the inventory too.
        const targetName = relative(input.workspace, destination).split(sep).join("/");
        if (!paths.includes(targetName)) throw new Error("Evidence link target bytes missing from inventory");
        const bytes = Buffer.from(link);
        payload = { size: bytes.length, sha256: hash(bytes) };
      } else {
        if (!stat.isFile()) throw new Error("Evidence inventory contains a nonregular file");
        await canonical(source);
        if (stat.size > limits.fileBytes) throw new Error("Evidence per-file byte limit exceeded");
        payload = await streamFile(source, Math.min(limits.fileBytes, limits.bytes - total));
      }
      total += payload.size;
      if (payload.size > limits.fileBytes || total > limits.bytes) throw new Error("Evidence archive byte limit exceeded");
      if (JSON.stringify(identity(await lstat(source))) !== JSON.stringify(identity(stat))) throw new Error("Evidence source changed while reading");
      entries.push({ path, ...payload, ...(link === undefined ? {} : { link }), identity: identity(stat) });
    }
    checkTime(); return entries;
  };
  const verifyArchive = async () => {
    archiveVerified = false;
    const identities = new Map<string, unknown>();
    await canonical(archivePath);
    const manifestPath = join(archivePath, "manifest.json");
    await canonical(manifestPath);
    const manifestIdentity = identity(await lstat(manifestPath));
    if (manifestBody === undefined || (await readFile(manifestPath, "utf8")) !== manifestBody ||
        JSON.stringify(identity(await lstat(manifestPath))) !== JSON.stringify(manifestIdentity))
      throw new Error("Evidence archive manifest changed after verification");
    identities.set(manifestPath, manifestIdentity);
    for (const entry of verified) {
      checkTime();
      if (entry.link !== undefined) continue;
      const destination = resolve(archivePath, "files", entry.path);
      await canonical(destination);
      const payload = await streamFile(destination);
      if (payload.size !== entry.size || payload.sha256 !== entry.sha256) throw new Error("Evidence archive bytes changed after verification");
      identities.set(destination, payload.identity);
    }
    if (receiptBody !== undefined) {
      await canonical(receiptPath);
      if ((await readFile(receiptPath, "utf8")) !== receiptBody ||
          JSON.stringify(identity(await lstat(receiptPath))) !== JSON.stringify(receiptIdentity)) throw new Error("Evidence receipt changed after verification");
    }
    checkTime(); archiveIdentities = identities; archiveVerified = true;
  };
  const verifySource = async (paths: string[]) => {
    // Finish archive reads before the last full source validation, not after it.
    await verifyArchive();
    archiveVerified = false;
    const current = await inventory(paths);
    if (JSON.stringify(current) !== JSON.stringify(verified)) throw new Error("Evidence source inventory/bytes changed after archive");
    checkTime(); archiveVerified = true;
  };
  const verifyBoundary = async (paths: string[]) => {
    // Bounded metadata/path observations after asynchronous caller/Git checks.
    // No payload hashing here: external writers are not atomically excluded.
    if (!archiveVerified) throw new Error("Evidence archive not verified before final boundary");
    archiveVerified = false;
    checkTime(); await canonical(input.workspace);
    if (JSON.stringify(identity(await lstat(input.workspace))) !== JSON.stringify(sourceIdentity) ||
        JSON.stringify(paths.slice().sort()) !== JSON.stringify(verified.map(e => e.path)))
      throw new Error("Evidence source identity/inventory changed at final boundary");
    for (const entry of verified) {
      checkTime();
      const source = resolve(input.workspace, entry.path);
      await canonical(dirname(source));
      if (JSON.stringify(identity(await lstat(source))) !== JSON.stringify(entry.identity))
        throw new Error("Evidence source identity changed at final boundary");
      if (entry.link === undefined) await canonical(source);
      else {
        if (await readlink(source) !== entry.link) throw new Error("Evidence source link changed at final boundary");
        await canonical(resolve(dirname(source), entry.link));
      }
    }
    for (const [path, expected] of archiveIdentities) {
      checkTime(); await canonical(path);
      if (JSON.stringify(identity(await lstat(path))) !== JSON.stringify(expected))
        throw new Error("Evidence archive identity changed at final boundary");
    }
    await canonical(receiptPath);
    if (receiptBody === undefined || (await readFile(receiptPath, "utf8")) !== receiptBody ||
        JSON.stringify(identity(await lstat(receiptPath))) !== JSON.stringify(receiptIdentity))
      throw new Error("Evidence receipt changed at final boundary");
    checkTime(); archiveVerified = true;
  };
  const archive = async (paths: string[]) => {
    archiveVerified = false;
    verified = await inventory(paths);
    await directory(join(archivePath, "files"));
    for (const entry of verified) {
      checkTime();
      // Internal file links are metadata only, never links in the archive.
      if (entry.link !== undefined) continue;
      const destination = resolve(archivePath, "files", entry.path);
      if (!inside(join(archivePath, "files"), destination)) throw new Error("Unsafe archive destination");
      const parents: string[] = [];
      for (let p = dirname(destination); p !== join(archivePath, "files"); p = dirname(p)) parents.unshift(p);
      for (const p of parents) await directory(p);
      await canonical(dirname(destination));
      const output = await open(destination, "wx");
      try {
        const payload = await streamFile(resolve(input.workspace, entry.path), limits.fileBytes, output, entry.identity);
        if (payload.size !== entry.size || payload.sha256 !== entry.sha256) throw new Error("Evidence source hash changed during copy");
        checkTime(); await output.sync(); checkTime();
      } finally { await output.close(); }
      await canonical(destination);
      const payload = await streamFile(destination);
      if (payload.size !== entry.size || payload.sha256 !== entry.sha256) throw new Error("Evidence archive hash readback mismatch");
    }
    const manifest = JSON.stringify({ schemaVersion: 1, entries: verified, limits }, null, 2) + "\n";
    const manifestPath = join(archivePath, "manifest.json");
    const file = await open(manifestPath, "wx");
    try { await file.writeFile(manifest); await file.sync(); } finally { await file.close(); }
    await canonical(manifestPath);
    if ((await readFile(manifestPath, "utf8")) !== manifest) throw new Error("Evidence manifest readback mismatch");
    manifestHash = hash(manifest);
    manifestBody = manifest;
    await verifySource(paths);
  };
  return { archivePath, receiptPath, record, archive, verifySource, verifyBoundary, checkTime, get archiveVerified() { return archiveVerified; } };
}
