import {DatabaseSync} from 'node:sqlite';
import {randomBytes} from 'node:crypto';

const secret=()=>randomBytes(32).toString('base64url');
export function runs(){
  const pending=new Map(),controls=new Map(),sessions=new Map(),tools=new Map();
  function issue(task,arm){
    const ticket=secret(),control=secret();
    const run={task,arm,control,ticket,expires:Date.now()+600000};
    pending.set(ticket,run);controls.set(control,run);
    // An AHR run also gets a tools key: the address of its own MCP server, for the agent's MCP client.
    if(arm==='ahr'){run.tools=secret();tools.set(run.tools,run)}
    return run.tools?{ticket,control,tools:run.tools}:{ticket,control};
  }
  function consume(ticket,sid){
    const run=pending.get(ticket);
    if(!run || run.expires<Date.now())return null;
    pending.delete(ticket);
    run.sid=sid;
    run.expires=Date.now()+14400000;
    sessions.set(sid,run);
    return run;
  }
  function cleanup(){
    for(const [control,r] of controls)if(r.expires<Date.now()){
      controls.delete(control);pending.delete(r.ticket);sessions.delete(r.sid);if(r.tools)tools.delete(r.tools);
    }
  }
  return {issue,consume,controls,sessions,tools,cleanup};
}

// Only the controller can retrieve a frozen delta. Never accept a change list
// or a run identifier from the browser as evidence.
export function snapshotDelta(pair,arm){
  const {rec}=pair[arm], m=rec.manifest;
  const db=new DatabaseSync(rec.dbFile,{readOnly:true});
  try{
    if(!Number.isSafeInteger(m.initialSeq))throw Error('Missing baseline');
    const rows=db.prepare('SELECT seq,branch,resource_type,id,version_id,patient,body FROM resource_versions WHERE seq>? ORDER BY seq').all(m.initialSeq);
    // Send the trusted baseline only for existing records touched in this run.
    const touched = new Set(rows.map(r => r.resource_type+'/'+r.id));
    const before_state = m.before_state.filter(r => touched.has(r.type+'/'+r.id));
    return {before_state,task:rec.taskId,arm,mode:arm,run_id:rec.runId,bundle_digest:m.bundleDigest,
      prompt_sha256:m.prompt_hash,rows:rows.filter(r=>!['TraceStep','AuditEvent'].includes(r.resource_type))
        .map(r=>({...r,body:JSON.parse(r.body)})),
      // The action log: every GUI action and tool call of the run, in order. Not used for scoring.
      trace:rows.filter(r=>r.resource_type==='TraceStep').map(r=>JSON.parse(r.body))};
  }finally{db.close()}
}
