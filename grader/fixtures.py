"""Text a correct chart write would contain, built from an answer key. Used only by the synthetic tests."""

FILM = {"present": "pulmonary edema is present", "uncertain": "possible edema", "no_clear_edema": "no clear edema",
        "absent": "no edema", "not_mentioned": "no edema"}


def model_text(key, kind):
    s = []
    if key.get("evidence", {}).get(kind):
        s.append(" ".join(key["evidence"][kind]))
    for g in key.get("evidence_any", {}).get(kind, []):
        s.append("Regarding " + g[0])
    for c in key.get("claims", {}).get(kind, []):
        if not c.get("forbid"):
            s.append((c["within"].title() + " " if c.get("within") else "") + c["what"][0].strip()
                     + (" at the " + c["where"][0] if c.get("where") else "") + " is noted")
    if kind in key.get("decision", {}):
        s.append("Request submitted" if key["decision"][kind] else "Request not submitted")
    if key.get("evidence_results", {}).get(kind):
        for name in ("creatinine", "potassium"):
            rs = [r for r in key["evidence_results"][kind] if r["analyte"] == name]
            s.append(name.title() + " " + ", ".join("%s at %s" % (r["value"], r["times"][-1]) for r in rs))
    if key.get("evidence_values", {}).get(kind):
        s.append("Results " + ", ".join(str(v) for v in key["evidence_values"][kind]))
    if kind == "note" and key.get("films_edema"):
        s += ["Film %s shows %s" % (f["accession"], FILM[f["edema"]]) for f in key["films_edema"][0]]
    return ". ".join(s) + "." if s else ""


def owner(key, kind="task"):
    return (key.get("owner_any", {}).get(kind) or ["Care coordinator"])[0].title() + " team"


def report_sections(key, text):
    return dict(technique="Portable AP chest radiograph.", findings="Findings as described. " + text, impression=text)
