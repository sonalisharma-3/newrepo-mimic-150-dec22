// Agent-Native Hospital Layer entry point mounted at /agent-native/*
// Exposes:
//   - /agent-native/mcp          (Streamable HTTP MCP server, JSON-RPC 2.0)
//   - /agent-native/info         (JSON + HTML discoverability catalog)
//   - /agent-native/render/pacs/:studyId
//   - /agent-native/render/ecg/:obsId
//   - /agent-native/render/pathology/:studyId
import { HttpError, readJson } from '../../lib/http.mjs';
import { isEcgObservation } from '../../lib/ecg.mjs';
import { isSlideStudy, slideSummary, slideIndex } from '../../lib/slides.mjs';
import { accessionOf, extensionOf } from '../../lib/dicom.mjs';
import { buildAgentContext, SERVER_INFO, PROTOCOL_VERSION, escapeXml } from './utils.mjs';
import { createToolRegistry } from './registry.mjs';
import { createMcpHandler } from './mcp.mjs';
import { renderEcgStripSvg, renderPacsCompositeSvg, renderPathologyOverviewSvg } from './render.mjs';

import { registerPatientTools } from './tools/patient.mjs';
import { registerTimelineTools } from './tools/timeline.mjs';
import { registerLabTools } from './tools/labs.mjs';
import { registerMedTools } from './tools/meds.mjs';
import { registerPacsTools } from './tools/pacs.mjs';
import { registerEcgTools } from './tools/ecg.mjs';
import { registerPathologyTools } from './tools/pathology.mjs';
import { registerDocTools } from './tools/docs.mjs';
import { registerTerminologyTools } from './tools/terminology.mjs';
import { registerPayerTools } from './tools/payer.mjs';
import { registerOpsAndAgentTools } from './tools/ops-agent.mjs';

function renderInfoHtml(summary, branch) {
  const sections = summary.namespaces.map((ns) => {
    const rows = summary.byNamespace[ns].map((t) => `
      <tr>
        <td><code>${escapeXml(t.name)}</code></td>
        <td>${t.readOnly ? '<span class="badge ro">READ</span>' : '<span class="badge rw">SAFE WRITE</span>'}</td>
        <td>${escapeXml(t.description)}</td>
        <td><code>${escapeXml((t.frictionsSolved || []).join(', '))}</code></td>
      </tr>`).join('');
    return `<h2>${escapeXml(ns)} (${summary.byNamespace[ns].length})</h2><table><thead><tr><th>Tool</th><th>Mode</th><th>Description</th><th>Root Causes</th></tr></thead><tbody>${rows}</tbody></table>`;
  }).join('\n');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<title>${escapeXml(SERVER_INFO.title)}</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; margin: 2rem auto; max-width: 1180px; padding: 0 1.25rem; color: #0f172a; background: #f8fafc; }
  h1 { margin-bottom: 0.25rem; }
  h2 { margin-top: 2rem; text-transform: uppercase; font-size: 0.95rem; letter-spacing: 0.06em; color: #334155; border-bottom: 2px solid #cbd5e1; padding-bottom: 0.25rem; }
  .meta { background: #1e293b; color: #e2e8f0; padding: 1rem 1.25rem; border-radius: 8px; font-family: ui-monospace, monospace; font-size: 0.9rem; margin: 1rem 0 1.5rem; }
  table { width: 100%; border-collapse: collapse; background: #fff; box-shadow: 0 1px 2px rgba(0,0,0,0.05); }
  th, td { text-align: left; padding: 0.6rem 0.75rem; border-bottom: 1px solid #e2e8f0; vertical-align: top; font-size: 0.9rem; }
  th { background: #f1f5f9; font-weight: 600; }
  code { background: #f1f5f9; padding: 0.1rem 0.35rem; border-radius: 4px; font-size: 0.85rem; }
  .badge { display: inline-block; padding: 0.15rem 0.45rem; border-radius: 4px; font-size: 0.75rem; font-weight: 700; }
  .ro { background: #dcfce7; color: #166534; }
  .rw { background: #fef3c7; color: #92400e; }
</style>
</head>
<body>
  <h1>${escapeXml(SERVER_INFO.title)}</h1>
  <div class="meta">
    MCP Endpoint: <strong>/agent-native/mcp?branch=${escapeXml(branch)}</strong> &nbsp;|&nbsp;
    Protocol: <strong>${escapeXml(PROTOCOL_VERSION)}</strong> &nbsp;|&nbsp;
    Tools: <strong>${summary.totalTools}</strong> across <strong>${summary.namespaces.length}</strong> namespaces &nbsp;|&nbsp;
    JSON Catalog: <strong>/agent-native/info?format=json</strong>
  </div>
  ${sections}
</body>
</html>`;
}

export function createAgentNative(deps) {
  const { store } = deps;
  const registry = createToolRegistry();

  registerPatientTools(registry);
  registerTimelineTools(registry);
  registerLabTools(registry);
  registerMedTools(registry);
  registerPacsTools(registry);
  registerEcgTools(registry);
  registerPathologyTools(registry);
  registerDocTools(registry);
  registerTerminologyTools(registry);
  registerPayerTools(registry);
  registerOpsAndAgentTools(registry);

  const handleMcp = createMcpHandler({ registry, deps });

  async function handleRender(url, ctx) {
    const seg = url.pathname.split('/').filter(Boolean).slice(2); // after /agent-native/render
    const [kind, id] = seg;
    const opts = { branch: ctx.branch, asOf: ctx.asOf };

    if (kind === 'ecg' && id) {
      const o = await store.get('Observation', id, opts);
      if (!o || !isEcgObservation(o)) throw new HttpError(404, `ECG Observation/${id} not found`);
      const priorId = url.searchParams.get('prior');
      const prior = priorId ? await store.get('Observation', priorId, opts) : null;
      const svg = renderEcgStripSvg(o, { priorObs: prior && isEcgObservation(prior) ? prior : null });
      return { status: 200, headers: { 'Content-Type': 'image/svg+xml; charset=utf-8' }, body: svg };
    }

    if (kind === 'pacs' && id) {
      const st = await store.get('ImagingStudy', id, opts);
      if (!st) throw new HttpError(404, `ImagingStudy/${id} not found`);
      const obs = await store.query('Observation', { patient: st.subject?.reference || st._patient }, opts);
      const anns = obs
        .filter((o) => o.category?.some((c) => c.coding?.some((k) => k.code === 'image-measurement')) && o.status === 'preliminary' && o.derivedFrom?.some((d) => d.reference === `ImagingStudy/${id}`))
        .map((o) => {
          let geom = {};
          try { geom = JSON.parse(extensionOf(o, 'urn:hospital-desktop:annotation') || '{}'); } catch { /* ignore */ }
          return { studyId: id, kind: o.code?.coding?.[0]?.code, label: geom.label, value: o.valueQuantity?.value, unit: o.valueQuantity?.unit, points: geom.points || [] };
        });
      const svg = renderPacsCompositeSvg({
        studies: [{ id: st.id, modality: st.modality?.[0]?.code, started: st.started, description: st.description, accession: accessionOf(st), seriesCount: st.series?.length ?? 0, instanceCount: st.numberOfInstances ?? 0, calibrated: false }],
        annotations: anns,
      });
      return { status: 200, headers: { 'Content-Type': 'image/svg+xml; charset=utf-8' }, body: svg };
    }

    if (kind === 'pathology' && id) {
      const st = await store.get('ImagingStudy', id, opts);
      if (!st || !isSlideStudy(st)) throw new HttpError(404, `Slide ImagingStudy/${id} not found`);
      const sum = slideSummary(st) || {};
      const idx = slideIndex(id);
      const svg = renderPathologyOverviewSvg({ slide: { id: st.id, description: st.description, ...sum }, index: idx, annotations: [] });
      return { status: 200, headers: { 'Content-Type': 'image/svg+xml; charset=utf-8' }, body: svg };
    }

    throw new HttpError(404, `Unknown render route: ${url.pathname}`);
  }

  return {
    registry,
    async handle(req, url) {
      const ctx = await buildAgentContext(store, req, url);
      const p = url.pathname;

      if (p === '/agent-native' || p === '/agent-native/' || p === '/agent-native/info') {
        const summary = registry.catalogSummary(ctx.actor.role);
        const wantsHtml = url.searchParams.get('format') !== 'json' && String(req.headers.accept || '').includes('text/html');
        if (wantsHtml) {
          return { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' }, body: renderInfoHtml(summary, ctx.branch) };
        }
        return {
          status: 200,
          body: {
            serverInfo: SERVER_INFO,
            protocolVersion: PROTOCOL_VERSION,
            mcpEndpoint: `/agent-native/mcp?branch=${encodeURIComponent(ctx.branch)}`,
            renderEndpoints: [
              '/agent-native/render/pacs/:studyId',
              '/agent-native/render/ecg/:obsId',
              '/agent-native/render/pathology/:studyId',
            ],
            changelogPath: 'agent-native/CHANGELOG-AGENT-NATIVE.md',
            branch: ctx.branch,
            ...summary,
          },
        };
      }

      if (p === '/agent-native/mcp') {
        const body = req.method === 'POST' ? await readJson(req) : null;
        return handleMcp(req, url, body, ctx);
      }

      if (p.startsWith('/agent-native/render/') && req.method === 'GET') {
        return handleRender(url, ctx);
      }

      throw new HttpError(404, `Unknown agent-native endpoint: ${req.method} ${p}`);
    },
  };
}
