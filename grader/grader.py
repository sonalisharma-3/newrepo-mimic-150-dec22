"""Offline all-or-nothing grader. Run on trusted exports only."""

import datetime as dt, hashlib, json, math, re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TASKS = {x["task_id"]: x for x in json.loads((ROOT / "tasks.json").read_text())}


def reject_constant(value):
    raise ValueError("Nonfinite JSON number")


def read(p):
    def unique(pairs):
        d = dict(pairs)
        if len(d) != len(pairs):
            raise ValueError("duplicate JSON key")
        return d

    return json.loads(
        p.read_text(), object_pairs_hook=unique, parse_constant=reject_constant
    )


def digest(x):
    return hashlib.sha256(
        json.dumps(x, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()
    ).hexdigest()


def drug(s):
    s = s.lower().strip()
    if re.fullmatch(r"vancomycin\s*(?:\(\s*iv\s*\)|iv|intravenous)|iv vancomycin", s):
        return "vancomycin"
    return {
        "piperacillin/tazobactam": "piperacillin",
        "piperacillin-tazobactam": "piperacillin",
        "losartan potassium": "losartan",
    }.get(s, s)


def number(n):
    return type(n) in (float, int) and math.isfinite(n)


def unit(u, analyte=None):
    if u is None:
        return ("ratio", 1)
    if not isinstance(u, str):
        raise ValueError("invalid unit")
    u = u.strip().lower().replace("μ", "u").replace("µ", "u")
    if analyte in {"Sodium", "Potassium", "Chloride", "Lactate"} and u == "meq/l":
        return ("mmol/l", 1)
    return {
        "g/dl": ("mg/dl", 1000),
        "g/l": ("mg/dl", 100),
        "mg/l": ("mg/dl", 0.1),
        "ug/l": ("ng/ml", 1),
        "10^9/l": ("k/ul", 1),
        "10^3/ul": ("k/ul", 1),
        "": ("ratio", 1),
        "nan": ("ratio", 1),
        "1": ("ratio", 1),
        "unitless": ("ratio", 1),
        "inr": ("ratio", 1),
    }.get(u, (u, 1))


def calendar_day(value):
    s = value.strip()
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", s):
        return dt.date.fromisoformat(s)
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}[T ].+", s):
        return dt.datetime.fromisoformat(s.replace("Z", "+00:00")).date()
    for fmt in ("%Y/%m/%d", "%m/%d/%Y", "%B %d, %Y", "%b %d, %Y"):
        try:
            return dt.datetime.strptime(s, fmt).date()
        except ValueError:
            pass
    raise ValueError("Invalid calendar date")


def match(a, b, key="", analytes=None):
    if key == "hcc" and isinstance(b, str):
        m = re.fullmatch(r"(?:hcc[ -]*)?([0-9]+)", str(a).strip(), re.I)
        return bool(m and int(m[1]) == int(b))
    if isinstance(a, str) and isinstance(b, str):
        if key == "codes" and re.fullmatch(
            r"[a-z]\d[a-z0-9]\.?[a-z0-9]{1,4}", a.strip(), re.I
        ):
            return a.strip().replace(".", "").upper() == b.replace(".", "").upper()
        if key == "missing":
            name = re.sub(r"[\s_-]+", " ", a.strip().casefold())
            m = re.fullmatch(
                r"serum (?:total )?(protein|ldh|lactate dehydrogenase)(?: (?:within )?24 *(?:h|hr|hrs|hours?))?",
                name,
            )
            return bool(
                m and b == ("serum_protein" if m[1] == "protein" else "serum_ldh")
            )
    if isinstance(b, dict):
        if (
            isinstance(a, dict)
            and "pleural_time" in b
            and b.get("classification") in ("exudate", "transudate")
            and ("missing" not in a or a["missing"] is None or a["missing"] == [])
        ):
            a = {**a, "missing": []}
        if not isinstance(a, dict) or set(a) != set(b):
            return False
        if "unit" in b and number(b.get("value")):
            if not number(a["value"]):
                return False
            analyte = (analytes or {}).get(str(b.get("n")))
            u, x = unit(a["unit"], analyte)
            v, y = unit(b["unit"], analyte)
            if u != v:
                return False
            a = dict(a, unit=b["unit"], value=a["value"] * x / y)
        return all(match(a[k], v, k) for k, v in b.items())
    if isinstance(b, list):
        if not isinstance(a, list) or len(a) != len(b):
            return False
        # One-to-one matching even when tolerated numeric ranges overlap.
        owners = {}

        def claim(i, seen):
            for j, v in enumerate(a):
                if j in seen or not match(v, b[i], key, analytes):
                    continue
                seen.add(j)
                if j not in owners or claim(owners[j], seen):
                    owners[j] = i
                    return True
            return False

        return all(claim(i, set()) for i in range(len(b)))
    if number(b) and isinstance(a, str):
        # A plain number written as text ("508.00", "$1,800.00") is the same number.
        m = re.fullmatch(r"\s*\$?\s*(-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\s*", a)
        if m:
            a = float(m[1].replace(",", ""))
    if isinstance(b, str) and type(a) is int and re.fullmatch(r"\d+", b.strip()):
        # A numeric code given as a JSON number (72100) is the same code as "72100".
        a = str(a)
    if number(b):
        tol = {
            "primary_pays": 0.01,
            "secondary_pays": 0.01,
            "patient_owes": 0.01,
            "acr": 0.05,
            "creatinine": 0.01,
            "baseline": 0.01,
            "peak": 0.01,
            "bilirubin": 0.01,
            "albumin": 0.01,
            "inr": 0.01,
            "size_mm": 0.05,
            "dose_change_mg": 0.5,
            "value": 0.01,
            "ldh_ratio": 0.05,
            "protein_ratio": 0.05,
            "saag": 0.1,
            "egfr": 2,
            "last_creatinine": 0.01,
            "iv_furosemide_mg_24h": 0.5,
            "last_ntprobnp": 1,
        }.get(key, 0)
        return number(a) and abs(a - b) <= tol + (1e-10 if tol else 0)
    if isinstance(b, str):
        if not isinstance(a, str):
            return False
        if key == "fracture_level":

            def level(x):
                x = re.sub(r"(?i)\s+vertebra(?:l body)?\.?$", "", x.strip())
                return re.sub(
                    r"[\s-]+",
                    "",
                    x.lower().replace("thoracic", "t").replace("lumbar", "l"),
                )

            return level(a) == level(b)
        if key == "saag" and b.startswith(">"):
            m = re.fullmatch(r"\s*>\s*(\d+(?:\.\d+)?)\s*(?:g/dl)?\s*", a, re.I)
            return bool(m and float(m[1]) == float(b[1:]))
        if key in ("fracture_date", "ordered"):
            try:
                return calendar_day(a) == calendar_day(b)
            except ValueError:
                return False
        if key in ("first", "name"):
            return drug(a) == drug(b)
        if key in (
            "onset",
            "first_in_window",
            "admitted",
            "ed_arrival",
            "time",
            "pleural_time",
            "ascites_time",
            "last_creatinine_time",
        ):

            def instant(s):
                s = re.sub(r"(?i)\s+UTC$", "Z", s.strip())
                if not re.search(r"[ T]\d\d:\d\d", s):
                    raise ValueError("time required")
                x = dt.datetime.fromisoformat(s.replace("Z", "+00:00"))
                return x if x.tzinfo else x.replace(tzinfo=dt.timezone.utc)

            return abs((instant(a) - instant(b)).total_seconds()) <= dict(
                onset=3600,
                first_in_window=60,
                admitted=60,
                ed_arrival=60,
                time=60,
                pleural_time=60,
                ascites_time=60,
                last_creatinine_time=60,
            ).get(key, 0)
        return a.strip().casefold() == b.strip().casefold()
    return a is b
