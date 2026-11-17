// Follow the harness log like `tail -f`.
//   npm run logs          → .nona/logs/nona.log
//   npm run logs -- 289   → .nona/logs/issue-289.log
//   npm run logs -- 289 200  → also print the last 200 lines first (default 40)
import "./environment.mjs";
import { existsSync, openSync, readSync, statSync, readFileSync, closeSync } from "node:fs";
import { join, resolve } from "node:path";

const [issue, backArg] = process.argv.slice(2);
const dir = resolve(process.env.NONA_WORKDIR || ".nona", "logs");
const file = join(dir, issue ? `issue-${issue.replace(/^#/, "")}.log` : "nona.log");
const back = Number(backArg ?? 40);

console.log(`following ${file} (Ctrl+C to stop)\n`);
while (!existsSync(file)) await new Promise((r) => setTimeout(r, 1000));

const strip = (s) => s.replace(/^﻿/, "");
const lines = strip(readFileSync(file, "utf8")).split("\n");
process.stdout.write(lines.slice(-back - 1).join("\n"));

let pos = statSync(file).size;
setInterval(() => {
  const size = statSync(file).size;
  if (size < pos) pos = 0; // file was truncated / recreated
  if (size === pos) return;
  const fd = openSync(file, "r");
  const buf = Buffer.alloc(size - pos);
  readSync(fd, buf, 0, buf.length, pos);
  closeSync(fd);
  pos = size;
  process.stdout.write(strip(buf.toString("utf8")));
}, 500);
