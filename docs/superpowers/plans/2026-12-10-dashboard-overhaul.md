# Software Factory Dashboard Overhaul Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Overhaul the software factory dashboard across four stacked PRs — Swiss Editorial Workbench + Industrial Escalation Band UI (PR 1), local CSRF-protected API + human-in-the-loop actions including direct forge Approve & Merge (PR 2), Backlog / Priority / Sprint / Repo Intake management (PR 3), and an integrated Diff Viewer with `Where to look` anchoring and click-to-quote feedback (PR 4).

**Architecture:** Zero-build native ES modules and CSS under `template/factory/dashboard/` served by `template/factory/bin/store` in both `store local` (read/write) and `store serve` (read-only). Local mutating and forge/git endpoints live in `template/factory/bin/dashboard_api.py`, mounted only on `store local` with `Host`, `Origin`/`Sec-Fetch-Site`, and per-run `X-Factory-Token` CSRF checks, delegating all job/forge/git logic via short-lived subprocess calls to `template/factory/bin/job` for lock isolation and thread safety.

**Tech Stack:** Python 3.10+ stdlib (`http.server`, `subprocess`, `secrets`, `hmac`, `urllib`, `unittest`), vanilla HTML5 / CSS3 (`light-dark()`, `<meta name="color-scheme">`, native `<dialog>`), native ES modules (zero external runtime or build dependencies).

**Spec:** [docs/superpowers/specs/2026-12-10-dashboard-overhaul-design.md](../specs/2026-12-10-dashboard-overhaul-design.md)

## Global Constraints

- **Zero external runtime dependencies:** Python 3.10+ stdlib only for `template/factory/bin/*`; zero Node/npm build step or external CDN scripts for `template/factory/dashboard*`.
- **Cross-platform:** Must work on Linux, macOS, and Windows (explicit `.js` -> `text/javascript; charset=utf-8` and `.css` -> `text/css; charset=utf-8` MIME mapping in `store`; no POSIX-only shell assumptions in Python; `newline="\n"` on written text files).
- **No tool attribution:** Never include `Co-Authored-By:` trailers, `"Generated with ..."` lines, or robot emojis in commits, PR descriptions, or template files.
- **No project-specific names in `template/`:** Everything under `template/` must remain generic and independent of customized `factory/config.json` values; tests must pass with `(cd template && python3 -m unittest discover -s factory/tests -v)`.
- **Security boundaries:**
  - `store` binds only to `127.0.0.1` and enforces `Host` matching `127.0.0.1:<port>` or `localhost:<port>`.
  - `store serve` never mounts `/api/*` and never syncs `factory-proof` blobs (`LiveView` stays single-branch).
  - Static serving rejects symlinks and path traversal in `dashboard/` and `proof/`, and never serves `config.json` or `bin/`.
  - All `POST /api/*` routes require matching `Host`, same-origin `Origin` (if present), `Sec-Fetch-Site: same-origin` (if present), `Content-Type: application/json`, valid `X-Factory-Token` (`hmac.compare_digest`), and body size `<= 256 KiB`.
  - Frontend never injects unescaped untrusted text into `innerHTML`, restricts external links to `http:` / `https:` via `new URL()`, and constrains proof media URLs to same-origin `jobs/<job-id>/proof/<proof-name>`.
- **Accessibility & Modern Web:** Follow `modern-web-guidance`: `<meta name="color-scheme" content="light dark">` + tiny inline FOUC-prevention script + CSS `light-dark()`; two-state theme toggle reverting cleanly to system default (syncing via `storage` event); native `<dialog>` with `showModal()`, `overscroll-behavior: contain`, `autofocus` on Cancel for destructive confirmations, `returnValue = ''` reset on close; semantic landmarks, `<th scope="col">`, `<label for="...">`, `:focus-visible`, centralized `aria-live="polite"` status announcer.
- **Stacked PR branch boundaries:**
  - PR 1 (`dashboard/pr1-visual-overhaul`, base `main`): Tasks 1–2
  - PR 2 (`dashboard/pr2-local-api-actions`, base `dashboard/pr1-visual-overhaul`): Tasks 3–5
  - PR 3 (`dashboard/pr3-backlog-intake`, base `dashboard/pr2-local-api-actions`): Tasks 6–8
  - PR 4 (`dashboard/pr4-diff-viewer`, base `dashboard/pr3-backlog-intake`): Tasks 9–11

## Review Focus

1. **Symlink escape via `proof/` or `dashboard/`:** A symlink inside `factory/jobs/<id>/proof/` or `factory/dashboard/` pointing to `/etc/passwd` or `factory/config.json` must return `404` even though its filename matches `SERVED` (pinned in Task 1).
2. **Stale/concurrent PR push before `Approve & Merge`:** If a branch receives a new commit after the user viewed the diff, `job approve --sha <old>` must refuse with a clear error instead of merging unreviewed code (pinned in Task 3).
3. **Read-only `GET /api/backlog` under active locks:** Calling `job queue --json` while another process holds a job's `.lock` file must return immediately without blocking or mutating merged/split issues (pinned in Task 6).
4. **Huge or binary diffs in `job diff --json`:** A PR adding a binary image or >1 MiB generated file must return `truncated: true` or `binary: true` cleanly with valid JSON rather than crashing or hanging the browser (pinned in Task 9).
5. **Cross-origin / missing CSRF token / oversized POST to `/api/*`:** Any POST missing `X-Factory-Token`, carrying a foreign `Origin` or `Sec-Fetch-Site: cross-site`, non-JSON `Content-Type`, or body >256 KiB must be rejected before invoking `job` (pinned in Task 4).

---

## PR 1: Visual Overhaul & Core Fixes (`dashboard/pr1-visual-overhaul`)

### Task 1: Store Static Asset & Proof Serving Upgrades

**Files:**
- Modify: `template/factory/bin/store`
- Modify: `template/factory/tests/test_store.py`
- Modify: `template/factory/tests/test_dashboard.py`

**Interfaces:**
- Consumes: existing `store.Handler`, `store.SERVED`, `store.serve`, `store.serve_local`
- Produces:
  - `store.DASHBOARD_ASSET = re.compile(r"[a-z0-9_-]+\.(?:css|js)")`
  - `store.PROOF_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]*\.(?:png|jpe?g|gif|webm|mp4)")`
  - `store.SERVED` matching `dashboard.html`, `dashboard/<DASHBOARD_ASSET>`, `live.json`, `jobs/...`, `jobs/<JOB_ID>/proof/`, `jobs/<JOB_ID>/proof/<PROOF_NAME>`
  - `store.Handler` symlink rejection on served files/directories, explicit UTF-8 MIME types for `.js` (`text/javascript; charset=utf-8`) and `.css` (`text/css; charset=utf-8`)
  - `store.serve` copying `FACTORY / "dashboard"` matching assets into `root / "dashboard"` when the directory exists

- [ ] **Step 1: Write failing tests in `template/factory/tests/test_store.py`**
  - In `HandlerTest.setUp`, add fixtures: `dashboard/app.js`, `dashboard/styles.css`, `dashboard/secret.txt`, `jobs/001-a/proof/demo.png`, `jobs/001-a/proof/clip.mp4`, `jobs/001-a/proof/bad.svg`.
  - Add `test_dashboard_assets_and_proof_files_are_served`: asserts `200` + expected `Content-Type` (`text/javascript; charset=utf-8` for `.js`, `text/css; charset=utf-8` for `.css`), `200` for `jobs/001-a/proof/demo.png` & `clip.mp4`, `links("/jobs/001-a/proof/") == ["clip.mp4", "demo.png"]`, and `404` for `/dashboard/secret.txt`, `/dashboard/../config.json`, `/jobs/001-a/proof/bad.svg`.
  - Add `test_symlinks_in_dashboard_and_proof_are_refused` (skipped only if OS forbids symlinks): creates symlinks `dashboard/evil.js -> ../config.json` and `jobs/001-a/proof/leak.png -> ../../config.json` and asserts both return `404` and do not appear in `/jobs/001-a/proof/` listing.
  - Update `ServeTest.test_repository_is_outside_the_served_root` so `site` directory listing expects `dashboard/` when `FACTORY / "dashboard"` exists.

- [ ] **Step 2: Run focused tests to confirm RED**
  - Run: `(cd template && python3 -m unittest factory.tests.test_store.HandlerTest -v)`
  - Expected: FAIL (`404` on `/dashboard/app.js` and `/jobs/001-a/proof/demo.png`).

- [ ] **Step 3: Implement static serving upgrades in `template/factory/bin/store` and update `test_dashboard.py`**
  - Define `DASHBOARD_ASSET` and `PROOF_NAME` constants and expand `SERVED`.
  - In `Handler`:
    - Override `guess_type(self, path)` so `.js` returns `"text/javascript; charset=utf-8"` and `.css` returns `"text/css; charset=utf-8"`.
    - Add helper `is_safe_file(self, rel_path)` verifying that no path component inside `self.directory` is a symlink (`Path(self.directory, *parts[:i]).is_symlink()`) and that `resolved.is_relative_to(Path(self.directory).resolve())`; reject with `404` in `send_head()` and omit symlinks from `list_directory()`.
  - In `serve(port)`: when `(FACTORY / "dashboard").is_dir()`, create `root / "dashboard"` and copy regular non-symlink files matching `DASHBOARD_ASSET`.
  - In `template/factory/tests/test_dashboard.py`: copy `dashboard/` directory into the temp `factory/` tree when `(FACTORY / "dashboard").is_dir()`.

- [ ] **Step 4: Run tests to verify GREEN**
  - Run: `(cd template && python3 -m unittest discover -s factory/tests -v)`
  - Expected: All tests pass, zero warnings.

- [ ] **Step 5: Commit**
  - Commit `.gitignore`, `docs/superpowers/specs/2026-12-10-dashboard-overhaul-design.md`, `docs/superpowers/plans/2026-12-10-dashboard-overhaul.md`, `template/factory/bin/store`, `template/factory/tests/test_store.py`, `template/factory/tests/test_dashboard.py` on branch `dashboard/pr1-visual-overhaul`.

---

### Task 2: Blended Swiss Editorial + Escalation Band Dashboard Frontend (PR 1)

**Files:**
- Modify: `template/factory/dashboard.html`
- Create: `template/factory/dashboard/styles.css`
- Create: `template/factory/dashboard/state.js`
- Create: `template/factory/dashboard/markdown.js`
- Create: `template/factory/dashboard/api.js`
- Create: `template/factory/dashboard/pipeline.js`
- Create: `template/factory/dashboard/inspector.js`
- Create: `template/factory/dashboard/app.js`
- Modify: `README.md`, `INSTALL.md`

**Interfaces:**
- Consumes: `store`'s static routes (`/dashboard/*`, `/jobs/`, `/jobs/<id>/job.json`, `/jobs/<id>/*.md`, `/jobs/<id>/round-<n>/*.md`, `/jobs/<id>/proof/`, `/live.json`), optional `/api/capabilities` (404-tolerant in PR 1)
- Produces:
  - `api.js`: `fetchCapabilities()`, `fetchLive()`, `fetchJobs()`, `fetchJobFiles(jobId)`, `fetchJobProof(jobId)`, `fetchText(path)`, `safeExternalUrl(raw)` (strict `http:`/`https:` via `new URL()`), `isCostUnknown(job)`, `formatCost(job)`, `aggregateCosts(jobs)`
  - `state.js`: `store` reactive client state (`jobs`, `live`, `capabilities`, `route` (`active` | `backlog` | `history`), `viewMode` (`table` | `board`), `filters` (`query`, `stage`, `risk`), `selectedJobId`, `inspectorTab` (`overview` | `diff` | `notes`), `backlog` placeholder for PR 3), URL hash router (`#job/<id>/<tab>`), `localStorage` prefs & `color-scheme` two-state toggle helpers
  - `markdown.js`: `renderMarkdown(text, { jobId, prUrl, isLocal })` returning a safe `DocumentFragment` (zero unescaped `innerHTML`; handles headings, lists, blockquotes, fenced/inline code, tables, links via `safeExternalUrl`, and `proof/<name>` links as local media refs in local mode or clean PR notice in read-only mode)
  - `pipeline.js`: `renderEscalationBand(container, state, onOpenJob)`, `renderPipelineView(container, state, handlers)`, `renderHistoryView(container, state, handlers)`
  - `inspector.js`: `renderInspector(container, state, handlers)` with extension hooks `registerActionBarRenderer(fn)` (used in PR 2) and `registerDiffRenderer(fn)` (used in PR 4)
  - `app.js`: `registerRouteRenderer(name, fn)` (used by PR 3 for `backlog`), `announce(message, urgency)`, `refreshNow()`

- [ ] **Step 1: Build `dashboard.html` and `dashboard/styles.css`**
  - `dashboard.html`: `<html lang="en">`, `<meta name="color-scheme" content="light dark">`, tiny inline FOUC-prevention script (`try { const s = localStorage.getItem("color-scheme"); if (s === "light" || s === "dark") document.querySelector('meta[name="color-scheme"]').content = s; } catch {}`), skip link, semantic `<aside>` left nav rail (`<nav aria-label="Primary">`, Active Pipeline, Backlog placeholder hidden unless writable, History, concurrency slot gauge, connection status, two-state theme toggle), `<main id="main-content">` containing the C-style Escalation Band container, view root, slide-over Inspector `<aside>`, modal root, and centralized `aria-live="polite"` / `role="alert"` announcers.
  - `styles.css`: `:root { color-scheme: light dark; }` mapped back from `<meta name="color-scheme">`, `light-dark(...)` design tokens for Swiss Editorial daylight (`#f8f7f4`, `#ffffff`, `#161614`, `#e3dfd6`) and warm dark (`#141311`, `#1c1b18`, `#f3f1ec`, `#2e2b26`), C-style hazard Escalation Band (diagonal amber stripe, high-contrast chips), responsive layout, adaptive Kanban board, table with `<th scope="col">`, Proof media grid, `dialog:modal` & `dialog::backdrop` `overscroll-behavior: contain`, `:focus-visible` outlines, `.visually-hidden` utility.

- [ ] **Step 2: Build `api.js`, `state.js`, `markdown.js`**
  - `api.js`: directory listing parser matching `store.Handler.list_directory`, `safeExternalUrl(raw)` accepting only `http:`/`https:` (fixes Gitea links!), `isCostUnknown(job)` (`job.cost_known === false || job.cost_usd == null`), `aggregateCosts(jobs)` matching `job summary` partial-total semantics, `fetchCapabilities()` returning `{ writable: false }` on 404 so PR 1 and `store serve` degrade cleanly.
  - `state.js`: reactive state subscriber pattern, URL hash sync (`#job/<id>/<tab>`), `window` `storage` listener keeping theme in sync across tabs, two-state theme toggle (flips rendered scheme; deletes `localStorage` entry when returning to system preference).
  - `markdown.js`: safe DOM-based renderer (never raw `innerHTML`), parses `intake.md` header `PRIORITY:` metadata cleanly for Inspector display, handles `proof/<name>` links according to `isLocal`.

- [ ] **Step 3: Build `pipeline.js`, `inspector.js`, `app.js`**
  - `pipeline.js`:
    - Escalation Band: rendered when `needs-human` or `needs-info` jobs exist; displays count, stage badge, issue #, title, concise escalation summary, one-click jump to Inspector.
    - Active Pipeline: 6-segment funnel filter (`Needs Input`, `Intake/Spec`, `Build`, `Gate`, `Review`, `Approve`), search + risk filter, Table (default) and adaptive Board (collapses empty columns) toggle, surfaces `risk`, `person_decides`, `agents.ran_on`, `agents.antigravity`, `updating`, and formatted cost.
    - History view: terminal jobs (`merged`, `split`, `rejected`), search/stage filter, aggregate cost summary (`aggregateCosts`) and duration.
  - `inspector.js`:
    - Wide slide-over sheet (`Escape` to close, focus management), sticky header with issue/PR links (GitHub & Gitea), metadata pills, tabs (`Overview & Proof`, `Diff` hidden until PR 4 registers renderer, `Notes & Reviews`).
    - Overview & Proof: escalation callout, `pr.md` summary, local `proof/` gallery (`<img>` with alt text + `<video controls>`) in local mode, or concise PR link notice in `store serve`.
    - Notes & Reviews: file selector for all top-level `.md` files and per-round `checks.md` + `review-*.md`, rendered via `markdown.js`.
  - `app.js`: wires nav rail, theme toggle, 5-second polling loop (paused cleanly when tab hidden, refreshes immediately on visibility restore), concurrency slot gauge (`running / limit` when limit known, else `running active`).

- [ ] **Step 4: Update `README.md` & `INSTALL.md` for `factory/dashboard/` files and verify**
  - Verify JS module syntax using mise Node LTS (`PATH="$HOME/.local/share/mise/installs/node/lts/bin:$PATH" node --check template/factory/dashboard/*.js`).
  - Run full Python test suite: `(cd template && python3 -m unittest discover -s factory/tests -v)`.
  - Smoke-test serving `dashboard.html` and `dashboard/*.js` / `styles.css` via `store local` on an ephemeral port using Python `urllib.request`.

- [ ] **Step 5: Commit**
  - Commit all PR 1 frontend & docs changes on `dashboard/pr1-visual-overhaul`.

---

## PR 2: Local API Foundation & Human-in-the-Loop Actions (`dashboard/pr2-local-api-actions`)

### Task 3: Direct Forge Merge Command `job approve`

**Files:**
- Modify: `template/factory/bin/job`
- Modify: `template/factory/tests/test_job.py`

**Interfaces:**
- Consumes: existing `job.api`, `job.api_json`, `job.mark_ready`, `job.advance`, `job.sync`, `job.save`, `job.resolve`, `job.run`, `job.CONFIG["merge_method"]`, `job.GITEA`, `gitea.DRAFT_PREFIX`
- Produces:
  - `job.cmd_approve(job, expected_sha=None, as_json=False)` and CLI route `job approve <job> [--sha <40-hex>] [--json]`
  - Returns dict `{"id", "pr", "sha", "merged": True, "already_merged": bool, "stage": "merged"}` (printed as JSON when `--json` is passed)

- [ ] **Step 1: Write failing tests in `template/factory/tests/test_job.py`**
  - Add `ApproveTest` covering:
    - `test_approves_needs_human_open_pr_and_merges` (verifies `PUT pulls/<pr>/merge` with `merge_method` and live `head.sha`, branch delete, job saved as `merged`, `--json` output shape).
    - `test_marks_draft_pr_ready_before_merging` (both GitHub `draft: true` and Gitea `WIP:` title).
    - `test_sha_pin_mismatch_refuses_without_merging` (`--sha` differs from live `pr["head"]["sha"]` -> exits non-zero with clear message, no merge call).
    - `test_already_merged_pr_advances_to_merged` (`pr["merged"] == True` -> advances to `merged`, `already_merged: True`, no merge call).
    - `test_refuses_non_needs_human_or_missing_pr_or_closed_pr`.

- [ ] **Step 2: Run focused tests to confirm RED**
  - Run: `(cd template && python3 -m unittest factory.tests.test_job.ApproveTest -v)`
  - Expected: FAIL (`bad arguments: approve ...`).

- [ ] **Step 3: Implement `cmd_approve` and CLI wiring in `template/factory/bin/job`**
  - Validate `job["stage"] == "needs-human"` and `job["pr"]`.
  - Fetch `pr = api_json(f"pulls/{job['pr']}")`.
  - If `pr.get("merged")`: `save(advance(sync(job), "merged"))` and return `already_merged: True`.
  - Require `pr.get("state") == "open"` and valid `head_sha = (pr.get("head") or {}).get("sha")`.
  - If `expected_sha` given, require `head_sha == expected_sha` (case-insensitive normalized).
  - If draft (`pr.get("draft")` on GitHub, or `pr.get("title", "").startswith(gitea.DRAFT_PREFIX)` on Gitea), call `mark_ready(job["pr"])`.
  - Call `api(f"pulls/{job['pr']}/merge", "-X", "PUT", "-f", f"merge_method={CONFIG['merge_method']}", "-f", f"sha={head_sha}")`.
  - Delete remote branch (`run(["git", "push", "origin", "--delete", job["branch"]], check=False)`), advance & save `merged`.
  - Update module docstring usage for `job approve`.

- [ ] **Step 4: Run tests to verify GREEN**
  - Run: `(cd template && python3 -m unittest discover -s factory/tests -v)`
  - Expected: All tests pass.

- [ ] **Step 5: Commit**
  - Commit on branch `dashboard/pr2-local-api-actions` (branched from `dashboard/pr1-visual-overhaul`).

---

### Task 4: Local API Server & Security Layer (`dashboard_api.py` + `store local`)

**Files:**
- Create: `template/factory/bin/dashboard_api.py`
- Modify: `template/factory/bin/store`
- Create: `template/factory/tests/test_dashboard_api.py`
- Modify: `template/factory/tests/test_dashboard.py`

**Interfaces:**
- Consumes: `store.Handler` host validation, `store.JOB_ID`, `factory/config.json`, `factory/bin/job` subprocesses (`feedback`, `reject`, `answer`, `approve`)
- Produces:
  - `dashboard_api.LocalAPI(factory_dir, csrf_token=None, runner=None)`:
    - `handle_get(handler, path, query) -> bool`
    - `handle_post(handler, path, query) -> bool`
    - `run_job(args, stdin_text=None, timeout=60)` (injectable `runner` for unit tests)
    - `invalidate_caches()` (hook for PR 3 read caches)
  - Routes mounted only in `store local`:
    - `GET /api/capabilities` (`Cache-Control: no-store`, returns `{writable, csrf_token, concurrency, base_branch, merge_method, forge, board, labels}`)
    - `POST /api/jobs/<id>/feedback` (`{"text"}`)
    - `POST /api/jobs/<id>/reject` (`{"reason"}`)
    - `POST /api/jobs/<id>/answer` (`{"text"}` — resolves issue number from `jobs/<id>/job.json`)
    - `POST /api/jobs/<id>/approve` (`{"sha": optional}`)
  - `store.listen(port, root, api=None)` passes `api` to `Handler` only in `serve_local`, never in `serve`.

- [ ] **Step 1: Write failing tests in `template/factory/tests/test_dashboard_api.py`**
  - Spin up `store.Server` with `Handler` + `LocalAPI` (using a stub `runner` so no real `gh`/git runs).
  - Test `GET /api/capabilities` returns `200`, `Cache-Control: no-store`, safe config subset (never leaks raw `prices_usd_per_mtok` or file paths), and `csrf_token`.
  - Test security matrix on `POST /api/jobs/001-a/feedback`:
    - Foreign `Host` -> `403`
    - Missing or wrong `X-Factory-Token` -> `403`
    - Foreign `Origin: https://evil.example` -> `403`
    - `Sec-Fetch-Site: cross-site` -> `403`
    - Wrong `Content-Type: text/plain` -> `415`
    - Body > `256 KiB` -> `413`
    - Invalid `job_id` (`../etc`) -> `404` / `400`
  - Test valid `POST`s for `/feedback`, `/reject`, `/answer`, `/approve` (with and without `sha`) verify exact subprocess args/stdin and `200` JSON response, and test refusal/concurrency error -> `409`, missing job -> `404`, timeout -> `504`.
  - Test `store.listen(port, root)` without `api` (`store serve` mode) returns `404` on `/api/capabilities` and `405`/`404` on `POST /api/*`.

- [ ] **Step 2: Run focused tests to confirm RED**
  - Run: `(cd template && python3 -m unittest factory.tests.test_dashboard_api -v)`
  - Expected: FAIL (`ModuleNotFoundError: No module named 'dashboard_api'`).

- [ ] **Step 3: Implement `dashboard_api.py`, wire into `store`, update `test_dashboard.py`**
  - Implement `LocalAPI` with strict validation (`JOB_ID`, 40-hex `SHA`, non-empty trimmed text, `MAX_BODY = 256 * 1024`), `hmac.compare_digest` CSRF check, `Origin` / `Sec-Fetch-Site` checks, subprocess timeout handling, error status mapping (`400`/`403`/`404`/`409`/`413`/`415`/`502`/`504`).
  - Wire `do_GET` / `do_POST` in `store.Handler` (always enforcing `Host` check first; mounting `api` only in `serve_local`).
  - Update `test_dashboard.py` `setUp` to also copy `bin/dashboard_api.py`.

- [ ] **Step 4: Run tests to verify GREEN**
  - Run: `(cd template && python3 -m unittest discover -s factory/tests -v)`
  - Expected: All tests pass.

- [ ] **Step 5: Commit**
  - Commit on `dashboard/pr2-local-api-actions`.

---

### Task 5: Inspector Action Bar, Confirmation Dialogs & Answered State (PR 2 Frontend)

**Files:**
- Modify: `template/factory/dashboard/api.js`
- Modify: `template/factory/dashboard/state.js`
- Modify: `template/factory/dashboard/inspector.js`
- Modify: `template/factory/dashboard/pipeline.js`
- Modify: `template/factory/dashboard/styles.css`
- Modify: `template/factory/dashboard/app.js`

**Interfaces:**
- Consumes: `/api/capabilities`, `POST /api/jobs/<id>/{feedback,reject,answer,approve}`
- Produces:
  - `api.js`: `postApi(path, body)` (automatically sends `Content-Type: application/json` and `X-Factory-Token` from capabilities, parses error envelope)
  - `state.js`: `markAnswered(job)`, `isAnswered(job)` (persisted in `localStorage` keyed by `job.id + "|" + job.started + "|" + intakeCount`, automatically invalidated if job leaves `needs-info` or intake count increments)
  - `inspector.js`: `appendToFeedback(snippet)` (exported hook so PR 4's Diff Viewer can click-a-line to quote `` `path:line`: `` directly into the active feedback textarea!) and `setReviewedDiffSha(jobId, sha)` (hook for PR 4's SHA pinning)

- [ ] **Step 1: Add authenticated `postApi` and answered-state helpers**
  - `api.js`: `postApi(path, payload)` attaches `X-Factory-Token` and surfaces clean error messages.
  - `state.js`: `markAnswered` / `isAnswered` helpers for comment-only `needs-info` replies.

- [ ] **Step 2: Build Inspector Action Bar and native `<dialog>` confirmation modals**
  - In `inspector.js`, render Action Bar only when `capabilities.writable` and job stage is `needs-human` or `needs-info`:
    - `needs-human`: labeled `<textarea>` for feedback, **Send Feedback to Build**, **Reject Job** (opens native `<dialog>` with `autofocus` on Cancel + required reason field), and **Approve & Merge PR #N** (shown when `job.pr` is set; opens native `<dialog>` displaying PR #, branch, `merge_method`, and optional reviewed `head_sha` when provided by PR 4).
    - `needs-info`: labeled `<textarea>` for answer, **Post Answer to Issue** (calls `/api/jobs/<id>/answer`, calls `markAnswered(job)`, shows *"Answered — ready for `/factory run`"* badge), and **Reject Job**.
  - Export `appendToFeedback(snippet)` and `setReviewedDiffSha(jobId, sha)` for PR 4.
  - In `pipeline.js`: demote `needs-info` jobs where `isAnswered(job)` is true from urgent escalation count/chip to a quiet "Answered" status pill (auto-cleared once job leaves `needs-info`).
  - In `app.js`: render live `running / capabilities.concurrency` in the rail's slot gauge.

- [ ] **Step 3: Syntax check, Python tests, and local API smoke test**
  - Run: `PATH="$HOME/.local/share/mise/installs/node/lts/bin:$PATH" node --check template/factory/dashboard/*.js`
  - Run: `(cd template && python3 -m unittest discover -s factory/tests -v)`
  - Expected: All tests pass, zero syntax errors.

- [ ] **Step 4: Commit**
  - Commit PR 2 frontend changes on `dashboard/pr2-local-api-actions`.

---

## PR 3: Backlog, Priority/Sprint Editor & Repo Intake (`dashboard/pr3-backlog-intake`)

### Task 6: Read-Only `job queue --json`, Priority Clearing, `job issues --other --json`, and `job enqueue`

**Files:**
- Modify: `template/factory/bin/job`
- Modify: `template/factory/tests/test_board.py`
- Modify: `template/factory/tests/test_job.py`

**Interfaces:**
- Consumes: `job.peek_jobs`, `job.queue_issues`, `job.board_entries`, `job.board_sprints`, `job.current_sprint`, `job.board_rank`, `job.board_set`, `job.dependencies`, `job.dependency_action`, `job.label`, `job.api_pages`
- Produces:
  - `job.compute_queue(issues, jobs, entries, current, read_only=False)` shared by CLI `cmd_queue()` and `cmd_queue_json()`
  - `job queue --json` (strictly read-only: uses `peek_jobs()`, acquires no `.lock` files, mutates no jobs/issues/branches)
  - `job board set <issue> --priority none` (clears priority: `None` on GitHub Projects v2, removes `label_prefix*` labels on Gitea)
  - `job issues --other --json` (lists up to 200 open non-PR repo issues without `LABELS["queue"]`, sorted by number descending)
  - `job enqueue <issue>` (adds `LABELS["queue"]` to an open non-PR issue, idempotent)

- [ ] **Step 1: Write failing tests in `test_board.py` and `test_job.py`**
  - In `test_board.py`:
    - `test_board_set_priority_none_clears_github_and_gitea`
    - `test_queue_json_returns_exact_order_sprints_and_holds`
    - `test_queue_json_is_strictly_read_only_even_when_job_locked` (holds an exclusive lock on a job's `.lock` file and verifies `job queue --json` succeeds immediately without blocking, without advancing merged PRs, and without closing split parents).
  - In `test_job.py`:
    - `test_issues_other_json_excludes_queue_label_and_prs_and_caps_200`
    - `test_enqueue_adds_queue_label_idempotently_and_refuses_pr_or_closed`

- [ ] **Step 2: Run focused tests to confirm RED**
  - Run: `(cd template && python3 -m unittest factory.tests.test_board factory.tests.test_job -v)`
  - Expected: FAIL on new tests.

- [ ] **Step 3: Implement in `template/factory/bin/job`**
  - Refactor `cmd_queue()` to share pure queue row computation with `cmd_queue_json()` (in read-only mode, `split_parent` check reports status without closing the parent issue, and `peek_jobs()` is used with zero lock acquisition or `advance()` calls).
  - Extend `board_set()` and `cmd_board()` so `--priority none` passes `priority=False` (distinct from `None` meaning "leave unchanged"), setting `{"id": ..., "value": None}` on GitHub Projects v2 and removing all `label_prefix*` labels on Gitea.
  - Implement `cmd_issues_other()` (`issues?state=open&per_page=100`, capped at 200 non-PR non-queue issues sorted newest first) and `cmd_enqueue(number)`.

- [ ] **Step 4: Run tests to verify GREEN**
  - Run: `(cd template && python3 -m unittest discover -s factory/tests -v)`
  - Expected: All tests pass.

- [ ] **Step 5: Commit**
  - Commit on branch `dashboard/pr3-backlog-intake` (branched from `dashboard/pr2-local-api-actions`).

---

### Task 7: Backlog & Repo Intake API Endpoints + Cache

**Files:**
- Modify: `template/factory/bin/dashboard_api.py`
- Modify: `template/factory/tests/test_dashboard_api.py`

**Interfaces:**
- Consumes: `job queue --json`, `job issues --other --json`, `job board set`, `job board roll`, `job issue`, `job enqueue`
- Produces:
  - `GET /api/backlog` (`?refresh=1` bypasses 15s TTL cache)
  - `GET /api/issues/other` (`?refresh=1` bypasses 15s TTL cache)
  - `POST /api/backlog/<issue>/board` (`{"priority"?, "sprint"?}`) -> invalidates backlog cache
  - `POST /api/backlog/roll` (`{}`) -> invalidates backlog cache
  - `POST /api/issues` (`{"title", "body"}`) -> returns `201 Created` `{"ok": true, "number": <int>}`, invalidates backlog cache
  - `POST /api/issues/<issue>/enqueue` (`{}`) -> invalidates backlog & other-issues caches

- [ ] **Step 1: Write failing tests in `template/factory/tests/test_dashboard_api.py`**
  - Test `/api/backlog` caches within 15s TTL (second call doesn't re-invoke runner), `?refresh=1` bypasses cache, and any `POST` to `/board`, `/roll`, `/issues`, `/enqueue` invalidates cache immediately.
  - Test `/api/issues/other` returns list and respects cache/invalidation.
  - Test input validation (non-numeric issue, empty title on `/api/issues`, invalid priority/sprint types, missing both priority & sprint on `/board`).

- [ ] **Step 2: Run focused tests to confirm RED**
  - Run: `(cd template && python3 -m unittest factory.tests.test_dashboard_api -v)`
  - Expected: FAIL (`404` on new routes).

- [ ] **Step 3: Implement endpoints and thread-safe 15s TTL cache in `dashboard_api.py`**
  - Use a `threading.Lock` around a simple `{key: (expires_monotonic, data)}` cache dict.
  - Validate issue numbers (`^\d+$`, positive int), non-empty `title` for `/api/issues`, and forward `--priority` / `--sprint` flags cleanly to `job board set`.

- [ ] **Step 4: Run tests to verify GREEN**
  - Run: `(cd template && python3 -m unittest discover -s factory/tests -v)`
  - Expected: All tests pass.

- [ ] **Step 5: Commit**
  - Commit on `dashboard/pr3-backlog-intake`.

---

### Task 8: Backlog, Priority/Sprint Editor & Repo Intake Frontend

**Files:**
- Create: `template/factory/dashboard/backlog.js`
- Modify: `template/factory/dashboard/api.js`
- Modify: `template/factory/dashboard/state.js`
- Modify: `template/factory/dashboard/pipeline.js`
- Modify: `template/factory/dashboard/app.js`
- Modify: `template/factory/dashboard/styles.css`

**Interfaces:**
- Consumes: `/api/backlog`, `/api/issues/other`, `/api/backlog/<issue>/board`, `/api/backlog/roll`, `/api/issues`, `/api/issues/<issue>/enqueue`, `app.registerRouteRenderer("backlog", ...)`
- Produces:
  - `backlog.js`: `renderBacklogView(container, state, handlers)` with **Factory Queue** sub-tab (inline Priority & Sprint `<select>` controls with optimistic busy indicator & rollback on error, dependency/deferred/linked-job badges, **Roll Ended Sprints**, **Refresh**, **+ New Issue** native `<dialog>` modal) and **Other Repo Issues** sub-tab (search filter + **Add to Factory Queue** button).
  - Client-side live priority & sprint map (`state.boardByIssue`) used by `pipeline.js` and `inspector.js` to enrich matching Active Pipeline jobs whenever Backlog has been fetched.

- [ ] **Step 1: Add Backlog API methods and state handling**
  - `api.js`: `fetchBacklog(refresh)`, `fetchOtherIssues(refresh)`, `updateBoardItem(issue, patch)`, `rollSprints()`, `createIssue(title, body)`, `enqueueIssue(issue)`.
  - `state.js`: store `backlog`, `otherIssues`, `boardByIssue` (rebuilt from `backlog.items` whenever Backlog loads or updates).

- [ ] **Step 2: Build `backlog.js` and integrate with `app.js` & `pipeline.js`**
  - Show **Backlog & Intake** nav item when `capabilities.writable` is true; fetch `/api/backlog` lazily on tab activation (never on the 5s background poll).
  - Clean fallback when `backlog.board_enabled === false`: shows ordered queue, dependencies, linked jobs, `+ New Issue`, and **Other Repo Issues**, with Priority/Sprint controls hidden and a concise notice explaining how to enable `board` in `factory/config.json`.
  - Enrich Active Pipeline table/board cards and Inspector header with live `priority` & `sprint` badges from `state.boardByIssue` when available.

- [ ] **Step 3: Syntax check and full test suite**
  - Run: `PATH="$HOME/.local/share/mise/installs/node/lts/bin:$PATH" node --check template/factory/dashboard/*.js`
  - Run: `(cd template && python3 -m unittest discover -s factory/tests -v)`
  - Expected: All tests pass, zero syntax errors.

- [ ] **Step 4: Commit**
  - Commit PR 3 frontend changes on `dashboard/pr3-backlog-intake`.

---

## PR 4: Diff Viewer & `Where to look` Integration (`dashboard/pr4-diff-viewer`)

### Task 9: `gitea.raw()` & `job diff <job> --json`

**Files:**
- Modify: `template/factory/bin/gitea.py`
- Modify: `template/factory/bin/job`
- Modify: `template/factory/tests/test_gitea.py`
- Modify: `template/factory/tests/test_job.py`

**Interfaces:**
- Consumes: `job.peek`, `job.BASE`, `job.WHERE_ENTRY`, `job.section`, `job.GITEA`, `job.FORGE`, `job.repo`, `job.gh`, `job.api_json`, `gitea.TOKEN_ENV`
- Produces:
  - `gitea.raw(url, path, accept="text/plain") -> str`: authenticated raw-text GET against `<url>/api/v1/<path>`
  - `job.parse_unified_diff(text, max_bytes=1 << 20) -> dict`: returns `{"files": [...], "truncated": bool, "total_additions": int, "total_deletions": int}`
  - `job.cmd_diff(arg, as_json=True)` and CLI route `job diff <job> --json` returning:
    `{"job_id", "source": "worktree"|"pr"|"none", "head_sha": str|None, "base_branch": str, "truncated": bool, "total_additions": int, "total_deletions": int, "files": [...], "where_to_look": [{"path", "start", "end", "what"}]}`

- [ ] **Step 1: Write failing tests in `test_gitea.py` and `test_job.py`**
  - In `test_gitea.py`: `test_raw_fetches_plain_diff_text_with_auth_header_and_maps_http_errors`.
  - In `test_job.py`: add `DiffTest` covering:
    - `test_diff_from_local_worktree_parses_hunks_and_where_to_look` (real temp git repo + worktree with added/modified/deleted/renamed files and `pr.md` `## Where to look`).
    - `test_diff_falls_back_to_github_and_gitea_pr_diff_when_worktree_missing`.
    - `test_diff_handles_binary_files_and_truncates_over_1mib` (verifies `binary: true` and `truncated: true` with valid structured output).
    - `test_diff_returns_source_none_when_no_worktree_and_no_pr`.

- [ ] **Step 2: Run focused tests to confirm RED**
  - Run: `(cd template && python3 -m unittest factory.tests.test_gitea factory.tests.test_job.DiffTest -v)`
  - Expected: FAIL (`AttributeError` / `bad arguments: diff`).

- [ ] **Step 3: Implement `gitea.raw()`, `parse_unified_diff()`, and `cmd_diff()`**
  - `gitea.raw(url, path, accept="text/plain")`: mirrors `gitea.request` auth/timeout/error formatting without `json.loads`.
  - `parse_unified_diff(text, max_bytes=1 << 20)`: parses `diff --git` blocks, `rename from`/`rename to`, `new file mode`/`deleted file mode`, `Binary files ... differ`, `@@ -a,b +c,d @@` hunks with accurate `old_no` and `new_no` line numbers; stops parsing hunks once byte budget exceeds `max_bytes` while setting `truncated = True` and keeping file headers.
  - `cmd_diff`: tries local worktree `git -C <wt> -c core.quotePath=false diff --no-color -U3 origin/{BASE}...HEAD` + `git -C <wt> rev-parse HEAD`; falls back to forge PR raw diff + `pulls/{pr}` `head.sha`; parses `pr.md`'s `## Where to look` using `WHERE_ENTRY` (silently skipping malformed lines so a work-in-progress `pr.md` never breaks diff viewing).

- [ ] **Step 4: Run tests to verify GREEN**
  - Run: `(cd template && python3 -m unittest discover -s factory/tests -v)`
  - Expected: All tests pass.

- [ ] **Step 5: Commit**
  - Commit on branch `dashboard/pr4-diff-viewer` (branched from `dashboard/pr3-backlog-intake`).

---

### Task 10: Diff API Endpoint

**Files:**
- Modify: `template/factory/bin/dashboard_api.py`
- Modify: `template/factory/tests/test_dashboard_api.py`

**Interfaces:**
- Consumes: `job diff <id> --json`
- Produces: `GET /api/jobs/<id>/diff`

- [ ] **Step 1: Write failing test in `test_dashboard_api.py`**
  - Test `GET /api/jobs/001-a/diff` dispatches `["diff", "001-a", "--json"]`, returns `200` JSON, rejects invalid job id with `404`/`400`, and maps missing job to `404`.

- [ ] **Step 2: Run focused test to confirm RED**
  - Run: `(cd template && python3 -m unittest factory.tests.test_dashboard_api -v)`
  - Expected: FAIL (`404`).

- [ ] **Step 3: Implement `GET /api/jobs/<id>/diff` in `dashboard_api.py`**
  - Validate `job_id` against `JOB_ID`, invoke `run_job(["diff", job_id, "--json"], timeout=60)`, return parsed JSON.

- [ ] **Step 4: Run tests to verify GREEN**
  - Run: `(cd template && python3 -m unittest discover -s factory/tests -v)`
  - Expected: All tests pass.

- [ ] **Step 5: Commit**
  - Commit on `dashboard/pr4-diff-viewer`.

---

### Task 11: Diff Viewer Frontend (`diff.js`) & Docs Polish

**Files:**
- Create: `template/factory/dashboard/diff.js`
- Modify: `template/factory/dashboard/api.js`
- Modify: `template/factory/dashboard/inspector.js`
- Modify: `template/factory/dashboard/app.js`
- Modify: `template/factory/dashboard/styles.css`
- Modify: `README.md`, `INSTALL.md`

**Interfaces:**
- Consumes: `GET /api/jobs/<id>/diff`, `inspector.registerDiffRenderer(fn)`, `inspector.appendToFeedback(snippet)`, `inspector.setReviewedDiffSha(jobId, sha)`
- Produces:
  - `diff.js`: `renderDiffPanel(container, job, state)` featuring:
    - Clickable `## Where to look` chips (selects file, scrolls to `start` line, highlights lines `start..end`).
    - File tree sidebar showing status (`A`/`M`/`D`/`R`), path, and `+add -del` counts.
    - Unified / Split diff toggle (persisted in `localStorage`), line numbers, safe `textContent` code rendering, binary & truncation banners.
    - Click any diff line to append `` `<path>:<line>`: `` to the Feedback composer (using `new_no ?? old_no`) and scroll/focus the feedback box when in `needs-human`.
    - Calls `setReviewedDiffSha(job.id, diff.head_sha)` as soon as diff loads so Approve & Merge pins `--sha` to the exact reviewed commit.

- [ ] **Step 1: Add `fetchJobDiff(jobId)` in `api.js` and build `diff.js`**
  - Implement clean, fast DOM rendering for Unified and side-by-side Split views (aligning deleted/added runs cleanly), `Where to look` highlight & scroll, click-line-to-quote, and `setReviewedDiffSha`.
  - Register `diff.js` with `inspector.registerDiffRenderer` in `app.js`; show the **Diff** tab in `store local` (and in `store serve`, show a concise read-only link to the PR's Files tab).

- [ ] **Step 2: Update `README.md` and `INSTALL.md`**
  - Document the new dashboard features (Backlog, Repo Intake, Human-in-the-Loop actions, Diff Viewer), `store local` vs `store serve`, `factory/dashboard/` + `factory/bin/dashboard_api.py` files in the install/upgrade instructions, and new `job` subcommands (`approve`, `enqueue`, `issues`, `diff`, `queue --json`, `board set --priority none`).

- [ ] **Step 3: Syntax check & full verification**
  - Run: `PATH="$HOME/.local/share/mise/installs/node/lts/bin:$PATH" node --check template/factory/dashboard/*.js`
  - Run: `(cd template && python3 -m unittest discover -s factory/tests -v)`
  - Verify end-to-end live server smoke test on `store local`.

- [ ] **Step 4: Commit**
  - Commit PR 4 frontend & docs changes on `dashboard/pr4-diff-viewer`.
