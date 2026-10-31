# Strict Release Order Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** Keep issue dispatch, PR maintenance and release preparation on the oldest unfinished milestone until its release is verified.

**Architecture:** Read release evidence through the existing GitHub adapter and share a short, bounded cache between poll operations. Select current milestones from all milestones at the configured enforcement floor, require final milestone closure to advance, and keep CI repair independent of merge permission.

**Tech Stack:** TypeScript, Node's test runner, existing gh CLI adapter.

**Spec:** C:/Users/helgus/Documents/ChatGPT/nona/research/dispatch/STRICT_RELEASE_PLAN.md and the parent task brief for harness issue #41.

## Global Constraints

- Nona enforcement starts at v0.34.0; historical tags below that floor retain compatibility.
- NONA_WORK_AHEAD=0; reject nonzero values.
- Require a published non-draft release, successful release.yml push run on the exact peeled tag commit and all configured uploaded, nonempty asset names.
- No live network/model calls, GitHub mutations, commits, pushes, merges or harness starts during implementation.
- Preserve future PRs; do not activate held Nona #404. Tests stay small and serial.

## Review Focus

- A newer running or failed release attempt must supersede an older successful attempt.
- Annotated tags must resolve to their commit rather than their tag object.
- Metadata errors must not trigger fallback to a future queued issue.
- A closed but incomplete milestone must still hold the gate.
- A fully published release with an open milestone must remain current until finalization.

### Task 1: Strict evidence and version selection

**Files:** src/github.ts, src/release.ts, src/release-status.ts (new), test/release-order.test.ts (new).
**Interfaces:** GitHub reads expose peeled tag SHA, release metadata and release workflow runs; readReleaseStatus(tag, github) returns completion evidence; currentVersion(github) selects the oldest unfinished milestone.

- [x] Write RED tests for missing tag/release, draft release, pending/failed/wrong-SHA workflow, wrong event/ref, missing or zero-sized assets, API errors, annotated tags, closed milestones and full success.
- [x] Run the focused file with node --import tsx --test --test-concurrency=1.
- [x] Implement validated reads, bounded evidence caching and floor-aware current selection.
- [x] Run focused tests and npm run typecheck.

### Task 2: Enforce dispatch, maintenance and finalization

**Files:** src/main.ts, src/release.ts, test/release-order.test.ts.
**Interfaces:** The existing main tick filters the actual queue; maintainPRs permits current-version CI jobs without allowing merges when autoMerge=false; manageReleases finalizes only verified releases.

- [x] Write RED integration tests showing future issue/PR exclusion, current CI repair with auto-merge off, and no milestone closure at tag time.
- [x] Run focused tests and verify the named failures.
- [x] Remove work-ahead dispatch and tag-only completion paths; close a milestone only after publication evidence and closed issues.
- [x] Run the focused suite and typecheck.

### Task 3: Configuration, documentation and verification

**Files:** src/config.ts, repos/40oleg__nona.env, .env.example, README.md, CHANGELOG.md, test/release-order.test.ts.

- [x] Write and run RED config-consumer tests rejecting nonzero/invalid work-ahead and invalid release config.
- [x] Default work-ahead to zero, add floor/workflow/asset templates, configure Nona's eight archives and SHA256SUMS, correct release lifecycle documentation.
- [x] Run npm test serially and npm run typecheck; inspect diff and report any environment failures. No commits: parent owns review and publication.

## Execution record

- Root cause: workAhead defaults to 2, currentVersion skips tags, manageReleases closes at tag creation, and the main loop only maintains PRs with autoMerge enabled.
- Ruling: execute inline without approval/commit/subagent steps because the parent explicitly authorized implementation and reserves publication/review.
- Ruling: keep queue selection in the existing main tick and test the real one-poll harness with mocked external boundaries; a new dispatcher abstraction adds no needed interface. Cost if wrong: later scheduler changes may need a separate extraction.
- Task 1 complete: release evidence and configuration tests were RED before implementation; tag peeling, exact workflow/ref/SHA, assets, unknown metadata, closed milestones and success unlock are covered.
- Task 2 complete: initial release-order run had 25 expected behavior failures. Added RED→GREEN fixes for empty tagged milestones, open blockers after release-PR merge, missing workflow ordering metadata and a stale milestone cache authorizing future PR merges. Real poll integration leaves a free worker slot and still holds future queue work while repairing current CI with auto-merge off.
- Task 3 complete: final `npm test` passed 64/64 with test concurrency 1; `npm run typecheck` and `git diff --check` passed. The sandbox process-tree test stalled and was stopped; ordinary host-permission runs passed. No GitHub/model calls or live harness starts occurred.
- Final review: author self-review completed; independent review and publication belong to the parent. Changes are intentionally uncommitted.
- Parent review follow-up: RED→GREEN cases now cover older workflow IDs rerun after a newer success, successful latest reruns, missing attempt timestamps/counters, zero/skipped/neutral/unknown CI evidence, current-only stale-claim recovery and claimed foreign blockers (including failure-state preservation). Workflow order uses run_started_at, run ID and run_attempt; auto-merge requires at least one successful check and only known successful/neutral/skipped terminal outcomes.
- Parent verified the real v0.33.0 release workflow has event=push, head_branch=v0.33.0 and the peeled tag SHA; the tag-ref predicate matches actual API evidence.
- Follow-up verification: host-permission serial `npm test` passed 78/78 (~3 s); `npm run typecheck` passed after correcting the test fixture's label-array type. No runtime, live-service, Git publication or ignored-env changes were made.
