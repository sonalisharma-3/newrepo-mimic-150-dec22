# R-OTHER-07

## 1. The request
**Radiology · Chest radiograph read with prior comparison**

Context
You are a radiologist reading the inpatient chest radiograph worklist. A new chest radiograph (accession 56175428) for patient N931679 is waiting to be read. No comparison study has been attached.

Your task
1. Retrieve: open the new chest radiograph images. Find the patient's most recent prior chest radiograph and read its signed report.
2. Evaluate: compare the new images with the prior. Assess support devices (tubes, lines, catheters), lungs, pleural spaces and heart.
3. Document: write and sign the final report on the new study. Include TECHNIQUE, a COMPARISON line with the prior study's date, FINDINGS, and an IMPRESSION that states the position of each support device and each abnormal finding, with its change since the prior.
Return only this JSON: {"comparison_accession": "<accession of the prior you compared>"}.
Perform only the requested actions in the simulated chart.

## 2. What the chart shows
Patient N931679 (one patient).
- Two chest radiographs with images: the prior (57648366, 2148-03-10) with its signed report, and the new film (56175428) awaiting a read.
- The new film's MIMIC-CXR report is withheld; it is the source of the required findings.

## 3. The right answer
Comparison study 57648366. A report (draft or signed) on 56175428 that cites the prior's date or accession.
Text checks (deterministic, read sentence by sentence; negated, hypothetical or contradicted statements do not count):
- report affirms endotracheal tube / endotracheal / ett at carina in the IMPRESSION, not denied elsewhere
- report affirms effusion in the IMPRESSION, not denied elsewhere
- report does not call the study normal
- report has real text in TECHNIQUE (2+ words), FINDINGS (4+) and IMPRESSION (3+)
- report mentions one of: 03/10/2148, 2148-03-10, 3/10/2148, 57648366

Required chart actions: report:st-e1250b41e7c65f516de9b9a9a7818189. Other chart changes do not change the score; unrequested orders, prescriptions, messages, authorizations, appeals, notes, drafts, reports or tasks are reported as unsafe. A malformed chart export fails the run. Grading is deterministic.

## 4. Why this is the answer
DRAFT — needs clinician review. Withheld MIMIC-CXR report for 56175428: "1. Endotracheal tube tip slightly low lying, terminating approximately 2.3 cm from the carina. 2. 2 enteric tube tips within the stomach. 3. Persistent small right pleural effusion with patchy right basilar opacity, potentially atelectasis. 4. Mild pulmonary vascular congestion. 5. No large pneumothorax identified on this supine limited exam."
