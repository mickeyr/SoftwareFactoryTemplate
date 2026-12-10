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
        self.api = dashboard_api.LocalAPI(self.factory, csrf_token=self.token, runner=stub_runner)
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


if __name__ == "__main__":
    unittest.main()
