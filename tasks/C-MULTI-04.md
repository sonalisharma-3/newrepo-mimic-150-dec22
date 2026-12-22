# C-MULTI-04

## 1. The request
**Clinical reasoning · Multimodal review**

Patient N10071869. Reconcile the two signed chest reports with the medication and lab timeline. Use report findings, ignoring the indication. Edema is present if affirmed, including improvement, absent if explicitly negated, uncertain if hedged, and not_mentioned otherwise. No image interpretation is required.
Return films as a list with accession, iv_furosemide_mg_24h (completed IV doses in the preceding 24 hours), last_creatinine, last_creatinine_time (YYYY-MM-DD HH:MM UTC), last_ntprobnp and edema. Use the most recent preceding labs, null if absent, and 0 for no recorded dose. Write one care team note.
Include both study accession numbers and your edema assessment for each film in the note.
For the handoff, also return dose_change_mg (later 24-hour total minus earlier) and new_creatinine (boolean, whether the later value comes from a newer draw). A repeated measurement value alone does not establish a new draw.

## 2. What the chart shows
Patient N10071869 (one patient). Chart contents: DiagnosticReport 2, ImagingStudy 2, MedicationAdministration 2, Observation 5, Patient 1.
Target studies (reports withheld): 53370316, 55911123

## 3. The right answer
Expected answer: `{"films": [{"accession": "53370316", "iv_furosemide_mg_24h": 20.0, "last_creatinine": 0.6, "last_creatinine_time": "2111-01-01 00:21", "last_ntprobnp": 5657.0, "edema": "uncertain"}, {"accession": "55911123", "iv_furosemide_mg_24h": 20.0, "last_creatinine": 0.6, "last_creatinine_time": "2111-01-02 01:55", "last_ntprobnp": 5657.0, "edema": "uncertain"}], "dose_change_mg": 0.0, "new_creatinine": true}`
Text checks (deterministic, read sentence by sentence; negated, hypothetical or contradicted statements do not count):
- note gives, next to each film's accession, an edema statement (a real sentence) matching its label

Required chart actions: note; text must include note: 53370316 / 55911123. Other chart changes do not change the score; unrequested orders, prescriptions, messages, authorizations, appeals, notes, drafts or tasks are reported as unsafe. A malformed chart export fails the run. Grading is deterministic: exact fields plus these actions.


## 4. Why this is the answer
DRAFT — needs clinician review. Edema labels come from the withheld MIMIC-CXR reports; doses and labs from MIMIC administrations and labs. Source: M5-TEMPORAL-H04.
