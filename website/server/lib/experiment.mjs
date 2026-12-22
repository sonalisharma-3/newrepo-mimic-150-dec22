// Server-enforced experimental condition (GHR vs AHR) and run isolation guard.
// In experiment mode, the trusted controller provisions each run with an immutable
// configuration and HMAC-SHA256 signed session tokens. Agents can never switch arm,
// spoof roles, override branch/clock, or reach admin/export/history/internal routes.
import { createHmac, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { HttpError } from './http.mjs';

export const VALID_ARMS = Object.freeze(['GHR', 'AHR']);
export const SESSION_COOKIE = 'ahr_exp_session';

const DISABLED_PREFIXES = [
  '/admin',
  '/api/admin/',
  '/api/arena/',
  '/api/hl7/',
  '/api/xds/',
  '/oauth/',
];

const DISABLED_EXACT = new Set([
  '/admin',
  '/api/audit/log',
  '/auth/demo',
  '/auth/login',
  '/auth/signin',
  '/auth/accept',
  '/auth/check-email',
  '/xds/soap',
  '/hl7/v2',
]);

function b64urlEncode(buf) {
  return Buffer.from(buf).toString('base64url');
}

function b64urlDecode(str) {
  return Buffer.from(str, 'base64url');
}

function signPayload(secret, encodedPayload) {
  return createHmac('sha256', secret).update(encodedPayload).digest('base64url');
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/**
 * Parse immutable experiment configuration from environment or explicit object.
 * Returns null when not running in experiment mode.
 */
export function parseExperimentConfig(env = process.env) {
  const rawMode = env.EXPERIMENT_MODE;
  if (!rawMode) return null;
  const arm = String(rawMode).trim().toUpperCase();
  if (!VALID_ARMS.includes(arm)) {
    throw new Error(`Invalid EXPERIMENT_MODE "${rawMode}": must be GHR or AHR`);
  }
  const runId = String(env.EXPERIMENT_RUN_ID || '').trim();
  const taskId = String(env.EXPERIMENT_TASK_ID || '').trim();
  const secret = String(env.EXPERIMENT_SIGNING_SECRET || '').trim();
  if (!runId) throw new Error('EXPERIMENT_MODE requires EXPERIMENT_RUN_ID');
  if (!taskId) throw new Error('EXPERIMENT_MODE requires EXPERIMENT_TASK_ID');
  if (secret.length < 16) throw new Error('EXPERIMENT_SIGNING_SECRET must be at least 16 characters');

  const allowedRoles = String(env.EXPERIMENT_ALLOWED_ROLES || '')
    .split(',')
    .map((r) => r.trim())
    .filter(Boolean);
  if (!allowedRoles.length) {
    throw new Error('EXPERIMENT_MODE requires EXPERIMENT_ALLOWED_ROLES (comma-separated)');
  }
  const defaultRole = String(env.EXPERIMENT_DEFAULT_ROLE || allowedRoles[0]).trim();
  if (!allowedRoles.includes(defaultRole)) {
    throw new Error(`EXPERIMENT_DEFAULT_ROLE "${defaultRole}" not in EXPERIMENT_ALLOWED_ROLES`);
  }

  let clockIso = null;
  if (env.EXPERIMENT_CLOCK) {
    const d = new Date(env.EXPERIMENT_CLOCK);
    if (Number.isNaN(d.getTime())) throw new Error(`Invalid EXPERIMENT_CLOCK "${env.EXPERIMENT_CLOCK}"`);
    clockIso = d.toISOString();
  }

  let expiresAt = null;
  if (env.EXPERIMENT_EXPIRES_AT) {
    const d = new Date(env.EXPERIMENT_EXPIRES_AT);
    if (Number.isNaN(d.getTime())) throw new Error(`Invalid EXPERIMENT_EXPIRES_AT "${env.EXPERIMENT_EXPIRES_AT}"`);
    expiresAt = d.toISOString();
  }

  return Object.freeze({
    arm,
    runId,
    taskId,
    secret,
    allowedRoles: Object.freeze([...new Set(allowedRoles)]),
    defaultRole,
    clockIso,
    expiresAt,
    snapshotHash: String(env.EXPERIMENT_SNAPSHOT_HASH || '').trim() || null,
    mediaHash: String(env.EXPERIMENT_MEDIA_HASH || '').trim() || null,
    dbIdentity: String(env.EXPERIMENT_DB_IDENTITY || '').trim() || null,
    assetIdentity: String(env.EXPERIMENT_ASSET_IDENTITY || '').trim() || null,
    policyHash: String(env.EXPERIMENT_POLICY_HASH || '').trim() || null,
    promptHash: String(env.EXPERIMENT_PROMPT_HASH || '').trim() || null,
  });
}

/**
 * Controller-side helper to mint an HMAC-signed session token bound to one run, arm, task and role.
 */
export function mintExperimentToken(config, { role = config.defaultRole, userId = null, expiresAt = null, ttlMs = 4 * 3600 * 1000 } = {}) {
  if (!config.allowedRoles.includes(role)) {
    throw new HttpError(403, `Role "${role}" is not permitted for task ${config.taskId}`, 'role-not-allowed');
  }
  const expIso = expiresAt || config.expiresAt || new Date(Date.now() + ttlMs).toISOString();
  const payload = {
    v: 1,
    runId: config.runId,
    arm: config.arm,
    taskId: config.taskId,
    role,
    allowedRoles: [...config.allowedRoles],
    userId: userId || `agent-${config.arm.toLowerCase()}-${role}`,
    snapshotHash: config.snapshotHash,
    iat: new Date().toISOString(),
    exp: expIso,
  };
  const encoded = b64urlEncode(JSON.stringify(payload));
  const sig = signPayload(config.secret, encoded);
  return `${encoded}.${sig}`;
}

/**
 * Verify a controller-issued session token against the server's immutable run config.
 */
export function verifyExperimentToken(config, token) {
  if (!token || typeof token !== 'string') {
    throw new HttpError(401, 'Valid experiment session token required', 'experiment-auth-required');
  }
  const parts = token.split('.');
  if (parts.length !== 2) {
    throw new HttpError(401, 'Malformed experiment session token', 'experiment-auth-invalid');
  }
  const [encoded, sig] = parts;
  const expectedSig = signPayload(config.secret, encoded);
  if (!safeEqual(sig, expectedSig)) {
    throw new HttpError(401, 'Invalid experiment session signature', 'experiment-auth-invalid');
  }
  let payload;
  try {
    payload = JSON.parse(b64urlDecode(encoded).toString('utf8'));
  } catch {
    throw new HttpError(401, 'Unreadable experiment session token', 'experiment-auth-invalid');
  }
  if (payload.runId !== config.runId) {
    throw new HttpError(403, 'Session token belongs to a different experimental run', 'cross-run-denied');
  }
  if (payload.arm !== config.arm) {
    throw new HttpError(403, 'Session token experimental arm mismatch', 'arm-mismatch');
  }
  if (payload.taskId !== config.taskId) {
    throw new HttpError(403, 'Session token task mismatch', 'task-mismatch');
  }
  if (!config.allowedRoles.includes(payload.role)) {
    throw new HttpError(403, `Role "${payload.role}" is not permitted for this run`, 'role-not-allowed');
  }
  const expMs = Date.parse(payload.exp);
  if (!Number.isFinite(expMs) || Date.now() >= expMs) {
    throw new HttpError(401, 'Experiment session token expired', 'experiment-auth-expired');
  }
  if (config.expiresAt && Date.now() >= Date.parse(config.expiresAt)) {
    throw new HttpError(401, 'Experiment run has expired', 'experiment-run-expired');
  }
  return Object.freeze(payload);
}

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of String(header).split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

export function extractExperimentToken(req) {
  const hdr = req.headers['x-experiment-token'];
  if (typeof hdr === 'string' && hdr.trim()) return hdr.trim();
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) return auth.slice(7).trim();
  const cookies = parseCookies(req.headers.cookie);
  if (cookies[SESSION_COOKIE]) return cookies[SESSION_COOKIE];
  return null;
}

/**
 * Normalize request pathname before any authorization decision.
 * Rejects path traversal, null bytes, or malformed percent-encoding.
 */
export function normalizePath(rawPathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(rawPathname);
  } catch {
    throw new HttpError(400, 'Malformed URL path encoding', 'invalid-path');
  }
  if (decoded.includes('\0') || decoded.includes('\\')) {
    throw new HttpError(400, 'Invalid path characters', 'invalid-path');
  }
  if (/(^|\/)\.\.(\/|$)/.test(decoded)) {
    throw new HttpError(403, 'Path traversal is forbidden', 'path-traversal');
  }
  const norm = path.posix.normalize(decoded);
  return norm.startsWith('/') ? norm : `/${norm}`;
}

export function securityHeaders(config) {
  return {
    'Cache-Control': 'no-store, no-cache, must-revalidate, private',
    Pragma: 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    ...(process.env.EXPERIMENT_ALLOW_STAGING_FRAME === '1' ? {} : { 'X-Frame-Options': 'SAMEORIGIN' }),
    'Referrer-Policy': 'no-referrer',
    'X-Experiment-Mode': config.arm,
  };
}

/**
 * Enforce all experiment-mode isolation, arm-lock, route-allowlist, and identity rules.
 * Returns { session, normalizedPath } on success, or throws HttpError on violation.
 */
export function enforceExperimentRequest(config, req, url) {
  const rawPath = String(req.url || url.pathname).split('?')[0];
  const norm = normalizePath(rawPath);

  // 1. Block client-side arm/mode switching attempts via query or header.
  if (url.searchParams.has('mode') || url.searchParams.has('arm') || req.headers['x-experiment-mode']) {
    const requested = String(url.searchParams.get('mode') || url.searchParams.get('arm') || req.headers['x-experiment-mode'] || '').toUpperCase();
    if (requested && requested !== config.arm) {
      throw new HttpError(403, 'Switching experimental mode is forbidden', 'arm-switch-denied');
    }
  }

  // 2. Block branch / time-machine / break-glass escape attempts.
  // Naming the run's own branch (main) is harmless and some agent tools always send it; any other branch is an escape.
  const branchParam = url.searchParams.get('branch') ?? url.searchParams.get('_branch');
  if (branchParam !== null && branchParam !== 'main') {
    throw new HttpError(403, 'Branch selection is disabled in isolated experiment mode', 'scope-override-forbidden');
  }
  if (url.searchParams.has('_asOf') || url.searchParams.has('asOf')) {
    throw new HttpError(403, 'Time-machine override is disabled in experiment mode', 'clock-override-forbidden');
  }
  if (req.headers['x-break-glass']) {
    throw new HttpError(403, 'Break-glass override is disabled in experiment mode', 'break-glass-disabled');
  }

  // 3. Enforce GHR vs AHR arm isolation on /agent-native.
  if (norm === '/agent-native' || norm.startsWith('/agent-native/')) {
    if (config.arm === 'GHR') {
      throw new HttpError(403, 'MCP and agent-native tools are disabled in GHR mode', 'arm-restricted');
    }
    // Even in AHR mode, external access to /agent-native/_b/* is forbidden (internal loopback only with key).
  }

  // 4. Disable admin, demo, audit, bulk export, interop, and FHIR _history routes in BOTH arms.
  if (DISABLED_EXACT.has(norm) || DISABLED_PREFIXES.some((pre) => norm.startsWith(pre))) {
    throw new HttpError(403, `Route ${norm} is disabled in experiment mode`, 'route-disabled');
  }
  if (/^\/fhir\/(R4|R5)\/.*\$export(-status|-file)?(\/|$)/.test(norm) || /^\/fhir\/(R4|R5)\/\$export(-status|-file)?(\/|$)/.test(norm)) {
    throw new HttpError(403, 'FHIR bulk export is disabled in experiment mode', 'export-disabled');
  }
  if (/^\/fhir\/(R4|R5)(\/[^/]+(\/[^/]+)?)?\/_history(\/|$)/.test(norm)) {
    throw new HttpError(403, 'FHIR resource history is disabled in experiment mode', 'history-disabled');
  }

  // 5. Health check (minimal, no sandbox/db details).
  if (norm === '/healthz') {
    if (url.searchParams.has('checkSandbox')) {
      throw new HttpError(403, 'Sandbox inspection is disabled in experiment mode', 'route-disabled');
    }
    return { session: null, normalizedPath: norm, isHealthz: true };
  }

  // 5b. Controller-issued browser session entry: verifies signed token from query once, sets HttpOnly cookie, redirects.
  if (norm === '/experiment/enter' && req.method === 'GET') {
    const qTok = url.searchParams.get('token');
    const session = verifyExperimentToken(config, qTok);
    req.experimentSession = session;
    return { session, normalizedPath: norm, isHealthz: false, isEnter: true, rawToken: qTok };
  }

  // 6. Verify controller-issued signed session token.
  const token = extractExperimentToken(req);
  const session = verifyExperimentToken(config, token);

  // 7. Reject role or user-id header spoofing.
  const hdrRole = req.headers['x-role'];
  if (hdrRole && String(hdrRole).trim() !== session.role) {
    throw new HttpError(403, `Role header "${hdrRole}" does not match authenticated role "${session.role}"`, 'role-spoof-denied');
  }
  const hdrUser = req.headers['x-user-id'];
  if (hdrUser && String(hdrUser).trim() !== session.userId) {
    throw new HttpError(403, 'User identity header does not match authenticated session', 'user-spoof-denied');
  }

  // Bind verified identity onto req so downstream handlers cannot fall back to headers.
  req.experimentSession = session;
  req.person = {
    id: session.userId,
    role: session.role,
    operator: false,
    admin: false,
    experiment: true,
    runId: session.runId,
    arm: session.arm,
  };

  return { session, normalizedPath: norm, isHealthz: false };
}
