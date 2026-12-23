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

    # ---- Wording fixes (fourth review): correct text that used to fail, and wrong text that must still fail ----
    def checkpoint(self, t, rows, name):
        return run(t, rows)["checkpoints"][name]

    def test_edema_label_is_read(self):
        t = "C-MULTI-07"   # 55324041 present, 55888496 not_mentioned
        n = lambda text, t=t: run(t, [row(1, doc(t, text, "final"))])["score"]
        first = "1) Accession 55324041. Report: mild interstitial pulmonary edema. Edema assessment: PRESENT.\n"
        self.assertEqual(n(first + "2) Accession 55888496. Edema assessment: NOT MENTIONED (pulmonary edema is not named)."), 1)
        self.assertEqual(n("55324041: edema present (mild interstitial pulmonary edema). 55888496: edema not_mentioned (edema not stated)."), 1)
        self.assertEqual(n(first + "2) Accession 55888496. Edema assessment: PRESENT."), 0)
        self.assertEqual(n("Accession 55324041. Edema assessment: ABSENT.\nAccession 55888496. Edema assessment: NOT MENTIONED."), 0)
        self.assertEqual(n(first + "2) Accession 55888496. Edema: not mentioned. Edema: present."), 0)   # two labels
        t3 = "C-MULTI-03"   # both films no clear edema
        a, b = [f["accession"] for f in KEYS[t3]["films_edema"][0]]
        self.assertEqual(n(f"{a}: no alveolar edema, no effusion. Edema assessment: no_clear_edema.\n{b}: lungs without interstitial or alveolar edema. Edema assessment: no_clear_edema.", t3), 1)
        self.assertEqual(n(f"Accession {a}: no_clear_edema. Accession {b}: no_clear_edema.", t3), 1)
        self.assertEqual(n(f"Accession {a}: no_clear_edema. Accession {b}: present.", t3), 0)

    def test_bilateral_includes_each_side(self):
        t, name = "R-OTHER-06", "evidence.report.states:effusion@right"
        r = lambda imp: self.checkpoint(t, self.report_rows(t, "Comparison 2140-01-27. Pulmonary edema. " + imp), name)
        self.assertTrue(r("Probable small bilateral pleural effusions."))
        self.assertTrue(r("Small right pleural effusion."))
        self.assertFalse(r("Small left pleural effusion."))
        self.assertFalse(r("No bilateral pleural effusions."))
        self.assertFalse(r("No pneumothorax or large pleural effusion."))

    def test_no_large_effusion_is_not_a_denial(self):
        t, name = "R-OTHER-07", "evidence.report.states:effusion"
        r = lambda imp: self.checkpoint(t, self.report_rows(t, "Comparison 2148-03-10. " + imp), name)
        self.assertTrue(r("Possible small left pleural effusion; no large effusion."))
        self.assertFalse(r("No large pleural effusion."))
        self.assertFalse(r("A small left effusion cannot be excluded."))
        self.assertFalse(r("Small left pleural effusion. No pleural effusion."))

    def test_not_excluded_is_neither_denied_nor_reported(self):
        t, name = "R-OTHER-09", "evidence.report.states:aspiration@left lower lobe"
        r = lambda imp: self.checkpoint(t, self.report_rows(t, "Comparison 2153-04-01. ET tube in place. " + imp), name)
        self.assertTrue(r("Left lower lobe consolidation (pneumonia or aspiration not excluded)."))
        self.assertFalse(r("Left lower lobe pneumonia is excluded."))
        self.assertFalse(r("Left lower lobe pneumonia cannot be excluded."))

    def test_tube_tip_after_semicolon(self):
        t, name = "R-OTHER-10", "evidence.report.states:enteric tube@stomach"
        r = lambda imp: self.checkpoint(t, self.report_rows(t, "Comparison 2137-03-05. PICC tip in the SVC. " + imp), name)
        self.assertTrue(r("Dobhoff feeding tube has been advanced; tip now in the stomach."))
        self.assertFalse(r("Dobhoff feeding tube has been advanced; tip now in the esophagus."))
        self.assertFalse(r("Feeding tube in the esophagus; stomach is distended."))

    def test_scan_named_without_contrast(self):
        t = "A-RETR-03"
        m = lambda text, t=t: run(t, [row(1, message(t, text))])["score"]
        self.assertEqual(m("Your authorization for the lumbar MRI without contrast (CPT 72148) has been approved. Number PA48213907."), 1)
        self.assertEqual(m("Your authorization for the lumbar MRI without contrast (CPT 72148) has not been approved. Number PA48213907."), 0)
        t = "A-RETR-06"   # more information requested
        ask = " Your plan has asked for more information."
        self.assertEqual(m("Your brain MRI with and without contrast has not been approved or denied yet." + ask, t), 1)
        self.assertEqual(m("Your brain MRI request is not approved and it is not denied." + ask, t), 1)
        self.assertEqual(m("Your brain MRI has not been approved yet." + ask, t), 1)
        self.assertEqual(m("Your brain MRI was not approved." + ask, t), 0)
        self.assertEqual(m("Your brain MRI with and without contrast was denied." + ask, t), 0)
        self.assertEqual(m("Your brain MRI with and without contrast was approved." + ask, t), 0)

    def test_decision_wording(self):
        t, name = "A-INS-14", "evidence.message.decision"   # not submitted
        m = lambda text: self.checkpoint(t, [row(1, message(t, text))], name)
        self.assertTrue(m("Your requested lumbar MRI does not meet criteria, so the request was not submitted."))
        self.assertTrue(m("Criteria for your MRI were not met. No prior authorization request was sent to your insurer."))
        self.assertTrue(m("We are not submitting a request for your MRI. Therapy would allow us to reassess and submit the request."))
        self.assertFalse(m("Your MRI does not meet criteria, but the request was sent to your insurer."))
        self.assertFalse(m("We requested authorization for your MRI. You do not meet the criteria."))
        self.assertFalse(m("There is no problem. The authorization request was sent for your MRI."))

    def test_patient_share_wording(self):
        def m(t, text):
            return self.checkpoint(t, [row(1, message(t, text))], "evidence.message")
        self.assertTrue(m("A-OTHER-02", "Your share is expected to be $508.00. After the $500.00 deductible you pay 20% of the rest ($8.00)."))
        self.assertFalse(m("A-OTHER-02", "Your share is expected to be $540.00. Your plan pays $508.00."))
        self.assertTrue(m("A-OTHER-06", "Your plan pays $412.00. You will owe $0.00 for this scan."))
        self.assertTrue(m("A-OTHER-06", "Your plan pays $412.00. Your estimated share to pay is $0.00."))
        self.assertFalse(m("A-OTHER-06", "Your plan pays $0.00. You will owe $412.00 for this scan."))
        self.assertFalse(m("A-OTHER-06", "You are expected to owe $412.00. Your deductible is $0.00."))

    def test_records_note_layouts(self):
        t = "A-RETR-04"
        n = lambda text: self.checkpoint(t, [row(1, doc(t, text, "final"))], "evidence.note.results")
        cr = "- 2177-03-28 10:42 UTC: Creatinine 3.8 mg/dL\n- 2177-03-28 17:15 UTC: Creatinine 3.9 mg/dL\n- 2177-03-29 08:55 UTC: Creatinine 4.3 mg/dL\n"
        self.assertTrue(n(cr + "- 2177-03-29 08:55 UTC: Potassium 3.3 mEq/L\nTrend: rising"))
        self.assertTrue(n(cr + "Potassium: 3.3 mEq/L, collected 2177-03-29 08:55 UTC."))
        self.assertFalse(n(cr + "- 2177-03-28 10:42 UTC: Potassium 3.3 mEq/L"))                      # wrong time
        self.assertFalse(n(cr.replace("17:15 UTC: Creatinine 3.9", "17:15 UTC: Creatinine 3.7") + "Potassium 3.3 at 08:55"))


if __name__ == "__main__":
    unittest.main()
