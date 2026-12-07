// Round validation and timestamp normalization.
// Every incoming timestamp is normalized to UTC before storage.
function parseTimestamp(value) {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) return isNaN(value.getTime()) ? null : value;
  if (typeof value === 'number') {
    const ms = value > 1e12 ? value : value * 1000; // seconds vs milliseconds
    const d = new Date(ms);
    return isNaN(d.getTime()) ? null : d;
  }
  if (typeof value === 'string') {
    let s = value.trim();
    // "YYYY-MM-DD HH:MM:SS" with no zone is treated as UTC
    if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}$/.test(s)) s = s.replace(' ', 'T') + 'Z';
    const d = new Date(s);
    return isNaN(d.getTime()) ? null : d;
  }
  return null;
}

function validateRound(raw) {
  if (!raw || typeof raw !== 'object') return { ok: false, reason: 'not an object' };
  const multiplier = Number(raw.multiplier);
  if (!isFinite(multiplier) || multiplier <= 0) return { ok: false, reason: 'multiplier must be a positive number' };
  if (multiplier > 100000) return { ok: false, reason: 'multiplier out of plausible range' };
  const id = String(raw.round_identifier == null ? raw.round_id : raw.round_identifier || '').trim();
  if (!id || id.length > 128) return { ok: false, reason: 'missing or oversized round identifier' };
  const end = parseTimestamp(raw.round_end_at == null ? raw.end_time : raw.round_end_at);
  if (!end) return { ok: false, reason: 'missing or unparseable round_end_at' };
  const now = Date.now();
  if (end.getTime() > now + 5 * 60 * 1000) return { ok: false, reason: 'round end time is in the future' };
  if (now - end.getTime() > 7 * 24 * 3600 * 1000) return { ok: false, reason: 'round is older than 7 days' };
  const start = parseTimestamp(raw.round_start_at == null ? raw.start_time : raw.round_start_at);
  return {
    ok: true,
    round: {
      round_identifier: id,
      multiplier: Math.round(multiplier * 100) / 100,
      round_start_at: start,
      round_end_at: end
    }
  };
}

module.exports = { parseTimestamp, validateRound };
