import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { sh as run } from "../src/sh.js";
import { ordinaryResponse, type OrdinaryFixture } from "./ordinary-api.fixture.js";

test("one offline poll takes an approved issue through real Git, review, repair, CI labels and cleanup", async t => {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "nona-pipeline-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = "owner/fixture", branch = "nona/issue-91";
  const origin = join(root, "origin", repo).replaceAll("\\", "/");
  const repoDir = join(root, "repos", "owner__fixture");
  const clone = join(repoDir, "clone");
  Object.assign(process.env, {
    NONA_REPO: repo, NONA_BASE_BRANCH: "main", NONA_WORKDIR: root, NONA_PROVIDER: "codex",
    NONA_CODEX_BIN: process.execPath, NONA_CODEX_ARGS: JSON.stringify([resolve("test/fixtures/codex-pipeline.mjs")]),
    NONA_MAX_PARALLEL: "1", NONA_PREVENT_SLEEP: "false", NONA_PRIORITY: "normal", NONA_WORK_AHEAD: "0",
    NONA_AUTO_RELEASE: "false", NONA_AUTO_MERGE: "false", NONA_ADOPT_VERSION_ISSUES: "false",
    NONA_LABEL: "nona-agent", NONA_CLAIM_LABEL: "blocked", NONA_TRUSTED_USERS: "owner",
    NONA_APPROVE_COMMAND: "/nona approve", NONA_REVIEW: "complex", NONA_REVIEW_ROUNDS: "2",
    GIT_ALLOW_PROTOCOL: "file", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
  });
  mkdirSync(repoDir, { recursive: true });
  await run("git", ["init", "--bare", "-b", "main", origin], root);
  await run("git", ["clone", origin, clone], root);
  await run("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
    "commit", "--allow-empty", "-m", "initial"], clone);
  await run("git", ["push", "origin", "main"], clone);
  const remote = (...args: string[]) => run("git", args, origin);
  const issue = { number: 91, title: "Add runtime value", body: "Use 2", state: "OPEN", assignees: [],
    author: { login: "external" }, labels: [{ name: "nona-agent" }, { name: "bug" }],
    url: "https://github.com/owner/fixture/issues/91", milestone: { number: 1, title: "v0.1.0" } };
  const fixture: OrdinaryFixture = { issue, events: [],
    comments: [{ id: 1, body: "/nona approve", user: { login: "owner" } }] };
  const pr = { url: "https://github.com/owner/fixture/pull/92", state: "OPEN", isCrossRepository: false,
    headRepository: { nameWithOwner: repo }, headRefName: branch, baseRefName: "main",
    body: "", labels: [] as { name: string }[], isDraft: true, milestone: issue.milestone };
  const events: string[] = [];
  t.mock.module("../src/sh.ts", { namedExports: {
    sh: async (cmd: string, args: string[], cwd?: string) => {
      if (cmd === "git") {
        if (args[0] === "push") {
          assert.match(readFileSync(join(root, "logs", "issue-91.log"), "utf8"), /review 2 .*APPROVED/);
          events.push("push");
        }
        if (args[0] === "worktree" && args[1] === "remove") {
          assert.equal(pr.isDraft, false);
          assert.ok(fixture.comments[1].body.includes('"state":"done"'));
          assert.ok(!issue.labels.some(l => ["blocked", "nona-agent:wip"].includes(l.name)));
        }
        return run(cmd, args, cwd);
      }
      assert.equal(cmd, "gh");
      const rest = ordinaryResponse(args, fixture);
      if (rest !== undefined) return rest;
      const param = (key: string) => args[args.indexOf(key) + 1];
      if (args[0] === "api") {
        if (args.some(a => a.includes("/tags?"))) return "";
        if (args.some(a => a.includes("/milestones?"))) return JSON.stringify([[
          { ...issue.milestone, state: "open", open_issues: 1, closed_issues: 0 }]]);
        if (args.some(a => a.includes("/issues?milestone="))) return JSON.stringify(issue);
        if (args.some(a => a.includes("/comments?"))) return JSON.stringify(fixture.comments[0]);
      }
      switch (args.slice(0, 2).join(" ")) {
        case "auth setup-git": case "label create": return "";
        case "issue list": return JSON.stringify(args.includes("--search") ? [issue] : []);
        case "issue view": return JSON.stringify(issue);
        case "issue comment": fixture.comments.push({ id: 3, body: param("--body"), user: { login: "owner" } }); return "";
        case "pr list": return JSON.stringify(pr.body ? [pr] : []);
        case "pr create":
          assert.equal(param("--head"), branch);
          assert.equal(param("--base"), "main");
          assert.equal(param("--milestone"), issue.milestone.title);
          assert.ok(args.includes("--draft"));
          pr.body = param("--body");
          pr.labels = args.flatMap((a, i) => a === "--label" ? [{ name: args[i + 1] }] : []);
          events.push("draft");
          return pr.url;
        case "pr view": return JSON.stringify({ ...pr, headRefOid: await remote("rev-parse", branch) });
        case "pr ready": pr.isDraft = false; events.push("ready"); return "";
      }
      throw new Error("Unexpected gh call " + args.join(" "));
    },
  } });
  process.argv.push("--once");
  const controller = await import("../src/main.js");
  await controller.finished;
  const log = readFileSync(join(root, "logs", "nona.log"), "utf8");
  assert.match(log, /bye — done=1 failed=0/, log);
  assert.deepEqual(events, ["push", "draft", "push", "ready"]);
  assert.deepEqual(pr.labels.map(l => l.name).sort(), ["bug", "full-ci", "gc-stress"]);
  assert.match(pr.body, /^Closes #91/);
  assert.ok(pr.body.includes("Verified value 2."));
  assert.equal(await remote("rev-list", "--count", "main.." + branch), "3");
  assert.equal(await remote("show", branch + ":src/runtime/value.ts"), "export const value = 2;");
  assert.equal(await remote("diff", branch + "^", branch), "");
  assert.deepEqual(issue.labels.map(l => l.name).sort(), ["bug", "nona-agent", "nona-agent:done"]);
  assert.ok(fixture.comments[1].body.includes(pr.url));
  assert.ok(fixture.comments[1].body.includes('"state":"done"'));
  assert.equal(existsSync(join(repoDir, "worktrees", "issue-91")), false);
});
