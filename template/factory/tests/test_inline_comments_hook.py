"""Tests for factory/bin/inline-comments-hook. Run from the repo root:

  python3 -m unittest discover -s factory/tests -v

Each test builds throwaway git repos under tempfile, changes C#, Terraform,
Python, Dockerfiles, YAML or shell in them the way Claude would, then runs the hook as a subprocess with hook event JSON on
stdin, as Claude Code does.
"""

import hashlib
import json
import os
import shlex
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
HOOK = ROOT / "factory" / "bin" / "inline-comments-hook"
OWNER_RULE = "This is the repository owner's rule, not a tool fault."
FIX = ("Remove each comment listed below. The reason for a change goes in the commit message and the PR "
       "description, not in the code")
VARIANTS = ("Moving the text into a string, an attribute, a pragma or a variant form breaks the same rule. Do not "
            "retry with a variant; remove the comment.")
TYPES = ("- C# (`.cs`): `//` comments, `/* */` blocks and `#region` or `#endregion` lines.\n"
         "- Terraform (`.tf`, `.tftest.hcl`): `#` and `//` comments and `/* */` blocks.\n"
         "- Python (`.py`, or a `#!` python script): `#` comments.\n"
         "- Dockerfiles: `#` comment lines.\n"
         "- YAML (`.yml`, `.yaml`): `#` comments; block-scalar bodies such as a workflow `run: |` are not checked.\n"
         "- Shell (`.sh`, or a shell `#!` script): `#` comments; heredoc bodies are not checked.")
ALLOWED = ("Doc comments are fine (C# `///`, Python docstrings), and so are lines a tool reads: scanner directives "
           "such as `#trivy:ignore:...` and `# shellcheck ...`, shebangs and a Dockerfile's `# syntax=` line.")
TF_BASE = 'resource "a" "b" {\n  # old\n  name = "b"\n}\n'
PY_BASE = '"""Doc."""\n\n# old\nx = 1\n'
YAML_BASE = "on: push\njobs: {}\n"
SH_BASE = "#!/bin/sh\necho a\n"
APPLIED = "Your edit has been applied"

BASE = """namespace A;

public class A
{
    // old
    public int B()
    {
        return 1;
    }
}
"""
GIT_ENV = {"GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t",
           "GIT_COMMITTER_EMAIL": "t@t"}


class HookTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(os.path.realpath(tmp.name))
        self.repo = self.make_repo("repo")
        self.file = self.repo / "src" / "A.cs"

    def make_repo(self, name, files=None):
        repo = self.tmp / name
        repo.mkdir()
        self.git(repo, "init", "-q", "-b", "main")
        for path, text in (files or {"src/A.cs": BASE}).items():
            (repo / path).parent.mkdir(parents=True, exist_ok=True)
            (repo / path).write_text(text)
            self.git(repo, "add", path)
        self.git(repo, "commit", "-q", "--no-verify", "-m", "base")
        return repo

    def git(self, repo, *args):
        subprocess.run(["git", "-c", "commit.gpgsign=false", *args], cwd=repo, env={**os.environ, **GIT_ENV},
                       check=True, capture_output=True)

    def run_hook(self, event, raw=None):
        stdin = raw if raw is not None else json.dumps(event)
        return subprocess.run([sys.executable, str(HOOK)], input=stdin, capture_output=True, text=True, cwd=self.tmp)

    def edit_event(self, path, tool="Edit", cwd=None):
        return {"hook_event_name": "PostToolUse", "tool_name": tool, "cwd": str(cwd or self.repo),
                "tool_input": {"file_path": str(path)}}

    def stop_event(self, cwd=None, name="Stop", active=False):
        return {"hook_event_name": name, "cwd": str(cwd or self.repo), "stop_hook_active": active}

    def bash_event(self, command, cwd=None):
        return {"hook_event_name": "PreToolUse", "tool_name": "Bash", "cwd": str(cwd or self.repo),
                "tool_input": {"command": command}}

    def edit(self, old, new, path=None):
        (path or self.file).write_text(BASE.replace(old, new))

    def snapshot(self):
        """Every file under the temp folder outside .git, with a hash of its bytes."""
        return {str(p): hashlib.sha256(p.read_bytes()).hexdigest() for p in self.tmp.rglob("*")
                if p.is_file() and ".git" not in p.relative_to(self.tmp).parts}

    def assert_refused(self, event, *lines, root=None, staged=False):
        before = self.snapshot()
        res = self.run_hook(event)
        self.assertEqual(res.returncode, 2, res.stderr)
        self.assertEqual(res.stdout, "")
        self.assertIn(OWNER_RULE, res.stderr)
        self.assertIn(FIX, res.stderr)
        self.assertIn(VARIANTS, res.stderr)
        self.assertIn(TYPES, res.stderr)
        self.assertIn(ALLOWED, res.stderr)
        heading = f"Staged in {root or self.repo} (" if staged else f"In {root or self.repo}:"
        self.assertIn(heading, res.stderr)
        for line in lines:
            self.assertIn(f"\n{line}", res.stderr)
        self.assertEqual(self.snapshot(), before)
        return res

    def assert_quiet(self, event):
        res = self.run_hook(event)
        self.assertEqual((res.returncode, res.stdout, res.stderr), (0, "", ""))

    def assert_fails_open(self, event, raw=None):
        res = self.run_hook(event, raw)
        self.assertEqual(res.returncode, 1, res.stderr)
        self.assertTrue(res.stderr.startswith("inline-comments-hook:"), res.stderr)
        self.assertEqual(len(res.stderr.strip().splitlines()), 1)

    def test_edit_adding_a_comment_is_refused_and_the_file_is_left_alone(self):
        self.edit("        return 1;", "        // why\n        return 1;")
        before = self.file.read_bytes()
        res = self.assert_refused(self.edit_event(self.file), "src/A.cs:8: // why")
        self.assertIn(APPLIED, res.stderr)
        self.assertEqual(self.file.read_bytes(), before)

    def test_each_workaround_is_refused_in_turn(self):
        self.edit("        return 1;", "        /* why */\n        return 1;")
        self.assert_refused(self.edit_event(self.file), "src/A.cs:8: /* why */")

        self.edit("        return 1;", "        #region why\n        return 1;\n        #endregion")
        self.assert_refused(self.edit_event(self.file), "src/A.cs:8: #region why", "src/A.cs:10: #endregion")

        self.edit("        return 1;", "        // why\n        return 1;")
        res = self.assert_refused(self.stop_event(), "src/A.cs:8: // why")
        self.assertNotIn(APPLIED, res.stderr)

        (self.repo / "src" / "New.cs").write_text(BASE.replace("        return 1;", "        // why\n        return 1;"))
        self.assert_refused(self.stop_event(name="SubagentStop"), "src/A.cs:8: // why", "src/New.cs:5: // old",
                            "src/New.cs:8: // why")

        clean = self.make_repo("clean")
        command = f"cd {shlex.quote(str(self.repo))} && git add -A && git commit -m x"
        self.assert_refused(self.bash_event(command, cwd=clean), "src/A.cs:8: // why", "src/New.cs:8: // why")
        self.assert_quiet(self.bash_event("git commit -m x", cwd=clean))

    def test_commit_checks_only_the_tree_it_commits_in(self):
        self.edit("return 1;", "return 2; // person wip")
        worktree = self.make_repo("worktree")
        self.assert_quiet(self.bash_event(f"cd {shlex.quote(str(worktree))} && git commit -am x"))
        self.assert_refused(self.bash_event("git commit -am x"), "src/A.cs:8: // person wip")

        (worktree / "src" / "A.cs").write_text(BASE.replace("return 1;", "return 2; // why"))
        self.assert_refused(self.bash_event(f"cd {shlex.quote(str(worktree))} && git commit -am x"),
                            "src/A.cs:8: // why", root=worktree)
        self.assert_quiet(self.bash_event("git commit -am x", cwd=self.make_repo("clean")))

    def test_staged_comment_removed_on_disk_is_still_refused(self):
        self.edit("        return 1;", "        // why\n        return 1;")
        self.git(self.repo, "add", "src/A.cs")
        self.edit("return 1;", "return 1;")
        for command in ("git commit -m x", "git commit -am x", "git commit src/A.cs -m x"):
            with self.subTest(command):
                res = self.assert_refused(self.bash_event(command), "src/A.cs:8: // why", staged=True)
                self.assertIn("`git add` the fixed file", res.stderr)
                self.assertNotIn(f"In {self.repo}:", res.stderr)
        self.assert_refused(self.stop_event(), "src/A.cs:8: // why", staged=True)
        self.assert_quiet(self.edit_event(self.file))

        self.git(self.repo, "add", "src/A.cs")
        self.assert_quiet(self.bash_event("git commit -m x"))
        self.assert_quiet(self.stop_event())

    def test_comment_on_disk_and_staged_is_listed_once(self):
        self.edit("return 1;", "return 2; // why")
        self.git(self.repo, "add", "src/A.cs")
        res = self.assert_refused(self.bash_event("git commit -m x"), "src/A.cs:8: // why")
        self.assertEqual(res.stderr.count("src/A.cs:8: // why"), 1)
        self.assertNotIn("Staged in", res.stderr)

    def test_allowed_changes_are_not_refused(self):
        cases = {
            "doc comment": lambda: self.edit("    public int B()", "    /// <summary>B.</summary>\n    public int B()"),
            "string": lambda: self.edit("return 1;", 'return "-- // not a comment /* */".Length;'),
            "generated name": lambda: self.write_new("src/Model.g.cs", "namespace G;\n// generated\n"),
            "generated header": lambda: self.write_new(
                "src/Snapshot.cs", "// <auto-generated />\nnamespace G;\n// snapshot\n"),
            "licence header": lambda: self.write_new(
                "src/Header.cs", "// Copyright Example. Licensed under MIT.\nnamespace H;\n\npublic class H;\n"),
            "other line": lambda: self.edit("return 1;", "return 2;"),
            "deleted comment": lambda: self.edit("    // old\n", ""),
        }
        for name, change in cases.items():
            with self.subTest(name):
                self.git(self.repo, "reset", "-q", "--hard")
                self.git(self.repo, "clean", "-q", "-fd")
                path = change() or self.file
                self.assert_quiet(self.edit_event(path, tool="Write"))
                self.assert_quiet(self.stop_event())

    def write_new(self, path, text):
        (self.repo / path).write_text(text)
        return self.repo / path

    def test_quiet_exits(self):
        self.edit("return 1;", "return 2; // why")
        self.assert_quiet(self.edit_event(self.repo / "README.md"))
        self.assert_quiet(self.edit_event(self.repo / "src" / "app.ts"))
        self.assert_quiet(self.bash_event("ls"))
        self.assert_quiet(self.bash_event("git log --grep=committed"))
        self.assert_quiet({"hook_event_name": "Notification", "cwd": str(self.repo)})
        self.assert_quiet(self.stop_event(cwd=self.make_repo("unchanged")))

    def test_upper_case_extension_is_checked(self):
        upper = self.write_new("src/B.CS", "namespace B;\n// why\n")
        self.assert_refused(self.edit_event(upper), "src/B.CS:2: // why")

    def test_terraform_python_and_dockerfile_comments_are_refused_on_edit_commit_and_stop(self):
        repo = self.make_repo("typed", {"infra/main.tf": TF_BASE, "tools/a.py": PY_BASE, "bin/tool": "#!/usr/bin/env "
                                        "python3\nx = 1\n", "Dockerfile": "FROM a\nRUN true\n"})
        tf, py, tool, docker = (repo / "infra/main.tf", repo / "tools/a.py", repo / "bin/tool", repo / "Dockerfile")
        tf.write_text(TF_BASE.replace('  name = "b"', '  # note\n  name = "b"'))
        py.write_text(PY_BASE.replace("x = 1", "x = 1  # note"))
        tool.write_text("#!/usr/bin/env python3\nx = 1  # why\n")
        docker.write_text("FROM a\n# note\nRUN true\n")
        self.assert_refused(self.edit_event(tf, cwd=repo), "infra/main.tf:3: # note", root=repo)
        self.assert_refused(self.edit_event(py, tool="Write", cwd=repo), "tools/a.py:4: # note", root=repo)
        self.assert_refused(self.edit_event(tool, cwd=repo), "bin/tool:2: # why", root=repo)
        self.assert_refused(self.edit_event(docker, cwd=repo), "Dockerfile:2: # note", root=repo)
        lines = ("Dockerfile:2: # note", "bin/tool:2: # why", "infra/main.tf:3: # note", "tools/a.py:4: # note")
        self.assert_refused(self.bash_event("git commit -am x", cwd=repo), *lines, root=repo)
        self.assert_refused(self.stop_event(cwd=repo), *lines, root=repo)
        self.git(repo, "add", "-A")
        tf.write_text(TF_BASE)
        py.write_text(PY_BASE)
        res = self.assert_refused(self.bash_event("git commit -m x", cwd=repo), *lines, root=repo, staged=True)
        self.assertIn(f"In {repo}:", res.stderr)

    def test_edit_deleting_a_terraform_or_python_comment_is_not_refused(self):
        repo = self.make_repo("typed", {"infra/main.tf": TF_BASE, "tools/a.py": PY_BASE})
        (repo / "infra/main.tf").write_text(TF_BASE.replace("  # old\n", ""))
        (repo / "tools/a.py").write_text(PY_BASE.replace("# old\n", ""))
        for path in ("infra/main.tf", "tools/a.py"):
            with self.subTest(path):
                self.assert_quiet(self.edit_event(repo / path, cwd=repo))
        self.assert_quiet(self.bash_event("git commit -am x", cwd=repo))
        self.assert_quiet(self.stop_event(cwd=repo))

    def test_yaml_and_shell_comments_are_refused_on_edit_commit_and_stop(self):
        repo = self.make_repo("typed", {"y.yml": YAML_BASE, "run.sh": SH_BASE, "bin/go": "#!/usr/bin/env bash\necho\n"})
        yml, sh, script = (repo / "y.yml", repo / "run.sh", repo / "bin/go")
        yml.write_text(YAML_BASE + "y: 2 # why\n")
        sh.write_text(SH_BASE + "# note\necho b\n")
        script.write_text("#!/usr/bin/env bash\necho # why\n")
        self.assert_refused(self.edit_event(yml, cwd=repo), "y.yml:3: # why", root=repo)
        self.assert_refused(self.edit_event(sh, tool="Write", cwd=repo), "run.sh:3: # note", root=repo)
        self.assert_refused(self.edit_event(script, cwd=repo), "bin/go:2: # why", root=repo)
        lines = ("bin/go:2: # why", "run.sh:3: # note", "y.yml:3: # why")
        self.assert_refused(self.bash_event("git commit -am x", cwd=repo), *lines, root=repo)
        self.assert_refused(self.stop_event(cwd=repo), *lines, root=repo)
        self.git(repo, "add", "-A")
        yml.write_text(YAML_BASE)
        sh.write_text(SH_BASE)
        self.assert_refused(self.bash_event("git commit -m x", cwd=repo), *lines, root=repo, staged=True)

    def test_yaml_block_scalar_and_shell_heredoc_comments_are_not_refused(self):
        repo = self.make_repo("typed", {"y.yml": YAML_BASE, "run.sh": SH_BASE})
        (repo / "y.yml").write_text(YAML_BASE + "steps:\n  - run: |\n      # setup\n      echo a\n")
        (repo / "run.sh").write_text(SH_BASE + "cat <<'EOF'\n# text\nEOF\n")
        for path in ("y.yml", "run.sh"):
            with self.subTest(path):
                self.assert_quiet(self.edit_event(repo / path, cwd=repo))
        self.assert_quiet(self.bash_event("git commit -am x", cwd=repo))
        self.assert_quiet(self.stop_event(cwd=repo))

    def test_markdown_shell_header_and_unscannable_files_are_not_refused(self):
        repo = self.make_repo("typed", {"README.md": "x\n"})
        (repo / "README.md").write_text("# heading\nx\n")
        (repo / "run.sh").write_text("#!/bin/sh\n# x\necho\n")
        (repo / "bad.py").write_text('x = 1  # note\ns = """never closed\n')
        (repo / "bad.sh").write_text("echo 'never closed # note\n")
        for path in ("README.md", "run.sh", "bad.py", "bad.sh"):
            with self.subTest(path):
                self.assert_quiet(self.edit_event(repo / path, cwd=repo))
        self.assert_quiet(self.stop_event(cwd=repo))

    def test_stop_loop_guard(self):
        self.edit("return 1;", "return 2; // why")
        self.assert_quiet(self.stop_event(active=True))
        self.assert_quiet(self.stop_event(name="SubagentStop", active=True))

    def test_fails_open(self):
        outside = self.tmp / "outside"
        outside.mkdir()
        (outside / "X.cs").write_text("namespace X;\n// why\n")
        self.assert_fails_open(None, raw="not json")
        self.assert_fails_open(None, raw="[]")
        self.assert_fails_open({"hook_event_name": "PostToolUse", "tool_name": "Edit"})
        self.assert_fails_open({"cwd": str(self.repo)})
        self.assert_fails_open(self.edit_event(outside / "X.cs", cwd=outside))
        self.assert_fails_open(self.stop_event(cwd=outside))
        empty = self.tmp / "empty"
        empty.mkdir()
        self.git(empty, "init", "-q", "-b", "main")
        (empty / "X.cs").write_text("namespace X;\n// why\n")
        self.assert_fails_open(self.stop_event(cwd=empty))

    def test_hostile_names_are_only_ever_arguments(self):
        name = "a b'$(touch pwned);x" if os.name == "nt" else "a b'\"$(touch pwned);x"
        weird = self.repo / "src" / f"{name}.cs"
        weird.write_text("namespace W;\n// why\n")
        self.assert_refused(self.edit_event(weird), f"src/{name}.cs:2: // why")
        weird.write_text("namespace W;\n")
        self.assert_quiet(self.edit_event(weird))

        hostile = self.make_repo(name, {"src/A.cs": BASE})
        self.edit("return 1;", "return 2; // why", path=hostile / "src" / "A.cs")
        command = f"cd {shlex.quote(str(hostile))}; git commit -am x"
        self.assert_refused(self.bash_event(command, cwd=self.make_repo("clean")), "src/A.cs:8: // why",
                            root=hostile)
        self.assertEqual(list(self.tmp.rglob("pwned")), [])
        self.assertFalse((ROOT / "pwned").exists())

    def test_antigravity_hook_protocol(self):
        self.edit("return 1;", "return 2; // why")
        post = {"hookEventName": "PostToolUse", "cwd": str(self.repo),
                "toolCall": {"name": "edit_file", "args": {"Path": str(self.repo / "src/A.cs")}}}
        res = self.run_hook(post)
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn("src/A.cs:8: // why", json.loads(res.stdout)["overwriteResult"])

        pre = {"hookEventName": "PreToolUse", "cwd": str(self.repo),
               "toolCall": {"name": "run_command", "args": {"CommandLine": "git commit -am x"}}}
        res = self.run_hook(pre)
        self.assertEqual(res.returncode, 0, res.stderr)
        out = json.loads(res.stdout)
        self.assertEqual(out["decision"], "deny")
        self.assertIn("src/A.cs:8: // why", out["reason"])

        stop = {"hookEventName": "Stop", "cwd": str(self.repo),
                "terminationReason": "NO_TOOL_CALL", "continuationActive": False}
        res = self.run_hook(stop)
        self.assertEqual(res.returncode, 0, res.stderr)
        out = json.loads(res.stdout)
        self.assertEqual(out["decision"], "continue")
        self.assertIn("src/A.cs:8: // why", out["reason"])

        stop_guard = {**stop, "continuationActive": True}
        self.assertEqual(json.loads(self.run_hook(stop_guard).stdout), {})

        stop_canceled = {**stop, "terminationReason": "USER_CANCELED"}
        self.assertEqual(json.loads(self.run_hook(stop_canceled).stdout), {})

        self.edit("return 2; // why", "return 2;")
        self.assertEqual(json.loads(self.run_hook(post).stdout), {})
        self.assertEqual(json.loads(self.run_hook(pre).stdout), {})
        self.assertEqual(json.loads(self.run_hook(stop).stdout), {})


if __name__ == "__main__":
    unittest.main()
