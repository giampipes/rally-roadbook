/* =====================================================================
 * geo.js - pure distance maths and the GPS jitter filter (no DOM here).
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

/**
 * Turns raw GPS fixes into travelled metres without drifting at standstill.
 *
 * It keeps an "anchor" = the last position that was counted. A new fix is
 * only counted once it is at least `minMove` metres from the anchor. As the
 * anchor does not move meanwhile, slow riding is never lost, just counted a
 * moment later.
 */
export class GpsFilter {
  constructor({ minMove = 4, maxAccuracy = 20, maxSpeed = 70 } = {}) {
    Object.assign(this, { minMove, maxAccuracy, maxSpeed });   // maxSpeed in m/s (~250 km/h)
    this.reset();
  }

  /** Forget the last position (GPS stopped/started): the next fix adds nothing. */
  reset() { this.anchor = null; this.last = null; this.jumps = 0; this.recent = []; }

  /**
   * @param fix {lat, lon, accuracy, speed (m/s or null), time (ms)}
   * @returns {added (m), status, heading?, speed?, gap?}
   */
  push(fix) {
    if (!(fix.accuracy <= this.maxAccuracy)) return { added: 0, status: 'poor' };
    if (!this.anchor) { this.anchor = this.last = fix; return { added: 0, status: 'first' }; }

    const dtLast = (fix.time - this.last.time) / 1000;
    if (dtLast <= 0) return { added: 0, status: 'old' };       // cached/duplicate fix

    // Teleport check: a single wild fix is dropped. Three in a row mean the
    // *old* position was wrong, so restart from here without adding distance.
    if (haversine(this.last, fix) / Math.max(dtLast, 1) > this.maxSpeed) {
      if (++this.jumps >= 3) { this.anchor = this.last = fix; this.jumps = 0; this.recent = []; }
      return { added: 0, status: 'jump' };
    }
    this.jumps = 0;
    this.last = fix;

    // The receiver's own (Doppler) speed is the best standstill detector.
    // Many phones report none when stopped: then use the net movement of the
    // last ~8 s, which stays small while the position merely wanders.
    this.recent = this.recent.filter(f => fix.time - f.time <= 8000);
    const old = this.recent[0];
    this.recent.push(fix);
    const hasSpeed = Number.isFinite(fix.speed) && fix.speed >= 0;
    const speed = hasSpeed ? fix.speed
      : old ? haversine(old, fix) / Math.max((fix.time - old.time) / 1000, 4) : Infinity;
    if (speed < (hasSpeed ? 0.5 : 0.9)) return { added: 0, status: 'still' };

    const threshold = hasSpeed ? this.minMove : Math.max(this.minMove, fix.accuracy);
    const d = haversine(this.anchor, fix);
    if (d < threshold) return { added: 0, status: 'jitter', speed: Number.isFinite(speed) ? speed : 0 };

    const dt = (fix.time - this.anchor.time) / 1000;
    const out = { added: d, status: 'moving', heading: bearing(this.anchor, fix),
                  speed: d / Math.max(dt, 0.2), gap: dtLast > 15 };
    this.anchor = fix;
    return out;
  }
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
