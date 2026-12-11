# Software factory template

A software factory you install into a repository for **Antigravity** (App, CLI,
IDE, Remote Agents) and/or **Claude Code**: `/factory run` builds every open
issue labeled `factory`, on GitHub or Gitea, through intake → spec → build →
gate → review → approve, one pull request per issue.

## How a job runs

```mermaid
flowchart TD
    issue(["Issue labeled factory"]) --> intake["intake"]
    intake -- accepted --> spec["spec-writer"]
    intake -. "question, rejection or split" .-> back(["back on the issue"])
    spec --> build["builder"]
    build --> gate{{"gate"}}
    gate -- fail --> build
    gate -- pass --> review["reviewers"]
    review -- changes --> build
    review -- all pass --> approver["approver"]
    approver -- approve --> merged(["PR merged"])
    approver -- escalate --> human(["needs-human"])
    human -. "your feedback" .-> build
```

| Step            | What it does                                                                                                           |
| --------------- | ---------------------------------------------------------------------------------------------------------------------- |
| **intake**      | Decides whether the issue is worth building and at what scope, and rates its risk. Asks the author when it can't tell. |
| **spec-writer** | Turns the issue into `spec.md` with testable acceptance criteria.                                                      |
| **builder**     | Implements the spec on its own branch and worktree, and opens a draft PR.                                              |
| **gate**        | A script, not an agent: `factory/checks.sh`, protected paths, and the integration tests the branch touched.            |
| **reviewers**   | Code review always; UX, UI and security reviews when the change calls for them. In parallel.                           |
| **approver**    | Merges the PR (after syncing with the base, the gate again and the PR's CI checks), or hands it to a person.           |
| **needs-human** | The PR is ready for review with a comment saying what to decide. Merge it, or tell the factory what to change.         |

- **Agents judge, scripts decide.** Every step that can be checked by a program
  is one: routing, the gate, state changes and the merge are scripts, so an
  agent can't talk its way past a failing check, and a branch can't change the
  checks it is judged by (the gate runs the base checkout's copy).
- **Nothing is reviewed until it passes.** Reviewers only start on a build the
  gate passed.
- **Rounds are bounded.** One build → gate → review pass is a round. After
  `max_rounds` (default 3) the job goes to a person instead of looping.
- **A person is the fallback, never a step.** A job merges with nobody
  involved, or it stops at `needs-human` with the PR ready and a comment saying
  what to decide. A high-risk job always stops there.
- **One session runs every job**, `concurrency` at a time (default 3), each in
  its own git worktree and branch. All state is files in `factory/jobs/`, so
  when the session dies, `/factory run` picks every job back up.

### Optional: Dependabot PRs

Installed with `--dependabot`. The factory only picks up issues, so a workflow
opens one for each Dependabot PR. The job then works inside Dependabot's own
PR rather than opening a second one.

```mermaid
flowchart LR
    pr(["Dependabot PR"]) --> wf{{"workflow"}}
    wf --> issue(["Issue labeled factory"])
    issue --> job["the pipeline above,<br/>in Dependabot's PR"]
    job --> out(["merged if low risk,<br/>else needs-human"])
```

## Install

In the repository you want the factory in, tell Antigravity or Claude Code:

```text
Install the software factory by following /path/to/factory-template/INSTALL.md
```

That document is the whole install; there is nothing to run by hand. The agent
copies the files for the harness(es) you use (Antigravity under `.agents/`,
Claude Code under `.claude/`, or both), fills every `ADAPT:` placeholder (the
project description, security hot spots, design system, users, testing rules,
always-human areas), writes `factory/checks.sh`, sets up the integration tests
and `factory/config.json`, creates the labels, verifies and commits. It asks
which of these you want; each is off unless you say yes:

- **cloud**: run the factory in Antigravity Remote Agents or Claude Code cloud
  sessions (GitHub).
- **dependabot**: have the factory build Dependabot's PRs (GitHub).
- **Copilot review**: Copilot reviews medium- and high-risk PRs, and a
  medium-risk PR merges only on a clean review (GitHub, with Copilot code
  review on the repository).
- **Board**: work in sprint and priority order. On GitHub you give it a
  Projects project and may need to grant `gh` the `project` scope; on Gitea
  it creates priority labels and can create sprint milestones.
- **No inline comments**: the gate fails code that adds them, and a hook
  stops Antigravity and Claude Code writing them in the repository.

It ends by telling you what is left for you to do for each one you chose.

To upgrade an installed factory, say `Upgrade the software factory following
/path/to/factory-template/INSTALL.md`. It replaces the engine (`factory/bin`,
`factory/tests`, the dashboard, the skill, and `.agents/hooks.json`), keeps
what the repo adapted, and asks about features added since the install.

## Platforms

Linux, macOS and Windows. The scripts are Python 3.10+ with only the standard
library; `factory/bin/portable.py` holds what differs between platforms (file
locks, stopping a process tree, finding bash, text encoding). On Windows the
factory needs Git for Windows: `factory/checks.sh` runs in Git Bash.
Integration tests need no shell; their command is set per platform in
`factory/config.json`.

## GitHub or Gitea

A repository uses one of them, set as `forge` in `factory/config.json`.
GitHub is the default and goes through the `gh` CLI. For Gitea (or Forgejo)
set `{"type": "gitea", "url": "https://git.example.com"}` and put an access
token in the `GITEA_TOKEN` environment variable; nothing else is installed.
On Gitea a draft pull request is one whose title starts with `WIP:`, checks
are read from commit statuses, and split issues name their parent in their
text, since Gitea has no sub-issues. Gitea records no reason for closing an
issue, so a closed issue counts as done only with the `factory:completed`
label, which the factory adds when the issue's PR merges. The Dependabot and
cloud sets need GitHub.

`.github/workflows/test.yml` runs the factory's tests on all three.

## Layout

| Path                                       | What                                                                                       |
| ------------------------------------------ | ------------------------------------------------------------------------------------------ |
| `template/.agents/skills/factory/SKILL.md` | The Antigravity orchestrator: the session that runs `/factory`                             |
| `template/.agents/agents/`                 | Antigravity custom subagents: intake, spec-writer, builder, four reviewers, approver       |
| `template/.agents/hooks.json`              | Antigravity `Stop` hook that runs `factory/bin/gate --hook` for the builder                |
| `template/.claude/skills/factory/SKILL.md` | The Claude Code orchestrator: the session that runs `/factory`                             |
| `template/.claude/agents/`                 | Claude Code subagents: intake, spec-writer, builder, four reviewers, approver              |
| `template/factory/bin/job`                 | The only writer of job state; every GitHub or Gitea call; reads Claude & AGY transcripts   |
| `template/factory/bin/gate`                | The deterministic gate: `checks.sh`, protected paths, integration tests, Stop hooks        |
| `template/factory/bin/route`               | Risk and surfaces → reviewers, their models, the builder's model, and Antigravity tiers    |
| `template/factory/bin/store`               | Publishes job state to a branch; serves the local and remote dashboards                    |
| `template/factory/bin/dashboard_api.py`    | Local-only JSON API and CSRF/Origin security layer mounted exclusively by `store local`    |
| `template/factory/bin/dashboard`           | Starts the local or remote dashboard in the background, and stops them                     |
| `template/factory/dashboard.html`          | Dashboard entry page (zero-build HTML shell)                                               |
| `template/factory/dashboard/`              | Dashboard styles and native ES modules (pipeline, backlog & intake, history, inspector, diff viewer) |
| `template/factory/bin/inline-comments`     | Lists inline comments a branch adds; the gate's optional no-comments check                 |
| `template/factory/bin/inline-comments-hook`| Optional Antigravity & Claude Code hook that refuses added inline comments                 |
| `template/factory/bin/portable.py`         | What differs between Linux, macOS and Windows                                              |
| `template/factory/bin/gitea.py`            | Gitea and Forgejo, answered in the shape of GitHub's API                                   |
| `template/factory/checks.sh`               | Placeholder for the repo's checks                                                          |
| `template/factory/config.json`             | Concurrency, rounds, labels, models by risk, Antigravity routing, Copilot, board, prices   |
| `template/factory/tests/`                  | The factory's own tests (stdlib `unittest`)                                                |
| `optional/cloud/`                          | Cloud/remote environments: Antigravity `.agents/environment.json`, Claude setup & `CLOUD.md` |
| `optional/dependabot/`                     | Workflow that opens one `factory` issue per Dependabot PR                                  |

## What's Included

- **Dynamic Antigravity routing.** In `factory/config.json`, the `antigravity`
  section sets `intake`'s default tier (`inherit`, adjustable to `pro`) and
  dynamically routes `spec-writer`, `builder`, `approver`, and every reviewer
  by risk (`low`, `medium`, `high`) and surface (`ui`, `security`) across
  Antigravity's `flash`, `inherit`, and `pro` tiers.
- **Browser verification.** In Antigravity, `builder`, `reviewer-ux`, and
  `reviewer-ui` prefer Antigravity's built-in `browser` subagent when
  available, falling back to `agent-browser` CLI and pre-installed Playwright.
- **Cloud sessions.** Every GitHub call is `gh api` on a REST path, because
  cloud sessions refuse GraphQL. Reviewers and the builder use the
  pre-installed Playwright when `agent-browser` isn't there. The gate starts
  `dockerd` when the session hasn't.
- **State store.** With `FACTORY_STATE_BRANCH` set, each save publishes the
  job's files to a branch, so a factory running in a cloud session can be
  followed from anywhere (`factory/bin/store serve`).
- **Proof in every PR.** The PR description must have a `## Proof` section
  showing the change working: real command output, screenshots or a
  recording. The script refuses a description without one, pushes the linked
  images to a `factory-proof` branch so they show in the PR, and the code
  reviewer and approver check the proof against the diff.
- **No lost work.** Every step can list work it leaves out under
  `## Follow-ups` in its own file. The script files each entry as a new
  `factory` issue before the PR merges, held until the first issue closes.
  Work listed in more than one file under the same title is filed once.
  There is no cap on how many, and a follow-up can have follow-ups.
- **No tool credit.** Commits and PR descriptions never carry a
  `Co-Authored-By:` trailer or a "Generated with" line.
- **Integration gate.** After `checks.sh`, the gate runs the repo's integration
  tests for the integration test files the branch changed (a command per
  platform in `factory/config.json`, no shell script),
  one job at a time across the machine, with a timeout and a retry on Docker
  Hub's pull rate limit.
- **Parallel-job safety.** Per-worktree locks on every gate mode, and a run
  whose output names another job's worktree fails.
- **Dependency update jobs.** A job can work inside Dependabot's own PR; the
  spec-writer reads the release notes and the approver classifies the update
  by risk.
- **Merging.** `job merge` syncs with the base, re-runs the gate, waits for the
  commit's CI checks, and sends conflicts back to the builder. `job update`
  brings a waiting branch up to date; when that sends a job back to build, the
  person it was waiting on is still asked again before it can merge.
- **Risk decides the ending and the models.** Intake's risk is recorded when
  it accepts the issue, so a later edit can't lower it, and an unreadable risk
  counts as high. A high-risk job never merges on its own. The builder runs on
  Sonnet for low risk and Opus otherwise, and the security reviewer on Mythos
  for high risk (`builder_models` and `surface_reviewers` in
  `factory/config.json`). Each round gets a fresh builder, so no agent re-reads
  a long history.
- **Copilot review (optional, GitHub).** With `copilot.enabled`, medium- and
  high-risk PRs get a Copilot review each round that the reviewers verify, a
  medium-risk PR merges only on a clean one, and `job copilot` can send later
  Copilot comments back to the builder (`copilot.fix_rounds`).
- **No inline comments (optional).** With `inline_comments` on, the gate fails
  a branch that adds an inline comment in C#, Terraform, Python, a Dockerfile,
  YAML or shell, and an Antigravity / Claude Code hook stops them being written.
- **Board (optional).** With `board.enabled`, priorities and sprints decide
  what starts next: the current sprint first, then the highest priority, and
  never a deferred one. Intake rates each issue, and `job board` lists, sets
  (including `--priority none` and `--sprint none`) and rolls sprints. On
  GitHub it is a Projects project (priority, iteration and status fields,
  through the REST API, not the GraphQL API that cloud sessions refuse); on
  Gitea, priority labels and milestones.
- **Costs.** `job summary` finds a job's cost in subagent transcripts across
  every Claude Code project folder and Antigravity brain folder, and says
  `unknown` when none is on the machine.
- **Dashboard.** Zero-build web UI (`factory/dashboard.html` and
  `factory/dashboard/`) with a pinned escalation band for jobs needing human
  input, an Active Pipeline view (6-stage funnel filter, Table and adaptive
  Board layouts, search, risk filtering, and concurrency slot gauge), a
  History view with partial-total cost and duration summaries, a slide-over
  job inspector, GitHub and Gitea links, and automatic light/dark themes.
  - **Local interactive mode (`factory/bin/store local` / `factory/bin/dashboard start local`):**
    mounts `factory/bin/dashboard_api.py` on `127.0.0.1` with per-server CSRF
    and same-origin enforcement. Adds a **Backlog & Intake** view (Factory
    Queue in exact pickup order with inline Priority/Sprint editing and Roll
    Ended Sprints when `board.enabled`, `+ New Issue`, and an Other Repo
    Issues tab to pull existing issues into the queue), **Human-in-the-Loop**
    actions in the inspector (`needs-human`: Approve & Merge with commit SHA
    pinning, Send Feedback to Build, Reject; `needs-info`: Post Answer,
    Reject), inline local `proof/` gallery, and an integrated **Diff Viewer**
    (file tree sidebar, Unified/Split toggle, clickable `## Where to look`
    anchors that highlight and scroll to lines, and click-any-line quoting
    into Feedback).
  - **Remote read-only mode (`FACTORY_STATE_BRANCH=... factory/bin/store serve` / `factory/bin/dashboard start remote`):**
    follows the published state branch without mounting any write API; shows
    clean read-only notices linking directly to the PR and its Files tab for
    proof media and diffs.
  - `factory/bin/dashboard start local` (or `start remote`) keeps serving
    after the terminal closes; `stop` ends them all (Linux and macOS).
- **CLI helpers (`factory/bin/job`).** Beyond core pipeline orchestration,
  `factory/bin/job` exposes `approve <job> [--sha <40-hex>] [--json]` (direct
  forge PR merge with optional SHA pin), `diff <job> [--json]` (structured
  worktree or forge PR diff plus `## Where to look` anchors), `queue --json`
  (read-only queue snapshot), `issues --other [--json]` (open non-PR repo
  issues without the queue label), `enqueue <issue> [--json]` (add the queue
  label), and `board set <issue> --priority <p>|none --sprint ...`.
- **Job ids** are the issue number plus a title slug, so they never repeat
  between machines or sessions.
- **Windows.** The scripts run on Linux, macOS and Windows, and the
  integration tests are a command per platform, not a shell script.
- **Gitea.** A repository's issues and pull requests can be on Gitea or
  Forgejo instead of GitHub: set `forge` in `factory/config.json` and
  `GITEA_TOKEN` in the environment. The Dependabot and cloud sets stay
  GitHub only.
- **Tests** for `job`, `board`, `gate`, `route`, `store`, `dashboard`,
  `dashboard_api`, `inline-comments`, `portable` and `gitea`.

## Working on the template

```bash
(cd template && python3 -m unittest discover -s factory/tests)
```

Keep `template/` free of any one project's names and paths: what differs per
project goes behind an `ADAPT:` marker or into `factory/config.json`.
