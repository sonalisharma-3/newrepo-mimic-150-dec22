import { checkpointIdentity } from '../scripts/real-task-compiler.mjs';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {runs,snapshotDelta} from './scored.mjs';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { loadAll150Tasks, launchIsolatedPair } from '../scripts/task-orchestrator.mjs';

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const STAGING_DIR = path.join(REPO_ROOT, 'staging');
const MAX_PAIRS = Number(process.env.STAGING_MAX_PAIRS) || 8; // agent runs open at the same time
const COOKIE_NAME = '__session'; // Required by Firebase Hosting (only cookie forwarded to Cloud Run)

function safeEq(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

function parseCookies(hdr) {
  const out = {};
  if (!hdr) return out;
  for (const part of String(hdr).split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks);
}

function sendJson(res, status, obj, extra = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'private, no-store', ...extra });
  res.end(JSON.stringify(obj));
}

export function createStagingServer({ password = null, unlockKey = null, secret = null } = {}) {
  const pass = password || process.env.STAGING_PASSWORD || randomBytes(12).toString('base64url');
  const uKey = unlockKey || pass;
  const signSecret = secret || process.env.SESSION_SECRET || randomBytes(32).toString('hex');
  const secureCookie = process.env.COOKIE_INSECURE !== 'true' && Boolean(process.env.K_SERVICE || process.env.CLOUD_RUN);

  const tasks = loadAll150Tasks();
  const tasksById = new Map(tasks.map((t) => [t.task_id, t]));
  const scored=runs(), valid=new Map(), inflight=new Map();
  const pairs=new Map(), busy=new Set();
  async function drop(id){
    const pair=pairs.get(id);
    pairs.delete(id);
    if(pair) await pair.close();
  }
  const cleanup=setInterval(()=>{
    scored.cleanup();
    for(const [sid,expires] of valid)if(expires<Date.now())valid.delete(sid);
    // A chart nobody has used for 25 minutes is let go, also a scored run's: runs are capped at 20 minutes, so its
    // agent was stopped without finishing, and it must not keep the slot for hours and turn every new run away.
    for(const [id,pair] of pairs) if(Date.now()-pair.touched>1500000 && !busy.has(id)){ scored.sessions.delete(id); drop(id).catch(console.error); }
  },60000);
  cleanup.unref();

  // A scored run's request log: every tool call and every browser data request or change, with real time.
  // Static files (scripts, styles, images, DICOM pixels) are left out.
  function logRequest(log, req, body, status, raw) {
    const u = req.url.split('?')[0];
    if (req.method === 'GET' && /\.(m?js|css|png|jpe?g|svg|ico|woff2?|map|html)$|^\/(vendor|shared|icons)\/|\/frames?\/|\/rendered$/.test(u)) return;
    if (log.length >= 200000) { log.dropped = (log.dropped || 0) + 1; return; }
    const e = { at: new Date().toISOString(), via: req.via || 'browser', method: req.method, path: req.url.slice(0, 500), status };
    if (body && body.length) {
      let j = null; try { j = JSON.parse(body.toString('utf8')); } catch {}
      if (req.via === 'mcp' && j) {
        for (const m of [].concat(j)) { e.rpc = m.method; if (m.method === 'tools/call') { e.tool = m.params?.name; e.args = m.params?.arguments; } }
        if (e.tool) { try { const r = JSON.parse(raw.toString('utf8').replace(/^[\s\S]*?data: /, '')); e.isError = Boolean(r.result?.isError || r.error); } catch {} }
      } else if (body.length > 262144) { e.body = body.toString('utf8').slice(0, 262144); e.truncated = true; e.bytes = body.length; }
      else e.body = j ?? body.toString('utf8');
    }
    log.push(e);
  }

  // Opens the task's GHR and AHR chart copies for one session and checks the two arms differ as intended.
  async function openPair(sid, task, assignment) {
    await drop(sid);
    const pair = await launchIsolatedPair(task, { preview: !assignment });
    try {
      const ghrMcp = await fetch(`${pair.ghr.baseUrl}/agent-native/mcp`, {
        method: 'POST',
        headers: { 'x-experiment-token': pair.ghr.rec.token, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      const ahrInfo = await (await fetch(`${pair.ahr.baseUrl}/agent-native/info`, {
        headers: { 'x-experiment-token': pair.ahr.rec.token },
      })).json();
      if (ghrMcp.status !== 403 || ahrInfo.toolCount !== 78 ||
          ahrInfo.catalogHash !== '66521ab16a1c69d91217ed7557d109d647de3e48aab7d7d88f897df8bfe9f6d3' ||
          pair.ghr.rec.dbFile === pair.ahr.rec.dbFile) {
        throw Error(`Mode validation failed (tools ${ahrInfo.toolCount}, catalog ${ahrInfo.catalogHash})`);
      }
      pair.touched = Date.now();
      if (assignment) assignment.started = true;
      pairs.set(sid, pair);
      return { pair, ghrMcp, ahrInfo };
    } catch (err) {
      await pair.close();
      throw err;
    }
  }

  function signSession(obj) {
    const payload = Buffer.from(JSON.stringify({ ...obj, iat: Date.now() })).toString('base64url');
    const sig = createHmac('sha256', signSecret).update(payload).digest('base64url');
    return `${payload}.${sig}`;
  }

  function openSession() {
    const sid=randomBytes(24).toString('hex');
    valid.set(sid,Date.now()+14400000);
    return { 'Set-Cookie': cookieHeader({ role: 'reviewer', sid, arm: 'ghr', mode: 'review' }) };
  }

  function readSession(req) {
    const tok = parseCookies(req.headers.cookie)[COOKIE_NAME];
    if (!tok) return null;
    const parts = tok.split('.');
    if (parts.length !== 2) return null;
    const expected = createHmac('sha256', signSecret).update(parts[0]).digest('base64url');
    if (!safeEq(parts[1], expected)) return null;
    try { const x=JSON.parse(Buffer.from(parts[0],'base64url'));return valid.has(x.sid) && Date.now()-x.iat<14400000 ? x:null; } catch { return null; }
  }

  function cookieHeader(sessionObj) {
    const val = signSession(sessionObj);
    return `${COOKIE_NAME}=${encodeURIComponent(val)}; HttpOnly; SameSite=Lax; Path=/${secureCookie ? '; Secure' : ''}; Max-Age=14400`;
  }

  async function proxyToActiveArm(activePair, arm, req, res, log) {
    if (!activePair) {
      res.writeHead(302, { Location: '/' });
      return res.end();
    }
    const inst = arm === 'ahr' ? activePair.ahr : activePair.ghr;
    if(req.headers['sec-fetch-dest']==='iframe' && req.url.startsWith('/index.html')) return sendJson(res,409,{error:'Open desktop in a new tab'});
    const targetUrl = `${inst.baseUrl}${req.url}`;
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (['connection','transfer-encoding','keep-alive','upgrade','te','trailer','host', 'cookie', 'authorization', 'x-experiment-token', 'x-staging-password', 'x-staging-arm', 'content-length', 'accept-encoding'].includes(k.toLowerCase())) continue;
      headers[k] = v;
    }
    headers['x-experiment-token'] = inst.rec.token;
    const bodyBuf = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) ? await readBody(req) : undefined;
    const upstream = await fetch(targetUrl, {
      method: req.method,
      headers,
      body: bodyBuf && bodyBuf.length ? bodyBuf : undefined,
      redirect: 'manual',
    });
    const outHeaders = {};
    for (const [k, v] of upstream.headers.entries()) {
      if (['content-encoding', 'transfer-encoding', 'content-length', 'connection', 'x-frame-options'].includes(k.toLowerCase())) continue;
      outHeaders[k] = v;
    }
    const raw = Buffer.from(await upstream.arrayBuffer());
    if (log) logRequest(log, req, bodyBuf, upstream.status, raw);
    outHeaders['cache-control']='private, no-store';
    outHeaders['content-length'] = String(raw.length);
    res.writeHead(upstream.status, outHeaders);
    return res.end(raw);
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      // Public addresses: / (tasks or the open task), /go?t= (run link), /tools/<key> (a run's MCP tools).
      // The /staging/... paths remain as the internal API behind them.
      const p0 = url.pathname;
      const p = p0 === '/go' ? '/staging/go' : p0.startsWith('/tools/') ? '/staging' + p0 : p0;
      if(req.method!=='GET' && req.headers['sec-fetch-site']==='cross-site') return sendJson(res,403,{error:'Cross-site request'});
      if(p.startsWith('/unlock/')) return sendJson(res,404,{error:'Use sign in'});

      if (p === '/healthz' || p === '/staging/health') {
        return sendJson(res, 200, {ok:true});
      }

      if(p==='/staging/scored/start' && req.method==='POST'){
        const {password,task,arm,prompt_sha256,bundle_digest}=JSON.parse((await readBody(req)).toString());
        // No password: the site is open. The ticket still fixes the task and arm for an agent run.
        if(!tasksById.get(task)?.benchmark_runnable||!['ghr','ahr'].includes(arm))return sendJson(res,400,{error:'Invalid assignment'});
        const expected = checkpointIdentity(task);
        if (expected.prompt_sha256 !== prompt_sha256 || expected.bundle_digest !== bundle_digest) {
          return sendJson(res,409,{error:'Checkpoint mismatch. Sync the evaluator and website before starting.'});
        }
        return sendJson(res,200,scored.issue(task,arm));
      }
      if(p==='/staging/scored/finish' && req.method==='POST'){
        const {control}=JSON.parse((await readBody(req)).toString());
        const run=scored.controls.get(control);
        if(typeof control!=='string' || !control)return sendJson(res,403,{error:'Controller required'});
        if(!run || run.expires<Date.now())return sendJson(res,410,{error:'Run interrupted or expired'});
        if(run.result)return sendJson(res,200,run.result);
        const sid=run.sid, pair=pairs.get(sid);
        if(run.started && !pair && !busy.has(sid))return sendJson(res,410,{error:'Run interrupted'});
        if(!pair || busy.has(sid) || inflight.get(sid) || pair.task.task_id!==run.task)
          return sendJson(res,409,{error:'Run missing or busy'});
        valid.delete(sid);
        run.result={...snapshotDelta(pair,run.arm),requests:run.log||[],requests_dropped:run.log?.dropped||0};
        run.expires=Date.now()+900000;
        await drop(sid);
        return sendJson(res,200,run.result);
      }
      if (p === '/staging/login' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        const sid=randomBytes(24).toString('hex');
        const run=scored.consume(body.password,sid);
        if(run){
          run.browser=true;
          valid.set(sid,run.expires);
          return sendJson(res,200,{ok:true},{'Set-Cookie':cookieHeader({role:'agent',sid,arm:run.arm,mode:run.arm})});
        }
        if (!safeEq(body.password, pass) && !safeEq(body.password, uKey)) {
          return sendJson(res, 401, { error: 'Invalid password' });
        }
        const mode=body.mode ?? 'ghr';
        if(!['ghr','ahr','review'].includes(mode))return sendJson(res,400,{error:'Unknown mode'});
        const arm=mode==='ahr'?'ahr':'ghr';
        valid.set(sid,Date.now()+14400000);
        return sendJson(res, 200, { ok: true }, { 'Set-Cookie': cookieHeader({ role: 'reviewer', sid, arm, mode }) });
      }

      if (p === '/staging/logout' && req.method === 'POST') {
        const sid=readSession(req)?.sid;
        valid.delete(sid);
        if(!scored.sessions.has(sid))await drop(sid);
        return sendJson(res, 200, { ok: true }, {
          'Set-Cookie': `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/${secureCookie ? '; Secure' : ''}; Max-Age=0`,
        });
      }

      // Keep the dashboard at the site root even during a preview.
      // One-click agent link from controller.py start: takes the run's ticket, opens its task.
      if (p === '/staging/go' && req.method === 'GET') {
        const t=url.searchParams.get('t')||'';
        let run=scored.consume(t,randomBytes(24).toString('hex'));
        // The run may already be open through its tools address: join that same run once.
        // Never after the run is finished or its chart is gone.
        if(!run){ const r=[...scored.sessions.values()].find((x)=>x.ticket===t && !x.browser && x.expires>Date.now() && !x.result && pairs.has(x.sid)); if(r) run=r; }
        if(run) run.browser=true;
        // The same browser opening its own run link again (a reload while the page was slow): take it back into its run.
        // Only with that run's own session cookie, and only while the run is open; any other browser is still refused.
        if(!run){ const own=readSession(req); const r=own && [...scored.sessions.values()].find((x)=>x.ticket===t && x.sid===own.sid && x.expires>Date.now() && !x.result);
          if(r){ res.writeHead(302,{Location:'/','Cache-Control':'no-store'}); return res.end(); } }
        const sid=run?.sid;
        if(!run){ res.writeHead(410,{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store'}); return res.end('This run link was already used or has expired. Start a new run.'); }
        valid.set(sid,run.expires);
        res.writeHead(302,{Location:'/','Cache-Control':'no-store','Set-Cookie':cookieHeader({role:'agent',sid,arm:run.arm,mode:run.arm})});
        return res.end();
      }
      // An AHR run's own MCP server (from controller.py start): any MCP client, no sign-in. Shares the run with its browser link.
      const toolsMatch = p.match(/^\/staging\/tools\/([A-Za-z0-9_-]{20,})$/);
      if (toolsMatch) {
        const run = scored.tools.get(toolsMatch[1]);
        if (!run || run.expires < Date.now() || run.result) return sendJson(res, 410, { error: 'This run has ended or expired. Start a new run.' });
        if (!run.sid) { const sid = randomBytes(24).toString('hex'); if (!scored.consume(run.ticket, sid)) return sendJson(res, 410, { error: 'Run expired' }); valid.set(sid, run.expires); }
        const sid = run.sid;
        let pair = pairs.get(sid);
        if (!pair) {
          if (run.started) return sendJson(res, 410, { error: 'Run interrupted' });
          if (busy.has(sid) || pairs.size + busy.size >= MAX_PAIRS) return sendJson(res, 409, { error: 'Busy. Retry shortly.' });
          busy.add(sid);
          try { pair = (await openPair(sid, tasksById.get(run.task), run)).pair; } finally { busy.delete(sid); }
        }
        pair.touched = Date.now();
        req.url = '/agent-native/mcp' + url.search; req.via = 'mcp';
        inflight.set(sid, (inflight.get(sid) || 0) + 1);
        try { return await proxyToActiveArm(pair, 'ahr', req, res, (run.log ||= [])); }
        finally { const n = inflight.get(sid) - 1; if (n) inflight.set(sid, n); else inflight.delete(sid); }
      }
      // The task list. No sign-in: a visitor without a session gets a reviewer session.
      // It lives at the site root; an open task's workstation is /index.html.
      const wantList = p === '/' || p === '/staging' || p === '/staging/';
      if (wantList) {
        const open = readSession(req) ? {} : openSession();
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-store', ...open });
        return res.end(fs.readFileSync(path.join(STAGING_DIR, 'app.html'), 'utf8'));
      }

      // Authenticate everything else via __session cookie or header
      const session = readSession(req);
      if (!session) {
        if (p.startsWith('/staging/api/')) return sendJson(res, 401, { error: 'Session expired. Reload the page.' });
        res.writeHead(302, { Location: '/', ...openSession() });
        return res.end();
      }

      // Only the task compiler may read mounted data. Never proxy evaluator paths.
      if (/^\/(?:data|private|evaluator|bundles|worksheets|reviews|keys|legacy)(?:\/|$)|\/(?:answers|catalog|bindings|evaluator-only|tasks|heldout_keys[^/]*)\.json$|\.(?:bin|sqlite|enc|key)$/i.test(p)) {
        return sendJson(res,404,{error:'Not found'});
      }
      const assignment=scored.sessions.get(session.sid);
      if(session.role==='agent' && !assignment)return sendJson(res,401,{error:'Expired'});
      const visible=assignment?[tasksById.get(assignment.task)]:tasks;
      let activePair=pairs.get(session.sid);
      if(activePair) activePair.touched=Date.now();
      if (p === '/staging/api/me' && req.method === 'GET') {
        return sendJson(res, 200, {
          authenticated: true,
          totalTasks: visible.length,
          assigned: Boolean(assignment),
          activeTaskId: activePair?.task?.task_id || null,
          mode: session.mode,
          activeArm: session.arm || 'ghr',
        });
      }

      if (p === '/staging/api/tasks' && req.method === 'GET') {
        return sendJson(res, 200, { total: visible.length, tasks:visible });
      }

      // Switch active reviewer preview arm (GHR vs AHR) via signed __session cookie
      if (p === '/staging/api/arm' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        if(session.mode!=='review')return sendJson(res,403,{error:'Fixed session mode'});
        const arm=body.arm;
        if(!['ghr','ahr'].includes(arm))return sendJson(res,400,{error:'Unknown mode'});
        return sendJson(res, 200, { ok: true, arm }, { 'Set-Cookie': cookieHeader({ role: 'reviewer', sid:session.sid, mode:session.mode, arm }) });
      }

      const launchMatch = p.match(/^\/staging\/api\/tasks\/([^/]+)\/launch$/);
      if (launchMatch && req.method === 'POST') {
        const tid = decodeURIComponent(launchMatch[1]);
        if(assignment && (tid!==assignment.task || assignment.started))return sendJson(res,403,{error:'Fixed assignment'});
        const task = tasksById.get(tid);
        if (!task) return sendJson(res, 404, { error: `Unknown task ${tid}` });
        if(busy.has(session.sid) || (!activePair && pairs.size+busy.size>=MAX_PAIRS)) return sendJson(res,409,{error:'A preview is busy. Please retry shortly.'});
        busy.add(session.sid);
        try{
          const {pair,ghrMcp,ahrInfo}=await openPair(session.sid,task,assignment);
          activePair=pair;
          const defaultApp = ['A3-REPORT-TRIAGE', 'C1-CXR-CHANGE', 'C2-CXR-LEDGER', 'C3-CTA-REPORT', 'M4-NODULE-REPORT', 'M5-TEMPORAL', 'M7-PE-REPORT'].includes(task.family)
            ? '/pacs/'
            : '/ehr/';
          return sendJson(res, 200, {
            task,
            default_app: defaultApp,
            active_arm: session.arm || 'ghr',
            verification: {
              ghr_mcp_status: ghrMcp.status,
              ahr_mcp_tool_count: ahrInfo.toolCount,
              ahr_mcp_catalog_hash: ahrInfo.catalogHash,
              ghr_run_id: pair.ghr.rec.runId,
              ahr_run_id: pair.ahr.rec.runId,
              distinct_databases: pair.ghr.rec.dbFile !== pair.ahr.rec.dbFile,
            },
          });
        }finally{busy.delete(session.sid)}
      }

      if (p === '/staging/api/teardown' && req.method === 'POST') {
        if(assignment)return sendJson(res,403,{error:'Fixed assignment'});
        await drop(session.sid);
        return sendJson(res, 200, { ok: true });
      }

      // All clinical app routes (/ehr/, /pacs/, /fhir/, /api/, /dicom-web/, /agent-native/, /shared/, /vendor/, etc.)
      // proxy natively to the active isolated GHR or AHR instance on the SAME origin!
      if(assignment && p==='/experiment/role')return sendJson(res,403,{error:'Fixed assignment'});
      const sid=session.sid;
      // A live update stream (the insurer's replies) stays open for as long as the screen is open: it is not a pending
      // change, so it does not hold up finishing the run.
      if(p==='/api/ins/events')return await proxyToActiveArm(activePair,session.arm || 'ghr', req, res, null);
      inflight.set(sid,(inflight.get(sid)||0)+1);
      try{return await proxyToActiveArm(activePair,session.arm || 'ghr', req, res, assignment ? (assignment.log ||= []) : null);}
      finally{const n=inflight.get(sid)-1;if(n)inflight.set(sid,n);else inflight.delete(sid)}
    } catch (err) {
      console.error('[staging]', err);
      return sendJson(res, 500, { error:'Task unavailable. Try again or select another task.' });
    }
  });

  const origClose = server.close.bind(server);
  server.closeAll = async () => {
    clearInterval(cleanup); await Promise.all([...pairs.keys()].map(drop));
    await new Promise((r) => origClose(r));
  };
  server.stagingPassword = pass;
  server.unlockKey = uKey;
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  const port = Number(process.env.PORT || process.env.STAGING_PORT || 4200);
  const host = process.env.HOST || (process.env.PORT ? '0.0.0.0' : '127.0.0.1');
  const srv = createStagingServer();
  srv.listen(port, host, () => {
    console.log(`AHR/GHR v4 Staging & Clinical Platform listening on http://${host}:${port}/staging`);
  });
  process.on('SIGINT', async () => { await srv.closeAll(); process.exit(0); });
  process.on('SIGTERM', async () => { await srv.closeAll(); process.exit(0); });
}
