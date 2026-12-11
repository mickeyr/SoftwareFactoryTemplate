"""Local-only JSON API and security layer for `store local`.

Mounted exclusively by `factory/bin/store local` on 127.0.0.1; `store serve`
never imports or mounts this module. Every mutating action delegates to
`factory/bin/job` in a short-lived subprocess for lock isolation, fresh forge
state, and thread safety under `ThreadingHTTPServer`.
"""

import hmac
import json
import re
import secrets
import subprocess
import sys
import threading
import time
from pathlib import Path

MAX_BODY = 256 * 1024  # 256 KiB
DEFAULT_TIMEOUT = 60
CACHE_TTL = 15.0

JOB_ID_RE = re.compile(r"\d{3,}-[a-z0-9]+(?:-[a-z0-9]+)*", re.ASCII)
SHA_RE = re.compile(r"[0-9a-f]{40}")
ISSUE_NUM_RE = re.compile(r"[0-9]+")
JOB_ACTION_RE = re.compile(r"/api/jobs/([^/]+)/(feedback|reject|answer|approve)")
JOB_DIFF_RE = re.compile(r"/api/jobs/([^/]+)/diff")
BACKLOG_BOARD_RE = re.compile(r"/api/backlog/([^/]+)/board")
ISSUE_ENQUEUE_RE = re.compile(r"/api/issues/([^/]+)/enqueue")


class APIError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status
        self.message = message


def _send_json(handler, status, payload):
    body = json.dumps(payload).encode("utf-8")
    handler.send_response(status)
    handler.send_header("Content-Type", "application/json; charset=utf-8")
    handler.send_header("Cache-Control", "no-store")
    handler.send_header("Content-Length", str(len(body)))
    handler.end_headers()
    handler.wfile.write(body)


def _clean_job_error(res):
    raw = (res.stderr or res.stdout or "").strip()
    if raw.startswith("job: "):
        raw = raw[5:].strip()
    return raw or f"job exited with status {res.returncode}"


def _classify_job_error(msg):
    low = msg.lower()
    if re.search(r"\bno job\b", low) or "http 404" in low or "not found" in low:
        return 404
    if (
        "bad arguments:" in low
        or "invalid expected sha" in low
        or "no feedback on stdin" in low
        or "no reason on stdin" in low
        or "answer on stdin is empty" in low
        or "isn't one of " in low
        or "no sprint " in low
        or "unknown option in:" in low
        or "invalid issue number" in low
    ):
        return 400
    if (
        ("is in " in low and ", not " in low)
        or "not a legal transition" in low
        or ("concurrency " in low and " reached" in low)
        or "sha mismatch" in low
        or "has no pull request" in low
        or ", not open" in low
        or "http 409" in low
        or "not mergeable" in low
        or "conflict" in low
        or "isn't merged" in low
        or "the board is off" in low
        or "no current sprint" in low
        or "is a pull request, not an issue" in low
        or "was probably transferred" in low
    ):
        return 409
    return 502


def _wants_refresh(query):
    return any(v in ("1", "true") for v in (query.get("refresh") or []))


def _parse_issue_number(raw):
    if not ISSUE_NUM_RE.fullmatch(raw):
        raise APIError(400, "invalid issue number")
    num = int(raw)
    if num <= 0:
        raise APIError(400, "invalid issue number")
    return num


def _parse_json_object_stdout(res, label):
    try:
        parsed = json.loads(res.stdout)
    except ValueError:
        raise APIError(502, f"invalid JSON from job {label}")
    if not isinstance(parsed, dict):
        raise APIError(502, f"unexpected JSON payload from job {label}")
    return parsed


def _parse_board_field(body, key):
    if key not in body:
        return None
    val = body[key]
    if val is None:
        return "none"
    if not isinstance(val, str):
        raise APIError(400, f"{key} must be a string or null")
    cleaned = val.strip()
    if any(ch in cleaned for ch in ("\x00", "\r", "\n")):
        raise APIError(400, f"{key} contains invalid control characters")
    return cleaned if cleaned else "none"


class LocalAPI:
    """HTTP API handlers for `store local` with CSRF, Origin, and size guards."""

    def __init__(self, factory_dir, csrf_token=None, runner=None, clock=None):
        self.factory_dir = Path(factory_dir).resolve()
        self.csrf_token = csrf_token or secrets.token_hex(32)
        self.runner = runner or subprocess.run
        self.clock = clock or time.monotonic
        self._cache_lock = threading.Lock()
        self._caches = {}
        self._cache_epoch = 0
        self._cache_gen = {}

    def invalidate_caches(self, *keys):
        """Clear cached read responses (all keys when none specified) after a state-changing action."""
        with self._cache_lock:
            if not keys:
                self._caches.clear()
                self._cache_epoch += 1
            else:
                for key in keys:
                    self._caches.pop(key, None)
                    self._cache_gen[key] = self._cache_gen.get(key, 0) + 1

    def _cached_get(self, key, refresh, loader):
        with self._cache_lock:
            if not refresh:
                now = self.clock()
                entry = self._caches.get(key)
                if entry is not None and entry[0] > now:
                    return entry[1]
            token = (self._cache_epoch, self._cache_gen.get(key, 0))
        data = loader()
        expires = self.clock() + CACHE_TTL
        with self._cache_lock:
            if (self._cache_epoch, self._cache_gen.get(key, 0)) == token:
                self._caches[key] = (expires, data)
        return data

    def run_job(self, args, stdin_text=None, timeout=DEFAULT_TIMEOUT):
        """Invoke `factory/bin/job` in a subprocess (or via the injected runner)."""
        cmd = [sys.executable, str(self.factory_dir / "bin" / "job"), *args]
        return self.runner(
            cmd,
            input=stdin_text,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            cwd=str(self.factory_dir.parent),
        )

    def _exec_job(self, args, stdin_text=None, timeout=DEFAULT_TIMEOUT):
        try:
            res = self.run_job(args, stdin_text=stdin_text, timeout=timeout)
        except subprocess.TimeoutExpired:
            label = args[0] if args else "command"
            raise APIError(504, f"job {label} timed out after {timeout}s")
        except OSError as e:
            raise APIError(502, f"failed to run job command: {e}")
        if res.returncode != 0:
            msg = _clean_job_error(res)
            raise APIError(_classify_job_error(msg), msg)
        return res

    def _load_config(self):
        path = self.factory_dir / "config.json"
        try:
            if not path.is_file() or path.is_symlink():
                return {}
            if not path.resolve().is_relative_to(self.factory_dir):
                return {}
            data = json.loads(path.read_text(encoding="utf-8"))
            return data if isinstance(data, dict) else {}
        except (OSError, ValueError):
            return {}

    def _capabilities(self):
        cfg = self._load_config()
        raw_concurrency = cfg.get("concurrency")
        concurrency = raw_concurrency if type(raw_concurrency) is int and raw_concurrency > 0 else 1
        base_branch = cfg.get("base_branch") if isinstance(cfg.get("base_branch"), str) else "main"
        merge_method = cfg.get("merge_method") if isinstance(cfg.get("merge_method"), str) else "squash"

        raw_forge = cfg.get("forge") if isinstance(cfg.get("forge"), dict) else {}
        forge = {
            "type": raw_forge.get("type") if isinstance(raw_forge.get("type"), str) else "github",
            "url": raw_forge.get("url") if isinstance(raw_forge.get("url"), str) else "",
        }

        raw_board = cfg.get("board") if isinstance(cfg.get("board"), dict) else {}
        raw_priorities = raw_board.get("priorities") if isinstance(raw_board.get("priorities"), list) else []
        raw_deferred = raw_board.get("deferred") if isinstance(raw_board.get("deferred"), list) else []
        board = {
            "enabled": bool(raw_board.get("enabled", False)),
            "priorities": [p for p in raw_priorities if isinstance(p, str)],
            "deferred": [p for p in raw_deferred if isinstance(p, str)],
        }

        raw_labels = cfg.get("labels") if isinstance(cfg.get("labels"), dict) else {}
        labels = {k: v for k, v in raw_labels.items() if isinstance(k, str) and isinstance(v, str)}

        return {
            "writable": True,
            "csrf_token": self.csrf_token,
            "concurrency": concurrency,
            "base_branch": base_branch,
            "merge_method": merge_method,
            "forge": forge,
            "board": board,
            "labels": labels,
        }

    def _check_post_security(self, handler):
        port = handler.server.server_port
        origins = handler.headers.get_all("Origin") or []
        if len(origins) > 1:
            raise APIError(403, "multiple Origin headers are forbidden")
        if origins:
            allowed = (f"http://127.0.0.1:{port}", f"http://localhost:{port}")
            if origins[0].strip().lower() not in allowed:
                raise APIError(403, "forbidden Origin header")

        sfs_headers = handler.headers.get_all("Sec-Fetch-Site") or []
        if len(sfs_headers) > 1:
            raise APIError(403, "multiple Sec-Fetch-Site headers are forbidden")
        if sfs_headers and sfs_headers[0].strip().lower() != "same-origin":
            raise APIError(403, "forbidden Sec-Fetch-Site header")

        tokens = handler.headers.get_all("X-Factory-Token") or []
        if (
            len(tokens) != 1
            or not tokens[0]
            or not hmac.compare_digest(tokens[0].encode("utf-8"), self.csrf_token.encode("utf-8"))
        ):
            raise APIError(403, "missing or invalid X-Factory-Token")

    def _read_json_body(self, handler):
        ctype = (handler.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
        if ctype != "application/json":
            raise APIError(415, "Content-Type must be application/json")

        cl_headers = handler.headers.get_all("Content-Length") or []
        if not cl_headers:
            raise APIError(411, "Content-Length header is required")
        if len(cl_headers) > 1:
            raise APIError(400, "multiple Content-Length headers are not allowed")
        len_str = cl_headers[0].strip()
        if not re.fullmatch(r"\d+", len_str):
            raise APIError(400, "invalid Content-Length header")
        length = int(len_str)
        if length > MAX_BODY:
            handler.close_connection = True
            raise APIError(413, f"request body exceeds {MAX_BODY} bytes")

        raw = handler.rfile.read(length) if length > 0 else b""
        if len(raw) > MAX_BODY:
            raise APIError(413, f"request body exceeds {MAX_BODY} bytes")
        try:
            body = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            raise APIError(400, "request body must be valid UTF-8 JSON")
        if not isinstance(body, dict):
            raise APIError(400, "request body must be a JSON object")
        return body

    def _require_nonempty_str(self, body, key):
        val = body.get(key)
        if not isinstance(val, str) or not val.strip():
            raise APIError(400, f"{key} must be a non-empty string")
        return val.strip()

    def _read_job_json(self, job_id):
        jobs_dir = self.factory_dir / "jobs"
        job_dir = jobs_dir / job_id
        job_path = job_dir / "job.json"
        try:
            if (
                not jobs_dir.is_dir() or jobs_dir.is_symlink()
                or not job_dir.is_dir() or job_dir.is_symlink()
                or not job_path.is_file() or job_path.is_symlink()
            ):
                raise APIError(404, f"no job {job_id}")
            if not job_path.resolve().is_relative_to(jobs_dir.resolve()):
                raise APIError(404, f"no job {job_id}")
            data = json.loads(job_path.read_text(encoding="utf-8"))
        except APIError:
            raise
        except (OSError, ValueError):
            raise APIError(404, f"no job {job_id}")
        if not isinstance(data, dict):
            raise APIError(400, f"invalid job record for {job_id}")
        return data

    def _handle_feedback(self, job_id, body):
        text = self._require_nonempty_str(body, "text")
        res = self._exec_job(["feedback", job_id], stdin_text=text)
        self.invalidate_caches()
        return 200, {"ok": True, "id": job_id, "output": res.stdout.strip()}

    def _handle_reject(self, job_id, body):
        reason = self._require_nonempty_str(body, "reason")
        res = self._exec_job(["reject", job_id], stdin_text=reason)
        self.invalidate_caches()
        return 200, {"ok": True, "id": job_id, "output": res.stdout.strip()}

    def _handle_answer(self, job_id, body):
        text = self._require_nonempty_str(body, "text")
        job_data = self._read_job_json(job_id)
        issue = job_data.get("issue")
        if type(issue) is not int or issue <= 0:
            raise APIError(400, f"invalid issue number in job {job_id}")
        stage = job_data.get("stage")
        if stage != "needs-info":
            raise APIError(409, f"{job_id} is in {stage}, not needs-info")
        res = self._exec_job(["answer", str(issue)], stdin_text=text)
        self.invalidate_caches()
        comment_url = res.stdout.strip()
        return 200, {
            "ok": True,
            "id": job_id,
            "issue": issue,
            "comment_url": comment_url,
            "output": comment_url,
        }

    def _handle_approve(self, job_id, body):
        raw_sha = body.get("sha")
        args = ["approve", job_id]
        if raw_sha is not None:
            if not isinstance(raw_sha, str):
                raise APIError(400, "sha must be a 40-character hexadecimal string")
            sha = raw_sha.strip().lower()
            if not SHA_RE.fullmatch(sha):
                raise APIError(400, "sha must be a 40-character hexadecimal string")
            args.extend(["--sha", sha])
        args.append("--json")
        res = self._exec_job(args)
        self.invalidate_caches()
        out = res.stdout.strip()
        try:
            parsed = json.loads(out)
        except ValueError:
            parsed = None
        if isinstance(parsed, dict):
            return 200, {"ok": True, **parsed}
        return 200, {"ok": True, "id": job_id, "output": out}

    def _handle_backlog_get(self, refresh):
        def load():
            res = self._exec_job(["queue", "--json"])
            parsed = _parse_json_object_stdout(res, "queue")
            return {"ok": True, **parsed}

        return self._cached_get("backlog", refresh, load)

    def _handle_other_issues_get(self, refresh):
        def load():
            res = self._exec_job(["issues", "--other", "--json"])
            parsed = _parse_json_object_stdout(res, "issues")
            return {"ok": True, **parsed}

        return self._cached_get("other_issues", refresh, load)

    def _handle_job_diff(self, job_id):
        if not JOB_ID_RE.fullmatch(job_id):
            raise APIError(400, "invalid job id")
        res = self._exec_job(["diff", job_id, "--json"], timeout=DEFAULT_TIMEOUT)
        parsed = _parse_json_object_stdout(res, "diff")
        return {**parsed, "ok": True}

    def _handle_backlog_board(self, issue_raw, body):
        issue = _parse_issue_number(issue_raw)
        priority = _parse_board_field(body, "priority")
        sprint = _parse_board_field(body, "sprint")
        if priority is None and sprint is None:
            raise APIError(400, "at least one of priority or sprint is required")
        args = ["board", "set", str(issue)]
        if priority is not None:
            args.extend(["--priority", priority])
        if sprint is not None:
            args.extend(["--sprint", sprint])
        res = self._exec_job(args)
        self.invalidate_caches("backlog")
        return 200, {"ok": True, "issue": issue, "output": res.stdout.strip()}

    def _handle_backlog_roll(self):
        res = self._exec_job(["board", "roll"])
        self.invalidate_caches("backlog")
        return 200, {"ok": True, "output": res.stdout.strip()}

    def _handle_create_issue(self, body):
        title = self._require_nonempty_str(body, "title")
        if any(ch in title for ch in ("\x00", "\r", "\n")):
            raise APIError(400, "title must be a single-line string")
        raw_body = body.get("body")
        if raw_body is None:
            issue_body = ""
        elif isinstance(raw_body, str):
            issue_body = raw_body
        else:
            raise APIError(400, "body must be a string")
        res = self._exec_job(["issue", title], stdin_text=issue_body)
        out = res.stdout.strip()
        if not ISSUE_NUM_RE.fullmatch(out) or int(out) <= 0:
            raise APIError(502, f"unexpected output from job issue: {out!r}")
        self.invalidate_caches("backlog")
        return 201, {"ok": True, "number": int(out)}

    def _handle_enqueue_issue(self, issue_raw):
        issue = _parse_issue_number(issue_raw)
        res = self._exec_job(["enqueue", str(issue), "--json"])
        self.invalidate_caches("backlog", "other_issues")
        out = res.stdout.strip()
        try:
            parsed = json.loads(out)
        except ValueError:
            parsed = None
        if isinstance(parsed, dict):
            return 200, {"ok": True, **parsed}
        return 200, {"ok": True, "issue": issue, "output": out}

    def handle_get(self, handler, path, query):
        if not path.startswith("/api/"):
            return False
        try:
            if path == "/api/capabilities":
                _send_json(handler, 200, self._capabilities())
                return True
            if path == "/api/backlog":
                _send_json(handler, 200, self._handle_backlog_get(_wants_refresh(query)))
                return True
            if path == "/api/issues/other":
                _send_json(handler, 200, self._handle_other_issues_get(_wants_refresh(query)))
                return True
            if (diff_match := JOB_DIFF_RE.fullmatch(path)):
                _send_json(handler, 200, self._handle_job_diff(diff_match.group(1)))
                return True
            raise APIError(404, "not found")
        except APIError as e:
            _send_json(handler, e.status, {"ok": False, "error": e.message})
            return True

    def handle_post(self, handler, path, query):
        if not path.startswith("/api/"):
            return False
        try:
            self._check_post_security(handler)
            match = JOB_ACTION_RE.fullmatch(path)
            if match:
                job_id, action = match.groups()
                body = self._read_json_body(handler)
                if not JOB_ID_RE.fullmatch(job_id):
                    raise APIError(400, "invalid job id")
                if action == "feedback":
                    status, payload = self._handle_feedback(job_id, body)
                elif action == "reject":
                    status, payload = self._handle_reject(job_id, body)
                elif action == "answer":
                    status, payload = self._handle_answer(job_id, body)
                elif action == "approve":
                    status, payload = self._handle_approve(job_id, body)
                else:
                    raise APIError(404, "not found")
            elif (board_match := BACKLOG_BOARD_RE.fullmatch(path)):
                body = self._read_json_body(handler)
                status, payload = self._handle_backlog_board(board_match.group(1), body)
            elif path == "/api/backlog/roll":
                self._read_json_body(handler)
                status, payload = self._handle_backlog_roll()
            elif path == "/api/issues":
                body = self._read_json_body(handler)
                status, payload = self._handle_create_issue(body)
            elif (enqueue_match := ISSUE_ENQUEUE_RE.fullmatch(path)):
                self._read_json_body(handler)
                status, payload = self._handle_enqueue_issue(enqueue_match.group(1))
            else:
                raise APIError(404, "not found")
            _send_json(handler, status, payload)
            return True
        except APIError as e:
            _send_json(handler, e.status, {"ok": False, "error": e.message})
            return True
