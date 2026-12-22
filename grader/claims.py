"""Deterministic sentence-level checks for free text (reports, notes, messages, tasks).

A required statement counts only when it is affirmed: stated in one sentence, not negated
("no", "without", "resolved", "is absent"...), and, for strict claims, not hypothetical
("once approved", "if denied"). Common equivalent wordings are normalized first, so
"upper lobe of the right lung", "right upper lung zone" and "RUL" all read as "right upper lobe".
No model is called.
"""

import re

_NORMALIZE = [
    (r"\b(upper|middle|lower) lobes? of (?:the )?(right|left)(?: lung)?\b", r"\2 \1 lobe"),
    (r"\b(right|left) lung(?:'s)? (upper|middle|lower) lobe\b", r"\1 \2 lobe"),
    (r"\b(right|left) (upper|middle|lower) (?:lung )?(?:zone|field)s?\b", r"\1 \2 lobe"),
    (r"\b(right|left) mid(?:dle)?(?: lung)?\s*(?:/|-|to|and/or|and|or)\s*(upper|lower) lung(?: zones?| fields?)?\b", r"\1 \2 lobe"),
    (r"\b(right|left) (upper|lower) lung\b", r"\1 \2 lobe"),
    (r"\brul\b", "right upper lobe"), (r"\brml\b", "right middle lobe"), (r"\brll\b", "right lower lobe"),
    (r"\blul\b", "left upper lobe"), (r"\blll\b", "left lower lobe"),
    (r"\bbases? of (?:the )?(right|left) (upper|middle|lower) lobe\b", r"\1 \2 lobe"),
    (r"\bbases? of (?:the )?(right|left)(?: lung)?\b", r"\1 base"),
    (r"\b(right|left) (?:lung )?(?:base|bases|basilar|basal|basis)\b", r"\1 base"),
    (r"\b(?:bibasilar|bibasal|bibasally|bilateral basilar|bilateral basal)\b", "bilateral base"),
    (r"\bpleural fluid\b", "pleural effusion"),
    (r"\bsuperior vena cava\b", "svc"), (r"\bcavo-?atrial junction\b", "svc cavoatrial junction"),
    (r"\b(?:naso|oro)gastric tube\b|\b(?:ng|og|dobhoff|feeding|enteric) tube\b", "enteric tube"),
    (r"\b(?:endotracheal|et|e\.t\.) tube\b|\bett\b", "endotracheal tube"),
    # heart size, both ways
    (r"\b(?:normal|unremarkable) (?:heart|cardiac) size\b"
     r"|\b(?:heart|cardiac) size (?:is |remains |appears )?(?:normal|within normal limits|unremarkable)\b"
     r"|\b(?:heart|cardiac silhouette) (?:is |remains )?not enlarged\b", "no cardiomegaly"),
    (r"\benlarge(?:d|ment of the) (?:heart|cardiac silhouette|cardiac size)\b|\bcardiac enlargement\b"
     r"|\b(?:heart|cardiac silhouette|cardiac size|heart size)(?: is| remains| appears)?(?: (?:mildly|moderately|markedly|severely|again))? (?:enlarged|increased)\b",
     "cardiomegaly"),
    # authorization status
    (r"\bnot (?:yet )?(?:been )?(?:decided|reviewed)\b|\bnot yet (?:been )?approved\b|\bstill (?:being )?processed\b", "pending"),
    (r"\b(?:not|n't|never) (?:been )?(?:approved|authorized|granted)\b", "denied"),
]

_NEG = re.compile(
    r"\b(?:no|not|without|negative for|free of|absence of|absent|resolved|resolution of|clear of|"
    r"no evidence of|none|nor|disappearance of|removal of|excluded|exclude[sd]?)\b|(?<!ca)n't\b"
)
_BREAK = re.compile(r"\b(?:but|however|although|though|except|while|whereas|yet)\b")
_NOT_EXISTENCE = re.compile(r"^\W*(?:significant |definite |appreciable )?(?:new|increas|interval|change|worsen|progress|further)")
_POST_NEG = re.compile(
    r"^[^.;]{0,40}?\b(?:is|are|was|were|has|have|had)?\s*(?:been\s+)?(?:\w+ly\s+|now\s+|since\s+)*"
    r"(?:absent|resolv|clear|disappear|gone|vanish|excluded|ruled out|removed|withdrawn|eliminated|negative|"
    r"not (?:seen|present|identified|evident|visualized|visible|demonstrated|apparent|detected|noted)|no longer)"
)
_HYPO = re.compile(r"\b(?:if|once|until|unless|whether|before|when|can|could|would|may|might|should|will|expect|hope)\b")
_LOCATION = re.compile(r"\b(?:right|left|bilateral|both|upper|middle|lower|base|apex|apical|lobe|lingula|perihilar|retrocardiac)\b")
_NORMAL = re.compile(
    r"\bnormal (?:chest|study|radiograph|exam|examination|x-ray)\b"
    r"|\bno acute (?:cardiopulmonary |intrathoracic |cardiothoracic |chest )?(?:process|abnormalit|finding|disease)"
    r"|\blungs (?:are|remain) clear\b|\bclear lungs\b|\bunremarkable (?:chest|study|radiograph)\b"
    r"|\bno (?:significant |radiographic )?abnormalit"
)


def normalize(text):
    t = " " + str(text or "").lower().replace("\u2019", "'") + " "
    for pat, rep in _NORMALIZE:
        t = re.sub(pat, rep, t)
    return t


def sentences(text):
    return [s for s in re.split(r"(?<=[.;!?])\s+|\n+|(?<=\S)\s+-\s+", normalize(text)) if s.strip()]


def _term(term):
    t = re.escape(normalize(term).strip())
    return re.compile(r"(?<!\w)" + t + (r"(?!\w)" if len(term) <= 3 else ""))


def _has(sentence, terms):
    if "bilateral" in terms and re.search(r"\bright\b", sentence) and re.search(r"\bleft\b", sentence):
        return True   # "right ... and left ..." is bilateral
    return any(_term(w).search(sentence) for w in terms)


def negated(sentence, start, end):
    words = list(re.finditer(r"[\w']+", sentence[:start]))[-6:]
    window = sentence[words[0].start():start] if words else ""
    cues = list(_NEG.finditer(window))
    if cues:
        after = window[cues[-1].end():]
        if not _BREAK.search(after) and not _NOT_EXISTENCE.search(after):
            return True
    return bool(_POST_NEG.search(sentence[end:]))


def hypothetical(sentence, start):
    words = re.findall(r"[\w']+", sentence[:start])[-6:]
    return bool(_HYPO.search(" ".join(words)))


def _mentions(sentence, terms):
    for w in terms:
        for m in _term(w).finditer(sentence):
            yield m


def affirmed(text, what, where=None, strict=False):
    """Some sentence states `what` (at `where`, when given) without negating it."""
    for s in sentences(text):
        if where and not _has(s, where):
            continue
        for m in _mentions(s, what):
            if not negated(s, m.start(), m.end()) and not (strict and hypothetical(s, m.start())):
                return True
    return False


def contradicted(text, what, where=None):
    """Some sentence denies `what` at the required place (or with no place named)."""
    for s in sentences(text):
        for m in _mentions(s, what):
            if negated(s, m.start(), m.end()) and ((where and _has(s, where)) or not _LOCATION.search(s)):
                return True
    return False


def says_normal(text):
    return any(_NORMAL.search(s) for s in sentences(text))


def numbers(text):
    return [float(x) for x in re.findall(r"(?<![\w.])\d+(?:\.\d+)?(?![\w.]\d)", str(text or ""))]


_HEDGE = re.compile(
    r"\b(?:possible|possibly|equivocal|uncertain|indeterminate|questionable|borderline|cannot (?:be )?(?:exclude|excluded|ruled out|rule out)|"
    r"can't (?:exclude|rule out)|may|might|could|suspected|subtle|not clear|unclear|vs)\b|\?"
)


def edema_reading(segment):
    """present / uncertain / none, or None when edema is not discussed."""
    found = []
    for s in sentences(segment):
        if len(re.findall(r"[a-z]{2,}", s)) < 3:
            continue   # "50183258 50805197 edema" is not an assessment
        for m in _mentions(s, ["edema", "oedema"]):
            if _HEDGE.search(s):
                found.append("uncertain")
            elif negated(s, m.start(), m.end()):
                found.append("none")
            else:
                found.append("present")
    if not found:
        return None
    return found[0] if len(set(found)) == 1 else "mixed"


EDEMA_OK = {"present": {"present"}, "uncertain": {"uncertain"}, "no_clear_edema": {"none"},
            "absent": {"none"}, "not_mentioned": {"none", "uncertain"}}


def films_noted(text, films):
    """Each film's accession comes with an edema statement that agrees with its label: in the
    sentence naming the film, or in the text after it up to the next film."""
    t = str(text or "")
    accs = [f["accession"] for f in films]
    for f in films:
        segs = []
        for m in re.finditer(re.escape(f["accession"]), t):
            nxt = [j for a in accs if a != f["accession"] for j in [t.find(a, m.end())] if j >= 0]
            segs.append(t[m.start():min(nxt) if nxt else len(t)])
            lo = max(t.rfind(c, 0, m.start()) for c in ".;\n")
            hi = min([j for c in ".;\n" for j in [t.find(c, m.end())] if j >= 0] or [len(t)])
            segs.append(t[lo + 1:hi])
        if not any(edema_reading(x) in EDEMA_OK.get(f["edema"], set()) for x in segs):
            return False
    return True


ANALYTE = {"creatinine": r"\b(?:creatinine|creat|s?cr)\b", "potassium": r"\b(?:potassium|k\+?)(?=\W|$)"}


def pairs(seg):
    """(value, HH:MM) pairs, matched within each line or clause."""
    out = set()
    for clause in re.split(r"\n|;|,(?!\d)|\.(?!\d)", seg):
        out |= _pairs(clause)
    return out


def _pairs(seg):
    """(value, HH:MM) pairs in one analyte's text. The writer's order decides the pairing: if a value comes
    first ("3.8 at 10:42"), each value takes the next time; if a time comes first (a table), the previous one."""
    toks = sorted([(m.start(), "t", m.group()) for m in re.finditer(r"(?<!\d)\d{1,2}:\d{2}(?!\d)", seg)]
                  + [(m.start(), "v", float(m.group())) for m in re.finditer(r"(?<![\w.:/-])\d+(?:\.\d+)?(?![\w:/-]|\.\d)", seg)])
    if not toks:
        return set()
    out, value_first = set(), toks[0][1] == "v"
    for n, (pos, kind, x) in enumerate(toks):
        if kind != "v":
            continue
        rng = toks[n + 1:] if value_first else reversed(toks[:n])
        for _, k2, y in rng:
            if k2 == "v":
                break
            if k2 == "t":
                out.add((x, y.zfill(5)))
                break
    return out


def results_noted(text, results):
    """Each lab value sits under its own analyte (the text after that analyte's name, up to the next
    analyte's name) and is paired with one of its own collection times (HH:MM, UTC or local)."""
    t = str(text or "").lower()
    marks = sorted((m.start(), a) for a, pat in ANALYTE.items() for m in re.finditer(pat, t))
    for r in results:
        pat = ANALYTE[r["analyte"]]
        segs = [t[i:(marks[n + 1][0] if n + 1 < len(marks) else len(t))] for n, (i, a) in enumerate(marks) if a == r["analyte"]]
        ok = any((r["value"], h) in pairs(seg) for seg in segs for h in r["times"])
        if not ok:
            return False
    return True


def analyte_text(text, analyte):
    """The parts of a note about one analyte: from each mention of its name up to the next analyte's name."""
    t = str(text or "")
    low = t.lower()
    marks = sorted((m.start(), a) for a, pat in ANALYTE.items() for m in re.finditer(pat, low))
    return "\n".join(t[i:(marks[n + 1][0] if n + 1 < len(marks) else len(t))] for n, (i, a) in enumerate(marks) if a == analyte)


def section_words(text):
    return len(re.findall(r"[a-z]{2,}", str(text or "").lower()))
