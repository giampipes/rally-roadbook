// Run with:  node --test tests/*.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { TrackingEngine, GpsFilter, TRACKING_CONFIG, TRACKING_PRESETS } from '../js/trackingEngine.js';
import { haversine } from '../js/geo.js';

/* ---------- helpers: a flat world in metres, x = east, y = north ---------- */
const M = 1 / 111195, K = Math.cos(45 * Math.PI / 180);
const ll = ([x, y]) => ({ lat: 45 + y * M, lon: 9 + x * M / K });
let seed = 7;
const rnd = () => (seed = seed * 16807 % 2147483647) / 2147483647;
const gauss = () => Math.sqrt(-2 * Math.log(rnd())) * Math.cos(2 * Math.PI * rnd());

/** Route from corner points; every corner is a waypoint unless listed in `skip`. */
function route(corners, { withTrack = true, skip = [] } = {}) {
  const track = [], points = []; let m = 0;
  corners.forEach((c, i) => {
    if (i) {
      const a = corners[i - 1], len = Math.hypot(c[0] - a[0], c[1] - a[1]), n = Math.ceil(len / 10);
      for (let k = 1; k <= n; k++) track.push(ll([a[0] + (c[0] - a[0]) * k / n, a[1] + (c[1] - a[1]) * k / n]));
      m += len;
    } else track.push(ll(c));
    if (!skip.includes(i)) points.push({ m, ...ll(c), trackIndex: track.length - 1 });
  });
  return { points, track: withTrack ? track : null };
}
function make(r, config) {
  const log = [];
  const e = new TrackingEngine({ config, onEvent: ev => log.push(ev) });
  e.setRoute(r); e.log = log; e.t = 1000;
  e.reached = () => log.filter(l => l.type === 'reached').map(l => l.index);
  return e;
}
/** Ride a polyline at v m/s with one fix a second. side = metres right of it. */
function ride(e, path, v, { noise = 0, side = 0, accuracy = 5, doppler = true, each } = {}) {
  let left = 0;
  for (let i = 1; i < path.length; i++) {
    const [a, b] = [path[i - 1], path[i]], len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const u = [(b[0] - a[0]) / len, (b[1] - a[1]) / len], heading = (Math.atan2(u[0], u[1]) * 180 / Math.PI + 360) % 360;
    let s = left;
    for (; s < len; s += v) {
      e.t += 1000;
      e.ingestFix({ ...ll([a[0] + u[0] * s + u[1] * side + gauss() * noise, a[1] + u[1] * s - u[0] * side + gauss() * noise]),
        accuracy, speed: doppler ? v : null, heading: doppler ? heading : null, time: e.t });
      each?.(e);
    }
    left = s - len;
  }
}
const SQUARE = [[0, 0], [0, 400], [300, 400], [300, 900], [700, 900]];

/* ------------------------------- GPS filter ------------------------------- */
test('filter: no drift at standstill, right distance in motion', () => {
  const run = (v, noise, doppler) => {
    const f = new GpsFilter({ ...TRACKING_CONFIG }); let sum = 0, nx = 0, ny = 0;
    for (let t = 0; t < 600; t++) {
      nx = nx * .95 + gauss() * noise * .31; ny = ny * .95 + gauss() * noise * .31;       // slowly wandering, like real GPS
      sum += f.push({ ...ll([nx, v * t + ny]), accuracy: 6, speed: doppler ? v : null, time: 1 + t * 1000 }).added;
    }
    return sum;
  };
  assert.equal(run(0, 3, true), 0);
  assert.ok(run(0, 3, false) < 30);
  for (const v of [8, 25]) for (const d of [true, false]) assert.ok(Math.abs(run(v, 3, d) / (v * 600) - 1) < 0.02);
});
test('filter: poor accuracy, single jumps, and recovery from a wrong position', () => {
  const f = new GpsFilter({ ...TRACKING_CONFIG }), fix = (y, t, accuracy = 5) => f.push({ ...ll([0, y]), accuracy, speed: null, time: t * 1000 });
  assert.deepEqual([fix(0, 1), fix(10, 2, 35), fix(10, 3), fix(900, 4), fix(30, 5), fix(5000, 6), fix(5010, 7), fix(5020, 8), fix(5030, 9)].map(r => r.status),
    ['first', 'poor', 'moving', 'jump', 'moving', 'jump', 'jump', 'reanchor', 'moving']);
});

/* --------------------------- Mode A: coordinates --------------------------- */
test('A: advances through every waypoint, 15 to 130 km/h, all presets', () => {
  for (const preset of [{}, ...Object.values(TRACKING_PRESETS)]) for (const kmh of [15, 50, 90, 130]) {
    const e = make(route(SQUARE), preset);
    ride(e, [...SQUARE, [760, 900]], kmh / 3.6, { noise: 2 });
    assert.deepEqual(e.reached(), [1, 2, 3, 4], `${kmh} km/h ${JSON.stringify(preset)}`);
    assert.equal(e.phase, 'finished');
    assert.ok(e.total > 1590 && e.total < 1700, `trip ${e.total}`);        // 1600 + 60 m overrun + noise
  }
});
test('A: a fast pass 15 m beside the waypoint is not jumped over', () => {
  const line = [[0, 0], [0, 1000], [0, 2000]];
  for (let start = 0; start < 36; start += 6) {
    const e = make(route(line)); ride(e, [[0, -start], [0, 2100]], 36, { side: 15 });
    assert.deepEqual(e.reached().slice(-2), [1, 2]);
  }
});
test('A: advances only after moving away, and reports why', () => {
  const e = make(route(SQUARE));
  ride(e, [[0, 0], [0, 396]], 5);
  assert.deepEqual([e.active, e.phase], [1, 'reached']);
  for (let i = 0; i < 60; i++) { e.t += 1000; e.ingestFix({ ...ll([gauss() * 3, 396 + gauss() * 3]), accuracy: 5, speed: 0, heading: null, time: e.t }); }
  assert.deepEqual([e.active, e.phase], [1, 'reached'], 'waiting at the junction');
  ride(e, [[0, 400], [40, 400]], 5);
  assert.deepEqual([e.active, e.phase], [2, 'approach']);
  assert.match(e.lastTrigger, /Entered 25 m radius → exited/);
});
test('A: the trip is corrected at each waypoint, unless switched off or just adjusted', () => {
  const e = make(route(SQUARE)); ride(e, [[0, 0], [0, 200]], 10); e.adjust(60);           // reads 60 m too much
  ride(e, [[0, 200], [0, 400], [100, 400]], 10);
  assert.equal(e.active, 2);
  assert.ok(e.total > 540, 'keeps the manual correction');
  assert.ok(Math.abs(e.position() - 500) < 25, 'but the strip is right: ' + e.position());
  ride(e, [[100, 400], [300, 400], [300, 500]], 10);
  assert.ok(Math.abs(e.total - 800) < 25, 'corrected at the next one: ' + e.total);
  const off = make(route(SQUARE), { syncTrip: false }); off.total = 0;
  ride(off, [[0, -100], [0, 400], [100, 400]], 10);
  assert.ok(off.total > 580);
  assert.ok(Math.abs(off.position() - 500) < 25);
});
test('A: a missed waypoint is skipped when the next one is reached', () => {
  const e = make(route(SQUARE));
  ride(e, [[0, 0], [0, 300], [100, 340], [230, 400], [300, 400], [300, 600]], 10);          // cuts corner 1
  assert.deepEqual(e.reached(), [2]);
  assert.match(e.log.find(l => l.type === 'reached').reason, /1 missed/);
  assert.equal(e.active, 3);
});
test('A: waypoints 20 m apart are taken one by one', () => {
  const c = [[0, 0], [0, 300], [0, 320], [0, 340], [0, 800]];
  for (const v of [3, 12, 25]) { const e = make(route(c)); ride(e, [[0, 0], [0, 500]], v); assert.equal(e.active, 4, 'v ' + v); assert.equal(e.phase, 'approach'); }
});
test('A: the same junction twice (loop) does not trigger too early', () => {
  const c = [[0, 0], [0, 300], [200, 300], [200, 500], [0, 500], [0, 300], [-300, 300]];
  const e = make(route(c)); const seen = [];
  ride(e, [...c, [-350, 300]], 10, { each: x => { if (seen.at(-1) !== x.active) seen.push(x.active); } });
  assert.deepEqual(seen, [0, 1, 2, 3, 4, 5, 6]);
  const f = make(route(c, { skip: [2, 3, 4] })); const s2 = [];                             // first and second visit follow directly
  ride(f, c, 10, { each: x => { if (s2.at(-1) !== x.active) s2.push(x.active + '@' + Math.round(x.total / 100)); } });
  assert.ok(s2.filter(s => s.startsWith('3')).every(s => +s.split('@')[1] >= 10), s2.join(' '));
});
test('A: heading check ignores a waypoint crossed the wrong way', () => {
  // Out and back on parallel roads 20 m apart; the way out passes beside the last waypoint.
  const c = [[0, 0], [0, 500], [0, 1000], [20, 1000], [20, 500], [20, 0]];
  for (const [on, expected] of [[true, 1], [false, 3]]) {
    const e = make(route([[0, 0], [600, 0], [600, 500], [0, 500], [-500, 500]]), { headingCheck: on });
    ride(e, [[0, 0], [300, 0], [300, 300], [700, 300], [700, 800], [600, 800], [600, 420]], 10);   // reaches note 3 from the north
    assert.equal(e.active, expected, 'check ' + on);
  }
  const e = make(route(c)); ride(e, [...c, [20, -60]], 12);
  assert.deepEqual(e.reached(), [1, 2, 3, 4, 5]);
});
test('A: works without a track (coordinates only) and with phones that report no speed', () => {
  const e = make(route(SQUARE, { withTrack: false })); ride(e, [...SQUARE, [760, 900]], 14, { noise: 2 });
  assert.deepEqual(e.reached(), [1, 2, 3, 4]);
  const f = make(route(SQUARE)); ride(f, [...SQUARE, [760, 900]], 14, { doppler: false });
  assert.deepEqual(f.reached(), [1, 2, 3, 4]);
});
test('A: riding to the start does not use up the roadbook', () => {
  const e = make(route(SQUARE));
  ride(e, [[-800, -300], [0, -300], [0, -200]], 15);
  assert.deepEqual([e.active, e.phase], [0, 'approach']);
  assert.equal(e.offRoute.kind, 'start');
  ride(e, [[0, -200], [0, 200]], 15);
  assert.equal(e.active, 1);
  assert.ok(Math.abs(e.total - 200) < 20, 'trip starts at the start: ' + e.total);
});

/* ------------------------------- Recovery -------------------------------- */
test('off route: no false alarm, alarm on a wrong turn, silent return, snap', () => {
  const clean = make(route(SQUARE)); ride(clean, SQUARE, 14, { noise: 4, side: 10, each: x => assert.equal(x.offRoute, null) });

  const e = make(route(SQUARE)); ride(e, [[0, 0], [0, 400], [0, 650]], 10);
  assert.equal(e.offRoute.kind, 'off'); assert.ok(e.offRoute.meters > 100);
  const r = e.snapToClosestWaypoint(); assert.equal(r.index, 1); assert.equal(e.offRoute, null);
  ride(e, [[0, 650], [0, 640], [0, 400], [300, 400], [300, 500]], 10);
  assert.equal(e.offRoute, null); assert.equal(e.active, 3);
  assert.ok(Math.abs(e.total - 800) < 25, 'trip ' + e.total);
});
test('off route: starting in the middle, one tap finds the place', () => {
  const e = make(route(SQUARE)); ride(e, [[300, 600], [300, 700]], 10);
  assert.equal(e.offRoute.kind, 'start');
  assert.equal(e.snapToClosestWaypoint().index, 3);
  assert.deepEqual([e.total, e.partial, e.phase, e.aiming], [1200, 0, 'approach', true]);
  ride(e, [[300, 700], [300, 900], [400, 900]], 10); assert.equal(e.active, 4);
  const n = make(route(SQUARE, { withTrack: false })); ride(n, [[300, 600], [300, 700]], 10);
  n.snapToClosestWaypoint(); ride(n, [[300, 700], [300, 900], [400, 900]], 10); assert.equal(n.active, 4);
});
test('a route far away falls back to the tripmeter in automatic mode only', () => {
  const far = SQUARE.map(([x, y]) => [x + 50000, y]);
  const e = make(route(SQUARE)); ride(e, [far[0], far[1], [50000, 500]], 10);
  assert.equal(e.mode, 'trip'); assert.equal(e.active, 2); assert.equal(e.offRoute, null);
  const f = make(route(SQUARE)); f.setPreferredMode('coord'); ride(f, [far[0], far[1]], 10); assert.equal(f.mode, 'coord');
});

/* ------------------------------ Snap button ------------------------------ */
const stand = (e, xy, extra = {}) => { e.t += 1000; e.ingestFix({ ...ll(xy), accuracy: 5, speed: 0, heading: null, time: e.t, ...extra }); };

test('snap: picks the closest of all notes, sets trip and partial, then tracks on', () => {
  const e = make(route(SQUARE)); ride(e, [[0, 0], [0, 100]], 10);
  stand(e, [296, 893]); stand(e, [296, 893]); stand(e, [296, 893]);                       // carried there: a jump
  const r = e.snapToClosestWaypoint();
  assert.deepEqual([r.ok, r.index, Math.round(r.meters)], [true, 3, 8]);
  assert.deepEqual([e.active, e.phase, e.total, e.partial, e.position()], [3, 'reached', 1200, 0, 1200]);
  ride(e, [[296, 893], [300, 900], [500, 900]], 10);
  assert.equal(e.active, 4); assert.ok(Math.abs(e.total - 1400) < 25, 'trip ' + e.total);
});
test('snap: a note still ahead stays active until it is reached; one behind does not', () => {
  for (const withTrack of [true, false]) {
    const e = make(route(SQUARE, { withTrack })); ride(e, [[0, 200], [0, 290]], 10);
    assert.equal(e.snapToClosestWaypoint().index, 1);
    ride(e, [[0, 300], [0, 360]], 10); assert.deepEqual([e.active, e.phase, e.position()], [1, 'approach', 400]);
    assert.equal(e.offRoute, null);
    ride(e, [[0, 360], [0, 400], [100, 400]], 10); assert.equal(e.active, 2); assert.ok(Math.abs(e.total - 500) < 25);
    const b = make(route(SQUARE, { withTrack })); ride(b, [[60, 400], [110, 400]], 10);
    assert.equal(b.snapToClosestWaypoint().index, 1); ride(b, [[110, 400], [150, 400]], 10); assert.equal(b.active, 2);
  }
});
test('snap: on out-and-back and figure-eight routes the note near the active one wins', () => {
  const out = [[0, 0], [0, 500], [0, 1000], [0, 1500], [5, 1000], [5, 500], [5, 0]];       // notes 1/5 and 2/4 overlap
  for (const [active, expected] of [[1, 1], [4, 5], [5, 5]]) {
    const e = make(route(out)); e.snapTo(active); e.beginSession(); stand(e, [2.5, 500]);
    assert.equal(e.snapToClosestWaypoint().index, expected, 'active ' + active);
  }
  // Riding south, the direction finds the way back even if the index is stuck on the way out.
  const e = make(route(out)); e.snapTo(1); e.beginSession(); ride(e, [[2, 560], [2, 505]], 10);
  assert.equal(e.snapToClosestWaypoint().index, 5);
  // A clearly closer note always wins, however far it is in the list.
  const f = make(route(out)); f.snapTo(1); f.beginSession(); stand(f, [5, 40]); assert.ok([0, 6].includes(f.snapToClosestWaypoint().index));
});
test('snap: undo brings everything back and keeps the metres ridden since', () => {
  const e = make(route(SQUARE)); ride(e, [[0, 0], [0, 400], [130, 400]], 10);
  const before = e.snapshot(); e.snapToClosestWaypoint(); assert.notDeepEqual(e.snapshot(), before);
  assert.equal(e.undoSnap(), true); assert.deepEqual(e.snapshot(), before); assert.equal(e.undoSnap(), false);
  e.snapToClosestWaypoint(); const r0 = e.ridden; ride(e, [[140, 400], [170, 400]], 10); const more = e.ridden - r0;
  assert.ok(more >= 20); e.undoSnap();
  assert.ok(Math.abs(e.total - before.total - more) < 0.01); assert.equal(e.active, 2);
  ride(e, [[170, 400], [300, 400], [300, 500]], 10); assert.equal(e.active, 3);
  e.snapToClosestWaypoint(); e.adjust(10); assert.equal(e.undoSnap(), false, 'a later correction ends the undo');
});
test('snap: says why it cannot work and then changes nothing', () => {
  const b = make({ points: [0, 310, 580].map(m => ({ m })) }); b.ingestDistance(100); const s = b.snapshot();
  assert.deepEqual(b.snapToClosestWaypoint(), { ok: false, reason: 'no-coords' }); assert.deepEqual(b.snapshot(), s);
  const e = make(route(SQUARE)); assert.equal(e.snapToClosestWaypoint().reason, 'no-fix');
  stand(e, [0, 0], { accuracy: 90 }); assert.equal(e.snapToClosestWaypoint().reason, 'no-fix');
  stand(e, [90000, 0]); assert.equal(e.snapToClosestWaypoint().reason, 'far'); assert.equal(e.total, 0);
  const g = make(route(SQUARE)); g.start({ watchPosition: () => 1, clearWatch() {} }); stand(g, [0, 400]);
  g.lastGoodAt -= 11000; assert.equal(g.snapToClosestWaypoint().reason, 'no-fix', 'old position');
});

/* ---------------------------- Mode B: tripmeter ---------------------------- */
const KM = { points: [0, 310, 580, 590, 1010].map(m => ({ m })) };
test('B: crosses distances, resets the partial, finishes', () => {
  const e = make(KM); assert.equal(e.mode, 'trip');
  for (let i = 0; i < 31; i++) e.ingestDistance(10, { speed: 10 });
  assert.deepEqual([e.active, e.phase, e.partial], [1, 'reached', 0]);
  assert.equal(e.lastTrigger, 'Trip crossed 0.31 km');
  for (let i = 0; i < 80; i++) e.ingestDistance(10, { speed: 10 });
  assert.deepEqual(e.reached(), [1, 2, 3, 4]); assert.equal(e.phase, 'finished');
  const f = make(KM, { autoResetPartial: false }); f.ingestDistance(400); assert.equal(f.partial, 400);
});
test('B: PDF with real GPS fixes', () => {
  const e = make(KM); ride(e, [[0, 0], [0, 400], [200, 400]], 12, { noise: 2 });
  assert.equal(e.active, 3 - (e.total < 590 ? 1 : 0)); assert.ok(Math.abs(e.total - 595) < 25);
});

/* ---------------------------- Manual overrides ---------------------------- */
test('Prev/Next override the active waypoint and tracking continues from there', () => {
  const e = make(route(SQUARE)); ride(e, [[0, 0], [0, 200]], 10);
  e.step(1); assert.deepEqual([e.active, e.phase, e.total, e.partial], [1, 'reached', 400, 0]);
  e.step(1); assert.equal(e.active, 2); e.step(-1); assert.equal(e.active, 1);
  assert.equal(make(KM).step(-1), false);
  const b = make(KM); b.step(1); b.step(1); b.step(1); assert.equal(b.active, 3 - 0); b.ingestDistance(100); assert.equal(b.active, 4);
});
test('trip buttons move the waypoint index, both ways', () => {
  const e = make(KM); e.adjust(100); e.adjust(100); e.adjust(100); assert.equal(e.active, 1);
  e.adjust(10); assert.deepEqual([e.active, e.phase], [1, 'reached']); e.adjust(100); assert.equal(e.active, 2);
  e.adjust(-200); assert.equal(e.active, 1); e.adjust(-9999); assert.equal(e.total, 0);
});
test('state survives a restart', () => {
  const a = make(route(SQUARE)); ride(a, [[0, 0], [0, 400], [150, 400]], 10);
  const b = make(route(SQUARE)); b.restore(JSON.parse(JSON.stringify(a.snapshot())));
  assert.deepEqual(b.snapshot(), a.snapshot());
  ride(b, [[150, 400], [300, 400], [300, 500]], 10); assert.equal(b.active, 3);
  const c = make(KM); c.restore({ total: 500, partialBase: 0, active: 40, phase: 'approach', anchorIndex: 39 }); assert.equal(c.active, 2);
  assert.ok(haversine(ll([0, 0]), ll([0, 100])) - 100 < 0.01);
});
