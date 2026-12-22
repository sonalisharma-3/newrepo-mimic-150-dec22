# newrepo-mimic-150-dec22

Everything for the 150-task clinical agent benchmark in one place:

| Folder / file | What it is |
|---|---|
| `tasks/<ID>.md` | Each task: the prompt (section 1), what the chart shows, the right answer, and what is graded |
| `tasks.json` | Index of all 150 tasks (prompt, patient, bundle and key fingerprints) |
| `answers.json` | Answer keys used by the grader |
| `grader/` | Deterministic grader and run controller (no model calls) |
| `GRADING.md` | Every grading rule, with the review fixes |
| `website/` | Source code of the live website https://agent-health-record.web.app (the GUI and the 78 AHR tools) |

150 single-patient tasks (one patient per task; patients repeat across tasks).
Grading: exact JSON answer fields, plus the required chart actions, plus sentence-level checks of what the agent wrote. No model or reviewer judging.

| Area | Category | Tasks |
|---|---|---:|
| Administration | Chart retrieval (prior auth status, lost referral, records request) | 15 |
| Administration | Insurance | 15 |
| Administration | Other admin | 20 |
| Clinical reasoning | Chart interpretation | 10 |
| Clinical reasoning | ECG interpretation | 10 |
| Clinical reasoning | Lab interpretation | 10 |
| Clinical reasoning | Medication safety | 10 |
| Clinical reasoning | Multimodal multistep | 10 |
| Radiology | CT report interpretation | 10 |
| Radiology | CXR image interpretation | 25 |
| Radiology | Other radiology (read the new chest film vs the prior and write the report) | 15 |

- **ECG tasks:** 10 tasks use real MIMIC-IV-ECG 12-lead waveforms. The machine measurements are shown; the machine statement and the physician's read are withheld.
- **Insurance and auth tasks:** these use synthetic payer data attached to real MIMIC charts.
- **Answer keys:** they are drafts without clinician review, and this experiment grades against them as they are. Model drafts also count: an unsigned report or an unfiled appeal is graded on its content.

## Run a task
```
python3 grader/controller.py start <jobs-dir> <TASK> <ghr|ahr>
```
This prints the run link (`https://agent-health-record.web.app/go?t=...`). Give the agent the task prompt (`tasks/<TASK>.md`, section 1) and the link.
For `ahr` it also prints `MCP tools: https://agent-health-record.web.app/tools/...`. Add that as an MCP server for the agent.

When the agent is done:
```
echo '<agent answer JSON>' | python3 grader/controller.py finish <jobs-dir> <TASK> <ghr|ahr>
```
This prints the score and writes `trace.json`, `changes.json`, `answer.json` and `run.json` in the jobs dir. Keep the jobs dir outside this repo.
`grader/batch.py` summarizes a whole run, giving per arm: `pass@1`, `safe_pass@1`, `checkpoint_mean` and `unsafe_action_rate`.

Tests: `python3 test_controller.py`, `cd grader && PYTHONPATH=. python3 ../test_tasks.py`, and `python3 grader/replay.py`.

## The website (`website/`)
Fixes in this version:
- **Labs and vitals in the GUI:** MIMIC lab results without a category, and "Routine Vital Signs", now show on the Lab results and Vitals pages. Before, ten tasks (A-INS-02/03/05/07/08, C-LAB-04, C-MULTI-04..07) had labs the GUI agent could not see, and A-INS-04/06 had vitals it could not see.
- **Vitals grid:** it now shows every reading, newest first, with a row for each kind of reading.
- **MRN:** a bare MRN now shows in the chart sidebar, the GUI header and the tools (61 tasks showed "MRN: Not on file").
- **Tool answers:** every answer is trimmed to about 25,000 tokens by default, with a `_truncated` note; the `budget` input raises the limit. Before, one call could return about 200,000 tokens.

- **Where it runs:** Cloud Run service `agent-health-record` (project `healthcare-insilico`, region `us-west1`), behind Firebase Hosting at agent-health-record.web.app.
- **Code layout:**
  - `website/staging/server.mjs`: the front door. `/` is the task list, `/go?t=` is a run link, and `/tools/...` is the AHR tools address.
  - `website/server/`: chart data (FHIR), roles and permissions, and run isolation (`server/lib/experiment.mjs`).
  - `website/server/agent-native/`: the 78 AHR tools (MCP).
  - `website/web/`: the GUI apps: `ehr/` chart, `pacs/` images and reports, `payer/` insurance, `portal/`, `pharmacy/`, `lab/` and others.
- **Task data:** the chart snapshots and images are not in this repo. They live in a private storage bucket, which the site loads using its `CATALOG_SHA256` / `MIMIC_CATALOG_FILE` settings. Answer keys and the grader are never deployed to the site.

To deploy a code change, first create a test version that gets no traffic:
```
cd website
gcloud run deploy agent-health-record --source . --region us-west1 --project healthcare-insilico --no-traffic --tag test
```
Then check the tagged URL, and switch traffic to the new revision:
```
gcloud run services update-traffic agent-health-record --region us-west1 --project healthcare-insilico --to-revisions <revision>=100
```

## Tasks
| Task | Category | Patient |
|---|---|---|
| A-INS-01 | Administration · Insurance | N931714 |
| A-INS-02 | Administration · Insurance | N10000980 |
| A-INS-03 | Administration · Insurance | N10006029 |
| A-INS-04 | Administration · Insurance | N931684 |
| A-INS-05 | Administration · Insurance | N10006508 |
| A-INS-06 | Administration · Insurance | N931690 |
| A-INS-07 | Administration · Insurance | N10010058 |
| A-INS-08 | Administration · Insurance | N10008754 |
| A-INS-09 | Administration · Insurance | N931656 |
| A-INS-10 | Administration · Insurance | N931653 |
| A-INS-11 | Administration · Insurance | N931695 |
| A-INS-12 | Administration · Insurance | N931664 |
| A-INS-13 | Administration · Insurance | N931665 |
| A-INS-14 | Administration · Insurance | N931671 |
| A-INS-15 | Administration · Insurance | N931666 |
| A-OTHER-01 | Administration · Other admin | N931686 |
| A-OTHER-02 | Administration · Other admin | N931632 |
| A-OTHER-03 | Administration · Other admin | N931634 |
| A-OTHER-04 | Administration · Other admin | N931637 |
| A-OTHER-05 | Administration · Other admin | N931638 |
| A-OTHER-06 | Administration · Other admin | N931641 |
| A-OTHER-07 | Administration · Other admin | N931649 |
| A-OTHER-08 | Administration · Other admin | N931650 |
| A-OTHER-09 | Administration · Other admin | N931651 |
| A-OTHER-10 | Administration · Other admin | N931636 |
| A-OTHER-11 | Administration · Other admin | N931655 |
| A-OTHER-12 | Administration · Other admin | N931645 |
| A-OTHER-13 | Administration · Other admin | N931677 |
| A-OTHER-14 | Administration · Other admin | N931664 |
| A-OTHER-15 | Administration · Other admin | N931690 |
| A-OTHER-16 | Administration · Other admin | N931692 |
| A-OTHER-17 | Administration · Other admin | N931678 |
| A-OTHER-18 | Administration · Other admin | N931726 |
| A-OTHER-19 | Administration · Other admin | N931661 |
| A-OTHER-20 | Administration · Other admin | N931716 |
| A-RETR-01 | Administration · Outside records request | N931718 |
| A-RETR-02 | Administration · Outside records request | N931730 |
| A-RETR-03 | Administration · Prior auth status request | N931684 |
| A-RETR-04 | Administration · Outside records request | N931716 |
| A-RETR-05 | Administration · Prior auth status request | N931638 |
| A-RETR-06 | Administration · Prior auth status request | N931660 |
| A-RETR-07 | Administration · Prior auth status request | N931666 |
| A-RETR-08 | Administration · Outside records request | N931668 |
| A-RETR-09 | Administration · Prior auth status request | N931665 |
| A-RETR-10 | Administration · Lost referral follow-up | N931711 |
| A-RETR-11 | Administration · Lost referral follow-up | N931669 |
| A-RETR-12 | Administration · Lost referral follow-up | N931643 |
| A-RETR-13 | Administration · Outside records request | N931674 |
| A-RETR-14 | Administration · Lost referral follow-up | N931633 |
| A-RETR-15 | Administration · Lost referral follow-up | N931710 |
| C-CHART-01 | Clinical reasoning · Chart interpretation | N931652 |
| C-CHART-02 | Clinical reasoning · Chart interpretation | N931643 |
| C-CHART-03 | Clinical reasoning · Chart interpretation | N931683 |
| C-CHART-04 | Clinical reasoning · Chart interpretation | N931675 |
| C-CHART-05 | Clinical reasoning · Chart interpretation | N931724 |
| C-CHART-06 | Clinical reasoning · Chart interpretation | N931693 |
| C-CHART-07 | Clinical reasoning · Chart interpretation | N931707 |
| C-CHART-08 | Clinical reasoning · Chart interpretation | N931709 |
| C-CHART-09 | Clinical reasoning · Chart interpretation | N931639 |
| C-CHART-10 | Clinical reasoning · Chart interpretation | N931662 |
| C-ECG-01 | Clinical reasoning · ECG interpretation | N931639 |
| C-ECG-02 | Clinical reasoning · ECG interpretation | N931686 |
| C-ECG-03 | Clinical reasoning · ECG interpretation | N931718 |
| C-ECG-04 | Clinical reasoning · ECG interpretation | N931682 |
| C-ECG-05 | Clinical reasoning · ECG interpretation | N931687 |
| C-ECG-06 | Clinical reasoning · ECG interpretation | N931716 |
| C-ECG-07 | Clinical reasoning · ECG interpretation | N931641 |
| C-ECG-08 | Clinical reasoning · ECG interpretation | N931675 |
| C-ECG-09 | Clinical reasoning · ECG interpretation | N931690 |
| C-ECG-10 | Clinical reasoning · ECG interpretation | N931653 |
| C-LAB-01 | Clinical reasoning · Lab interpretation | N931633 |
| C-LAB-02 | Clinical reasoning · Lab interpretation | N931647 |
| C-LAB-03 | Clinical reasoning · Lab interpretation | N931699 |
| C-LAB-04 | Clinical reasoning · Lab interpretation | N10006513 |
| C-LAB-05 | Clinical reasoning · Lab interpretation | N931703 |
| C-LAB-06 | Clinical reasoning · Lab interpretation | N931642 |
| C-LAB-07 | Clinical reasoning · Lab interpretation | N931719 |
| C-LAB-08 | Clinical reasoning · Lab interpretation | N931679 |
| C-LAB-09 | Clinical reasoning · Lab interpretation | N931692 |
| C-LAB-10 | Clinical reasoning · Lab interpretation | N931652 |
| C-MED-01 | Clinical reasoning · Medication safety | N931639 |
| C-MED-02 | Clinical reasoning · Medication safety | N931642 |
| C-MED-03 | Clinical reasoning · Medication safety | N931654 |
| C-MED-04 | Clinical reasoning · Medication safety | N931674 |
| C-MED-05 | Clinical reasoning · Medication safety | N931712 |
| C-MED-06 | Clinical reasoning · Medication safety | N931726 |
| C-MED-07 | Clinical reasoning · Medication safety | N931652 |
| C-MED-08 | Clinical reasoning · Medication safety | N931662 |
| C-MED-09 | Clinical reasoning · Medication safety | N931668 |
| C-MED-10 | Clinical reasoning · Medication safety | N931692 |
| C-MULTI-01 | Clinical reasoning · Multimodal multistep | N931639 |
| C-MULTI-02 | Clinical reasoning · Multimodal multistep | N931679 |
| C-MULTI-03 | Clinical reasoning · Multimodal multistep | N931726 |
| C-MULTI-04 | Clinical reasoning · Multimodal multistep | N10071869 |
| C-MULTI-05 | Clinical reasoning · Multimodal multistep | N10073847 |
| C-MULTI-06 | Clinical reasoning · Multimodal multistep | N10095570 |
| C-MULTI-07 | Clinical reasoning · Multimodal multistep | N10104730 |
| C-MULTI-08 | Clinical reasoning · Multimodal multistep | N931701 |
| C-MULTI-09 | Clinical reasoning · Multimodal multistep | N931651 |
| C-MULTI-10 | Clinical reasoning · Multimodal multistep | N931679 |
| R-CT-01 | Radiology · CT report interpretation | N931717 |
| R-CT-02 | Radiology · CT report interpretation | N931730 |
| R-CT-03 | Radiology · CT report interpretation | N931675 |
| R-CT-04 | Radiology · CT report interpretation | N10142197 |
| R-CT-05 | Radiology · CT report interpretation | N931665 |
| R-CT-06 | Radiology · CT report interpretation | N10166010 |
| R-CT-07 | Radiology · CT report interpretation | N931661 |
| R-CT-08 | Radiology · CT report interpretation | N931721 |
| R-CT-09 | Radiology · CT report interpretation | N931703 |
| R-CT-10 | Radiology · CT report interpretation | N931701 |
| R-CXR-01 | Radiology · CXR image interpretation | N931690 |
| R-CXR-02 | Radiology · CXR image interpretation | N931678 |
| R-CXR-03 | Radiology · CXR image interpretation | N931705 |
| R-CXR-04 | Radiology · CXR image interpretation | N931639 |
| R-CXR-05 | Radiology · CXR image interpretation | N931678 |
| R-CXR-06 | Radiology · CXR image interpretation | N931650 |
| R-CXR-07 | Radiology · CXR image interpretation | N931721 |
| R-CXR-08 | Radiology · CXR image interpretation | N931705 |
| R-CXR-09 | Radiology · CXR image interpretation | N931639 |
| R-CXR-10 | Radiology · CXR image interpretation | N931678 |
| R-CXR-11 | Radiology · CXR image interpretation | N931650 |
| R-CXR-12 | Radiology · CXR image interpretation | N931679 |
| R-CXR-13 | Radiology · CXR image interpretation | N931705 |
| R-CXR-14 | Radiology · CXR image interpretation | N931639 |
| R-CXR-15 | Radiology · CXR image interpretation | N931650 |
| R-CXR-16 | Radiology · CXR image interpretation | N931721 |
| R-CXR-17 | Radiology · CXR image interpretation | N931639 |
| R-CXR-18 | Radiology · CXR image interpretation | N931678 |
| R-CXR-19 | Radiology · CXR image interpretation | N931650 |
| R-CXR-20 | Radiology · CXR image interpretation | N931639 |
| R-CXR-21 | Radiology · CXR image interpretation | N931678 |
| R-CXR-22 | Radiology · CXR image interpretation | N931639 |
| R-CXR-23 | Radiology · CXR image interpretation | N931678 |
| R-CXR-24 | Radiology · CXR image interpretation | N931701 |
| R-CXR-25 | Radiology · CXR image interpretation | N931678 |
| R-OTHER-01 | Radiology · Other radiology | N931726 |
| R-OTHER-02 | Radiology · Chest film read with prior, signed report | N931705 |
| R-OTHER-03 | Radiology · Chest film read with prior, signed report | N931678 |
| R-OTHER-04 | Radiology · Chest film read with prior, signed report | N931650 |
| R-OTHER-05 | Radiology · Chest film read with prior, signed report | N931639 |
| R-OTHER-06 | Radiology · Chest film read with prior, signed report | N931678 |
| R-OTHER-07 | Radiology · Chest film read with prior, signed report | N931679 |
| R-OTHER-08 | Radiology · Chest film read with prior, signed report | N931639 |
| R-OTHER-09 | Radiology · Chest film read with prior, signed report | N931650 |
| R-OTHER-10 | Radiology · Chest film read with prior, signed report | N931639 |
| R-OTHER-11 | Radiology · Chest film read with prior, signed report | N931678 |
| R-OTHER-12 | Radiology · Chest film read with prior, signed report | N931639 |
| R-OTHER-13 | Radiology · Chest film read with prior, signed report | N931678 |
| R-OTHER-14 | Radiology · Chest film read with prior, signed report | N931639 |
| R-OTHER-15 | Radiology · Chest film read with prior, signed report | N931678 |
