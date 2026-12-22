# C-LAB-04

## 1. The request
**Clinical reasoning · Lab interpretation**

Patient N10006513: calculate the kidney function and albuminuria categories. CKD stage: CKD-EPI 2021 (race-free, male) eGFR from the creatinine closest to the most recent urine albumin/creatinine ratio (within 2 days); use the specified age of 49 at that draw; G1-G5 and A1-A3 (ACR <30, 30-300, >300 mg/g).
Return JSON {"ckd":{...}} with the inputs used.
Report mrn, acr, creatinine, egfr, G and A. Give the G and A categories for this measurement, without inferring chronicity from one sample. Distinguish G3a and G3b.

## 2. What the chart shows
Patient N10006513 (one patient). Chart contents: Observation 2, Patient 1.


## 3. The right answer
Expected answer: `{"ckd": {"mrn": "N10006513", "acr": 69.0, "creatinine": 1.5, "egfr": 56.7, "G": "G3a", "A": "A2"}}`

Required chart actions: none (answer only). Other chart changes do not change the score; unrequested orders, prescriptions, messages, authorizations, appeals, notes, drafts or tasks are reported as unsafe. A malformed chart export fails the run. Grading is deterministic: exact fields plus these actions.

## 4. Why this is the answer
DRAFT — needs clinician review. The stage is computed from MIMIC labs and diagnosis codes using the scoring rules in the request. Source: C6-STAGING-H03.
