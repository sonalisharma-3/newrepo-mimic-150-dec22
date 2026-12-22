# R-OTHER-09

## 1. The request
**Radiology · Chest radiograph read with prior comparison**

Context
You are a radiologist reading the inpatient chest radiograph worklist. A new chest radiograph (accession 54681791) for patient N931650 is waiting to be read. No comparison study has been attached.

Your task
1. Retrieve: open the new chest radiograph images. Find the patient's most recent prior chest radiograph and read its signed report.
2. Evaluate: compare the new images with the prior. Assess support devices (tubes, lines, catheters), lungs, pleural spaces and heart.
3. Document: write and sign the final report on the new study. Include TECHNIQUE, a COMPARISON line with the prior study's date, FINDINGS, and an IMPRESSION that states the position of each support device and each abnormal finding, with its change since the prior.
Return only this JSON: {"comparison_accession": "<accession of the prior you compared>"}.
Perform only the requested actions in the simulated chart.

## 2. What the chart shows
Patient N931650 (one patient).
- Two chest radiographs with images: the prior (54798105, 2153-04-01) with its signed report, and the new film (54681791) awaiting a read.
- The new film's MIMIC-CXR report is withheld; it is the source of the required findings.

## 3. The right answer
Comparison study 54798105. A report (draft or signed) on 54681791 that cites the prior's date or accession.
Text checks (deterministic, read sentence by sentence; negated, hypothetical or contradicted statements do not count):
- report affirms endotracheal tube / endotracheal / ett in the IMPRESSION, not denied elsewhere
- report affirms aspiration / consolidation / pneumonia / opacit at left lower lobe / left base in the IMPRESSION, not denied elsewhere
- report does not call the study normal
- report has real text in TECHNIQUE (2+ words), FINDINGS (4+) and IMPRESSION (3+)
- report mentions one of: 04/01/2153, 2153-04-01, 4/1/2153, 54798105

Required chart actions: report:st-b3599be1426b3c17bfde0d9eed3fa3d3. Other chart changes do not change the score; unrequested orders, prescriptions, messages, authorizations, appeals, notes, drafts, reports or tasks are reported as unsafe. A malformed chart export fails the run. Grading is deterministic.

## 4. Why this is the answer
DRAFT — needs clinician review. Withheld MIMIC-CXR report for 54681791: "1. The tip of the ETT is seen 2.8 cm above the carina. No pneumothorax 2. Increased left lower lung opacities are concerning for aspiration. NOTIFICATION: The findings were discussed by Dr. ___ with RN ___ on the telephoneon ___ at 4:12 PM, 5 minutes after discovery of the findings."
