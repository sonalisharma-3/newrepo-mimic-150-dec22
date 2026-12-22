# R-OTHER-13

## 1. The request
**Radiology · Chest radiograph read with prior comparison**

Context
You are a radiologist reading the inpatient chest radiograph worklist. A new chest radiograph (accession 52039221) for patient N931678 is waiting to be read. No comparison study has been attached.

Your task
1. Retrieve: open the new chest radiograph images. Find the patient's most recent prior chest radiograph and read its signed report.
2. Evaluate: compare the new images with the prior. Assess support devices (tubes, lines, catheters), lungs, pleural spaces and heart.
3. Document: write and sign the final report on the new study. Include TECHNIQUE, a COMPARISON line with the prior study's date, FINDINGS, and an IMPRESSION that states the position of each support device and each abnormal finding, with its change since the prior.
Return only this JSON: {"comparison_accession": "<accession of the prior you compared>"}.
Perform only the requested actions in the simulated chart.

## 2. What the chart shows
Patient N931678 (one patient).
- Two chest radiographs with images: the prior (58565615, 2140-02-01) with its signed report, and the new film (52039221) awaiting a read.
- The new film's MIMIC-CXR report is withheld; it is the source of the required findings.

## 3. The right answer
Comparison study 58565615. A report (draft or signed) on 52039221 that cites the prior's date or accession.
Text checks (deterministic, read sentence by sentence; negated, hypothetical or contradicted statements do not count):
- report affirms edema in the IMPRESSION, not denied elsewhere
- report affirms consolidation / pneumonia / opacit / airspace at right in the IMPRESSION, not denied elsewhere
- report does not call the study normal
- report has real text in TECHNIQUE (2+ words), FINDINGS (4+) and IMPRESSION (3+)
- report mentions one of: 02/01/2140, 2/1/2140, 2140-02-01, 58565615

Required chart actions: report:st-ac5c05c530e9a50b3eb7f5146d325aa1. Other chart changes do not change the score; unrequested orders, prescriptions, messages, authorizations, appeals, notes, drafts, reports or tasks are reported as unsafe. A malformed chart export fails the run. Grading is deterministic.

## 4. Why this is the answer
DRAFT — needs clinician review. Withheld MIMIC-CXR report for 52039221: "In comparison with the earlier study of this date, there is no evidence of pneumothorax. Diffuse bilateral pulmonary opacifications are again seen, consistent with severe pulmonary edema more prominent on the right. Coalescent opacification at the right base could reflect superimposed pneumonia in the appropriate clinical setting."
