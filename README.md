# nona-harness

Harness that turns GitHub issues into pull requests. It loops forever, picks up free issues, plans each one, routes every step to the cheapest model that can do it, reviews complex work with the strongest model, and opens a PR.

```
while true:
    issues = open issues with label "nona-agent", no assignee, not wip/done/failed
    for each issue (up to NONA_MAX_PARALLEL at once):
        prepare worktree on nona/issue-N → acquire and verify the issue claim
        triage (sonnet) ──complex?──► deep plan (opus)
        for each subtask:  trivial → haiku · standard → sonnet · hard → opus   (commit after each)
        if complex:  review (fable, fallback opus) ⇄ fix (opus)   up to NONA_REVIEW_ROUNDS
        publish as draft → verify metadata, head and review → mark approved work ready
        record PR or verified no-change closure → label nona-agent:done
        on failure, preserve work and report the reason through the owned claim
    sleep NONA_POLL_INTERVAL
```

## Model routing

| Role | Model | Why |
|------|-------|-----|
| Triage + plan | sonnet | cheap; classifies and splits the issue (read-only) |
| Deep plan | opus | only when triage says *complex* |
| `trivial` step | haiku | docs, config, renames, adding a small file |
| `standard` step | sonnet | ordinary bug fix / feature in a few files |
| `hard` step | opus | cross-cutting, algorithms, concurrency, unclear root cause |
| Reviewer (complex issues) | **fable → opus** | Fable first; if it is out of limits / unavailable, Opus |
| Fixes requested by review | opus | |

An issue is *complex* if the planner says so or any step is `hard`. The plan is posted as a comment on the issue and included in the PR. When a model fails with `rate_limit` / `model_not_found` / `overloaded`, it is marked unavailable until its limit resets and the next model in the chain is used. Model ids are configurable (`NONA_MODEL_HAIKU`, `NONA_MODEL_SONNET`, `NONA_MODEL_OPUS`, `NONA_MODEL_FABLE`).

Rules live in `src/models.ts` — change the tables there to re-route.

## Billing

`NONA_AUTH=subscription` (default): agents run as `claude -p` with no API key, so the CLI uses your claude.ai login (Pro/Max limits); `ANTHROPIC_API_KEY` is ignored. When a limit is hit, the issue goes back into the queue and no new issues are started until the limit resets.

`NONA_AUTH=auto` spends API credits first:

1. While `ANTHROPIC_API_KEY` is set and has credits, agents run through the Agent SDK and are billed to the API (Console) balance.
2. When the API answers *credit balance is too low*, the harness switches to **subscription** mode: agents run as `claude -p` with no API key, so the CLI uses your claude.ai login (Pro/Max limits). The interrupted issue goes back into the queue.
3. When a subscription limit is hit, the issue goes back into the queue and no new issues are started until the limit resets.

`NONA_AUTH=api` uses only the API key. Subscription mode needs `claude` on PATH and `claude auth login` done once.

## Logs — is it stuck?

- Every agent action is printed live: `23:12:30 [#5] impl 2/3 · Bash: npm test`.
- Every `NONA_HEARTBEAT` seconds (60) a status block:
  ```
  23:14:00 [status] ♥ mode=api running=2/5 done=7 failed=0 spent=$3.10 | last poll: 0 free issue(s), next in 40s
  23:14:00 [status]   #12 impl 2/3 [sonnet] 1m05s in phase, 4m10s total, $0.42 | last: impl 2/3: Edit: src/x.ts (3s ago)
  ```
- If an agent produces no events for `NONA_STALL_WARN` minutes (5) you get a `WARN … may be stuck`; after `NONA_AGENT_TIMEOUT` minutes (45) it is aborted and the issue fails with a reason.
- Everything printed to the console is also written to files: `.nona/logs/nona.log` (all of it, including crashes) and `.nona/logs/issue-N.log` (one issue's full history). Files are UTF-8 with BOM, so Windows PowerShell shows them correctly.
- Follow them live from a second terminal:
  ```
  npm run logs            # nona.log
  npm run logs -- 289     # issue-289.log
  ```

## Nona PR admission

Roll out [Nona PR validation](https://github.com/40oleg/nona/pull/711) before enabling this controller version for Nona. Refresh existing heads on the integrated base. An old run without the final check cannot authorize automatic integration.

For `40oleg/nona` the controller retains intermediate commits locally when a PR already exists. Final publication still verifies the required labels and pushes the reviewed head. A child targeting a parent branch stays outside automatic maintenance. Retarget children before the parent merges and refresh them afterwards. The controller routes stale integration evidence through its guarded branch updater. It requires the final successful `Integrated <base SHA>` check in the current head rollup and rechecks the live base immediately before merge. Missing evidence holds the merge. The repository's PR workflow owns heavy admission and superseded-run cancellation.

For Nona on `main`, only one automatic stale or behind branch refresh is selected
per poll. Untried PRs go first, ordered by PR number. A failed attempt rotates
behind other candidates. After a confirmed update, another refresh waits while
that exact head is validating on the same base, for up to three hours. A failed
check, a changed head or base, or lost eligibility frees the slot. A merge during
the poll discards update plans until the next inventory. This is an in-memory
scheduling preference. A restart clears it. It never grants a claim or merge
permission. New PRs, code fixes, existing CI and other repositories are independent.

## Versions, auto-merge and releases

- **Versions are GitHub milestones** (`v0.13.0`). Every queued issue without one gets the nearest open version whose release has not started yet and that has fewer than `NONA_VERSION_SIZE` (6) issues; if there is none, a new next-minor version is created after the latest tag/version. A "Release X" issue goes to version vX.
- **Versions ship strictly in order.** The *current version* is the lowest unfinished milestone with issues. Only its issues, PR maintenance and release preparation may run. `NONA_WORK_AHEAD=0` is the default and nonzero values stop startup. Already-created future PRs are preserved until their milestone becomes current.
- **Release completion** requires a published non-draft GitHub release, the latest matching tag-push attempt of `NONA_RELEASE_WORKFLOW` completed successfully on the exact peeled tag commit, every configured required asset uploaded with a positive size, all milestone issues closed and the milestone itself closed. Workflow attempts are ordered by their actual start time so rerunning an older run cannot leave a previous success authoritative; missing attempt metadata blocks. A tag, merged release PR, manual workflow dry run or unavailable metadata cannot advance the gate. Evidence reads are shared for at most 15 seconds in a bounded cache. Closed-but-incomplete milestones also block. `NONA_RELEASE_ENFORCEMENT_FLOOR` preserves historical conventions below an explicit version; the committed Nona settings enforce this from `v0.34.0` and require all eight native archives plus `SHA256SUMS`. An explicitly configured floor is the first known release anchor and must be published even if its milestone has no issues. Its milestone and those of enforced tags must remain observable when their turn arrives. The generic fallback `v0.0.0` creates no required milestone.
- **PR maintenance** runs for the current version even with `NONA_AUTO_MERGE=false`: failing CI gets a repair agent (sonnet first, then opus; `NONA_CI_FIX_ATTEMPTS` can cap it), conflicts get resolved, and branches behind the base get updated. Draft PRs are left for a human. **Auto-merge** separately permits merging current non-draft PRs with at least one successful CI check and no pending, failed or unknown outcomes. Skipped/neutral checks may accompany successful checks; absent or entirely skipped/neutral checks always wait for validation.
- **BEHIND updates** use a worker slot and a fresh maintenance claim, with no agent or workspace. The [branch-update REST request](https://docs.github.com/en/rest/pulls/pulls#update-a-pull-request-branch) sends the mandatory expected head; its asynchronous acknowledgement supplies no resulting SHA. The claim serializes heartbeats with reconciliation (at most 30 observations and a 30-second deadline checked between bounded requests). Only a commit whose exact parents are the owned old head and execution-time live base, with matching PR/remote head and unchanged ownership/release/base guards, is adopted. PR base comparison metadata may lag the live base. Proven up-to-date history releases as a no-op. Rejection, transport/pending uncertainty or ownership/base/head changes hold the claim for coordinator review, without retry, agent fallback or historical status cleanup. Successful terminal delivery/read-back precedes removal of only this attempt's own claim. These API guards provide no atomic cross-controller lock; this is a source-path correction, not evidence of an observed foreign branch mutation.
- **Auto-release** (`NONA_AUTO_RELEASE`): when every issue of the current version is closed, the harness opens a "Release vX" issue (label `<label>:release`). An agent prepares its version bump and changelog; after merge the harness pushes `vX` on the merge commit to start publication. The milestone stays current until release evidence is verified; only then is it closed. With auto-release disabled, an owner must finish publication and close the milestone before the next one can start.
- **Lead time** is measured from issue creation to the published release time. On verified publication the harness logs median/max lead time, appends `.nona/leadtime.csv` and posts a table on the release issue. The historical `node scripts/leadtime.mjs [owner/repo] [--issues]` report uses tag dates as its release-time approximation.
- Before auto-merge the harness reads the live PR, its current checks, its source repository and its target branch. An open PR based on the candidate's branch holds the merge until the owner retargets the dependent PR. The merge request pins the source commit and preserves the branch.
- A behind-branch update reads the complete PR file list, including the former paths of renamed files. The required CI labels must be visible on the pinned head before the update can trigger CI.
- Verification tasks close when every successful step ends with its own `NONA_RESULT: no-changes-needed` line, any required review approves, and the clean source still matches the live base. The status comment records the verified commit and GitHub closure time. A no-change release uses that commit. If tagging was interrupted after creating the local annotated tag, a retry can publish it after verifying its target.

## Per-repository settings

`repos/<owner>__<name>.env` in this repo holds settings for one target repo (lowest priority; the environment and `.env` override them), e.g. for a repo whose AGENTS.md says to claim issues with a `blocked` label and to commit as the owner:

```
NONA_CLAIM_LABEL=blocked
NONA_GIT_AUTHOR=helgus <oleg.merkulov701@gmail.com>
```

For `40oleg/nona`, startup requires `NONA_ADOPT_VERSION_ISSUES=false`, as set in `repos/40oleg__nona.env`. The owner applies `nona-agent` to authorize ready tasks; keep umbrellas and tasks waiting on unmerged dependencies out of the queue. Use `blocked` only for an actual worker claim. Before starting or restarting an older installation, update its per-repository settings or put `NONA_ADOPT_VERSION_ISSUES=false` in its existing `.env`. Process environment overrides `.env`, which overrides per-repository settings, so any existing `true` override must also be changed to `false` for Nona. The generic adoption default for other repositories remains `true`.

## Crash recovery

Each worker attempt creates a new status comment with its identity. Heartbeats edit that comment. Before publication and terminal updates the controller checks the comment, issue, milestone and claim label history again. An uncertain change of ownership leaves the worktree and claim for the operator.

Ordinary pushes are fast-forward only. Steps awaiting mandatory review keep their commits in the local worktree. When the reviewer times out, returns an invalid verdict or leaves blocking findings, the final PR stays in draft. Publication verifies the reviewed commit before marking the PR ready. A commit added solely to trigger CI must have the reviewed commit as its only parent and an identical file tree.

After interruption, preserve the path reported in the log. Successful automatic cleanup requires the verified head and a worktree free of uncommitted, untracked and ignored files. Ignored diagnostics and installed dependencies can therefore keep the worktree on disk. The operator can archive the retained files and explicitly resume the task. A planner's request to redo a published branch also requires operator resolution.

On Windows, use the full directory name in `NONA_WORKDIR` for automatic cleanup. A worktree reached through an 8.3 short-path alias is retained for operator verification.

If the adapter cannot confirm that a cancelled process tree exited, the controller reports the PID, preserves the claim and workspace, and stops dispatch. Verify the reported process tree before restarting.

On startup and on every poll the harness reports pre-existing `<label>:wip` claims in the current milestone for **explicit operator ownership verification**. The operator must establish who owns the attempt and resolve it before recovering the claim. This applies even when the heartbeat exceeds `NONA_STALE_AFTER` or the recorded PID matches the current controller. Outstanding claims continue to block release completion.

## Running on your own machine

Agents build and test the target repo locally. A full test suite (e.g. `node --test` over hundreds of files, which by default starts one process per CPU core) can eat all RAM and make the machine unusable. Defaults keep it in check: agents are told to run only relevant tests with at most `NONA_TEST_CONCURRENCY` workers and leave the full suite to CI, the harness and all its children run at below-normal priority, and `NONA_MAX_PARALLEL=1` is a good start on a laptop. Issues left `wip` by a killed harness require explicit operator ownership verification before recovery (see Crash recovery).

## Requirements

### Codex CLI provider

Set `NONA_PROVIDER=codex` to run the same issue/worktree/planning/review/PR pipeline through `codex exec` instead of Claude. It reuses `codex login` authentication; no Claude login, Claude CLI or Anthropic API key is needed for this provider. The default remains `claude` for existing installations.

~~~env
NONA_REPO=40oleg/nona
NONA_PROVIDER=codex
NONA_MAX_PARALLEL=3
NONA_TEST_POLICY=targeted
NONA_TEST_CONCURRENCY=1
NONA_AUTO_MERGE=false
NONA_AUTO_RELEASE=false
NONA_ADOPT_VERSION_ISSUES=false
~~~

Use `NONA_CODEX_BIN` for the executable path. On Windows, point it to the installed native `codex.exe` rather than a PowerShell/`.cmd` shim. Alternatively set the executable to Node and `NONA_CODEX_ARGS` to a JSON array containing the installed `bin/codex.js` path. Arguments and stdin are passed without a shell. `NONA_CODEX_MODEL` supplies an optional common model; otherwise Codex retains its configured default. Existing `NONA_MODEL_HAIKU/SONNET/OPUS/FABLE` overrides still work, but must contain Codex-compatible model IDs with this provider. The tier names are routing roles, not a requirement to use Anthropic models.

Use `NONA_CODEX_CONFIG` for a JSON array of Codex `key=value` overrides; these are passed after `exec`. For example, `["windows.sandbox=mxc","sandbox_workspace_write.network_access=true"]` selects supported MXC isolation on a compatible Windows host and allows network access in the write sandbox for package installation/targeted checks. Managed restrictions still apply. Keep `NONA_CODEX_ARGS` for launcher arguments, such as the Node CLI entry point: Codex 0.162.0 did not apply our pre-`exec` sandbox override when other overrides followed `exec`. No saved user configuration is changed.

The adapter consumes JSONL completion/failure/usage events and the last-message file. Nonzero exit, missing completion, malformed protocol, cancellation and timeout cannot become a successful result. Token usage is retained when reported; dollar cost is logged as unreported, not estimated as zero. `NONA_MAX_TURNS` is a Claude-specific limit: Codex reports CLI turns and is bounded by `NONA_AGENT_TIMEOUT`, without a fabricated equivalent flag.

Read-only planning/review uses the read-only filesystem sandbox; implementation uses workspace-write. Approval prompts are disabled for unattended operation, and nested Codex multi-agent dispatch is disabled to respect the worker limit. Network access and protected Git metadata may be restricted by the Codex sandbox; report those checks as pending and let the parent harness perform Git publication. A read-only filesystem sandbox does not authorize external writes through configured tools; planning/review instructions still prohibit those actions.

Run the small serial suite with `npm test` and `npm run typecheck`. Adapter tests use fake child processes; release-gate integration tests use Node's experimental module mocks at external boundaries and exercise the real poll loop. Tests never contact GitHub or a model service. Abort/timeout tests terminate an owned child process tree and need ordinary host process-control permissions.

- Node.js ≥ 22, git
- [`gh`](https://cli.github.com) logged in (`gh auth login`) with push + issue/PR rights on the target repo
- For the Claude provider: `ANTHROPIC_API_KEY` and/or a logged-in `claude` CLI (see Billing). For Codex: a logged-in `codex` CLI.

## Install & run

```bash
git clone https://github.com/40oleg/nona-harness.git
cd nona-harness
npm install
cp .env.example .env   # fill it in; .env is loaded automatically
npm start              # poll until Ctrl+C; interrupted worktrees are retained
npm run once           # one poll, wait for started agents, exit
```

On Windows, run it in the background with no console window:

```powershell
npm run bg                     # start hidden (npm run bg -- -Parallel 2 to override NONA_MAX_PARALLEL)
npm run bg:status              # running? + last log lines
npm run bg:restart             # e.g. after git pull
npm run bg:stop                # stop the harness and its agents; leftover wip claims require operator verification
npm run logs                   # follow the log
```

The background launcher records the checkout, executable, PID and exact UTC start time in
`.nona/harness-process.json`. Stop and restart verify that identity before terminating the
process tree. For an unverified or legacy record, check the original process on the host.
Logs use `NONA_WORKDIR/logs`, including when `NONA_WORKDIR` comes from `.env`.

An `operator-hold.json` in the checkout's `.nona` directory or configured work directory
holds controller startup. Resolve the recorded conditions before starting again.
The Nona profile accepts one to seven workers and requires serial targeted tests. On Windows,
all workers share logical processors 0 and 1 with BelowNormal priority.

Then put the `nona-agent` label on an issue. Labels are created automatically on start. Variables already set in the environment override `.env`, e.g. in PowerShell: `$env:NONA_LABEL="test"; npm start`.

## State on GitHub

| Label         | Meaning                              |
|---------------|--------------------------------------|
| `nona-agent`        | issue is eligible for the harness    |
| `nona-agent:wip`    | an agent is working on it            |
| `nona-agent:done`   | PR published or verified no-change task closed |
| `nona-agent:failed` | agent gave up; reason in a comment   |

To retry an issue with a retained workspace, first archive or explicitly resume its local work, then clear the failure label. Assigning someone to an issue takes it out of the queue.

### PR maintenance ownership

Conflict and CI repair jobs acquire a fresh claim when a worker actually runs the job,
before preparing its worktree. Maintenance requires a distinct configured
`NONA_CLAIM_LABEL` (for example `blocked`). It adds only that label and creates a new
`nona-maintenance` comment with an attempt nonce, host, PID and start time. Existing
DONE/FAILED labels, unrelated labels and historical comments are preserved. Poll-only
merge/exhaustion reporting does not edit worker status comments.

Ordinary eligibility rejects every blocked/WIP/assigned issue. An executing job can
recognize only its exact new comment, unchanged provenance and verified label-event
history. Acquisition pins the live target branch tip read at job execution, after
validating the PR's target repository and ref independently. The PR base SHA is a
comparison snapshot: it must remain valid metadata, but may be older or refresh
while the live target tip stays unchanged. Fresh checks require that pinned live
tip, the exact expected source head in both PR metadata and the live source ref,
the current release, issue state/assignees and ownership after preparation, around
the agent, and through host commits, publication, terminal delivery/removal and
cleanup. Missing, inconsistent or changed required facts hold the job;
removing/re-adding the label invalidates the attempt even under the same account.
GitHub label APIs do **not** provide an atomic cross-controller lock. These checks
detect observed handoffs and fail closed; they cannot eliminate the gap between a
read and a mutation. Unknown ownership never authorizes a cleanup mutation or retry.

The main heartbeat routes maintenance through its attempt, never the generic cached
status writer. Heartbeats and terminal delivery are serialized and edit only the new
comment ID. Terminal delivery is read back before checking ownership again, removing
only the owned blocked label, and verifying removal. Delivery/removal failure is an
error; uncertain state is left for the coordinator. Publication still prepares and
reads back required PR labels before pushing; ownership is checked again after that
asynchronous preparation and immediately before code/CI-refresh pushes. Maintenance
uses a normal nonforce push and rejects a remote head differing from its captured
expectation. Concurrent divergent work is never force-overwritten.

Unpublished or uncertain work survives a hold, failure, cancellation or failed terminal
delivery, and the log reports the worktree path. Only verified published, unchanged
work can be cleaned normally. Any existing worktree directory, including one left
after controller restart, holds a new attempt before fetch/reset/removal. The
coordinator must explicitly preserve or resume it; the harness does not automatically
discard/reset it. Removal checks the exact intended absolute path and rejects symlink,
junction or redirected ancestors/contents before invoking recursive Git cleanup.

Maintenance regressions use mocked GitHub, Git and agent boundaries with fixture
repository/account identities. Tests must never contact live GitHub or use the owner's
repository or credentials for mutations. Local checks remain small, targeted, below
normal priority and concurrency 1; full Windows/Linux validation runs in hosted CI.

## Config

| Env var                 | Default        | |
|-------------------------|----------------|-|
| `NONA_REPO`             | —              | `owner/name`, required |
| `NONA_LABEL`            | `nona-agent`   | trigger label (state labels are `<label>:wip` etc.) |
| `NONA_BASE_BRANCH`      | repo default   | branch PRs target |
| `NONA_AUTH`             | `subscription` | `auto` \| `api` \| `subscription` |
| `NONA_POLL_INTERVAL`    | `60`           | seconds between polls |
| `NONA_MAX_PARALLEL`     | `1`            | issues worked on at once |
| `NONA_MAX_TURNS`        | `200`          | turn cap per agent run |
| `NONA_STEP_CONTINUATIONS` | `2`          | when a step runs out of turns/time, keep its work and let a new agent continue |
| `NONA_NETWORK_PAUSE`    | `5`            | minutes to pause after GitHub / the API was unreachable (the issue is re-queued, not failed) |
| `NONA_MAX_SUBTASKS`     | `6`            | max steps per issue |
| `NONA_REVIEW`           | `complex`      | `complex` \| `all` \| `none` |
| `NONA_REVIEW_ROUNDS`    | `2`            | review → fix rounds before a draft PR |
| `NONA_AGENT_TIMEOUT`    | `90`           | minutes before one agent run is aborted |
| `NONA_HEARTBEAT`        | `60`           | seconds between status lines |
| `NONA_STALL_WARN`       | `5`            | minutes of silence before a "may be stuck" warning |
| `NONA_RATE_LIMIT_PAUSE` | `30`           | pause (min) after a limit hit when reset time is unknown |
| `NONA_TEST_POLICY`      | `targeted`     | `targeted`: agents run only tests related to the change, CI runs the full suite · `full` |
| `NONA_TEST_CONCURRENCY` | Nona: `1`, otherwise `2` | max parallel test/build workers agents may use |
| `NONA_PRIORITY`         | `below_normal` | OS priority of the harness and everything it spawns: `low` \| `below_normal` \| `normal` |
| `NONA_GH_HEARTBEAT`     | `30`           | minutes between status-comment updates on GitHub |
| `NONA_STALE_AFTER`      | `75`           | legacy setting. Recovery of existing claims requires operator verification |
| `NONA_AUTO_MERGE`       | `true`         | permit current-version merges when CI is green; CI repair/branch maintenance also run when false |
| `NONA_MERGE_METHOD`     | `squash`       | `squash` \| `merge` \| `rebase` (falls back to what the repo allows) |
| `NONA_CI_FIX_ATTEMPTS`  | `0`            | agent attempts to fix failing CI before giving up; `0` = keep fixing until green (sonnet first, then opus) |
| `NONA_NO_CI_WAIT`       | `10`           | legacy name for the grace period after a push while checks may describe the old head; never permits merging without CI |
| `NONA_ADOPT_VERSION_ISSUES` | `true`   | issues of the current version without the harness label (trusted author, nobody on them) get it and are worked on; Nona per-repo default: `false` (see Per-repository settings) |
| `NONA_FOREIGN_STALE_HOURS` | `12`      | deprecated compatibility setting; claimed blockers stay in their milestone regardless of age |
| `NONA_WORK_AHEAD`       | `0`            | strict serial releases; any nonzero or invalid value rejects startup |
| `NONA_RELEASE_ENFORCEMENT_FLOOR` | `v0.0.0` | evidence threshold; when explicitly configured, also the first known release anchor; Nona settings use `v0.34.0` |
| `NONA_RELEASE_WORKFLOW` | `release.yml`  | workflow filename that must succeed on the exact tag commit in a tag-push run |
| `NONA_RELEASE_REQUIRED_ASSETS` | `[]`     | JSON array of exact uploaded asset names, with optional `{tag}` / `{version}` placeholders; Nona settings require nine uploads |
| `NONA_RELEASE_ISSUE_LABELS` | `["documentation"]` | JSON array of required release issue labels; Nona uses `["documentation","complex"]`. Required labels and milestone are read back before release dispatch; changed owner authorization or worker claims hold dispatch. |
| `NONA_VERSION_RETRIES`  | `3`            | a failed issue of the current version is re-queued this many times (continuing its branch) |
| `NONA_VERSION_SIZE`     | `6`            | max issues per version (release issue not counted) |
| `NONA_AUTO_RELEASE`     | `true`         | current issues closed → release PR → tag → verify publication/workflow/assets → close milestone |
| `NONA_CLAIM_LABEL`      | —              | the repo's own "taken" label (e.g. `blocked`), set on claim, respected when picking |
| `NONA_GIT_AUTHOR`       | `nona <…>`     | author/committer of every commit, `Name <email>` |
| `NONA_AGENT_ATTRIBUTION`| `false`        | let agents add Co-Authored-By / session trailers |
| `NONA_MODEL_*`          | aliases        | model id per tier: `HAIKU`, `SONNET`, `OPUS`, `FABLE` |
| `NONA_PREVENT_SLEEP`    | `true`         | Windows: keep the computer from sleeping on idle while the harness runs (lid close / Sleep still work) |
| `NONA_CLAUDE_BIN`       | `claude`       | CLI used in subscription mode |
| `NONA_WORKDIR`          | `.nona`        | `repos/<owner>__<name>/` (clone + worktrees) and `logs/` |

## Layout

```
src/main.ts      loop, concurrency, heartbeat, credits → subscription switch
src/pipeline.ts  plan → implement steps → review/fix; builds the PR body
src/models.ts    routing tables + model availability / fallback
src/agent.ts     one agent run: Agent SDK (api) or `claude -p` (subscription)
src/log.ts       console + file logs, live activity for the heartbeat
src/github.ts    gh CLI wrapper: list / claim / label / PR
src/git.ts       shared clone, worktree per issue, commit, push
src/config.ts    env / .env config
```

## ⚠️ Safety

Agents run with permissions bypassed — they can execute any shell command on the host without asking. Only point the harness at repositories you trust, and only let trusted people apply the `nona-agent` label (issue text goes straight into the prompt). Prefer running it in a container or VM.

## Not yet

Parallel subtasks (steps run sequentially on one branch), budget caps, follow-up on PR review comments, sandboxing.
