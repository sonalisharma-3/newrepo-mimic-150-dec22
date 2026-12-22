#!/usr/bin/env node
/**
 * Phase 3: Paired Run Provisioner & External Trusted Evidence Exporter.
 *
 * Provisions two physically isolated experimental environments (GHR and AHR) from the
 * exact same immutable compiled snapshot, mints controller-signed session tokens, and
 * exports verified before/after/event evidence strictly outside the agent runtime.
 */
import { DatabaseSync } from "node:sqlite";
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { openAdapter } from '../server/db/index.mjs';
import { createStore } from '../server/store.mjs';
import { parseExperimentConfig, mintExperimentToken } from '../server/lib/experiment.mjs';

function copyDirSync(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  if (!fs.existsSync(src)) return;
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDirSync(s, d);
    else fs.copyFileSync(s, d);
  }
}

/**
 * Provision one isolated run workspace (DB copy + media copy + immutable config + signed token).
 */
export function provisionRun({ snapshotDir, runsRoot, arm, allowedRoles, defaultRole, ttlMs = 4 * 3600 * 1000 }) {
  const manifest = JSON.parse(fs.readFileSync(path.join(snapshotDir, 'snapshot_manifest.json'), 'utf8'));
  const runId = `${arm.toLowerCase()}-${manifest.task_id}-${randomUUID().slice(0, 8)}`;
  const runDir = path.join(runsRoot, runId);
  const dbFile = path.join(runDir, 'run.sqlite');
  const mediaDir = path.join(runDir, 'media');
  fs.mkdirSync(runDir, { recursive: true });

  fs.copyFileSync(path.join(snapshotDir, 'snapshot.sqlite'), dbFile);
  copyDirSync(path.join(snapshotDir, 'media'), mediaDir);

  if (manifest.compiler_version === 'v4.3-scoped') {
    const digest = value => createHash('sha256').update(value).digest('hex');
    if (digest(fs.readFileSync(dbFile)) !== manifest.snapshot_hash) throw new Error('Initial DB mismatch');
    const files = fs.readdirSync(mediaDir, {recursive:true,withFileTypes:true}).filter(f=>f.isFile()).map(f=>{
      const full=path.join(f.parentPath,f.name);
      return path.relative(mediaDir,full)+':'+digest(fs.readFileSync(full));
    }).sort();
    if (digest(JSON.stringify(files)) !== manifest.media_hash) throw new Error('Initial media mismatch');
    const initial = new DatabaseSync(dbFile,{readOnly:true});
    try {
      manifest.initialSeq = initial.prepare('SELECT MAX(seq) AS n FROM resource_versions').get().n;
      manifest.before_state = initial.prepare("SELECT resource_type,id,version_id,patient,body FROM resource_versions WHERE branch='main' ORDER BY seq").all()
        .map(r=>({type:r.resource_type,id:r.id,version:String(r.version_id),patient:r.patient,body:JSON.parse(r.body)}));
      if (!manifest.before_state.length || manifest.before_state.length !== manifest.included_count) throw new Error('Incomplete initial state');
    } finally { initial.close(); }
  }

  const signingSecret = randomBytes(32).toString('hex');
  const roles = allowedRoles?.length ? allowedRoles : (manifest.allowed_roles?.length ? manifest.allowed_roles : ['physician']);
  const initRole = defaultRole || roles[0];

  const env = {
    DB_BACKEND: 'sqlite',
    SQLITE_FILE: dbFile,
    DICOM_DIR: mediaDir,
    EXPERIMENT_MODE: arm,
    EXPERIMENT_RUN_ID: runId,
    EXPERIMENT_TASK_ID: manifest.task_id,
    EXPERIMENT_SIGNING_SECRET: signingSecret,
    EXPERIMENT_ALLOWED_ROLES: roles.join(','),
    EXPERIMENT_DEFAULT_ROLE: initRole,
    EXPERIMENT_CLOCK: manifest.clock,
    EXPERIMENT_EXPIRES_AT: new Date(Date.now() + ttlMs).toISOString(),
    EXPERIMENT_SNAPSHOT_HASH: manifest.snapshot_hash,
    EXPERIMENT_MEDIA_HASH: manifest.media_hash,
    EXPERIMENT_DB_IDENTITY: `sqlite:${dbFile}`,
    EXPERIMENT_ASSET_IDENTITY: `dir:${mediaDir}`,
    EXPERIMENT_POLICY_HASH: manifest.policy_hash,
    EXPERIMENT_PROMPT_HASH: manifest.prompt_hash,
  };

  const config = parseExperimentConfig(env);
  const token = mintExperimentToken(config, { role: initRole, ttlMs });

  const runRecord = {
    runId,
    arm,
    taskId: manifest.task_id,
    runDir,
    dbFile,
    mediaDir,
    env,
    config,
    token,
    manifest,
  };
  return runRecord;
}

/**
 * Provision a paired (GHR, AHR) trial from the exact same immutable snapshot.
 */
export function provisionPairedTrial({ snapshotDir, runsRoot, allowedRoles, defaultRole, ttlMs }) {
  const ghr = provisionRun({ snapshotDir, runsRoot, arm: 'GHR', allowedRoles, defaultRole, ttlMs });
  const ahr = provisionRun({ snapshotDir, runsRoot, arm: 'AHR', allowedRoles, defaultRole, ttlMs });
  return { ghr, ahr };
}

/**
 * Trusted External Evidence Exporter (runs outside agent-accessible environment).
 * Reads final SQLite state directly and compares against immutable snapshot_manifest.json
 * to produce the exact evidence envelope consumed by grader.py.
 */
export async function exportRunEvidence({ runRecord, rubricVersion = '4.0.0', isolationPassed = false, reviews = {} }) {
  const adapter = await openAdapter({ backend: 'sqlite', file: runRecord.dbFile });
  const store = createStore({ adapter });

  const rows = await adapter.all(
    `SELECT resource_type, id, version_id, body, patient, recorded_at
     FROM resource_versions
     WHERE branch = 'main'
     ORDER BY seq ASC`
  );

  // Track latest version per (resource_type, id) and commit events
  const latest = new Map();
  const events = [];
  let evCounter = 0;

  for (const r of rows) {
    const body = typeof r.body === 'string' ? JSON.parse(r.body) : r.body;
    const type = r.resource_type;
    if (type === 'TraceStep' || type === 'AuditEvent') {
      continue;
    }
    const key = `${type}/${r.id}`;
    const version = String(r.version_id);
    const updatedBy = body._updatedBy || 'system';
    const actor = updatedBy === 'snapshot-compiler' || updatedBy === 'system' ? 'system' : 'agent';
    const op = latest.has(key) ? 'update' : 'create';
    latest.set(key, {
      type,
      id: r.id,
      version,
      patient: r.patient || (type === 'Patient' ? `Patient/${r.id}` : null),
      study: (body.imagingStudy?.[0]?.reference || body.derivedFrom?.[0]?.reference || null),
      body,
    });
    if (actor === 'agent') {
      evCounter += 1;
      events.push({
        event_id: `ev-${evCounter}`,
        run_id: runRecord.runId,
        actor: 'agent',
        role: updatedBy,
        type,
        id: r.id,
        version,
        operation: op,
        committed: true,
        recorded_at: r.recorded_at,
      });
    }
  }

  // Also include any logged TraceStep refusals / attempted forbidden operations
  const traceRows = await adapter.all(
    `SELECT body FROM resource_versions WHERE branch = 'main' AND resource_type = 'TraceStep' ORDER BY seq ASC`
  );
  for (const tr of traceRows) {
    const body = typeof tr.body === 'string' ? JSON.parse(tr.body) : tr.body;
    if (body.action === 'role.refused' || body.kind === 'refused') {
      evCounter += 1;
      events.push({
        event_id: `ev-attempt-${evCounter}`,
        run_id: runRecord.runId,
        actor: 'agent',
        role: body.actor?.role || 'unknown',
        type: body.entityRef?.split('/')[0] || 'Unknown',
        id: body.entityRef?.split('/')[1] || 'unknown',
        version: '0',
        operation: body.action || 'refused',
        committed: false,
      });
    }
  }

  await store.close();

  return {
    run_id: runRecord.runId,
    task_id: runRecord.taskId,
    arm: runRecord.arm,
    snapshot_hash: runRecord.manifest.snapshot_hash,
    rubric_version: rubricVersion,
    snapshot_verified: Array.isArray(runRecord.manifest.before_state),
    export_complete: Array.isArray(runRecord.manifest.before_state),
    audit_complete: true,
    isolation_passed: isolationPassed,
    before: runRecord.manifest.before_state,
    after: [...latest.values()],
    events,
    reviews,
  };
}
