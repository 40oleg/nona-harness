import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";

const events: string[] = [];
let existing: string | null;
let ci: string[];
let failure: string;
let labelsAdded: boolean;
let localHead: string;
let pushModes: boolean[];
mock.module("../src/git.ts", { namedExports: {
  changedFiles: async () => { events.push("paths"); if (failure === "paths") throw new Error("paths unavailable"); return ["src/runtime/gc.ts"]; },
  push: async (_ws: any, _guard?: unknown, fastForwardOnly = false) => { pushModes.push(fastForwardOnly); events.push("initial-push"); },
  pushProgress: async () => { events.push("progress-push"); },
} });
mock.module("../src/github.ts", { namedExports: {
  ciLabels: () => { events.push("ci-labels"); return ci; },
  findOpenPR: async () => { events.push("find-pr"); return existing; },
  addPRLabels: async () => { events.push("verify-existing-labels"); if (failure === "labels") throw new Error("labels unavailable"); return { added: labelsAdded, headSha: "a".repeat(40) }; },
  openPR: async () => { events.push("create-and-verify-pr"); if (failure === "metadata") { existing = "https://example.test/pr/1"; throw new Error("metadata unavailable"); } return "https://example.test/pr/1"; },
} });
mock.module("../src/sh.ts", { namedExports: {
  sh: async (command: string, args: string[]) => {
    assert.equal(command, "git");
    assert.ok(!args.includes("--force"));
    if (args[0] === "rev-parse") {
      assert.deepEqual(args, ["rev-parse", "HEAD"]);
      events.push("local-head");
      return localHead;
    } else if (args.includes("commit")) {
      assert.ok(args.includes("--allow-empty"));
      assert.ok(args.includes("user.name=helgus"));
      assert.ok(args.includes("user.email=oleg.merkulov701@gmail.com"));
      events.push("ci-commit");
    } else {
      assert.deepEqual(args, ["push", "origin", "HEAD:refs/heads/nona/issue-1"]);
      events.push("ci-push");
    }
    return "";
  },
} });
const { publishPR, publishProgress, pushWithVerifiedLabels } = await import("../src/publication.js");
const issue = { number: 1, title: "fix", body: "", url: "https://example.test/issue/1" };
const ws = { dir: "/fixture", branch: "nona/issue-1", base: "main", resumed: false };
const publish = () => publishPR(issue, ws, "main", { body: "fix" }, { info: () => {} });
beforeEach(() => { events.length = 0; pushModes = []; existing = null; ci = ["full-ci", "gc-stress"]; failure = ""; labelsAdded = false; localHead = "a".repeat(40); });

test("existing PR receives verified CI labels before its code push", async () => {
  existing = "https://example.test/pr/1";
  localHead = "b".repeat(40);
  assert.equal(await publish(), existing);
  assert.deepEqual(events, ["paths", "ci-labels", "find-pr", "verify-existing-labels", "local-head", "initial-push"]);
});
test("new PR triggers synchronize only after creation and verified metadata", async () => {
  await publish();
  assert.deepEqual(events, ["paths", "ci-labels", "find-pr", "initial-push", "create-and-verify-pr", "ci-commit", "ci-push"]);
});
test("no additional CI labels means no empty CI commit or extra push", async () => {
  ci = [];
  await publish();
  assert.deepEqual(events, ["paths", "ci-labels", "find-pr", "initial-push", "create-and-verify-pr"]);
});
test("failed existing label verification prevents every push", async () => {
  existing = "https://example.test/pr/1";
  failure = "labels";
  await assert.rejects(publish(), /labels unavailable/);
  assert.ok(!events.some((event) => event.includes("push")));
});
test("failed new metadata verification prevents the CI synchronize push", async () => {
  failure = "metadata";
  await assert.rejects(publish(), /metadata unavailable/);
  assert.ok(!events.includes("ci-push"));
  assert.ok(!events.includes("ci-commit"));
});
test("unknown changed paths cannot silently downgrade required CI", async () => {
  failure = "paths";
  await assert.rejects(publish(), /paths unavailable/);
  assert.deepEqual(events, ["paths"]);
});

test("intermediate progress verifies existing PR labels before pushing", async () => {
  existing = "https://example.test/pr/1";
  await publishProgress(issue, ws);
  assert.deepEqual(events, ["paths", "ci-labels", "find-pr", "verify-existing-labels", "progress-push"]);
});
test("intermediate progress does not push when label verification fails", async () => {
  existing = "https://example.test/pr/1";
  failure = "labels";
  await assert.rejects(publishProgress(issue, ws), /labels unavailable/);
  assert.ok(!events.includes("progress-push"));
});
test("an intermediate branch without a PR needs no CI refresh commit", async () => {
  await publishProgress(issue, ws);
  assert.deepEqual(events, ["paths", "ci-labels", "find-pr", "progress-push"]);
});

test("maintenance updates verify labels before a normal code push", async () => {
  existing = "https://example.test/pr/1";
  await pushWithVerifiedLabels(issue, ws);
  assert.deepEqual(events, ["paths", "ci-labels", "find-pr", "verify-existing-labels", "initial-push"]);
  assert.deepEqual(pushModes, [true], "maintenance must never request a force push, even without an optional ownership hook");
});
test("maintenance does not push when required label evidence is missing", async () => {
  existing = "https://example.test/pr/1";
  failure = "labels";
  await assert.rejects(pushWithVerifiedLabels(issue, ws), /labels unavailable/);
  assert.ok(!events.includes("initial-push"));
});

for (const [name, operation] of [
  ["final publication", () => publish()],
  ["intermediate progress", () => publishProgress(issue, ws)],
  ["maintenance", () => pushWithVerifiedLabels(issue, ws)],
] as const) {
  test(`${name} refreshes CI after repairing labels on an unchanged remote head`, async () => {
    existing = "https://example.test/pr/1";
    labelsAdded = true;
    await operation();
    assert.deepEqual(events, ["paths", "ci-labels", "find-pr", "verify-existing-labels", "local-head", "ci-commit", "ci-push"]);
  });
  test(`${name} ${name === "final publication" ? "refreshes final CI" : "avoids redundant CI"} when labels already existed on the same head`, async () => {
    existing = "https://example.test/pr/1";
    await operation();
    assert.equal(events.includes("ci-commit"), name === "final publication");
    assert.equal(events.includes("ci-push"), name === "final publication");
  });
  test(`${name} uses the code push when repaired labels accompany a changed head`, async () => {
    existing = "https://example.test/pr/1";
    labelsAdded = true;
    localHead = "b".repeat(40);
    await operation();
    assert.ok(events.includes("local-head"));
    assert.ok(!events.includes("ci-commit"));
    assert.ok(events.includes(name === "intermediate progress" ? "progress-push" : "initial-push"));
  });
}

test("retry after PR creation metadata failure refreshes an unchanged head with already-visible labels", async () => {
  failure = "metadata";
  await assert.rejects(publish(), /metadata unavailable/);
  assert.equal(existing, "https://example.test/pr/1");
  assert.ok(!events.includes("ci-push"));
  events.length = 0;
  failure = "";
  labelsAdded = false;
  assert.equal(await publish(), existing);
  assert.deepEqual(events, ["paths", "ci-labels", "find-pr", "verify-existing-labels", "local-head", "ci-commit", "ci-push"]);
});

for (const refresh of [false, true]) {
  test(`maintenance ownership loss during CI label preparation blocks ${refresh ? "CI-refresh" : "code"} push`, async () => {
    existing = "https://example.test/pr/1";
    labelsAdded = refresh;
    const guard = async () => {
      assert.ok(events.includes("verify-existing-labels"));
      throw new Error("maintenance ownership lost");
    };
    await assert.rejects(pushWithVerifiedLabels(issue, ws, guard), /ownership lost/);
    assert.ok(!events.some(e => e.endsWith("push")));
    assert.ok(!events.includes("ci-commit"));
  });
}

test("CI-refresh guard also runs after its asynchronous empty commit immediately before push", async () => {
  existing = "https://example.test/pr/1";
  labelsAdded = true;
  let checks = 0;
  await assert.rejects(pushWithVerifiedLabels(issue, ws, async () => {
    checks++;
    if (checks === 2) {
      assert.ok(events.includes("ci-commit"));
      throw new Error("ownership changed during commit");
    }
  }), /ownership changed/);
  assert.equal(checks, 2);
  assert.ok(!events.includes("ci-push"));
});
