// Run with:  node --test tests/*.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { TrackingEngine } from '../js/trackingEngine.js';
import { StripPosition, noteAtLine } from '../js/strip.js';
import { VERSION } from '../js/config.js';

const M = 1 / 111195, K = Math.cos(45 * Math.PI / 180), ll = ([x, y]) => ({ lat: 45 + y * M, lon: 9 + x * M / K });
let seed = 11;
const rnd = () => (seed = seed * 16807 % 2147483647) / 2147483647, gauss = () => Math.sqrt(-2 * Math.log(rnd())) * Math.cos(2 * Math.PI * rnd());

/** A winding road, a point every 5 m. Notes at the distances of the user's roadbook. */
const NOTES = [0, 160, 1290, 1360, 1540, 1700, 2300];
function road({ withTrack = true, scale = 1 } = {}) {
  const xy = [[0, 0]]; let h = 0;
  for (let i = 1; i <= 480; i++) { h = 0.9 * Math.sin(i / 23) + (i > 272 ? 0.8 : 0); const p = xy[i - 1]; xy.push([p[0] + 5 * Math.sin(h), p[1] + 5 * Math.cos(h)]); }
  const at = m => { const i = Math.min(479, Math.floor(m / 5)), f = m / 5 - i; return [0, 1].map(k => xy[i][k] + (xy[i + 1][k] - xy[i][k]) * f); };
  return { at, points: NOTES.map(m => ({ m: m * scale, ...ll(at(m)), trackIndex: m / 5 })), track: withTrack ? xy.map(ll) : null };
}
/**
 * Ride it with one noisy fix a second; look at the strip ten times a second.
 * @returns for each note, how far the bike really is from it when its top edge meets the line
 */
function errors(r, v, noise, position, prepare = () => {}) {
  const e = new TrackingEngine({}); e.setRoute(r); const strip = new StripPosition(e); prepare(e);
  const crossed = new Array(NOTES.length).fill(null), jumps = []; let nx = 0, ny = 0, last = 0;
  for (let t = 0; t * v < 2300 + v; t++) {
    const s = Math.min(2399, t * v), [x, y] = r.at(s), a = r.at(Math.max(0, s - 1)), b = r.at(s + 1);
    nx = nx * 0.9 + gauss() * noise * 0.44; ny = ny * 0.9 + gauss() * noise * 0.44;
    e.ingestFix({ ...ll([x + nx, y + ny]), accuracy: 4, speed: v, heading: (Math.atan2(b[0] - a[0], b[1] - a[1]) * 180 / Math.PI + 360) % 360, time: 1000 + t * 1000 });
    for (let k = 0; k < 10; k++) {
      const m = position(e, strip, e.updatedAt + k * 100), truth = s + v * k / 10;
      r.points.forEach((p, i) => { if (crossed[i] === null && m >= p.m - 0.5) crossed[i] = truth - NOTES[i]; });
      jumps.push(Math.abs(m - last)); last = m;
    }
  }
  return { crossed: crossed.slice(1), jump: Math.max(...jumps) };
}
const strip = (e, s, now) => s.at(now), engineOnly = (e, s, now) => e.position(now);

test('strip: the top edge meets the line where you really are', () => {
  for (const [v, noise, limit] of [[8, 0, 3], [11, 3, 8], [20, 3, 8], [33, 3, 9]]) for (const withTrack of [true, false]) {
    const { crossed, jump } = errors(road({ withTrack }), v, noise, strip);
    if (process.env.SHOW) console.log(`${v} m/s noise ${noise} track ${withTrack}: ${crossed.map(c => c?.toFixed(1))} jump ${jump.toFixed(1)}   engine only: ${errors(road({ withTrack }), v, noise, engineOnly).crossed.map(c => c?.toFixed(1))}`);
    assert.ok(crossed.every(c => c !== null && Math.abs(c) <= (withTrack ? limit : limit + 8)), `${v} m/s: ${crossed.map(c => c?.toFixed(1))}`);
  }
});
test('strip: a roadbook with 2% other distances still arrives on time', () => {
  const { crossed } = errors(road({ scale: 1.02 }), 11, 2, strip);
  assert.ok(crossed.every(c => c !== null && Math.abs(c) < 8), String(crossed.map(c => c?.toFixed(1))));
});
test('strip: a correction by hand counts until the next note', () => {
  const r = road(), e = new TrackingEngine({}); e.setRoute(r); const s = new StripPosition(e);
  for (let t = 0; t < 30; t++) e.ingestFix({ ...ll(r.at(t * 10)), accuracy: 4, speed: 10, heading: null, time: 1000 + t * 1000 });
  const before = s.at(e.updatedAt); assert.ok(Math.abs(before - 290) < 5);
  e.adjust(40); assert.ok(Math.abs(s.at(e.updatedAt) - before - 40) < 6);
  e.step(1); assert.equal(s.at(e.updatedAt), 1290);
});
test('strip: green exactly when the top edge is reached, and briefly', () => {
  const p = NOTES.map(m => ({ m })), at = m => { const n = noteAtLine(p, m); return `${n.next}${n.green ? ' green' : ''}`; };
  assert.equal(at(1289), '2'); assert.equal(at(1290), '2 green'); assert.equal(at(1299), '2 green'); assert.equal(at(1305), '3');   // 70 m to the next: at most 15%
  assert.equal(at(1335), '3'); assert.equal(at(1360), '3 green'); assert.equal(at(0), '0 green'); assert.equal(at(2400), '7');
  assert.deepEqual(noteAtLine([], 5), { next: 0, green: false });
});
test('version: menu and service worker agree', () => {
  assert.match(fs.readFileSync(new URL('../sw.js', import.meta.url), 'utf8'), new RegExp(`'rally-roadbook-v${VERSION}'`));
});
