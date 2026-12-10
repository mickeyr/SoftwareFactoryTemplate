"""Tests for factory/bin/dashboard. Run from the repo root:

  python3 -m unittest discover -s factory/tests -v

Each test copies `dashboard`, `store`, `portable.py` and `dashboard.html` into a temporary
`factory/` tree, so records and logs land in that tree's `jobs/`, never in the
real factory/jobs/. They make no network call and run no gh: a `git` first on
PATH exits 1 for everything but `check-ref-format`, which it hands to the real
git so `store serve` can tell a valid branch name from an invalid one.
"""

import http.client
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

FACTORY = Path(__file__).resolve().parents[1]
BRANCH = "factory-state"


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def connects(port):
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=1):
            return True
    except OSError:
        return False


def get(port, path, host=None):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        conn.request("GET", path, headers={"Host": host} if host else {})
        res = conn.getresponse()
        return res.status, res.read()
    finally:
        conn.close()


@unittest.skipIf(os.name == "nt", "the dashboard script needs `ps`, which Windows doesn't have")
class DashboardTest(unittest.TestCase):

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.outer = Path(tmp.name).resolve()
        self.factory = self.outer / "factory"
        (self.factory / "bin").mkdir(parents=True)
        for name in ["bin/dashboard", "bin/store", "bin/dashboard_api.py", "bin/portable.py", "dashboard.html"]:
            shutil.copy2(FACTORY / name, self.factory / name)
        if (FACTORY / "dashboard").is_dir():
            shutil.copytree(FACTORY / "dashboard", self.factory / "dashboard")
        self.jobs = self.factory / "jobs"
        self.tmp = self.outer / "tmp"
        self.tmp.mkdir()
        bin_dir = self.outer / "bin"
        bin_dir.mkdir()
        (bin_dir / "git").write_text(
            "#!/bin/sh\n"
            f"if [ \"$1\" = check-ref-format ]; then exec '{shutil.which('git')}' \"$@\"; fi\n"
            "exit 1\n")
        (bin_dir / "git").chmod(0o755)
        self.env = {**os.environ, "PATH": f"{bin_dir}{os.pathsep}{os.environ['PATH']}",
                    "TMPDIR": str(self.tmp), "FACTORY_STATE_BRANCH": BRANCH}
        self.addCleanup(self.run_dashboard, "stop")

    def run_dashboard(self, *args, env=None, python=sys.executable):
        return subprocess.run([str(python), str(self.factory / "bin" / "dashboard"), *args],
                              env={**self.env, **(env or {})}, stdin=subprocess.DEVNULL,
                              capture_output=True, text=True, timeout=30)

    def record(self, port):
        return json.loads((self.jobs / f".dashboard-{port}.json").read_text())

    def start(self, kind, port, env=None):
        started = time.monotonic()
        result = self.run_dashboard("start", kind, "--port", str(port), env=env)
        self.assertLess(time.monotonic() - started, 12)
        return result

    def sleeper(self):
        """A process that has finished its exec: until then `ps` can print
        another command line for it than the one it ends up with."""
        proc = subprocess.Popen([sys.executable, "-c", "import time; print(flush=True); time.sleep(60)"],
                                stdout=subprocess.PIPE)

        def end():
            proc.kill()
            proc.wait()
            proc.stdout.close()

        self.addCleanup(end)
        proc.stdout.readline()
        return proc

    def servers(self, port):
        """Processes running a dashboard of this test's tree on `port`."""
        listing = subprocess.run(["ps", "-A", "-ww", "-o", "pid=", "-o", "command="],
                                 capture_output=True, text=True, check=True).stdout
        return [int(line.split()[0]) for line in listing.splitlines()
                if str(self.factory) in line and str(port) in line.split()]

    def test_start_remote_returns_and_keeps_serving(self):
        port = free_port()
        result = self.start("remote", port)
        self.assertEqual(result.returncode, 0, result.stderr)
        log = self.jobs / f".dashboard-{port}.log"
        self.assertIn(f"http://127.0.0.1:{port}/dashboard.html", result.stdout)
        self.assertIn(f"branch {BRANCH}", result.stdout)
        self.assertIn(str(log), result.stdout)
        self.assertIn("factory/bin/dashboard stop", result.stdout)
        status, page = get(port, "/dashboard.html")
        self.assertEqual(status, 200)
        self.assertEqual(page, (FACTORY / "dashboard.html").read_bytes())
        self.assertEqual(get(port, "/api/capabilities")[0], 404)
        record = self.record(port)
        self.assertEqual((record["port"], record["kind"], record["branch"], record["log"]),
                         (port, "remote", BRANCH, str(log)))
        self.assertEqual(os.getsid(record["pid"]), record["pid"])
        self.assertTrue(record["lstart"])
        self.assertIn("serve --port", record["command"])
        self.assertTrue((self.jobs / f".dashboard-{port}.json").is_file())
        self.assertTrue(log.is_file())
        self.assertEqual([p for p in self.jobs.iterdir() if p.is_dir()], [])

    def test_start_local_lists_no_new_job(self):
        port = free_port()
        (self.jobs / "001-a").mkdir(parents=True)
        result = self.start("local", port)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(f"http://127.0.0.1:{port}/dashboard.html", result.stdout)
        self.assertEqual(get(port, "/dashboard.html")[0], 200)
        status, listing = get(port, "/jobs/")
        self.assertEqual(status, 200)
        links = re.findall(r'href="([^"]*)"', listing.decode())
        self.assertEqual(links, ["001-a/"])
        self.assertEqual(get(port, "/bin/dashboard")[0], 404)
        self.assertEqual(get(port, "/dashboard.html", host=f"evil.example:{port}")[0], 403)
        cap_status, cap_body = get(port, "/api/capabilities")
        self.assertEqual(cap_status, 200)
        caps = json.loads(cap_body)
        self.assertTrue(caps["writable"])
        self.assertTrue(caps["csrf_token"])
        self.assertEqual(os.getsid(self.record(port)["pid"]), self.record(port)["pid"])

    def test_start_twice_starts_one(self):
        port = free_port()
        self.assertEqual(self.start("remote", port).returncode, 0)
        pid = self.record(port)["pid"]
        again = self.start("remote", port)
        self.assertEqual(again.returncode, 0, again.stderr)
        self.assertIn("already running", again.stdout)
        self.assertIn(f"http://127.0.0.1:{port}/dashboard.html", again.stdout)
        self.assertIn(f"branch {BRANCH}", again.stdout)
        self.assertEqual(self.record(port)["pid"], pid)
        self.assertEqual(self.servers(port), [pid])

    def test_start_on_a_port_of_the_other_kind_fails(self):
        port = free_port()
        self.assertEqual(self.start("remote", port).returncode, 0)
        pid = self.record(port)["pid"]
        result = self.start("local", port)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("held by the remote dashboard", result.stderr)
        self.assertEqual(self.servers(port), [pid])

    def test_stop(self):
        local, remote = free_port(), free_port()
        self.assertEqual(self.start("local", local).returncode, 0)
        self.assertEqual(self.start("remote", remote).returncode, 0)
        self.assertEqual(len([p for p in self.tmp.iterdir() if p.name.startswith("factory-live-")]), 1)
        result = self.run_dashboard("stop")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(f"stopped the local dashboard on port {local}", result.stdout)
        self.assertIn(f"stopped the remote dashboard on port {remote}", result.stdout)
        for port in [local, remote]:
            self.assertFalse(connects(port))
            self.assertFalse((self.jobs / f".dashboard-{port}.json").exists())
            self.assertTrue((self.jobs / f".dashboard-{port}.log").is_file())
        self.assertEqual([p for p in self.tmp.iterdir() if p.name.startswith("factory-live-")], [])

    def test_stop_stops_a_dashboard_whose_command_line_changed_as_it_started(self):
        """The interpreter is a script that waits before it execs Python, so a
        server's command line is still the script's for a while after it starts."""
        port = free_port()
        python = self.outer / "python"
        python.write_text(f"#!/bin/bash\nsleep 0.5\nexec -a \"$0\" '{sys.executable}' \"$@\"\n")
        python.chmod(0o755)
        result = self.run_dashboard("start", "local", "--port", str(port), python=python)
        self.assertEqual(result.returncode, 0, result.stderr)
        result = self.run_dashboard("stop")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(f"stopped the local dashboard on port {port}", result.stdout)
        self.assertFalse(connects(port))
        self.assertEqual(self.servers(port), [])

    def test_stop_with_nothing_running(self):
        result = self.run_dashboard("stop")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), "no dashboard is running")

    def test_stale_record(self):
        port = free_port()
        gone = subprocess.Popen(["sleep", "0"])
        gone.wait()
        self.jobs.mkdir()
        path = self.jobs / f".dashboard-{port}.json"
        path.write_text(json.dumps({"pid": gone.pid, "port": port, "kind": "remote", "branch": BRANCH,
                                    "lstart": "Thu Jan  1 00:00:00 2026", "command": "sleep 0"}))
        result = self.run_dashboard("stop")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), "no dashboard is running")
        self.assertFalse(path.exists())
        path.write_text(json.dumps({"pid": gone.pid, "port": port, "kind": "remote", "branch": BRANCH,
                                    "lstart": "Thu Jan  1 00:00:00 2026", "command": "sleep 0"}))
        result = self.start("remote", port)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(get(port, "/dashboard.html")[0], 200)
        self.assertNotEqual(self.record(port)["pid"], gone.pid)

    def test_reused_id_is_not_signalled(self):
        port = free_port()
        sleeper = self.sleeper()
        self.jobs.mkdir()
        path = self.jobs / f".dashboard-{port}.json"
        lstart = subprocess.run(["ps", "-o", "lstart=", "-p", str(sleeper.pid)],
                                capture_output=True, text=True).stdout.strip()
        path.write_text(json.dumps({"pid": sleeper.pid, "port": port, "kind": "remote", "branch": BRANCH,
                                    "lstart": lstart, "command": f"{sys.executable} store serve --port {port}"}))
        result = self.run_dashboard("stop")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), "no dashboard is running")
        self.assertFalse(path.exists())
        time.sleep(0.2)
        self.assertIsNone(sleeper.poll())

    def test_two_starts_at_once_leave_one_recorded_dashboard(self):
        for _ in range(5):
            port = free_port()
            starts = [subprocess.Popen([sys.executable, str(self.factory / "bin" / "dashboard"), "start", "local",
                                        "--port", str(port)], env=self.env, stdin=subprocess.DEVNULL,
                                       stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
                      for _ in range(2)]
            results = [(p.wait(timeout=30), *p.communicate()) for p in starts]
            with self.subTest(port=port, results=results):
                started = [r for r in results if r[0] == 0 and "started the local dashboard" in r[1]]
                self.assertEqual(len(started), 1)
                self.assertEqual(self.servers(port), [self.record(port)["pid"]])
                result = self.run_dashboard("stop")
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn(f"stopped the local dashboard on port {port}", result.stdout)
                self.assertFalse(connects(port))
                self.assertEqual(self.servers(port), [])

    def test_record_of_a_start_in_progress_is_left_alone(self):
        port = free_port()
        starter = self.sleeper()
        self.jobs.mkdir()
        path = self.jobs / f".dashboard-{port}.json"
        identity = {field: subprocess.run(["ps", "-ww", "-o", f"{field}=", "-p", str(starter.pid)],
                                          capture_output=True, text=True, env={**os.environ, "LC_ALL": "C"}
                                          ).stdout.strip() for field in ["lstart", "command"]}
        claim = {"starting": True, "pid": starter.pid, "port": port, "kind": "local", **identity}
        path.write_text(json.dumps(claim))
        result = self.start("local", port)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("in progress", result.stderr)
        result = self.run_dashboard("stop")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("still starting", result.stderr)
        self.assertEqual(json.loads(path.read_text()), claim)
        time.sleep(0.2)
        self.assertIsNone(starter.poll())
        self.assertFalse(connects(port))
        starter.kill()
        starter.wait()
        result = self.run_dashboard("stop")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(path.exists())

    def test_port_held_by_another_program(self):
        with socket.socket() as taken:
            taken.bind(("127.0.0.1", 0))
            taken.listen()
            port = taken.getsockname()[1]
            result = self.start("remote", port)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("in use by another program", result.stderr)
            self.assertFalse((self.jobs / f".dashboard-{port}.json").exists())
            self.assertEqual(self.servers(port), [])
            self.assertNotEqual(taken.fileno(), -1)
            self.assertTrue(connects(port))

    def test_failed_start(self):
        port = free_port()
        result = self.start("remote", port, env={"FACTORY_STATE_BRANCH": "bad..name"})
        self.assertNotEqual(result.returncode, 0)
        log = self.jobs / f".dashboard-{port}.log"
        self.assertIn("failed to start", result.stderr)
        self.assertIn(str(log), result.stderr)
        self.assertIn("isn't a valid branch name", log.read_text())
        self.assertIn("isn't a valid branch name", result.stderr)
        self.assertFalse((self.jobs / f".dashboard-{port}.json").exists())
        self.assertEqual(self.servers(port), [])

    def test_one_stop_stops_two_remote_dashboards(self):
        first, second = free_port(), free_port()
        self.assertEqual(self.start("remote", first).returncode, 0)
        self.assertEqual(self.start("remote", second).returncode, 0)
        result = self.run_dashboard("stop")
        self.assertEqual(result.returncode, 0, result.stderr)
        for port in [first, second]:
            self.assertIn(f"stopped the remote dashboard on port {port}", result.stdout)
            self.assertFalse(connects(port))
            self.assertFalse((self.jobs / f".dashboard-{port}.json").exists())
        self.assertEqual(sorted(p.name for p in self.jobs.iterdir()),
                         sorted([f".dashboard-{first}.log", f".dashboard-{second}.log"]))

    def test_usage(self):
        for args in [[], ["start"], ["start", "other"], ["start", "local", "--port"],
                     ["start", "remote", "--port", "x"], ["stop", "now"]]:
            with self.subTest(args=args):
                result = self.run_dashboard(*args)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("Usage:", result.stderr)


if __name__ == "__main__":
    unittest.main()
