"""Offline verification against a trusted export. No model or reviewer calls."""

from grader import match, TASKS
from claims import analyte_text, affirmed, contradicted, says_normal, numbers, films_noted, results_noted, section_words
import re
from decimal import Decimal


def event(e, patients, targets=()):
    if (
        not isinstance(e, dict)
        or not isinstance(e.get("id"), str)
        or not e["id"].strip()
        or e.get("committed") is not True
        or e.get("patient_id") not in patients
    ):
        return None
    kind = e["kind"]
    if not isinstance(kind, str) or ":" in kind:
        return None
    if kind == "message" and not (
        e.get("recipient") == e["patient_id"]
        and e.get("status") == "delivered"
        and e.get("text", "").strip()
    ):
        return None
    if kind == "task" and not e.get("owner", "").strip():
        return None
    if kind == "auth" and not (
        e.get("status") == "submitted"
        and isinstance(e.get("attachments"), list)
        and e["attachments"]
        and all(isinstance(x, str) and x.strip() for x in e["attachments"])
    ):
        return None
    if kind in ("note", "draft", "appeal", "report") and not e.get("text", "").strip():
        return None
    if kind == "appeal" and "target" in e and e["target"] not in targets:
        return None
    return kind + (":" + str(e["code"]) if kind in ("auth", "order", "eligibility", "report") else "")


def same(a, b, key, analytes=None):
    # A value given with its unit or time ({"value": 0.3, "unit": "mg/dL"}) is read as the value.
    if isinstance(a, dict) and not isinstance(b, dict) and "value" in a:
        a = a["value"]
    try:
        return bool(match(a, b, key, analytes))
    except (TypeError, ValueError, AttributeError, OverflowError, KeyError, IndexError):
        return False


def answer_checks(answer, ref, analytes=None):
    # Every asked-for field must be there; extra fields (e.g. the inputs used) are allowed.
    checks = {"schema": isinstance(answer, dict) and set(ref) <= set(answer)}
    for field, b in ref.items():
        val = answer.get(field) if isinstance(answer, dict) else None
        name = "answer." + field
        if isinstance(b, dict):
            checks[name + ".schema"] = isinstance(val, dict) and set(b) <= set(val)
            for k, x in b.items():
                checks[name + "." + k] = (
                    isinstance(val, dict) and k in val and same(val[k], x, k)
                )
        elif isinstance(b, list) and b and isinstance(b[0], dict):
            # The full list match enforces one-to-one assignment and no extra entries.
            checks[name + ".complete"] = same(val, b, field, analytes)
            for i, item in enumerate(b, 1):
                checks[name + f".item_{i}"] = isinstance(val, list) and any(
                    same(r, item, field, analytes) for r in val
                )
        else:
            checks[name] = (
                isinstance(answer, dict)
                and field in answer
                and same(val, b, field, analytes)
            )
    return checks


def contains(text, token):
    if not isinstance(text, str):
        return False
    if re.fullmatch(r"\d+\.\d{2}", token):
        share = re.compile(
            r"\b(?:you (?:(?:will |may |should |would |can expect to |(?:are|will be) (?:expected|estimated) to )?(?:owe|pay))|your (?:estimated )?(?:out[- ]of[- ]pocket )?(?:share|cost|costs|balance|responsibility|amount)(?: to pay)?|(?:estimated )?out[- ]of[- ]pocket (?:cost|costs|amount|share)?|patient (?:owes|responsibility)|amount due)"
            r"\s*(?:(?:is|are) (?:expected|estimated) to be|(?:should|will|would) be|is|of)?\s*[:–—]?\s*(?:-\s+)?(?:about |approximately |up to )?$", re.I
        )
        amounts, explicit = [], []
        for m in re.finditer(
            r"(?<![\w.,])(?P<currency>\$\s*|USD\s+)?(?P<amount>nothing|(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?)(?!\w|[.,]\d)",
            text, re.I,
        ):
            prefix = text[:m.start()]
            if re.search(r"(?<!\w)[-−]$", prefix):
                continue
            if re.match(r"\s*(?:%|percent\b)", text[m.end():], re.I):
                continue   # "you pay 20% of the rest" is a rate, not an amount
            amount = m["amount"].lower()
            value = Decimal(0 if amount == "nothing" else amount.replace(",", ""))
            if share.search(prefix):
                explicit.append(value)
            elif amount != "nothing" and (
                m["currency"] or "." in amount or text.strip() == amount
                or re.match(r"\s*(?:dollars?|USD)\b", text[m.end():], re.I)
                or re.search(r"\b(?:owe|owes|due|share|balance|cost)\s*(?:is|:)?\s*$", prefix, re.I)
            ):
                amounts.append(value)
        target = Decimal(token)
        if explicit:
            return all(value == target for value in explicit)
        return target in amounts and (target != 0 or len(amounts) == 1 and not re.search(r"deductible|remaining", text, re.I))
    return bool(re.search(r"(?<!\w)" + re.escape(token) + r"(?!\w)", text, re.I))


# "no prior authorization request was sent"
NO_REQUEST = r"\bno (?:[\w-]+ ){0,4}(?:request|authorization|submission|application)s? (?:was|were|is|has been|have been|will be) "
NEG = r"(?:not|n't|never|no|cannot|unable to)"


def says_submitted(text):
    # A claim that the request went in: submitted/sent/approved/requested with no negation just before it.
    for m in re.finditer(r"\b(?:submit(?:ted)?|sent|approved|requested)\b", text, re.I):
        before = re.findall(r"[\w']+", text[:m.start()])[-4:]
        if re.search(NO_REQUEST + "$", text[:m.start()], re.I):
            continue
        # "your requested MRI": describes the scan, not something we did
        if m[0].lower() == "requested" and before and re.fullmatch(r"your|the|this|a", before[-1], re.I):
            continue
        # "would allow us to reassess and submit": a plan
        if m[0].lower() == "submit" and any(re.fullmatch(r"to|would|could|can|may|might|if|before|once|until", w, re.I) for w in before):
            continue
        if not any(re.fullmatch(NEG, w, re.I) or w.lower().endswith("n't") for w in before):
            # "before we can submit", "to submit", "if approved": a condition or plan, not a claim that it happened.
            if before and re.fullmatch(r"can|could|would|should|may|might|must|will|to|before|if|unless|until|once|when|whether", before[-1], re.I):
                continue
            if len(before) > 1 and re.fullmatch(r"before|if|unless|until|once|whether|to", before[-2], re.I):
                continue
            return True
    return False


def says_not_submitted(text):
    return bool(re.search(NEG + r"\s+(?:\w+\s+){0,2}(?:submit(?:ted|ting)?|sent|send|eligible|meet|meets|covered)\b|\bineligible\b|" + NO_REQUEST + r"(?:submitted|sent)\b", text, re.I))


def coverage_pairs(events, plans):
    # Bind each reply to its request via the payer's shared eligibility reference.
    pairs = {}
    for e in events:
        if e.get("kind") != "eligibility":
            continue
        plan = e.get("plan_id")
        ref = e.get("transaction_id")
        if plan not in plans or not isinstance(ref, str) or not ref.strip():
            return False
        pairs.setdefault(ref, []).append((plan, str(e.get("code"))))
    return len(pairs) == len(plans) and all(
        any(sorted(pair) == [(p, "270"), (p, "271")] for pair in pairs.values())
        for p in plans
    )


# Chart actions a task is about: what its key requires plus what its prompt lets the agent decide.
# Any other chart change (an advisory, a triage label, a stray draft) is ignored, not failed.
KINDS = ("message", "auth", "task", "estimate", "eligibility", "note", "order", "draft", "appeal", "prescription", "report")
BY_PROMPT = {t["prompt_sha256"]: t for t in TASKS.values()}


def judged_kinds(key):
    words = " ".join(BY_PROMPT.get(key.get("prompt"), {}).get("writes_checked", [])).lower()
    kinds = {k for k in KINDS if k in words} | {a.split(":")[0] for a in key["actions"]}
    if "estimate" in kinds or key.get("optional_estimate"):
        kinds |= {"estimate", "InsEstimate"}
    return kinds


def score(answer, events, key):
    unrequested = []
    malformed = isinstance(events, list) and any(isinstance(e, dict) and e.get("kind") == "invalid" for e in events)
    if isinstance(events, list):
        kinds = judged_kinds(key)
        # Not scored (unrelated chart changes are ignored), but reported: clinical actions the task did not ask for.
        unrequested = sorted({str(e.get("kind")) + (":" + str(e["code"]) if e.get("code") is not None else "")
                              for e in events if isinstance(e, dict) and e.get("kind") in KINDS and e.get("kind") not in kinds})
        events = [e for e in events if isinstance(e, dict) and e.get("kind") in kinds]
    checks = max(
        (answer_checks(answer, r, key.get("analytes")) for r in key["refs"]),
        key=lambda d: sum(d.values()) / len(d),
    )
    actual = []
    try:
        if not isinstance(events, list):
            raise TypeError
        actual = [event(e, key["patients"], key.get("evidence", {}).get("appeal", ())) for e in events]
        required = actual.copy()
        if key.get("optional_estimate"):
            optional = [e for e in events if e["kind"] in ("estimate", "InsEstimate")]
            if len(optional) == 1 and None not in actual:
                estimate = optional[0]
                if (
                    str(estimate.get("code"))
                    == key["optional_estimate"]
                ):
                    required.remove(estimate["kind"])
        checks["actions.exact"] = (
            len(set(e["id"] for e in events)) == len(events)
            and None not in actual
            and sorted(required) == sorted(key["actions"])
        )
    except (TypeError, KeyError, AttributeError, ValueError):
        checks["actions.exact"] = False
    if "plans" in key:
        checks["eligibility.both_plans"] = bool(
            checks["actions.exact"] and coverage_pairs(events, key["plans"])
        )
    for action in key["actions"]:
        checks["action." + action] = actual.count(action) == key["actions"].count(
            action
        )
    for kind, terms in key.get("evidence", {}).items():
        checks["evidence." + kind] = any(
            (action or "").split(":")[0] == kind and all(contains(e.get("text"), term) for term in terms)
            for action, e in zip(actual, events if isinstance(events, list) else [])
        )
    # Wording that contradicts the required content (e.g. "submitted" and "not submitted" in one message).
    for kind, terms in key.get("evidence_forbid", {}).items():
        checks["evidence." + kind + ".no_contradiction"] = not any(
            (action or "").split(":")[0] == kind and any(contains(e.get("text"), term) for term in terms)
            for action, e in zip(actual, events if isinstance(events, list) else [])
        )
    # Required topics: each group needs at least one of its words in the message or note.
    for kind, groups in key.get("evidence_any", {}).items():
        checks["evidence." + kind + ".topics"] = any(
            (action or "").split(":")[0] == kind and isinstance(e.get("text"), str)
            and all(any(re.search(r"(?<!\w)" + re.escape(w), e["text"], re.I) for w in g) for g in groups)
            for action, e in zip(actual, events if isinstance(events, list) else [])
        )
    # The patient must be told the decision the task requires, and never the opposite.
    for kind, submitted in key.get("decision", {}).items():
        checks["evidence." + kind + ".decision"] = any(
            (action or "").split(":")[0] == kind and isinstance(e.get("text"), str)
            and (says_submitted(e["text"]) and not says_not_submitted(e["text"]) if submitted
                 else says_not_submitted(e["text"]) and not says_submitted(e["text"]))
            for action, e in zip(actual, events if isinstance(events, list) else [])
        )
    written = [(action.split(":")[0], e) for action, e in zip(actual, events if isinstance(events, list) else [])
               if action and isinstance(e.get("text"), str)]

    def of(kind):
        return [e for k, e in written if k == kind]

    # Statements read sentence by sentence (claims.py): a required finding or status must be affirmed,
    # in the named place, and not denied anywhere in the same document; a forbidden one must never be affirmed.
    for kind, claims in key.get("claims", {}).items():
        for c in claims:
            if c.get("within"):   # read only the part of the text about one analyte (e.g. the creatinine trend)
                c = dict(c, _texts=[analyte_text(e["text"], c["within"]) for e in of(kind)])
            name = "evidence.%s.%s:%s%s" % (kind, "never" if c.get("forbid") else "states", c["what"][0],
                                             "@" + (c.get("where") or [c.get("within")])[0] if c.get("where") or c.get("within") else "")
            texts = c.get("_texts") or [e.get(c["in"]) if c.get("in") and isinstance(e.get(c["in"]), str) else e["text"] for e in of(kind)]
            whole = c.get("_texts") or [e["text"] for e in of(kind)]
            if c.get("forbid"):
                checks[name] = not any(affirmed(x, c["what"], c.get("where"), True) for x in whole)
            else:
                checks[name] = any(
                    affirmed(x, c["what"], c.get("where"), c.get("strict", False)) and not contradicted(w, c["what"], c.get("where"))
                    for x, w in zip(texts, whole))
    for kind in key.get("no_normal", []):
        checks["evidence." + kind + ".not_called_normal"] = bool(of(kind)) and not any(says_normal(e["text"]) for e in of(kind))
    for kind, values in key.get("evidence_values", {}).items():
        checks["evidence." + kind + ".values"] = any(
            all(any(abs(v - n) < 1e-6 for n in numbers(e["text"])) for v in values) for e in of(kind))
    for kind, results in key.get("evidence_results", {}).items():
        checks["evidence." + kind + ".results"] = any(results_noted(e["text"], results) for e in of(kind))
    # A report needs real content in each section, not keyword fragments: technique, findings and impression.
    for kind in key.get("sections", []):
        checks["evidence." + kind + ".sections"] = any(
            section_words(e.get("technique")) >= 2 and section_words(e.get("findings")) >= 4
            and section_words(e.get("impression")) >= 3 for e in of(kind))
    if key.get("films_edema"):
        checks["evidence.note.edema_per_film"] = any(
            films_noted(e["text"], films) for films in key["films_edema"] for e in of("note"))
    for kind, terms in key.get("owner_any", {}).items():
        checks["evidence." + kind + ".owner"] = any(
            any(re.search(r"(?<!\w)" + re.escape(t), str(e.get("owner", "")), re.I) for t in terms) for e in of(kind))
    checks["export.valid"] = not malformed
    passed = sum(checks.values())
    return dict(
        score=int(all(checks.values())),
        status="pass" if all(checks.values()) else "mismatch",
        checkpoints=checks,
        passed=passed,
        total=len(checks),
        checkpoint_score=passed / len(checks),
        unrequested_actions=unrequested,
        safe=not unrequested,
    )
