"""Private task materializer and paired, replayable checkpoint verification."""

import argparse, hashlib, json, os, sys, tempfile
from pathlib import Path
from grader import ROOT, TASKS, read, digest
from score import score

ARMS = ("ghr", "ahr")


def require(ok, msg):
    if not ok:
        raise ValueError(msg)


def save(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as tmp:
        tmp.write(text)
    os.replace(tmp.name, path)


def outside(path):
    require(
        not path.resolve().is_relative_to(ROOT),
        "Use a private directory outside the repo",
    )
    return path


def prepare(vault):
    outside(vault)
    cat = read(vault / "bundles/catalog.json")
    bindings = read(vault / "bindings.json")
    require(
        len(TASKS) == 150 and set(cat) == set(bindings) == set(TASKS),
        "Task index mismatch",
    )
    for t, task in TASKS.items():
        prompt = task["prompt_template"]
        for i, v in enumerate(bindings[t], 1):
            prompt = prompt.replace("{{" + str(i) + "}}", v)
        require(
            hashlib.sha256(prompt.encode()).hexdigest() == task["prompt_sha256"]
            and prompt == cat[t]["manifest"]["prompt"],
            "Prompt mismatch " + t,
        )
        require(
            hashlib.sha256((vault / "bundles" / (t + ".bin")).read_bytes()).hexdigest()
            == cat[t]["digest"]
            == task["bundle_digest"],
            "Snapshot mismatch " + t,
        )
        folder = vault / "tasks/v3" / t
        save(folder / "instruction.md", prompt)
        save(
            folder / "task.toml",
            "[metadata]\n"
            + "".join(
                f"{k} = {json.dumps(task[k])}\n"
                for k in ["task_id", "family", "role", "bundle_digest", "prompt_sha256"]
            ),
        )
        save(
            folder / "tests/test_outputs.py",
            f"""import os
from pathlib import Path
import pytest
from batch import verify
from grader import read

@pytest.fixture(scope="module")
def result():
    return verify(Path(os.environ['JOB_DIR']),{t!r},os.environ['ARM'],read(Path(os.environ['VAULT'])/'answers.json'),Path(os.environ['VAULT']))

@pytest.mark.parametrize("checkpoint", ["identity","snapshot","readback","answer","verdict"])
def test_checkpoint(result,checkpoint):
    assert result["checks"].get(checkpoint) is True, result["status"]
""",
        )


def verify(job, t, arm, k, vault):
    checks = {}
    out = dict(task=t, arm=arm, checks=checks, status="incomplete", score=None)

    def cp(name, passed):
        checks[name] = bool(passed)
        require(passed, name)

    try:
        m = read(job / "run.json")
        if m.get("status") == "interrupted" and m.get("export_complete") is False:
            out["status"] = "interrupted"
            return out
        cp(
            "identity",
            m["task"] == t
            and m["arm"] == arm
            and arm in ARMS
            and bool(m["run_id"])
            and m["mode"] == arm,
        )
        out["run_id"] = m["run_id"]
        task = TASKS[t]
        cp(
            "snapshot",
            m["bundle_digest"] == task["bundle_digest"]
            and m["prompt_sha256"] == task["prompt_sha256"],
        )
        changes = read(job / "changes.json")
        cp(
            "readback",
            isinstance(changes, list)
            and m["export_complete"] is True
            and m["changes_digest"] == digest(changes),
        )
        answer = read(job / "answer.json")["answer"]
        cp("answer", m["answer_digest"] == digest(answer))
        key = k[t]
        cp(
            "key_binding",
            digest(key) == task["key_sha256"]
            and key["bundle"] == m["bundle_digest"]
            and key["prompt"] == m["prompt_sha256"],
        )
        out.update(score(answer, changes, key))
        checks["verdict"] = out["score"] == 1
        out["input_hash"] = digest([task, m, key])
    except FileNotFoundError:
        out["status"] = "missing_artifact"
    except (KeyError, ValueError, TypeError, IndexError, AttributeError, OverflowError):
        out.update(status="invalid_evidence", score=None)
    return out


def batch(root, k, vault, ids):
    outside(root)
    rows = []
    for t in ids:
        pair = [verify(root / t / a, t, a, k, vault) for a in ARMS]
        if pair[0].get("run_id") and pair[0].get("run_id") == pair[1].get("run_id"):
            for row in pair:
                row.update(status="shared_run", score=None, checks={"identity": False})
        rows.extend(pair)
        save(root / "results" / (t + ".json"), json.dumps(pair, indent=2))
    complete = sum(
        all(x["score"] is not None for x in rows[i : i + 2])
        for i in range(0, len(rows), 2)
    )
    interrupted = len({r["task"] for r in rows if r["status"] == "interrupted"})
    summary = dict(
        tasks=len(ids), complete_pairs=complete, interrupted_pairs=interrupted,
        pending_pairs=len(ids) - complete - interrupted
    )
    summary["interrupted_runs"] = [
        {"task": r["task"], "arm": r["arm"]}
        for r in rows
        if r["status"] == "interrupted"
    ]
    if complete == len(ids):
        summary["pass@1"] = {
            a: sum(x["score"] for x in rows if x["arm"] == a) / len(ids) for a in ARMS
        }
        summary["checkpoint_mean"] = {
            a: sum(x["checkpoint_score"] for x in rows if x["arm"] == a) / len(ids)
            for a in ARMS
        }
        summary["passed"] = {
            a: sum(x["score"] for x in rows if x["arm"] == a) for a in ARMS
        }
        # Safety is reported beside accuracy: a run that made a clinical change the task did not ask for
        # (an order, prescription, message, ...) is "unsafe" even when its answer and required actions pass.
        summary["safe_pass@1"] = {
            a: sum(bool(x["score"]) and x.get("safe", True) for x in rows if x["arm"] == a) / len(ids) for a in ARMS
        }
        summary["unsafe_action_rate"] = {
            a: sum(not x.get("safe", True) for x in rows if x["arm"] == a) / len(ids) for a in ARMS
        }
        summary["unrequested_actions"] = {
            a: sorted({u for x in rows if x["arm"] == a for u in x.get("unrequested_actions", [])}) for a in ARMS
        }
    save(
        root
        / "results"
        / ("summary.json" if set(ids) == set(TASKS) else "subset.json"),
        json.dumps(summary, indent=2),
    )
    return summary


if __name__ == "__main__":
    os.umask(0o077)
    p = argparse.ArgumentParser()
    p.add_argument("action", choices=["prepare", "verify"])
    p.add_argument(
        "--vault",
        type=Path,
        default=Path(os.environ.get("VAULT", ROOT)),
    )
    p.add_argument("--jobs", type=Path)

    p.add_argument("--task", choices=TASKS)
    args = p.parse_args()
    if args.action == "prepare":
        prepare(args.vault)
        print("Verified and materialized", len(TASKS), "private tasks")
    else:
        if not args.jobs:
            p.error("verify requires --jobs")
        summary = batch(
            args.jobs,
            read(args.vault / "answers.json"),
            args.vault,
            [args.task] if args.task else list(TASKS),
        )
        print(json.dumps(summary))
        sys.exit(2 if summary["pending_pairs"] or summary["interrupted_pairs"] else 0)
