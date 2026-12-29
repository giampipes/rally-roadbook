// Run with:  node --test tests/*.mjs   (the XML parser needs a browser and is not covered here)
import test from 'node:test';
import assert from 'node:assert/strict';
import { TrackingEngine } from '../js/trackingEngine.js';
import { GpxEngine } from '../js/gpxEngine.js';

/* ---------- helpers: a flat world in metres, x = east, y = north ---------- */
const M = 1 / 111195, K = Math.cos(45 * Math.PI / 180);
const ll = ([x, y]) => ({ lat: 45 + y * M, lon: 9 + x * M / K });
const near = (a, b, tol, what = '') => assert.ok(Math.abs(a - b) <= tol, `${what} ${a} should be ${b} ±${tol}`);
const SQUARE = [[0, 0], [0, 400], [300, 400], [300, 900], [700, 900]];              // 1600 m
const NOTES = [0, 400, 700, 1200, 1600];

function make(path, { marks = NOTES, coords = null, scale = 1, config } = {}) {
  const log = [];
  const e = new TrackingEngine({ config, onEvent: ev => log.push(ev) });
  e.setRoute({ points: marks.map((m, i) => ({ m: m * scale, ...(coords ? ll(coords[i]) : {}) })) });
  e.setGpx(new GpxEngine(path.map(ll)));
  e.log = log; e.t = 1000;
  return e;
}
function ride(e, path, v, { side = 0, each } = {}) {
  let left = 0;
  for (let i = 1; i < path.length; i++) {
    const [a, b] = [path[i - 1], path[i]], len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const u = [(b[0] - a[0]) / len, (b[1] - a[1]) / len], heading = (Math.atan2(u[0], u[1]) * 180 / Math.PI + 360) % 360;
    let s = left;
    for (; s < len; s += v) {
      e.t += 1000;
      e.ingestFix({ ...ll([a[0] + u[0] * s + u[1] * side, a[1] + u[1] * s - u[0] * side]), accuracy: 5, speed: v, heading, time: e.t });
      each?.(e);
    }
    left = s - len;
  }
}

test('gpx: cumulative distance, projection onto the segment, cross-track distance', () => {
  const g = new GpxEngine(SQUARE.map(ll));                    // only corners: nearest vertex would be useless
  near(g.length, 1600, 2); near(g.points[0].heading, 0, 1); near(g.points[1].heading, 90, 1);
  g.locate(ll([12, 137])); near(g.matchedKm, 0.137, 0.001); near(g.crossTrackMeters, 12, 0.5);
  near(g.pointAt(550).m ?? 550, 550, 0); near(g.pointAt(550).heading, 90, 1);
  assert.throws(() => new GpxEngine([ll([0, 0]), ll([0, 0])]));
});
test('gpx: drives a roadbook without coordinates (PDF) note by note', () => {
  const e = make(SQUARE); assert.equal(e.mode, 'gpx'); assert.equal(e.source.label, 'GPX Ready');
  ride(e, [...SQUARE, [720, 900]], 12, { side: 6, each: x => assert.ok(x.gpx.locked) });
  near(e.total, 1600, 1); assert.equal(e.active, 4); assert.equal(e.source.label, 'GPX Locked');
  assert.deepEqual(e.log.filter(l => l.type === 'reached').map(l => l.index).slice(-3), [2, 3, 4]);
});
test('gpx: starting in the middle locks on at once', () => {
  const e = make(SQUARE); ride(e, [[100, 400], [160, 400]], 10); near(e.total, 550, 11); assert.equal(e.active, 2);
});
test('gpx: the returning leg does not steal the lock, whichever is nearer', () => {
  const out = [[0, 0], [0, 1500], [8, 1500], [8, 0]];         // two legs 8 m apart
  const e = make(out, { marks: [0, 1000, 2000, 3000] }); let last = 0;
  ride(e, out, 15, { side: 7, each: x => { assert.ok(x.total >= last - 12 && x.total <= last + 45, `${last} -> ${x.total}`); last = x.total; } });
  near(e.total, 3008, 25);
});
test('gpx: crossing legs of a figure eight', () => {
  const eight = [[0, 0], [0, 600], [300, 600], [300, 300], [-300, 300], [-300, 0]];   // crosses itself at (0, 300)
  const e = make(eight, { marks: [0, 1000, 2100] }); let last = 0;
  ride(e, eight, 10, { each: x => { assert.ok(x.total >= last - 5 && x.total < last + 25, `${last} -> ${x.total}`); last = x.total; } });
  near(e.total, e.gpx.length, 15);
});
test('gpx: off track holds the strip and warns; coming back continues', () => {
  const e = make(SQUARE); ride(e, [[0, 0], [0, 200]], 10); const before = e.total;
  ride(e, [[0, 200], [-160, 200], [-160, 300]], 10);
  assert.equal(e.offRoute.kind, 'gpx'); near(e.offRoute.meters, 160, 11); assert.equal(e.source.state, 'bad');
  near(e.total, before, 12); assert.equal(e.position(performance.now() + 900), e.total, 'no gliding while off track');
  ride(e, [[-160, 300], [0, 300], [0, 390]], 10); assert.equal(e.offRoute, null); near(e.total, 385, 12);
});
test('gpx: a long shortcut is found again without a tap', () => {
  const long = [[0, 0], [0, 6000], [2000, 6000], [2000, 0]];
  const e = make(long, { marks: [0, 6000, 14000] }); ride(e, [[0, 0], [0, 1000]], 20);
  ride(e, [[0, 1000], [2000, 1000], [2000, 500]], 20); near(e.total, 13480, 30); assert.equal(e.offRoute, null);
});
test('gpx: turning round takes the roadbook back', () => {
  const e = make(SQUARE); ride(e, [[0, 0], [0, 400], [200, 400]], 10); assert.equal(e.active, 2);
  ride(e, [[200, 400], [0, 400], [0, 300]], 10); near(e.total, 305, 15); assert.equal(e.active, 1);
});
test('gpx: +/- is a trim that stays, also after Snap', () => {
  const e = make(SQUARE); ride(e, [[0, 0], [0, 200]], 10); e.adjust(30); near(e.trim, 30, 0.01);
  ride(e, [[0, 200], [0, 300]], 10); near(e.total, 320, 12);
  const r = e.snapToClosestWaypoint(); assert.ok(r.ok); near(e.total, e.gpx.matched + 30, 0.1);
  e.clearTrim(); near(e.total, e.gpx.matched, 0.1);
});
test('gpx: Next shifts the roadbook on the track, Snap removes the shift, Undo restores it', () => {
  const e = make(SQUARE); ride(e, [[0, 0], [0, 200]], 10); e.step(1); assert.equal(e.total, 400);
  ride(e, [[0, 200], [0, 250]], 10); near(e.total, 450, 15); const t = e.total;
  assert.ok(e.snapToClosestWaypoint().ok); near(e.total, 240, 12);
  assert.ok(e.undoSnap()); near(e.total, t, 0.5);
  const h = make(SQUARE); h.step(1); h.step(1);               // browsing at home, before any fix
  ride(h, [[0, 0], [0, 50]], 10); near(h.total, 45, 12);
});
test('gpx: Snap searches the whole track', () => {
  const e = make([[0, 0], [0, 9000]], { marks: [0, 3000, 9000] }); ride(e, [[0, 0], [0, 100]], 10);
  for (let i = 0; i < 4; i++) { e.t += 1000; e.ingestFix({ ...ll([3, 7000]), accuracy: 5, speed: 0, heading: null, time: e.t }); }
  const r = e.snapToClosestWaypoint(); assert.ok(r.ok); near(e.total, 7000, 5);
});
test('gpx: Sync Length scales a small difference and refuses a large one', () => {
  const e = make(SQUARE, { scale: 1.02 }); assert.ok(e.canSyncLength); near(e.lengthDifference, -0.0196, 0.002);
  ride(e, SQUARE, 10); near(e.total, 1600, 15);
  e.configure({ syncLength: true }); near(e.total, 1632, 15);
  const b = make(SQUARE, { scale: 1.5, config: { syncLength: true } }); assert.equal(b.canSyncLength, false);
  ride(b, [[0, 0], [0, 300]], 10); near(b.total, 295, 12);
});
test('gpx: notes with coordinates are pinned, which absorbs a different start and length', () => {
  const g = [[0, -250], ...SQUARE];                           // recording began 250 m before the roadbook
  const e = make(g, { coords: SQUARE, scale: 1.03 }); assert.ok(e.pinned); assert.equal(e.canSyncLength, false);
  ride(e, [[0, -250], [0, -100]], 10); assert.equal(e.total, 0);
  ride(e, SQUARE, 10); near(e.total, 1648, 15);
  assert.equal(make([[5000, 0], [5000, 900]], { coords: SQUARE }).pinned, false, 'other files are not pinned');
});
test('gpx: without the track everything falls back; far away too', () => {
  const e = make(SQUARE); ride(e, [[90000, 0], [90000, 100]], 10); assert.equal(e.mode, 'trip');
  assert.equal(e.log.filter(l => l.type === 'mode').length, 1); near(e.total, 90, 15);
  e.setGpx(null); assert.equal(e.source.label, 'Tripmeter');
  const c = make(SQUARE, { coords: SQUARE }); c.setGpx(null); assert.equal(c.source.label, 'Coord Match');
});
test('gpx: Reset at the start and saving/restoring', () => {
  const e = make(SQUARE); ride(e, [[0, 0], [0, 60]], 10); e.resetTrip(); assert.equal(e.total, 0);
  ride(e, [[0, 60], [0, 160]], 10); near(e.total, 100, 15);
  const s = JSON.parse(JSON.stringify(e.snapshot())), b = make(SQUARE); b.restore(s); near(b.total, e.total, 0.01);
  ride(b, [[0, 160], [0, 260]], 10); near(b.total, 200, 15);
});
test('gpx: long tracks are fast enough for a phone', () => {
  const pts = Array.from({ length: 60000 }, (_, i) => ll([Math.sin(i / 50) * 400, i * 5]));
  const e = new GpxEngine(pts); let t = performance.now(); e.locate(pts[30000]); const full = performance.now() - t;
  t = performance.now(); for (let i = 30000; i < 30100; i++) e.locate(pts[i], { course: null, speed: 5, ridden: 5 });
  assert.ok(full < 400, 'full search ' + full);
});
