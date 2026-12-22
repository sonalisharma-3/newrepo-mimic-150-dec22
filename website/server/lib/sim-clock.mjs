// Shared branch-scoped simulation clock for server, GUI, and MCP tools.
// Explicit branch clocks take precedence; otherwise falls back to the
// `-at<epochMs>` branch suffix (for isolated evaluation branches) or live wall time.
const BRANCH_CLOCKS = new Map();

export function setBranchClock(branch, instant) {
  if (!branch) return;
  if (instant == null) { BRANCH_CLOCKS.delete(branch); return; }
  const ms = typeof instant === 'number' ? instant : Date.parse(String(instant));
  if (!Number.isFinite(ms)) throw new Error(`Invalid simulation clock instant: ${instant}`);
  BRANCH_CLOCKS.set(branch, ms);
}

export function clearBranchClock(branch) {
  if (branch) BRANCH_CLOCKS.delete(branch);
}

export function branchTimeMs(branch, wall = Date.now()) {
  if (branch && BRANCH_CLOCKS.has(branch)) return BRANCH_CLOCKS.get(branch);
  if (branch) {
    const stamp = /^(?:hcua|pb|sim)-v\d+-(?:an|gui)-[\w-]+-at(\d{12,13})$/.exec(String(branch));
    if (stamp) return Number(stamp[1]);
  }
  return wall;
}

export function branchNowIso(branch, wall = Date.now()) {
  return new Date(branchTimeMs(branch, wall)).toISOString();
}
