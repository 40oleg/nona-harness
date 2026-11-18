import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";
import type { Issue } from "../src/github.js";
import type { IssueLog } from "../src/log.js";
import { ordinaryResponse, type OrdinaryFixture } from "./ordinary-api.fixture.js";

Object.assign(process.env, { NONA_REPO: "fixture/dispatch", NONA_PROVIDER: "codex", NONA_CLAIM_LABEL: "blocked",
  NONA_RELEASE_ISSUE_LABELS: '["documentation","complex"]' });
const milestone = { title: "v0.1.0", number: 8 };
const log: IssueLog = { info() {}, warn() {}, error() {} };
let live: Issue & OrdinaryFixture["issue"], f: OrdinaryFixture, dropAssignment: boolean;
mock.module("../src/sh.ts", { namedExports: { sh: async (command: string, args: string[]) => {
  assert.equal(command, "gh");
  if (args[0] === "issue" && args[1] === "view") return JSON.stringify(live);
  if (args[0] === "issue" && args[1] === "edit") {
    if (args.includes("--milestone") && !dropAssignment) live.milestone = { ...milestone };
    if (args.includes("--add-label")) live.labels.push({ name: args[args.indexOf("--add-label") + 1] });
    return "";
  }
  const path = args.find(a => a.startsWith("repos/")) ?? "";
  if (path.includes("/milestones?")) return JSON.stringify([[{ ...milestone, state: "open", open_issues: live.milestone ? 1 : 0, closed_issues: 0 }]]);
  if (path.endsWith("/tags?per_page=100")) return "";
  if (path.includes("/issues?milestone=")) return live.milestone ? JSON.stringify(live) : "";
  const rest = ordinaryResponse(args, f);
  if (rest !== undefined) return rest;
  throw new Error("unexpected request " + args.join(" "));
} } });
let fixture = 0;
let releases: typeof import("../src/release.js");
const { OrdinaryClaim } = await import("../src/ordinary.js");
beforeEach(async () => {
  releases = await import(`../src/release.js?dispatchRepair=${++fixture}`);
  live = { number: 42, title: "Implementation", body: "scope", url: "fixture", state: "OPEN", assignees: [],
    labels: [{ name: "nona-agent" }], milestone: null };
  f = { issue: live, comments: [], events: [] }; dropAssignment = false;
});
for (const kind of ["release", "ordinary"]) {
  test(`${kind} dispatch incorporates verified metadata repairs in the same poll before acquiring an ordinary claim`, async () => {
    if (kind === "release") live.title = "Release v0.1.0";
    else live.labels.push({ name: "bug" });
    const selected = structuredClone(live);
    await releases.ensureMilestone(selected, log);
    assert.equal(await releases.releaseGate(selected, log), true);
    const claim = new OrdinaryClaim(selected, async () => milestone.title);
    const claimed = await claim.acquire(new AbortController().signal);
    assert.equal(selected.milestone?.number, 8);
    assert.deepEqual(claimed.labels!.map(l => l.name), kind === "release"
      ? ["nona-agent", "nona-agent:release", "documentation", "complex", "nona-agent:wip", "blocked"]
      : ["nona-agent", "bug", "nona-agent:wip", "blocked"]);
  });
}
test("release metadata repair does not adopt concurrent scope or review-label edits into its claim", async () => {
  live.title = "Release v0.1.0"; live.milestone = milestone;
  const selected = structuredClone(live);
  live.body = "new owner scope"; live.labels.push({ name: "full-ci" });
  assert.equal(await releases.releaseGate(selected, log), true);
  assert.equal(selected.body, "scope");
  assert.ok(!selected.labels.some(l => l.name === "full-ci"));
  await assert.rejects(new OrdinaryClaim(selected, async () => milestone.title).acquire(new AbortController().signal), /requirements changed/);
  assert.ok(!live.labels.some(l => l.name === "blocked"));
});
test("unverified milestone assignment keeps the selected issue undispatched", async () => {
  const selected = structuredClone(live); dropAssignment = true;
  await assert.rejects(releases.ensureMilestone(selected, log), /milestone/i);
  assert.equal(selected.milestone, null);
});
