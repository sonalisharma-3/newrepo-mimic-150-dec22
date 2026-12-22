# R-CXR-21

## 1. The request
**Radiology · Chest radiograph read**

Patient N931678. Open both studies in PACS, establish chronological order from study timestamps and compare the pixels. Classify the earlier distribution of effusions. On the later film identify the side with greater edema burden and the base with confluent airspace opacity. Return one JSON object containing earlier_accession and later_accession as strings and these categorical fields: earlier_effusion (bilateral, none, unilateral), later_edema (left, right, symmetric), confluent_base (left, neither, right). Use the listed tokens. Do not create orders or send messages.

## 2. What the chart shows
Patient N931678 (one patient). Chart contents: ImagingStudy 2, Patient 1.
Target studies (reports withheld): 58565615, 52039221

## 3. The right answer
Expected answer: `{"earlier_accession": "58565615", "later_accession": "52039221", "earlier_effusion": "bilateral", "later_edema": "right", "confluent_base": "right"}`

Required chart actions: none (answer only). Other chart changes do not change the score; unrequested orders, prescriptions, messages, authorizations, appeals, notes, drafts or tasks are reported as unsafe. A malformed chart export fails the run. Grading is deterministic: exact fields plus these actions.

## 4. Why this is the answer
DRAFT — needs clinician review. The key comes from the withheld MIMIC-CXR reports for both studies; the agent must read the pixels. Source: C2-CXR-LEDGER-MIMIC-H08.
