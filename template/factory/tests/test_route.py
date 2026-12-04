"""Tests for factory/bin/route. Run from the repo root:

  python3 -m unittest discover -s factory/tests -v
"""

import importlib.machinery
import importlib.util
import unittest
from pathlib import Path

FACTORY = Path(__file__).resolve().parents[1]
_loader = importlib.machinery.SourceFileLoader("route", str(FACTORY / "bin" / "route"))
route = importlib.util.module_from_spec(importlib.util.spec_from_loader("route", _loader))
_loader.exec_module(route)
# The template's routing, not the installed config.json's, which a project may change.
CONFIG = {
    "routing": {"low": {"code": "sonnet"}, "medium": {"code": "opus"}, "high": {"code": "opus"}},
    "surface_reviewers": {"ui": {"ux": "opus", "ui": "opus"},
                          "security": {"low": {"security": "opus"}, "medium": {"security": "opus"},
                                       "high": {"security": "claude-mythos-5-2"}}},
    "builder_models": {"low": "sonnet", "medium": "opus", "high": "opus"},
}


class AgentsForTest(unittest.TestCase):
    def test_security_reviewer_model_follows_risk(self):
        models = [route.agents_for(r, ["security"], CONFIG)["reviewers"]["security"] for r in ["low", "medium", "high"]]
        self.assertEqual(models, ["opus", "opus", "claude-mythos-5-2"])

    def test_builder_model_follows_risk(self):
        models = [route.agents_for(r, [], CONFIG)["builder"] for r in ["low", "medium", "high"]]
        self.assertEqual(models, ["sonnet", "opus", "opus"])

    def test_without_builder_models_no_builder_is_routed(self):
        config = {"routing": {"low": {"code": "sonnet"}}, "surface_reviewers": {}}
        self.assertEqual(route.agents_for("low", [], config), {"reviewers": {"code": "sonnet"}})

    def test_flat_surface_entry_applies_to_every_risk(self):
        config = {"routing": {"low": {"code": "sonnet"}}, "surface_reviewers": {"ui": {"ui": "opus"}}}
        self.assertEqual(route.agents_for("low", ["ui"], config),
                         {"reviewers": {"code": "sonnet", "ui": "opus"}})

    def test_risk_keyed_surface_without_this_risk_is_refused(self):
        config = {"routing": {"low": {"code": "sonnet"}},
                  "surface_reviewers": {"security": {"high": {"security": "opus"}}}}
        with self.assertRaises(route.RouteError) as e:
            route.agents_for("low", ["security"], config)
        self.assertIn("no entry for risk 'low'", str(e.exception))

    def test_unknown_risk_and_surface_are_refused(self):
        with self.assertRaises(route.RouteError):
            route.agents_for("extreme", [], CONFIG)
        with self.assertRaises(route.RouteError):
            route.agents_for("low", ["database"], CONFIG)


if __name__ == "__main__":
    unittest.main()
