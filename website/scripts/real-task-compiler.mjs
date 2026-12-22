import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {gunzipSync} from 'node:zlib';
const dir=process.env.MIMIC_BUNDLES || '/app/data';
function verified(name,digest){
  const bytes=fs.readFileSync(path.join(dir,name));
  if(createHash('sha256').update(bytes).digest('hex')!==digest) throw Error('Invalid task bundle');
  return bytes;
}
const catalog=JSON.parse(verified(process.env.MIMIC_CATALOG_FILE || 'catalog.json',process.env.CATALOG_SHA256));
export function checkpointIdentity(id) {
  if (!Object.hasOwn(catalog, id)) throw Error('Unknown task');
  const {manifest, digest} = catalog[id];
  return {prompt_sha256: manifest.prompt_hash, bundle_digest: digest};
}
export function loadSpecTask(id){
  if(!Object.hasOwn(catalog,id)) throw Error('Unknown MIMIC task');
  const m=catalog[id].manifest;
  return {task_id:id,role:m.role,family:m.family,visibility:m.visibility_mode,patient_mrns:m.mrns,
    target_accessions:m.target_accessions, prompt:m.prompt,benchmark_runnable:m.compiler_version==="v4.3-scoped" && !m.missing_dicoms?.length && createHash("sha256").update(m.prompt).digest("hex")===m.prompt_hash && Object.keys(m.anchors||{}).length===m.patient_ids.length,ct_refs:[]};
}
export const loadSpecTasks=()=>Object.keys(catalog).sort().map(loadSpecTask);
export async function compileRealTaskSnapshot(id){
  loadSpecTask(id);
  const {manifest:source,digest}=catalog[id];
  const manifest={...source,bundleDigest:digest};
  // A versioned bundle can coexist with the previous catalog for rollback.
  const file=fs.existsSync(path.join(dir,digest+'.bin')) ? digest+'.bin' : id+'.bin';
  const {db,assets}=JSON.parse(gunzipSync(verified(file,digest)));
  const outDir=fs.mkdtempSync(path.join(os.tmpdir(),'mimic-'));
  const dbFile=path.join(outDir,'snapshot.sqlite'),mediaDir=path.join(outDir,'media');
  try{
    fs.mkdirSync(mediaDir);
    fs.writeFileSync(dbFile,Buffer.from(db,'base64'));
    fs.writeFileSync(path.join(outDir,'snapshot_manifest.json'),JSON.stringify(manifest));
    for(const [file,bytes] of Object.entries(assets)){
      if(!/^(?:[0-9]+(?:\.[0-9]+)*\/){2}[0-9]+(?:\.[0-9]+)*\.dcm$/.test(file)) throw Error('Invalid media path');
      const target=path.join(mediaDir,file);
      fs.mkdirSync(path.dirname(target),{recursive:true});
      fs.writeFileSync(target,Buffer.from(bytes,'base64'));
    }
    return {outDir,dbFile,mediaDir,manifest};
  }catch(e){fs.rmSync(outDir,{recursive:true,force:true});throw e}
}
