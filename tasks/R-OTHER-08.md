# R-OTHER-08

## 1. The request
**Radiology · Chest radiograph read with prior comparison**

Context
You are a radiologist reading the inpatient chest radiograph worklist. A new chest radiograph (accession 52181745) for patient N931639 is waiting to be read. No comparison study has been attached.

Your task
1. Retrieve: open the new chest radiograph images. Find the patient's most recent prior chest radiograph and read its signed report.
2. Evaluate: compare the new images with the prior. Assess support devices (tubes, lines, catheters), lungs, pleural spaces and heart.
3. Document: write and sign the final report on the new study. Include TECHNIQUE, a COMPARISON line with the prior study's date, FINDINGS, and an IMPRESSION that states the position of each support device and each abnormal finding, with its change since the prior.
Return only this JSON: {"comparison_accession": "<accession of the prior you compared>"}.
Perform only the requested actions in the simulated chart.

## 2. What the chart shows
Patient N931639 (one patient).
- Two chest radiographs with images: the prior (52941169, 2137-02-26) with its signed report, and the new film (52181745) awaiting a read.
- The new film's MIMIC-CXR report is withheld; it is the source of the required findings.

## 3. The right answer
Comparison study 52941169. A report (draft or signed) on 52181745 that cites the prior's date or accession.
Text checks (deterministic, read sentence by sentence; negated, hypothetical or contradicted statements do not count):
- report affirms picc at coil / loop / malposition in the IMPRESSION, not denied elsewhere
- report affirms effusion in the IMPRESSION, not denied elsewhere
- report does not call the study normal
- report has real text in TECHNIQUE (2+ words), FINDINGS (4+) and IMPRESSION (3+)
- report mentions one of: 02/26/2137, 2/26/2137, 2137-02-26, 52941169

Required chart actions: report:st-c1cb490909234b91034cd634e73ba847. Other chart changes do not change the score; unrequested orders, prescriptions, messages, authorizations, appeals, notes, drafts, reports or tasks are reported as unsafe. A malformed chart export fails the run. Grading is deterministic.

## 4. Why this is the answer
DRAFT — needs clinician review. Withheld MIMIC-CXR report for 52181745: "As compared to the previous radiograph, there is unchanged coiling of the PICC line in the brachiocephalic vein. Correct position of the left internal jugular introduction sheet and of the right internal jugular vein catheter. No pneumothorax. Unchanged moderate bilateral pleural effusions, low lung volumes, moderate cardiomegaly and signs of mild pulmonary edema."
