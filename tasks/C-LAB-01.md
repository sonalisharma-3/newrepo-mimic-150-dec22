# C-LAB-01

## 1. The request
**Clinical reasoning · AKI staging (KDIGO)**

Patient N931633: determine the acute kidney injury stage during the encounter in which intravenous vancomycin was first given. KDIGO by creatinine only: baseline = lowest creatinine from 7 days before the encounter start to 24 h after it; stage 1 >= 1.5x baseline or +0.3 mg/dL, stage 2 >= 2.0x, stage 3 >= 3.0x or >= 4.0 mg/dL. Report baseline, peak, highest stage, and the time the patient first met that stage.
Return JSON {"aki":{...}} with the inputs used.
AKI fields are mrn, baseline, peak, stage and onset.
Use UTC for the AKI encounter (2129-04-06 02:56 to 2129-04-11 21:25) and onset. Return YYYY-MM-DD HH:MM UTC or an ISO timestamp with offset. Choose the earliest draw tied for baseline and evaluate peak and stage only at later in-encounter draws. Report the first time reaching the highest stage.

## 2. What the chart shows
Patient N931633 (one patient). Creatinine series, conditions, encounter.
Chart contents: Condition 20, Encounter 1, Observation 359, Patient 1.

## 3. The right answer
Expected answer: `{"aki": {"mrn": "N931633", "stage": 2, "baseline": 0.3, "peak": 0.6, "onset": "2129-04-07 05:00"}}`

Required chart actions: none (answer only). Other chart changes do not change the score; unrequested orders, prescriptions, messages, authorizations, appeals, notes, drafts or tasks are reported as unsafe. A malformed chart export fails the run.

## 4. Why this is the answer
DRAFT — needs clinician review. The key comes from the patient's MIMIC record (and, for CXR, the withheld MIMIC-CXR report).
