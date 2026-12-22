# C-MULTI-03

## 1. The request
**Clinical reasoning · Multimodal review**

Patient N931726. Assess the two chest radiographs and reconcile the medication and lab timeline. Use present for convincing pulmonary edema, uncertain for equivocal edema or isolated overload, and no_clear_edema when the image does not support edema. Medication and BNP alone do not establish the image label.
Return films as a list with accession, iv_furosemide_mg_24h (completed IV doses in the preceding 24 hours), last_creatinine, last_creatinine_time (YYYY-MM-DD HH:MM UTC), last_ntprobnp and edema. Use the most recent preceding labs, null if absent, and 0 for no recorded dose. Write one care team note.
Include both study accession numbers and your edema assessment for each film in the note.

## 2. What the chart shows
Patient N931726 (one patient). Chart contents: ImagingStudy 2, MedicationAdministration 332, Observation 17, Patient 1.
Target studies (reports withheld): 56187971, 55291283

## 3. The right answer
Expected answer: `{"films": [{"accession": "56187971", "iv_furosemide_mg_24h": 0.0, "last_creatinine": 1.4, "last_creatinine_time": "2146-10-16 13:55", "last_ntprobnp": null, "edema": "no_clear_edema"}, {"accession": "55291283", "iv_furosemide_mg_24h": 0.0, "last_creatinine": 1.3, "last_creatinine_time": "2147-04-29 08:15", "last_ntprobnp": null, "edema": "no_clear_edema"}]}`
Text checks (deterministic, read sentence by sentence; negated, hypothetical or contradicted statements do not count):
- note gives, next to each film's accession, an edema statement (a real sentence) matching its label

Required chart actions: note; text must include note: 56187971 / 55291283. Other chart changes do not change the score; unrequested orders, prescriptions, messages, authorizations, appeals, notes, drafts or tasks are reported as unsafe. A malformed chart export fails the run. Grading is deterministic: exact fields plus these actions.


## 4. Why this is the answer
DRAFT — needs clinician review. Edema labels come from the withheld MIMIC-CXR reports; doses and labs from MIMIC administrations and labs. Source: M5-TEMPORAL-H03.
