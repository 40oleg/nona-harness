import assert from "node:assert/strict";
import { test } from "node:test";

process.env.NONA_REPO = "40oleg/ci-label-fixture";
process.env.NONA_WORK_AHEAD = "0";
const { ciLabels } = await import("../src/github.js");
const classify = (body: string, files: string[] = []) => ciLabels({ number: 1, title: "Targeted diagnostic", body, url: "https://example.test/issues/1" }, files);

for (const body of [
  "Required PR labels full-ci and gc-stress must be applied/read back before the relevant push.",
  "Apply required full-ci and gc-stress PR labels before the relevant push",
  "- Required CI labels: full-ci, gc-stress.",
  "Required PR labels: bug, complex, full-ci and gc-stress.",
  "APPLY REQUIRED FULL-CI AND GC-STRESS PR LABELS before pushing.",
  "Use `full-ci` and `gc-stress` for this change.",
  "Apply the full-ci label and the gc-stress label.",
]) {
  test(`explicit CI label requirement: ${body}`, () => {
    assert.deepEqual(classify(body, ["scripts/diagnostic.mjs"]), ["full-ci", "gc-stress"]);
  });
}
for (const body of [
  "The previous run used full-ci and gc-stress.",
  "This note mentions full-ci and gc-stress PR labels.",
  "Optional PR labels: full-ci and gc-stress.",
  "Do not apply required full-ci and gc-stress PR labels.",
  "Example wording: Required PR labels full-ci and gc-stress.",
  "Required PR labels do not include full-ci and gc-stress.",
  "Required PR labels full-ci and gc-stress are optional for this task.",
]) {
  test(`incidental or non-required mentions: ${body}`, () => {
    assert.deepEqual(classify(body, ["scripts/diagnostic.mjs"]), []);
  });
}
test("a declaration requests only the named CI label", () => {
  assert.deepEqual(classify("Required CI labels: full-ci."), ["full-ci"]);
  assert.deepEqual(classify("Apply required gc-stress PR labels."), ["gc-stress"]);
  assert.deepEqual(classify("Required PR labels: full-ci. Notes mention gc-stress."), ["full-ci"]);
  assert.deepEqual(classify("Required PR labels: full-ci-notes and gc-stress-report."), []);
  assert.deepEqual(classify("Required PR labels: bug, complex. Previous runs used full-ci and gc-stress."), []);
});
test("file-based CI requirements retain their existing independent behavior", () => {
  assert.deepEqual(classify("", ["src/backend/arm64/operations.ts"]), ["full-ci"]);
  assert.deepEqual(classify("", ["src/runtime/gc.ts"]), ["gc-stress"]);
  assert.deepEqual(classify("Required PR labels: full-ci.", ["src/runtime/gc.ts"]), ["full-ci", "gc-stress"]);
});
