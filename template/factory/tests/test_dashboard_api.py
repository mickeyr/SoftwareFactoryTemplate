"""Tests for factory/bin/dashboard_api.py and `store local` API mounting.

Run from the template directory:
  python3 -m unittest factory.tests.test_dashboard_api -v
"""

import http.client
import importlib.machinery
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path

FACTORY = Path(__file__).resolve().parents[1]
BIN = FACTORY / "bin"
if str(BIN) not in sys.path:
    sys.path.insert(0, str(BIN))

_store_loader = importlib.machinery.SourceFileLoader("factory_store_api_test", str(BIN / "store"))
store = importlib.util.module_from_spec(importlib.util.spec_from_loader("factory_store_api_test", _store_loader))
_store_loader.exec_module(store)

import dashboard_api  # noqa: E402


SAMPLE_CONFIG = {
    "concurrency": 3,
    "max_rounds": 3,
    "base_branch": "main",
    "merge_method": "squash",
    "forge": {"type": "github", "url": ""},
    "labels": {
        "queue": "factory",
        "needs_info": "factory:needs-info",
        "needs_human": "factory:needs-human",
        "completed": "factory:completed",
    },
    "board": {
        "enabled": True,
        "priorities": ["P0", "P1", "P2"],
        "deferred": ["P3"],
        "github_project": "secret-project-id",
        "fields": {"priority": "Priority", "sprint": "Iteration", "status": "Status"},
    },
    "protected_paths": ["factory/checks.sh", "factory/config.json"],
    "prices_usd_per_mtok": {
        "claude-opus-5-5": {"input": 4.0, "output": 20.0},
    },
}


def make_job(job_id, issue=12, stage="needs-human", pr=42):
    return {
        "id": job_id,
        "issue": issue,
        "title": f"Job {job_id}",
        "issue_url": f"https://github.com/o/r/issues/{issue}",
        "pr": pr,
        "pr_url": f"https://github.com/o/r/pull/{pr}" if pr else None,
        "branch": f"factory/{job_id}",
        "worktree": "/nonexistent",
        "stage": stage,
        "round": 1,
        "round_limit": 3,
        "intake": None,
        "agents": None,
        "gate": None,
        "reviews": {},
        "cost_usd": 0.0,
        "cost_known": False,
        "started": "2026-01-01T00:00:00Z",
        "ended": None,
    }


class LocalAPITest(unittest.TestCase):

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.factory = self.root / "factory"
        (self.factory / "bin").mkdir(parents=True)
        (self.factory / "jobs").mkdir(parents=True)
        (self.factory / "dashboard.html").write_text("<html>dashboard</html>", encoding="utf-8")
        (self.factory / "config.json").write_text(json.dumps(SAMPLE_CONFIG, indent=2), encoding="utf-8")

        self.write_job("001-a", issue=12, stage="needs-human", pr=42)
        self.write_job("002-b", issue=19, stage="needs-info", pr=None)
        self.write_job("003-c", issue=25, stage="build", pr=None)

        self.calls = []
        self.next_result = None
        self.next_exc = None

        def stub_runner(cmd, **kwargs):
            self.calls.append((cmd, kwargs))
            if self.next_exc is not None:
                exc = self.next_exc
                self.next_exc = None
                raise exc
            if self.next_result is not None:
                res = self.next_result
                self.next_result = None
                return res
            return subprocess.CompletedProcess(cmd, 0, stdout="ok\n", stderr="")

        self.token = "a" * 64
        self.now = [100.0]
        self.api = dashboard_api.LocalAPI(
            self.factory,
            csrf_token=self.token,
            runner=stub_runner,
            clock=lambda: self.now[0],
        )
        self.server = store.listen(0, self.factory, api=self.api)
        self.port = self.server.server_port
        self.host = f"127.0.0.1:{self.port}"
        threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def write_job(self, job_id, **fields):
        d = self.factory / "jobs" / job_id
        d.mkdir(parents=True, exist_ok=True)
        (d / "job.json").write_text(json.dumps(make_job(job_id, **fields), indent=2), encoding="utf-8")

    def request(self, method, path, body=None, headers=None, host="DEFAULT", port=None,
                include_content_length=True):
        target_port = self.port if port is None else port
        conn = http.client.HTTPConnection("127.0.0.1", target_port, timeout=5)
        try:
            conn.putrequest(method, path, skip_host=True)
            if host == "DEFAULT":
                conn.putheader("Host", f"127.0.0.1:{target_port}")
            elif host is not None:
                conn.putheader("Host", host)
            raw_body = None
            if body is not None:
                raw_body = body.encode("utf-8") if isinstance(body, str) else body
            hdrs = dict(headers or {})
            if raw_body is not None and include_content_length and "Content-Length" not in hdrs:
                hdrs["Content-Length"] = str(len(raw_body))
            for k, v in hdrs.items():
                conn.putheader(k, v)
            conn.endheaders()
            if raw_body is not None:
                conn.send(raw_body)
            res = conn.getresponse()
            data = res.read()
            return res.status, res.headers, data
        finally:
            conn.close()

    def post_json(self, path, payload, headers=None, host="DEFAULT"):
        hdrs = {
            "Content-Type": "application/json",
            "X-Factory-Token": self.token,
            "Origin": f"http://127.0.0.1:{self.port}",
            "Sec-Fetch-Site": "same-origin",
        }
        if headers:
            for k, v in headers.items():
                if v is None:
                    hdrs.pop(k, None)
                else:
                    hdrs[k] = v
        raw = json.dumps(payload).encode("utf-8") if not isinstance(payload, (bytes, str)) else payload
        status, res_headers, data = self.request("POST", path, body=raw, headers=hdrs, host=host)
        parsed = json.loads(data.decode("utf-8")) if data.startswith(b"{") else None
        return status, res_headers, parsed, data

    def test_capabilities_returns_safe_subset_and_no_store(self):
        status, headers, data = self.request("GET", "/api/capabilities")
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("Cache-Control"), "no-store")
        self.assertEqual(headers.get("Content-Type"), "application/json; charset=utf-8")
        self.assertIsNone(headers.get("Access-Control-Allow-Origin"))

        body = json.loads(data.decode("utf-8"))
        self.assertEqual(body["writable"], True)
        self.assertEqual(body["csrf_token"], self.token)
        self.assertEqual(body["concurrency"], 3)
        self.assertEqual(body["base_branch"], "main")
        self.assertEqual(body["merge_method"], "squash")
        self.assertEqual(body["forge"], {"type": "github", "url": ""})
        self.assertEqual(body["board"], {"enabled": True, "priorities": ["P0", "P1", "P2"], "deferred": ["P3"]})
        self.assertEqual(body["labels"], SAMPLE_CONFIG["labels"])

        raw_text = data.decode("utf-8")
        self.assertNotIn("prices_usd_per_mtok", raw_text)
        self.assertNotIn("claude-opus-5-5", raw_text)
        self.assertNotIn("protected_paths", raw_text)
        self.assertNotIn("secret-project-id", raw_text)
        self.assertNotIn(str(self.factory), raw_text)

    def test_capabilities_refuses_foreign_host(self):
        for method in ("GET", "HEAD"):
            for host in (None, "", f"evil.example:{self.port}", f"127.0.0.1:{self.port}0"):
                status, _, _ = self.request(method, "/api/capabilities", host=host)
                self.assertEqual(status, 403, f"{method} host={host!r}")

    def test_capabilities_missing_config_uses_safe_defaults(self):
        (self.factory / "config.json").unlink()
        status, headers, data = self.request("GET", "/api/capabilities")
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("Cache-Control"), "no-store")
        body = json.loads(data.decode("utf-8"))
        self.assertTrue(body["writable"])
        self.assertEqual(body["csrf_token"], self.token)
        self.assertEqual(body["forge"], {"type": "github", "url": ""})
        self.assertEqual(body["board"]["enabled"], False)

    def test_post_security_matrix(self):
        path = "/api/jobs/001-a/feedback"

        # Foreign / missing Host -> 403
        for host in (None, "", f"evil.example:{self.port}", "127.0.0.1"):
            status, _, _, _ = self.post_json(path, {"text": "hi"}, host=host)
            self.assertEqual(status, 403, f"host={host!r}")

        # Missing or wrong X-Factory-Token -> 403
        status, _, body, _ = self.post_json(path, {"text": "hi"}, headers={"X-Factory-Token": None})
        self.assertEqual(status, 403)
        self.assertEqual(body["ok"], False)

        status, _, body, _ = self.post_json(path, {"text": "hi"}, headers={"X-Factory-Token": "wrong"})
        self.assertEqual(status, 403)
        self.assertEqual(body["ok"], False)

        # Non-ASCII X-Factory-Token (decoded as iso-8859-1 by http.server) -> 403, not 500/TypeError
        status, _, body, _ = self.post_json(path, {"text": "hi"}, headers={"X-Factory-Token": "bad-tok\xe9n"})
        self.assertEqual(status, 403)
        self.assertEqual(body["ok"], False)

        # Foreign Origin -> 403
        for origin in ("https://evil.example", "http://evil.example", f"http://127.0.0.1:{self.port + 1}", "null", ""):
            status, _, body, _ = self.post_json(path, {"text": "hi"}, headers={"Origin": origin})
            self.assertEqual(status, 403, f"origin={origin!r}")
            self.assertEqual(body["ok"], False)

        # Cross-site Sec-Fetch-Site -> 403
        for sfs in ("cross-site", "same-site", "none"):
            status, _, body, _ = self.post_json(path, {"text": "hi"}, headers={"Sec-Fetch-Site": sfs})
            self.assertEqual(status, 403, f"Sec-Fetch-Site={sfs!r}")
            self.assertEqual(body["ok"], False)

        # Wrong Content-Type -> 415
        for ctype in ("text/plain", "application/x-www-form-urlencoded", None):
            status, _, body, _ = self.post_json(path, {"text": "hi"}, headers={"Content-Type": ctype})
            self.assertEqual(status, 415, f"Content-Type={ctype!r}")
            self.assertEqual(body["ok"], False)

        # Body > 256 KiB -> 413
        oversized = json.dumps({"text": "x" * (256 * 1024 + 1)}).encode("utf-8")
        status, _, body, _ = self.post_json(path, oversized)
        self.assertEqual(status, 413)
        self.assertEqual(body["ok"], False)

        # Missing Content-Length -> 411
        status, _, data = self.request(
            "POST",
            path,
            body=b'{"text":"hi"}',
            headers={
                "Content-Type": "application/json",
                "X-Factory-Token": self.token,
            },
            include_content_length=False,
        )
        self.assertEqual(status, 411)
        self.assertEqual(json.loads(data.decode("utf-8"))["ok"], False)

        # Invalid Content-Length -> 400
        status, _, data = self.request(
            "POST",
            path,
            body=b"",
            headers={
                "Content-Type": "application/json",
                "X-Factory-Token": self.token,
                "Content-Length": "abc",
            },
        )
        self.assertEqual(status, 400)

        # Invalid JSON and non-object JSON -> 400
        status, _, body, _ = self.post_json(path, b"{not json")
        self.assertEqual(status, 400)
        self.assertEqual(body["ok"], False)

        status, _, body, _ = self.post_json(path, b'["array"]')
        self.assertEqual(status, 400)
        self.assertEqual(body["ok"], False)

        # Invalid job_id -> 404 or 400
        for bad_path in (
            "/api/jobs/../etc/feedback",
            "/api/jobs/..%2Fetc/feedback",
            "/api/jobs/bad_id/feedback",
            "/api/jobs/12-short/feedback",
            "/api/jobs/../feedback",
        ):
            status, _, body, _ = self.post_json(bad_path, {"text": "hi"})
            self.assertIn(status, (400, 404), f"path={bad_path!r}")
            self.assertEqual(body["ok"], False)

        # Runner must never have been invoked for any rejected request
        self.assertEqual(self.calls, [])

    def test_post_accepts_localhost_origin_and_charset_content_type(self):
        status, _, body, _ = self.post_json(
            "/api/jobs/001-a/feedback",
            {"text": "Looks good, tweak spacing"},
            headers={
                "Origin": f"http://LocalHost:{self.port}",
                "Content-Type": "application/json; charset=utf-8",
            },
            host=f"localhost:{self.port}",
        )
        self.assertEqual(status, 200)
        self.assertEqual(body["ok"], True)
        self.assertEqual(len(self.calls), 1)

    def test_feedback_dispatches_to_job(self):
        self.next_result = subprocess.CompletedProcess([], 0, stdout="001-a: feedback-1.md, round 2\n", stderr="")
        status, headers, body, _ = self.post_json("/api/jobs/001-a/feedback", {"text": "  Add a unit test  "})
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("Cache-Control"), "no-store")
        self.assertEqual(body, {"ok": True, "id": "001-a", "output": "001-a: feedback-1.md, round 2"})
        self.assertEqual(len(self.calls), 1)
        cmd, kwargs = self.calls[0]
        self.assertEqual(cmd, [sys.executable, str(self.factory / "bin" / "job"), "feedback", "001-a"])
        self.assertEqual(kwargs["input"], "Add a unit test")

        # Empty / whitespace / non-string text -> 400
        for bad in ({"text": ""}, {"text": "   \n"}, {"text": 42}, {}):
            status, _, body, _ = self.post_json("/api/jobs/001-a/feedback", bad)
            self.assertEqual(status, 400, bad)
            self.assertEqual(body["ok"], False)
        self.assertEqual(len(self.calls), 1)

    def test_reject_dispatches_to_job(self):
        self.next_result = subprocess.CompletedProcess([], 0, stdout="001-a: rejected\n", stderr="")
        status, _, body, _ = self.post_json("/api/jobs/001-a/reject", {"reason": "  Superseded by #99  "})
        self.assertEqual(status, 200)
        self.assertEqual(body, {"ok": True, "id": "001-a", "output": "001-a: rejected"})
        cmd, kwargs = self.calls[0]
        self.assertEqual(cmd, [sys.executable, str(self.factory / "bin" / "job"), "reject", "001-a"])
        self.assertEqual(kwargs["input"], "Superseded by #99")

        # Empty / missing reason -> 400
        for bad in ({"reason": ""}, {"reason": "  "}, {"reason": None}, {}):
            status, _, body, _ = self.post_json("/api/jobs/001-a/reject", bad)
            self.assertEqual(status, 400, bad)
            self.assertEqual(body["ok"], False)
        self.assertEqual(len(self.calls), 1)

    def test_answer_resolves_issue_and_requires_needs_info(self):
        url = "https://github.com/o/r/issues/19#issuecomment-555"
        self.next_result = subprocess.CompletedProcess([], 0, stdout=url + "\n", stderr="")
        status, _, body, _ = self.post_json("/api/jobs/002-b/answer", {"text": "  Use PostgreSQL 16  "})
        self.assertEqual(status, 200)
        self.assertEqual(body["ok"], True)
        self.assertEqual(body["id"], "002-b")
        self.assertEqual(body["issue"], 19)
        self.assertEqual(body["comment_url"], url)
        cmd, kwargs = self.calls[0]
        self.assertEqual(cmd, [sys.executable, str(self.factory / "bin" / "job"), "answer", "19"])
        self.assertEqual(kwargs["input"], "Use PostgreSQL 16")

        # Non-needs-info job -> 409 without invoking runner
        status, _, body, _ = self.post_json("/api/jobs/003-c/answer", {"text": "Answer"})
        self.assertEqual(status, 409)
        self.assertEqual(body["ok"], False)
        self.assertIn("needs-info", body["error"])

        # Missing job -> 404 without invoking runner
        status, _, body, _ = self.post_json("/api/jobs/999-missing/answer", {"text": "Answer"})
        self.assertEqual(status, 404)
        self.assertEqual(body["ok"], False)

        # Empty text -> 400
        status, _, body, _ = self.post_json("/api/jobs/002-b/answer", {"text": "   "})
        self.assertEqual(status, 400)
        self.assertEqual(body["ok"], False)
        self.assertEqual(len(self.calls), 1)

    @unittest.skipIf(os.name == "nt", "creating symlinks requires privileges on Windows")
    def test_answer_rejects_symlinked_job_json(self):
        outside = self.root / "outside.json"
        outside.write_text(json.dumps(make_job("004-d", issue=77, stage="needs-info", pr=None)), encoding="utf-8")
        d = self.factory / "jobs" / "004-d"
        d.mkdir(parents=True)
        (d / "job.json").symlink_to(outside)
        status, _, body, _ = self.post_json("/api/jobs/004-d/answer", {"text": "Answer"})
        self.assertEqual(status, 404)
        self.assertEqual(body["ok"], False)
        self.assertEqual(self.calls, [])

    def test_approve_without_and_with_sha(self):
        payload_out = {
            "id": "001-a",
            "pr": 42,
            "sha": "a" * 40,
            "merged": True,
            "already_merged": False,
            "stage": "merged",
        }
        self.next_result = subprocess.CompletedProcess([], 0, stdout=json.dumps(payload_out) + "\n", stderr="")
        status, _, body, _ = self.post_json("/api/jobs/001-a/approve", {})
        self.assertEqual(status, 200)
        self.assertEqual(body, {"ok": True, **payload_out})
        cmd, kwargs = self.calls[0]
        self.assertEqual(cmd, [sys.executable, str(self.factory / "bin" / "job"), "approve", "001-a", "--json"])
        self.assertIsNone(kwargs["input"])

        self.next_result = subprocess.CompletedProcess([], 0, stdout=json.dumps(payload_out) + "\n", stderr="")
        status, _, body, _ = self.post_json("/api/jobs/001-a/approve", {"sha": "A" * 40})
        self.assertEqual(status, 200)
        self.assertEqual(body["ok"], True)
        cmd, _ = self.calls[1]
        self.assertEqual(
            cmd,
            [sys.executable, str(self.factory / "bin" / "job"), "approve", "001-a", "--sha", "a" * 40, "--json"],
        )

        # Invalid SHA -> 400
        for bad_sha in ("", "abc123", "z" * 40, 12345, "--json"):
            status, _, body, _ = self.post_json("/api/jobs/001-a/approve", {"sha": bad_sha})
            self.assertEqual(status, 400, bad_sha)
            self.assertEqual(body["ok"], False)
        self.assertEqual(len(self.calls), 2)

    def test_error_mapping_from_job_subprocess(self):
        cases = [
            ("job: 001-a is in build, not needs-human\n", 409),
            ("job: concurrency 3 reached; running: 001-a, 002-b, 003-c\n", 409),
            ("job: PR #42 head SHA mismatch: expected aaa, got bbb\n", 409),
            ("job: 001-a has no pull request\n", 409),
            ("job: no job 001-a\n", 404),
            ("job: `gh api repos/o/r/pulls/42` failed: HTTP 404 Not Found\n", 404),
            ("job: `gh api repos/o/r/pulls/42/merge` failed: HTTP 500 Internal Server Error\n", 502),
            ("job: invalid expected SHA 'bad'\n", 400),
        ]
        for stderr, expected_status in cases:
            with self.subTest(stderr=stderr, expected_status=expected_status):
                self.next_result = subprocess.CompletedProcess([], 1, stdout="", stderr=stderr)
                status, headers, body, _ = self.post_json("/api/jobs/001-a/approve", {})
                self.assertEqual(status, expected_status)
                self.assertEqual(headers.get("Cache-Control"), "no-store")
                self.assertEqual(body["ok"], False)
                self.assertTrue(body["error"])
                self.assertFalse(body["error"].startswith("job: "))

    def test_timeout_maps_to_504(self):
        self.next_exc = subprocess.TimeoutExpired(["job", "approve", "001-a"], 60)
        status, _, body, _ = self.post_json("/api/jobs/001-a/approve", {})
        self.assertEqual(status, 504)
        self.assertEqual(body["ok"], False)
        self.assertIn("timed out", body["error"].lower())

    def test_invalidate_caches_called_on_mutation(self):
        called = []
        real_invalidate = self.api.invalidate_caches

        def spy():
            called.append(True)
            real_invalidate()

        self.api.invalidate_caches = spy
        status, _, body, _ = self.post_json("/api/jobs/001-a/feedback", {"text": "Ship it"})
        self.assertEqual(status, 200)
        self.assertEqual(body["ok"], True)
        self.assertEqual(called, [True])

    def test_unknown_api_routes_return_404(self):
        status, _, data = self.request("GET", "/api/unknown")
        self.assertEqual(status, 404)
        self.assertEqual(json.loads(data.decode("utf-8"))["ok"], False)

        status, _, body, _ = self.post_json("/api/unknown", {})
        self.assertEqual(status, 404)
        self.assertEqual(body["ok"], False)

    def test_job_id_pattern_matches_store(self):
        self.assertEqual(dashboard_api.JOB_ID_RE.pattern, store.JOB_ID)

    def test_serve_mode_without_api_blocks_api_endpoints(self):
        ro_server = store.listen(0, self.factory)
        ro_port = ro_server.server_port
        threading.Thread(target=ro_server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()
        self.addCleanup(ro_server.server_close)
        self.addCleanup(ro_server.shutdown)

        # Static asset still served
        status, _, data = self.request("GET", "/dashboard.html", port=ro_port)
        self.assertEqual(status, 200)
        self.assertEqual(data, b"<html>dashboard</html>")

        # GET /api/capabilities -> 404
        status, _, _ = self.request("GET", "/api/capabilities", port=ro_port)
        self.assertEqual(status, 404)

        # GET /api/backlog, /api/issues/other, and /api/jobs/001-a/diff -> 404
        status, _, _ = self.request("GET", "/api/backlog", port=ro_port)
        self.assertEqual(status, 404)
        status, _, _ = self.request("GET", "/api/issues/other", port=ro_port)
        self.assertEqual(status, 404)
        status, _, _ = self.request("GET", "/api/jobs/001-a/diff", port=ro_port)
        self.assertEqual(status, 404)

        # POST /api/* -> 405 (or 404)
        status, _, _ = self.request(
            "POST",
            "/api/jobs/001-a/feedback",
            body=b'{"text":"hi"}',
            headers={"Content-Type": "application/json"},
            port=ro_port,
        )
        self.assertIn(status, (404, 405))

        # Foreign host on POST in serve mode -> 403
        status, _, _ = self.request(
            "POST",
            "/api/jobs/001-a/feedback",
            body=b'{"text":"hi"}',
            headers={"Content-Type": "application/json"},
            host=f"evil.example:{ro_port}",
            port=ro_port,
        )
        self.assertEqual(status, 403)

    def _prime_backlog_and_other_caches(self):
        backlog_payload = {
            "board_enabled": True,
            "priorities": ["P0", "P1", "P2"],
            "deferred": ["P3"],
            "concurrency": 3,
            "running_count": 1,
            "current_sprint": {"id": "s1", "title": "Sprint 1", "start": "2026-12-01", "end": "2026-12-15"},
            "sprints": [{"id": "s1", "title": "Sprint 1", "start": "2026-12-01", "end": "2026-12-15"}],
            "items": [{"issue": 12, "title": "Fix bug", "priority": "P1", "sprint_id": "s1", "sprint_title": "Sprint 1"}],
        }
        other_payload = {
            "issues": [
                {
                    "number": 50,
                    "title": "Need feature",
                    "url": "https://github.com/o/r/issues/50",
                    "author": "alice",
                    "labels": ["enhancement"],
                    "created_at": "2026-12-01T00:00:00Z",
                    "updated_at": "2026-12-02T00:00:00Z",
                }
            ]
        }
        self.next_result = subprocess.CompletedProcess([], 0, stdout=json.dumps(backlog_payload) + "\n", stderr="")
        st1, _, d1 = self.request("GET", "/api/backlog")
        self.assertEqual(st1, 200)
        self.next_result = subprocess.CompletedProcess([], 0, stdout=json.dumps(other_payload) + "\n", stderr="")
        st2, _, d2 = self.request("GET", "/api/issues/other")
        self.assertEqual(st2, 200)
        return json.loads(d1.decode("utf-8")), json.loads(d2.decode("utf-8"))

    def test_backlog_get_and_ttl_cache(self):
        backlog_payload = {
            "board_enabled": True,
            "priorities": ["P0", "P1"],
            "deferred": [],
            "concurrency": 2,
            "running_count": 0,
            "current_sprint": None,
            "sprints": [],
            "items": [{"issue": 7, "title": "Queued item"}],
        }
        self.next_result = subprocess.CompletedProcess([], 0, stdout=json.dumps(backlog_payload) + "\n", stderr="")
        status, headers, data = self.request("GET", "/api/backlog")
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("Cache-Control"), "no-store")
        body = json.loads(data.decode("utf-8"))
        self.assertEqual(body["ok"], True)
        self.assertEqual(body["items"], backlog_payload["items"])
        self.assertEqual(body["board_enabled"], True)
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(self.calls[0][0], [sys.executable, str(self.factory / "bin" / "job"), "queue", "--json"])

        # Within 15s TTL -> cached, no runner call (including ?refresh=0)
        self.now[0] += 14.9
        status, _, data = self.request("GET", "/api/backlog")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(data.decode("utf-8"))["items"], backlog_payload["items"])
        status, _, _ = self.request("GET", "/api/backlog?refresh=0")
        self.assertEqual(status, 200)
        self.assertEqual(len(self.calls), 1)

        # ?refresh=1 bypasses cache
        updated_payload = {**backlog_payload, "items": [{"issue": 8, "title": "Fresh item"}]}
        self.next_result = subprocess.CompletedProcess([], 0, stdout=json.dumps(updated_payload) + "\n", stderr="")
        status, _, data = self.request("GET", "/api/backlog?refresh=1")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(data.decode("utf-8"))["items"], updated_payload["items"])
        self.assertEqual(len(self.calls), 2)

        # At 15.0s elapsed -> TTL expired, re-invokes runner
        self.now[0] += 15.0
        refreshed_payload = {**backlog_payload, "items": [{"issue": 9, "title": "Expired refresh"}]}
        self.next_result = subprocess.CompletedProcess([], 0, stdout=json.dumps(refreshed_payload) + "\n", stderr="")
        status, _, data = self.request("GET", "/api/backlog")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(data.decode("utf-8"))["items"], refreshed_payload["items"])
        self.assertEqual(len(self.calls), 3)

        # Invalid JSON from job queue -> 502 and not cached
        self.next_result = subprocess.CompletedProcess([], 0, stdout="not json\n", stderr="")
        status, _, data = self.request("GET", "/api/backlog?refresh=1")
        self.assertEqual(status, 502)
        self.assertEqual(json.loads(data.decode("utf-8"))["ok"], False)
        self.assertEqual(len(self.calls), 4)

    def test_issues_other_get_and_ttl_cache(self):
        other_payload = {"issues": [{"number": 55, "title": "Other issue", "labels": []}]}
        self.next_result = subprocess.CompletedProcess([], 0, stdout=json.dumps(other_payload) + "\n", stderr="")
        status, headers, data = self.request("GET", "/api/issues/other")
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("Cache-Control"), "no-store")
        body = json.loads(data.decode("utf-8"))
        self.assertEqual(body["ok"], True)
        self.assertEqual(body["issues"], other_payload["issues"])
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(
            self.calls[0][0],
            [sys.executable, str(self.factory / "bin" / "job"), "issues", "--other", "--json"],
        )

        # Cached within TTL
        self.now[0] += 10.0
        status, _, data = self.request("GET", "/api/issues/other")
        self.assertEqual(status, 200)
        self.assertEqual(len(self.calls), 1)

        # ?refresh=1 bypasses cache
        updated = {"issues": [{"number": 56, "title": "Newer issue", "labels": []}]}
        self.next_result = subprocess.CompletedProcess([], 0, stdout=json.dumps(updated) + "\n", stderr="")
        status, _, data = self.request("GET", "/api/issues/other?refresh=1")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(data.decode("utf-8"))["issues"], updated["issues"])
        self.assertEqual(len(self.calls), 2)

        # Expired after 15s
        self.now[0] += 15.0
        self.next_result = subprocess.CompletedProcess([], 0, stdout=json.dumps(other_payload) + "\n", stderr="")
        status, _, _ = self.request("GET", "/api/issues/other")
        self.assertEqual(status, 200)
        self.assertEqual(len(self.calls), 3)

    def test_backlog_board_set_and_invalidation(self):
        self._prime_backlog_and_other_caches()
        self.calls.clear()

        self.next_result = subprocess.CompletedProcess([], 0, stdout="#42: priority P0, sprint Sprint 1\n", stderr="")
        status, _, body, _ = self.post_json("/api/backlog/42/board", {"priority": "P0", "sprint": "Sprint 1"})
        self.assertEqual(status, 200)
        self.assertEqual(body["ok"], True)
        self.assertEqual(body["issue"], 42)
        self.assertEqual(
            self.calls[0][0],
            [sys.executable, str(self.factory / "bin" / "job"), "board", "set", "42", "--priority", "P0", "--sprint", "Sprint 1"],
        )

        # Backlog cache invalidated, other_issues cache preserved
        self.next_result = subprocess.CompletedProcess([], 0, stdout=json.dumps({"items": []}) + "\n", stderr="")
        st_b, _, _ = self.request("GET", "/api/backlog")
        st_o, _, _ = self.request("GET", "/api/issues/other")
        self.assertEqual(st_b, 200)
        self.assertEqual(st_o, 200)
        self.assertEqual(len(self.calls), 2)  # board set + backlog refresh (other was cached)

        # Null and empty string map to "none"
        self.calls.clear()
        for payload, expected_tail in (
            ({"priority": None}, ["--priority", "none"]),
            ({"priority": ""}, ["--priority", "none"]),
            ({"priority": "none"}, ["--priority", "none"]),
            ({"sprint": None}, ["--sprint", "none"]),
            ({"sprint": "  "}, ["--sprint", "none"]),
            ({"sprint": "current"}, ["--sprint", "current"]),
        ):
            status, _, body, _ = self.post_json("/api/backlog/42/board", payload)
            self.assertEqual(status, 200, payload)
            self.assertEqual(body["ok"], True)
            self.assertEqual(
                self.calls[-1][0],
                [sys.executable, str(self.factory / "bin" / "job"), "board", "set", "42", *expected_tail],
            )

    def test_backlog_board_set_validation_and_errors(self):
        for bad_path in (
            "/api/backlog/abc/board",
            "/api/backlog/0/board",
            "/api/backlog/-5/board",
            "/api/backlog/../board",
            "/api/backlog/%D9%A1%D9%A2/board",
        ):
            status, _, body, _ = self.post_json(bad_path, {"priority": "P0"})
            self.assertEqual(status, 400, bad_path)
            self.assertEqual(body["ok"], False)

        for bad_body in (
            {},
            {"unrelated": "value"},
            {"priority": 123},
            {"priority": True},
            {"priority": ["P0"]},
            {"sprint": 42},
            {"sprint": {"id": "s1"}},
            {"priority": "P0\nbad"},
            {"sprint": "Sprint\x001"},
        ):
            status, _, body, _ = self.post_json("/api/backlog/42/board", bad_body)
            self.assertEqual(status, 400, bad_body)
            self.assertEqual(body["ok"], False)

        self.assertEqual(self.calls, [])

        # Error mapping from job board set
        for stderr, expected in (
            ("job: the board is off: set `board.enabled` in factory/config.json\n", 409),
            ("job: priority 'P9' isn't one of P0, P1, P2 or 'none' (board.priorities)\n", 400),
            ("job: no sprint 'Nope': the sprints are Sprint 1\n", 400),
        ):
            self.next_result = subprocess.CompletedProcess([], 1, stdout="", stderr=stderr)
            status, _, body, _ = self.post_json("/api/backlog/42/board", {"priority": "P9"})
            self.assertEqual(status, expected, stderr)
            self.assertEqual(body["ok"], False)

    def test_backlog_roll_and_invalidation(self):
        self._prime_backlog_and_other_caches()
        self.calls.clear()

        self.next_result = subprocess.CompletedProcess([], 0, stdout="#12: moved to Sprint 2\n", stderr="")
        status, _, body, _ = self.post_json("/api/backlog/roll", {})
        self.assertEqual(status, 200)
        self.assertEqual(body, {"ok": True, "output": "#12: moved to Sprint 2"})
        self.assertEqual(self.calls[0][0], [sys.executable, str(self.factory / "bin" / "job"), "board", "roll"])

        # Backlog invalidated, other_issues preserved
        self.next_result = subprocess.CompletedProcess([], 0, stdout=json.dumps({"items": []}) + "\n", stderr="")
        self.request("GET", "/api/backlog")
        self.request("GET", "/api/issues/other")
        self.assertEqual(len(self.calls), 2)

        # No current sprint -> 409
        self.next_result = subprocess.CompletedProcess(
            [], 1, stdout="", stderr="job: there is no current sprint to roll into; add one to the board\n"
        )
        status, _, body, _ = self.post_json("/api/backlog/roll", {})
        self.assertEqual(status, 409)
        self.assertEqual(body["ok"], False)

    def test_create_issue_returns_201_and_invalidates_backlog(self):
        self._prime_backlog_and_other_caches()
        self.calls.clear()

        self.next_result = subprocess.CompletedProcess([], 0, stdout="77\n", stderr="")
        status, headers, body, _ = self.post_json(
            "/api/issues",
            {"title": "  Add dark mode  ", "body": "Support dark theme."},
        )
        self.assertEqual(status, 201)
        self.assertEqual(headers.get("Cache-Control"), "no-store")
        self.assertEqual(body, {"ok": True, "number": 77})
        cmd, kwargs = self.calls[0]
        self.assertEqual(cmd, [sys.executable, str(self.factory / "bin" / "job"), "issue", "Add dark mode"])
        self.assertEqual(kwargs["input"], "Support dark theme.")

        # Omitted body defaults to ""
        self.next_result = subprocess.CompletedProcess([], 0, stdout="78\n", stderr="")
        status, _, body, _ = self.post_json("/api/issues", {"title": "Minimal issue"})
        self.assertEqual(status, 201)
        self.assertEqual(body, {"ok": True, "number": 78})
        self.assertEqual(self.calls[1][1]["input"], "")

        # Backlog invalidated, other_issues preserved
        self.next_result = subprocess.CompletedProcess([], 0, stdout=json.dumps({"items": []}) + "\n", stderr="")
        self.request("GET", "/api/backlog")
        self.request("GET", "/api/issues/other")
        self.assertEqual(len(self.calls), 3)

        # Validation failures (runner not invoked)
        self.calls.clear()
        for bad in (
            {},
            {"title": ""},
            {"title": "   \n "},
            {"title": 123},
            {"title": None},
            {"title": "Bad\x00title"},
            {"title": "Valid", "body": 123},
            {"title": "Valid", "body": ["x"]},
        ):
            status, _, body, _ = self.post_json("/api/issues", bad)
            self.assertEqual(status, 400, bad)
            self.assertEqual(body["ok"], False)
        self.assertEqual(self.calls, [])

        # Non-integer or non-ASCII-digit output from `job issue` -> 502
        for bad_stdout in ("oops\n", "١٢\n"):
            self.next_result = subprocess.CompletedProcess([], 0, stdout=bad_stdout, stderr="")
            status, _, body, _ = self.post_json("/api/issues", {"title": "Broken CLI output"})
            self.assertEqual(status, 502, bad_stdout)
            self.assertEqual(body["ok"], False)

    def test_enqueue_issue_invalidates_both_caches_and_validates(self):
        self._prime_backlog_and_other_caches()
        self.calls.clear()

        enqueue_out = {
            "issue": 50,
            "title": "Need feature",
            "url": "https://github.com/o/r/issues/50",
            "label": "factory",
            "already_queued": False,
        }
        self.next_result = subprocess.CompletedProcess([], 0, stdout=json.dumps(enqueue_out) + "\n", stderr="")
        status, _, body, _ = self.post_json("/api/issues/50/enqueue", {})
        self.assertEqual(status, 200)
        self.assertEqual(body, {"ok": True, **enqueue_out})
        self.assertEqual(
            self.calls[0][0],
            [sys.executable, str(self.factory / "bin" / "job"), "enqueue", "50", "--json"],
        )

        # Both backlog and other_issues caches invalidated
        self.next_result = subprocess.CompletedProcess([], 0, stdout=json.dumps({"items": []}) + "\n", stderr="")
        self.request("GET", "/api/backlog")
        self.next_result = subprocess.CompletedProcess([], 0, stdout=json.dumps({"issues": []}) + "\n", stderr="")
        self.request("GET", "/api/issues/other")
        self.assertEqual(len(self.calls), 3)

        # Validation failures
        self.calls.clear()
        for bad_path in (
            "/api/issues/abc/enqueue",
            "/api/issues/0/enqueue",
            "/api/issues/-2/enqueue",
            "/api/issues/../enqueue",
            "/api/issues/%D9%A1%D9%A2/enqueue",
        ):
            status, _, body, _ = self.post_json(bad_path, {})
            self.assertEqual(status, 400, bad_path)
            self.assertEqual(body["ok"], False)
        self.assertEqual(self.calls, [])

        # Error mapping from job enqueue
        for stderr, expected in (
            ("job: #50 is a pull request, not an issue\n", 409),
            ("job: issue #50 is closed, not open\n", 409),
            ("job: `gh api repos/o/r/issues/999` failed: HTTP 404 Not Found\n", 404),
        ):
            self.next_result = subprocess.CompletedProcess([], 1, stdout="", stderr=stderr)
            status, _, body, _ = self.post_json("/api/issues/50/enqueue", {})
            self.assertEqual(status, expected, stderr)
            self.assertEqual(body["ok"], False)

    def test_job_mutation_clears_backlog_and_other_caches(self):
        self._prime_backlog_and_other_caches()
        self.calls.clear()

        status, _, body, _ = self.post_json("/api/jobs/001-a/feedback", {"text": "Rework"})
        self.assertEqual(status, 200)
        self.assertEqual(body["ok"], True)

        self.next_result = subprocess.CompletedProcess([], 0, stdout=json.dumps({"items": []}) + "\n", stderr="")
        self.request("GET", "/api/backlog")
        self.next_result = subprocess.CompletedProcess([], 0, stdout=json.dumps({"issues": []}) + "\n", stderr="")
        self.request("GET", "/api/issues/other")
        self.assertEqual(len(self.calls), 3)

    def test_new_post_routes_enforce_csrf_security(self):
        for path, payload in (
            ("/api/backlog/42/board", {"priority": "P0"}),
            ("/api/backlog/roll", {}),
            ("/api/issues", {"title": "Test"}),
            ("/api/issues/50/enqueue", {}),
        ):
            status, _, body, _ = self.post_json(path, payload, headers={"X-Factory-Token": None})
            self.assertEqual(status, 403, path)
            self.assertEqual(body["ok"], False)
        self.assertEqual(self.calls, [])

    def test_in_flight_cache_read_does_not_overwrite_invalidation(self):
        entered = threading.Event()
        release = threading.Event()
        results = []

        def slow_runner(cmd, **kwargs):
            self.calls.append((cmd, kwargs))
            if len(self.calls) == 1:
                entered.set()
                release.wait(timeout=2)
                return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps({"items": [{"issue": 1}]}) + "\n", stderr="")
            return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps({"items": [{"issue": 2}]}) + "\n", stderr="")

        self.api.runner = slow_runner
        t = threading.Thread(target=lambda: results.append(self.request("GET", "/api/backlog")))
        t.start()
        self.assertTrue(entered.wait(timeout=2))
        self.api.invalidate_caches("backlog")
        release.set()
        t.join(timeout=2)

        self.assertEqual(len(results), 1)
        self.assertEqual(results[0][0], 200)
        # Because invalidation happened mid-flight, stale result #1 was not cached
        status, _, data = self.request("GET", "/api/backlog")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(data.decode("utf-8"))["items"], [{"issue": 2}])
        self.assertEqual(len(self.calls), 2)

    def test_job_diff_get_dispatches_and_is_uncached(self):
        diff_payload = {
            "job_id": "001-a",
            "source": "worktree",
            "head_sha": "a" * 40,
            "base_branch": "main",
            "truncated": False,
            "total_additions": 3,
            "total_deletions": 1,
            "files": [
                {
                    "path": "src/app.py",
                    "old_path": None,
                    "status": "modified",
                    "binary": False,
                    "additions": 3,
                    "deletions": 1,
                    "hunks": [],
                }
            ],
            "where_to_look": ["src/app.py: added helper"],
        }
        self.next_result = subprocess.CompletedProcess([], 0, stdout=json.dumps(diff_payload) + "\n", stderr="")
        status, headers, data = self.request("GET", "/api/jobs/001-a/diff")
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("Cache-Control"), "no-store")
        self.assertEqual(headers.get("Content-Type"), "application/json; charset=utf-8")
        body = json.loads(data.decode("utf-8"))
        self.assertEqual(body, {**diff_payload, "ok": True})
        self.assertEqual(len(self.calls), 1)
        cmd, kwargs = self.calls[0]
        self.assertEqual(cmd, [sys.executable, str(self.factory / "bin" / "job"), "diff", "001-a", "--json"])
        self.assertIsNone(kwargs["input"])
        self.assertEqual(kwargs["timeout"], 60)

        # Not cached: immediate repeat request invokes runner again
        updated_payload = {**diff_payload, "source": "pr", "total_additions": 5}
        self.next_result = subprocess.CompletedProcess([], 0, stdout=json.dumps(updated_payload) + "\n", stderr="")
        status, _, data = self.request("GET", "/api/jobs/001-a/diff")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(data.decode("utf-8")), {**updated_payload, "ok": True})
        self.assertEqual(len(self.calls), 2)

    def test_job_diff_validation_and_error_mapping(self):
        # Invalid job_id -> 400 or 404 without invoking runner
        for bad_path, expected_status in (
            ("/api/jobs/bad_id/diff", 400),
            ("/api/jobs/12-short/diff", 400),
            ("/api/jobs/%D9%A1%D9%A2%D9%A3-a/diff", 400),
            ("/api/jobs/../diff", 400),
            ("/api/jobs/../etc/diff", 404),
            ("/api/jobs/..%2Fetc/diff", 404),
            ("/api/jobs/001-a/diff/extra", 404),
        ):
            status, _, data = self.request("GET", bad_path)
            self.assertEqual(status, expected_status, f"path={bad_path!r}")
            self.assertEqual(json.loads(data.decode("utf-8"))["ok"], False)

        # Foreign Host -> 403 without invoking runner
        status, _, _ = self.request("GET", "/api/jobs/001-a/diff", host=f"evil.example:{self.port}")
        self.assertEqual(status, 403)
        self.assertEqual(self.calls, [])

        # Missing job / forge 404 -> 404
        for stderr, expected in (
            ("job: no job 999-missing\n", 404),
            ("job: `gh api repos/o/r/pulls/42` failed: HTTP 404 Not Found\n", 404),
            ("job: `gh api repos/o/r/pulls/42` failed: HTTP 500 Internal Server Error\n", 502),
        ):
            self.next_result = subprocess.CompletedProcess([], 1, stdout="", stderr=stderr)
            status, headers, data = self.request("GET", "/api/jobs/999-missing/diff")
            self.assertEqual(status, expected, stderr)
            self.assertEqual(headers.get("Cache-Control"), "no-store")
            body = json.loads(data.decode("utf-8"))
            self.assertEqual(body["ok"], False)
            self.assertFalse(body["error"].startswith("job: "))

        # Timeout -> 504
        self.next_exc = subprocess.TimeoutExpired(["job", "diff", "001-a", "--json"], 60)
        status, _, data = self.request("GET", "/api/jobs/001-a/diff")
        self.assertEqual(status, 504)
        self.assertEqual(json.loads(data.decode("utf-8"))["ok"], False)

        # Malformed or non-object JSON -> 502
        for bad_stdout in ("not json\n", "[1, 2]\n"):
            self.next_result = subprocess.CompletedProcess([], 0, stdout=bad_stdout, stderr="")
            status, _, data = self.request("GET", "/api/jobs/001-a/diff")
            self.assertEqual(status, 502, bad_stdout)
            self.assertEqual(json.loads(data.decode("utf-8"))["ok"], False)


if __name__ == "__main__":
    unittest.main()
