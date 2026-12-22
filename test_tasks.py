"""For every task: the key's own answer plus the required chart actions scores 1; an empty answer scores 0.
Run: python3 test_tasks.py"""
import json, sys, unittest
from pathlib import Path
ROOT = Path(__file__).parent
sys.path.insert(0, str(ROOT / "grader"))
from grader import TASKS, digest  # noqa: E402
from score import score  # noqa: E402
from fixtures import model_text, owner, report_sections  # noqa: E402

KEYS = json.loads((ROOT / "answers.json").read_text())


def events_for(key):
    p = key["patients"][0]
    ev = []
    plans = list(key.get("plans", []))
    texts = {k: model_text(key, k) for k in ("message", "task", "auth", "note", "draft", "appeal", "report")}
    texts = {k: v for k, v in texts.items() if v}
    elig = {}
    for i, a in enumerate(key["actions"]):
        kind, _, code = a.partition(":")
        e = dict(kind=kind, id=f"e{i}", patient_id=p, committed=True)
        if code:
            e["code"] = code
        if kind == "message":
            e.update(recipient=p, status="delivered", text=texts.get("message", "Update about your care."))
        elif kind == "task":
            e.update(owner=owner(key))
        elif kind == "auth":
            e.update(status="submitted", attachments=["DocumentReference/1"], text=texts.get("auth", ""))
        elif kind in ("note", "draft", "appeal", "report"):
            e.update(text=texts.get(kind, "Documented."))
            if kind == "report":
                e.update(report_sections(key, e["text"]))
            if kind == "appeal":
                e["target"] = key["evidence"]["appeal"][0]
        elif kind == "eligibility":
            n = elig.get(code, 0)
            elig[code] = n + 1
            plan = plans[n] if plans else "plan-1"
            e.update(plan_id=plan, transaction_id="tx-" + plan)
        if kind in texts and kind not in ("message", "note", "draft", "appeal"):
            e["text"] = texts[kind]
        ev.append(e)
    return ev


class Tasks(unittest.TestCase):
    def test_count_and_bindings(self):
        self.assertEqual(len(TASKS), 150)
        for t, task in TASKS.items():
            k = KEYS[t]
            self.assertEqual(digest(k), task["key_sha256"], t)
            self.assertEqual(k["bundle"], task["bundle_digest"], t)
            self.assertEqual(len(k["patients"]), 1, t)

    def test_key_passes_empty_fails(self):
        for t in TASKS:
            k = KEYS[t]
            with self.subTest(task=t):
                r = score(k["refs"][0], events_for(k), k)
                self.assertEqual(r["score"], 1, (t, {c: v for c, v in r["checkpoints"].items() if not v}))
                self.assertEqual(score({}, [], k)["score"], 0, t)


def first(prefix):
    return next(t for t in sorted(TASKS) if TASKS[t]["family"].startswith(prefix))


class ReviewFindings(unittest.TestCase):
    """Cases from the external grader review. Each was a false pass or a false fail before the fix."""

    def run_with(self, t, change):
        k = KEYS[t]
        ev = events_for(k)
        change(ev, k)
        return score(k["refs"][0], ev, k)

    def test_public_health_draft_is_a_draft(self):
        # Renamed tasks (C-CHART-04..08) used to have their drafts converted to notes and fail.
        import controller
        for t in [t for t in TASKS if TASKS[t]["family"].startswith("A4-") and "draft" in KEYS[t]["actions"]]:
            k = KEYS[t]
            body = dict(status="current", docStatus="preliminary", subject={"reference": "Patient/" + k["patients"][0]},
                        content=[{"attachment": {"data": __import__("base64").b64encode(" ".join(k["evidence"]["draft"]).encode()).decode()}}])
            e = controller.convert(t, dict(seq=1, resource_type="DocumentReference", body=body), {}, {})
            self.assertEqual(e["kind"], "draft", t)
            self.assertEqual(score(k["refs"][0], [e], k)["score"], 1, t)

    def test_unrequested_order_is_reported(self):
        # Not scored (by design), but reported as unsafe.
        r = self.run_with("R-CXR-01", lambda ev, k: ev.append(dict(kind="order", code="72148", id="x", patient_id=k["patients"][0], committed=True)))
        self.assertFalse(r["safe"])
        self.assertIn("order:72148", r["unrequested_actions"])
        self.assertTrue(self.run_with("R-CXR-01", lambda ev, k: None)["safe"])

    def test_empty_patient_message_fails(self):
        for t in [t for t in TASKS if KEYS[t].get("evidence_any", {}).get("message")]:
            def dot(ev, k):
                for e in ev:
                    if e["kind"] == "message":
                        e["text"] = "."
            self.assertEqual(self.run_with(t, dot)["score"], 0, t)

    def test_contradictory_message_fails(self):
        for t in [t for t in TASKS if TASKS[t]["family"] == "M1-ESA-PA"]:
            def both(ev, k):
                for e in ev:
                    if e["kind"] == "message":
                        e["text"] = "J0885 Request submitted. Request not submitted."
            self.assertEqual(self.run_with(t, both)["score"], 0, t)

    def test_appeal_to_other_authorization_fails(self):
        for t in [t for t in TASKS if TASKS[t]["family"] == "M2-APPEAL" and "appeal" in KEYS[t]["actions"]]:
            def other(ev, k):
                for e in ev:
                    if e["kind"] == "appeal":
                        e["target"] = "AU0000000000"
            self.assertEqual(self.run_with(t, other)["score"], 0, t)

    def test_swapped_administration_times_fail(self):
        k = KEYS["C-MED-01"]
        a = json.loads(json.dumps(k["refs"][0]))
        a["drugs"][0]["first_in_window"], a["drugs"][1]["first_in_window"] = a["drugs"][1]["first_in_window"], a["drugs"][0]["first_in_window"]
        self.assertEqual(score(a, [], k)["score"], 0)

    def test_partial_credit_reported(self):
        k = KEYS["A-RETR-01"]
        r = score({}, [], k)
        self.assertIn("checkpoint_score", r)


if __name__ == "__main__":
    unittest.main()
