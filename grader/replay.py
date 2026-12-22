"""Synthetic protocol tests. No trajectories are model runs."""

from batch import *
import tempfile
from fixtures import model_text, owner, report_sections

v = ROOT
k = read(v / "answers.json")
assert set(k) == set(TASKS) and len(k) == 150


def fixture(action, i, patient):
    kind, _, code = action.partition(":")
    return dict(
        kind=kind,
        id=str(i),
        patient_id=patient,
        code=code,
        committed=True,
        recipient=patient,
        text="fixture",
        owner="fixture",
        status="submitted" if kind == "auth" else "filed" if kind == "appeal" else "delivered",
        attachments=["fixture"],
    )


with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    for t, key in k.items():
        events = [
            fixture(a, i, key["patients"][0]) for i, a in enumerate(key["actions"])
        ]
        if "plans" in key:
            for n, plan in enumerate(key["plans"]):
                for row in events[1 + n * 2 : 3 + n * 2]:
                    row.update(plan_id=plan, transaction_id="check-" + str(n))
        for event in events:
            event["text"] = model_text(key, event["kind"]) or "fixture"
            if event["kind"] == "report":
                event.update(report_sections(key, event["text"]))
            if event["kind"] == "task":
                event["owner"] = owner(key)
            if event["kind"] == "appeal":
                event["target"] = key["evidence"]["appeal"][0]
        ans = key["refs"][0]
        for ref in key["refs"]:
            assert score(ref, events, key)["score"] == 1, t
        # Extra fields are allowed (e.g. the inputs used); a missing field still fails.
        assert score(dict(ans, extra_note=True), events, key)["score"] == 1, t
        assert not score({k: v for k, v in list(ans.items())[1:]}, events, key)["score"], t
        assert not score(dict.fromkeys(ans, "INVALID"), events, key)["score"], t
        # Chart changes the task does not judge are ignored.
        assert score(ans, events + [fixture("unexpected", 998, key["patients"][0])], key)["score"] == 1, t
        # An extra action of a kind the task judges still fails.
        from score import judged_kinds
        judged = sorted(x for x in judged_kinds(key) if x not in ("estimate", "InsEstimate"))
        if judged:
            extra = judged[0] + (":99999" if judged[0] in ("auth", "order", "eligibility") else "")
            assert not score(ans, events + [fixture(extra, 999, key["patients"][0])], key)["score"], t
        assert not score({}, [], key)["score"]
        for field in ans:
            assert not score({k: v for k, v in ans.items() if k != field}, events, key)[
                "score"
            ]
        for i, e in enumerate(events):
            for change in [dict(patient_id="wrong"), dict(committed=False)] + (
                [dict(text="wrong", impression="wrong", findings="wrong")] if any(e["kind"] in key.get(f, {}) for f in ("evidence", "evidence_any", "claims", "decision", "evidence_values")) else []
            ):
                bad = events.copy()
                bad[i] = {**e, **change}
                assert not score(ans, bad, key)["score"], (t, i)
        if events:
            assert not score(ans, events[:-1], key)["score"]
        for a in ARMS:
            job = root / t / a
            m = dict(
                task=t,
                arm=a,
                mode=a,
                run_id=t + a,
                bundle_digest=key["bundle"],
                prompt_sha256=key["prompt"],
                changes_digest=digest(events),
                answer_digest=digest(ans),
                export_complete=True,
            )
            save(job / "run.json", json.dumps(m))
            assert verify(job, t, a, k, v)["score"] is None
            save(job / "changes.json", json.dumps(events))
            save(job / "answer.json", json.dumps(dict(answer=ans)))
    result = batch(root, k, v, list(TASKS))
    print("Synthetic fixture replay", result)
    assert result["passed"] == dict(ghr=150, ahr=150)
