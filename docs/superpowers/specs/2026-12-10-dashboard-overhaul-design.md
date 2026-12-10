# Software Factory Dashboard Overhaul Design

**Date:** 2026-12-10
**Status:** Draft (pending user approval)
**Scope:** Multi-PR overhaul of the factory dashboard (`template/factory/dashboard.html`, `template/factory/dashboard/`, `template/factory/bin/store`, `template/factory/bin/dashboard_api.py`, `template/factory/bin/job`, `template/factory/bin/gitea.py`)

---

## 1. Goals & Non-Goals

### Goals
1. **Overhaul look, feel, and usability** using a blended **Swiss Editorial Workbench** foundation paired with an **Industrial Telemetry Escalation Band** so items waiting on human input (`needs-human`, `needs-info`) are immediately unmistakable.
2. **Fix existing dashboard defects and surface missing job metadata:**
   - Support both GitHub and Gitea URLs for issue/PR links (remove the `https://github.com/` hardcode).
   - Render unknown cost (`job.cost_known === false || job.cost_usd == null`) as `unknown` instead of `$0.00` (keeping `job.json`'s existing `cost_known` + `cost_usd` schema intact, and excluding unknown-cost jobs from History/aggregate totals with a partial-total note matching `job summary`).
   - Surface `risk`, `person_decides`, `agents.ran_on`, `agents.antigravity`, and concurrency slots (`busy / limit`) from `job.json` + `/api/capabilities` (with live board `priority` joined from Backlog in PR 3).
   - Display local `proof/` screenshots and videos inline in the job inspector (`store local` mode; clean PR fallback link in `store serve`).
3. **Add interactive human-in-the-loop controls** (in `store local` mode):
   - Answer `needs-info` intake questions (`job answer`), send `needs-human` feedback back to build (`job feedback`), reject waiting jobs (`job reject`), and **Approve & Merge** a `needs-human` PR directly via the forge API (`job approve`).
4. **Add Backlog, Priority/Sprint Triage, and Repo Intake** backed by the existing GitHub Projects v2 / Gitea labels+milestones integration:
   - View open `factory` issues in exact factory pickup order with dependency holds, deferred badges, sprints, and linked job state.
   - Adjust priority and sprint inline, roll ended sprints (`job board roll`), create a new `factory` issue (`job issue`), and browse open non-`factory` repository issues to pull them into the factory queue (`job enqueue`).
5. **Add an integrated Diff Viewer** inside the Job Inspector:
   - File tree sidebar, Unified / Split diff toggle, clickable `pr.md` `## Where to look` jump links that highlight the referenced lines, and click-a-line quoting into the Feedback composer.
   - Reads from the local git worktree when present, falling back to the GitHub/Gitea PR diff API when the worktree is absent.
6. **Preserve core template invariants:**
   - Zero external runtime dependencies (Python 3.10+ stdlib only; zero Node/npm build step in target repos).
   - Cross-platform support (Linux, macOS, Windows).
   - Clean read-only degradation in `store serve` (remote `FACTORY_STATE_BRANCH` viewer).

### Non-Goals
- Posting inline PR review comment threads directly to GitHub/Gitea from diff lines (click-to-quote feeds into `job feedback` instead).
- Running the full local merge/gate/CI-wait pipeline from the UI's Approve & Merge button (direct forge merge only; full pipeline or `job update` button can be added later).
- Multi-user authentication or remote network exposure (`store` remains strictly bound to `127.0.0.1`).
- Starting or stopping `/factory run` agent loops from the dashboard.

---

## 2. Visual & Interaction Design

### Aesthetic Direction: Swiss Editorial + Escalation Band
- **Typography & Surfaces:** Crisp daylight-first Swiss editorial palette (warm paper `#f8f7f4`, pure white surfaces `#ffffff`, quiet hairline borders `#e3dfd6`, deep charcoal ink `#161614`, tabular monospace metadata) with a first-class **Warm Dark** theme (`#141311` canvas, `#1c1b18` surface, `#f3f1ec` ink). Theme selection persists in `localStorage` and defaults to `prefers-color-scheme`.
- **High-Visibility Escalation Band (pinned above workspace):**
  - Rendered whenever one or more jobs are in `needs-human` or `needs-info`; hidden when zero jobs need human input.
  - High-contrast dark charcoal band topped with a diagonal amber hazard stripe, bold `⚡ N NEED YOUR INPUT` badge, and clickable escalation chips showing stage (`NEEDS-HUMAN` / `NEEDS-INFO`), issue number, concise summary, and one-click CTA (`Review & Merge →` or `Answer →`) that opens the job directly in the Inspector.
- **App Shell & Navigation Rail:**
  - Collapsible left navigation rail (`204px` on desktop, top bar / drawer on narrow viewports):
    - **Active Pipeline** (live badge count; amber when waiting jobs exist)
    - **Backlog & Intake** (shown in `store local`; hidden or marked local-only in `store serve`)
    - **History** (terminal jobs: `merged`, `split`, `rejected`, with search/filter and aggregate cost/time summary)
  - Bottom of rail: **Concurrency Slots** visual segmented gauge (`2 / 3`), live connection/polling indicator (`Local` vs `Read-only · <branch>`), and Light/Dark theme toggle.
- **Active Pipeline View:**
  - Compact 6-segment stage summary funnel (`Needs Input`, `Intake/Spec`, `Build`, `Gate`, `Review`, `Approve`) that also acts as a quick filter.
  - **Table** (default, scannable) and **Board** (adaptive Kanban that collapses empty columns) view toggle, persisted in `localStorage`.
  - Search/filter bar (by text, stage, and `risk` in PR 1; once PR 3's Backlog data has been fetched in the session, matching Active Pipeline rows are enriched client-side with their live board `priority` & `sprint` without duplicating mutable board state into `job.json`).
- **Backlog & Repo Intake View (`store local` only):**
  - Segmented sub-tabs: **Factory Queue** and **Other Repo Issues**.
  - Header shows current sprint name & end date (when `board.enabled`), **Refresh**, **Roll Ended Sprints** (when `board.enabled` and current sprint exists), and **+ New Issue** button (opens native `<dialog>` modal).
  - **Factory Queue table:** exact pickup order from `job queue`, issue `#` + title (external forge link), inline **Priority** `<select>` and **Sprint** `<select>` (when `board.enabled`; omitted/disabled with an explanatory note when `board.enabled` is false), and queue status pill (`next up`, `queued`, `running`, `hold · waits on #N`, `deferred`, `needs-info`, `needs-human`).
  - **Other Repo Issues table:** open repository issues without `LABELS["queue"]` (excluding PRs), showing labels, author, search filter, and **Add to Factory Queue** button.
- **Job Inspector & Diff Sheet:**
  - Opens as a wide slide-over sheet (or full workspace panel on smaller viewports) with `Escape` to close and deep-link URL hash (`#job/<job-id>/<tab>`).
  - Sticky header: stage, `risk`, `person_decides` badge, live board `priority` (when Backlog data is loaded in PR 3, or intake `PRIORITY:` metadata when present in `intake.md`), gate & reviewer verdicts, issue & PR links, branch, cost, elapsed time, and model/harness info (`agents.ran_on`, `agents.antigravity`).
  - Tabs:
    1. **Overview & Proof:** Escalation explanation / intake questions callout, `pr.md` prose summary, rendered local `proof/` gallery (images + `<video controls>` in `store local`; in `store serve` read-only mode, shows a concise notice linking to the PR instead of syncing `factory-proof` blobs), and stage timeline.
    2. **Diff:** File tree sidebar (`+add -del` per file), Unified / Split toggle, clickable `## Where to look` chips parsed from `pr.md` that scroll to and highlight the exact file + line range, and click-any-line action that appends `` `path:line`: `` into the Feedback composer.
    3. **Notes & Reviews:** Structured reader for `issue.md`, `intake.md`, `spec.md`, `build.md`, `pr.md`, `decision.md`, `feedback-*.md`, `rejection.md`, and per-round `checks.md` + `review-*.md`.
  - Sticky **Action Bar** (only in `store local`, and only for `needs-human` / `needs-info` jobs):
    - For `needs-human`: Feedback textarea + **Send Feedback to Build**, **Reject Job** (confirmation dialog with reason), and **Approve & Merge PR #N** (shown when `job.pr` is set; confirmation dialog displays PR number, branch, and `merge_method` from `/api/capabilities`, plus the reviewed `head SHA` when Diff was loaded in PR 4 — server-side `job approve` verifies the PR is still open and handles SHA pinning when provided).
    - For `needs-info`: Answer textarea + **Post Answer to Issue** (comment-only via `job answer`, keeping concurrency slots untouched; on success, client stores an answered marker in `localStorage` keyed by `job.id` + `job.started` + `intake` file count so the UI immediately displays an *"Answered — ready for `/factory run`"* badge and demotes the urgent alert chip without altering `job.json`, while still allowing follow-up comments), and **Reject Job**.

### Security & Rendering Hygiene (Frontend)
- All untrusted text (issue titles, markdown, diff lines, job fields, error messages) is escaped or rendered via `textContent` / safe DOM builders — never raw `innerHTML` with unescaped data.
- External links (issue/PR URLs, markdown links) allow only `https://` and `http://` schemes (parsed via `new URL()`), fixing Gitea support while blocking `javascript:` / `data:` / protocol-relative URLs.
- Proof media URLs are constrained to same-origin `jobs/<job-id>/proof/<proof-name>`.

---

## 3. Architecture (Approach A: Zero-Build ES Modules + Modular Local API)

### 3.1 File Layout under `template/factory/`
```text
template/factory/
├── dashboard.html                 # Thin HTML shell + <link> + <script type="module">
├── dashboard/
│   ├── styles.css                 # Design tokens (light + dark), layout, diff styles
│   ├── api.js                     # Polling, capabilities detection, CSRF-authenticated POSTs
│   ├── state.js                   # Client state store, URL hash routing, localStorage prefs
│   ├── markdown.js                # Safe minimal Markdown renderer + URL sanitizer
│   ├── pipeline.js                # Escalation band, funnel, Table & adaptive Board views, History
│   ├── backlog.js                 # Factory Queue, Priority/Sprint controls, Repo Intake, New Issue modal
│   ├── inspector.js               # Job inspector shell, Overview, Proof gallery, Notes, Action bar
│   ├── diff.js                    # Unified/Split diff renderer, file tree, Where-to-look jump & quote
│   └── app.js                     # Bootstraps shell, nav rail, theme toggle, polling loop
└── bin/
    ├── store                      # Static server (local & serve); mounts dashboard_api in `local` mode
    ├── dashboard_api.py           # Local-only JSON API handlers + CSRF/Origin security layer
    ├── job                        # Extended with --json outputs, `approve`, `enqueue`, `issues`, `diff`
    └── gitea.py                   # Extended with raw PR diff fetch helper
```

### 3.2 Serving & Static Whitelist (`template/factory/bin/store`)
- Expand `SERVED` regex in `store` to allow:
  - `dashboard.html`
  - `dashboard/[a-z0-9_-]+\.(?:css|js)`
  - `live.json`
  - `jobs/` directory listings, `job.json`, `*.md`, `round-<N>/*.md` (unchanged)
  - `jobs/<JOB_ID>/proof/` directory listing and `jobs/<JOB_ID>/proof/<PROOF_NAME>` where `PROOF_NAME` matches `job.PROOF_NAME` (`[A-Za-z0-9][A-Za-z0-9_.-]*\.(?:png|jpe?g|gif|webm|mp4)`)
- **Symlink defense:** `Handler.send_head` rejects symlinks for `proof/` and `dashboard/` files (and verifies resolved path stays within the served root), matching `job.pr_proof`'s security invariant.
- **`store serve` temp directory:** copies both `FACTORY / "dashboard.html"` and `FACTORY / "dashboard"` (only matching `[a-z0-9_-]+\.(?:css|js)` files) into `root/`. `store serve` never mounts `/api/*` and never imports or enables write operations.
- **Directory listing for `proof/`:** works identically to `round-<N>/` in `store local` so the frontend discovers local proof files without needing an extra API call. In `store serve`, `LiveView` stays strictly single-branch (`FACTORY_STATE_BRANCH` only, no `factory-proof` binary sync); the UI detects read-only mode (via `/live.json` presence / `/api/capabilities` 404), hides the local proof gallery, and renders relative `](proof/<name>)` links in `pr.md` as a clean notice pointing to the PR rather than broken relative URLs or cross-origin image tags.
- **Content-Type on Windows:** explicitly ensure `.js` serves as `text/javascript; charset=utf-8` and `.css` as `text/css; charset=utf-8` (Windows registry sometimes maps `.js` to `text/plain`, which breaks `<script type="module">`).

### 3.3 Local API Security Model (`template/factory/bin/dashboard_api.py`)
Mounted **only** by `store local` (on `127.0.0.1:<port>`):
1. **Host check (existing):** Every request (`GET` and `POST`) must carry `Host: 127.0.0.1:<port>` or `Host: localhost:<port>` (case-insensitive); otherwise `403`.
2. **Same-origin enforcement on `POST`:**
   - If `Origin` header is present, it must match `http://127.0.0.1:<port>` or `http://localhost:<port>`; otherwise `403`.
   - If `Sec-Fetch-Site` header is present, it must be `same-origin`; otherwise `403`.
3. **Per-server CSRF token:**
   - `store local` generates a 32-byte `secrets.token_hex(32)` token at server startup.
   - `GET /api/capabilities` returns `csrf_token` with `Cache-Control: no-store` (unreadable cross-origin because no CORS headers are ever sent).
   - Every `POST /api/*` request must include `X-Factory-Token: <token>` (compared via `hmac.compare_digest`) and `Content-Type: application/json`; otherwise `403` / `415`.
4. **Request size cap:** `POST` bodies are capped at `256 KiB` (`413 Payload Too Large`).
5. **Input validation:** Strict validation of `job_id` (`JOB_ID` regex), `issue` (positive int), `sha` (40-hex), and JSON field types before invoking subprocesses.

### 3.4 Process Isolation & Locking
- `dashboard_api.py` delegates all forge, git, and job state operations to `factory/bin/job` via short-lived `subprocess.run([sys.executable, str(BIN / "job"), ...], timeout=...)` calls rather than importing `job` in-process.
- **Why:** `job` caches `CONFIG`, `_project_fields`, `_issue_states`, and `_item_ids` in module globals and holds per-job `.lock` files until process exit. Subprocess delegation guarantees immediate lock release, fresh forge state, thread safety under `ThreadingHTTPServer`, and zero behavioral drift between CLI and UI.
- **Response envelope:**
  - Success: `200 OK` (or `201 Created` for issue creation) with `application/json`.
  - Errors: `{"ok": false, "error": "<human-readable message>"}` with appropriate status: `400` bad input, `403` security/auth failure, `404` missing job/issue, `409` state/concurrency/SHA conflict (`Refused` from `job`), `502` forge/gh failure, `504` command timeout.

---

## 4. API & CLI Contracts

### 4.1 New / Extended `factory/bin/job` Subcommands
All new `--json` subcommands print a single JSON object to stdout on success (and errors to stderr with exit code 1 via `die()`):

1. **`job approve <job> [--sha <40-hex>]`** (PR 2)
   - Preconditions: `job["stage"] == "needs-human"`, `job["pr"]` is set.
   - Fetches PR JSON (`pulls/{pr}`). If already merged, advances job to `merged` and returns cleanly with `"already_merged": true`.
   - Verifies PR `state == "open"`.
   - If `--sha` is supplied, verifies `(pr.get("head") or {}).get("sha") == sha` (refuses with conflict message if the PR moved since the user inspected it).
   - If PR is a draft (`pr.get("draft")` on GitHub, or title starts with `WIP:` on Gitea), calls `mark_ready(job["pr"])`.
   - Calls `api(f"pulls/{job['pr']}/merge", "-X", "PUT", "-f", f"merge_method={CONFIG['merge_method']}", "-f", f"sha={head_sha}")` (already translated for Gitea by `gitea.py`).
   - Deletes remote branch (`git push origin --delete <branch>`, `check=False`).
   - Calls `save(advance(sync(job), "merged"))`.
   - Prints confirmation (and JSON when `--json` is passed).

2. **`job queue --json`** (PR 3)
   - **Strictly read-only:** Never acquires blocking `.lock` files (`peek_jobs()`, not `all_jobs()`), never advances jobs, never runs `store.close_merged()`, and never closes split parent issues — preserving HTTP `GET` safety, the POST-only CSRF boundary, and preventing lock-wait timeouts when `job merge`/`job update` is running.
   - Shares a pure queue-computation helper (`compute_queue(...)`) with `cmd_queue()` so ordering, sprint/priority ranking, dependency holds, deferred flags, and concurrency slot allocation stay 100% identical between CLI and UI (while CLI `job queue` without `--json` retains its existing reconciliation side effects).
   - Outputs:
     ```json
     {
       "board_enabled": true,
       "priorities": ["P0", "P1", "P2"],
       "deferred": ["P3"],
       "concurrency": 3,
       "running_count": 2,
       "current_sprint": {"id": "...", "title": "Sprint 14", "start": "2026-12-05", "end": "2026-12-19"},
       "sprints": [{"id": "...", "title": "Sprint 14", "start": "...", "end": "..."}],
       "items": [
         {
           "order": 1,
           "issue": 51,
           "title": "Fix webhook signature timing compare",
           "url": "https://...",
           "action": "new",
           "note": "",
           "priority": "P0",
           "sprint_id": "...",
           "sprint_title": "Sprint 14",
           "deferred": false,
           "job_id": null,
           "stage": null,
           "labels": ["factory"]
         }
       ]
     }
     ```
   - `job board set <issue> --priority none`: extend `board_set()` to also allow clearing priority (`none` → `value: None` on GitHub Projects v2, or removing `label_prefix*` labels on Gitea), matching `--sprint none`.

3. **`job issues --other --json`** (PR 3)
   - Lists open issues in the repository that are not pull requests and do **not** have `LABELS["queue"]`, sorted by issue number descending (most recent first), capped at the first 200 open issues (or all pages up to 200) to stay snappy.
   - Outputs `{"issues": [{"number", "title", "url", "author", "labels", "created_at", "updated_at"}]}`.

4. **`job enqueue <issue>`** (PR 3)
   - Verifies issue exists, is open, and is not a PR; adds `LABELS["queue"]` via `label(number, add=LABELS["queue"])` (idempotent if already labeled).

5. **`job diff <job> --json`** (PR 4)
   - Resolves `job` via `peek(arg)` (read-only, no lock needed).
   - **Diff source selection:**
     1. If `job["worktree"]` exists on disk as a git checkout and `origin/{BASE}` is resolvable: runs `git -C <worktree> -c core.quotePath=false diff --no-color -U3 origin/{BASE}...HEAD` (with `source: "worktree"` and `head_sha` from `git rev-parse HEAD`).
     2. Otherwise, if `job["pr"]` is set: fetches the raw unified diff from the forge API (`gh api repos/{owner}/{repo}/pulls/{pr} -H "Accept: application/vnd.github.v3.diff"` on GitHub; `GET /api/v1/repos/{owner}/{repo}/pulls/{pr}.diff` via a new `gitea.raw()` helper on Gitea), with `source: "pr"` and `head_sha` from `pulls/{pr}`.
     3. Otherwise returns `{"source": "none", "files": [], "where_to_look": [], "truncated": false}`.
   - **Size cap:** Diff text capped at `1 MiB` (`1 << 20` bytes) with `truncated: true` flag and per-file stats still returned so huge diffs never freeze the browser.
   - **`Where to look` parsing:** Parses `pr.md`'s `## Where to look` section (using the existing `WHERE_ENTRY` regex) into `[{"path": "...", "start": 42, "end": 58, "what": "..."}]`.
   - Parses unified diff into structured `files: [{"path", "old_path", "status", "additions", "deletions", "binary", "hunks": [{"header", "old_start", "old_count", "new_start", "new_count", "lines": [{"type": "ctx"|"add"|"del", "old_no", "new_no", "text"}]}]}]` (keeping frontend rendering simple and fast).

### 4.2 HTTP Endpoints (`store local` only)

| Method | Path | Body / Query | Delegates To | Purpose |
| --- | --- | --- | --- | --- |
| `GET` | `/api/capabilities` | — | reads `config.json` safely | Returns `writable: true`, `csrf_token`, `concurrency`, `base_branch`, `merge_method`, `forge` (`type`, `url`), `board` (`enabled`, `priorities`, `deferred`), `labels` |
| `POST` | `/api/jobs/<id>/feedback` | `{"text": "..."}` | `job feedback <id>` (stdin) | Send `needs-human` job back to `build` |
| `POST` | `/api/jobs/<id>/reject` | `{"reason": "..."}` | `job reject <id>` (stdin) | Reject `needs-info` or `needs-human` job |
| `POST` | `/api/jobs/<id>/answer` | `{"text": "..."}` | `job answer <issue>` (stdin) | Post answer comment on `needs-info` job's issue |
| `POST` | `/api/jobs/<id>/approve` | `{"sha": "<optional>"}` | `job approve <id> [--sha ...]` | Direct forge PR merge + advance to `merged` |
| `GET` | `/api/backlog` | `?refresh=1` | `job queue --json` (short 15s TTL cache, bypassed on `refresh=1` or after any backlog write) | Ordered `factory` queue + board sprints/priorities |
| `GET` | `/api/issues/other` | `?refresh=1` | `job issues --other --json` (15s TTL cache) | Open non-`factory` repo issues for Repo Intake |
| `POST` | `/api/backlog/<issue>/board` | `{"priority": "...", "sprint": "..."}` | `job board set <issue> ...` | Update priority and/or sprint; invalidates backlog cache |
| `POST` | `/api/backlog/roll` | `{}` | `job board roll` | Roll ended sprints into current sprint; invalidates cache |
| `POST` | `/api/issues` | `{"title": "...", "body": "..."}` | `job issue <title>` (stdin) | File a new `factory`-labeled issue; invalidates cache |
| `POST` | `/api/issues/<issue>/enqueue` | `{}` | `job enqueue <issue>` | Add `factory` label to an existing open issue; invalidates caches |
| `GET` | `/api/jobs/<id>/diff` | — | `job diff <id> --json` | Structured diff + `Where to look` anchors + `head_sha` |

*(Note: `GET /api/backlog` and `GET /api/issues/other` are only fetched when the user opens the Backlog tab or clicks Refresh — never on the 5-second pipeline polling timer — so GitHub/Gitea API rate limits are never burned in the background.)*

---

## 5. Multi-PR Delivery Plan

Each PR is independently shippable, keeps all existing tests green, and adds targeted unit tests:

### PR 1 — Visual Overhaul & Core Dashboard Fixes
- **Scope:**
  - Replace the single-file UI with the blended **Swiss Editorial + Escalation Band** UI (`template/factory/dashboard.html` + `template/factory/dashboard/{styles.css,state.js,markdown.js,api.js,pipeline.js,inspector.js,app.js}`).
  - Left nav rail (Active Pipeline, History, Concurrency slot gauge, Light/Warm Dark theme toggle), pinned C-style Escalation Band, 6-stage funnel filter, Table/Board toggle, search/filter, Proof media gallery, and wide Inspector sheet.
  - Fix Gitea URL links, unknown cost display (`job.cost_known === false || job.cost_usd == null`, plus partial-total aggregation matching `job summary`), and surface `risk`, `person_decides`, `agents.ran_on`, `agents.antigravity` (and `intake.md` `PRIORITY:` metadata in the Inspector).
  - Update `template/factory/bin/store`: expand `SERVED` for `dashboard/*.{css,js}` and `jobs/<id>/proof/<proof>`, symlink guard, `.js`/`.css` MIME types on Windows, and copy `dashboard/` in `store serve`.
- **Tests:** Update `template/factory/tests/test_store.py` (`ServeTest` and `HandlerTest` for `dashboard/` assets, `proof/` serving, symlink rejection, traversal rejection); verify existing `test_dashboard.py` passes.

### PR 2 — Local API Foundation & Human-in-the-Loop Actions
- **Scope:**
  - Add `template/factory/bin/dashboard_api.py` and mount it in `store local` (not `store serve`).
  - Implement `/api/capabilities` + `POST` security layer (`Host`, `Origin`, `Sec-Fetch-Site`, `X-Factory-Token` CSRF, body size cap).
  - Add `job approve <job> [--sha <sha>]` in `template/factory/bin/job`.
  - Wire Inspector Action Bar in UI (`needs-human`: Approve & Merge with confirmation modal showing PR number, branch, and `merge_method` — `--sha` optional until PR 4 loads a diff; Send Feedback; Reject; `needs-info`: Post Answer, Reject) with clear loading/error states and immediate refresh.
  - Surface concurrency limit from `/api/capabilities` in the rail's slot gauge.
- **Tests:** Add `template/factory/tests/test_dashboard_api.py` (CSRF/Origin/Host/method/size security tests, mock subprocess dispatch, error mapping) and `job approve` tests in `template/factory/tests/test_job.py` (GitHub + Gitea, draft PR, SHA mismatch, already-merged, non-`needs-human` refusal).

### PR 3 — Backlog, Priority/Sprint Editor & Repo Intake
- **Scope:**
  - Extend `template/factory/bin/job` with `job queue --json`, `job board set --priority none`, `job issues --other --json`, and `job enqueue <issue>`.
  - Add `/api/backlog`, `/api/issues/other`, `/api/backlog/<issue>/board`, `/api/backlog/roll`, `/api/issues`, `/api/issues/<issue>/enqueue` to `dashboard_api.py` with 15-second read cache + write invalidation.
  - Add `template/factory/dashboard/backlog.js` and enable the **Backlog & Intake** nav item in `store local` mode (inline Priority/Sprint dropdowns, Roll Ended Sprints, Other Repo Issues + Add to Factory Queue, `+ New Issue` modal, clean board-off fallback).
- **Tests:** Extend `test_board.py` (`--priority none`, `queue --json`), `test_job.py` (`issues --other --json`, `enqueue`), and `test_dashboard_api.py` (backlog/intake endpoints + cache invalidation).

### PR 4 — Diff Viewer & `Where to look` Integration
- **Scope:**
  - Add `gitea.raw()` in `template/factory/bin/gitea.py`, `job diff <job> --json` in `template/factory/bin/job` (local worktree first, forge PR diff fallback, unified diff parser, `Where to look` parser, 1 MiB truncation guard).
  - Add `GET /api/jobs/<id>/diff` to `dashboard_api.py`.
  - Add `template/factory/dashboard/diff.js`: file tree sidebar, Unified / Split toggle, clickable `Where to look` chips with line-range scroll & highlight, click-any-line to insert `` `path:line`: `` into the Feedback composer, and wire `head_sha` into PR 2's Approve & Merge modal/request whenever Diff has been loaded for the job (if approving from Overview without opening Diff, `sha` remains optional and the dialog notes that opening Diff pins the merge to the reviewed commit).
- **Tests:** Add `job diff` tests in `test_job.py` (worktree diff, PR diff fallback for GitHub & Gitea, binary files, renames, truncation, `Where to look` parsing) and `test_gitea.py` (`raw()`), plus `/api/jobs/<id>/diff` tests in `test_dashboard_api.py`.

---

## 6. Verification & Documentation
- Every PR runs the full suite: `(cd template && python3 -m unittest discover -s factory/tests -v)`.
- Before writing any HTML/CSS/JS in PR 1–4, consult `modern-web-guidance` for native `<dialog>`, `<details>`, CSS custom properties, dark mode, focus management, and accessibility patterns.
- Update `README.md` and `INSTALL.md` across the relevant PRs to document the upgraded dashboard, `dashboard/` files to copy when installing/upgrading, and new `job` subcommands (`approve`, `enqueue`, `diff`, `issues`).
