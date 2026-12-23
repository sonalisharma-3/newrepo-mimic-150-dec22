"""Score saved runs again with the current grader. No model or website is used.

  python3 grader/rescore.py ~/mimic150-runs                  # compare only, nothing is written
  python3 grader/rescore.py ~/mimic150-runs --write          # update agent/score.json and agent/metrics.json
  python3 grader/rescore.py ~/mimic150-runs --report out.json

Reads each run's saved answer.json and changes.json. The first score a run ever had is kept in
agent/score.original.json. Runs the site did not grade are skipped."""
import argparse, json, os, sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "grader"))
from score import score  # noqa: E402

KEYS = json.loads((ROOT / "answers.json").read_text())


def replace(path, data):
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(data, indent=1))
    os.replace(tmp, path)


def rescore(runs, write=False):
    out = []
    for p in sorted(runs.glob("*/rep*/*/*/agent/score.json")):
        run = p.parent.parent
        model, rep, task, arm = run.relative_to(runs).parts
        if model.startswith("_") or arm not in ("ghr", "ahr") or not (run / "agent/metrics.json").exists():
            continue
        old = json.loads(p.read_text())
        if old.get("score") is None or not (run / "changes.json").exists() or not (run / "answer.json").exists():
            continue
        new = score(json.loads((run / "answer.json").read_text())["answer"], json.loads((run / "changes.json").read_text()), KEYS[task])
        cp = old.get("checkpoints") or {}
        out.append(dict(model=model, rep=rep, task=task, arm=arm, old=old["score"], new=new["score"],
                        changed=sorted(k for k in set(cp) | set(new["checkpoints"]) if cp.get(k) != new["checkpoints"].get(k))))
        if write and (out[-1]["changed"] or old["score"] != new["score"]):
            first = p.with_name("score.original.json")
            if not first.exists():
                replace(first, old)
            merged = {**old, **new}
            if isinstance(old.get("checks"), dict) and "verdict" in old["checks"]:
                merged["checks"] = {**old["checks"], "verdict": bool(new["score"])}
            replace(p, merged)
            m = p.with_name("metrics.json")
            metrics = json.loads(m.read_text())
            for k in set(metrics) & set(new):
                metrics[k] = new[k]
            for name, k in (("checkpoints_passed", "passed"), ("checkpoints_total", "total")):
                if name in metrics:
                    metrics[name] = new[k]
            if "failed_checks" in metrics:
                metrics["failed_checks"] = sorted(k for k, v in new["checkpoints"].items() if not v)
            replace(m, metrics)
    return out


if __name__ == "__main__":
    a = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    a.add_argument("runs", type=Path)
    a.add_argument("--write", action="store_true")
    a.add_argument("--report", type=Path)
    a = a.parse_args()
    rows = rescore(a.runs.expanduser(), a.write)
    if a.report:
        a.report.write_text(json.dumps(rows, indent=1))
    groups = {}
    for r in rows:
        g = groups.setdefault((r["model"], r["arm"]), [0, 0, 0, 0, 0])
        for i, v in enumerate((1, r["old"], r["new"], r["new"] > r["old"], r["new"] < r["old"])):
            g[i] += v
    print(f"{'model':32} arm  runs   old   new  fail>pass  pass>fail")
    for (m, arm), g in sorted(groups.items()):
        print(f"{m:32} {arm} {g[0]:5} {g[1]:5} {g[2]:5} {g[3]:10} {g[4]:10}")
    print(len(rows), "runs;", sum(bool(r["changed"]) for r in rows), "with any checkpoint changed", "(written)" if a.write else "(nothing written)")
