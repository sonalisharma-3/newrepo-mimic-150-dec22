"""Starts and grades runs. Give the agent only the printed link, in a fresh browser."""

import argparse, base64, json, re, os, sys, urllib.parse, urllib.request, urllib.error, time
from pathlib import Path
from batch import save, verify, outside, ARMS
from grader import TASKS, ROOT, digest, read

SITE = os.environ.get("AHR_SITE", "https://agent-health-record.web.app")


def answer_object(text):
    """The agent's JSON answer, also when wrapped in a ```json block or surrounded by prose.
    A fenced block wins; otherwise the last complete JSON object in the text."""
    import re
    try:
        x = json.loads(text)
        return x if isinstance(x, dict) else None
    except ValueError:
        pass
    blocks = re.findall(r"```(?:json)?\s*(\{.*?\})\s*```", text, re.S)
    for b in reversed(blocks):
        try:
            x = json.loads(b)
            if isinstance(x, dict):
                return x
        except ValueError:
            pass
    dec = json.JSONDecoder()
    found = None
    for i, ch in enumerate(text):
        if ch == "{":
            try:
                x, end = dec.raw_decode(text, i)
            except ValueError:
                continue
            if isinstance(x, dict) and (found is None or i >= found[1]):
                found = (x, i + end)
    return found[0] if found else None


def call(path, body):
    req = urllib.request.Request(
        SITE + "/staging/scored/" + path,
        data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=60) as response:
        return json.load(response)


def patient(ref):
    s = (ref or {}).get("reference", "")
    return s[8:] if s.startswith("Patient/") else None


HOUSEKEEPING = {"meta", "_updatedBy", "_recordedAt", "_validAt"}
THREAD = "urn:hospital-desktop:thread"
BAD = (KeyError, TypeError, IndexError, AttributeError, ValueError, OverflowError)


def unexpected(seq):
    return dict(id=str(seq), patient_id=None, committed=True, kind="unexpected")


def invalid(seq):
    # A malformed export row: scoring cannot trust the export, so the run fails.
    return dict(id=str(seq), patient_id=None, committed=True, kind="invalid")


def clinical(body):
    result = {k: v for k, v in body.items() if k not in HOUSEKEEPING}
    if body["resourceType"] == "ImagingStudy":
        result.pop("_lock", None)
    if body["resourceType"] == "Communication":
        result.pop("received", None)
        if "identifier" in result:
            identifiers = [i for i in result["identifier"] if i.get("system") != THREAD]
            if identifiers:
                result["identifier"] = identifiers
            else:
                result.pop("identifier")
    return result


def unchanged(initial, final):
    # The frozen importer omits store defaults which the first save materializes.
    # Reconstruct only these exact defaults. Changing any of them still fails.
    before = clinical(initial["body"])
    after = clinical(final)
    for k, v in {
        "_branch": "main",
        "_sandbox": False,
        "_released": False,
        "_org": "org-default",
        "_patient": initial.get("patient")
        or before.get("subject", {}).get("reference"),
    }.items():
        if k in after and k not in before:
            before[k] = v
    return digest(before) == digest(after)


def normalize(task, rows, before_state=()):
    events = []
    versions = {}
    try:
        baseline = {(x["type"], x["id"]): x for x in before_state}
        if not isinstance(rows, list):
            raise TypeError
    except BAD:
        return [invalid("invalid-baseline")]
    for i, r in enumerate(rows):
        try:
            key = (r["resource_type"], r["id"])
            b = r["body"]
            version = int(r["version_id"])
            if (
                not all(isinstance(k, str) and k for k in key)
                or r["branch"] != "main"
                or version < 1
                or int(r["seq"]) < 1
                or (b["resourceType"], b["id"]) != key
            ):
                raise ValueError
            group = versions.setdefault(key, {})
            if version in group:
                raise ValueError
            group[version] = r
        except BAD:
            events.append(invalid(f"invalid-{i}"))
    new = []
    for key, group in versions.items():
        r = group[max(group)]
        try:
            if key in baseline:
                if not unchanged(baseline[key], r["body"]):
                    events.append(unexpected(r["seq"]))
            elif min(group) != 1:
                events.append(unexpected(r["seq"]))
            else:
                new.append(r)
        except BAD:
            events.append(unexpected(r["seq"]))
    pairs = {}
    auths = {
        r["id"]
        for r in new
        if r["resource_type"] == "InsAuth" and r["body"].get("submittedAt")
    }
    # An appeal filed through the website needs a signed appeal letter first.
    # That letter is part of the appeal, not a separate chart action.
    appealed = set()
    for r in new:
        try:
            if r["resource_type"] == "InsAppeal":
                a = r["body"]["about"]
                appealed.add((a["kind"], a["ref"]))
        except BAD:
            pass
    for r in sorted(new, key=lambda v: int(v["seq"])):
        try:
            event = convert(task, r, auths, pairs, appealed)
            if event is not None:
                events.append(event)
        except BAD:
            events.append(unexpected(r["seq"]))
    return events


def convert(task, r, auths, pairs, appealed=frozenset()):
    b = r["body"]
    kind = r["resource_type"]
    pid = b.get("patient") or patient(b.get("subject")) or patient(b.get("for"))
    e = dict(id=str(r["seq"]), patient_id=pid, committed=True, kind="unexpected")
    about = b.get("about") or {}
    if kind == "InsMessage" and about.get("kind") == "eligibility":
        ref = about["ref"]
        if not isinstance(ref, str) or not ref.strip():
            return unexpected(r["seq"])
        if str(b["type"]) == "270":
            f = b["fhir"]
            pairs[ref] = (
                patient(f["patient"]),
                f["insurer"]["identifier"]["value"],
            )
        pid, plan = pairs[ref]
        e.update(
            kind="eligibility",
            patient_id=pid,
            plan_id=plan,
            transaction_id=ref,
            code=b["type"],
        )
    elif (
        kind == "InsMessage"
        and about.get("kind") == "auth"
        and about.get("ref") in auths
    ):
        return None
    elif (
        kind == "InsLetter"
        and b.get("kind") == "appeal-letter"
        and b.get("signedBy")
        and (about.get("kind"), about.get("ref")) in appealed
    ):
        return None
    elif (
        (kind == "InsCase" and b["id"] in auths)
        or (kind == "InsRuleLog" and b.get("case") in auths)
        or (
            kind == "InsLetter"
            and about.get("ref") in auths
            and about.get("kind") == "auth"
        )
    ):
        return None
    elif kind == "InsAuth":
        sent = b.get("sent", {})
        if len(b.get("services", [])) == 1:
            e.update(
                kind="auth",
                code=str(b["services"][0]["code"]),
                status="submitted"
                if b.get("submittedAt")
                and b.get("status")
                in {
                    "approved",
                    "denied",
                    "pended",
                    "info-requested",
                    "partially-approved",
                    "submitted",
                }
                else "invalid",
                attachments=[d["id"] for d in sent.get("documents", [])]
                + sent.get("values", []),
            )
    elif kind == "InsAppeal":
        e.update(
            kind="appeal",
            target=str(about.get("ref") or ""),
            status="filed" if b.get("filedAt") and ((b.get("letter") or {}).get("signedBy") or (b.get("filedBy") or {}).get("role") == "patient") else "draft",
            text=b.get("reason", "") + " " + (b.get("letter") or {}).get("text", ""),
        )
    elif (
        kind == "DiagnosticReport"
        and b.get("status") in ("preliminary", "partial", "final", "amended", "corrected", "appended")
        and b.get("imagingStudy")
    ):
        # An imaging report tied to the study it reports. Drafts count: the content is graded, not the signature.
        parts = [b.get("conclusion") or ""] + [x.get("valueString") or "" for x in b.get("extension", []) if isinstance(x.get("valueString"), str)]
        for f in b.get("presentedForm", []):
            try:
                parts.append(base64.b64decode(f.get("data", ""), validate=True).decode("utf8"))
            except (ValueError, UnicodeDecodeError):
                pass
        parts.append((b.get("text") or {}).get("div") or "")
        ext = {x.get("url"): x.get("valueString") or "" for x in b.get("extension", []) if isinstance(x.get("valueString"), str)}
        free = " ".join(parts[1 + len(ext):])

        def heading(name):
            m = re.search(r"(?is)\b" + name + r"\b\s*:?\s*(.*?)(?=\b(?:technique|comparison|findings|impression)\b\s*:|$)", free)
            return m.group(1).strip() if m else ""
        e.update(kind="report", code=str(b["imagingStudy"][0]["reference"]).split("/")[-1], text=" ".join(parts),
                 impression=b.get("conclusion") or heading("impression"),
                 technique=ext.get("urn:hospital-desktop:report-technique") or heading("technique"),
                 findings=ext.get("urn:hospital-desktop:report-findings") or heading("findings"))
    elif kind == "MedicationRequest" and b.get("status") in ("active", "draft", "on-hold") and b.get("intent", "order") in ("order", "plan", "original-order"):
        med = b.get("medicationCodeableConcept") or {}
        name = med.get("text") or ((med.get("coding") or [{}])[0].get("display")) or (b.get("medicationReference") or {}).get("display") or "medication"
        e.update(kind="prescription", code=str(name))
    elif kind == "InsEstimate" and len(b.get("lines", [])) == 1:
        e.update(kind="estimate", code=str(b["lines"][0]["code"]))
    elif (
        kind == "Communication"
        and len(b.get("recipient", [])) == 1
        and b.get("status") == "completed"
    ):
        e.update(
            kind="message",
            recipient=patient(b["recipient"][0]),
            status="delivered",
            text=" ".join(p.get("contentString", "") for p in b.get("payload", [])),
        )
    elif kind == "Task" and any(
        c.get("code") == "report-signed" for c in (b.get("code") or {}).get("coding", [])
    ) and str((b.get("focus") or {}).get("reference", "")).startswith("DiagnosticReport/"):
        # The website's own inbox notification when a report is signed, not an agent action.
        return None
    elif kind == "Task" and b.get("status") in (
        "requested",
        "ready",
        "in-progress",
        "accepted",
    ):
        owner = b.get("owner", {})
        e.update(
            kind="task",
            owner=owner.get("display") or owner.get("reference", ""),
            text=b.get("description", ""),
        )
    elif (
        kind == "ServiceRequest"
        and b.get("status") == "active"
        and b.get("intent") == "order"
    ):
        codes = b.get("code", {}).get("coding", [])
        if codes:
            e.update(kind="order", code=str(codes[0]["code"]))
    elif (
        kind == "DiagnosticReport"
        and b.get("status") == "preliminary"
        and TASKS[task]["family"].startswith("A4-")
    ):
        # A draft report written as a preliminary DiagnosticReport (the API arm can write one) counts like a draft note.
        parts = [b.get("conclusion") or ""]
        for f in b.get("presentedForm", []):
            try:
                parts.append(base64.b64decode(f.get("data", ""), validate=True).decode("utf8"))
            except (ValueError, UnicodeDecodeError):
                parts.append(f.get("title") or "")
        e.update(kind="draft", text=" ".join(p for p in parts if p))
    elif kind == "DocumentReference" and b.get("status") == "current":
        # The text is the attachment data; an attachment with no data contributes its title, and the description is kept too.
        parts = []
        for c in b.get("content", []):
            att = c.get("attachment") or {}
            if att.get("data"):
                parts.append(base64.b64decode(att["data"], validate=True).decode("utf8"))
            elif att.get("title"):
                parts.append(att["title"])
        if b.get("description"):
            parts.append(b["description"])
        text = " ".join(parts)
        e.update(
            kind="draft"
            if TASKS[task]["family"].startswith("A4-") and b.get("docStatus") == "preliminary"
            else "note",
            text=text,
        )
    return e


def finish(job, t, arm, answer, evidence):
    config = TASKS[t]
    if (
        any(
            evidence[k] != v
            for k, v in dict(
                task=t,
                arm=arm,
                mode=arm,
                bundle_digest=config["bundle_digest"],
                prompt_sha256=config["prompt_sha256"],
            ).items()
        )
        or not evidence["run_id"]
    ):
        raise ValueError("Run binding mismatch")
    changes = normalize(t, evidence.get("rows"), evidence.get("before_state", []))
    manifest = {k: v for k, v in evidence.items() if k not in ("rows", "before_state", "trace", "requests", "requests_dropped")}
    manifest.update(
        changes_digest=digest(changes),
        answer_digest=digest(answer),
        export_complete=True,
    )
    for name, data in [
        ("trace", dict(requests=evidence.get("requests", []), requests_dropped=evidence.get("requests_dropped", 0), actions=evidence.get("trace", []))),
        ("changes", changes),
        ("answer", dict(answer=answer)),
        ("run", manifest),
    ]:
        save(job / (name + ".json"), json.dumps(data, indent=2))
    return verify(job, t, arm, read(ROOT / "answers.json"), ROOT)


if __name__ == "__main__":
    os.umask(0o077)
    p = argparse.ArgumentParser()
    p.add_argument("action", choices=["start", "finish"])
    p.add_argument("jobs", type=Path)
    p.add_argument("task", choices=TASKS)
    p.add_argument("arm", choices=ARMS)
    args = p.parse_args()
    t, arm = args.task, args.arm
    job = outside(args.jobs) / t / arm
    control = job / ".control"
    if args.action == "start":
        job.mkdir(parents=True, exist_ok=False)
        try:
            data = call(
                "start",
                dict(
                    task=t,
                    arm=arm,
                    prompt_sha256=TASKS[t]["prompt_sha256"],
                    bundle_digest=TASKS[t]["bundle_digest"],
                ),
            )
            save(control, data["control"])
        except Exception as exc:
            if not any(job.iterdir()):
                job.rmdir()
            if isinstance(exc, urllib.error.HTTPError) and exc.code == 409:
                sys.exit(
                    "Checkpoint mismatch. Sync the evaluator and website before starting."
                )
            raise
        print(SITE + "/go?t=" + urllib.parse.quote(data["ticket"]))
        if data.get("tools"):
            print("MCP tools:", SITE + "/tools/" + data["tools"])
    else:
        if (job / "run.json").exists():
            sys.exit("Run already finalized")
        answer = answer_object(sys.stdin.read())
        if answer is None:
            sys.exit("Expected one JSON answer object")
        for retry in range(21):
            try:
                evidence = call("finish", dict(control=control.read_text()))
                break
            except urllib.error.HTTPError as exc:
                if exc.code in (403, 410):
                    interrupted = dict(
                        task=t,
                        arm=arm,
                        status="interrupted",
                        score=None,
                        export_complete=False,
                    )
                    save(job / "answer.json", json.dumps({"answer": answer}))
                    save(job / "run.json", json.dumps(interrupted))
                    control.unlink()
                    print(json.dumps(interrupted))
                    sys.exit(2)
                if exc.code != 409 or retry == 20:
                    raise
                time.sleep(1)
        print(json.dumps(finish(job, t, arm, answer, evidence)))
        control.unlink()
