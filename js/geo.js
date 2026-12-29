/* =====================================================================
 * geo.js - pure geometry: Haversine distance, bearings, interpolation.
 * No state, no DOM, no thresholds (those live in trackingEngine.js).
 * ===================================================================== */

const R = 6371000;                       // sphere radius used by the .rdbk standard
const rad = d => d * Math.PI / 180;

/** Great-circle distance in metres between two {lat, lon} points. */
export function haversine(a, b) {
  const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 +
            Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Initial bearing a -> b, degrees clockwise from true north (0-360). */
export function bearing(a, b) {
  const f1 = rad(a.lat), f2 = rad(b.lat), dl = rad(b.lon - a.lon);
  const y = Math.sin(dl) * Math.cos(f2);
  const x = Math.cos(f1) * Math.sin(f2) - Math.sin(f1) * Math.cos(f2) * Math.cos(dl);
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}

/** Smallest angle between two headings, 0-180 degrees. */
export const angleDiff = (a, b) => Math.abs(((a - b + 540) % 360) - 180);

/**
 * Shortest distance in metres from point p to the straight line a-b.
 * t = where on the line the nearest point is (0 = a, 1 = b).
 * Uses a flat map around p, which is exact enough for a few kilometres.
 */
export function distanceToSegment(p, a, b) {
  const kx = R * Math.PI / 180 * Math.cos(rad(p.lat)), ky = R * Math.PI / 180;
  const ax = (a.lon - p.lon) * kx, ay = (a.lat - p.lat) * ky;
  const dx = (b.lon - a.lon) * kx, dy = (b.lat - a.lat) * ky;
  const len2 = dx * dx + dy * dy;
  const t = len2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
  return { d: Math.hypot(ax + dx * t, ay + dy * t), t };
}

/**
 * Piecewise-linear lookup. `pts` = [{m, y}, ...] sorted by m.
 * Outside the range it extends the first/last segment (extrapolate = true)
 * or stays on the end point.
 */
export function interpolate(pts, m, extrapolate = false) {
  const n = pts.length;
  if (!n) return null;
  if (n === 1) return pts[0].y;
  if (!extrapolate) {
    if (m <= pts[0].m) return pts[0].y;
    if (m >= pts[n - 1].m) return pts[n - 1].y;
  }
  let i = 0;
  while (i < n - 2 && m >= pts[i + 1].m) i++;
  const a = pts[i], b = pts[i + 1];
  return b.m === a.m ? b.y : a.y + (b.y - a.y) * (m - a.m) / (b.m - a.m);
}
