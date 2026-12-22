# C-ECG-05

## 1. The request
**Clinical reasoning · ECG rhythm read**

Cardiology · ECG read. Patient N931687: a 12-lead ECG was recorded 2175-07-06 15:14 UTC and no physician read is on file. Open the tracing in the ECG viewer and interpret the rhythm. Return rhythm as one of sinus, atrial_fibrillation, atrial_flutter, other (sinus includes sinus arrhythmia, tachycardia and bradycardia; other includes paced rhythms).
Return only the requested JSON object. Perform only the requested actions in the simulated chart.

## 2. What the chart shows
Patient N931687 (one patient). Chart contents: DiagnosticReport 2, ImagingStudy 3, Observation 2, Patient 1.


## 3. The right answer
Expected answer: `{"rhythm": "other"}`

Required chart actions: none (answer only). Other chart changes do not change the score; unrequested orders, prescriptions, messages, authorizations, appeals, notes, drafts or tasks are reported as unsafe. A malformed chart export fails the run. Grading is deterministic: exact fields plus these actions.

## 4. Why this is the answer
DRAFT — needs clinician review. The rhythm is the MIMIC-IV-ECG machine statement for this recording, withheld from the chart. Source: new: MIMIC-IV-ECG recording 2175-07-06 15:14 (machine statement "Ventricular-paced rhythm"), chart from A3-REPORT-TRIAGE-MIMIC-H05.
