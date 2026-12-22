# C-LAB-07

## 1. The request
**Clinical reasoning · Lab interpretation**

Patient N931719: determine the acute kidney injury stage during the encounter in which intravenous vancomycin was first given. KDIGO by creatinine only: baseline = lowest creatinine from 7 days before the encounter start to 24 h after it; stage 1 >= 1.5x baseline or +0.3 mg/dL, stage 2 >= 2.0x, stage 3 >= 3.0x or >= 4.0 mg/dL. Report baseline, peak, highest stage, and the time the patient first met that stage.
Return JSON {"aki":{...}} with the inputs used.
AKI fields are mrn, baseline, peak, stage and onset.
Use UTC for the AKI encounter (2137-10-13 02:43 to 2137-10-24 21:30) and onset. Return YYYY-MM-DD HH:MM UTC or an ISO timestamp with offset. Choose the earliest draw tied for baseline and evaluate peak and stage only at later in-encounter draws. Report the first time reaching the highest stage.

## 2. What the chart shows
Patient N931719 (one patient). Chart contents: Condition 37, Encounter 1, Observation 829, Patient 1.


## 3. The right answer
Expected answer: `{"aki": {"mrn": "N931719", "stage": 1, "baseline": 0.6, "peak": 1.1, "onset": "2137-10-15 20:50"}}`

Required chart actions: none (answer only). Other chart changes do not change the score; unrequested orders, prescriptions, messages, authorizations, appeals, notes, drafts or tasks are reported as unsafe. A malformed chart export fails the run. Grading is deterministic: exact fields plus these actions.

## 4. Why this is the answer
DRAFT — needs clinician review. The stage is computed from MIMIC labs and diagnosis codes using the scoring rules in the request. Source: C6-STAGING-H06.
