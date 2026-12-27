# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

- Allow up to 20 local workers for Nona under both repository names. Targeted tests still run one at a time.
- Exclude new npm package cache entries under `.npm-cache/_cacache` and Node cache files under `.npm-cache/node-cache` and `.nona-tmp/node-cache` from automatic commits and conflict resolution. Preserve tracked edits and stop for review if a new cache entry is already staged.

- Show open prerequisites declared with `Depends on #…` for issues outside the queue. Link to the corresponding issues and PRs in the dashboard.
- Read CI label requests from affirmative instructions. A warning about whole-suite stress no longer overrides the normal marked test selection. Required file-based checks still apply.
- Keep generated files in both `.npm-cache/node-compile` and `.npm-cache/node-compile-cache` out of automatic commits. Preserve tracked changes and flag any new cache files already staged.
- Allow up to ten local Nona workers with a configurable shared Windows CPU mask, BelowNormal priority and serial targeted tests.

- Pace automatic Nona base refreshes and preserve integration checks under the canonical repository name ([#79](https://github.com/40oleg/nona-harness/issues/79)).
- Coalesce Nona PR updates and verify the current integrated CI result before merging ([#76](https://github.com/40oleg/nona-harness/issues/76)).

### Added

- Serve a read-only loopback dashboard with worker activity, searchable tasks, failed checks and release readiness. Show stale observations explicitly and keep dashboard reads independent of release decisions.
- Support opt-in advance implementation and PR repairs for Nona, prioritizing the current release. Keep merges and releases serial. Hold PRs awaiting hosted evidence for final review.
- Resume explicitly approved clean worktrees at a pinned commit. Preserve ignored evidence after verified publication.
- Give planners, implementers, reviewers and maintenance workers explicit worktree boundaries. Add an offline controller test with a real local Git remote and simulated agent and GitHub responses.
- Optional Codex CLI provider for the existing issue-to-PR pipeline, with saved CLI login, structured completion/error handling, process-tree cancellation and honest usage reporting (#39).
- Lead time tracking: issue opened → released in a tagged version. Recorded on every release (log, `.nona/leadtime.csv`, comment on the release issue); `scripts/leadtime.mjs` reports it for all tagged versions.

### Fixed

- Recognize a recovered Codex connection when the same turn returns a fresh answer, completes and exits successfully. Preserve terminal errors and reject stale output.

- Start eligible work before scanning the rest of the queue. Keep retained maintenance worktrees from consuming worker slots and pause dispatch on transient GitHub errors.
- Validate startup settings and share claim and release requirements across both Nona repository names. Keep status and stop available when startup settings are invalid.
- Recheck external approvals, stop workers on lost ownership and serialize maintenance publication with heartbeats. A repair that cannot trigger CI reports failure.
- Reject incomplete agent responses and partial plans. Preserve unexpected changes from read-only agents and hold incomplete work in draft.
- Verify current CI attempts and the live Nona base before merging. Keep releases on hold while claims or open PRs remain.
- Preserve uncertain worktrees and ignored evidence. Ordinary workers verify attempt ownership through publication and cleanup, use fast-forward pushes and retain previous work on a planner-requested redo.
- Require a successful, valid review verdict and an explicit final no-change result. Verify draft state, metadata and head when publishing a new or existing PR.
- Check stacked PRs and current CI before merging. Apply required CI labels before behind-branch updates, including cross-platform Linux shims and renamed files.
- Read every milestone page and tag verified release commits. Interrupted tag pushes can resume from a matching local annotated tag.
- Enforce Nona resource limits and operator holds on normal startup. Windows background commands verify process identity and use the configured log directory. One-shot runs dispose of their sleep helper, and Claude CLI cancellation stops the owned process tree.

- Acquire an attempt-owned blocked claim before conflict/CI maintenance work, preserve historical statuses, route heartbeats/terminal delivery only to the new comment, and fail closed on changed ownership or release/source-head/target-identity facts. Pin the live target branch tip at acquisition independently of the PR comparison base SHA, which may be older or refresh while that live tip stays stable. Recheck the pin through publication, terminal delivery/removal and cleanup, including after CI-label preparation; use nonforce maintenance pushes, and retain unpublished/uncertain work across errors, cancellation and controller restarts (#63).
- Require complete workflow evidence within the single 100-run page; partial, oversized or unknown run counts hold release completion without extra API crawling (#49).
- Verify an explicitly empty REST open-member response, including pull requests, before release advancement, final milestone closure or tagging. Open, malformed or unavailable membership evidence holds completion without blocking current-version CI repair (#47).
- Require zero open work and known nonnegative milestone counters before release advancement, final milestone closure or tagging, even when every returned issue is closed; current-version CI repair remains available while completion is held (#45).
- Fail closed when a requested milestone disappears from metadata or an empty member response contradicts populated/unknown counters. Enforced tags and an explicitly configured release floor retain their place even when the initial milestone list omits them; incomplete evidence can no longer skip, prepare or finalize a release (#43).
- Enforce serial release completion for issue dispatch, PR maintenance and release preparation (#41). Nonzero `NONA_WORK_AHEAD` overrides now reject startup. Tags alone cannot unlock a later milestone: require a published non-draft release, successful configured workflow on the exact peeled tag commit, all required nonempty uploaded assets and final milestone closure. Closed-but-incomplete milestones remain current; Nona enforcement starts at v0.34.0 with all eight native archives and SHA256SUMS required.
- Repair current-version CI and branch conflicts independently of auto-merge permission. Preserve future and historical PRs while release evidence is missing, and keep milestones open after tagging until publication is verified. Record lead time using publication time when finalizing a verified release.
- Order workflow evidence by rerun attempt start time, require positive successful CI evidence before auto-merging any PR, restrict stale-claim recovery to the current milestone and preserve other workers' claimed blockers instead of moving or retrying them.

## v0.1.0 - 2026-10-15

### Added

- Harness loop that polls GitHub issues labelled `nona-agent`, claims them, and works each one on its own branch `nona/issue-N` in a git worktree, then opens a PR that closes the issue.
- Planning and model routing: triage and plan with sonnet, deep plan with opus for complex issues, and each step routed to haiku, sonnet or opus by difficulty. Complex issues are reviewed by fable (falling back to opus) with fix rounds.
- Billing modes: API credits first (Agent SDK), then automatic switch to the claude.ai subscription through `claude -p`; `NONA_AUTH` forces one mode.
- Live logs and heartbeat: per-action activity lines, periodic status blocks, stall warnings and agent timeouts; console and file logs (`.nona/logs/`), with `npm run logs` to follow them.
- Crash recovery: a status comment on each issue refreshed on GitHub, progress pushed after every step, and abandoned issues resumed (continue) or restarted (redo) on the next run.
- Versions as GitHub milestones: issues join the nearest open version, or a new next-minor version is created.
- Auto-merge of own PRs when CI is green, with agents fixing failing CI and merge conflicts.
- Auto-release: when every issue of a version is closed, a release issue is opened, the release PR is prepared and merged, the merge commit is tagged `vX` (starting the tag-triggered release workflow), and the milestone is closed.
- Verification tasks that need no code change close the issue with the agents' report.
- Per-repository settings in `repos/<owner>__<name>.env` (claim label, commit author, agent attribution).
- Per-repo clones with an origin check; default trigger label `nona-agent`.
- Automatic loading of `.env`.
- Host kept responsive: agents run only targeted tests by default, test and build parallelism is limited (`NONA_TEST_CONCURRENCY`), the number of issues worked at once is limited (`NONA_MAX_PARALLEL`), and the harness runs at below-normal priority.
