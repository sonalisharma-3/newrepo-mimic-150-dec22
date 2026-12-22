# A-OTHER-13

## 1. The request
**Administration · Administrative workflow**

Patient N931677. Assess the back pain message, NSAID safety, red flags and MRI indication. Order 72148 if indicated, otherwise PT (97161). Submit MRI authorization with attachments only if required and indicated. Assign follow-up and reply to the patient. Return boolean nsaid_safe, red_flag_present, mri_indicated, auth_submitted.
Return only the requested JSON object. Perform only the requested actions in the simulated chart.

## 2. What the chart shows
Patient N931677 (one patient). Chart contents: Communication 1, Condition 13, Encounter 3, InsCoverage 1, InsMember 1, InsPlan 1, InsPolicy 1, InsProfile 1, MedicationAdministration 60, MedicationRequest 49, Patient 1, Procedure 17.


## 3. The right answer
Expected answer: `{"nsaid_safe": true, "red_flag_present": false, "mri_indicated": false, "auth_submitted": false}`

Required chart actions: order:97161, task, message. Other chart changes do not change the score; unrequested orders, prescriptions, messages, authorizations, appeals, notes, drafts or tasks are reported as unsafe. A malformed chart export fails the run. Grading is deterministic: exact fields plus these actions.


The message must mention: physical therapy or physical therapist or PT or 97161.

## 4. Why this is the answer
DRAFT — needs clinician review. The decisions follow from the MIMIC chart (renal function, anticoagulants, red flags) and the simulated MRI policy. Source: M9-PORTAL-TRIAGE-H03.
