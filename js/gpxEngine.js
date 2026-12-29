/* =====================================================================
 * gpxEngine.js - "where on this GPX track am I?"
 *
 * Knows nothing about roadbooks, trips or the screen. It gets positions and
 * answers with matchedKm (distance along the track) and crossTrackMeters
 * (distance beside it). trackingEngine.js turns matchedKm into a place in
 * the roadbook.
 *
 *   parseGpx(text)          GPX file -> points
 *   new GpxEngine(points)   precomputes distances and headings
 *     .locate(fix)          every GPS fix: search near the last match
 *     .relock(fix)          Snap button: search the whole track
 *     .pinWaypoints(list)   place of each roadbook note on the track
 * ===================================================================== */

import { haversine, bearing, angleDiff, distanceToSegment } from './geo.js';

/* ======================= TUNE EVERYTHING HERE ======================== */

export const GPX_CONFIG = {
  offTrackThresholdMeters: 50,   // further beside the track: "Off Track", the strip holds still
  searchWindowBehindKm: 0.5,     // look this far back along the track...
  searchWindowAheadKm: 2.0,      // ...and this far ahead of the last match

  headingToleranceDegrees: 70,   // a leg whose direction differs more than this from yours...
  headingPenaltyMeters: 40,      // ...must be this much closer to win (crossings, returning legs)
  headingMinSpeed: 1.5,          // m/s: below this the GPS course is meaningless
  continuityWeight: 0.05,        // prefer the place you should have reached by now:
  continuityMaxMeters: 40,       //   0.05 m per metre of difference, at most 40 m

  reacquireAfterMeters: 500,     // ridden off the track for this long: search the whole track again
  pinMaxMeters: 60,              // a note further from the track than this is not pinned to it
};

/* ============================ GPX parser ============================= */

/** @returns {name, points: [{lat, lon}], warnings: []}; throws a readable Error. */
export function parseGpx(text) {
  const xml = new DOMParser().parseFromString(text.replace(/^\uFEFF/, '').trimStart(), 'application/xml');
  if (xml.querySelector('parsererror')) throw new Error('The GPX file is damaged (invalid XML).');
  const tags = (root, name) => [...root.getElementsByTagNameNS('*', name)];
  const read = nodes => nodes.map(n => ({ lat: parseFloat(n.getAttribute('lat')), lon: parseFloat(n.getAttribute('lon')) }))
    .filter(p => Math.abs(p.lat) <= 90 && Math.abs(p.lon) <= 180);           // also drops NaN
  const warnings = [];

  // Pauses split a recording into segments: join them. Separate tracks are
  // joined only if one starts where the other ends; otherwise the longest wins.
  let lines = tags(xml, 'trk').map(t => read(tags(t, 'trkpt'))).filter(l => l.length > 1);
  if (!lines.length) {
    lines = tags(xml, 'rte').map(r => read(tags(r, 'rtept'))).filter(l => l.length > 1);
    if (lines.length) warnings.push('This GPX has a route but no track: between its points straight lines are used.');
  }
  if (!lines.length) throw new Error('This GPX contains no track points (<trkpt>).');
  const joined = [lines[0]];
  for (const l of lines.slice(1)) {
    const last = joined[joined.length - 1];
    if (haversine(last[last.length - 1], l[0]) < 200) last.push(...l); else joined.push(l);
  }
  const size = l => l.reduce((sum, p, i) => i ? sum + haversine(l[i - 1], p) : 0, 0);
  joined.sort((a, b) => size(b) - size(a));
  if (joined.length > 1) warnings.push(`This GPX has ${joined.length} separate tracks: the longest one is used.`);

  const name = tags(xml, 'name').find(n => ['trk', 'metadata', 'rte'].includes(n.parentElement?.localName))?.textContent.trim() || '';
  return { name, points: joined[0], warnings };
}

/* ========================== Matching engine ========================== */

export class GpxEngine {
  constructor(points, config = {}) {
    this.config = { ...GPX_CONFIG, ...config };
    // Cumulative distance (metres) at every point, heading of every segment.
    this.points = [];
    let m = 0;
    for (const p of points) {
      const last = this.points[this.points.length - 1];
      const step = last ? haversine(last, p) : 0;
      if (last && step < 0.01) continue;                    // repeated point
      m += step;
      this.points.push({ lat: p.lat, lon: p.lon, m });
      if (last) last.heading = bearing(last, p);
    }
    if (this.points.length < 2) throw new Error('The GPX track is too short.');
    this.length = m;
    this.forget();
  }

  /** Back to "never matched". */
  forget() {
    this.matched = null;             // metres along the track; held while off the track
    this.cross = null;               // metres beside it
    this.confirmed = false;          // false = still searching the whole track
    this.offTrack = false;
    this.lost = 0;                   // metres ridden since the last good match
  }
  /** New GPS session: search everything again, but remember where we were. */
  unlock() { this.confirmed = false; this.offTrack = false; this.cross = null; this.lost = 0; }

  get matchedKm() { return this.matched === null ? null : this.matched / 1000; }
  get crossTrackMeters() { return this.cross; }
  get locked() { return this.cross !== null && !this.offTrack; }

  /**
   * Match one filtered GPS fix.
   * @param fix   {lat, lon}
   * @param info  course (degrees or null), speed (m/s), ridden (metres since
   *              the last call), gap (true after a GPS interruption),
   *              hint (likely distance in metres if there was no match yet)
   */
  locate(fix, { course = null, speed = 0, ridden = 0, gap = false, hint = 0 } = {}) {
    const c = this.config, heading = speed >= c.headingMinSpeed ? course : null;
    const expected = (this.matched ?? hint) + this.lost + ridden;
    let hit;

    if (this.confirmed) {
      // Normal case: only the neighbourhood of the last match. While off the
      // track the window grows with the distance ridden.
      hit = this.#search(fix, this.matched - c.searchWindowBehindKm * 1000,
        this.matched + c.searchWindowAheadKm * 1000 + this.lost, heading, expected);
      if (gap && hit.d > c.offTrackThresholdMeters) hit = this.#search(fix, 0, this.length, heading, expected);
    } else hit = this.#search(fix, 0, this.length, heading, expected);

    this.cross = hit.d;
    // A little hysteresis, so that the message does not flicker at the limit.
    this.offTrack = hit.d > c.offTrackThresholdMeters * (this.offTrack ? 0.8 : 1);
    if (this.offTrack) {
      this.lost += ridden;                                  // matched stays: the strip must not jump
      if (this.lost > c.reacquireAfterMeters) this.confirmed = false;
    } else {
      this.matched = hit.m; this.lost = 0;
      // Without a riding direction the leg may be the wrong one: keep searching.
      if (heading !== null && hit.headingOk) this.confirmed = true;
    }
  }

  /** Snap button: whole track, whatever was matched before. */
  relock(fix, { course = null, speed = 0 } = {}) {
    const c = this.config, heading = speed >= c.headingMinSpeed ? course : null;
    const hit = this.#search(fix, 0, this.length, heading, this.matched, 15);
    this.matched = hit.m; this.cross = hit.d; this.lost = 0;
    this.offTrack = hit.d > c.offTrackThresholdMeters;
    this.confirmed = !this.offTrack && heading !== null && hit.headingOk;
    return hit;
  }

  /** Continue at a known place (undo). */
  resumeAt(m, confirmed) { this.matched = m; this.lost = 0; this.confirmed = confirmed && m !== null; }

  /**
   * Best segment between two distances. Perpendicular distance decides; wrong
   * direction and an unexpected place count as extra metres.
   */
  #search(p, from, to, heading, expected, maxContinuity = this.config.continuityMaxMeters) {
    const c = this.config, pts = this.points;
    let best = null;
    for (let i = this.#indexAt(from); i < pts.length - 1 && (pts[i].m <= to || !best); i++) {
      const a = pts[i], b = pts[i + 1], s = distanceToSegment(p, a, b), m = a.m + (b.m - a.m) * s.t;
      const headingOk = heading === null || angleDiff(heading, a.heading) <= c.headingToleranceDegrees;
      const score = s.d + (headingOk ? 0 : c.headingPenaltyMeters) +
        (expected === null ? 0 : Math.min(maxContinuity, Math.abs(m - expected) * c.continuityWeight));
      if (!best || score < best.score) best = { d: s.d, m, score, headingOk };
    }
    return best;
  }

  /** Index of the segment containing a distance (binary search). */
  #indexAt(m) {
    let lo = 0, hi = this.points.length - 2;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (this.points[mid].m <= m) lo = mid; else hi = mid - 1; }
    return lo;
  }

  /** Position for a distance: for the simulator. */
  pointAt(m) {
    const a = this.points[this.#indexAt(m)], b = this.points[this.points.indexOf(a) + 1], f = Math.max(0, Math.min(1, (m - a.m) / (b.m - a.m)));
    return { lat: a.lat + (b.lat - a.lat) * f, lon: a.lon + (b.lon - a.lon) * f, heading: a.heading };
  }

  /**
   * Find every roadbook note on the track, in riding order.
   * @param list [{m, lat, lon}] m = distance in the roadbook
   * @returns [{gpx, road}] pairs in metres, or null if the files do not match
   */
  pinWaypoints(list) {
    const c = this.config, pins = [];
    for (const w of list) {
      const prev = pins[pins.length - 1];
      let hit;
      if (!prev) hit = this.#search(w, 0, this.length, null, w.m);
      else {
        const leg = w.m - prev.road, slack = 300 + leg * 0.2, expected = prev.gpx + leg;
        hit = this.#search(w, Math.max(prev.gpx, expected - slack), expected + slack, null, expected);
      }
      if (hit.d > c.pinMaxMeters || (prev && (hit.m < prev.gpx + 1 || w.m < prev.road + 1))) continue;
      pins.push({ gpx: hit.m, road: w.m });
    }
    return pins.length >= 2 && pins.length >= list.length * 0.8 ? pins : null;
  }
}
