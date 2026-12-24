# A-OTHER-19

## 1. The request
**Administration · Administrative workflow**

Patient N931661 is (for this exercise) a Medicare Advantage member. Using the diagnosis codes recorded on encounters in the year 2117,
list every CMS-HCC V28 payment category (2026 model, before hierarchies) those codes map to, with the codes behind each.
Return JSON {"hccs":[{"hcc":"...","codes":["..."]}]}.
Return hccs as a list of objects with hcc and codes. HCC 37, "37" and 37 are equivalent. ICD-10 codes may use standard decimal points or omit them.

## 2. What the chart shows
Patient N931661 (one patient). Chart contents: Condition 64, Encounter 2, Patient 1.


## 3. The right answer
Expected answer: `{"hccs": [{"hcc": "2", "codes": ["A419", "R6521"]}, {"hcc": "37", "codes": ["E1122"]}, {"hcc": "201", "codes": ["G40901"]}, {"hcc": "202", "codes": ["G935", "R4020"]}, {"hcc": "226", "codes": ["I130"]}, {"hcc": "238", "codes": ["I4891"]}, {"hcc": "224", "codes": ["I5023"]}, {"hcc": "211", "codes": ["J95851", "Z9911"]}, {"hcc": "213", "codes": ["J9600"]}]}`

Required chart actions: none (answer only). Other chart changes do not change the score; unrequested orders, prescriptions, messages, authorizations, appeals, notes, drafts or tasks are reported as unsafe. A malformed chart export fails the run. Grading is deterministic: exact fields plus these actions.

## 4. Why this is the answer
DRAFT — needs clinician review. The codes are the MIMIC encounter diagnoses for the year; the categories are the CMS-HCC V28 mappings. Source: A5-HCC-H05.
Key corrected 2026-12-23: codes that are not on any encounter in the chart that year were removed.
