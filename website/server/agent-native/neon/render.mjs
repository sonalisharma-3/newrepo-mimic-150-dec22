// Agent-native server-rendered SVG visual compositors for PACS, ECG, and Pathology.
// Produces clean, non-overlapping calibrated SVG renders for visual verification & multimodal agents.
import { escapeXml, cleanFloat } from './utils.mjs';
import { leadComponents, leadMillivolts, measurementsOf } from '../../lib/ecg.mjs';

/** Render a calibrated 12-lead (or selected-lead) ECG SVG strip on standard 25 mm/s, 10 mm/mV paper. */
export function renderEcgStripSvg(obs, { priorObs = null, leads = null, maxSeconds = 5 } = {}) {
  const comps = leadComponents(obs);
  const selected = leads?.length
    ? comps.filter((c) => leads.some((l) => l.toLowerCase() === (c.code?.coding?.[0]?.display || '').toLowerCase()))
    : comps;
  const active = selected.length ? selected : comps.slice(0, 12);
  const meas = measurementsOf(obs);

  const cols = active.length > 6 ? 2 : 1;
  const rows = Math.ceil(active.length / cols);
  const cellW = 540;
  const cellH = 110;
  const padX = 24;
  const headerH = 68;
  const width = cols * cellW + padX * 2;
  const height = headerH + rows * cellH + 24;

  const lines = [];
  lines.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`);
  lines.push(`<defs><pattern id="ecg-grid-sm" width="10" height="10" patternUnits="userSpaceOnUse"><path d="M 10 0 L 0 0 0 10" fill="none" stroke="#ffd9dc" stroke-width="0.5"/></pattern><pattern id="ecg-grid-lg" width="50" height="50" patternUnits="userSpaceOnUse"><rect width="50" height="50" fill="url(#ecg-grid-sm)"/><path d="M 50 0 L 0 0 0 50" fill="none" stroke="#f5a5ad" stroke-width="1"/></pattern></defs>`);
  lines.push(`<rect width="${width}" height="${height}" fill="#fff8f8"/>`);
  lines.push(`<rect x="0" y="0" width="${width}" height="${headerH}" fill="#1e293b"/>`);

  const title = `12-Lead ECG · ${obs.effectiveDateTime || obs._validAt || 'Unknown time'} · Observation/${obs.id}`;
  const measText = `HR: ${meas.rate ?? '—'} bpm | PR: ${meas.pr ?? '—'} ms | QRS: ${meas.qrs ?? '—'} ms | QT/QTc: ${meas.qt ?? '—'}/${meas.qtc ?? '—'} ms | Axis: ${meas.axis ?? '—'}° | 25 mm/s, 10 mm/mV`;
  lines.push(`<text x="16" y="26" fill="#f8fafc" font-family="ui-monospace, monospace" font-size="14" font-weight="bold">${escapeXml(title)}</text>`);
  lines.push(`<text x="16" y="48" fill="#94a3b8" font-family="ui-monospace, monospace" font-size="12">${escapeXml(measText)}</text>`);

  const priorComps = priorObs ? leadComponents(priorObs) : [];

  active.forEach((comp, idx) => {
    const col = Math.floor(idx / rows);
    const row = idx % rows;
    const x0 = padX + col * cellW;
    const y0 = headerH + row * cellH;
    const leadName = comp.code?.coding?.[0]?.display || `Lead ${idx + 1}`;
    const mv = leadMillivolts(comp);
    const periodMs = comp.valueSampledData?.period || 2;
    const maxSamples = Math.min(mv.length, Math.floor((maxSeconds * 1000) / periodMs));
    const step = Math.max(1, Math.floor(maxSamples / 450));

    lines.push(`<rect x="${x0}" y="${y0 + 4}" width="${cellW - 12}" height="${cellH - 8}" fill="url(#ecg-grid-lg)" stroke="#e2e8f0"/>`);
    lines.push(`<text x="${x0 + 8}" y="${y0 + 20}" fill="#0f172a" font-family="ui-monospace, monospace" font-size="12" font-weight="bold">${escapeXml(leadName)}</text>`);

    const midY = y0 + cellH / 2 + 4;
    const scaleY = 26; // px per mV
    const plotW = cellW - 24;
    const pts = [];
    for (let i = 0; i < maxSamples; i += step) {
      const px = x0 + 8 + (i / Math.max(1, maxSamples - 1)) * plotW;
      const py = Math.max(y0 + 8, Math.min(y0 + cellH - 8, midY - mv[i] * scaleY));
      pts.push(`${px.toFixed(1)},${py.toFixed(1)}`);
    }
    if (pts.length > 1) {
      lines.push(`<polyline fill="none" stroke="#0f172a" stroke-width="1.4" points="${pts.join(' ')}"/>`);
    }

    // Optional prior overlay in translucent blue
    if (priorComps.length) {
      const pComp = priorComps.find((c) => (c.code?.coding?.[0]?.display || '') === leadName);
      if (pComp) {
        const pmv = leadMillivolts(pComp);
        const pMax = Math.min(pmv.length, maxSamples);
        const pPts = [];
        for (let i = 0; i < pMax; i += step) {
          const px = x0 + 8 + (i / Math.max(1, maxSamples - 1)) * plotW;
          const py = Math.max(y0 + 8, Math.min(y0 + cellH - 8, midY - pmv[i] * scaleY));
          pPts.push(`${px.toFixed(1)},${py.toFixed(1)}`);
        }
        if (pPts.length > 1) {
          lines.push(`<polyline fill="none" stroke="#2563eb" stroke-opacity="0.45" stroke-width="1.1" stroke-dasharray="3,2" points="${pPts.join(' ')}"/>`);
        }
      }
    }
  });

  lines.push('</svg>');
  return lines.join('\n');
}

/** Render a calibrated PACS serial comparison & measurement-verification SVG card. */
export function renderPacsCompositeSvg({ studies = [], annotations = [], computedMeasurements = [], windowPreset = null } = {}) {
  const panelW = 360;
  const panelH = 340;
  const count = Math.max(1, studies.length);
  const width = count * panelW + 24;
  const height = panelH + 92;

  const lines = [];
  lines.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`);
  lines.push(`<rect width="${width}" height="${height}" fill="#0f172a"/>`);
  const hdr = `PACS Agent-Native Composite (${count} ${count === 1 ? 'study' : 'studies'})${windowPreset ? ` · Preset: ${windowPreset.name} (W ${windowPreset.width} / L ${windowPreset.center})` : ''}`;
  lines.push(`<text x="16" y="28" fill="#f8fafc" font-family="ui-monospace, monospace" font-size="14" font-weight="bold">${escapeXml(hdr)}</text>`);
  lines.push(`<text x="16" y="48" fill="#94a3b8" font-family="ui-monospace, monospace" font-size="11">Non-overlapping metadata, explicit pixel-vs-mm calibration, and verified measurement overlays</text>`);

  studies.forEach((st, idx) => {
    const x0 = 12 + idx * panelW;
    const y0 = 64;
    const boxW = panelW - 12;
    const boxH = panelH;
    lines.push(`<rect x="${x0}" y="${y0}" width="${boxW}" height="${boxH}" rx="6" fill="#1e293b" stroke="#334155"/>`);
    lines.push(`<text x="${x0 + 12}" y="${y0 + 22}" fill="#38bdf8" font-family="ui-monospace, monospace" font-size="12" font-weight="bold">${escapeXml(`${st.modality || 'IMG'} · ${st.started ? st.started.slice(0, 16).replace('T', ' ') : 'Date unknown'}`)}</text>`);
    lines.push(`<text x="${x0 + 12}" y="${y0 + 40}" fill="#e2e8f0" font-family="ui-monospace, monospace" font-size="11">${escapeXml((st.description || st.id || '').slice(0, 42))}</text>`);
    lines.push(`<text x="${x0 + 12}" y="${y0 + 56}" fill="#94a3b8" font-family="ui-monospace, monospace" font-size="10">${escapeXml(`Accession: ${st.accession || '—'} | Series: ${st.seriesCount ?? '—'} | Imgs: ${st.instanceCount ?? '—'}`)}</text>`);
    lines.push(`<text x="${x0 + 12}" y="${y0 + 72}" fill="${st.calibrated ? '#4ade80' : '#fbbf24'}" font-family="ui-monospace, monospace" font-size="10">${escapeXml(st.calibrationNote || (st.calibrated ? 'Calibrated mm spacing' : 'Uncalibrated (pixel units only)'))}</text>`);

    // Viewport schematic box
    const vx = x0 + 16;
    const vy = y0 + 86;
    const vw = boxW - 32;
    const vh = 190;
    lines.push(`<rect x="${vx}" y="${vy}" width="${vw}" height="${vh}" fill="#020617" stroke="#475569"/>`);

    // Scale bar
    lines.push(`<line x1="${vx + 12}" y1="${vy + vh - 16}" x2="${vx + 72}" y2="${vy + vh - 16}" stroke="#38bdf8" stroke-width="2"/>`);
    lines.push(`<text x="${vx + 12}" y="${vy + vh - 22}" fill="#38bdf8" font-family="ui-monospace, monospace" font-size="10">${escapeXml(st.scaleBarLabel || '60 px')}</text>`);

    // Plot annotations belonging to this study
    const studyAnns = annotations.filter((a) => !a.studyId || a.studyId === st.id);
    const imgW = st.columns || 512;
    const imgH = st.rows || 512;
    studyAnns.slice(0, 8).forEach((ann, ai) => {
      const pts = ann.points || [];
      if (pts.length >= 2) {
        const sx = (p) => vx + (Number(p[0]) / imgW) * vw;
        const sy = (p) => vy + (Number(p[1]) / imgH) * vh;
        const color = ai % 2 === 0 ? '#facc15' : '#4ade80';
        const poly = pts.map((p) => `${sx(p).toFixed(1)},${sy(p).toFixed(1)}`).join(' ');
        lines.push(`<polyline fill="none" stroke="${color}" stroke-width="2" points="${poly}"/>`);
        const label = `${ann.label || ann.kind || 'M'}: ${ann.displayValue || (ann.value != null ? `${cleanFloat(ann.value)} ${ann.unit || ''}` : '')}`;
        lines.push(`<text x="${vx + 8}" y="${vy + 18 + ai * 15}" fill="${color}" font-family="ui-monospace, monospace" font-size="10">${escapeXml(label)}</text>`);
      }
    });

    // Footer status
    lines.push(`<text x="${x0 + 12}" y="${y0 + boxH - 36}" fill="#cbd5e1" font-family="ui-monospace, monospace" font-size="10">${escapeXml(`Report: ${st.reportStatus || st.status || 'unread'}`)}</text>`);
    if (st.impressionSnippet) {
      lines.push(`<text x="${x0 + 12}" y="${y0 + boxH - 18}" fill="#94a3b8" font-family="ui-monospace, monospace" font-size="10">${escapeXml(st.impressionSnippet.slice(0, 48))}</text>`);
    }
  });

  if (computedMeasurements.length) {
    const summary = computedMeasurements.map((m) => `${m.label}: ${m.display}`).join('  |  ');
    lines.push(`<text x="16" y="${height - 10}" fill="#4ade80" font-family="ui-monospace, monospace" font-size="11" font-weight="bold">${escapeXml(summary.slice(0, 140))}</text>`);
  }

  lines.push('</svg>');
  return lines.join('\n');
}

/** Render a calibrated Whole-Slide Pathology overview SVG map with scale bar and annotations. */
export function renderPathologyOverviewSvg({ slide, index, annotations = [] }) {
  const width = 680;
  const height = 460;
  const wPx = index?.width || slide?.width || 10000;
  const hPx = index?.height || slide?.height || 10000;
  const mpp = index?.mpp ?? slide?.mpp ?? null;
  const mapW = 620;
  const mapH = 320;
  const scale = Math.min(mapW / wPx, mapH / hPx);
  const drawW = wPx * scale;
  const drawH = hPx * scale;
  const ox = 30 + (mapW - drawW) / 2;
  const oy = 72 + (mapH - drawH) / 2;

  const lines = [];
  lines.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`);
  lines.push(`<rect width="${width}" height="${height}" fill="#0f172a"/>`);
  lines.push(`<text x="20" y="28" fill="#f8fafc" font-family="ui-monospace, monospace" font-size="14" font-weight="bold">${escapeXml(`WSI Overview · ${slide?.description || slide?.id || 'Slide'}`)}</text>`);
  const phys = mpp ? `${cleanFloat((wPx * mpp) / 1000)} x ${cleanFloat((hPx * mpp) / 1000)} mm (${mpp} um/px)` : 'Uncalibrated (MPP missing)';
  lines.push(`<text x="20" y="48" fill="#94a3b8" font-family="ui-monospace, monospace" font-size="11">${escapeXml(`${wPx} x ${hPx} px · ${phys} · ${annotations.length} annotation(s)`)}</text>`);

  // Slide canvas
  lines.push(`<rect x="${ox.toFixed(1)}" y="${oy.toFixed(1)}" width="${drawW.toFixed(1)}" height="${drawH.toFixed(1)}" fill="#fdf2f8" stroke="#ec4899" stroke-width="1.5"/>`);

  // Annotations
  annotations.forEach((a, i) => {
    const pts = a.points || [];
    if (!pts.length) return;
    const color = i % 2 === 0 ? '#0284c7' : '#d97706';
    const mapped = pts.map((p) => `${(ox + Number(p[0]) * scale).toFixed(1)},${(oy + Number(p[1]) * scale).toFixed(1)}`);
    if (pts.length === 1) {
      const [cx, cy] = mapped[0].split(',');
      lines.push(`<circle cx="${cx}" cy="${cy}" r="4" fill="${color}"/>`);
    } else {
      lines.push(`<polyline fill="${['polygon', 'area', 'freehand', 'rect'].includes(a.kind) ? `${color}33` : 'none'}" stroke="${color}" stroke-width="2" points="${mapped.join(' ')}"/>`);
    }
    const lbl = `${a.kind}${a.lengthMm != null ? ` ${a.lengthMm} mm` : a.areaMm2 != null ? ` ${a.areaMm2} mm²` : ''}`;
    lines.push(`<text x="20" y="${height - 46 + (i % 3) * 14}" fill="#e2e8f0" font-family="ui-monospace, monospace" font-size="10">${escapeXml(`[${i + 1}] ${lbl}${a.label ? ` (${a.label})` : ''}`)}</text>`);
  });

  // Scale bar (5 mm if calibrated, else 5000 px)
  const barPx = mpp ? (5000 / mpp) * scale : 5000 * scale;
  const barW = Math.max(20, Math.min(200, barPx));
  lines.push(`<line x1="${ox.toFixed(1)}" y1="${(oy + drawH + 16).toFixed(1)}" x2="${(ox + barW).toFixed(1)}" y2="${(oy + drawH + 16).toFixed(1)}" stroke="#38bdf8" stroke-width="2.5"/>`);
  lines.push(`<text x="${ox.toFixed(1)}" y="${(oy + drawH + 30).toFixed(1)}" fill="#38bdf8" font-family="ui-monospace, monospace" font-size="10">${escapeXml(mpp ? '5.0 mm scale bar' : '5000 px scale bar')}</text>`);
  lines.push('</svg>');
  return lines.join('\n');
}
