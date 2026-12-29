/* =====================================================================
 * trackingEngine.js - knows where you are in the roadbook.
 *
 *   phone GPS --+                              +--> onChange  (redraw)
 *               +--> ingestFix --> GpsFilter --+
 *   simulator --+--> ingestDistance            +--> onEvent   (messages)
 *
 * Three ways to decide which waypoint is the active one:
 *   Mode   'gpx'    a GPX track was added: gpxEngine.js finds your place on
 *                   it, which is translated into a roadbook distance.
 *   Mode A 'coord'  the waypoints have coordinates: match your position.
 *   Mode B 'trip'   PDFs and files without coordinates: match your trip km.
 *
 * Each waypoint runs through the same small state machine:
 *
 *   APPROACH --(inside the radius / trip reaches its km)--> REACHED
 *   REACHED  --(moving away again)--> the next waypoint, APPROACH
 *   last waypoint left --> FINISHED
 *
 * There is no DOM code here. The geometry is in geo.js.
 * ===================================================================== */

import { haversine, bearing, angleDiff, distanceToSegment } from './geo.js';

/* ======================= TUNE EVERYTHING HERE ======================== */

export const TRACKING_CONFIG = {
  // --- GPS filter ---
  maxAccuracyMeters: 20,     // ignore fixes less accurate than this
  minMoveMeters: 3.5,        // ignore smaller movements (jitter at standstill)
  maxJumpSpeed: 70,          // m/s (~250 km/h): faster "movements" are GPS glitches
  smoothingSeconds: 1.5,     // speed/CAP display: higher = calmer but later

  // --- Mode A: waypoint matching ---
  captureRadius: 25,         // m around a waypoint that count as "reached"
  exitMeters: 8,             // advance once this much further away than the closest point
  lookAhead: 2,              // also watch this many waypoints after the active one
  minTripFraction: 0.5,      // a waypoint needs at least this share of the leg ridden, so a
                             //   junction you pass twice cannot trigger too early
  headingCheck: true,        // ignore waypoints crossed in the wrong direction...
  headingTolerance: 65,      // ...that is, more than this many degrees outside the turn
  headingMinSpeed: 1.5,      // m/s: below this the GPS course is meaningless
  syncTrip: true,            // set the trip to the roadbook distance at each waypoint

  // --- Both modes ---
  autoResetPartial: true,    // restart the partial at each waypoint

  // --- GPX track (its own thresholds are in gpxEngine.js) ---
  syncLength: false,         // stretch the GPX so that its total equals the roadbook total...
  syncMaxDifference: 0.1,    // ...unless they differ by more than this share (then they do not belong together)
  scrollLockSeconds: 5,      // auto-scroll resumes this long after you touched the strip

  // --- Off route ---
  offRouteMeters: 60,        // distance from the track that counts as off route
  offRouteFixes: 3,          // ...for this many fixes in a row
  farFromRouteMeters: 5000,  // automatic mode uses the tripmeter if the route is this far away

  // --- Snap button ---
  snapPreferenceMeters: 15,  // where notes overlap, prefer the one near/after the active note by up to this much
  maxFixAgeSeconds: 10,      // an older position is not used for snapping

  geolocation: { enableHighAccuracy: true, maximumAge: 0, timeout: 5000 },
};

/** Starting points per vehicle (menu > Tracking > Vehicle). */
export const TRACKING_PRESETS = {
  cycling:    { captureRadius: 20, minMoveMeters: 3,   maxAccuracyMeters: 15, exitMeters: 6,  offRouteMeters: 40 },
  motorcycle: { captureRadius: 30, minMoveMeters: 4,   maxAccuracyMeters: 20, exitMeters: 10, offRouteMeters: 60 },
  car:        { captureRadius: 35, minMoveMeters: 5,   maxAccuracyMeters: 25, exitMeters: 12, offRouteMeters: 80 },
};

export const APPROACH = 'approach', REACHED = 'reached', FINISHED = 'finished';

const kmText = m => (m / 1000).toFixed(2);

/** Is this course between the arriving and the leaving direction of a turn,
 *  give or take the tolerance? */
function withinTurn(course, { from, to }, tolerance) {
  const signed = d => ((d % 360) + 540) % 360 - 180;
  const turn = signed(to - from), c = signed(course - from);
  const lo = Math.min(0, turn) - tolerance, hi = Math.max(0, turn) + tolerance;
  return [c - 360, c, c + 360].some(x => x >= lo && x <= hi);
}

/* ============================ GPS filter ============================= */

/**
 * Turns raw fixes into travelled metres without drifting at standstill.
 * It keeps an "anchor", the last position that was counted. A fix counts
 * once it is minMoveMeters from the anchor; as the anchor waits, slow
 * riding is never lost, only counted a moment later.
 */
export class GpsFilter {
  constructor(config) { this.config = config; this.reset(); }

  /** Forget the last position: the next fix adds no distance. */
  reset() { this.anchor = null; this.last = null; this.jumps = 0; this.recent = []; }

  /** @param fix {lat, lon, accuracy (m), speed (m/s or null), time (ms)}
   *  @returns {added (m), status, speed (m/s), heading?, gap?} */
  push(fix) {
    const c = this.config;
    if (!(fix.accuracy <= c.maxAccuracyMeters)) return { added: 0, status: 'poor' };
    if (!this.anchor) { this.anchor = this.last = fix; return { added: 0, status: 'first', speed: 0 }; }

    const dtLast = (fix.time - this.last.time) / 1000;
    if (dtLast <= 0) return { added: 0, status: 'old' };        // cached or repeated fix

    // One wild fix is dropped. Three in a row mean the *old* position was
    // wrong: continue from here without adding distance.
    if (haversine(this.last, fix) / Math.max(dtLast, 1) > c.maxJumpSpeed) {
      if (++this.jumps < 3) return { added: 0, status: 'jump' };
      this.reset(); this.anchor = this.last = fix;
      return { added: 0, status: 'reanchor', speed: 0 };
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
      : haversine(old || this.anchor, fix) / Math.max((fix.time - (old || this.anchor).time) / 1000, 4);
    if (speed < (hasSpeed ? 0.5 : 0.9)) return { added: 0, status: 'still', speed: 0 };

    const threshold = hasSpeed ? c.minMoveMeters : Math.max(c.minMoveMeters, fix.accuracy);
    const added = haversine(this.anchor, fix);
    if (added < threshold) return { added: 0, status: 'jitter', speed };

    const heading = bearing(this.anchor, fix);
    this.anchor = fix;
    return { added, status: 'moving', speed, heading, gap: dtLast > 15 };
  }
}

/** Calms the displayed speed and CAP. The CAP is averaged as a direction, so
 *  359 and 1 give 0 and not 180. */
class Smoother {
  constructor(config) { this.config = config; this.reset(); }
  reset() { this.speed = null; this.x = this.y = 0; this.heading = null; this.time = 0; }
  push(speed, heading, time) {
    const k = this.speed === null ? 1 : 1 - Math.exp(-Math.max(0.05, (time - this.time) / 1000) / this.config.smoothingSeconds);
    this.time = time;
    this.speed = speed === 0 ? 0 : (this.speed ?? speed) + (speed - (this.speed ?? speed)) * k;   // a stop shows at once
    if (heading !== null) {
      const a = heading * Math.PI / 180, first = this.heading === null ? 1 : k;
      this.x += (Math.sin(a) - this.x) * first; this.y += (Math.cos(a) - this.y) * first;
      this.heading = (Math.atan2(this.x, this.y) * 180 / Math.PI + 360) % 360;
    }
  }
}

/* ============================== Engine =============================== */

export class TrackingEngine {
  /**
   * @param config    overrides for TRACKING_CONFIG
   * @param onChange  () => void        something to redraw
   * @param onEvent   (event) => void   {type: 'reached'|'advance'|'mode'|'gap'|'finish'|'gps-error', ...}
   */
  constructor({ config = {}, onChange = () => {}, onEvent = () => {} } = {}) {
    this.config = { ...TRACKING_CONFIG, ...config };
    this.onChange = onChange; this.onEvent = onEvent;
    this.filter = new GpsFilter(this.config);
    this.smooth = new Smoother(this.config);
    this.preferred = 'auto';               // 'auto' | 'gpx' | 'coord' | 'trip'
    this.watchId = null;
    this.total = 0;                        // trip, metres
    this.partialBase = 0;                  // trip at the last partial reset
    this.ridden = 0;                       // metres ever measured, never corrected
    this.gpx = null;                       // GpxEngine, if a track was added
    this.trim = 0;                         // GPX mode: your +/- corrections...
    this.shift = 0;                        // ...and jumps by Prev, Next, Reset or "set trip"
    this.setRoute({ points: [] });
  }

  /** Change thresholds while running, for example from a slider. */
  configure(changes) { Object.assign(this.config, changes); this.#buildGpxMap(); this.onChange(); }

  /* ------------------------------ Route ------------------------------ */

  /**
   * @param points  [{m, lat?, lon?, trackIndex?}] waypoints, metres from the start
   * @param track   [{lat, lon}] the GPS line, if the file has one
   */
  setRoute({ points, track = null }) {
    this.points = points;
    this.track = null;
    if (track && points.length && points.every(p => Number.isInteger(p.trackIndex))) {
      let m = 0;
      this.track = track.map((p, i) => ({ lat: p.lat, lon: p.lon, m: i ? m += haversine(track[i - 1], p) : 0 }));
    }
    // The turn at each waypoint: arriving and leaving direction, measured over
    // ~20 m of track, since single track points are noisy.
    this.turns = points.map(p => {
      if (!this.track) return null;
      const out = this.#trackCourse(p.trackIndex, 1), into = this.#trackCourse(p.trackIndex, -1);
      return out === null && into === null ? null : { from: into ?? out, to: out ?? into };
    });
    this.hasCoords = points.length > 1 &&
      points.every(p => Number.isFinite(p.lat) && Number.isFinite(p.lon) && Math.abs(p.lat) <= 90) &&
      points.some(p => haversine(points[0], p) > 5);                // some exporters write 0,0 everywhere
    this.beginSession();
    this.#buildGpxMap();
    this.#indexFromTrip();
    this.lastTrigger = 'none yet';
    this.onChange();
  }

  #trackCourse(i, dir) {
    const t = this.track;
    let k = i;
    while (k + dir >= 0 && k + dir < t.length && Math.abs(t[k].m - t[i].m) < 20) k += dir;
    if (haversine(t[i], t[k]) < 1) return null;
    return dir > 0 ? bearing(t[i], t[k]) : bearing(t[k], t[i]);
  }

  setPreferredMode(mode) {
    const before = this.mode;
    this.preferred = mode; this.far = this.gpxFar = false;
    if (this.mode !== before) { this.shift = 0; this.#indexFromTrip(); }
    this.onChange();
  }

  /** 'gpx', 'coord' (Mode A) or 'trip' (Mode B). */
  get mode() {
    if (this.#wantsGpx && !this.gpxFar) return 'gpx';
    if (!this.hasCoords || this.preferred === 'trip') return 'trip';
    return this.preferred !== 'coord' && this.far ? 'trip' : 'coord';
  }
  get #wantsGpx() { return !!this.gpx && (this.preferred === 'auto' || this.preferred === 'gpx'); }

  /* ------------------------------ GPX track --------------------------- */

  /** Add, replace or (null) remove the GPX track. Trip and waypoint stay. */
  setGpx(gpx) {
    this.gpx = gpx;
    this.trim = this.shift = 0; this.gpxFar = false;
    this.#buildGpxMap();
    this.#indexFromTrip();
    this.lastTrigger = gpx ? 'GPX track added' : 'GPX track removed';
    this.onChange();
  }

  /**
   * Translation GPX metres -> roadbook metres. If the notes have coordinates,
   * each is pinned to its place on the track, which absorbs any difference in
   * length or start. Otherwise 1:1, or stretched with "Sync Length".
   */
  #buildGpxMap() {
    this.pins = null; this.pinned = false;
    if (!this.gpx) return;
    if (this.hasCoords) this.pins = this.gpx.pinWaypoints(this.points);
    this.pinned = !!this.pins;
    const scale = this.canSyncLength && this.config.syncLength ? this.roadLength / this.gpx.length : 1;
    this.pins ??= [{ gpx: 0, road: 0 }, { gpx: this.gpx.length, road: this.gpx.length * scale }];
    this.#followGpx();
  }
  get roadLength() { return this.points.length ? this.points[this.points.length - 1].m : 0; }
  /** Relative difference in length, for example 0.015 = the GPX is 1.5% longer. */
  get lengthDifference() { return this.gpx && this.roadLength ? this.gpx.length / this.roadLength - 1 : null; }
  get canSyncLength() { return !this.pinned && this.lengthDifference !== null && Math.abs(this.lengthDifference) <= this.config.syncMaxDifference; }

  /** Between two pins linear, outside them metre for metre. */
  #translate(m, from, to) {
    const p = this.pins, last = p[p.length - 1];
    if (m <= p[0][from]) return p[0][to] + m - p[0][from];
    if (m >= last[from]) return last[to] + m - last[from];
    let i = 0;
    while (m > p[i + 1][from]) i++;
    return p[i][to] + (p[i + 1][to] - p[i][to]) * (m - p[i][from]) / (p[i + 1][from] - p[i][from]);
  }
  /** Where on the GPX the current trip should be (start of the simulator). */
  get gpxPosition() { return Math.max(0, Math.min(this.gpx.length, this.#translate(this.total - this.trim - this.shift, 'road', 'gpx'))); }

  /** The heart of GPX mode: trip = matchedKm (translated) + trim. */
  #followGpx() {
    if (this.mode !== 'gpx' || this.gpx.matched === null || !this.gpx.locked) return;
    const total = Math.max(0, this.#translate(this.gpx.matched, 'gpx', 'road') + this.trim + this.shift);
    const back = this.anchorIndex >= 0 && total < this.points[this.anchorIndex].m - this.config.exitMeters;
    this.total = total;
    if (back) {                                              // you turned round: the roadbook goes back too
      const undo = this.beforeSnap;
      this.#indexFromTrip();
      this.beforeSnap = undo;
      if (this.config.autoResetPartial) this.partialBase = this.anchorIndex >= 0 ? this.points[this.anchorIndex].m : 0;
    } else this.#matchTrip();
  }

  #trackGpx(fix, r) {
    if (r.status === 'still' || r.status === 'jitter') return;
    this.gpx.locate(fix, { course: this.course, speed: this.rawSpeed, ridden: r.added, gap: r.gap, hint: this.gpxPosition });
    // Automatic mode: a track at the other end of the country is no help.
    const far = this.preferred === 'auto' && !this.gpx.confirmed && this.gpx.cross > this.config.farFromRouteMeters;
    if (far !== this.gpxFar) {
      this.gpxFar = far; this.shift = 0;
      this.#clearOffRoute();
      this.onEvent({ type: 'mode', mode: this.mode, meters: this.gpx.cross });
    }
    if (far) return;
    this.#followGpx();
    this.offCount = this.gpx.offTrack ? this.offCount + 1 : 0;
    this.offRoute = this.offCount >= 2 ? { kind: this.gpx.matched === null ? 'gpx-start' : 'gpx', meters: this.gpx.cross } : null;
  }

  /* ------------------------------- GPS -------------------------------- */

  start(geolocation = navigator.geolocation) {
    this.stop();
    this.geolocation = geolocation;
    this.beginSession();
    this.resume();
  }
  /** (Re)open the watch, for example after the phone was asleep. */
  resume() {
    if (this.watchId !== null) this.geolocation.clearWatch(this.watchId);
    this.watchId = this.geolocation.watchPosition(
      p => this.ingestFix({ lat: p.coords.latitude, lon: p.coords.longitude, accuracy: p.coords.accuracy,
                            speed: p.coords.speed, heading: p.coords.heading, time: p.timestamp }),
      e => this.onEvent({ type: 'gps-error', code: e.code }),
      this.config.geolocation);
  }
  stop() {
    if (this.watchId !== null) this.geolocation.clearWatch(this.watchId);
    this.watchId = null;
  }
  get running() { return this.watchId !== null; }

  /** Forget the last position but keep trip and waypoint. */
  beginSession() {
    this.filter.reset(); this.smooth.reset();
    this.pos = null;                       // last counted position
    this.far = this.gpxFar = false;        // auto mode gave up on coordinates / on the GPX
    this.gpx?.unlock();
    this.accuracy = null; this.signal = null; this.course = null; this.rawSpeed = 0;
    this.updatedAt = 0;
    this.#clearOffRoute();
  }

  /** Mode A and B input: one position, from the phone or from the simulator. */
  ingestFix(fix) {
    const r = this.filter.push(fix);
    this.accuracy = fix.accuracy; this.signal = r.status; this.lastFixAt = Date.now();
    if (['poor', 'old', 'jump'].includes(r.status)) return this.onChange();
    this.lastGoodAt = Date.now();

    const gpsSpeed = Number.isFinite(fix.speed) && fix.speed >= 0 ? fix.speed : r.speed;
    this.rawSpeed = gpsSpeed < 0.5 ? 0 : gpsSpeed;
    // The GPS course only means something in motion.
    if (Number.isFinite(fix.heading) && fix.heading >= 0 && gpsSpeed > 1) this.course = fix.heading;
    else if (r.heading !== undefined) this.course = r.heading;
    this.smooth.push(this.rawSpeed, this.rawSpeed ? this.course : null, fix.time);
    this.updatedAt = performance.now();

    const from = r.status === 'reanchor' || !this.pos ? fix : this.pos;
    this.ridden += r.added;
    if (r.status !== 'still' && r.status !== 'jitter') this.pos = fix;
    if (this.#wantsGpx) {
      this.#trackGpx(fix, r);
      if (this.mode === 'gpx') return this.onChange();     // the trip comes from the track, not from adding up
    }
    this.total += r.added; this.sinceAnchor += r.added;
    if (r.gap) this.onEvent({ type: 'gap', meters: r.added });

    // Trip 0.00 normally means "at the start", but maybe you still ride there.
    if (r.status === 'first' && this.hasCoords && this.active === 0 && this.phase === REACHED &&
        haversine(fix, this.points[0]) > this.config.captureRadius * 2) { this.phase = APPROACH; this.anchorIndex = -1; }

    if (this.hasCoords && this.preferred !== 'coord' && this.preferred !== 'trip') this.#checkFar(fix);
    if (this.mode === 'coord') {
      const moving = r.status === 'moving';
      this.#matchCoordinates(r.gap ? fix : from, fix, r.added, moving);
      if (moving || r.status === 'first') this.#checkOffRoute(fix);
    } else this.#matchTrip();
    this.onChange();
  }

  /** Mode B input of the simulator: distance without coordinates. */
  ingestDistance(meters, { speed = 0, heading = null, time = Date.now() } = {}) {
    this.signal = 'sim'; this.accuracy = null; this.lastFixAt = Date.now();
    this.rawSpeed = speed;
    this.smooth.push(speed, heading, time);
    this.updatedAt = performance.now();
    this.total += meters; this.sinceAnchor += meters; this.ridden += meters;
    this.#matchTrip();
    this.onChange();
  }

  /* ---------------- State machine, Mode A: coordinates ---------------- */

  #matchCoordinates(from, to, added, moving) {
    const { captureRadius, exitMeters, lookAhead } = this.config, pts = this.points;
    // Closest approach on the way from the previous fix to this one: at
    // 120 km/h there are 33 m between fixes, enough to jump over a circle.
    const pass = i => { const s = distanceToSegment(pts[i], from, to); return { d: s.d, total: this.total - added * (1 - s.t) }; };
    const now = i => haversine(to, pts[i]);

    // One fix can leave a waypoint and reach the next one, hence the loop.
    while (this.phase !== FINISHED) {
      const a = this.active;

      if (this.phase === APPROACH) {
        const p = pass(a);
        if (p.d <= captureRadius && this.#plausible(a)) this.#reach(a, p, `Entered ${captureRadius} m radius of ${a + 1}`);
      }

      if (this.phase === REACHED && moving) {
        if (this.closest === null) {                         // snapped by hand: leave after a few metres
          if (this.sinceAnchor >= exitMeters) { this.#advance(`Left ${a + 1} after manual sync`); continue; }
        } else {
          const p = pass(a);
          if (p.d < this.closest.d) this.closest = p;
          if (now(a) > this.closest.d + exitMeters) {
            this.#completePass(a);
            this.#advance(`Entered ${captureRadius} m radius → exited (closest ${Math.round(this.closest.d)} m)`);
            continue;
          }
        }
      }

      // Missed or very close waypoints: is one further ahead already nearer?
      let next = -1;
      for (let i = a + 1; i <= Math.min(a + lookAhead, pts.length - 1) && next < 0; i++) {
        if (pass(i).d <= captureRadius && now(i) < now(a) && this.#plausible(i)) next = i;
      }
      if (next < 0) break;
      const missed = this.phase === APPROACH ? next - a : next - a - 1;
      if (this.phase === REACHED && this.closest) this.#completePass(a);
      this.active = next; this.phase = APPROACH;
      this.#reach(next, pass(next), `Entered radius of ${next + 1}` + (missed ? `, ${missed} missed` : ''));
      break;
    }
  }

  /** Could I really be at waypoint i now, riding in the right direction? */
  #plausible(i) {
    const { minTripFraction, headingCheck, headingTolerance, headingMinSpeed } = this.config, k = this.anchorIndex;
    if (k >= 0 && k < i) {
      // Without a track the road length between them is not trustworthy enough.
      const leg = this.track ? this.points[i].m - this.points[k].m : haversine(this.points[k], this.points[i]);
      if (this.sinceAnchor < leg * minTripFraction - this.config.captureRadius) return false;
    }
    if (headingCheck && this.course !== null && this.rawSpeed >= headingMinSpeed && this.turns[i] &&
        !withinTurn(this.course, this.turns[i], headingTolerance)) {
      this.lastTrigger = `Ignored ${i + 1}: wrong direction`;
      return false;
    }
    return true;
  }

  #reach(i, closest, reason) {
    this.phase = REACHED; this.closest = closest; this.aiming = false;
    this.lastTrigger = reason;
    this.#clearOffRoute();
    this.onEvent({ type: 'reached', index: i, reason });
  }

  /** Waypoint i was passed at this.closest: re-anchor trip and partial there. */
  #completePass(i) {
    const at = this.closest.total, beyond = this.total - at, m = this.points[i].m;
    const sync = this.config.syncTrip && !this.adjusted;
    if (sync) { const shift = m - at; this.total += shift; this.partialBase += shift; this.offset = 0; }
    else this.offset = m - at;                             // keep the trip, correct only the strip
    if (this.config.autoResetPartial) this.partialBase = this.total - beyond;
    this.adjusted = false;
    this.anchorIndex = i; this.sinceAnchor = beyond;
  }

  #advance(reason) {
    this.lastTrigger = reason;
    if (this.active >= this.points.length - 1) {
      this.phase = FINISHED;
      return this.onEvent({ type: 'finish', reason });
    }
    this.active++; this.phase = APPROACH; this.closest = null; this.aiming = false;
    this.onEvent({ type: 'advance', index: this.active, reason });
  }

  /* ----------------- State machine, Mode B: tripmeter ----------------- */

  #matchTrip() {
    const pts = this.points;
    while (pts.length && this.phase !== FINISHED) {
      const a = this.active, m = pts[a].m;
      if (this.phase === APPROACH) {
        // Half a metre: rounding must not hide the last note at the end of a GPX.
        if (this.total < m - (this.mode === 'gpx' ? 0.5 : 0)) break;
        this.anchorIndex = a; this.sinceAnchor = this.total - m; this.adjusted = false;
        if (this.config.autoResetPartial) this.partialBase = m;
        this.#reach(a, null, `Trip crossed ${kmText(m)} km`);
      }
      const next = pts[a + 1]?.m ?? Infinity;
      if (this.total < Math.min(m + this.config.captureRadius, next)) break;
      this.#advance(this.lastTrigger);
    }
  }

  /* ---------------------------- Off route ----------------------------- */

  #clearOffRoute() { this.offRoute = null; this.offCount = 0; this.rejoin = null; }

  #checkOffRoute(fix) {
    if (this.phase !== APPROACH) return this.#clearOffRoute();
    const c = this.config, a = this.active, k = this.anchorIndex, toActive = haversine(fix, this.points[a]);
    const leg = k >= 0 ? this.points[a].m - this.points[k].m : 0;
    // A little hysteresis, so that the message does not flicker.
    const limit = this.offRoute ? c.offRouteMeters * 0.7 : c.offRouteMeters;
    let found = null;

    if (k < 0) {                                            // on the way to the first waypoint
      if (toActive > c.offRouteMeters + c.captureRadius) found = { kind: 'start', meters: toActive };
    } else if (this.track) {
      const d = this.#project(fix, this.points[k].trackIndex, this.points[Math.min(a + c.lookAhead, this.points.length - 1)].trackIndex).d;
      if (d > limit) found = { kind: 'off', meters: d };
    } else if (toActive > leg + limit) found = { kind: 'off', meters: toActive - leg };

    if (this.rejoin) {
      // After "snap to nearest" stay quiet while you ride back to it.
      if (found && toActive < this.rejoin.limit) { this.rejoin.limit = Math.min(this.rejoin.limit, toActive + c.offRouteMeters * 2); this.offRoute = null; return; }
      if (!found) { this.rejoin = null; this.sinceAnchor = Math.min(this.sinceAnchor, leg); }
    } else if (!found && k >= 0 && this.sinceAnchor > leg + Math.max(c.offRouteMeters, leg * 0.15)) {
      found = { kind: 'missed', meters: this.sinceAnchor - leg };
    }
    this.offCount = found ? this.offCount + 1 : 0;
    this.offRoute = found && this.offCount >= c.offRouteFixes ? found : null;
  }

  /** Nearest point of the track between two track indexes. */
  #project(p, i0, i1, expected = null) {
    let best = { d: Infinity, m: 0, score: Infinity };
    for (let i = i0; i < Math.max(i1, i0 + 1) && i < this.track.length - 1; i++) {
      const a = this.track[i], b = this.track[i + 1], s = distanceToSegment(p, a, b), m = a.m + (b.m - a.m) * s.t;
      const score = s.d + this.#detourCost(m, expected);
      if (score < best.score) best = { d: s.d, m, score };
    }
    return best;
  }
  /** Where the route crosses itself, prefer the part near the expected distance. */
  #detourCost(m, expected) { return expected === null ? 0 : Math.min(50, Math.abs(m - expected) * 0.02); }

  /** Automatic mode only: coordinates are useless if you are nowhere near. */
  #checkFar(fix) {
    if (this.far) {
      if (this.points.some(p => haversine(fix, p) < 100)) {
        this.far = false;
        this.snapToClosestWaypoint();
        this.onEvent({ type: 'mode', mode: 'coord' });
      }
    } else if (this.anchorIndex < 0 || this.signal === 'first') {
      const d = Math.min(...this.points.map(p => haversine(fix, p)));
      if (d > this.config.farFromRouteMeters) {
        this.far = true;
        this.#clearOffRoute();
        this.onEvent({ type: 'mode', mode: 'trip', meters: d });
      }
    }
  }

  /* -------------------------- Manual overrides ------------------------- */

  /** Make the trip decide which waypoint is active (after a manual change). */
  #indexFromTrip() {
    const pts = this.points;
    let i = -1;
    while (i + 1 < pts.length && pts[i + 1].m <= this.total + 0.5) i++;
    this.anchorIndex = i; this.closest = null; this.offset = 0; this.adjusted = false;
    this.aiming = false;                   // riding towards a note chosen with the Snap button
    this.beforeSnap = null;                // any other override ends the chance to undo a snap
    this.sinceAnchor = i >= 0 ? this.total - pts[i].m : 0;
    const here = i >= 0 && this.sinceAnchor < (this.mode === 'coord' ? this.config.exitMeters : this.config.captureRadius);
    if (here) { this.active = i; this.phase = REACHED; }
    else if (i >= pts.length - 1) { this.active = Math.max(0, i); this.phase = pts.length ? FINISHED : APPROACH; }
    else { this.active = i + 1; this.phase = APPROACH; }
    this.#clearOffRoute();
  }

  /** "I am at waypoint i now." */
  snapTo(i, reason = `Manual sync to ${i + 1}`) {
    if (!this.points[i]) return false;
    this.#anchorGpx(this.points[i].m - this.total);
    this.total = this.partialBase = this.points[i].m;
    this.#indexFromTrip();
    this.active = this.anchorIndex = i; this.phase = REACHED; this.sinceAnchor = 0;   // several notes may share a distance
    this.lastTrigger = reason;
    this.onChange();
    return true;
  }

  /** Next (+1) / previous (-1) waypoint. Quick repeats walk through the list. */
  step(dir, { teleport = false } = {}) {
    const now = Date.now();
    let i;
    if (this.stepped && now - this.stepped.time < 2500) i = this.stepped.i + dir;
    else if (dir > 0) i = this.phase === APPROACH ? this.active : this.active + 1;
    else i = this.phase === FINISHED ? this.active : this.active - 1;
    const { shift } = this;
    if (!this.snapTo(i)) return false;
    // The simulator rides to that note instead of shifting the roadbook.
    if (teleport) { this.shift = shift; this.gpx?.forget(); }
    this.stepped = { i, time: now };
    return true;
  }

  /** Trip buttons and "set trip": the waypoint follows the new distance. */
  setTotal(m) {
    const before = this.anchorIndex, change = Math.max(0, m) - this.total;
    this.total += change; this.#anchorGpx(change);
    this.#indexFromTrip();
    this.adjusted = true;                                  // do not undo your correction at once
    if (this.config.autoResetPartial && this.anchorIndex >= 0 && this.anchorIndex !== before) this.partialBase = this.points[this.anchorIndex].m;
    this.lastTrigger = `Trip set to ${kmText(this.total)} km`;
    this.onChange();
  }
  /** The +/- buttons. In GPX mode this is the trim, kept when you snap. */
  adjust(meters) {
    const { shift, total } = this;
    this.setTotal(total + meters);
    if (this.mode === 'gpx' && this.gpx.cross !== null) { this.trim += this.total - total; this.shift = shift; }
  }
  /** A jump only shifts the roadbook against the track while you are on it.
   *  Browsing at home, or off the track, must not spoil the next match. */
  #anchorGpx(meters) { if (this.mode === 'gpx' && this.gpx.locked) this.shift += meters; }
  clearTrim() { this.trim = this.shift = 0; this.#followGpx(); this.onChange(); }
  resetPartial() { this.partialBase = this.total; this.onChange(); }
  /** @param toStart  simulator: go back to the start of the track as well */
  resetTrip({ toStart = false } = {}) {
    // Standing on the track, "this is 0.00" is a shift. Otherwise start afresh.
    if (this.mode === 'gpx' && this.gpx.locked && !toStart) this.shift -= this.total;
    else { this.shift = 0; this.gpx?.forget(); }
    this.total = this.partialBase = 0; this.stepped = null;
    this.filter.reset(); this.pos = null;
    this.#indexFromTrip();
    this.lastTrigger = 'Trip reset';
    this.onChange();
  }

  /* ----------------------- Snap to closest note ----------------------- */

  /**
   * One tap: make the note closest to my GPS position the active one, set the
   * trip to its distance and the partial to zero.
   * @returns {ok: true, index, meters}
   *       or {ok: false, reason: 'no-coords' | 'no-fix' | 'far', meters?}
   */
  snapToClosestWaypoint() {
    if (!this.hasCoords && !this.gpx) return { ok: false, reason: 'no-coords' };
    const pos = this.filter.last, c = this.config;
    // With the real GPS, an old position is as bad as none.
    if (!pos || (this.running && Date.now() - this.lastGoodAt > c.maxFixAgeSeconds * 1000)) return { ok: false, reason: 'no-fix' };

    if (this.gpx && (this.#wantsGpx || !this.hasCoords)) return this.#snapOnGpx(pos);

    const i = this.#closestWaypoint(pos), p = this.points[i], d = haversine(pos, p);
    if (d > c.farFromRouteMeters) return { ok: false, reason: 'far', meters: d };

    const undo = { state: this.snapshot(), ridden: this.ridden };
    this.snapTo(i, `Snapped to ${i + 1} (${Math.round(d)} m away)`);
    if (this.mode === 'coord') {
      if (d <= c.captureRadius) {
        this.closest = { d, total: this.total };           // at the note: leave it by the normal exit rule
      } else if (!this.#isBehind(i, pos)) {
        // Still ahead of me: it stays active until I really get there.
        const leg = i ? p.m - this.points[i - 1].m : 0;
        Object.assign(this, { phase: APPROACH, anchorIndex: i - 1, sinceAnchor: leg, aiming: true });
        this.rejoin = { limit: d + c.offRouteMeters * 2 }; // no off-route message on the way
      }
    }
    this.beforeSnap = undo;
    this.onChange();
    return { ok: true, index: i, meters: d };
  }

  /**
   * With a GPX track the exact place is known, not only the closest note:
   * search the whole track, drop earlier jumps, keep the trim.
   */
  #snapOnGpx(pos) {
    const undo = { state: this.snapshot(), ridden: this.ridden };
    const hit = this.gpx.relock(pos, { course: this.course, speed: this.rawSpeed });
    if (hit.d > this.config.farFromRouteMeters) {
      this.gpx.resumeAt(undo.state.gpxMatched, false);
      return { ok: false, reason: 'far', meters: hit.d };
    }
    this.shift = 0;
    this.total = Math.max(0, this.#translate(hit.m, 'gpx', 'road') + this.trim);
    this.#indexFromTrip();
    this.partialBase = this.config.autoResetPartial && this.anchorIndex >= 0 ? this.points[this.anchorIndex].m : this.total;
    let i = -1;
    this.points.forEach((p, k) => { if (i < 0 || Math.abs(p.m - this.total) < Math.abs(this.points[i].m - this.total)) i = k; });
    this.lastTrigger = `Snapped to GPX km ${kmText(hit.m)} (${Math.round(hit.d)} m beside it)`;
    this.beforeSnap = undo;
    this.onChange();
    return { ok: true, gpx: true, index: i, meters: i < 0 ? null : Math.abs(this.points[i].m - this.total), beside: hit.d };
  }

  /** Take the last snap back. What was ridden since then is kept. */
  undoSnap() {
    const u = this.beforeSnap;
    if (!u) return false;
    const since = this.ridden - u.ridden;
    this.restore(u.state);                                 // also clears beforeSnap
    this.total += since; this.sinceAnchor += since;
    this.gpx?.resumeAt(u.state.gpxMatched === null ? null : u.state.gpxMatched + since, true);
    if (this.mode !== 'coord') this.#matchTrip();
    this.lastTrigger = 'Snap undone';
    this.onChange();
    return true;
  }

  /**
   * Closest by Haversine over all waypoints. Where the route overlaps itself,
   * a small handicap decides: notes further from the active one, notes behind
   * it, and notes that are ridden in another direction have to be nearer.
   */
  #closestWaypoint(pos) {
    const max = this.config.snapPreferenceMeters;
    const heading = this.course !== null && this.rawSpeed >= this.config.headingMinSpeed ? this.course : null;
    let best = 0, bestCost = Infinity;
    this.points.forEach((p, i) => {
      const steps = i - this.active, turn = this.turns[i];
      const order = Math.min(max, steps >= 0 ? steps : -steps * 2);
      const wrongWay = heading !== null && turn && !withinTurn(heading, turn, this.config.headingTolerance) ? max : 0;
      const cost = haversine(pos, p) + order + wrongWay;
      if (cost < bestCost) { best = i; bestCost = cost; }
    });
    return best;
  }

  /** Have I already ridden past waypoint i? */
  #isBehind(i, pos) {
    const p = this.points[i];
    if (this.track) {
      const on = this.#project(pos, 0, this.track.length - 1, p.m);
      return on.d <= this.config.offRouteMeters && on.m > p.m;   // off the track you have to ride back to it
    }
    return this.course !== null && this.rawSpeed >= this.config.headingMinSpeed && angleDiff(this.course, bearing(pos, p)) > 90;
  }

  /* --------------------------- For the screen -------------------------- */

  /** For the status pill: which source moves the strip, and is it working? */
  get source() {
    if (this.mode === 'coord') return { label: 'Coord Match', state: this.offRoute ? 'bad' : 'ok' };
    if (this.mode === 'trip') return { label: 'Tripmeter', state: 'ok' };
    if (this.gpx.locked) return { label: 'GPX Locked', state: 'good' };
    return this.gpx.offTrack ? { label: 'Off Track', state: 'bad' } : { label: 'GPX Ready', state: 'ok' };
  }

  get partial() { return Math.max(0, this.total - this.partialBase); }

  /**
   * Place in the roadbook, in metres, for the auto-scroll. GPS arrives about
   * once a second; in between it is extended with the current speed.
   */
  position(now = null) {
    let m = this.total + this.offset;
    if (now !== null && this.rawSpeed > 0 && !this.holding) m += this.rawSpeed * Math.min(1.5, Math.max(0, now - this.updatedAt) / 1000);
    if (this.mode !== 'coord' || !this.points.length) return m;
    // Mode A: the strip never runs ahead of the waypoint you still have to reach.
    const a = this.active;
    if (this.phase !== APPROACH) return this.phase === REACHED ? this.points[a].m : Math.max(m, this.points[a].m);
    return Math.max(a ? this.points[a - 1].m : 0, Math.min(this.points[a].m, m));
  }
  /** GPX mode, off the track: the strip waits where you left it. */
  get holding() { return this.mode === 'gpx' && !this.gpx.locked; }
  /** True while the strip should glide between two fixes. */
  isGliding(now) { return this.rawSpeed > 0 && !this.holding && now - this.updatedAt < 1500; }

  /** Metres to the active waypoint: straight line in Mode A, by trip in Mode B. */
  get distanceToActive() {
    const p = this.points[this.active];
    if (!p) return null;
    if (this.mode === 'coord') return this.filter.last ? haversine(this.filter.last, p) : null;
    return p.m - this.total;
  }

  snapshot() {
    const { total, partialBase, active, phase, anchorIndex, sinceAnchor, offset, closest, adjusted, aiming, trim, shift } = this;
    return { gpxMatched: this.gpx?.matched ?? null, trim, shift, total, partialBase, active, phase, anchorIndex, sinceAnchor, offset, closest, adjusted, aiming };
  }
  restore(s) {
    if (!s || !Number.isFinite(s.total)) return;
    this.total = s.total; this.partialBase = s.partialBase ?? 0;
    this.trim = s.trim || 0; this.shift = s.shift || 0;
    this.gpx?.resumeAt(s.gpxMatched ?? null, false);
    this.#indexFromTrip();
    // Trust the saved waypoint only if it belongs to this roadbook.
    if (this.points[s.active] && s.anchorIndex < this.points.length && s.phase) {
      Object.assign(this, { active: s.active, phase: s.phase, anchorIndex: s.anchorIndex, sinceAnchor: s.sinceAnchor, offset: s.offset || 0,
                            closest: s.closest ?? null, adjusted: !!s.adjusted, aiming: !!s.aiming });
    }
    this.onChange();
  }
}
