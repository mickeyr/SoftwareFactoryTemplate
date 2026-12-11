# Install the software factory

You are a coding agent installing this factory into the user's project. Copy
what's generic, adapt what's repo-specific, verify it, and report. Work in the
project's root. Nothing here is for the user to run: you do every step, with
whatever file and shell tools you have on this machine (Linux, macOS or
Windows), and ask the user only where a step says to.

`<template>` below is where this file is: a folder on this machine, or the URL
you were given, in which case fetch each file from the same base. Don't clone
the template into the project.

## 0. Check the project

Stop and tell the user if any of these fail:

- It's a git repo whose `origin` is on GitHub or on a Gitea (Forgejo works the
  same way). The factory works with one of them per repository: ask the user
  which when the remote's address doesn't settle it.
  - **GitHub**: `gh auth status` shows a user who can push to it and manage
    its labels.
  - **Gitea**: the environment variable `GITEA_TOKEN` holds an access token of
    a user who can push to it, with read and write on issues and on the
    repository and read on the user. The user creates it in Gitea under
    Settings → Applications and sets it in the shell or environment that starts
    Antigravity or Claude Code;
    never write it into a file in the repository. Check it with
    `curl -fsS -H "Authorization: token $GITEA_TOKEN" <url>/api/v1/user`,
    where `<url>` is the address people open in a browser.
- Its default branch exists on `origin` (`git ls-remote --symref origin HEAD`).
- Check the agent runtime(s) being installed:
  - **Antigravity**: Antigravity App, Antigravity IDE, or Antigravity CLI (`agy --version`).
  - **Claude Code**: `claude --version` is 2.1.257 or later.
- `python3 --version` is 3.10 or later. The scripts use only the standard
  library.
- On Windows: Git for Windows is installed (`bash --version` answers), and
  `python3` runs there. `factory/checks.sh` runs in Git Bash, and the scripts
  run through `python3`. A python.org install has only `python.exe`: have the
  user install Python from the Microsoft Store, or copy `python.exe` to
  `python3.exe` beside it.

## 1. Ask, then copy

Ask the user, in one message, about each of these they haven't already
answered. Each optional feature is off unless they say yes; say so, so "no
answer" is a choice.

- **Runtime(s)**: **Antigravity** (`.agents/`), **Claude Code** (`.claude/`),
  or **both**. If only one is obvious from how they're running this install and
  they didn't ask for both, install that one (or both if the team uses both).
- **cloud** (a set of files): they want to run the factory in Antigravity
  Remote Agents or Claude Code cloud sessions. GitHub only.
- **dependabot** (a set of files): the repo uses Dependabot and they want its
  PRs built by the factory. GitHub only.
- **Copilot review**: GitHub Copilot reviews the PR of every medium- and
  high-risk job, the reviewers check what it finds, and a medium-risk job
  merges only after a clean Copilot review. GitHub only, and the repository
  needs Copilot code review. Also ask how many times, if any, a later Copilot
  review may send a job waiting on them back to the builder (default 0).
- **Board**: priorities and sprints decide what the factory starts next. On
  GitHub, ask for the address of the Projects project to use (it needs a
  single-select priority field and an iteration field for sprints; a status
  field is optional). On Gitea, priorities become labels and sprints
  milestones. Ask which priorities they use, highest first (default `P0`,
  `P1`, `P2`), and which of them, if any, the factory should never start.
- **No inline comments**: the factory's code carries no inline comments, the
  gate fails a branch that adds one in C#, Terraform, Python, a Dockerfile,
  YAML or shell, and a hook stops Antigravity / Claude Code writing them.

On Gitea, skip cloud, dependabot and Copilot without asking. Step 2 sets up
each feature they chose.

Copy each file below to the same path under the project root, unchanged,
creating folders as needed. The source path is the set's folder plus the
path: `<template>/template/factory/bin/job` goes to `factory/bin/job`.

Before copying anything, check every destination. If one exists (other than
`.agents/hooks.json` or `.claude/settings.json`), copy nothing, show the user
the clashes and ask.

From `<template>/template/` (always — the shared factory engine):

```
factory/config.json
factory/checks.sh
factory/dashboard.html
factory/dashboard/styles.css
factory/dashboard/api.js
factory/dashboard/state.js
factory/dashboard/markdown.js
factory/dashboard/pipeline.js
factory/dashboard/backlog.js
factory/dashboard/inspector.js
factory/dashboard/diff.js
factory/dashboard/app.js
factory/bin/job
factory/bin/gate
factory/bin/route
factory/bin/store
factory/bin/dashboard_api.py
factory/bin/dashboard
factory/bin/inline-comments
factory/bin/inline-comments-hook
factory/bin/portable.py
factory/bin/gitea.py
factory/tests/test_job.py
factory/tests/test_gate.py
factory/tests/test_route.py
factory/tests/test_board.py
factory/tests/test_store.py
factory/tests/test_dashboard.py
factory/tests/test_dashboard_api.py
factory/tests/test_inline_comments.py
factory/tests/test_inline_comments_hook.py
factory/tests/test_portable.py
factory/tests/test_gitea.py
```

From `<template>/template/` (Antigravity):

```
.agents/hooks.json
.agents/skills/factory/SKILL.md
.agents/agents/intake.md
.agents/agents/spec-writer.md
.agents/agents/builder.md
.agents/agents/reviewer-code.md
.agents/agents/reviewer-security.md
.agents/agents/reviewer-ux.md
.agents/agents/reviewer-ui.md
.agents/agents/approver.md
```

When the project already has an `.agents/hooks.json`, don't replace it: merge
the template's `"factory-builder-gate"` entry into its top-level object.

From `<template>/template/` (Claude Code):

```
.claude/skills/factory/SKILL.md
.claude/agents/intake.md
.claude/agents/spec-writer.md
.claude/agents/builder.md
.claude/agents/reviewer-code.md
.claude/agents/reviewer-security.md
.claude/agents/reviewer-ux.md
.claude/agents/reviewer-ui.md
.claude/agents/approver.md
```

From `<template>/optional/cloud/` (cloud only):

```
factory/CLOUD.md
```

Plus, for Antigravity:

```
.agents/environment.json
```

And for Claude Code:

```
scripts/cloud/setup.sh
scripts/cloud/session-start.sh
.claude/settings.json
```

When the project already has a `.claude/settings.json`, don't replace it:
add the template's `SessionStart` hook entry to its `hooks`.

From `<template>/optional/dependabot/` (dependabot only):

```
.github/workflows/dependabot-tracking-issue.yml
.github/scripts/dependabot-issue-text.py
```

Copy bytes, not retyped text: `factory/bin/job` is over 3,200 lines and one changed
character breaks it. Keep line endings as LF, on Windows too (the scripts
start with `#!` lines, which a CRLF ending breaks). When the project has no
`.gitattributes` rule that already keeps them LF, add one:

```gitattributes
/factory/** text eol=lf
/scripts/cloud/** text eol=lf
```

**Executable bit.** These run as commands: `factory/bin/job`,
`factory/bin/gate`, `factory/bin/route`, `factory/bin/store`,
`factory/bin/dashboard`, `factory/bin/inline-comments`,
`factory/bin/inline-comments-hook`, `factory/checks.sh`, and with cloud `scripts/cloud/setup.sh` and
`scripts/cloud/session-start.sh`. Mark them in git, which works on every
platform and is what a later checkout on Linux or macOS gets:

```
git add <the files above>
git update-index --chmod=+x <the files above>
```

On Linux and macOS also `chmod +x` them in the working tree.

**`.gitignore`.** Add these two lines if they aren't there (create the file if
there is none):

```gitignore
/factory/jobs/
/.worktrees/
```

`factory/jobs/` is runtime state and `.worktrees/` holds each job's checkout;
neither belongs in the repo. Everything you copied does. Then run
`git check-ignore factory/bin/job`: if it prints the path, the project ignores
`bin/` folders (many .NET and Java ones do), so also add `!/factory/bin/`.

## 2. Adapt

Every placeholder is marked `ADAPT:`. List them:

```bash
grep -rn 'ADAPT:' .agents .claude factory scripts .github 2>/dev/null
```

Replace each with what it asks for, from the project's code, `AGENTS.md`,
`GEMINI.md` or `CLAUDE.md`, and CI config, then delete the marker. Keep the
agents' structure, file names, first-line formats and one-line replies as they
are. If both `.agents/` and `.claude/` are installed, apply the same project
adaptations to both copies. Name real paths; don't invent areas the project
doesn't have. Where a marker's subject doesn't exist in the project (no pages,
say), say so in one sentence instead of leaving the placeholder.

- `intake.md`: what the project is and where its UI lives.
- `reviewer-security.md`: the project's hot spots.
- `reviewer-ui.md`: where the design tokens, theme and shared components live.
- `reviewer-ux.md`: the kinds of users the project has.
- `spec-writer.md`: the project's testing rules.
- `approver.md`: what a human must always see.

**`factory/checks.sh`.** Replace the placeholder with the project's real
checks: install dependencies if a fresh worktree needs them, then lint,
typecheck, tests and build, whichever the project has. Mirror the CI workflow
that gates pull requests. The script runs with a job's worktree as its working
directory. It must be non-interactive, must not rewrite files (no `--fix`, no
`--update-snapshots`), and must exit non-zero on any failure. Keep
`set -euo pipefail`. On Windows it runs in Git Bash, so use commands that
exist there. Several jobs run it at once, so turn off any build daemon
or shared compiler server in it (for .NET: `export MSBUILDDISABLENODEREUSE=1
DOTNET_CLI_USE_MSBUILD_SERVER=0 UseSharedCompilation=false`; for Gradle:
`--no-daemon`).

**Integration tests** (`integration` in `factory/config.json`). These are the
tests too slow or too heavy for `checks.sh`: they need Docker, a database, a
browser or a real service. After `checks.sh` passes, the gate runs them only
for the integration test files the branch added or changed, one job at a time
across the machine. Work out whether the project has such tests (a separate
test project, folder, marker or CI workflow) and set:

- `paths`: fnmatch patterns for the integration test files
  (`tests/integration/*`; `*` also matches `/`). A branch that changes no
  matching file runs no integration tests.
- `command`: the command as a list of arguments. It runs without a shell, in
  the job's worktree, on whatever machine the factory runs on, so it must not
  rely on shell syntax (`&&`, pipes, globs, `VAR=x cmd`). An argument that is
  exactly `{files}` is replaced by the matching files; leave it out and the
  command runs as written whenever a matching file changed. Use one list when
  the same command works on Linux, macOS and Windows:

  ```json
  "command": ["pytest", "{files}"]
  ```

  and one list per platform when it doesn't (`linux`, `macos`, `windows`, and
  `default` for any not named):

  ```json
  "command": {
    "windows": ["pwsh", "-File", "scripts/integration.ps1", "{files}"],
    "default": ["bash", "scripts/integration.sh", "{files}"]
  }
  ```

  Prefer the test runner itself (`pytest`, `dotnet test`, `go test`,
  `npm run test:integration --`) over a wrapper script: it is the same on
  every platform. When the runner selects tests by name rather than by file,
  write a small script in a language the project already uses on every
  platform (Python, Node) that maps the files to names, and add that script to
  `protected_paths`, so a branch can't change the command it is judged by.
- `docker`: `true` when the tests need Docker. The gate then checks
  `docker info` first, and starts `dockerd` itself in a cloud session.
- `timeout_seconds`: the limit for one run (default 1200).

When the project has no such tests, leave `paths` and `command` empty and say
so in the hand-over. Don't invent a test suite.

Try it before you rely on it: run the command by hand from the project root
with one real integration test file in place of `{files}`, on this machine.
You can only verify the platform you are on; write the others from the
project's CI config or docs and say they are unverified.

**`factory/config.json`.**

- `base_branch`: the default branch.
- `forge`: `{"type": "github"}`, or for Gitea
  `{"type": "gitea", "url": "<the address people open in a browser>"}`, such
  as `https://git.example.com`. The token never goes here.
- `merge_method`: `merge`, `squash` or `rebase`, one the repo allows (GitHub:
  `gh api repos/<owner>/<repo> --jq '{allow_merge_commit, allow_squash_merge, allow_rebase_merge}'`;
  Gitea: the repository's settings page, under pull requests).
- `protected_paths`: keep the factory entries and don't add the project's
  tests. Features legitimately change existing tests, and a protected test
  blocks the job with no way through. The code reviewer catches weakened or
  special-cased tests instead. Add a path only when no job should ever change
  it. They are fnmatch patterns, so `*` also matches `/`.
- `ports`: move `base` if the project already uses ports 5100–5199.
- Leave `concurrency`, `max_rounds`, `routing`, `surface_reviewers`,
  `builder_models`, `antigravity` and `prices_usd_per_mtok` as they are unless
  the user asks. For Claude Code, `routing` picks the code reviewer's model by
  risk, `builder_models` the builder's, and a `surface_reviewers` entry is
  either `{reviewer: model}` for every risk or `{risk: {reviewer: model}}`, as
  the security reviewer's is. Under `antigravity`, `intake` defaults to
  `inherit` (set to `pro` if you run the orchestrator on a lighter model) and
  `routing` / `surface_reviewers` dynamically assign `flash`, `inherit`, or
  `pro` per role and risk level.
- `copilot`, `board` and `inline_comments`: set as below for each feature
  the user chose in step 1, and leave the rest off.

**Copilot review** (when chosen). Set `copilot.enabled` to `true` and
`copilot.fix_rounds` to their answer. Leave `risks` (`medium`, `high`),
`review_timeout_minutes` (30) and `effort` as they are unless they asked.
Nothing here can confirm the repository has Copilot code review: tell the user
in the hand-over to check that it is on for the repository (its settings, or
the organization's Copilot policy), or every medium-risk job will wait on a
review that never comes and then go to them.

**Board** (when chosen). Set `board.enabled` to `true`, `board.priorities` to
their priorities, highest first, and `board.deferred` to the ones never to
start (`[]` for none).

- On GitHub, set `board.github_project` to the project's address
  (`https://github.com/orgs/<org>/projects/<n>` or
  `https://github.com/users/<user>/projects/<n>`). The factory reads and
  writes it through GitHub's REST API for projects, which needs `gh`'s token
  to have the `project` scope. Check it, and read the fields:

  ```bash
  gh api <orgs|users>/<owner>/projectsV2/<n>/fields --jq '.[] | {name, data_type, options: [.options[]?.name.raw]}'
  ```

  When that refuses for lack of scope, ask the user to run
  `gh auth refresh -h github.com -s project` themselves (it opens a browser),
  then check again. Set `board.fields.priority` to the single-select field
  whose options include every priority, `board.fields.sprint` to the
  iteration field, and `board.fields.status` to the single-select status
  field (or `""` for none), with `board.in_progress` set to its option for
  work under way. When a field or an option is missing, show the user what the
  project has and ask whether to add it on the project or change the
  priorities; don't change the project unasked.
- On Gitea, keep `board.label_prefix` (`priority:`) unless the repository
  already uses another, and create one label per priority (see **Labels**).
  A sprint is a milestone with a due date: list the open ones with
  `curl -fsS -H "Authorization: token $GITEA_TOKEN" "<url>/api/v1/repos/<owner>/<repo>/milestones?state=open"`.
  When there is none whose due date is today or later, ask the user how long a
  sprint is and when the current one ends, and offer to create the milestones
  (`POST .../milestones` with `{"title": "<name>", "due_on": "<date>T23:59:59Z"}`);
  without one the factory ranks by priority alone.

**No inline comments** (when chosen). Set `inline_comments` to `true`.
Register `factory/bin/inline-comments-hook` for whichever runtime(s) are
installed (keeping every existing hook):

- For **Antigravity**, add a `"factory-inline-comments"` entry to
  `.agents/hooks.json`:

  ```json
  "factory-inline-comments": {
    "PostToolUse": [{"matcher": "edit_file|write_file", "hooks": [{"type": "command", "command": "python3 ../factory/bin/inline-comments-hook"}]}],
    "PreToolUse": [{"matcher": "run_command", "hooks": [{"type": "command", "command": "python3 ../factory/bin/inline-comments-hook"}]}],
    "Stop": [{"type": "command", "command": "python3 ../factory/bin/inline-comments-hook"}]
  }
  ```

- For **Claude Code**, merge into `.claude/settings.json`'s `hooks` (creating
  the file if there is none, keeping any `SessionStart` hook):

  ```json
  "hooks": {
    "PostToolUse": [{"matcher": "Edit|Write|MultiEdit", "hooks": [{"type": "command", "command": "python3 \"$CLAUDE_PROJECT_DIR\"/factory/bin/inline-comments-hook"}]}],
    "PreToolUse": [{"matcher": "Bash", "hooks": [{"type": "command", "command": "python3 \"$CLAUDE_PROJECT_DIR\"/factory/bin/inline-comments-hook"}]}],
    "Stop": [{"hooks": [{"type": "command", "command": "python3 \"$CLAUDE_PROJECT_DIR\"/factory/bin/inline-comments-hook"}]}],
    "SubagentStop": [{"hooks": [{"type": "command", "command": "python3 \"$CLAUDE_PROJECT_DIR\"/factory/bin/inline-comments-hook"}]}]
  }
  ```

The rule then applies to everyone working in the repository with those
runtimes, not only the factory: say so in the hand-over. Add a line to
`AGENTS.md`'s Software factory section saying inline comments are not added.

**`AGENTS.md`** (or `GEMINI.md` / `CLAUDE.md`, whichever the project uses;
create `AGENTS.md` if none exists). Every agent reads it. Make sure it says:

- how to set up a fresh checkout (install dependencies, env files to copy);
- how to start the dev server on a given port, if the project has one, and the
  canned preview (a preview server that fills pages with canned data and talks
  to no real service), if it has one;
- the validation commands, matching `factory/checks.sh`.

Then add a short section:

```markdown
## Software factory

`/factory run` builds every open GitHub issue labeled `factory` through
intake → spec → build → gate → review → approve, one PR per issue. State is in
`factory/jobs/` (gitignored); `factory/bin/job` is its only writer. Checks:
`factory/checks.sh`, run by the gate (`factory/bin/gate <job-id>`), which then
runs the integration tests for the branch's changed integration test files
(`integration.paths` and `integration.command` in `factory/config.json`; one
command for every platform, or one each for `linux`, `macos` and `windows`).
Dashboard: `factory/bin/dashboard start local` (Linux and macOS; serves in the
background, and `factory/bin/dashboard stop` stops it) or
`python3 factory/bin/store local` in a terminal of its own, then open
http://127.0.0.1:8000/dashboard.html. Local mode mounts
`factory/bin/dashboard_api.py` for Backlog & Repo Intake (queue ordering,
priority/sprint editing, rolling ended sprints, filing and enqueueing issues),
human-in-the-loop actions (Approve & Merge, Send Feedback, Answer, Reject),
inline `proof/` media, and an integrated Diff Viewer with `## Where to look`
line jumps. Useful CLI subcommands on `factory/bin/job`: `queue --json`,
`board set <issue> --priority <p>|none --sprint ...`, `issues --other`,
`enqueue <issue>`, `diff <job> [--json]`, and `approve <job> [--sha <sha>]`.
Tests of the factory itself: `python3 -m unittest discover -s factory/tests`.

Each job works in its own git worktree, a full checkout of the repo at
`.worktrees/<job-id>` (gitignored). A tool run from the repo root that doesn't
read `.gitignore` sees those copies too; exclude `.worktrees/` in its config.

The factory reaches GitHub or Gitea (`forge` in `factory/config.json`) only
through `factory/bin/job`: `gh api` on REST paths for GitHub, because Claude
Code cloud sessions refuse GraphQL, and the REST API with `GITEA_TOKEN` for
Gitea. With
`FACTORY_STATE_BRANCH=factory-state` set, every save also publishes the job's
`job.json` and `*.md` files to that branch; follow a factory running elsewhere
in read-only mode (no write API mounted; proof and diff link out to the PR)
with `FACTORY_STATE_BRANCH=factory-state factory/bin/dashboard start remote`
(or `factory/bin/store serve` in a terminal of its own) and
http://127.0.0.1:8001/dashboard.html.
```

**Labels.** Create the three labels below. On Gitea, create them with the
same names, colours and descriptions on the repository's Labels page, or with
`curl -fsS -H "Authorization: token $GITEA_TOKEN" -H "Content-Type: application/json" -d '{"name": "<name>", "color": "#<colour>", "description": "<text>"}' <url>/api/v1/repos/<owner>/<repo>/labels`
for each, and a fourth: `factory:completed`, colour `#0E8A16`, "Closed as
completed: what depends on it may start". Gitea records no reason when an
issue is closed, so the factory adds this label when an issue's PR merges, and
counts a closed issue as done only when it has it; a person adds it by hand to
an issue they closed as done. With the board on Gitea, also create one label
per priority, named `<label_prefix><priority>` (`priority:P0` and so on), in
one colour per priority. On GitHub:

```bash
gh label create factory --color 5319E7 --description "Build this with the software factory"
gh label create factory:needs-info --color FBCA04 --description "The factory asked the author a question"
gh label create factory:needs-human --color D93F0B --description "The factory needs a human decision on the PR"
```

**With `--cloud`.** For Antigravity, fill `.agents/environment.json`'s
`"install"` command with the fresh-checkout setup from `AGENTS.md`. For Claude
Code, fill the `ADAPT:` blocks in `scripts/cloud/setup.sh` and
`scripts/cloud/session-start.sh` with the fresh-checkout setup from
`AGENTS.md`. `factory/CLOUD.md` tells the user how to create the environment;
add the hosts the install needs beyond the default allowlist to its step 2 if
you know them.

**With `--dependabot`.** Set the workflow's `branches:` to the base branch and
pin its action the way the repo's other workflows do. The workflow needs
`.github/dependabot.yml` to exist; don't create one unasked.

## 3. Verify

1. `grep -rn 'ADAPT:' .agents .claude factory scripts .github 2>/dev/null`
   prints nothing.
2. In the project root, on the current branch, `bash factory/checks.sh` exits 0.
   If it fails there, the factory can never pass a job: fix the script (not
   the project) or tell the user what's broken.
3. `python3 -m unittest discover -s factory/tests` passes.
   When `integration.command` is set, the hand run from step 2 passed on this
   machine, and every pattern in `integration.paths` matches at least one file
   (`git ls-files` shows them).
4. `factory/bin/job queue` runs without an error. With the board on, it reads
   the board too, and `factory/bin/job board` lists the open `factory` issues
   with their priorities and the current sprint (`none` when no sprint covers
   today).
5. Check agent frontmatter and configs for whichever runtime(s) were installed:
   - **Antigravity**: each file in `.agents/agents/` has `name`, `description`,
     `subagent: true`, `mainAgent: false`, `model` (`inherit`, `flash`, or
     `pro`), and `tools` containing only valid Antigravity tool names
     (`read_file`, `edit_file`, `write_file`, `run_command`, `manage_task`,
     `search_web`, `invoke_subagent`, `send_message`);
     `python3 -m json.tool .agents/hooks.json` succeeds (and
     `.agents/environment.json` if `--cloud`).
   - **Claude Code**: each file in `.claude/agents/` has only these frontmatter
     keys: `name`, `description`, `tools`, `model`, and `hooks` on the builder.
     Claude Code ignores unknown keys without a warning, so a typo silently
     changes behaviour.
6. `python3 -m json.tool factory/config.json` succeeds, and `factory/bin/job`
   starts (`factory/bin/job summary` prints a total): it refuses a `copilot`
   or `board` setting it can't use, naming it.
7. `git check-ignore factory/jobs/x .worktrees/x` prints both paths, and
   `git status --porcelain --untracked-files=all` lists every copied file (the
   skill, the agents, hooks and `factory/`, `factory/bin/` included) as
   committable.

## 4. Hand over

Stay on the branch the user is on: don't create or check out another branch.
Commit the install there with a one-line message and show the user the diff.
Ask before pushing: the factory branches every job from `origin/<base_branch>`,
so the install must be on that branch there before the first run.

Then tell the user, in a few lines:

- Label one or two small issues `factory`, then run `/factory run` in
  Antigravity or Claude Code from the project root.
- Every job ends as a PR. The approver merges what it approves; the rest wait
  labeled `factory:needs-human`. Approve one by merging it on GitHub (or
  Gitea) or directly from the local dashboard (`factory/bin/dashboard start
  local` / `python3 factory/bin/store local`), where you can also inspect diffs
  with `## Where to look` highlights, quote lines into feedback, answer
  `needs-info` questions, and triage the backlog. You can also steer jobs from
  chat with `/factory <anything>`.
- Models follow risk:
  - In **Antigravity**, `intake` defaults to `inherit` (configurable via
    `antigravity.intake` in `factory/config.json`), and `factory/bin/route`
    dynamically assigns `flash`, `inherit`, or `pro` to `spec-writer`,
    `builder`, `reviewers`, and `approver` based on risk and surfaces.
  - In **Claude Code**, the builder runs on Sonnet for low-risk jobs and Opus
    otherwise, and the security reviewer runs on Mythos (`claude-mythos-5-2`)
    for high-risk jobs (substituting Fable where the session can't run Mythos;
    set `surface_reviewers.security.high` in `factory/config.json` to change).
- A high-risk job never merges on its own: it always ends with a person.
- To start carefully, set `concurrency` to 1 in `factory/config.json` and read
  every PR until they trust it.
- With `--cloud`: follow `factory/CLOUD.md` to create the environment.
- Each feature from step 1, on or off, and for each one on, what is left for
  them: Copilot code review switched on for the repository; for the board,
  the `project` scope if they still have to grant it, and that `/factory run`
  starts the current sprint first and moves unfinished work out of ended
  sprints; for no inline comments, that the hook applies to their own Claude
  Code sessions in the repository too. A feature left off can be turned on
  later in `factory/config.json`, set up as step 2 describes.

End with a section headed **Integration tests**, so the user knows what the
gate will and won't run:

- What you set: the `paths` patterns and the `command` for each platform, as
  they are in `factory/config.json`, and whether Docker is required. Or that
  the project has no integration tests and both are empty.
- What you verified: the platform you ran the command on, the file you ran it
  with and the result. Name each platform whose command you wrote but could
  not run.
- What it does not cover: integration tests in files the branch didn't touch
  don't run in the gate; say where they do run (a nightly CI workflow, say) or
  that nothing runs them.
- How to extend it, all in `factory/config.json` under `integration`:
  - another folder or kind of test: add a pattern to `paths`;
  - another platform: turn `command` into an object and add its key (`linux`,
    `macos`, `windows`, `default`);
  - different selection (by test name, tag or project): point `command` at a
    script that maps `{files}` to it, and add the script to `protected_paths`;
  - check a change with `factory/bin/gate <job-id> --integration` on a job
    whose branch touches an integration test file.

## Upgrading later

When the factory is already installed and the user asks to upgrade it, copy
only the engine from `<template>/template/`, overwriting what is there (for
whichever of `.agents/` and `.claude/` the repository has installed):

```
.agents/skills/factory/SKILL.md   (if .agents/ is installed)
.claude/skills/factory/SKILL.md   (if .claude/ is installed)
factory/dashboard.html
factory/dashboard/styles.css
factory/dashboard/api.js
factory/dashboard/state.js
factory/dashboard/markdown.js
factory/dashboard/pipeline.js
factory/dashboard/backlog.js
factory/dashboard/inspector.js
factory/dashboard/diff.js
factory/dashboard/app.js
factory/bin/job
factory/bin/gate
factory/bin/route
factory/bin/store
factory/bin/dashboard_api.py
factory/bin/dashboard
factory/bin/inline-comments
factory/bin/inline-comments-hook
factory/bin/portable.py
factory/bin/gitea.py
factory/tests/test_job.py
factory/tests/test_gate.py
factory/tests/test_route.py
factory/tests/test_board.py
factory/tests/test_store.py
factory/tests/test_dashboard.py
factory/tests/test_dashboard_api.py
factory/tests/test_inline_comments.py
factory/tests/test_inline_comments_hook.py
factory/tests/test_portable.py
factory/tests/test_gitea.py
```

If `.agents/` is installed, make sure `.agents/hooks.json` has the template's
`"factory-builder-gate"` entry (merging it if the file has other hooks).

Leave what the project adapted: `.agents/agents/`, `.claude/agents/`,
`factory/checks.sh` and `factory/config.json`. Then:

- Compare each agent with the template's and bring over changes outside the
  parts the project adapted (the old `ADAPT:` spots). Show the user anything
  you aren't sure about.
- Compare `factory/config.json` with the template's and add keys the template
  has gained, with the template's defaults, which leave every new feature off.
  Older installs kept Copilot settings at the top level: move
  `copilot_fix_rounds` and `copilot_review_timeout_minutes` into `copilot` as
  `fix_rounds` and `review_timeout_minutes`, and set `copilot.enabled` to
  `true` there, since such an install already used Copilot.
- Ask the user about each feature from step 1 that the template has gained
  since their install and that their config doesn't turn on yet, and set up
  the ones they choose as step 2 describes.
- Set the executable bits again (step 1), run step 3, and commit.
