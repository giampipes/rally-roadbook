/* =====================================================================
 * strip.js - which distance belongs at the reading line right now?
 *
 * The engine decides which note is active and keeps the trip. For that it
 * looks ahead (capture radius) and waits (exit distance). The strip must do
 * neither: a note's top edge has to meet the line when you are really there.
 * So with coordinates this uses your place on the route, not the trip.
 * ===================================================================== */

import { haversine, distanceToSegment } from './geo.js';
import { APPROACH, REACHED } from './trackingEngine.js';

const MAX_BESIDE = 40;            // metres beside the route: further away the trip is the better guess
const GREEN_METERS = 25;          // a note stays green this far beyond it...
const GREEN_SHARE = 0.15;         // ...but not longer than this share of the way to the next one

export class StripPosition {
  constructor(engine) { this.engine = engine; }

  /** Roadbook distance (metres) at the reading line. */
  at(now = performance.now()) {
    const e = this.engine;
    if (e.mode !== 'coord' || !e.points[e.active]) return e.position(now);
    const { active, phase, points } = e, note = points[active].m;
    if (phase !== APPROACH && phase !== REACHED) return e.position(now);

    const glide = e.isGliding(now) ? e.rawSpeed * Math.max(0, now - e.updatedAt) / 1000 : 0;
    const m = this.#base() + glide;
    // Never past a note that the engine is still looking for, never two notes on.
    const top = phase === APPROACH ? note : points[active + 1]?.m ?? note;
    return Math.max(active ? points[active - 1].m : 0, Math.min(top, m));
  }

  /** The same at the moment of the last GPS fix. */
  #base() {
    const e = this.engine, { active, phase, points, closest, pos } = e, note = points[active].m;
    const trip = e.total + e.offset;
    // After a correction by hand your word counts, until the next note is matched.
    if (!pos || e.adjusted || (phase === REACHED && !closest)) return trip;

    const beyond = phase === REACHED ? e.total - closest.total : 0;
    if (e.track) {
      const expected = phase === REACHED ? (beyond > 0 ? note + beyond : note - closest.d) : e.aiming ? note - haversine(pos, points[active]) : trip;
      const on = this.#onTrack(pos, active, expected);
      if (on.d <= MAX_BESIDE && (e.aiming || Math.abs(on.m - expected) <= Math.max(60, this.#leg(active) * 0.15))) return on.m;
    }
    if (phase === REACHED) return beyond > 0 ? note + beyond : note - closest.d;
    // The road to the note is at least as long as the straight line.
    return Math.min(e.aiming ? note : trip, note - haversine(pos, points[active]));
  }

  #leg(i) { const p = this.engine.points; return i ? p[i].m - p[i - 1].m : p[1]?.m - p[0].m || 0; }

  /** Nearest place on the route between the previous and the next note. */
  #onTrack(pos, active, expected) {
    const { track, points } = this.engine;
    const from = points[Math.max(0, active - 1)].trackIndex, to = Math.min(track.length - 1, points[Math.min(points.length - 1, active + 1)].trackIndex);
    let best = { d: Infinity, m: 0, score: Infinity };
    for (let i = from; i < to; i++) {
      const a = track[i], b = track[i + 1], s = distanceToSegment(pos, a, b), m = this.#toRoadbook(a.m + (b.m - a.m) * s.t, active);
      const score = s.d + Math.min(50, Math.abs(m - expected) * 0.1);       // the route may pass here twice
      if (score < best.score) best = { d: s.d, m, score };
    }
    return best;
  }

  /** Track metres to roadbook metres: the notes match exactly, in between linear. */
  #toRoadbook(m, active) {
    const { track, points } = this.engine, n = points.length - 1;
    const tm = i => track[points[i].trackIndex].m;
    const i = Math.min(n - 1, active && m < tm(active) ? active - 1 : active), a = tm(i), b = tm(i + 1);
    return b > a ? points[i].m + (points[i + 1].m - points[i].m) * (m - a) / (b - a) : points[i].m;
  }
}

/**
 * What the screen shows for a distance at the reading line.
 * @returns {next, green}: index of the note to come (or, if green, of the one
 *          whose top edge has just met the line); next = points.length at the end
 */
export function noteAtLine(points, m) {
  let i = -1;
  while (i + 1 < points.length && points[i + 1].m <= m + 0.5) i++;
  if (i < 0) return { next: 0, green: false };
  const leg = i + 1 < points.length ? points[i + 1].m - points[i].m : Infinity;
  return m - points[i].m <= Math.min(GREEN_METERS, leg * GREEN_SHARE) + 0.5 ? { next: i, green: true } : { next: i + 1, green: false };
}
