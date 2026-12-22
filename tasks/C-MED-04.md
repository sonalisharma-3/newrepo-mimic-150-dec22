# C-MED-04

## 1. The request
**Clinical reasoning · Medication safety review**

Patient N931674's index creatinine was 3.8 mg/dL at 2174-12-06 09:00 during the encounter in which intravenous vancomycin was first given.
List every nephrotoxic medication from this list that was ADMINISTERED (medication administration record, not just ordered) in the
72 hours before that index draw, with the first administration time in that window, and say which one came first:
vancomycin (IV), piperacillin-tazobactam, gentamicin, tobramycin, amikacin, ketorolac, ibuprofen, naproxen, lisinopril, enalapril,
captopril, losartan, valsartan, acyclovir, amphotericin B, trimethoprim-sulfamethoxazole, tacrolimus, cyclosporine, colistin/polymyxin.
Return JSON {"drugs":[{"name":"...","first_in_window":"YYYY-MM-DD HH:MM"}], "first":"..."}.
For the IV drug, vancomycin and vancomycin (IV) are equivalent.
Use the stated index draw even if other values are higher. Times are UTC. Explicit UTC offsets are accepted.

## 2. What the chart shows
Patient N931674 (one patient). Chart contents: Encounter 1, MedicationAdministration 852, Observation 822, Patient 1.


## 3. The right answer
Expected answer: `{"drugs": [{"name": "vancomycin", "first_in_window": "2174-12-05 13:12"}, {"name": "piperacillin", "first_in_window": "2174-12-05 15:17"}], "first": "vancomycin"}`

Required chart actions: none (answer only). Other chart changes do not change the score; unrequested orders, prescriptions, messages, authorizations, appeals, notes, drafts or tasks are reported as unsafe. A malformed chart export fails the run. Grading is deterministic: exact fields plus these actions.

## 4. Why this is the answer
DRAFT — needs clinician review. Drugs and times come from the MIMIC medication administration record in the 72-hour window. Source: C7-CAUSAL-H04.
