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
  "Put applicable `full-ci` and `gc-stress` labels on the PR before its CI-triggering push.",
  "The PR requires `full-ci` and `gc-stress`.",
  "CI labels: `full-ci`, `gc-stress`.",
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
  "A blanket gc-stress label on this test-selection-only PR would mask the original routing defect.",
  "The previous run used `gc-stress` and `full-ci`.",
  "Do not add the `gc-stress` label.",
  "Validate without the gc-stress label.",
  "Use `gc-stress.json` to select the small subset.",
  "Use full-ci/report in the example.",
  "Optional PR labels: `gc-stress`, `full-ci`.",
]) {
  test(`incidental or non-required mentions: ${body}`, () => {
    assert.deepEqual(classify(body, ["scripts/diagnostic.mjs"]), []);
  });
}
test("a declaration requests only the named CI label", () => {
  assert.deepEqual(classify("Use `full-ci` without the gc-stress label."), ["full-ci"]);
  assert.deepEqual(classify("Do not use `full-ci`. Add the `gc-stress` label."), ["gc-stress"]);
  assert.deepEqual(classify("Required PR labels: `bug`, `full-ci` and `gc-stress`."), ["full-ci", "gc-stress"]);
  assert.deepEqual(classify("The `gc-stress` label is required."), ["gc-stress"]);
  assert.deepEqual(classify("No `gc-stress` label.", ["src/lib/runtime/gc.js"]), ["full-ci", "gc-stress"]);
  assert.deepEqual(classify("Required CI labels: full-ci."), ["full-ci"]);
  assert.deepEqual(classify("Apply required gc-stress PR labels."), ["gc-stress"]);
  assert.deepEqual(classify("Required PR labels: full-ci. Notes mention gc-stress."), ["full-ci"]);
  assert.deepEqual(classify("Required PR labels: full-ci-notes and gc-stress-report."), []);
  assert.deepEqual(classify("Required PR labels: bug, complex. Previous runs used full-ci and gc-stress."), []);
});
test("backend and shared runtime paths independently require their CI labels", () => {
  assert.deepEqual(classify("", ["src/backend/arm64/operations.ts"]), ["full-ci"]);
  assert.deepEqual(classify("", ["src/runtime/gc.ts"]), ["full-ci", "gc-stress"]);
  assert.deepEqual(classify("Required PR labels: full-ci.", ["src/runtime/gc.ts"]), ["full-ci", "gc-stress"]);
});
test("required CI labels assigned directly to the issue carry over without prose", () => {
  const labels = [{ name: "bug" }, { name: "full-ci" }, { name: "gc-stress" }];
  assert.deepEqual(ciLabels({ number: 1, title: "Fix", body: "", url: "", labels }, []), ["full-ci", "gc-stress"]);
});

for (const body of [
  "",
  "Public Nona PR #639 changed src/lib/runtime/process.js but was created with only bug and complex; full-ci and gc-stress were absent until the coordinator repaired and read back the metadata.",
  "Do not apply required full-ci and gc-stress PR labels.",
]) {
  test(`shared process prelude requires both CI labels independently of prose: ${body}`, () => {
    assert.deepEqual(classify(body, ["src/lib/runtime/process.js"]), ["full-ci", "gc-stress"]);
  });
}

for (const path of ["src/lib/modules/assert.js", "src/runtime/value.ts", "src/runtime/abi.ts"]) {
  test(`shared emitted runtime requires both CI labels: ${path}`, () => {
    assert.deepEqual(classify("", [path]), ["full-ci", "gc-stress"]);
  });
}

for (const path of [
  "src/lib/runtime.js",
  "src/lib/runtime-extra/process.js",
  "src/lib/module/assert.js",
  "src/lib/modules-extra/assert.js",
  "src/runtime.ts",
  "src/runtime-extra/value.ts",
  "src/compiler/value.ts",
  "src/lib/helpers.js",
  "docs/src/lib/runtime/process.js",
  "docs/src/lib/modules/assert.js",
  "docs/src/runtime/gc.ts",
  "test/src/lib/runtime/process.js",
  "tests/src/lib/modules/assert.js",
  "tests/src/runtime/gc.ts",
  "README.md",
]) {
  test(`non-runtime or lookalike path does not require CI labels: ${path}`, () => {
    assert.deepEqual(classify("", [path]), []);
  });
}

for (const path of ["src/lib/runtime/process.js", "src/lib/modules/assert.js", "src/runtime/value.ts"]) {
  test(`one shared runtime path among mixed changes requires both labels once: ${path}`, () => {
    assert.deepEqual(classify("", ["README.md", "src/backend/arm64/operations.ts", path, "test/diagnostic.test.ts", path]),
      ["full-ci", "gc-stress"]);
  });
}

for (const path of [
  "src/backend/bsd/operations.ts",
  "src/backend/darwin/operations.ts",
  "src/backend/macho/operations.ts",
  "src/backend/linux/shims.ts",
  "src/loader.ts",
  "scripts/bootstrap-selfhost.mjs",
  "scripts/verify-selfhost.mjs",
  "scripts/native-cli-smoke.mjs",
  "scripts/package-native-cli.mjs",
  "tests/selfhost-smoke.ts",
  ".github/workflows/self-hosting.yml",
  ".github/workflows/native-platforms.yml",
  ".github/workflows/release.yml",
  "package.json",
  "package-lock.json",
]) {
  test(`existing platform, loader, selfhost and packaging requirement stays full-ci only: ${path}`, () => {
    assert.deepEqual(classify("", [path]), ["full-ci"]);
  });
}
