import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { budgetReached, createStateStore } from "../src/state.js";

let dir: string;
let file: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "nona-state-"));
  file = join(dir, "sub", "state.json");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("missing file reads as 0", async () => {
  assert.deepEqual(await createStateStore(file).read(), { apiSpentUsd: 0 });
});

test("spend persists across restarts", async () => {
  const store = createStateStore(file);
  assert.equal(await store.addApiSpend(1.5), 1.5);
  assert.equal(await store.addApiSpend(0.25), 1.75);
  // A new process starts with an empty cache: simulate by reading the file directly.
  assert.equal(JSON.parse(await readFile(file, "utf8")).apiSpentUsd, 1.75);
  assert.deepEqual(await createStateStore(file).read(), { apiSpentUsd: 1.75 });
});

test("50 concurrent updates sum exactly", async () => {
  const store = createStateStore(file);
  const totals = await Promise.all(Array.from({ length: 50 }, () => store.addApiSpend(1)));
  assert.equal((await store.read()).apiSpentUsd, 50);
  assert.deepEqual([...totals].sort((a, b) => a - b), Array.from({ length: 50 }, (_, i) => i + 1));
});

test("same path shares one store", () => {
  assert.equal(createStateStore(file), createStateStore(file));
});

test("zero, negative and non-finite amounts are ignored", async () => {
  const store = createStateStore(file);
  await store.addApiSpend(2);
  for (const v of [0, -1, NaN, Infinity, -Infinity]) assert.equal(await store.addApiSpend(v), 2);
  assert.equal((await store.read()).apiSpentUsd, 2);
});

test("corrupt file is treated as 0", async () => {
  const store = createStateStore(join(dir, "state.json"));
  await writeFile(join(dir, "state.json"), "{not json");
  assert.deepEqual(await store.read(), { apiSpentUsd: 0 });
  assert.equal(await store.addApiSpend(3), 3);
});

test("non-numeric value is treated as 0 and unknown fields are kept", async () => {
  const f = join(dir, "state.json");
  await writeFile(f, JSON.stringify({ apiSpentUsd: "lots", other: 42 }));
  const store = createStateStore(f);
  assert.deepEqual(await store.read(), { apiSpentUsd: 0 });
  await store.addApiSpend(1);
  assert.deepEqual(JSON.parse(await readFile(f, "utf8")), { apiSpentUsd: 1, other: 42 });
});

test("no leftover tmp files", async () => {
  const store = createStateStore(file);
  await Promise.all(Array.from({ length: 10 }, () => store.addApiSpend(0.1)));
  assert.deepEqual(await readdir(join(dir, "sub")), ["state.json"]);
});

test("budgetReached", () => {
  assert.equal(budgetReached(100, undefined), false);
  assert.equal(budgetReached(4.99, 5), false);
  assert.equal(budgetReached(5, 5), true);
  assert.equal(budgetReached(6, 5), true);
  assert.equal(budgetReached(0, 0), true);
});
