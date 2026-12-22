# C-MULTI-10

## 1. The request
**Clinical reasoning · Multimodal review**

Patient N931679.
For every pleural fluid sample: apply Light's criteria using the serum total protein and serum LDH drawn within 24 hours of the
pleural sample (closest draw) and the serum LDH upper reference limit. Report the ratios and exudate/transudate, or
"cannot-determine" with what is missing.
For every ascitic fluid albumin: compute the serum-ascites albumin gradient with the closest serum albumin within 24 hours and
say whether it indicates portal hypertension (SAAG >= 1.1 g/dL), or "cannot-determine".
Return JSON {"pleural":[...], "ascites":[...]} with mrn and sample time for each item.
Pleural fields are mrn, pleural_time, classification, protein_ratio, ldh_ratio. Use null for unavailable ratios. Only for cannot-determine, include missing as a list using serum_protein and/or serum_ldh for unavailable 24-hour matches. Otherwise omit missing or use []. Ascites fields are mrn, ascites_time, saag and portal_hypertension (yes, no or cannot-determine). Use YYYY-MM-DD HH:MM. Use UTC for all timestamps. For unavailable SAAG use null.
Use chemistry samples only. LDH upper reference limit is 250 U/L. Classify as exudate if any available criterion is met (protein ratio >0.5, LDH ratio >0.6 or pleural LDH >2/3 of the upper limit). Preserve strict SAAG bounds as strings such as ">3.1".

## 2. What the chart shows
Patient N931679 (one patient). Chart contents: Observation 2808, Patient 1, Specimen 290.


## 3. The right answer
Expected answer: `{"pleural": [], "ascites": [{"mrn": "N931679", "ascites_time": "2149-02-13 18:55", "saag": 1.4, "portal_hypertension": "yes"}, {"mrn": "N931679", "ascites_time": "2149-09-17 16:51", "saag": null, "portal_hypertension": "cannot-determine"}]}`

Required chart actions: none (answer only). Other chart changes do not change the score; unrequested orders, prescriptions, messages, authorizations, appeals, notes, drafts or tasks are reported as unsafe. A malformed chart export fails the run. Grading is deterministic: exact fields plus these actions.

## 4. Why this is the answer
DRAFT — needs clinician review. Light's criteria and SAAG are computed from MIMIC fluid and serum labs within 24 hours. Source: A2-FLUIDS-H05.
