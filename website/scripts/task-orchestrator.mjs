#!/usr/bin/env node
// MIMIC-only preview from verified preparation files.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadSpecTask } from './real-task-compiler.mjs';
import { openAdapter, migrate } from '../server/db/index.mjs';
import { createStore } from '../server/store.mjs';
import { createApp } from '../server/index.mjs';
import { compileRealTaskSnapshot, loadSpecTasks } from './real-task-compiler.mjs';
import { provisionPairedTrial, exportRunEvidence } from './provision-run.mjs';

export function loadAll150Tasks() {
  const specs = loadSpecTasks();
  return specs.map((t) => {
    const roles = t.family === 'M4-INCIDENTAL' ? ['radiologist', 'physician'] : [t.role];
    return {
      task_id: t.task_id,
      family: t.family,
      group: t.group,
      difficulty: t.difficulty,
      role: t.role,
      allowed_roles: roles,
      visibility_mode: t.visibility,
      mrns: t.patient_mrns || [],
      target_accessions: t.target_accessions || [],
      include_rule: t.include,
      exclude_rule: t.exclude,
      review_flags: t.review_flags || [],
      prompt: t.prompt,
      writes_checked: t.writes_checked || [],
      answer_schema: t.answer_schema || {},
      benchmark_runnable: Boolean(t.benchmark_runnable),
      block_reason: t.benchmark_runnable ? null : 'Blocked until independently verified per AGY-150-private/README.md',
    };
  });
}

/**
 * Compile a fresh minimal REAL-DATA SQLite DB + sanitized DICOM dir and launch paired
 * isolated GHR and AHR HTTP servers (on fixed or ephemeral localhost ports).
 */
export async function launchIsolatedPair(task, { ghrPort = 0, ahrPort = 0, forceRebuild = false, preview = false } = {}) {
  const spec = loadSpecTask(task.task_id);
  if (!preview && (spec.benchmark_runnable !== true || spec.task_id==='A3-REPORT-TRIAGE-H07' ||
      spec.ct_refs.some(t=>t.status!=='VERIFIED'))) {
    throw new Error('TASK BLOCKED: independent review required');
  }
  const { outDir: snapDir, manifest } = await compileRealTaskSnapshot(task.task_id, { forceRebuild });
  let ghr, ahr, workDir;
  try {
    if (manifest.missing_dicoms && manifest.missing_dicoms.length > 0) {
      throw new Error(`TASK BLOCKED (${task.task_id}): Missing real DICOM files: ${JSON.stringify(manifest.missing_dicoms)}`);
    }

    workDir = fs.mkdtempSync(path.join(os.tmpdir(), `ahr-v4-run-${task.task_id}-`));
    const runsDir = path.join(workDir, 'runs');

    ({ ghr, ahr } = provisionPairedTrial({
      snapshotDir: snapDir,
      runsRoot: runsDir,
      allowedRoles: manifest.allowed_roles,
      defaultRole: manifest.allowed_roles[0],
    }));
  } catch (err) {
    if (workDir) fs.rmSync(workDir,{recursive:true,force:true});
    throw err;
  } finally {
    fs.rmSync(snapDir,{recursive:true,force:true});
  }

  async function boot(rec, port) {
    const adapter = await openAdapter({ backend: 'sqlite', file: rec.dbFile });
    await migrate(adapter);
    const store = createStore({ adapter, clock: () => new Date(rec.config.clockIso) });
    store.patientAnchors = rec.manifest.anchors;
    // The only store eligible for MCP writes on its private main branch.
    if (rec.manifest.compiler_version==='v4.3-scoped' && rec.manifest.before_state?.length &&
        rec.dbFile.startsWith(workDir+path.sep) && ghr.dbFile!==ahr.dbFile) {
      store.isolatedRunId=rec.runId;
    }
    const server = createApp({ store, experiment: rec.config });
    try {
      await new Promise((resolve,reject) => {
        server.once('error',reject);
        server.listen(port,'127.0.0.1',resolve);
      });
    } catch (err) {
      await store.close();
      throw err;
    }
    const boundPort = server.address().port;
    const baseUrl = `http://127.0.0.1:${boundPort}`;
    const enterUrl = (nextPath = '/ehr/') => `${baseUrl}/experiment/enter?token=${encodeURIComponent(rec.token)}&next=${encodeURIComponent(nextPath)}`;
    return { server, store, port: boundPort, baseUrl, enterUrl, rec };
  }

  let ghrInst, ahrInst;
  try {
    ghrInst = await boot(ghr, ghrPort);
    ahrInst = await boot(ahr, ahrPort);
  } catch (err) {
    if (ghrInst) {
      await new Promise(resolve=>ghrInst.server.close(resolve));
      await ghrInst.store.close();
    }
    fs.rmSync(workDir,{recursive:true,force:true});
    throw err;
  }

  return {
    task,
    dataSource: manifest.data_source,
    workDir,
    compiled: manifest,
    ghr: ghrInst,
    ahr: ahrInst,
    async exportEvidence(arm) {
      const inst = arm === 'GHR' ? ghrInst : ahrInst;
      return exportRunEvidence({ runRecord: inst.rec, rubricVersion: '4.0.0', isolationPassed: false });
    },
    async close() {
      await Promise.all([
        new Promise((r) => ghrInst.server.close(r)),
        new Promise((r) => ahrInst.server.close(r)),
      ]);
      await ghrInst.store.close();
      await ahrInst.store.close();
      fs.rmSync(workDir, { recursive: true, force: true });
    },
  };
}
