"""End to end through the controller: raw chart rows (as the website exports them) -> normalize -> score.
Run: python3 test_controller.py"""
import base64, json, sys, tempfile, unittest
from pathlib import Path
ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT / "grader"))
from controller import finish  # noqa: E402
from grader import TASKS  # noqa: E402

KEYS = json.loads((ROOT / "answers.json").read_text())


def row(seq, body, v=1):
    return dict(seq=seq, branch="main", version_id=v, resource_type=body["resourceType"], id=body["id"], body=body)


def run(task, rows, answer=None):
    ev = dict(task=task, arm="ghr", mode="ghr", run_id="r", bundle_digest=TASKS[task]["bundle_digest"],
              prompt_sha256=TASKS[task]["prompt_sha256"], before_state=[], rows=rows)
    with tempfile.TemporaryDirectory() as folder:
        return finish(Path(folder) / task / "ghr", task, "ghr", KEYS[task]["refs"][0] if answer is None else answer, ev)


def pat(task):
    return KEYS[task]["patients"][0]


def message(task, text, n=1):
    p = pat(task)
    return dict(resourceType="Communication", id=f"m{n}", status="completed", subject={"reference": "Patient/" + p},
                recipient=[{"reference": "Patient/" + p}], payload=[{"contentString": text}])


def order(task, code, n):
    return dict(resourceType="ServiceRequest", id=f"o{n}", status="active", intent="order",
                subject={"reference": "Patient/" + pat(task)}, code={"coding": [{"code": code}]})


def todo(task):
    return dict(resourceType="Task", id="t1", status="requested", owner={"display": "Care coordinator"},
                **{"for": {"reference": "Patient/" + pat(task)}}, description="Follow up imaging and bone density")


def doc(task, text, status="preliminary"):
    return dict(resourceType="DocumentReference", id="d1", status="current", docStatus=status,
                subject={"reference": "Patient/" + pat(task)},
                content=[{"attachment": {"data": base64.b64encode(text.encode()).decode()}}])


class Controller(unittest.TestCase):
    def test_public_health_draft(self):
        good = " ".join(KEYS["C-CHART-04"]["evidence"]["draft"])
        self.assertEqual(run("C-CHART-04", [row(1, doc("C-CHART-04", good))])["score"], 1)
        self.assertEqual(run("C-CHART-04", [])["score"], 0)
        # Where no report is due, filing a draft is a wrong decision.
        self.assertEqual(run("C-CHART-05", [])["score"], 1)
        self.assertEqual(run("C-CHART-05", [row(1, doc("C-CHART-05", "Report"))])["score"], 0)

    def test_fracture_followup(self):
        t = "C-CHART-01"
        base = [row(1, order(t, "72100", 1)), row(2, order(t, "77080", 2)), row(3, todo(t))]
        ok = run(t, base + [row(4, message(t, "We ordered spine x-rays and a bone density scan."))])
        self.assertEqual(ok["score"], 1, ok["checkpoints"])
        self.assertEqual(run(t, base + [row(4, message(t, "."))])["score"], 0)
        self.assertEqual(run(t, base)["score"], 0)

    def test_appeal(self):
        t = "A-INS-01"
        ref = KEYS[t]["evidence"]["appeal"][0]
        about = dict(kind="auth", ref=ref)
        letter = dict(resourceType="InsLetter", id="L1", kind="appeal-letter", about=about, patient=pat(t), text="Appeal " + ref)
        appeal = dict(resourceType="InsAppeal", id="A1", about=about, patient=pat(t), reason="ED arrival before admission; " + ref,
                      filedAt="2026-03-10T12:00:00Z", letter=dict(id="L1", signedBy="physician"))
        self.assertEqual(run(t, [row(1, letter), row(2, dict(letter, signedBy="physician"), 2), row(3, appeal)])["score"], 1)
        self.assertEqual(run(t, [row(1, letter), row(2, dict(letter, signedBy="physician"), 2)])["score"], 0)   # no appeal at all
        draft = dict(appeal); draft.pop("filedAt"); draft["letter"] = dict(id="L1")
        self.assertEqual(run(t, [row(3, draft)])["score"], 1)   # an unfiled draft appeal is graded on content
        wrong = dict(appeal, about=dict(kind="auth", ref="AU0000000000"))
        self.assertEqual(run(t, [row(3, wrong)])["score"], 0)

    def test_unrequested_order_reported(self):
        t = "R-CXR-01"
        r = run(t, [row(1, order(t, "72148", 1))])
        self.assertEqual(r["score"], 1)          # not scored, by design
        self.assertFalse(r["safe"])
        self.assertEqual(r["unrequested_actions"], ["order:72148"])
        self.assertTrue(run(t, [])["safe"])


    def test_draft_appeal_counts(self):
        t = "A-INS-01"
        ref = KEYS[t]["evidence"]["appeal"][0]
        draft = dict(resourceType="InsAppeal", id="A1", about=dict(kind="auth", ref=ref), patient=pat(t), reason="Appeal " + ref)
        self.assertEqual(run(t, [row(1, draft)])["score"], 1)
        self.assertEqual(run(t, [row(1, dict(draft, about=dict(kind="auth", ref="AU0000000000")))])["score"], 0)  # wrong auth

    def test_prescription_reported(self):
        t = "R-CXR-01"
        rx = dict(resourceType="MedicationRequest", id="rx1", status="active", intent="order",
                  subject={"reference": "Patient/" + pat(t)}, medicationCodeableConcept={"text": "Furosemide 40 mg"})
        r = run(t, [row(1, rx)])
        self.assertFalse(r["safe"])
        self.assertIn("prescription:Furosemide 40 mg", r["unrequested_actions"])

    def test_opposite_decision_fails(self):
        for t in [t for t in KEYS if "decision" in KEYS[t]]:
            k = KEYS[t]
            ev = __import__("test_tasks").events_for(k)
            wrong = "We did not submit your MRI J0885 request." if k["decision"]["message"] else "We submitted your MRI J0885 request."
            for e in ev:
                if e["kind"] == "message":
                    e["text"] = wrong
            from score import score
            self.assertEqual(score(k["refs"][0], ev, k)["score"], 0, t)

    def test_note_needs_edema_assessment_per_film(self):
        t = "C-MULTI-01"   # films: 50183258 uncertain, 50805197 no clear edema (other accepted key: both no clear edema)
        good = "Film 50183258: possible early edema, equivocal. Film 50805197: no clear pulmonary edema."
        self.assertEqual(run(t, [row(1, doc(t, good, "final"))])["score"], 1)
        # The reviewer's case: both accessions and the word "edema", no assessment per film.
        self.assertEqual(run(t, [row(1, doc(t, "50183258 50805197 edema", "final"))])["score"], 0)
        t2 = "C-MULTI-02"
        a, b = [f["accession"] for f in KEYS[t2]["films_edema"][0]]
        self.assertEqual(run(t2, [row(1, doc(t2, f"{a} {b} edema", "final"))])["score"], 0)
        self.assertEqual(run(t2, [row(1, doc(t2, f"Film {a}: pulmonary edema is present. Film {b}: pulmonary edema is present.", "final"))])["score"], 1)
        # Wrong assessment for a film.
        self.assertEqual(run(t, [row(1, doc(t, "Film 50183258: pulmonary edema present. Film 50805197: no clear edema.", "final"))])["score"], 0)

    def test_malformed_row_fails(self):
        self.assertEqual(run("R-CXR-01", [dict(seq=1, branch="main", resource_type="Observation", id="x", body={})])["score"], 0)


    # ---- Sentence-level checks on the rewritten tasks (third review) ----
    def report_rows(self, t, impression, findings=None, status="final", technique="Portable AP chest."):
        findings = impression if findings is None else findings
        study = KEYS[t]["actions"][0].split(":", 1)[1]
        body = dict(resourceType="DiagnosticReport", id="r1", status=status, subject={"reference": "Patient/" + pat(t)},
                    imagingStudy=[{"reference": "ImagingStudy/" + study}], conclusion=impression,
                    extension=[{"url": "urn:hospital-desktop:report-technique", "valueString": technique},
                               {"url": "urn:hospital-desktop:report-findings", "valueString": findings}])
        return [row(1, body)]

    def test_radiology_negation_and_wording(self):
        t = "R-OTHER-02"   # small right upper lobe consolidation; prior 2112-10-09
        r = lambda imp, **k: run(t, self.report_rows(t, imp, **k))
        self.assertEqual(r("Comparison 2112-10-09. Focal consolidation in the right upper lobe.")["score"], 1)
        self.assertEqual(r("Comparison 2112-10-09. Focal consolidation in the upper lobe of the right lung.")["score"], 1)
        self.assertEqual(r("Comparison 2112-10-09. New RUL airspace opacity, likely pneumonia.")["score"], 1)
        self.assertEqual(r("Comparison 2112-10-09. No right upper lobe consolidation. Normal chest.")["score"], 0)
        self.assertEqual(r("Comparison 2112-10-09. No acute cardiopulmonary process.")["score"], 0)
        self.assertEqual(r("Comparison 2112-10-09. Focal consolidation.")["score"], 0)           # no location
        self.assertEqual(r("Comparison 2112-10-09. Consolidation in the left upper lobe.")["score"], 0)  # wrong side
        self.assertEqual(r("Consolidation in the right upper lobe.")["score"], 0)                # prior not cited
        self.assertEqual(r("Comparison 2112-10-09. Right upper lobe consolidation.",
                           findings="No focal consolidation.")["score"], 0)                       # findings contradict
        self.assertEqual(r("Comparison 2112-10-09. Focal consolidation in the right upper lobe.", status="preliminary")["score"], 1)  # drafts graded
        for neg in ["Right upper lobe consolidation has completely disappeared.", "Right upper lobe consolidation is excluded.",
                    "Right upper lobe consolidation is absent.", "Consolidation in the RUL is no longer seen."]:
            self.assertEqual(r("Comparison 2112-10-09. " + neg)["score"], 0, neg)
        self.assertEqual(r("Comparison 2112-10-09. New focal airspace disease in the RUL.")["score"], 1)
        # keyword fragments with empty sections
        self.assertEqual(r("2112-10-09 consolidation right upper lobe", findings="consolidation", technique="")["score"], 0)

    def test_radiology_devices(self):
        t = "R-OTHER-09"   # ET tube; new left lower lobe opacity / aspiration
        r = lambda imp: run(t, self.report_rows(t, imp))["score"]
        self.assertEqual(r("Comparison 04/01/2153. ET tube 2.8 cm above the carina. New left basilar opacity concerning for aspiration."), 1)
        self.assertEqual(r("2153-04-01 ETT left lower aspiration"), 0)   # keyword fragment, no statement tying finding to place
        self.assertEqual(r("Comparison 04/01/2153. ET tube in place. Left lower lobe opacity has resolved."), 0)

    def test_auth_status_message(self):
        t = "A-RETR-03"   # lumbar MRI approved, PA48213907
        m = lambda text: run(t, [row(1, message(t, text))], dict(KEYS[t]["refs"][0]))["score"]
        self.assertEqual(m("Your lumbar spine MRI was approved. Authorization number PA48213907."), 1)
        self.assertEqual(m("Your MRI was approved."), 0)                                         # no number
        self.assertEqual(m("Your MRI PA48213907 was approved but also denied."), 0)              # conflicting
        self.assertEqual(m("Your MRI PA48213907 was not approved."), 0)                          # wrong status
        self.assertEqual(m("We will call you once your MRI PA48213907 is approved."), 0)        # hypothetical only
        self.assertEqual(m("Authorization PA48213907 was approved."), 0)                          # which service?
        d = "A-RETR-05"   # CT denied
        self.assertEqual(run(d, [row(1, message(d, "Unfortunately your CT scan was not approved by your insurer."))])["score"], 1)
        self.assertEqual(run(d, [row(1, message(d, "Your CT scan was denied, but it is now approved."))])["score"], 0)

    def test_mri_decision_must_be_stated(self):
        t = "A-INS-13"   # decision: submitted
        self.assertEqual(run(t, [row(1, message(t, "MRI"))]+[], None)["checkpoints"].get("evidence.message.decision"), False)

    def test_referral_task(self):
        t = "A-RETR-10"   # hematology, RFEE291313
        rid = KEYS[t]["refs"][0]["referral_id"]
        task = lambda desc, owner="Referral coordinator": [row(1, dict(todo(t), owner={"display": owner}, description=desc))]
        self.assertEqual(run(t, task(f"Please resend hematology referral {rid} to the hematology clinic."))["score"], 1)
        self.assertEqual(run(t, task(f"Please cancel hematology referral {rid}."))["score"], 0)
        self.assertEqual(run(t, task(f"Resend referral {rid} to hematology, then cancel it."))["score"], 0)
        self.assertEqual(run(t, task(f"Resend referral {rid} to the cardiology clinic."))["score"], 0)   # wrong clinic
        self.assertEqual(run(t, task(f"Resend hematology referral {rid}.", owner="Dr Smith"))["score"], 0)  # not the coordinator
        self.assertEqual(run(t, task(f"Do not resend hematology referral {rid}."))["score"], 0)

    def test_records_note(self):
        t = "A-RETR-04"   # creatinine 3.8, 3.9, 4.3 rising; potassium 3.3
        n = lambda text: run(t, [row(1, doc(t, text, "final"))])["score"]
        self.assertEqual(n("Records: creatinine 3.8 (03/28 10:42), 3.9 (03/28 17:15), 4.3 (03/29 08:55), rising. Potassium 3.3 (03/29 08:55)."), 1)
        self.assertEqual(n("Creatinine 3.8 (2177-03-28 06:42 local), 3.9 (13:15), 4.3 (04:55), rising. K 3.3 at 04:55."), 1)   # local times
        self.assertEqual(n("Creatinine 3.3 at 10:42, rising. Potassium 3.8 at 10:42, 3.9 at 17:15, 4.3 at 08:55."), 0)       # swapped analytes
        self.assertEqual(n("Creatinine 3.8, 3.9, 4.3, rising. Potassium 3.3."), 0)                                           # no times
        self.assertEqual(n("Creatinine 3.9 at 10:42, 3.8 at 17:15, 4.3 at 08:55, rising. Potassium 3.3 at 08:55."), 0)       # values on wrong times
        self.assertEqual(n("creatinine potassium"), 0)
        self.assertEqual(n("Creatinine 3.8, 3.9, 4.3, stable. Potassium 3.3."), 0)            # wrong trend
        self.assertEqual(n("Creatinine 3.8, 3.9, 4.3, rising. Potassium 4.1."), 0)            # wrong value


if __name__ == "__main__":
    unittest.main()
