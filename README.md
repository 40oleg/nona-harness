# nona-harness

Minimal harness that turns GitHub issues into pull requests. It loops forever, picks up free issues, and for each one spawns a Claude agent (via the [Claude Agent SDK](https://docs.claude.com/en/docs/agent-sdk/overview)) in its own git worktree.

```
while true:
    issues = open issues with label "nona", no assignee, not wip/done/failed
    for each issue (up to NONA_MAX_PARALLEL at once):
        label nona:wip  в†’  git worktree on nona/issue-N  в†’  agent solves it
        в†’  commit + push  в†’  gh pr create "Closes #N"  в†’  label nona:done
        (on failure в†’ label nona:failed + comment with reason)
    sleep NONA_POLL_INTERVAL
```

## Requirements

- Node.js в‰Ґ 20, git
- [`gh`](https://cli.github.com) logged in (`gh auth login`) with push + issue/PR rights on the target repo
- `ANTHROPIC_API_KEY` in the environment (or any other auth the Agent SDK supports)

## Install & run

```bash
git clone https://github.com/40oleg/nona-harness.git
cd nona-harness
npm install
```

PowerShell:

```powershell
$env:NONA_REPO = "40oleg/nona"
$env:ANTHROPIC_API_KEY = "sk-ant-..."
npm run once    # one poll, wait for started agents, exit
npm start       # poll forever (Ctrl+C to stop)
```

bash:

```bash
cp .env.example .env   # fill it in; .env is loaded automatically
npm start
```

Then put the `nona` label on an issue. Labels are created automatically on start.

## State on GitHub

| Label         | Meaning                              |
|---------------|--------------------------------------|
| `nona`        | issue is eligible for the harness    |
| `nona:wip`    | an agent is working on it            |
| `nona:done`   | PR opened (link in a comment)        |
| `nona:failed` | agent gave up; reason in a comment   |

To retry an issue, remove `nona:failed`. Assigning someone to an issue takes it out of the queue.

## Config

| Env var              | Default        | |
|----------------------|----------------|-|
| `NONA_REPO`          | вЂ”              | `owner/name`, required |
| `NONA_LABEL`         | `nona`         | trigger label (state labels are `<label>:wip` etc.) |
| `NONA_BASE_BRANCH`   | repo default   | branch PRs target |
| `NONA_POLL_INTERVAL` | `60`           | seconds between polls |
| `NONA_MAX_PARALLEL`  | `2`            | concurrent agents |
| `NONA_MAX_TURNS`     | `80`           | agent turn cap per issue |
| `NONA_MODEL`         | SDK default    | model alias / id |
| `NONA_WORKDIR`       | `.nona`        | clone + worktrees live here |

## Layout

```
src/main.ts     loop, concurrency, per-issue pipeline
src/agent.ts    Agent SDK call + prompt
src/github.ts   gh CLI wrapper: list / claim / label / PR
src/git.ts      shared clone, worktree per issue, commit, push
src/config.ts   env config
```

## вљ пёЏ Safety

Agents run with `permissionMode: "bypassPermissions"` вЂ” they can execute any shell command on the host without asking. Only point the harness at repositories you trust, and only let trusted people apply the `nona` label (issue text goes straight into the prompt). Prefer running it in a container or VM.

## Not yet

Persistent state across restarts (a `nona:wip` issue left by a crash needs the label removed by hand), budget caps, follow-up on PR review comments, sandboxing.
