import assert from "node:assert/strict";
import { mock, test } from "node:test";

process.env.NONA_REPO = "owner/repo";
const rows = [
  { number: 1, kind: "issue", title: "Task", milestone: "v1.0.0", labels: ["blocked"], assignees: [] },
  { number: 2, kind: "pr", title: "PR", milestone: null, labels: [], assignees: ["owner"] },
];
mock.module("../src/sh.ts", { namedExports: {
  sh: async (command: string, args: string[]) => {
    assert.equal(command, "gh");
    assert.deepEqual(args.slice(0, 3), ["api", "--paginate", "repos/owner/repo/issues?state=open&per_page=100"]);
    assert.equal(args[3], "--jq");
    assert.match(args[4], /\.body/);
    return rows.map(row => JSON.stringify({ ...row, body: row.kind === "pr"
      ? "Depends on #1."
      : [
          "Private discussion of #90.", "Depends on #820, #782 and #820. Keep outside the queue until #840.",
          "Related to #84.", "Depends on the contract in #784.", "- Depends on results from #777.",
          "Depends on owner/repo#5.", "Depends on #0.", "~~~", "Depends on #300.", "~~~",
        ].join("\r\n")
    })).join("\n");
  },
} });

test("dashboard inventory reads all open issues and PRs with a paginated REST request", async () => {
  const { dashboardInventory } = await import("../src/github.js");
  assert.deepEqual(await dashboardInventory(), [{ ...rows[0], dependencies: [820, 782, 784, 777] }, rows[1]]);
});
