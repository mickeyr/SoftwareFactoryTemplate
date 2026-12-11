"""Tests for the board in factory/bin/job: priorities and sprints on a GitHub
project or, on Gitea, labels and milestones. Run from the repo root:

  python3 -m unittest discover -s factory/tests -v

They make no gh or network call: FakeGh answers the GitHub project's REST
paths, and Gitea's issues are answered through job.api_json and job.api_pages.
The item and field shapes are GitHub's, as its REST API returned them for a
real project.
"""

import contextlib
import io
import json
import shutil
import sys
import threading
import unittest
from datetime import date
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_job import JobFilesTest, intake_md, job, replace  # noqa: E402

PROJECT = "https://github.com/orgs/acme/projects/7"
PATH = "orgs/acme/projectsV2/7"
GITHUB_BOARD = {"enabled": True, "priorities": ["P0", "P1", "P2"], "deferred": ["P2"], "github_project": PROJECT,
                "fields": {"priority": "Priority", "sprint": "Iteration", "status": "Status"},
                "in_progress": "In progress"}
GITEA_BOARD = {"enabled": True, "priorities": ["P0", "P1", "P2"], "deferred": ["P2"], "label_prefix": "priority:"}


def option(id, name):
    return {"id": id, "name": {"raw": name, "html": name}, "description": {"raw": "", "html": ""}, "color": "RED"}


def iteration(id, title, start, days=7):
    return {"id": id, "start_date": start, "duration": days, "title": {"raw": title, "html": title},
            "completed": False}


FIELDS = [
    {"id": 1, "name": "Title", "data_type": "title"},
    {"id": 2, "name": "Status", "data_type": "single_select",
     "options": [option("s-todo", "Todo"), option("s-doing", "In progress"), option("s-done", "Done")]},
    {"id": 3, "name": "Priority", "data_type": "single_select",
     "options": [option("p0", "P0"), option("p1", "P1"), option("p2", "P2")]},
    {"id": 4, "name": "Iteration", "data_type": "iteration",
     "configuration": {"start_day": 1, "duration": 7, "iterations": [
         iteration("it2", "Sprint 2", "2026-12-07"), iteration("it1", "Sprint 1", "2026-11-30"),
         iteration("it0", "Sprint 0", "2026-11-23")]}},
]
DAY = date(2026, 12, 4)  # in Sprint 1


def item(id, number, priority=None, sprint=None, repo="o/r", kind="Issue"):
    def single(field_id, name, value):
        return {"id": field_id, "name": name, "data_type": "single_select",
                "value": option(f"x-{value}", value) if value else None}
    sprint_value = None
    if sprint:
        sprint_value = {"id": sprint, "title": {"raw": sprint, "html": sprint}, "start_date": "2026-11-30",
                        "duration": 7, "completed": False}
    return {"id": id, "content_type": kind,
            "content": {"number": number, "repository_url": f"https://api.github.com/repos/{repo}"},
            "fields": [single(2, "Status", None), single(3, "Priority", priority),
                       {"id": 4, "name": "Iteration", "data_type": "iteration", "value": sprint_value}]}


class FakeGh:
    """Stands in for job.gh and job.run's `gh ... --input -`. `items` is the project's item pages;
    each page but the last answers with a Link header naming the next page's cursor."""

    def __init__(self, test, items=(), added=900):
        self.calls, self.bodies, self.items, self.added = [], [], [list(p) for p in items] or [[]], added
        replace(test, gh=self, run=self.run, _project_fields=None, _repo="o/r", _item_ids={})

    def __call__(self, *args):
        self.calls.append(list(args))
        path = next(a for a in args if a.startswith(PATH))
        if path.startswith(f"{PATH}/fields"):
            return json.dumps(FIELDS)
        if "-X" in args and args[args.index("-X") + 1] == "POST":
            return json.dumps({"id": self.added})
        if path.startswith(f"{PATH}/items?"):
            page = 0 if "&after=" not in path else int(path.rsplit("&after=", 1)[1].removeprefix("cur"))
            link = ""
            if page + 1 < len(self.items):
                # As GitHub sends it: the next page's URL names the organization by number.
                link = (f'Link: <https://api.github.com/organizations/99/projectsV2/7/items?per_page=100'
                        f'&after=cur{page + 1}>; rel="next"\r\n')
            return f"HTTP/2.0 200 OK\nContent-Type: application/json\r\n{link}\r\n{json.dumps(self.items[page])}"
        raise AssertionError(f"unexpected gh call: {args}")

    def run(self, cmd, cwd=None, check=True, stdin=None):
        self.calls.append(cmd)
        self.bodies.append(json.loads(stdin) if stdin else None)
        return mock.Mock(stdout="{}")


class BoardProblemTest(unittest.TestCase):
    def test_off_is_never_checked(self):
        self.assertIsNone(job.board_problem({}, False))
        self.assertIsNone(job.board_problem({"enabled": False, "priorities": "nonsense"}, False))

    def test_template_defaults_are_valid_once_turned_on(self):
        defaults = {"priorities": ["P0", "P1", "P2"], "deferred": [], "github_project": "",
                    "fields": {"priority": "Priority", "sprint": "Iteration", "status": "Status"},
                    "in_progress": "In progress", "label_prefix": "priority:"}
        self.assertIsNone(job.board_problem({**defaults, "enabled": True, "github_project": PROJECT}, False))
        self.assertIsNone(job.board_problem({**defaults, "enabled": True}, True))

    def test_good_github_and_gitea_boards(self):
        self.assertIsNone(job.board_problem(GITHUB_BOARD, False))
        self.assertIsNone(job.board_problem(GITEA_BOARD, True))
        self.assertIsNone(job.board_problem({**GITHUB_BOARD, "github_project": "https://github.com/users/u/projects/2"},
                                            False))

    def test_each_problem_is_named(self):
        cases = {
            "board.priorities": {**GITHUB_BOARD, "priorities": ["P0", "P0"]},
            "board.deferred names P9": {**GITHUB_BOARD, "deferred": ["P9"]},
            "board.github_project": {**GITHUB_BOARD, "github_project": "https://github.com/acme/r/projects/1"},
            "board.fields": {**GITHUB_BOARD, "fields": {"priority": "Priority"}},
        }
        for expected, board in cases.items():
            with self.subTest(expected):
                self.assertIn(expected, job.board_problem(board, False))
        self.assertIn("board.label_prefix", job.board_problem({**GITEA_BOARD, "label_prefix": ""}, True))


class GitHubBoardTest(unittest.TestCase):
    def setUp(self):
        replace(self, BOARD=GITHUB_BOARD, GITEA=False)

    def test_items_are_read_across_pages_on_the_projects_own_path(self):
        gh = FakeGh(self, items=[[item(10, 1, "P1", "it1"), item(11, 2, kind="PullRequest")],
                                 [item(12, 3, "P0"), item(13, 4, "P0", repo="o/other")]])
        found = job.project_items()
        self.assertEqual(found, {1: {"item": 10, "priority": "P1", "sprint": "it1", "status": None},
                                 3: {"item": 12, "priority": "P0", "sprint": None, "status": None}})
        reads = [c[2] for c in gh.calls if c[:2] == ["api", "-i"]]
        self.assertEqual(len(reads), 2)
        self.assertTrue(reads[0].startswith(f"{PATH}/items?per_page=100&fields=3,4,2&q=repo%3Ao/r%20is%3Aissue"))
        self.assertTrue(reads[1].startswith(f"{PATH}/items?") and reads[1].endswith("&after=cur1"))

    def test_sprints_end_after_their_duration_soonest_first(self):
        FakeGh(self)
        sprints = job.board_sprints()
        self.assertEqual([(s["title"], s["start"], s["end"]) for s in sprints], [
            ("Sprint 0", date(2026, 11, 23), date(2026, 11, 30)),
            ("Sprint 1", date(2026, 11, 30), date(2026, 12, 7)),
            ("Sprint 2", date(2026, 12, 7), date(2026, 12, 14))])
        self.assertEqual(job.current_sprint(sprints, DAY)["id"], "it1")
        self.assertEqual(job.current_sprint(sprints, date(2026, 12, 7))["id"], "it2")
        self.assertEqual(job.next_sprint(sprints, DAY)["id"], "it2")
        self.assertIsNone(job.current_sprint(sprints, date(2027, 1, 1)))

    def test_missing_field_or_option_is_refused(self):
        FakeGh(self)
        replace(self, BOARD={**GITHUB_BOARD, "fields": {"priority": "Priority", "sprint": "Sprint"}})
        with self.assertRaises(job.Refused) as e:
            job.project_fields()
        self.assertIn("no iteration field named 'Sprint'", str(e.exception))
        replace(self, BOARD={**GITHUB_BOARD, "priorities": ["P0", "Urgent"]}, _project_fields=None)
        with self.assertRaises(job.Refused) as e:
            job.project_fields()
        self.assertIn("has no option Urgent", str(e.exception))

    def test_set_adds_a_missing_issue_then_sets_its_fields(self):
        gh = FakeGh(self, added=901)
        job.board_set(5, priority="P1", sprint=job.board_sprints()[2])
        self.assertIn(["api", f"{PATH}/items", "-X", "POST", "-f", "type=Issue", "-f", "owner=o", "-f", "repo=r",
                       "-F", "number=5"], gh.calls)
        self.assertEqual(gh.calls[-1], ["gh", "api", f"{PATH}/items/901", "-X", "PATCH", "--input", "-"])
        self.assertEqual(gh.bodies[-1], {"fields": [{"id": 3, "value": "p1"}, {"id": 4, "value": "it2"}]})

    def test_set_on_an_item_already_there_only_patches_and_can_clear_the_sprint(self):
        gh = FakeGh(self, items=[[item(10, 5, "P2", "it1")]])
        job.board_set(5, sprint=False, status="In progress")
        self.assertFalse([c for c in gh.calls if "POST" in c])
        self.assertEqual(gh.calls[-1][:3], ["gh", "api", f"{PATH}/items/10"])
        self.assertEqual(gh.bodies[-1], {"fields": [{"id": 4, "value": None}, {"id": 2, "value": "s-doing"}]})

    def test_items_read_once_serve_later_sets(self):
        gh = FakeGh(self, items=[[item(10, 5), item(11, 6)]])
        job.project_items()
        job.board_set(5, priority="P0")
        job.board_set(6, priority="P1")
        self.assertEqual(len([c for c in gh.calls if c[:2] == ["api", "-i"]]), 1)
        self.assertEqual([c[2] for c in gh.calls if c[0] == "gh"], [f"{PATH}/items/10", f"{PATH}/items/11"])

    def test_unknown_status_is_refused_before_any_write(self):
        gh = FakeGh(self, items=[[item(10, 5)]])
        with self.assertRaises(job.Refused):
            job.board_set(5, status="Blocked")
        self.assertEqual(gh.bodies, [])


class GiteaBoardTest(unittest.TestCase):
    def setUp(self):
        replace(self, BOARD=GITEA_BOARD, GITEA=True)
        self.calls = []
        replace(self, api=lambda path, *args: self.calls.append([path, *args]) or "")

    def test_priority_is_a_label_and_sprint_a_milestone(self):
        issues = [{"number": 1, "labels": [{"name": "priority:P1"}, {"name": "factory"}],
                   "milestone": {"id": 70, "title": "Sprint 1"}},
                  {"number": 2, "labels": [], "milestone": None}]
        self.assertEqual(job.board_entries(issues), {
            1: {"priority": "P1", "sprint": 70, "labels": ["priority:P1"]},
            2: {"priority": None, "sprint": None, "labels": []}})

    def test_milestones_with_a_due_date_are_sprints_ending_the_day_after(self):
        milestones = [{"id": 71, "title": "Sprint 2", "due_on": "2026-12-13T23:59:59Z"},
                      {"id": 70, "title": "Sprint 1", "due_on": "2026-12-06T23:59:59Z"},
                      {"id": 72, "title": "Someday", "due_on": None}]
        replace(self, api_pages=lambda path: milestones if path.startswith("milestones?state=open") else [])
        sprints = job.board_sprints()
        self.assertEqual([(s["id"], s["end"]) for s in sprints], [(70, date(2026, 12, 7)), (71, date(2026, 12, 14))])
        self.assertEqual(job.current_sprint(sprints, DAY)["id"], 70)
        self.assertEqual(job.current_sprint(sprints, date(2026, 12, 7))["id"], 71)
        self.assertEqual(job.next_sprint(sprints, DAY)["id"], 71)

    def test_set_swaps_the_priority_label_and_the_milestone(self):
        replace(self, api_json=lambda path, *args: {"labels": [{"name": "priority:P2"}, {"name": "factory"}]})
        job.board_set(5, priority="P0", sprint={"id": 71, "title": "Sprint 2"})
        self.assertEqual(self.calls, [
            ["issues/5/labels", "-X", "POST", "-f", "labels[]=priority:P0"],
            ["issues/5/labels/priority%3AP2", "-X", "DELETE"],
            ["issues/5", "-X", "PATCH", "-F", "milestone=71"]])

    def test_clearing_the_sprint_sets_milestone_0_and_a_kept_priority_writes_nothing(self):
        replace(self, api_json=lambda path, *args: {"labels": [{"name": "priority:P0"}]})
        job.board_set(5, priority="P0", sprint=False)
        self.assertEqual(self.calls, [["issues/5", "-X", "PATCH", "-F", "milestone=0"]])


def queue_issue(n):
    return {"number": n, "title": f"Issue {n}", "body": "", "labels": [{"name": "factory"}]}


class QueueOrderTest(JobFilesTest):
    def queue(self, entries, sprints, issues):
        replace(self, BOARD=GITHUB_BOARD, queue_issues=lambda: issues, board_entries=lambda found: entries,
                board_sprints=lambda: sprints, today=lambda: DAY, CONCURRENCY=10)
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            job.cmd_queue()
        return [line.split("\t") for line in out.getvalue().splitlines()]

    def test_current_sprint_first_then_priority_and_deferred_work_waits(self):
        sprints = [{"id": "it1", "title": "Sprint 1", "start": date(2026, 11, 30), "end": date(2026, 12, 7)}]
        entries = {1: {"priority": None, "sprint": None}, 2: {"priority": "P1", "sprint": None},
                   3: {"priority": "P0", "sprint": None}, 4: {"priority": "P1", "sprint": "it1"},
                   5: {"priority": "P2", "sprint": "it1"}}
        rows = self.queue(entries, sprints, [queue_issue(n) for n in range(1, 6)])
        self.assertEqual([(r[0], r[1]) for r in rows], [("new", "4"), ("new", "3"), ("new", "2"), ("new", "1"),
                                                        ("wait", "5")])
        self.assertEqual(rows[-1][4], "priority P2 is deferred (board.deferred)")

    def test_board_off_keeps_issue_order_and_reads_no_board(self):
        replace(self, BOARD={}, queue_issues=lambda: [queue_issue(2), queue_issue(1)], CONCURRENCY=10,
                board_entries=lambda found: self.fail("read the board while it is off"))
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            job.cmd_queue()
        self.assertEqual([line.split("\t")[1] for line in out.getvalue().splitlines()], ["1", "2"])

    def test_queue_json_returns_exact_order_sprints_and_holds(self):
        sprints = [
            {"id": "it0", "title": "Sprint 0", "start": date(2026, 11, 23), "end": date(2026, 11, 30)},
            {"id": "it1", "title": "Sprint 1", "start": date(2026, 11, 30), "end": date(2026, 12, 7)},
            {"id": "it2", "title": "Sprint 2", "start": date(2026, 12, 7), "end": date(2026, 12, 14)},
        ]
        self.make_job(id="010-run", issue=10, title="Issue 10", stage="build", round=1)

        def make_issue(n, body="", labels=("factory",)):
            return {
                "number": n,
                "title": f"Issue {n}",
                "body": body,
                "html_url": f"https://github.com/o/r/issues/{n}",
                "labels": [{"name": lb} for lb in labels],
            }

        issues = [
            make_issue(1),
            make_issue(2),
            make_issue(3, labels=("factory", "bug")),
            make_issue(4),
            make_issue(5, body="Depends on #99"),
            make_issue(10),
        ]
        entries = {
            1: {"priority": None, "sprint": None},
            2: {"priority": "P1", "sprint": None},
            3: {"priority": "P0", "sprint": "it1"},
            4: {"priority": "P2", "sprint": "it1"},
            5: {"priority": "P0", "sprint": "it1"},
            10: {"priority": "P1", "sprint": "it1"},
        }
        self.gh.answers["GET repos/o/r/issues/99"] = {
            "number": 99, "state": "open", "state_reason": None,
            "html_url": "https://github.com/o/r/issues/99",
        }
        replace(self, BOARD=GITHUB_BOARD, CONCURRENCY=2, queue_issues=lambda: issues,
                board_entries=lambda found: entries, board_sprints=lambda: sprints, today=lambda: DAY)
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            job.main(["queue", "--json"])
        data = json.loads(out.getvalue())

        self.assertTrue(data["board_enabled"])
        self.assertEqual(data["priorities"], ["P0", "P1", "P2"])
        self.assertEqual(data["deferred"], ["P2"])
        self.assertEqual(data["concurrency"], 2)
        self.assertEqual(data["running_count"], 1)
        self.assertEqual(data["current_sprint"], {
            "id": "it1", "title": "Sprint 1", "start": "2026-11-30", "end": "2026-12-07",
        })
        self.assertEqual(data["sprints"], [
            {"id": "it0", "title": "Sprint 0", "start": "2026-11-23", "end": "2026-11-30"},
            {"id": "it1", "title": "Sprint 1", "start": "2026-11-30", "end": "2026-12-07"},
            {"id": "it2", "title": "Sprint 2", "start": "2026-12-07", "end": "2026-12-14"},
        ])
        self.assertEqual(
            [(it["order"], it["issue"], it["action"], it["note"], it["deferred"], it["job_id"], it["stage"])
             for it in data["items"]],
            [
                (1, 10, "resume", "round 1", False, "010-run", "build"),
                (2, 3, "new", "", False, None, None),
                (3, 2, "hold", "concurrency 2 reached", False, None, None),
                (4, 1, "hold", "concurrency 2 reached", False, None, None),
                (None, 4, "wait", "priority P2 is deferred (board.deferred)", True, None, None),
                (None, 5, "hold", "waiting for #99", False, None, None),
            ],
        )
        by_issue = {it["issue"]: it for it in data["items"]}
        self.assertEqual(by_issue[3], {
            "order": 2,
            "issue": 3,
            "title": "Issue 3",
            "url": "https://github.com/o/r/issues/3",
            "action": "new",
            "note": "",
            "priority": "P0",
            "sprint_id": "it1",
            "sprint_title": "Sprint 1",
            "deferred": False,
            "job_id": None,
            "stage": None,
            "labels": ["factory", "bug"],
        })

        # Board off returns board_enabled=False and empty board metadata in issue-number order.
        replace(self, BOARD={}, board_entries=lambda found: self.fail("read the board while it is off"),
                board_sprints=lambda: self.fail("read sprints while board is off"))
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            job.main(["queue", "--json"])
        off_data = json.loads(out.getvalue())
        self.assertFalse(off_data["board_enabled"])
        self.assertEqual(off_data["priorities"], [])
        self.assertEqual(off_data["deferred"], [])
        self.assertIsNone(off_data["current_sprint"])
        self.assertEqual(off_data["sprints"], [])
        self.assertEqual([it["issue"] for it in off_data["items"]], [10, 1, 2, 3, 4, 5])

    def test_queue_json_is_strictly_read_only_even_when_job_locked(self):
        self.make_job(id="001-merged", issue=1, title="Issue 1", stage="needs-human", pr=77)
        self.make_job(id="002-split", issue=2, title="Issue 2", stage="split", slices=[41, 42],
                      ended="2026-01-01T01:00:00Z")
        self.gh.answers["GET repos/o/r/pulls/77"] = {"state": "closed", "merged": True}
        self.gh.answers["GET repos/o/r/issues/41"] = {
            "number": 41, "state": "closed", "state_reason": "completed",
            "html_url": "https://github.com/o/r/issues/41",
        }
        self.gh.answers["GET repos/o/r/issues/42"] = {
            "number": 42, "state": "closed", "state_reason": "completed",
            "html_url": "https://github.com/o/r/issues/42",
        }
        issues = [
            {"number": 1, "title": "Issue 1", "body": "", "html_url": "https://github.com/o/r/issues/1",
             "labels": [{"name": "factory"}]},
            {"number": 2, "title": "Issue 2", "body": "", "html_url": "https://github.com/o/r/issues/2",
             "labels": [{"name": "factory"}]},
        ]
        replace(self, BOARD={}, CONCURRENCY=3, queue_issues=lambda: issues,
                advance=lambda *a, **kw: self.fail("queue --json must not call advance"),
                save=lambda *a, **kw: self.fail("queue --json must not call save"),
                label=lambda *a, **kw: self.fail("queue --json must not call label"))

        lock_path = job.job_dir("001-merged") / ".lock"
        lock_file = open(lock_path, "w")
        self.addCleanup(lock_file.close)
        job.portable.lock(lock_file)

        out = io.StringIO()
        err = io.StringIO()
        raised = []

        def run_cmd():
            try:
                with mock.patch.object(job.store, "close_merged",
                                       side_effect=AssertionError("queue --json must not call close_merged")), \
                        contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                    job.main(["queue", "--json"])
            except BaseException as exc:
                raised.append(exc)

        t = threading.Thread(target=run_cmd, daemon=True)
        t.start()
        t.join(timeout=3)
        self.assertFalse(t.is_alive(), "job queue --json blocked on a locked job")
        if raised:
            raise raised[0]

        self.assertEqual(job._locks, {})
        self.assertEqual(json.loads((job.job_dir("001-merged") / "job.json").read_text())["stage"], "needs-human")
        writes = [c for c in self.gh.calls if any(m in c for m in ("POST", "PATCH", "PUT", "DELETE"))]
        self.assertEqual(writes, [])
        self.assertNotIn("GET repos/o/r/pulls/77", self.gh.keys())

        data = json.loads(out.getvalue())
        by_issue = {it["issue"]: it for it in data["items"]}
        self.assertEqual(by_issue[1]["action"], "wait")
        self.assertEqual(by_issue[1]["stage"], "needs-human")
        self.assertEqual(by_issue[2]["action"], "skip")
        self.assertEqual(by_issue[2]["stage"], "split")
        self.assertIn("every slice is closed as completed", by_issue[2]["note"])


def intake_with(priority):
    text = intake_md()
    return text.replace("RESCOPED: yes\n", f"RESCOPED: yes\nPRIORITY: {priority}\n") if priority else text


class IntakePriorityTest(JobFilesTest):
    def setUp(self):
        super().setUp()
        self.recorded = []
        replace(self, BOARD=GITHUB_BOARD, record_priority=lambda n, p: self.recorded.append((n, p)))
        self.gh.answers["GET repos/o/r/issues?creator=op&state=all&per_page=100"] = [[]]

    def accept(self, priority, decision="ACCEPT", stage="spec"):
        j = self.make_job(stage="intake", round=0, agents={"reviewers": ["code"]})
        (job.job_dir(j["id"]) / "intake.md").write_text(intake_with(priority).replace("ACCEPT", decision, 1))
        return job.advance(job.sync(j), stage)

    def test_accept_records_intakes_priority(self):
        self.accept("P1")
        self.assertEqual(self.recorded, [(5, "P1")])

    def test_missing_or_unknown_priority_is_refused_before_anything_is_written(self):
        for priority in [None, "P7"]:
            with self.subTest(priority=priority):
                with self.assertRaises(job.Refused) as e:
                    self.accept(priority)
                self.assertIn("it must be exactly one of P0, P1, P2", str(e.exception))
                self.assertEqual(self.recorded, [])
                self.assertNotIn("POST repos/o/r/issues/5/comments", self.gh.keys())
                shutil.rmtree(job.job_dir("001-x"))

    def test_deferred_priority_must_be_a_reject(self):
        with self.assertRaises(job.Refused) as e:
            self.accept("P2")
        self.assertIn("intake must answer REJECT for deferred work", str(e.exception))
        self.assertEqual(self.recorded, [])

    def test_reject_records_the_priority_too(self):
        self.accept("P2", decision="REJECT", stage="rejected")
        self.assertEqual(self.recorded, [(5, "P2")])

    def test_board_off_needs_no_priority(self):
        replace(self, BOARD={})
        self.accept(None)
        self.assertEqual(self.recorded, [])


class RecordPriorityTest(unittest.TestCase):
    def test_a_priority_already_on_the_board_stands(self):
        sets = []
        replace(self, BOARD=GITEA_BOARD, GITEA=True, board_set=lambda n, **kw: sets.append((n, kw)),
                api_json=lambda path: {"number": 5, "labels": [{"name": "priority:P0"}], "milestone": None})
        job.record_priority(5, "P2")
        self.assertEqual(sets, [])
        replace(self, api_json=lambda path: {"number": 5, "labels": [], "milestone": None})
        job.record_priority(5, "P2")
        self.assertEqual(sets, [(5, {"priority": "P2"})])


class BoardCommandTest(unittest.TestCase):
    SPRINTS = [{"id": "it0", "title": "Sprint 0", "start": date(2026, 11, 23), "end": date(2026, 11, 30)},
               {"id": "it1", "title": "Sprint 1", "start": date(2026, 11, 30), "end": date(2026, 12, 7)},
               {"id": "it2", "title": "Sprint 2", "start": date(2026, 12, 7), "end": date(2026, 12, 14)}]

    def setUp(self):
        self.sets = []
        self.real_board_set = job.board_set
        replace(self, BOARD=GITHUB_BOARD, board_sprints=lambda: self.SPRINTS, today=lambda: DAY,
                queue_issues=lambda: [queue_issue(1), queue_issue(2), queue_issue(3)],
                board_entries=lambda issues: {1: {"priority": "P1", "sprint": "it0"},
                                              2: {"priority": "P0", "sprint": "it1"},
                                              3: {"priority": None, "sprint": None}},
                board_set=lambda n, **kw: self.sets.append((str(n), kw)))

    def board(self, *args):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            job.main(["board", *args])
        return out.getvalue()

    def test_listing_is_in_queue_order_with_the_current_sprint(self):
        self.assertEqual(self.board(), "current sprint: Sprint 1 (last day 2026-12-06)\n"
                                       "2\tP0\tSprint 1\tIssue 2\n1\tP1\tSprint 0\tIssue 1\n3\t-\t-\tIssue 3\n")

    def test_roll_moves_only_issues_whose_sprint_ended(self):
        self.assertEqual(self.board("roll"), "#1: moved to Sprint 1\n")
        self.assertEqual(self.sets, [("1", {"sprint": self.SPRINTS[1]})])

    def test_set_takes_next_none_or_a_title(self):
        self.board("set", "3", "--priority", "P0", "--sprint", "next")
        self.board("set", "3", "--sprint", "none")
        self.board("set", "3", "--sprint", "Sprint 0")
        self.assertEqual(self.sets, [("3", {"priority": "P0", "sprint": self.SPRINTS[2]}),
                                     ("3", {"priority": None, "sprint": False}),
                                     ("3", {"priority": None, "sprint": self.SPRINTS[0]})])

    def test_board_set_priority_none_clears_github_and_gitea(self):
        with self.subTest("github existing item via CLI"):
            replace(self, BOARD=GITHUB_BOARD, GITEA=False, board_set=self.real_board_set,
                    board_sprints=lambda: self.SPRINTS, today=lambda: DAY)
            gh = FakeGh(self, items=[[item(10, 5, "P1", "it1")]])
            out = self.board("set", "5", "--priority", "none")
            self.assertEqual(out, "#5: priority none\n")
            self.assertFalse([c for c in gh.calls if "POST" in c])
            self.assertEqual(gh.calls[-1][:3], ["gh", "api", f"{PATH}/items/10"])
            self.assertEqual(gh.bodies[-1], {"fields": [{"id": 3, "value": None}]})

        with self.subTest("github missing item is clean no-op"):
            replace(self, BOARD=GITHUB_BOARD, GITEA=False, board_set=self.real_board_set)
            gh = FakeGh(self, items=[[]])
            job.board_set(6, priority=False)
            self.assertFalse([c for c in gh.calls if "POST" in c])
            self.assertEqual(gh.bodies, [])

        with self.subTest("gitea removes all priority prefix labels via CLI"):
            calls = []
            replace(self, BOARD=GITEA_BOARD, GITEA=True, board_set=self.real_board_set,
                    board_sprints=lambda: [], today=lambda: DAY,
                    api=lambda path, *args: calls.append([path, *args]) or "",
                    api_json=lambda path, *args: {
                        "labels": [{"name": "priority:P1"}, {"name": "priority:P2"}, {"name": "factory"}]
                    })
            out = self.board("set", "5", "--priority", "none")
            self.assertEqual(out, "#5: priority none\n")
            self.assertEqual(calls, [
                ["issues/5/labels/priority%3AP1", "-X", "DELETE"],
                ["issues/5/labels/priority%3AP2", "-X", "DELETE"],
            ])

        with self.subTest("gitea with no priority labels writes nothing"):
            calls = []
            replace(self, BOARD=GITEA_BOARD, GITEA=True, board_set=self.real_board_set,
                    api=lambda path, *args: calls.append([path, *args]) or "",
                    api_json=lambda path, *args: {"labels": [{"name": "factory"}]})
            job.board_set(5, priority=False)
            self.assertEqual(calls, [])

    def test_bad_values_are_refused(self):
        for args in [("set", "3", "--priority", "P9"), ("set", "3", "--sprint", "Sprint 9"),
                     ("set", "3", "--owner", "me")]:
            with self.subTest(args=args), self.assertRaises(SystemExit), \
                    contextlib.redirect_stderr(io.StringIO()):
                self.board(*args)
        self.assertEqual(self.sets, [])

    def test_off_says_how_to_turn_it_on(self):
        replace(self, BOARD={})
        err = io.StringIO()
        with self.assertRaises(SystemExit), contextlib.redirect_stderr(err):
            self.board()
        self.assertIn("set `board.enabled` in factory/config.json", err.getvalue())


class IssueMdTest(JobFilesTest):
    def write(self, priority):
        shutil.rmtree(job.job_dir("001-x"), ignore_errors=True)
        j = self.make_job(stage="intake")
        replace(self, BOARD=GITHUB_BOARD, operator=lambda: "op",
                board_entries=lambda issues: {5: {"priority": priority, "sprint": None}},
                fetch_issue=lambda n: {"number": 5, "title": "x", "body": "Do x.", "user": {"login": "alice"},
                                       "html_url": "https://github.com/o/r/issues/5", "comments": []})
        job.write_issue_md(j)
        return self.read("issue.md")

    def test_issue_md_names_the_priority_on_the_board(self):
        self.assertIn("Opened by @alice. https://github.com/o/r/issues/5\n\nPriority on the board: P1.\n\nThe issue",
                      self.write("P1"))
        self.assertIn("Priority on the board: none.", self.write(None))

    def test_no_priority_line_while_the_board_is_off(self):
        self.write("P1")
        replace(self, BOARD={})
        job.write_issue_md(job.load("001-x"))
        self.assertNotIn("Priority on the board", self.read("issue.md"))


class CreateStatusTest(JobFilesTest):
    def test_create_marks_the_issue_in_progress_and_a_failure_only_warns(self):
        statuses = []
        replace(self, BOARD=GITHUB_BOARD, intake_worktree=lambda j: None, write_issue_md=lambda j: None,
                dependabot_pr=lambda i: None,
                fetch_issue=lambda n: {"number": 5, "title": "x", "state": "open", "body": "",
                                       "labels": [{"name": "factory"}],
                                       "html_url": f"https://github.com/o/r/issues/{n}"},
                board_set=lambda n, **kw: statuses.append((n, kw)) or (_ for _ in ()).throw(job.Refused("HTTP 403")))
        err = io.StringIO()
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(err):
            job.cmd_create("5")
        self.assertEqual(statuses, [(5, {"status": "In progress"})])
        self.assertIn("job: board: #5 keeps its status: HTTP 403", err.getvalue())
        self.assertTrue((job.job_dir("005-x") / "job.json").exists())


if __name__ == "__main__":
    unittest.main()
